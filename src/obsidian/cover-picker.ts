import { FuzzySuggestModal, Modal, setIcon, TFile, Vault } from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { isImageFilename } from "../core/path";
import { commonsOriginalUrl } from "../core/commons-photos";
import { isNetworkCover } from "../core/cover";

export const coverImageTypes = "image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp,image/svg+xml";

export function commonsFilePage(url: string): string {
  return "https://commons.wikimedia.org/wiki/File:" + new URL(commonsOriginalUrl(url)).pathname.split("/").pop();
}

// The setting can change in another window while a picker is open.
function openPicker(modal: Modal, signal: AbortSignal): void {
  if (signal.aborted) return;
  const close = () => modal.close();
  const onClose = modal.onClose.bind(modal);
  modal.onClose = () => {
    signal.removeEventListener("abort", close);
    onClose();
  };
  signal.addEventListener("abort", close, { once: true });
  modal.open();
}

export function importVaultCover(plugin: DocumentsBundlePlugin, signal: AbortSignal, select: (file: TFile) => void): void {
  openPicker(new VaultImagePicker(plugin, select), signal);
}

export function chooseLocalCover(
  plugin: DocumentsBundlePlugin, signal: AbortSignal, folderPath: string, select: (file: TFile) => void, browse: () => void
): void {
  const images = bundleImages(plugin.app.vault, folderPath);
  // Keep the native picker within the original click's user activation.
  if (!images.length) { browse(); return; }
  openPicker(new BundleImageGallery(plugin, signal, folderPath, images, select, browse), signal);
}

function bundleImages(vault: Vault, folderPath: string): TFile[] {
  const folder = vault.getFolderByPath(folderPath);
  const images: TFile[] = [];
  if (folder) {
    Vault.recurseChildren(folder, entry => {
      if (entry instanceof TFile && isImageFilename(entry.name)) images.push(entry);
    });
  }
  return images.sort((a, b) => a.path.localeCompare(b.path));
}

class BundleImageGallery extends Modal {
  constructor(private readonly plugin: DocumentsBundlePlugin, private readonly signal: AbortSignal, private readonly folderPath: string,
    private readonly images: TFile[], private readonly select: (file: TFile) => void, private readonly browse?: () => void) {
    super(plugin.app);
  }

  onOpen(): void {
    this.setTitle(this.plugin.t("cover.gallery"));
    if (this.browse) {
      const actions = this.contentEl.createDiv({ cls: "documents-bundle-gallery-actions" });
      const device = actions.createEl("button", { text: this.plugin.t("cover.device") });
      device.onclick = () => { this.close(); this.browse?.(); };
      const fromVault = actions.createEl("button", { text: this.plugin.t("cover.import") });
      fromVault.onclick = () => { this.close(); importVaultCover(this.plugin, this.signal, this.select); };
    }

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

export class CoverSheet extends Modal {
  private saveButton?: HTMLButtonElement;
  constructor(private readonly plugin: DocumentsBundlePlugin, private readonly signal: AbortSignal, readonly note: TFile, readonly value: string,
    private readonly folder: string, private readonly actions: {
      select: (file: File | TFile) => void;
      network: () => void;
      saveLocal: () => void;
      remove: () => void;
      closed: () => void;
    }) { super(plugin.app); }

  onOpen(): void {
    this.containerEl.addClass("documents-bundle-sheet-container");
    this.modalEl.addClass("documents-bundle-sheet");
    const t = this.plugin.t.bind(this.plugin);
    this.setTitle(t(this.value ? "cover.edit" : "cover.addCover"));
    const row = (icon: string, label: string, action: () => void, detail?: string) => {
      const button = this.contentEl.createEl("button", { cls: "documents-bundle-sheet-row" });
      button.type = "button";
      setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
      const text = button.createSpan({ text: label });
      if (detail) text.createEl("small", { text: detail });
      button.onclick = action;
      return button;
    };
    const input = this.contentEl.createEl("input", { type: "file" });
    input.hidden = true;
    input.accept = coverImageTypes;
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) { this.close(); this.actions.select(file); }
    };
    row("image-plus", t("cover.device"), () => input.click());
    const images = bundleImages(this.app.vault, this.folder);
    if (images.length) row("images", t("cover.gallery"), () => {
      this.close();
      openPicker(new BundleImageGallery(this.plugin, this.signal, this.folder, images, this.actions.select), this.signal);
    });
    row("folder-input", t("cover.import"), () => { this.close(); importVaultCover(this.plugin, this.signal, this.actions.select); });
    row("shuffle", t("cover.random"), () => { this.close(); this.actions.network(); }, t("cover.commons"));
    if (isNetworkCover(this.value)) {
      this.saveButton = row("download", t("cover.saveLocal"), this.actions.saveLocal);
      this.saveButton.addClass("is-separated");
      const link = this.contentEl.createEl("a", { cls: "documents-bundle-sheet-row", href: commonsFilePage(this.value) });
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      setIcon(link.createSpan({ attr: { "aria-hidden": "true" } }), "external-link");
      link.createSpan({ text: t("cover.source") });
    }
    if (this.value) row("trash-2", t("cover.remove"), () => { this.close(); this.actions.remove(); }).addClass("is-separated", "is-destructive");
  }

  updateDownload(message?: string): void {
    if (!this.saveButton) return;
    this.saveButton.disabled = !!message;
    this.saveButton.lastElementChild?.setText(message ?? this.plugin.t("cover.saveLocal"));
  }

  onClose(): void { this.contentEl.empty(); this.actions.closed(); }
}
