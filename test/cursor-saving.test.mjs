import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";
import { readFileSync } from "node:fs";

// Load the real feature with a small stand-in for the desktop-only Obsidian runtime.
const require = createRequire(import.meta.url);
class WorkspaceLeaf { openFile() {} setViewState() {} }
class MarkdownView {}
const obsidian = {
    WorkspaceLeaf, MarkdownView,
    debounce: (fn) => fn,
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
        onLayoutReady() {}, onScroll() {}, onMouseUp() {}, onFileOpen() {},
        onFileDelete() {}, onFileRename() {},
    };
    const settings = { restoreScrollMode: "both", restoreScrollFilePath: "positions.json", restoreScrollLimit: 100 };
    feature.loadStatesFile = async () => {};
    feature.writeStatesFile = t.mock.fn();
    await feature.onload({
        settings, events, register: cleanup => t.after(cleanup),
        app: { workspace: { layoutReady: true, getActiveViewOfType: () => view } },
    });
    return { feature, view, settings, move(from, to = from, vim = false) {
        view.state = { cursor: { from: { line: 0, ch: from }, to: { line: 0, ch: to } } };
        update(editor, false, vim);
    } };
}

test("keyboard-only moves retain the latest selection across immediate editor reuse", async t => {
    const { feature, view, move } = await setup(t);
    move(1);
    move(4, 7);
    view.file = { path: "B.md" };
    move(2);
    const a = feature.ephemeralStates["A.md"];
    assert.equal(a.scroll, 0);
    assert.deepEqual(a.cursor, { from: { line: 0, ch: 4 }, to: { line: 0, ch: 7 } });
    assert.equal(feature.ephemeralStates["B.md"].cursor.from.ch, 2);
    assert.ok(feature.writeStatesFile.mock.callCount() > 0);
});

test("Vim transitions, restoration, loading, sidebar previews and disabled saving are ignored", async t => {
    const { feature, view, settings, move } = await setup(t);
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
    assert.equal(feature.writeStatesFile.mock.callCount(), 0);
});
