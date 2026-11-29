import { getFrontMatterInfo, parseYaml, stringifyYaml, TFile, type TAbstractFile } from "obsidian";
import { COVER_PROPERTY, localCoverPath } from "../core/cover";
import { isImageFilename, joinVaultPath } from "../core/path";
import type DocumentsBundlePlugin from "../main";
import { BUNDLE_ASSETS_FOLDER_NAME } from "../settings";

/** Follow file and subfolder renames inside the same bundle, even when the note is closed. */
export async function syncRenamedCover(plugin: DocumentsBundlePlugin, entry: TAbstractFile, oldPath: string, signal: AbortSignal): Promise<void> {
  if (entry instanceof TFile && !isImageFilename(entry.name)) return;
  const { vault } = plugin.app;
  const newPath = entry.path;
  for (let assets = entry.parent; assets?.parent; assets = assets.parent) {
    if (assets.name !== BUNDLE_ASSETS_FOLDER_NAME || !oldPath.startsWith(assets.path + "/")) continue;
    const folder = assets.parent;
    const note = vault.getFileByPath(joinVaultPath(folder.path, folder.name + ".md"));
    if (!note || !plugin.getBundleInfoForFile(note)) continue;
    const before = oldPath.slice(assets.path.length + 1);
    const after = newPath.slice(assets.path.length + 1);
    await vault.process(note, text => {
      if (signal.aborted) return text;
      const info = getFrontMatterInfo(text);
      if (!info.exists || !info.frontmatter.includes(COVER_PROPERTY)) return text;
      const fields = parseYaml(info.frontmatter) as Record<string, unknown> | null;
      const value = fields?.[COVER_PROPERTY];
      if (!fields || typeof value !== "string") return text;
      const path = localCoverPath(value);
      if (!path || (path !== before && !path.startsWith(before + "/"))) return text;
      fields[COVER_PROPERTY] = "./assets/" + after + path.slice(before.length);
      return text.slice(0, info.from) + stringifyYaml(fields) + text.slice(info.to);
    });
  }
}
