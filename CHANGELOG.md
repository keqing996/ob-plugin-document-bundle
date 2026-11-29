# Changelog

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
