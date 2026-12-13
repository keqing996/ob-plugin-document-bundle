# Documents Bundle

English | [简体中文](README.zh-CN.md)

Keep an Obsidian note and its attachments together, and give the page a Notion-style photo cover.

In Notion, you paste an image or drop a PDF and it simply belongs to the page. No attachment folder housekeeping, no "where did that file go?", no little chores stealing focus from writing.

Documents Bundle brings that same low-friction feeling to Obsidian. Each Markdown note can live as a small self-contained bundle:

```text
Project Brief/
  Project Brief.md
  assets/        # optional until attachments are added
```

Paste an image, drop a PDF, migrate an old local attachment link, and the file lands next to the note instead of wandering off into a vault-wide attachments folder. It feels page-native, but stays plain, portable, and easy to inspect.

## Screenshots

![A bundle in the Files pane and its Markdown note and attachments in the system file manager](images/image.png)

## What It Does

- Creates bundle documents from Obsidian's native file menu.
- Adds a local photo or a random Wikimedia Commons cover above a bundle’s title. A network photo can be saved into the bundle for offline use.
- Converts existing Markdown files into bundle folders.
- Saves pasted and dropped files into the active bundle's `assets/` folder.
- Copies or moves local attachments across bundles when copying or cutting passages between bundles.
- Inserts portable relative Markdown links like `./assets/sketch.png`.
- Migrates old local attachment links into the bundle and rewrites the note.
- Keeps bundle folder renames in sync with the main Markdown file.
- Marks bundle folders in Obsidian's Files pane, so they read like one document object.

## Why Use It

Obsidian is great at plain files. Attachments are where things can get messy.

Documents Bundle is for notes that should travel with their supporting files: project briefs, research notes, client docs, writing drafts, class notes, anything with screenshots, PDFs, audio, or diagrams attached.

The bundle stays boring on purpose:

```text
Document/
  Document.md
  assets/
    image.png
    brief.pdf
```

No database. No custom archive format. No lock-in. If the plugin is disabled, the folder is still just a folder. A folder with only `Document.md` is already a bundle; if `assets/` is missing, it appears when attachments are added.

## Usage

### Create a Bundle

In Obsidian's Files pane, right-click a folder, choose **New bundle document here**, and name the note.

![Create Study Notes from a folder’s context menu](images/create-bundle.gif)

```text
Project Brief/
  Project Brief.md
  assets/
```

### Add a local cover

In Live Preview or Reading view, click **Add local cover** on desktop. On mobile, tap **＋ Add cover** to choose a device image, a bundle image, a vault image or a random network photo.

- If the bundle has no images, the device file picker opens directly. The chosen image is saved in `assets/`.
- If the bundle already has images, choose a thumbnail to reuse a file from `assets/` or its subfolders. **Browse this device…** lets you add another image. Renaming the cover file or its subfolder in Obsidian updates the path in the note.
- To use a photo from another note, choose **Import from vault…** and search by filename or path. The plugin copies the selected image into this bundle and keeps the original in place.

![Select a bundle thumbnail, see the cover, and open the Change cover menu](images/add-local-cover.gif)

Hover over a cover to see **Change cover** and **Remove cover**. On mobile, tap the photo or choose **Edit cover** from the page’s **···** menu to open the action sheet. Removing a cover keeps the local image file. Covers span the pane and use 30% of the viewport height, up to 280 px. If `bundle-cover` is the only property, the in-page Properties section is hidden. Use **Add file property** in the command palette to add another field.

### Automatically add a network cover

Enable **Settings → Documents Bundle → Automatically add a network cover when creating a document**, then choose **New bundle document here** from a folder menu. The note opens immediately while the plugin searches Wikimedia Commons for a random, landscape-format CC0 nature photo. The note stores the original URL and keeps it when reopened or renamed. The preview fits the pane and screen density, up to 1280 pixels wide on mobile and 1920 on desktop.

![Enable network covers and create Trail Journal with a full-width photo](images/automatic-network-cover.gif)

For an existing bundle, click **Add network cover** above the title or use **Change cover → Use another random network photo** to switch photos. Manual selection is available whenever page covers are enabled. On mobile, tap **Add cover** or tap the photo and choose **Random network photo**. Each search excludes only the current photo, so an earlier photo can appear again. The current cover stays visible until the new photo has loaded. Adding or changing a network cover times out after 30 seconds and can be retried. A failed replacement keeps the original cover.

### Save a network cover for offline use

Hover over the photo on desktop or tap it on mobile, then choose **Save as local cover**. The plugin downloads the original photo at full resolution. It shows download progress and disables saving across all panes for that bundle until it finishes. It writes the original to the bundle’s `assets/` folder and replaces the URL in `bundle-cover` with a relative path such as `./assets/cover.jpg`. The cover then travels with the bundle and opens offline.

![Save the displayed network photo and see its local path in Source mode](images/save-network-cover-locally.gif)

Random selection queries `commons.wikimedia.org`. Previews usually load from `thumb.wikimedia.org`. Saving the original uses `upload.wikimedia.org`. The source link opens the Commons file page with the creator and license. If the selected image fails to load, click **Retry** when the connection returns to load the same photo.

### Convert an Existing Note

Right-click a Markdown file in the Files pane and choose **Convert to bundle**.

The plugin moves the note into a same-named folder and creates `assets/`. If it finds local attachments to move, it first shows their source and destination paths for confirmation, then moves them into the bundle and rewrites their links.

![Convert My Life into a bundle and move its image into assets](images/convert-note.gif)

### Paste or Drop Attachments

When the active editor is a bundle's main document, pasted and dropped files are saved into that bundle's `assets/` folder.

```markdown
![](./assets/sketch.png)
[contract.pdf](./assets/contract.pdf)
```

Copy or cut a passage from one bundle and paste it into another in the same vault to transfer its local attachments (images and other bundled files, across Markdown, Wiki, and HTML media links including paths with unencoded spaces) into the destination’s `assets/` folder. Works across editing views (including multi-cursor, linewise, and plain-text paste such as `Cmd/Ctrl+Shift+V` or clipboard managers that strip custom formats) as well as Reading view copies (including selecting a single image or media embed). Copying keeps the source files; cutting removes the selected text and moves any unreferenced attachments out of the source `assets/` folder (into trash) once pasted, while keeping files still referenced elsewhere in the source note (including its cover) or by other notes. Matching files are reused, and different files with the same name receive a numbered suffix. Web images keep their URLs. This follows the **Handle pasted and dropped attachments in bundles** setting.

Normal notes are left alone. If the current file is not a bundle main document, Obsidian handles paste and drop as usual.

![Paste an image into the note body and find it in the bundle’s assets folder](images/paste-attachment.gif)

### Rename a Bundle

Rename the note from its inline title or the Files pane. The folder and note take the same name. Links to local attachments keep their `./assets/` paths, and links from other notes update automatically without a confirmation prompt.

![Rename My Study and watch its link update in Reading List](images/rename-bundle.gif)

### Migrate Existing Attachments

Right-click a bundle folder and choose **Migrate attachments to bundle**.

Review the source and destination paths before confirming. The plugin moves the listed files into `assets/` and updates this note’s links. If another note uses an original path, its link may need updating too.

### Inline Widgets (Optional)

Enable **Settings → Documents Bundle → Enable inline widgets** (off by default) to render standalone Markdown embeds pointing to single-file `.html` widgets inside the active bundle's `./assets/` folder inside an isolated offline sandbox (`sandbox="allow-scripts"`, `connect-src 'none'`):

```markdown
![Spring Lab](./assets/spring-lab.html)
![Harmonic Oscillator|400,light,click](./assets/spring-lab.html)
```

- Only pure self-contained single-file HTML files under `./assets/` are rendered in bundle main documents.
- Optional Obsidian-style modifiers after `|` control fixed height (`400` or `auto`), theme (`light`, `dark`, `auto`), and loading mode (`visible`, `click`, `eager`).
- Dragging or pasting an `.html` file into a bundle inserts `![name](./assets/name.html)` automatically when **Enable inline widgets** is turned on, and native link updates on rename plus cross-bundle copy/cut attachment transfers work automatically.

![Enable inline widgets and run a sandboxed HTML physics demo in Live Preview, fullscreen, and Reading view](images/inline-widget.gif)

## Settings

- **Enable page covers** is on by default. Turning it off hides existing covers, removes cover actions and skips cover selection on creation. Turning it back on restores existing covers and the saved automatic-cover preference.
- **Automatically add a network cover when creating a document** appears when page covers are enabled and is off by default. It enables random covers for new bundles. You can manually add or change a network cover with either setting.
- **Handle pasted and dropped attachments in bundles** saves incoming files to the active bundle's `assets/` folder, and copies or moves local attachments when pasting passages copied or cut from another bundle.
- **Enable inline widgets** is off by default. When enabled, standalone embeds like `![Title](./assets/demo.html)` in bundle main documents render single-file HTML widgets inside an isolated offline sandbox.
- **Enhance native File Explorer** marks bundle folders, hides bundle internals visually, and opens the main document when the bundle title is clicked.
- **Bundle marker style** lets bundle folders show no marker, a package icon in the folder icon position or after the bundle name, a bold title, or a `Bundle` text badge. The example next to the dropdown updates as you choose a style.

## Mobile Support

Documents Bundle is not desktop-only. Core bundle operations and attachment handling use Obsidian vault APIs and work on mobile.

Opening an `assets/` folder in the operating system file browser is desktop-only. On mobile, or in any environment without a system file-browser API, the plugin shows the vault path instead.

## Limitations

- The native File Explorer enhancement is visual only. It does not modify Obsidian core files or change your vault structure.
- Bundle internals are ordinary files. Other plugins, sync tools, and file managers can still see and edit them.
- The Files pane enhancement depends on Obsidian's current file-explorer DOM structure. If Obsidian changes that structure, disable **Enhance native File Explorer** until the plugin is updated.
- Attachment migration only rewrites links it can safely resolve to local vault files.
