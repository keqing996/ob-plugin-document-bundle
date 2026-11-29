import { FuzzySuggestModal, Modal, TFile, Vault } from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { isImageFilename } from "../core/path";

export function importVaultCover(plugin: DocumentsBundlePlugin, select: (file: TFile) => void): void {
  new VaultImagePicker(plugin, select).open();
}

export function chooseLocalCover(
  plugin: DocumentsBundlePlugin, folderPath: string, select: (file: TFile) => void, browse: () => void
): void {
  const folder = plugin.app.vault.getFolderByPath(folderPath);
  const images: TFile[] = [];
  if (folder) {
    Vault.recurseChildren(folder, entry => {
      if (entry instanceof TFile && isImageFilename(entry.name)) images.push(entry);
    });
  }
  // Keep the native picker within the original click's user activation.
  if (!images.length) { browse(); return; }
  images.sort((a, b) => a.path.localeCompare(b.path));
  new BundleImageGallery(plugin, folderPath, images, select, browse).open();
}

class BundleImageGallery extends Modal {
  constructor(private readonly plugin: DocumentsBundlePlugin, private readonly folderPath: string,
    private readonly images: TFile[], private readonly select: (file: TFile) => void, private readonly browse: () => void) {
    super(plugin.app);
  }

  onOpen(): void {
    this.setTitle(this.plugin.t("cover.gallery"));
    const actions = this.contentEl.createDiv({ cls: "documents-bundle-gallery-actions" });
    const device = actions.createEl("button", { text: this.plugin.t("cover.device") });
    device.onclick = () => { this.close(); this.browse(); };
    const fromVault = actions.createEl("button", { text: this.plugin.t("cover.import") });
    fromVault.onclick = () => { this.close(); importVaultCover(this.plugin, this.select); };

    const grid = this.contentEl.createDiv({ cls: "documents-bundle-gallery" });
    for (const file of this.images) {
      const label = file.path.slice(this.folderPath.length + 1);
      const tile = grid.createEl("button", { cls: "documents-bundle-gallery-tile", attr: { title: label } });
      const img = tile.createEl("img", { attr: { alt: "", loading: "lazy" } });
      img.src = this.app.vault.getResourcePath(file);
      tile.createSpan({ text: label });
      tile.onclick = () => { this.close(); this.select(file); };
    }
  }

  onClose(): void { this.contentEl.empty(); }
}

class VaultImagePicker extends FuzzySuggestModal<TFile> {
  constructor(plugin: DocumentsBundlePlugin, private readonly select: (file: TFile) => void) {
    super(plugin.app);
    this.setPlaceholder(plugin.t("cover.searchVault"));
  }
  getItems(): TFile[] { return this.app.vault.getFiles().filter(file => isImageFilename(file.name)); }
  getItemText(file: TFile): string { return file.path; }
  onChooseItem(file: TFile): void { this.select(file); }
}
