# Scrolling Local

A personal fork of [Scrolling](https://github.com/omeyenburg/obsidian-scrolling) for [Obsidian](https://obsidian.md/). It keeps your reading position and editing position independently. If you scroll away from your cursor to read, you can reopen the note where you were reading and resume editing at the saved cursor.

[Install the fork](#installation) and choose **Remember Scroll Position → Mode → Restore scroll and cursor positions**. The default mode starts at the top.

## Overview

- **Centered Cursor**: Keep cursor centered while editing
- **Remember Scroll Position**: Auto-save and restore scroll/cursor position
- **Horizontal Scrolling**
    - **Code Wrapping**: Prevent code wrapping
    - **MathJax**: Sideways scrolling of long inline MathJax
    - **File Tree**: Sideways scrolling in the file tree
- **Scroll buttons & Shortcuts**
    - **Scroll buttons & Quick commands**: Adds buttons for navigating to the top and bottom of the note
    - **Shortcuts for Reading Mode**: Vim-like navigation shortcuts in reading mode
- **Scrollbar appearance**: Always hide or show scrollbars, or dynamically show during scroll
- **Line Length**: Change maximum line width for readability

All features are **optional** and **fully configurable** in plugin settings.

## Features

### Centered Cursor

- Automatically scrolls the view to keep the text cursor near the center while editing or navigating
- Also known as 'typewriter mode', 'cursor surrounding lines' in VSCode or 'scrolloff' in Vim
- Configurable trigger distance and animation smoothness
- Works seamlessly with Markdown tables and Vim mode

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/followcursor.webp" alt="Centered cursor preview" style="max-width: 640px; width: 100%; height: auto;">

### Code Wrapping

- Disable code wrapping and allow horizontal scrolling
- Works in both source mode and preview mode

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/codeblock.webp" alt="Code blocks preview" style="max-width: 640px; width: 100%; height: auto;">

### Remember Scroll Position

In the Markdown editor, combined mode restores the viewport and the cursor or selection. The cursor can stay off-screen. Centered Cursor pauses during restoration and resumes when you navigate or edit.

| How you open a note | Behavior in combined mode |
| --- | --- |
| File explorer, Quick Switcher or an empty tab | Opens at the saved position when available |
| Plain wikilink | Uses the saved position if **Enable for link use** is on |
| Heading or block link | Follows the specified target |
| Back or Forward | Uses the history entry's viewport when available |
| Background preview, such as Lynx keyboard navigation | Leaves keyboard focus in the navigator |
| Another split | Uses that split's saved position |

**Enable for link use** also applies to plugins that open files through Obsidian's link API. For example, turn off **Scroll to match** in Omnisearch if you want to resume reading instead of jumping to a search hit. A plugin that moves the cursor after opening can still change the viewport.

**Store positions in file** writes to `scrolling-positions.json` in the plugin directory by default. Turning this off stops writes. Existing positions can still load at startup. Split positions are keyed by workspace layout, so rearranging splits can change which position is used.

Reading view, Bases and mobile PDFs support scroll restoration only. **Scroll retry delay** applies to scroll-only and bottom modes in the Markdown editor.

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/restorescroll.webp" alt="Restore scroll preview" style="max-width: 640px; width: 100%; height: auto;">

### Horizontal Scrolling of Inline MathJax

- Make inline MathJax expressions scrollable
- This prevents long formulas from extending the viewport

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/mathjax.webp" alt="MathJax preview" style="max-width: 640px; width: 100%; height: auto;">

### Horizontal Scrolling in File Tree

- Allow horizontal scrolling in the file tree to see long file names
- Desktop only

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/filetree.webp" alt="Filetree preview" style="max-width: 640px; width: 100%; height: auto;">

### Scrollbar Customization

- Adjust visibility: always show, show while scrolling, or hide
- Adjust scrollbar width (Linux only)

### Line Length

- Set the maximum line length as pixels, characters or percentage

<img src="https://raw.githubusercontent.com/omeyenburg/obsidian-scrolling/refs/heads/master/preview/linelength.webp" alt="Line length preview" style="max-width: 640px; width: 100%; height: auto;">

### Reading Mode Keybinds

Enable Vim-like keybinds in reading mode:

- **j** - Scroll down one line
- **k** - Scroll up one line
- **d** - Scroll down half a page
- **u** - Scroll up half a page
- **G** - Jump to bottom
- **g** - Jump to top

## Installation

Use Obsidian 1.13.0 or later. Disable the original **Scrolling** plugin before enabling **Scrolling Local** so both plugins do not manage the same editor.

With Node.js and npm installed, run the following from the vault's `.obsidian/plugins` directory. The fork's changes are on the `feature/cursor-restoration` branch.

```sh
git clone --branch feature/cursor-restoration https://github.com/ArttuLai/obsidian-scrolling.git scrolling-local
cd scrolling-local
npm ci
npm run build
```

Restart Obsidian and enable **Scrolling Local** under **Settings → Community plugins**. For a manual installation on another device, copy `manifest.json`, `main.js` and `styles.css` into `.obsidian/plugins/scrolling-local/`.

See [Development and testing](CONTRIBUTING.md) for the local workflow. [Upstream releases](https://github.com/omeyenburg/obsidian-scrolling/releases) describe the original plugin.

## Similar Projects

If you're interested in scrolling enhancements, you might also like:

- [Obsidian Scroll Speed](https://github.com/flolu/obsidian-scroll-speed)
- [Obsidian Scroll Offset](https://github.com/lijyze/scroll-offset)
- [Obsidian Scroll Control](https://github.com/zxai-io/obsidian-scroll-control)
- [Typewriter Mode for Obsidian](https://github.com/davisriedel/obsidian-typewriter-mode)
- [Typewriter Scroll Obsidian Plugin](https://github.com/deathau/cm-typewriter-scroll-obsidian)

## License

MIT License. See [LICENSE](LICENSE) for details.
