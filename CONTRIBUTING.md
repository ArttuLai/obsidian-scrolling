# Developing Scrolling Local

Follow the [installation instructions](README.md#installation) to build the fork inside a vault. For an existing checkout, run `npm ci` after dependency changes.

## Edit and reload

Run `npm run dev` in the plugin directory. The watcher rebuilds `main.js` when you save a source file. To load the new bundle, toggle **Scrolling Local** in Obsidian or use the Obsidian CLI in a second terminal. Replace `Vault` with the target vault's name.

```sh
obsidian vault=Vault plugin:reload id=scrolling-local
obsidian vault=Vault dev:errors
```

Stop the watcher before making a production build so it cannot overwrite the bundle. Run these checks before committing.

```sh
npm test
npm run lint
npm run build
```

The Node tests run the TypeScript implementation through esbuild with simulated Obsidian views, events and storage. The production build also checks types. Keep generated bundles, dependencies, vault settings and saved positions out of Git.

## Where to look

- [RememberFileStateFeature.ts](src/features/RememberFileStateFeature.ts) owns navigation, per-pane position tracking and persistence. Ordinary opens use `openFile`. History navigation goes through `setViewState`. A later `file-open` event must respect a destination already supplied by either path.
- [events.ts](src/core/events.ts) tracks overlapping link opens and nested restoration operations. Each restoration must release its pane in a `finally` block.
- [CenteredCursorFeature.ts](src/features/CenteredCursorFeature.ts) skips restoration-driven cursor movement and invalidates pending measurements and animations when the note changes.
- [esbuild.config.mjs](scripts/esbuild.config.mjs) bundles the entry point in [main.ts](src/core/main.ts). Obsidian loads `styles.css` separately.

## Check navigation in Obsidian

Use two long notes with distinct positions. Enable combined restoration and Centered Cursor. Repeat these checks after changes to navigation or when upgrading Obsidian, since the timing of editor updates and history events can change.

1. Move the cursor within the viewport, immediately switch notes, and come back. Check the latest cursor location. Then scroll away from the cursor and check that reopening preserves the reading position.
2. Open a note with Quick Switcher and in an empty tab. Watch for a visible jump. Use Back and Forward to check both history entries, including a position at the top.
3. Follow a plain wikilink with **Enable for link use** on and off. Check that heading and block links still reach their destinations.
4. Preview several notes from a keyboard-driven sidebar. Verify the sidebar retains focus. Use two panes to save and restore independent positions for the same note.
5. With disk storage enabled, reload the plugin after a cursor move and confirm the latest position survives. Check for plugin errors.

For a mobile check, use the same build and repeat the navigation steps available on that device. Desktop tests cannot verify mobile rendering or touch behavior.
