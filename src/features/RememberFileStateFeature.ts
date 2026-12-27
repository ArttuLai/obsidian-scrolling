import {
    Debouncer,
    Editor,
    EditorRange,
    FileView,
    MarkdownView,
    Notice,
    Platform,
    TAbstractFile,
    TFile,
    WorkspaceLeaf,
    debounce,
    normalizePath,
    setIcon,
} from "obsidian";
import { around } from "monkey-around";
import type { OpenViewState, Setting, TextComponent, Vault, ViewState } from "obsidian";
import type { Feature, FeatureSettingsDefinition, ScrollingPlugin } from "@core/Feature";
import type { CustomRenderContext } from "@core/settings.schema";

// Explicit destinations take precedence over both early and fallback restoration.
function hasNavigationTarget(state: OpenViewState["eState"]): boolean {
    if (!state) return false;
    return !!(state.rename || state.focusMetadata || state.subpath) || [
        "cursor", "scroll", "line", "startLoc", "endLoc", "match", "propertyMatches",
    ].some((key) => state[key] != null);
}

// Restore the selection without focusing the editor or revealing an off-screen cursor.
function restoreSelection(editor: Editor, cursor: EditorRange): void {
    editor.cm.dispatch({
        selection: {
            anchor: editor.posToOffset(cursor.from),
            head: editor.posToOffset(cursor.to),
        },
        scrollIntoView: false,
    });
}

interface EphemeralState {
    timestamp: number;
    scroll?: number;
    scrollTop?: number;
    cursor?: EditorRange;
}

function samePosition(a: EphemeralState, b: EphemeralState): boolean {
    return a.scroll === b.scroll && a.scrollTop === b.scrollTop &&
        a.cursor?.from.line === b.cursor?.from.line && a.cursor?.from.ch === b.cursor?.from.ch &&
        a.cursor?.to.line === b.cursor?.to.line && a.cursor?.to.ch === b.cursor?.to.ch;
}

// Obsidian does not await onunload. A replacement plugin instance shares the
// vault, but not module variables, so publish only the outstanding final flush.
const finalFlush = Symbol.for("scrolling-local.finalPositionFlush");
type VaultWithFlush = Vault & { [finalFlush]?: Promise<void> };

class FileLeaf extends WorkspaceLeaf {
    view: FileView;
}

export class RememberFileStateFeature implements Feature {
    public readonly settings = {
        items: [
            {
                name: "Mode",
                desc: "Restoring both keeps your reading position even when the cursor is off-screen.",
                control: {
                    type: "dropdown",
                    key: "restoreScrollMode",
                    defaultValue: "top",
                    options: {
                        top: "Start at top (Obsidian's default)",
                        bottom: "Start at bottom",
                        cursor: "Restore Cursor position",
                        scroll: "Restore scroll position",
                        both: "Restore scroll and cursor positions",
                    },
                },
            },
            {
                name: "Saved positions limit",
                desc: (): string => {
                    const count = this.getNumEphemeralStates();
                    return (
                        `Number of files to remember scroll positions for. ` +
                        `Leave empty for unlimited.\n` +
                        `Currently positions for ${count} file${count === 1 ? "" : "s"} are stored.`
                    );
                },
                control: {
                    type: "number",
                    key: "restoreScrollLimit",
                    defaultValue: -1,
                    placeholder: "Unlimited",
                    displayFormat: (value): string => {
                        return value > 0 ? value.toString() : "";
                    },
                    // `null` rejects the edit and keeps the stored value.
                    parse: (value): number | null => {
                        const limit = +value;
                        if (isNaN(limit) || limit.toString().includes(".")) {
                            return null;
                        }
                        return limit <= 0 ? -1 : limit;
                    },
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Keep oldest scroll positions",
                desc: "When the limit is reached, keep the oldest saved positions instead of the most recent ones (default).",
                control: {
                    type: "toggle",
                    key: "restoreScrollAge",
                    defaultValue: false,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Enable in PDFs",
                desc: "Enable restoring position in PDF files.",
                control: {
                    type: "toggle",
                    key: "restoreScrollPdf",
                    defaultValue: false,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Enable in Bases",
                desc: "Enable restoring position in Bases.",
                control: {
                    type: "toggle",
                    key: "restoreScrollBases",
                    defaultValue: false,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Enable for link use",
                desc: "Enable restoring position when clicking links to files (not headings).",
                control: {
                    type: "toggle",
                    key: "restoreScrollFileLink",
                    defaultValue: true,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Enable only on launch",
                desc: "Only restore position once per file per session.",
                control: {
                    type: "toggle",
                    key: "restoreScrollInitialOnly",
                    defaultValue: false,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Scroll retry delay",
                desc: "Milliseconds before repeating the scroll in scroll position or bottom mode.",
                control: {
                    type: "slider",
                    key: "restoreScrollDelay",
                    defaultValue: 5,
                    min: 0,
                    max: 300,
                    step: 5,
                    disabled: (): boolean => {
                        const mode = this.plugin.settings.restoreScrollMode;
                        return mode === "top" || mode === "cursor" || mode === "both";
                    },
                },
            },
            {
                name: "Store positions in file",
                desc: "Save positions inside a file to keep them after Obsidian restarts.",
                aliases: ["Storage file path"],
                onChange: (enabled): void => {
                    if (enabled && this.dirty) this.writeStatesFileDebounced();
                    if (!enabled) this.writeStatesFileDebounced.cancel();
                },
                control: {
                    type: "toggle",
                    key: "restoreScrollFileEnabled",
                    defaultValue: true,
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
            },
            {
                name: "Storage file path",
                desc: "File for persistent storage of scrolling positions across sessions.",
                control: {
                    type: "text",
                    key: "restoreScrollFilePath",
                    disabled: (): boolean => {
                        return this.plugin.settings.restoreScrollMode === "top";
                    },
                },
                visible: (): boolean => {
                    return this.plugin.settings.restoreScrollFileEnabled;
                },
                render: (setting, ctx): (() => void) =>
                    this.renderStatesFilePathRow(setting, ctx),
            },
        ],
    } as const satisfies FeatureSettingsDefinition;

    private plugin!: ScrollingPlugin;

    private ephemeralStates: Record<string, EphemeralState> = {};
    private checkedLimit?: number;
    private dirty = false;
    private writeQueue = Promise.resolve();

    // Number of files that are currently opening.
    // If atleast one file is opening, no file states will be saved.
    private numOpeningFiles = 0;

    private storeStateDebounced!: Debouncer<[HTMLElement], void>;
    private writeStatesFileDebounced!: Debouncer<[], void>;

    private openLeafIds = new Set();

    private workspaceInitialized: boolean;

    // Prime numbers :)
    private readonly STORE_INTERVAL = 97;
    private readonly FILE_WRITE_INTERVAL = 293;

    async onload(plugin: ScrollingPlugin): Promise<void> {
        this.plugin = plugin;

        if (plugin.settings.restoreScrollFilePath === undefined) {
            void plugin.settingsStore.set("restoreScrollFilePath", this.getDefaultStateFilePath());
        }

        // True when plugin is reloaded.
        this.workspaceInitialized = this.plugin.app.workspace.layoutReady;

        this.storeStateDebounced = debounce(
            this.storeFileState.bind(this),
            this.STORE_INTERVAL,
            false,
        );

        this.writeStatesFileDebounced = debounce(
            this.writeStatesFile.bind(this),
            this.FILE_WRITE_INTERVAL,
            true,
        );

        // Supply both positions during ordinary note switches, before the file-open retry loop.
        const getOpeningState = (leaf: WorkspaceLeaf, file: TFile, options?: OpenViewState) =>
            this.getOpeningState(leaf, file, options);
        const { restoring, pendingTargets } = this;
        plugin.register(
            around(WorkspaceLeaf.prototype, {
                setViewState(original) {
                    return async function (
                        this: WorkspaceLeaf,
                        state: ViewState & { popstate?: boolean },
                        ephemeral?: OpenViewState["eState"],
                    ) {
                        // Back/Forward bypass openFile. The file-open event can arrive
                        // after setViewState resolves, so expire the target on the next
                        // transition instead of clearing it when the promise settles.
                        pendingTargets.delete(this);
                        const path = state.state?.file;
                        // Capture the preference while openLinkText is still in progress.
                        // Its flag may already be cleared when file-open arrives.
                        const skipLink = plugin.events.isOpeningWithLink &&
                            !plugin.settings.restoreScrollFileLink;
                        const hasTarget = state.type === "markdown" &&
                            plugin.settings.restoreScrollMode === "both" &&
                            (state.popstate ? ephemeral?.scroll != null : hasNavigationTarget(ephemeral));
                        if (typeof path !== "string" || (!skipLink && !hasTarget)) {
                            return original.call(this, state, ephemeral);
                        }

                        const target = { path };
                        pendingTargets.set(this, target);
                        const finish = plugin.events.beginPositionRestore(this);
                        try {
                            await original.call(this, state, ephemeral);
                        } catch (error) {
                            if (pendingTargets.get(this) === target) pendingTargets.delete(this);
                            throw error;
                        } finally {
                            finish();
                        }
                    };
                },
                openFile(original) {
                    return async function (this: WorkspaceLeaf, file: TFile, options?: OpenViewState) {
                        const supplied = options?.eState;
                        const target = plugin.settings.restoreScrollMode === "both" && hasNavigationTarget(supplied);
                        const state = target ? undefined : getOpeningState(this, file, options);
                        if (!state && !target) return original.call(this, file, options);

                        const background = options?.active === false || supplied?.focus === false;
                        const opening = { file };
                        restoring.set(this, opening);
                        const finish = plugin.events.beginPositionRestore(this);
                        try {
                            // Desktop Obsidian forces focus for eState.cursor, even with focus: false.
                            if (state && background) {
                                const eState = { ...supplied, scroll: state.scroll };
                                await original.call(this, file, { ...options, eState });
                                const view = this.view;
                                if (
                                    restoring.get(this) === opening &&
                                    view instanceof MarkdownView &&
                                    view.file === file &&
                                    view.getMode() === "source"
                                ) {
                                    restoreSelection(view.editor, state.cursor);
                                }
                            } else {
                                await original.call(this, file, state ? {
                                    ...options, eState: { ...supplied, ...state },
                                } : options);
                            }
                        } finally {
                            finish();
                            if (restoring.get(this) === opening) restoring.delete(this);
                        }
                    };
                },
            }),
        );

        plugin.events.onScroll(this.scrollHandler.bind(this));
        plugin.events.onMouseUp(this.mouseUpHandler.bind(this));
        plugin.events.onFileOpen(this.fileOpenHandler.bind(this));
        plugin.events.onFileDelete(this.fileDeleteHandler.bind(this));
        plugin.events.onFileRename(this.fileRenameHandler.bind(this));
        plugin.events.onLayoutReady(this.layoutReadyHandler.bind(this));
        plugin.events.onCursorUpdate(this.cursorUpdateHandler.bind(this));

        // Read the positions file here rather than from the plugin, so this feature
        // owns its whole startup. `FeatureRegistry.loadAll` awaits `onload`, so the
        // states are in memory before the feature returns. Deliberately not gated on
        // `restoreScrollFileEnabled`: having storage turned off should not discard the
        // file, or re-enabling it later would start from an empty table.
        await this.loadStatesFile();
    }

    onunload(): void {
        this.storeStateDebounced.run();
        this.writeStatesFileDebounced.cancel();
        const vault = this.plugin.app.vault as VaultWithFlush;
        const flush = this.writeStatesFile();
        vault[finalFlush] = flush;
        void flush.finally(() => {
            if (vault[finalFlush] === flush) delete vault[finalFlush];
        });
    }

    /**
     * Returns the number of stored file states.
     * Used in the settings menu to display the status.
     */
    public getNumEphemeralStates(): number {
        return Object.keys(this.ephemeralStates).length;
    }

    /**
     * Reads the state file on disk into memory.
     *
     * Returns without touching the in-memory states when there is no file to read,
     * so a missing file cannot discard positions this session has already recorded.
     */
    public async loadStatesFile(): Promise<void> {
        const pending = (this.plugin.app.vault as VaultWithFlush)[finalFlush];
        if (pending !== undefined) await pending;
        const exists = await this.checkStatesFileLoadPath();
        if (!exists) return;
        const filePath = this.plugin.settings.restoreScrollFilePath;

        try {
            const data = await this.plugin.app.vault.adapter.read(filePath);
            if (data) {
                this.ephemeralStates = JSON.parse(data);
                this.checkedLimit = undefined;
            } else {
                this.ephemeralStates = {};
            }
        } catch {
            console.warn("Failed to load scroll positions file:", filePath);
            this.ephemeralStates = {};
        }
    }

    /**
     * Returns the valid normalized path or nothing.
     * Emits notices to the user on success or failure.
     * Used in the settings menu.
     * Do not confuse with renameFileHandler.
     */
    public async renameStatesFile(newPath: string | null): Promise<string | undefined> {
        if (!this.plugin.settings.restoreScrollFileEnabled) return;

        if (newPath === null) {
            new Notice("Path unchanged.");
            return;
        }

        // Check empty/invalid paths before normalizing.
        if (!newPath || newPath.trim() === "" || newPath === "." || newPath === "..") {
            new Notice("Invalid file path!");
            return;
        }

        // Assuming this.plugin.settings.restoreScrollStoreFile is valid
        const newNormalizedPath = normalizePath(newPath);
        const oldNormalizedPath = normalizePath(this.plugin.settings.restoreScrollFilePath);

        if (!newNormalizedPath) {
            new Notice("Invalid file path!");
            return;
        }

        const adapter = this.plugin.app.vault.adapter;

        await this.writeQueue;
        if (!(await this.directoryOfFileExists(newNormalizedPath))) {
            new Notice(`Directory of file does not exist.`);
            return;
        }

        if (await adapter.exists(newNormalizedPath)) {
            new Notice(`File already exists: ${newNormalizedPath}`);
            return;
        }

        if (oldNormalizedPath && (await adapter.exists(oldNormalizedPath))) {
            try {
                await adapter.rename(oldNormalizedPath, newNormalizedPath);
            } catch {
                new Notice("Invalid file path!");
                return;
            }
        }

        new Notice(`Renamed storage file to: ${newNormalizedPath}`);
        return newNormalizedPath;
    }

    /**
     * Renders the storage path row, which stages edits until they are confirmed.
     *
     * Confirming renames the existing positions file first, so a path change can
     * never orphan the file the user already has. The stored value only moves
     * once the rename succeeded, which is why this row builds its own DOM
     * instead of using the declarative text control.
     * @param setting The row to build the control in.
     * @param ctx Store access for reading and committing the path.
     * @returns A cleanup that detaches the listeners this row added.
     */
    private renderStatesFilePathRow(setting: Setting, ctx: CustomRenderContext): () => void {
        // `null` means "no pending change", which is distinct from a staged empty string.
        let staged: string | null = null;
        let text!: TextComponent;

        // `ctx.current()` is untyped because the context erases the key/value
        // correlation; this row is a text control, so anything else means no path.
        const stored = (): string => {
            const value = ctx.current();
            return typeof value === "string" ? value : "";
        };

        const confirm = async (): Promise<void> => {
            if (ctx.isDisabled() || staged === null) return;

            const newPath = await this.renameStatesFile(staged);
            if (newPath === undefined) return;

            staged = null;
            text.setValue(newPath);
            ctx.commit(newPath);
        };

        const discard = (): void => {
            if (staged === null) return;

            staged = null;
            text.setValue(stored());
        };

        setting.addText((component) => {
            text = component;
            component.setValue(stored()).onChange((raw: string) => {
                staged = raw;
            });
        });

        const onKeydown = (event: KeyboardEvent): void => {
            if (event.key === "Enter") {
                event.preventDefault();
                void confirm();
            }
        };
        text.inputEl.addEventListener("keydown", onKeydown);

        const discardButton = setting.controlEl.createDiv({
            cls: "clickable-icon extra-setting-button",
        });
        discardButton.setAttr("aria-label", "Discard path change");
        setIcon(discardButton, "reset");
        discardButton.onclick = discard;

        const confirmButton = setting.controlEl.createEl("button", { text: "Confirm" });
        confirmButton.onclick = (): void => void confirm();
        confirmButton.disabled = ctx.isDisabled();

        return () => {
            text.inputEl.removeEventListener("keydown", onKeydown);
            discardButton.onclick = null;
            confirmButton.onclick = null;
        };
    }

    /**
     * On scroll event.
     * Capture the final viewport after a burst of scrolling.
     */
    private scrollHandler(event: Event): void {
        if (!this.workspaceInitialized || this.numOpeningFiles > 0) return;

        this.storeStateDebounced(event.target as HTMLElement);
    }

    /**
     * On mouse up event.
     */
    private mouseUpHandler(event: MouseEvent) {
        this.storeStateDebounced(event.target as HTMLElement);
    }

    /**
     * On cursor update.
     */
    private cursorUpdateHandler(editor: Editor, _docChanged: boolean, vimModeChanged: boolean) {
        if (vimModeChanged) return;
        // The editor can own the selection even when its window is inactive.
        const { contentDOM } = editor.cm;
        if (!contentDOM.contains(contentDOM.ownerDocument.activeElement)) return;
        const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
        if (
            !view || view.editor !== editor || view.getMode() !== "source" ||
            view.leaf.working || this.plugin.events.isRestoringPosition(view.leaf)
        ) return;

        // A keyboard switch can reuse this editor before the scroll debounce fires.
        // Capture the selection now and debounce only the disk write.
        this.storeFileState(view);
    }

    private readonly pendingTargets = new WeakMap<WorkspaceLeaf, { path: string }>();
    private readonly restoring = new WeakMap<WorkspaceLeaf, { file: TFile }>();

    private getOpeningState(leaf: WorkspaceLeaf, file: TFile, options?: OpenViewState) {
        const { settings, events } = this.plugin;
        if (
            !this.workspaceInitialized ||
            settings.restoreScrollMode !== "both" ||
            settings.restoreScrollInitialOnly ||
            (events.isOpeningWithLink && !settings.restoreScrollFileLink) ||
            // Plain wikilinks supply an empty view state. Heading and block
            // destinations are already handled by hasNavigationTarget.
            (options?.state && Object.keys(options.state).length > 0) ||
            file.extension !== "md" ||
            !leaf.parentSplit
        ) return;

        const view = leaf.view;
        if (view instanceof MarkdownView) {
            if (view.getMode() !== "source" || view.file === file) return;
        } else if (view.getViewType() !== "empty") {
            return;
        }

        const { cursor, scroll } = this.ephemeralStates[this.getFileId(leaf, file)] ?? {};
        if (!cursor || scroll == null) return;
        if (leaf.parentSplit.children.some((other) =>
            other instanceof WorkspaceLeaf && other.view instanceof FileView && other.view.file === file
        )) return;

        return { cursor, scroll };
    }

    /**
     * On file open.
     * Restores file state of the opened file.
     * Does not restore on initial load.
     * Does not restore if the same file is opened in the same split already.
     * Does not restore if heading link is used or links are disabled and any link is used.
     * Might break if the same file is opened twice in different tabs simultaneously .
     */
    private fileOpenHandler(file: TFile | null): void {
        // Do not restore on initial load. Responsiblity of layoutReadyHandler.
        if (!this.workspaceInitialized) return;
        if (this.plugin.settings.restoreScrollInitialOnly) return;

        // Do not restore if heading link/search is used.
        // BUG: is-flashing might be still active on an element in the previous view
        // NOTE: can be avoided by hooking into WorkspaceLeaf.setViewState directly
        const headingLinkUsed = this.plugin.app.workspace.containerEl.querySelector(".is-flashing");
        if (headingLinkUsed) return;

        // Do not restore if any link was used and links are disabled.
        if (this.plugin.events.isOpeningWithLink && !this.plugin.settings.restoreScrollFileLink)
            return;

        // Mode top means feature is disabled.
        if (this.plugin.settings.restoreScrollMode === "top") return;

        // Get the currently opened leaf
        let fileLeaf = (this.plugin.app.workspace.getActiveFileView()?.leaf as FileLeaf) || null;
        if (!file || !fileLeaf || fileLeaf.view.file !== file) return;

        // File-open event is invoked on switching tabs!
        // This keeps track of all currently opened leafs.
        // Might make the isFileOpenedInSplit redundant.
        let isOpened = this.openLeafIds.has(this.getFileId(fileLeaf, file));
        this.openLeafIds.clear();
        this.plugin.app.workspace.iterateRootLeaves((leaf) => {
            if (leaf.view instanceof FileView && leaf.view.file) {
                this.openLeafIds.add(this.getFileId(leaf, leaf.view.file));
            }
        });
        if (isOpened) return;

        // Check whether the same file is already opened in other tab of the same split.
        if (this.isFileOpenedInSplit(fileLeaf)) return;

        // Respect explicit destinations and links for which restoration was disabled.
        if (this.pendingTargets.get(fileLeaf)?.path === file.path || this.restoring.get(fileLeaf)?.file === file) {
            this.pendingTargets.delete(fileLeaf);
            return;
        }

        // Must be reset in iter!
        this.numOpeningFiles += 1;

        // Restore state as soon as file finished loading.
        let numFrames = 0;
        const MAX_ATTEMPTS = 100;
        const iter = () => {
            // Check again if heading link/search was used, in case file loads slowly.
            const headingLinkUsed =
                this.plugin.app.workspace.containerEl.querySelector(".is-flashing");
            if (headingLinkUsed || fileLeaf.view.file !== file) {
                this.numOpeningFiles -= 1;
                return;
            }

            if (fileLeaf && fileLeaf.working && numFrames++ < MAX_ATTEMPTS) {
                window.requestAnimationFrame(iter);
            } else {
                this.restoreFileState(fileLeaf.view);

                // File is opened and does not prohibit state saving anymore.
                // Maybe add some edge case handling.
                this.numOpeningFiles -= 1;
            }
        };
        iter();
    }

    /**
     * On Obsidian layout ready or plugin reload.
     * Restores visible leaves across all splits.
     */
    private layoutReadyHandler() {
        // Skip if plugin is reloaded.
        if (this.workspaceInitialized) return;

        this.plugin.app.workspace.iterateRootLeaves((leaf) => {
            if (leaf.view instanceof FileView) {
                this.restoreFileState(leaf.view);
            }
        });

        // Mark as initialized, because Workspace.layoutReady is set to true too early.
        this.workspaceInitialized = true;
    }

    /**
     * On file deletion.
     * Updates file cache.
     */
    private fileDeleteHandler(file: TAbstractFile): void {
        if (!this.ephemeralStates[file.path]) return;
        delete this.ephemeralStates[file.path];
        this.markDirty();
    }

    /**
     * On file rename.
     * Updates file cache.
     * Marks file as not to be restored.
     * Do not confuse with renameStatesFile.
     */
    private fileRenameHandler(file: TAbstractFile, old: string): void {
        if (!this.ephemeralStates[old]) return;
        this.ephemeralStates[file.path] = this.ephemeralStates[old];
        delete this.ephemeralStates[old];
        this.markDirty();
    }

    /**
     * Do not confuse with renameStatesFile.
     */
    private getDefaultStateFilePath(): string {
        return this.plugin.manifest.dir + "/scrolling-positions.json";
    }

    /**
     * Checks whether the file of the specified leaf is already opened in a different tab of the same split.
     */
    private isFileOpenedInSplit(leaf: WorkspaceLeaf): boolean {
        if (!(leaf.view instanceof FileView)) return false;

        for (let sibling of leaf.parentSplit.children) {
            if (
                !(sibling instanceof WorkspaceLeaf) ||
                !(sibling.view instanceof FileView) ||
                sibling.view === leaf.view
            ) {
                continue;
            }
            if (leaf.view.file.path == sibling.view.file.path) return true;
        }

        return false;
    }

    /**
     * Restores the file state without extra checks.
     * Whether the state should be restored must be decided in advance.
     */
    private restoreFileState(view: FileView): void {
        // Mode top means feature is disabled.
        if (this.plugin.settings.restoreScrollMode === "top") return;

        let cursor: EditorRange, scroll: number, scrollTop: number;
        if (this.plugin.settings.restoreScrollMode === "bottom") {
            // For bottom mode use same logic as for scroll mode.
            scroll = Infinity;
            scrollTop = Infinity;
        } else {
            // Read state of file with split id.
            const fileId = this.getFileId(view.leaf, view.file);
            const ephemeralState = this.ephemeralStates[fileId];
            if (!ephemeralState) return;
            ({ cursor, scroll, scrollTop } = ephemeralState);
        }

        if (view instanceof MarkdownView && view.getMode() === "source" && (scroll != null || cursor)) {
            const finish = this.plugin.events.beginPositionRestore(view.leaf);
            try {
                if (this.plugin.settings.restoreScrollMode === "both") {
                    if (cursor) restoreSelection(view.editor, cursor);
                    if (scroll != null) view.setEphemeralState({ scroll });
                } else if (cursor && this.plugin.settings.restoreScrollMode === "cursor") {
                    // Preserve focus in the navigator and avoid replaying a stale selection on quick switches.
                    view.editor.setSelection(cursor.from, cursor.to);
                    view.editor.scrollIntoView(cursor, true);
                } else {
                    view.setEphemeralState({ scroll });
                    window.setTimeout(() => {
                        view.setEphemeralState({ scroll });
                    }, this.plugin.settings.restoreScrollDelay);
                }
            } finally {
                finish();
            }
        } else if (scrollTop) {
            const scroller = this.getScroller(view);
            if (!scroller) return;

            // Bases content loads in late.
            let numFrames = 0;
            const MAX_ATTEMPTS = 100;
            const iter = () => {
                scroller.scrollTop = scrollTop;

                if (scroller.scrollTop !== scrollTop && numFrames++ < MAX_ATTEMPTS) {
                    window.requestAnimationFrame(iter);
                }
            };
            iter();
        }
    }

    /**
     * Returns the scroller Element for pdf files, bases and markdown previews.
     * Markdown source must be checked and handled separately.
     * Pdf is only enabled on mobile.
     */
    private getScroller(view: FileView): HTMLElement | null {
        switch (view.getViewType()) {
            case "markdown":
                return view.containerEl.querySelector(".markdown-preview-view");
            case "pdf":
                if (!Platform.isMobile || !this.plugin.settings.restoreScrollPdf) return null;
                return view.containerEl.querySelector(".pdf-viewer-container");
            case "bases":
                if (!this.plugin.settings.restoreScrollBases) return null;
                return view.containerEl.querySelector(".bases-view");
            default:
                return null;
        }
    }

    /**
     * Checks asynchronously whether the directory of a file path exists.
     */
    private async directoryOfFileExists(filePath: string): Promise<boolean> {
        const lastSlashIndex = filePath.lastIndexOf("/");
        if (lastSlashIndex === -1) {
            return true;
        }
        const dirPath = filePath.substring(0, lastSlashIndex);
        return await this.plugin.app.vault.adapter.exists(dirPath);
    }

    /**
     * Validates or updates the path to the storage file on disk for writing (not reading).
     * Attempts "scrolling" and "obsidian-scrolling" as fallback directory names of this plugin.
     */
    private async checkStatesFileWritePath(): Promise<void> {
        // Check saved path
        if (await this.directoryOfFileExists(this.plugin.settings.restoreScrollFilePath)) return;

        // Check default path
        let default_path = this.getDefaultStateFilePath();
        if (await this.directoryOfFileExists(default_path)) {
            await this.plugin.settingsStore.set("restoreScrollFilePath", default_path);
            return;
        }
    }

    private markDirty(): void {
        this.dirty = true;
        if (this.plugin.settings.restoreScrollFileEnabled) this.writeStatesFileDebounced();
    }

    private writeStatesFile(): Promise<void> {
        // Serialize snapshots. A queued flush can be skipped if an earlier one
        // already included the latest edits while waiting for the storage path.
        this.writeQueue = this.writeQueue.then(async () => {
            if (!this.dirty || !this.plugin.settings.restoreScrollFileEnabled) return;
            try {
                await this.checkStatesFileWritePath();
                if (!this.plugin.settings.restoreScrollFileEnabled) return;
                const data = JSON.stringify(this.ephemeralStates);
                // Edits during the write must set dirty again and schedule another flush.
                this.dirty = false;
                await this.plugin.app.vault.adapter.write(this.plugin.settings.restoreScrollFilePath, data);
            } catch (error) {
                this.dirty = true;
                new Notice("Failed to write scroll positions file. Disabling disk storage.");
                console.error("Failed to write scroll positions file:", error);
                await this.plugin.settingsStore.set("restoreScrollFileEnabled", false);
            }
        });
        return this.writeQueue;
    }

    /**
     * Validates or updates the path to the storage file on disk for reading (not writing).
     * Attempts "scrolling" and "obsidian-scrolling" as fallback directory names of this plugin.
     */
    private async checkStatesFileLoadPath(): Promise<boolean> {
        // Check saved path
        if (await this.plugin.app.vault.adapter.exists(this.plugin.settings.restoreScrollFilePath))
            return true;

        // Check default path
        let default_path = this.getDefaultStateFilePath();
        if (await this.directoryOfFileExists(default_path)) {
            await this.plugin.settingsStore.set("restoreScrollFilePath", default_path);
            return true;
        }

        return false;
    }

    /**
     * Get id of the split that contains a given leaf.
     * Returns a string with the nested split indices concatinated with -.
     * Returns an empty string for the zero indexed leaf.
     * Example: '1-0-2'
     */
    private getSplitIdOfLeaf(leaf: WorkspaceLeaf): string {
        /*
         * Example hierarchy:
         *
         * [container leaf]
         *   [container leaf]
         *     [tab leaf]
         *     [tab leaf]
         *   [container leaf]
         *     [container leaf]
         *       [tab leaf]
         *       [tab leaf]
         *     [container leaf]
         *       [tab leaf]
         *       [tab leaf]
         *
         * We expect the input leaf to be a tab. The parent of the leaf is a container.
         */

        if (!leaf?.parentSplit?.parentSplit) return "";

        const path: number[] = [];
        let current = leaf.parentSplit;

        while (current.parentSplit) {
            path.unshift(current.parentSplit.children.indexOf(current));
            current = current.parentSplit;
        }

        if (path.every((index) => index === 0)) return "";

        return path.join("-");
    }

    /**
     * Returns the file id based on the file path and split id.
     */
    private getFileId(leaf: WorkspaceLeaf, file: TFile): string {
        const splitId = this.getSplitIdOfLeaf(leaf);
        if (splitId === "") {
            return file.path;
        } else {
            return file.path + "#" + splitId;
        }
    }

    /**
     * Checks and saves current scroll & cursor position in state cache.
     * Discards old states if number of stored states is limited.
     */
    private storeFileState(source: Element | MarkdownView): void {
        const mode = this.plugin.settings.restoreScrollMode;
        if (mode === "top" || mode === "bottom") return;

        if (!this.workspaceInitialized || this.numOpeningFiles > 0) return;

        // Cursor events already identify the view. Scroll events can come from any pane.
        let view: FileView = null;
        if (source instanceof MarkdownView) {
            view = source;
        } else {
            this.plugin.app.workspace.iterateRootLeaves((leaf) => {
                if (
                    !leaf.working &&
                    leaf.width &&
                    leaf.view instanceof FileView &&
                    leaf.view.containerEl.contains(source)
                ) {
                    view = leaf.view;
                }
            });
        }
        if (!view?.file) return;

        const fileId = this.getFileId(view.leaf, view.file);

        const timestamp = Date.now();
        let next: EphemeralState;
        const existing = this.ephemeralStates[fileId];

        if (view instanceof MarkdownView && view.getMode() == "source") {
            const scrollTop = view.editor.cm.scrollDOM.scrollTop;
            const { cursor, scroll } = view.getEphemeralState() as {
                cursor?: EditorRange;
                scroll?: number;
            };

            // Before the first scroll, a ready editor can have a cursor but no scroll field.
            // Keep ignoring incomplete state from scroll events during file loading.
            const position = scroll ?? (source instanceof MarkdownView && scrollTop === 0 ? 0 : undefined);
            if (!cursor || position === undefined) return;

            next = { timestamp, cursor, scroll: position, scrollTop };
        } else {
            const scrollTop = this.getScroller(view)?.scrollTop;
            if (!scrollTop) return;
            next = { timestamp, scrollTop };
        }

        // Rechecking an unchanged limit on every cursor or scroll update would
        // enumerate the entire cache even though its size cannot have grown.
        const limit = this.plugin.settings.restoreScrollLimit;
        const changed = !existing || !samePosition(existing, next);
        // Preserve recency in memory without writing just to refresh a timestamp.
        this.ephemeralStates[fileId] = next;
        const removed = !existing || this.checkedLimit !== limit ? this.enforceStateLimit(limit) : 0;
        // Keeping the oldest positions can evict just the entry we tried to add.
        if (!existing && removed === 1 && !this.ephemeralStates[fileId]) return;
        if (changed || removed > 0) this.markDirty();
    }

    private enforceStateLimit(limit: number): number {
        this.checkedLimit = limit;
        if (limit <= 0) return 0;

        const entries = Object.entries(this.ephemeralStates);
        if (entries.length <= limit) return 0;

        const keepOldest = this.plugin.settings.restoreScrollAge;
        entries.sort(([, a], [, b]) =>
            keepOldest ? a.timestamp - b.timestamp : b.timestamp - a.timestamp,
        );
        this.ephemeralStates = Object.fromEntries(entries.slice(0, limit));
        return entries.length - limit;
    }
}
