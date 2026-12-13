# Changelog

## 1.3.0 · 2026-12-13

### 更新日志

- 新增可选功能「开启 inline widget」（默认关闭）：开启后，文档包主文档中独立成行、指向 `./assets/` 的纯单文件 HTML 标准嵌入（如 `![标题](./assets/demo.html)`）会在隔离的离线沙箱（仅 `allow-scripts`，`connect-src 'none'`）中渲染，同时支持实时预览与阅读视图。
- 支持 Obsidian 风格的 `|` 修饰参数，可配置固定高度（如 `400` 或 `auto`）、主题模式（`light` / `dark` / `auto`）与加载策略（`visible` / `click` / `eager`），并自动同步 Obsidian 明暗主题变量、按内容自适应高度，在滚出视口时自动暂停 `requestAnimationFrame`。
- 组件卡片内置重新加载、全屏模态窗查看、打开 HTML 源文件以及实时预览一键切换编辑嵌入语法按钮；修改 `./assets/` 下的 HTML 文件时自动刷新。
- 开启该开关后，向文档包拖入或粘贴 `.html` / `.htm` 文件会自动插入 `![name](./assets/name.html)` 嵌入链接；文件重命名、文档包改名及跨文档包复制/剪切传递附件均复用原生标准嵌入机制，关闭插件后笔记仍保持纯标准 Markdown。

适用于 Obsidian 1.8.7 及以上版本，支持桌面端和移动端。

### Changes

- Added an opt-in **Enable inline widgets** setting (off by default): when enabled, standalone Markdown embeds pointing to single-file `.html` assets under `./assets/` (such as `![Title](./assets/demo.html)`) render inside bundle main notes in both Live Preview and Reading view within an isolated offline sandbox (`sandbox="allow-scripts"`, `connect-src 'none'`).
- Supported optional Obsidian-style pipe modifiers after `|` for fixed height (`400` or `auto`), theme (`light`, `dark`, `auto`), and loading mode (`visible`, `click`, `eager`), with automatic Obsidian theme variable syncing, content-driven auto-resizing, and offscreen `requestAnimationFrame` pausing.
- Added a widget toolbar with reload, fullscreen modal view, open HTML source file, and Live Preview quick-edit controls, plus automatic reloads when the underlying `./assets/*.html` file changes.
- Dragging or pasting `.html` / `.htm` files into a bundle now inserts `![name](./assets/name.html)` automatically when **Enable inline widgets** is enabled; renames and cross-bundle copy/cut transfers work natively with standard Markdown embeds, leaving notes plain and portable when disabled.

Requires Obsidian 1.8.7 or later on desktop or mobile.

## 1.2.3 · 2026-12-12

### 更新日志

- 跨文档包剪切并粘贴成功后，源文档包 `assets/` 中已不再被引用的原附件会自动移入回收站，避免旧文档包残留孤立文件；仍被源笔记正文、封面（`bundle-cover`）或其他笔记引用的附件会自动保留。剪切后的剪贴板内容仍支持继续二次粘贴到其他文档包或粘回原文档包。
- 编辑视图复制/剪切后新增纯文本兜底匹配，即使使用 `Cmd/Ctrl+Shift+V` 无格式粘贴、系统剪贴板管理工具或移动端剪贴板剥离自定义 MIME 格式，跨文档包粘贴仍能正常转移附件。
- 扩展跨文档包附件解析范围：除标准 Markdown/Wiki 图片嵌入外，现已支持未编码空格的 Markdown 路径、带 `?` 查询参数与 `#` 锚点的链接、HTML 媒体标签（`<img>`、`<video>`、`<audio>`、`<source>`），以及 PDF、音视频、文档、压缩包等非图片本地附件（嵌入和普通链接均支持）。
- 修复多项边界场景：支持阅读视图中仅框选单张图片或选区起止位于嵌入块内部、多光标与行级复制、嵌套编辑器与弹出窗口兼容性，并在复制普通笔记或无附件内容时清空旧剪贴板片段。

适用于 Obsidian 1.8.7 及以上版本。

### Changes

- Cutting a passage between bundles now moves unreferenced original attachments in the source bundle’s `assets/` folder to trash after a successful paste, preventing orphaned leftovers. Files still referenced elsewhere in the source note (including `bundle-cover` and frontmatter) or by other notes are preserved, and the clipboard remains usable for subsequent pastes into other bundles or back into the source.
- Added a plain-text fallback for editor copies and cuts so cross-bundle attachment transfer continues to work with paste-without-formatting (`Cmd/Ctrl+Shift+V`), clipboard managers, and mobile clipboards that strip custom MIME types.
- Expanded cross-bundle attachment parsing beyond standard image embeds to support unencoded spaces in Markdown paths, query/fragment suffixes, HTML media tags (`<img>`, `<video>`, `<audio>`, `<source>`), and non-image local attachments (such as PDFs, audio, video, and archives, in both embed and regular link syntax).
- Fixed edge cases including Reading view selections inside a single image/media embed, multi-cursor and linewise copies, nested editors and popout windows, and stale snippet invalidation after copying from normal notes.

Requires Obsidian 1.8.7 or later.

## 1.2.2 · 2026-11-30

### 更新日志

- 在同一仓库的文档包之间复制或剪切图文时，粘贴会将嵌入的本地图片复制到目标包的 `assets/` 并更新链接。编辑视图支持复制和剪切，阅读视图也支持复制。此功能沿用「接管文档包内的附件粘贴与拖入」开关。
- 剪切会移除源笔记中的选中段落。原图保留在源包里，其他引用和撤销剪切都可以继续使用它。
- 目标包中同名且内容相同的图片会被复用，同名但内容不同的图片会自动加编号。若某张图片复制失败，正文仍会粘贴，并保留指向该源图的链接。

适用于 Obsidian 1.8.7 及以上版本。

### Changes

- Copy or cut a passage between bundles in the same vault. Pasting copies embedded local images into the destination’s `assets/` folder and updates their links. Copy is available in editing and reading views. Cut is available in the editor. Both use the existing **Handle pasted and dropped attachments in bundles** setting.
- Cutting removes the selected passage. Its original images stay in the source bundle so other references and undo still work.
- Pasting reuses identical images with the same name and adds a numbered suffix when the contents differ. If an image cannot be copied, the passage still pastes with a link to the source image.

Requires Obsidian 1.8.7 or later.

## 1.2.1 · 2026-11-29

### 更新日志

- 手机上轻点封面即可打开操作面板，日常阅读时照片上的按钮会收起。没有封面的文档包会显示「＋ 添加封面」，可以从设备、文档包、仓库或维基共享资源选图。
- 新增默认开启的「启用封面效果」。关闭后会隐藏封面、操作入口和自动添加选项，并中止正在下载的原图。重新开启即可恢复已有封面。「创建文档时自动添加网络封面」只控制新建文档包，关闭后仍可手动添加网络照片。
- 网络封面按窗格宽度和屏幕像素密度加载预览，手机最高 1280 像素宽，桌面最高 1920 像素宽。已有网络封面也会使用预览图。
- 点击「保存为本地封面」会下载原图并显示进度。同一篇笔记在多个窗格打开时只下载一次，失败后可以重试。

适用于 Obsidian 1.8.7 及以上版本，支持桌面端和移动端。

### Changes

- Tap a cover on mobile to open its actions. The photo stays clear while reading. A bundle without a cover shows a single **＋ Add cover** button with device, bundle, vault and Wikimedia Commons image choices.
- **Enable page covers** is on by default. Turning it off hides covers, their controls and the automatic-cover setting, and cancels active original downloads. Turning it back on restores existing covers. **Automatically add a network cover when creating a document** controls new bundles only. Manual photo selection is available whenever page covers are enabled.
- Existing and new network covers load previews sized for the pane and screen density, up to 1280 pixels wide on mobile and 1920 on desktop.
- **Save as local cover** downloads the original photo with progress feedback. All panes showing the same note share one download. Failed downloads can be retried.

Requires Obsidian 1.8.7 or later on desktop or mobile.

## 1.2.0 · 2026-11-29

### 更新日志

- 无图片的文档包可直接从设备选封面，已有图片的包可从缩略图中选择。「从仓库导入…」支持复制其他笔记的图片，「更换封面」支持在开启网络封面时随机换图。
- 新增默认关闭的「自动添加网络图片封面」。新建文档包或换图时会实时从维基共享资源随机选择一张横向 CC0 风景照片，换图时只排除当前封面。
- 已有文档包可以从页头添加网络封面。封面紧贴路径栏，铺满窗格，高度为窗口可视高度的 30%，最高 280 像素。
- 网络封面可以一键保存为本地封面，离线也能显示同一张照片。
- 仅有封面属性时，页内自动隐藏笔记属性区。
- 本地封面跟随包内文件和子目录改名。导入期间再次选择或移除封面，以最后一次操作为准。首次网络选图超过 30 秒后可重试。

### Changes

- Pick a device image directly for an empty bundle or reuse a bundle thumbnail. Import other vault images explicitly, and switch to another random photo from the change menu when network covers are enabled.
- Opt in to a live Wikimedia Commons search for a random landscape-format CC0 nature photo when creating a bundle or changing the cover. Changing the cover excludes only the current photo.
- Add a network cover to an existing bundle from its header. Covers span the pane below the path bar and use 30% of the viewport height, up to 280 px.
- Save the current network photo as a local cover for offline use.
- Hide in-page Properties when the cover is the only property.
- Track local cover renames within the bundle, respect newer selections during imports, and allow retrying an initial network search after 30 seconds.

## 1.1.8 · 2026-11-29

### 更新日志

- 在「文档包标记样式」旁新增实时预览。切换样式时，「项目笔记」会立即展示所选效果。
- 修复从设置窗口切换样式后，点击文件树中的文档包无法打开主笔记的问题。
- 左侧 Badge 现在按文字行高垂直居中，并与同级文件夹图标对齐。

适用于 Obsidian 1.8.7 及以上版本，支持桌面端和移动端。

### Changes

- Added a live preview beside **Bundle marker style**. The sample note updates as you select a style.
- Fixed an issue where changing the marker style from the Settings window could prevent bundle clicks in the Files pane from opening the main note.
- Centered the left badge vertically on the text line while keeping it aligned with sibling folder icons.

Requires Obsidian 1.8.7 or later on desktop or mobile.

## 1.1.7 · 2026-11-28

### 更新日志

- 在「文档包标记样式」中可选择「左侧 Badge」或「右侧 Badge」。左侧的小包裹与同级文件夹图标对齐，点击即可打开文档包。右侧的小包裹显示在名称后面。
- 此前使用小图标 Badge 的用户升级后默认沿用右侧位置。文字 Badge、加粗标题和不展示仍可选择。

适用于 Obsidian 1.8.7 及以上版本，支持桌面端和移动端。

### Changes

- Choose **Left badge** or **Right badge** under **Bundle marker style**. The left badge lines up with sibling folder icons and opens the bundle when clicked. The right badge appears after the bundle name.
- Existing icon badge users keep the right-side placement on upgrade. Text badge, bold title, and no marker remain available.

Requires Obsidian 1.8.7 or later on desktop or mobile.

## 1.1.6 · 2026-11-28

### 更新日志

- 修复文件列表中文档包标记偶尔延迟更新的问题。新建、删除或移动文件后，相关文件夹会自动显示或移除标记。展开文件夹时，即使 Obsidian 稍后才填入路径，也能识别文档包。
- 减少大型仓库同步和批量导入时的刷新开销。插件按需检查文件树已渲染的文件夹，复用识别结果。跨目录移动文件时，只清除相关目录的缓存。

适用于 Obsidian 1.8.7 及以上版本，支持桌面端和移动端。

### Changes

- Fixed delayed bundle markers in the Files pane. Creating, deleting, or moving a file now updates the affected folders automatically. Bundles are also recognized when Obsidian fills in a row’s path after the folder is expanded.
- Reduced refresh work during sync and bulk imports in large vaults. The plugin checks rendered folders on demand and caches the results. Moving a file between folders clears the cache entries for the affected folders.

Requires Obsidian 1.8.7 or later on desktop or mobile.
