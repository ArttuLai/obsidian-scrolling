import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

// Exercise the actual monkey-around wrapper, including cleanup on plugin unload.
const require = createRequire(import.meta.url);
class Workspace {
    onLayoutReady() {}
    openLinkText(...args) { return this.open(...args); }
}
const { outputFiles } = buildSync({
    entryPoints: ["src/core/events.ts"], bundle: true, write: false,
    platform: "node", external: ["obsidian", "@codemirror/*", "monkey-around"],
});
const mod = {};
new Function("require", "module", outputFiles[0].text)(
    id => id === "obsidian" ? { Workspace } : require(id), mod,
);

function setup(t, open) {
    const workspace = new Workspace();
    workspace.open = open;
    const plugin = {
        app: { workspace },
        registerDomEvent() {},
        register: cleanup => t.after(cleanup),
    };
    plugin.events = new mod.exports.Events(plugin);
    return { workspace, events: plugin.events };
}

test("overlapping links stay tracked until the last one settles, including rejection", async t => {
    const pending = [];
    const { workspace, events } = setup(t, (...args) =>
        new Promise((resolve, reject) => pending.push({ args, resolve, reject })));
    assert.equal(events.isOpeningWithLink, false);
    const first = workspace.openLinkText("A", "B.md");
    const args = ["C#Heading", "B.md", "split", { active: false }];
    const second = workspace.openLinkText(...args);
    assert.deepEqual(pending[1].args, args);
    assert.equal(events.isOpeningWithLink, true);
    const error = new Error("failed link");
    pending[1].reject(error);
    await assert.rejects(second, e => e === error);
    assert.equal(events.isOpeningWithLink, true);
    pending[0].resolve();
    await first;
    assert.equal(events.isOpeningWithLink, false);
});

test("a synchronous failure clears tracking and subsequent links work", async t => {
    const { workspace, events } = setup(t, path => {
        assert.equal(events.isOpeningWithLink, true);
        if (path === "bad") throw new Error("invalid link");
    });
    await assert.rejects(workspace.openLinkText("bad", ""), /invalid link/);
    assert.equal(events.isOpeningWithLink, false);
    await workspace.openLinkText("good", "");
    assert.equal(events.isOpeningWithLink, false);
});
