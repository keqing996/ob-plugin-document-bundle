import type { MarkdownView, TFile } from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { COVER_PROPERTY, isNetworkCover } from "../core/cover";
import { commonsOriginalUrl } from "../core/commons-photos";
import { getAvailableFilename } from "../core/naming";
import { joinVaultPath } from "../core/path";
import { downloadOriginal } from "./cover-download";

const extensions: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "image/avif": "avif", "image/bmp": "bmp", "image/svg+xml": "svg"
};

export async function localizeNetworkCover(
  plugin: DocumentsBundlePlugin, view: MarkdownView, note: TFile, url: string, isCurrent: () => boolean,
  signal: AbortSignal, onProgress: (bytes: number, total: number) => void, onSaving: () => void
): Promise<boolean> {
  if (!isNetworkCover(url) || !isCurrent()) return false;
  const { vault, fileManager } = plugin.app;
  let created: TFile | undefined;
  let committed = false;
  try {
    const { bytes, type } = await downloadOriginal(commonsOriginalUrl(url), signal, onProgress);
    if (!isCurrent()) return false;
    onSaving();
    const extension = extensions[type];
    if (!extension) throw new Error("Invalid photo response");

    // Decode a temporary preview before writing the original bytes to the vault.
    const preview = new Image();
    const objectUrl = URL.createObjectURL(new Blob([bytes], { type }));
    try {
      preview.src = objectUrl;
      await preview.decode();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    if (!isCurrent()) return false;
    if (view.file === note && view.getMode() === "source") await view.save();
    const bundle = plugin.getBundleInfoForFile(note);
    if (!bundle || vault.getFileByPath(note.path) !== note) return false;
    await plugin.ensureFolder(bundle.assetsFolderPath);
    const name = await getAvailableFilename({ exists: path => plugin.pathExists(path) }, bundle.assetsFolderPath, `cover.${extension}`);
    if (!isCurrent()) return false;
    created = await vault.createBinary(joinVaultPath(bundle.assetsFolderPath, name), bytes);
    const image = created;
    let selected = false;
    await fileManager.processFrontMatter(note, (properties: Record<string, unknown>) => {
      // A user may have changed the cover or moved the bundle while the photo was downloading.
      if (!isCurrent() || properties[COVER_PROPERTY] !== url || !image.parent || image.parent.path !== plugin.getBundleInfoForFile(note)?.assetsFolderPath) return;
      properties[COVER_PROPERTY] = "./assets/" + name;
      selected = true;
    });
    committed = selected;
    return committed;
  } finally {
    if (created && !committed) await fileManager.trashFile(created);
  }
}
