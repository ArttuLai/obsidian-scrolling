import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";
import { readFileSync } from "node:fs";

// Load the real feature with a small stand-in for the desktop-only Obsidian runtime.
const require = createRequire(import.meta.url);
class WorkspaceLeaf {
    openFile(...args) { return this.onOpen?.(...args); }
    setViewState(...args) { return this.onState?.(...args); }
}
class FileView {
    containerEl = { isConnected: true, querySelector: () => null, closest: () => this.containerEl };
}
class MarkdownView extends FileView {}
const obsidian = {
    WorkspaceLeaf, FileView, MarkdownView,
    Notice: class {},
    // Advance debounced operations explicitly so tests never depend on real timers.
    debounce(fn) {
        let pending;
        const schedule = (...args) => { pending = args; };
        schedule.cancel = () => { pending = undefined; };
        schedule.run = () => {
            const args = pending;
            schedule.cancel();
            if (args) return fn(...args);
        };
        return schedule;
    },
};
const { code } = transformSync(readFileSync("src/features/RememberFileStateFeature.ts", "utf8"), {
    loader: "ts", format: "cjs",
});
const mod = {};
new Function("require", "module", code)(id => id === "obsidian" ? obsidian : require(id), mod);
const { RememberFileStateFeature } = mod.exports;

async function setup(t) {
    const feature = new RememberFileStateFeature();
    const leaf = new WorkspaceLeaf();
    const contentDOM = { ownerDocument: {}, contains: el => el === contentDOM };
    contentDOM.ownerDocument.activeElement = contentDOM;
    const editor = { cm: { contentDOM, scrollDOM: { scrollTop: 0 } } };
    const view = Object.assign(new MarkdownView(), {
        editor, leaf, file: { path: "A.md" }, getMode: () => "source",
        getEphemeralState: () => view.state,
    });
    leaf.view = view;
    let update;
    const events = {
        onCursorUpdate: fn => { update = fn; },
        isRestoringPosition: () => leaf.restoring,
        onLayoutReady() {}, onScroll(fn) { this.scroll = fn; }, onMouseUp(fn) { this.mouse = fn; }, onFileOpen(fn) { this.open = fn; },
        onFileDelete(fn) { this.remove = fn; }, onFileRename(fn) { this.rename = fn; },
    };
    const settings = { restoreScrollMode: "both", restoreScrollFilePath: "positions.json", restoreScrollLimit: 100, restoreScrollFileEnabled: true };
    feature.loadStatesFile = async () => {};
    const write = t.mock.fn(async () => {});
    await feature.onload({
        settings, events, register: cleanup => t.after(cleanup),
        settingsStore: { set(key, value) { settings[key] = value; } },
        app: { vault: { adapter: { write } }, workspace: { layoutReady: true, getActiveViewOfType: () => view } },
    });
    return { feature, view, settings, events, write, move(from, to = from, vim = false) {
        view.state = { cursor: { from: { line: 0, ch: from }, to: { line: 0, ch: to } } };
        update(editor, false, vim);
    } };
}

test("keyboard-only moves retain the latest selection across immediate editor reuse", async t => {
    const { feature, view, move, write } = await setup(t);
    move(1);
    move(4, 7);
    view.file = { path: "B.md" };
    move(2);
    const a = feature.ephemeralStates["A.md"];
    assert.equal(a.scroll, 0);
    assert.deepEqual(a.cursor, { from: { line: 0, ch: 4 }, to: { line: 0, ch: 7 } });
    assert.equal(feature.ephemeralStates["B.md"].cursor.from.ch, 2);
    await feature.writeStatesFileDebounced.run();
    assert.equal(write.mock.callCount(), 1);
});

test("Vim transitions, restoration, loading, sidebar previews and disabled saving are ignored", async t => {
    const { feature, view, settings, move, write } = await setup(t);
    move(1, 1, true);
    view.leaf.restoring = true;
    move(2);
    view.leaf.restoring = false;
    view.leaf.working = true;
    move(3);
    view.leaf.working = false;
    settings.restoreScrollMode = "top";
    move(4);
    settings.restoreScrollMode = "both";
    view.editor.cm.contentDOM.ownerDocument.activeElement = null;
    move(5);
    assert.deepEqual(feature.ephemeralStates, {});
    await feature.writeStatesFileDebounced.run();
    assert.equal(write.mock.callCount(), 0);
});

for (const keepOldest of [false, true]) {
    test(`limit retains the ${keepOldest ? "oldest" : "newest"} timestamps and accepts cursor updates`, async t => {
        const { feature, settings, view, move } = await setup(t);
        settings.restoreScrollLimit = 2;
        settings.restoreScrollAge = keepOldest;
        t.mock.method(Date, "now", () => 30);
        feature.ephemeralStates = { "B.md": { timestamp: 20 }, "A.md": { timestamp: 10 } };
        view.file = { path: "C.md" };
        move(3);
        assert.deepEqual(Object.keys(feature.ephemeralStates).sort(),
            keepOldest ? ["A.md", "B.md"] : ["B.md", "C.md"]);
        view.file = { path: "B.md" };
        move(7);
        assert.equal(feature.ephemeralStates["B.md"].cursor.from.ch, 7);
        assert.equal(feature.getNumEphemeralStates(), 2);
    });
}

test("unlimited cache honors a reduced limit on the next cursor-only update", async t => {
    const { feature, settings, view, move } = await setup(t);
    let now = 1;
    t.mock.method(Date, "now", () => now++);
    settings.restoreScrollLimit = -1;
    move(1);
    view.file = { path: "B.md" };
    move(2);
    assert.equal(feature.getNumEphemeralStates(), 2);
    settings.restoreScrollLimit = 1;
    move(3);
    assert.deepEqual(Object.keys(feature.ephemeralStates), ["B.md"]);
    assert.equal(feature.ephemeralStates["B.md"].cursor.from.ch, 3);
});

test("renaming an uncached note cannot introduce an undefined entry during eviction", async t => {
    const { feature, settings, events, view, move } = await setup(t);
    settings.restoreScrollLimit = 1;
    move(1);
    events.rename({ path: "renamed.md" }, "missing.md");
    assert.equal(feature.getNumEphemeralStates(), 1);
    view.file = { path: "B.md" };
    move(2);
    assert.equal(feature.getNumEphemeralStates(), 1);
});

test("unchanged positions skip writes, while selection, rename and deletion persist", async t => {
    const { feature, events, move, write } = await setup(t);
    const flush = () => feature.writeStatesFileDebounced.run();
    move(2);
    await flush();
    move(2);
    await flush();
    assert.equal(write.mock.callCount(), 1);
    move(2, 4);
    await flush();
    events.rename({ path: "B.md" }, "A.md");
    await flush();
    events.remove({ path: "B.md" });
    await flush();
    const snapshots = write.mock.calls.map(call => JSON.parse(call.arguments[1]));
    assert.equal(snapshots.length, 4);
    assert.equal(snapshots[2]["B.md"].cursor.to.ch, 4);
    assert.deepEqual(snapshots[3], {});
});

test("unload flushes the latest change behind a slow write", async t => {
    const { feature, write, move } = await setup(t);
    let release, started;
    const pending = new Promise(resolve => { release = resolve; });
    const first = new Promise(resolve => { started = resolve; });
    write.mock.mockImplementationOnce(() => { started(); return pending; });
    move(1);
    feature.writeStatesFileDebounced.run();
    await first;
    move(2);
    feature.writeStatesFileDebounced.run();
    move(3);
    feature.onunload();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(write.mock.callCount(), 1);
    release();
    await feature.writeQueue;
    assert.deepEqual(write.mock.calls.map(c => JSON.parse(c.arguments[1])["A.md"].cursor.from.ch), [1, 3]);
});

test("disabled storage retains unsaved positions and writes them when re-enabled", async t => {
    const { feature, settings, move, write } = await setup(t);
    const toggle = feature.settings.items.find(i => i.control.key === "restoreScrollFileEnabled");
    settings.restoreScrollFileEnabled = false;
    move(2);
    await feature.writeStatesFileDebounced.run();
    assert.equal(write.mock.callCount(), 0);
    settings.restoreScrollFileEnabled = true;
    toggle.onChange(true);
    await feature.writeStatesFileDebounced.run();
    assert.equal(write.mock.callCount(), 1);
});

test("a replacement instance waits for the previous instance's final snapshot", async t => {
    const { feature, move, write } = await setup(t);
    const vault = feature.plugin.app.vault;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let contents = "{}";
    write.mock.mockImplementationOnce(async (_path, data) => {
        await pending;
        contents = data;
    });
    vault.adapter.exists = async () => true;
    vault.adapter.read = async () => contents;
    move(6);
    feature.onunload();
    const next = new RememberFileStateFeature();
    next.plugin = feature.plugin;
    const loaded = next.loadStatesFile();
    await new Promise(resolve => setImmediate(resolve));
    release();
    await loaded;
    assert.equal(next.ephemeralStates["A.md"].cursor.from.ch, 6);
    assert.deepEqual(Object.getOwnPropertySymbols(vault), []);
});

test("a failed write disables storage without losing unsaved changes", async t => {
    const { feature, settings, move, write } = await setup(t);
    t.mock.method(console, "error", () => {});
    write.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
    move(5);
    await feature.writeStatesFileDebounced.run();
    assert.equal(settings.restoreScrollFileEnabled, false);
    settings.restoreScrollFileEnabled = true;
    feature.settings.items.find(i => i.control.key === "restoreScrollFileEnabled").onChange(true);
    await feature.writeStatesFileDebounced.run();
    assert.equal(JSON.parse(write.mock.calls[1].arguments[1])["A.md"].cursor.from.ch, 5);
});

function makeTab(split, file) {
    const leaf = new WorkspaceLeaf();
    leaf.parentSplit = split;
    leaf.view = Object.assign(new MarkdownView(), { leaf, file, getMode: () => "source" });
    split.children.push(leaf);
    return leaf;
}

test("early and fallback restoration skip sibling duplicates but allow independent splits", async t => {
    const { feature, events } = await setup(t);
    const workspace = feature.plugin.app.workspace;
    const root = { children: [] };
    const left = { parentSplit: root, children: [] };
    const right = { parentSplit: root, children: [] };
    root.children.push(left, right);
    const file = { path: "A.md", extension: "md" };
    const other = { path: "B.md", extension: "md" };
    makeTab(left, file);
    const sibling = makeTab(left, other);
    const separate = makeTab(right, other);
    feature.ephemeralStates = {
        "A.md": { scroll: 5, cursor: {} },
        "A.md#1": { scroll: 17, cursor: {} },
    };
    assert.equal(feature.getOpeningState(sibling, file), undefined);
    assert.equal(feature.getOpeningState(separate, file).scroll, 17);

    workspace.containerEl = { querySelector: () => null };
    feature.restoreFileState = t.mock.fn();
    for (const leaf of [sibling, separate]) {
        workspace.getActiveFileView = () => leaf.view;
        leaf.view.file = file;
        events.open(file);
    }
    assert.equal(feature.restoreFileState.mock.callCount(), 1);
    assert.equal(feature.restoreFileState.mock.calls[0].arguments[0], separate.view);
});

test("tab switches avoid rescans and reopening after an empty tab starts a new visit", async t => {
    const { feature, events } = await setup(t);
    const workspace = feature.plugin.app.workspace;
    const split = { children: [] };
    const a = makeTab(split, { path: "A.md" });
    const b = makeTab(split, { path: "B.md" });
    workspace.containerEl = { querySelector: () => null };
    workspace.iterateRootLeaves = t.mock.fn(fn => split.children.forEach(fn));
    feature.restoreFileState = t.mock.fn();
    feature.layoutReadyHandler();
    for (const leaf of [a, b, a]) {
        workspace.getActiveFileView = () => leaf.view;
        events.open(leaf.view.file);
    }
    assert.equal(feature.restoreFileState.mock.callCount(), 0);
    await a.setViewState({ type: "empty" });
    events.open(a.view.file);
    assert.equal(feature.restoreFileState.mock.callCount(), 1);
    assert.equal(workspace.iterateRootLeaves.mock.callCount(), 1);
});

test("nested navigation hooks preserve explicit targets and suppress delayed fallback", async t => {
    const { feature, view, events } = await setup(t);
    const { leaf } = view;
    const file = { path: "target.md", extension: "md" };
    const options = { active: true, eState: { line: 0 } };
    let depth = 0;
    events.beginPositionRestore = owner => {
        assert.equal(owner, leaf);
        depth++;
        return () => depth--;
    };
    leaf.onOpen = async (target, supplied) => {
        assert.equal(target, file);
        assert.equal(supplied, options);
        assert.equal(depth, 1);
        await leaf.setViewState({ type: "markdown", state: { file: file.path } }, supplied.eState);
        assert.equal(depth, 1);
    };
    leaf.onState = (_state, ephemeral) => {
        assert.equal(ephemeral, options.eState);
        assert.equal(depth, 2);
        view.file = file;
    };
    await leaf.openFile(file, options);
    assert.equal(depth, 0);
    feature.plugin.app.workspace.getActiveFileView = () => view;
    feature.restoreFileState = t.mock.fn();
    events.open(file);
    assert.equal(feature.restoreFileState.mock.callCount(), 0);
    assert.equal(feature.pendingTargets.has(leaf), false);
});

test("rejected navigation releases both hooks and propagates the original error", async t => {
    const { feature, view, events } = await setup(t);
    const { leaf, file } = view;
    const error = new Error("navigation failed");
    const finish = t.mock.fn();
    events.beginPositionRestore = () => finish;
    leaf.onOpen = (_, options) =>
        leaf.setViewState({ type: "markdown", state: { file: file.path } }, options.eState);
    leaf.onState = async () => { throw error; };
    await assert.rejects(leaf.openFile(file, { eState: { scroll: 0 } }), e => e === error);
    assert.equal(finish.mock.callCount(), 2);
    assert.equal(feature.activeOpenings.has(leaf), false);
    assert.equal(feature.pendingTargets.has(leaf), false);
});

test("one loading pane cannot block another pane's cursor saves, and navigation cancels retries", async t => {
    const { feature, events, move } = await setup(t);
    const frames = new Map();
    const previous = globalThis.window;
    globalThis.window = {
        requestAnimationFrame(fn) { frames.set(1, fn); return 1; },
        cancelAnimationFrame(id) { frames.delete(id); },
    };
    t.after(() => { globalThis.window = previous; });
    const slow = makeTab({ children: [] }, { path: "slow.md" });
    slow.working = true;
    feature.plugin.app.workspace.getActiveFileView = () => slow.view;
    feature.restoreFileState = t.mock.fn();
    events.open(slow.view.file);
    assert.equal(frames.size, 1);
    move(7);
    assert.equal(feature.ephemeralStates["A.md"].cursor.from.ch, 7);
    await slow.setViewState({ type: "empty" });
    assert.equal(frames.size, 0);
    assert.equal(feature.restoreFileState.mock.callCount(), 0);
});

test("one scroll burst saves both panes without rescans or stale saves after tab reuse", async t => {
    const { feature, events } = await setup(t);
    const workspace = feature.plugin.app.workspace;
    const root = { children: [] };
    const file = { path: "shared.md" };
    const panes = [3, 8].map(scroll => {
        const split = { parentSplit: root, children: [] };
        root.children.push(split);
        const leaf = makeTab(split, file);
        leaf.width = 500;
        leaf.view.editor = { cm: { scrollDOM: { scrollTop: scroll * 20 } } };
        leaf.view.getEphemeralState = () => ({ scroll, cursor: { from: {}, to: {} } });
        return leaf;
    });
    workspace.rootSplit = { containerEl: { contains: () => true } };
    workspace.iterateRootLeaves = t.mock.fn(fn => panes.forEach(fn));
    feature.layoutReadyHandler();
    events.scroll({ target: panes[0].view.containerEl });
    events.mouse({ target: panes[1].view.containerEl });
    feature.storeStateDebounced.run();
    assert.equal(feature.ephemeralStates["shared.md"].scroll, 3);
    assert.equal(feature.ephemeralStates["shared.md#1"].scroll, 8);
    events.scroll({ target: panes[0].view.containerEl });
    panes[0].view.file = { path: "replacement.md" };
    feature.storeStateDebounced.run();
    assert.equal(feature.ephemeralStates["replacement.md"], undefined);
    assert.equal(workspace.iterateRootLeaves.mock.callCount(), 1);
});

test("renaming and deleting a note updates all its split keys without matching similar names", async t => {
    const { feature, events } = await setup(t);
    const positions = { "A.md": 1, "A.md#1": 2, "A.md#1-0": 3, "A.md#1.md": 4 };
    for (const [key, scroll] of Object.entries(positions)) feature.ephemeralStates[key] = { scroll };
    events.rename({ path: "B.md" }, "A.md");
    assert.equal(feature.ephemeralStates["B.md#1-0"].scroll, 3);
    assert.equal(feature.ephemeralStates["B.md#1"].scroll, 2);
    events.remove({ path: "B.md" });
    assert.deepEqual(feature.ephemeralStates, { "A.md#1.md": { scroll: 4 } });
});

test("a missing positions file preserves the in-memory cache and configured path", async t => {
    const { feature, settings, move } = await setup(t);
    move(3);
    feature.plugin.manifest = { dir: "plugins/scrolling-local" };
    feature.plugin.app.vault.adapter.exists = async path => path === feature.plugin.manifest.dir;
    await RememberFileStateFeature.prototype.loadStatesFile.call(feature);
    assert.equal(settings.restoreScrollFilePath, "positions.json");
    assert.equal(feature.ephemeralStates["A.md"].cursor.from.ch, 3);
});
