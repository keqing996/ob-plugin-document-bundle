import { Component, MarkdownView, Menu, Notice, Platform, requestUrl, setIcon, TFile } from "obsidian";
import type { TAbstractFile } from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { COVER_PROPERTY, isNetworkCover, localCoverPath } from "../core/cover";
import { commonsPreviewUrl, coverPreviewWidth, randomCommonsCover, type CommonsResult } from "../core/commons-photos";
import { dirname, isImageFilename, joinVaultPath } from "../core/path";
import { getAvailableFilename } from "../core/naming";
import { chooseLocalCover, commonsFilePage, coverImageTypes, CoverSheet, importVaultCover } from "./cover-picker";
import { loadNetworkCover } from "./cover-replacement";
import { localizeNetworkCover } from "./localize-cover";
import { syncRenamedCover } from "./rename-cover";

/** One header per open Markdown pane, including panes in other windows. */
export class BundleCovers extends Component {
  private readonly panes = new Map<MarkdownView, CoverPane>();
  private readonly selections = new WeakMap<TFile, { kind: "local" | "manual" | "automatic" }>();
  private readonly lifetime = new AbortController();
  private readonly downloads = new Map<TFile, { controller: AbortController; message: string }>();
  private active = false;

  constructor(private readonly plugin: DocumentsBundlePlugin) { super(); }

  onload(): void {
    const { workspace, metadataCache, vault } = this.plugin.app;
    this.active = true;
    const sync = () => {
      if (!this.active) return;
      const open = new Set(workspace.getLeavesOfType("markdown").map(leaf => leaf.view)
        .filter((view): view is MarkdownView => view instanceof MarkdownView));
      for (const [view, pane] of this.panes) {
        if (!open.has(view)) {
          pane.detach();
          this.panes.delete(view);
        }
      }
      for (const view of open) {
        let pane = this.panes.get(view);
        if (!pane) {
          pane = new CoverPane(this.plugin, view, this, this.lifetime.signal);
          this.panes.set(view, pane);
        }
        pane.refresh();
      }
    };
    this.registerEvent(workspace.on("file-menu", (menu, file, source, leaf) => {
      if (source !== "more-options" || !(file instanceof TFile)) return;
      const view = leaf?.view ?? workspace.getActiveViewOfType(MarkdownView);
      if (!(view instanceof MarkdownView) || view.file !== file || !this.plugin.getBundleInfoForFile(file)) return;
      const pane = this.panes.get(view);
      if (!pane?.useTouchControls()) return;
      const value: unknown = metadataCache.getFileCache(file)?.frontmatter?.[COVER_PROPERTY];
      menu.addItem(item => item.setTitle(this.plugin.t(typeof value === "string" && value ? "cover.edit" : "cover.addCover"))
        .setIcon("image").onClick(() => pane.openSheet(file)));
    }));
    this.registerEvent(workspace.on("layout-change", sync));
    this.registerEvent(workspace.on("file-open", sync));
    this.registerEvent(metadataCache.on("changed", file => {
      for (const [view, pane] of this.panes) if (view.file === file) pane.refresh();
    }));
    const assetChanged = (entry: TAbstractFile, oldPath?: string) => {
      for (const [view, pane] of this.panes) {
        const folder = view.file?.parent?.path;
        if (!folder) continue;
        const relevant = (path: string) => path === folder || dirname(path) === folder || path.startsWith(folder + "/assets/");
        if (entry === view.file || relevant(entry.path) || (oldPath && relevant(oldPath))) pane.refresh();
      }
    };
    this.registerEvent(vault.on("create", assetChanged));
    this.registerEvent(vault.on("delete", assetChanged));
    this.registerEvent(vault.on("rename", (entry, oldPath) => {
      assetChanged(entry, oldPath);
      void syncRenamedCover(this.plugin, entry, oldPath, this.lifetime.signal).catch(() => {
        if (this.active) new Notice(this.plugin.t("cover.renameFailed"));
      });
    }));
    this.registerEvent(vault.on("modify", file => {
      if (isImageFilename(file.name)) assetChanged(file);
    }));
    workspace.onLayoutReady(sync);
  }

  beginSelection(note: TFile, kind: "local" | "manual" | "automatic" = "local"): () => boolean {
    this.downloads.get(note)?.controller.abort();
    const selection = { kind };
    this.selections.set(note, selection);
    return () => this.active && this.selections.get(note) === selection;
  }

  private async queryCommons(url: string): Promise<CommonsResult> {
    const response = await requestUrl({ url, headers: {
      "Api-User-Agent": `DocumentsBundle/${this.plugin.manifest.version} (https://github.com/keqing996/ob-plugin-document-bundle)`
    } });
    return response.json as CommonsResult;
  }

  async setNetworkCover(note: TFile, expected: string, view?: MarkdownView, manual = false): Promise<void> {
    const enabled = () => this.active && (manual || this.plugin.settings.autoNetworkCover);
    const pending = this.selections.get(note)?.kind;
    if (!enabled() || pending === "manual" || (pending === "automatic" && !manual)) return;
    const isCurrent = this.beginSelection(note, manual ? "manual" : "automatic");
    const notice = manual ? new Notice(this.plugin.t(expected ? "cover.replacing" : "cover.searching"), 0) : null;
    const pane = view && this.panes.get(view);
    const replacement = expected ? (view?.containerEl.ownerDocument ?? activeDocument).createElement("img") : null;
    try {
      const selection = randomCommonsCover(expected, address => {
        if (!isCurrent() || !enabled()) throw new Error("Cover selection ended");
        return this.queryCommons(address);
      });
      const url = await loadNetworkCover(selection, replacement, pane?.previewWidth() ?? 1280, this.lifetime.signal);
      const { vault, fileManager } = this.plugin.app;
      if (!isCurrent() || !enabled() || vault.getFileByPath(note.path) !== note || !this.plugin.getBundleInfoForFile(note)) return;
      if (view?.file === note && view.getMode() === "source") await view.save();
      await fileManager.processFrontMatter(note, (properties: Record<string, unknown>) => {
        if (!isCurrent() || !enabled() || (properties[COVER_PROPERTY] ?? "") !== expected) return;
        if (pane && view?.file === note) pane.preparedImage = replacement;
        properties[COVER_PROPERTY] = url;
      });
    } catch {
      if (pane && pane.preparedImage === replacement) pane.preparedImage = null;
      if (isCurrent() && enabled()) new Notice(this.plugin.t(expected ? "cover.replaceFailed" : "cover.searchFailed"));
    } finally {
      notice?.hide();
      if (isCurrent()) this.selections.delete(note);
    }
  }

  downloadMessage(note: TFile): string | undefined {
    return this.downloads.get(note)?.message;
  }

  async saveLocal(view: MarkdownView, note: TFile, url: string): Promise<void> {
    if (!this.active || this.downloads.has(note) || !isNetworkCover(url)) return;
    const isCurrent = this.beginSelection(note);
    const job = { controller: new AbortController(), message: this.plugin.t("cover.downloading") };
    this.downloads.set(note, job);
    const updateButtons = () => {
      for (const [view, pane] of this.panes) if (view.file === note) pane.updateDownload();
    };
    updateButtons();
    const notice = new Notice(job.message, 0);
    const update = (message: string) => {
      if (isCurrent() && message !== job.message) {
        job.message = message;
        notice.setMessage(message);
        updateButtons();
      }
    };
    const progress = (bytes: number, total: number) => {
      const amount = total > 0 ? Math.min(100, Math.floor(bytes * 100 / total)) + "%" : Math.round(bytes / 1024) + " KiB";
      update(this.plugin.t("cover.downloadProgress", { progress: amount }));
    };
    try {
      if (await localizeNetworkCover(this.plugin, view, note, url, isCurrent, job.controller.signal, progress,
        () => update(this.plugin.t("cover.saving")))) new Notice(this.plugin.t("cover.savedLocal"));
    } catch {
      if (isCurrent()) new Notice(this.plugin.t("cover.downloadFailed"));
    } finally {
      notice.hide();
      this.downloads.delete(note);
      if (isCurrent()) this.selections.delete(note);
      updateButtons();
    }
  }

  onunload(): void {
    this.active = false;
    this.lifetime.abort();
    for (const job of this.downloads.values()) job.controller.abort();
    for (const pane of this.panes.values()) pane.detach();
    this.panes.clear();
  }
}

class CoverPane {
  preparedImage: HTMLImageElement | null = null;
  private readonly header: HTMLElement;
  private readonly observer: MutationObserver;
  private readonly resizeObserver: ResizeObserver;
  private scrollport: HTMLElement | null = null;
  private owner: TFile | null = null;
  private value: string | undefined;
  private imageUrl: string | undefined;
  private touch = false;
  private sheet?: CoverSheet;

  constructor(private readonly plugin: DocumentsBundlePlugin, private readonly view: MarkdownView, private readonly covers: BundleCovers,
    private readonly signal: AbortSignal) {
    this.header = view.containerEl.ownerDocument.createElement("div");
    this.header.className = "documents-bundle-cover";
    this.observer = new MutationObserver(() => this.refresh());
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.scrollport) return;
      this.fitBanner();
      if (this.value && isNetworkCover(this.value) && this.imageUrl !== commonsPreviewUrl(this.value, this.previewWidth())) {
        this.refresh();
      }
    });
  }

  private watchScrollport(scrollport: HTMLElement | null): void {
    if (this.scrollport !== scrollport) {
      this.resizeObserver.disconnect();
      this.scrollport = scrollport;
      if (scrollport) {
        this.resizeObserver.observe(scrollport);
        this.resizeObserver.observe(this.header);
      }
    }
    this.fitBanner();
  }

  private fitBanner(): void {
    const pane = this.scrollport;
    if (!pane || !pane.clientWidth) return;
    // The header stays in the text column. Only the banner reaches the scrollport edges.
    const column = this.header.getBoundingClientRect();
    const left = pane.getBoundingClientRect().left + pane.clientLeft;
    this.header.setCssProps({
      "--documents-bundle-cover-left": `${left - column.left}px`,
      "--documents-bundle-cover-right": `${column.right - left - pane.clientWidth}px`
    });
  }

  previewWidth(): number {
    const el = this.view.containerEl;
    return coverPreviewWidth(this.scrollport?.clientWidth || el.clientWidth || el.win.innerWidth,
      el.win.devicePixelRatio, this.useTouchControls());
  }

  useTouchControls(): boolean {
    return Platform.isMobile || this.view.containerEl.win.matchMedia("(hover: none) and (pointer: coarse)").matches;
  }

  detach(): void {
    this.sheet?.close();
    this.preparedImage = null;
    this.observer.disconnect();
    this.watchScrollport(null);
    this.view.contentEl.removeClass("documents-bundle-has-cover");
    this.header.querySelector("img")?.removeAttribute("src");
    this.header.remove();
    this.owner = null;
  }

  refresh(): void {
    const file = this.view.file;
    const bundle = file && this.plugin.getBundleInfoForFile(file);
    if (!file || !bundle) {
      this.detach();
      return;
    }

    // Both hosts scroll with the document, independently of the inline-title preference.
    const root = this.view.contentEl;
    const { metadataCache, vault } = this.plugin.app;
    const raw: unknown = metadataCache.getFileCache(file)?.frontmatter?.[COVER_PROPERTY];
    const value = typeof raw === "string" ? raw : "";
    if (this.sheet && (file !== this.sheet.note || value !== this.sheet.value)) this.sheet.close();
    root.toggleClass("documents-bundle-has-cover", Boolean(value));
    const reading = this.view.getMode() === "preview";
    const mode = root.querySelector<HTMLElement>(reading ? ":scope > .markdown-reading-view" : ":scope > .markdown-source-view");
    const host = reading
      ? mode?.querySelector<HTMLElement>(":scope > .markdown-preview-view > .markdown-preview-sizer > .mod-header")
      : mode?.matches(".is-live-preview") && mode.querySelector<HTMLElement>(".cm-sizer");

    this.observer.disconnect();
    // A pane style change can move the text column before the next resize notification.
    this.observer.observe(root, { childList: true, attributeFilter: ["style"] });
    if (mode) {
      // A change between Source and Live Preview toggles a class on this element.
      this.observer.observe(mode, {
        childList: true,
        attributes: true,
        attributeFilter: ["class"],
        subtree: !host && (reading || mode.matches(".is-live-preview"))
      });
    }
    if (!host) {
      this.watchScrollport(null);
      this.header.remove();
      return;
    }
    if (host.firstElementChild !== this.header) host.prepend(this.header);
    // Observe structural changes above the header, not keystrokes inside the editor.
    for (let node: HTMLElement | null = host; node && node !== mode; node = node.parentElement) {
      this.observer.observe(node, { childList: true });
    }

    this.watchScrollport(value ? host.closest<HTMLElement>(".cm-scroller, .markdown-preview-view") : null);
    const path = localCoverPath(value);
    const local = path ? vault.getFileByPath(joinVaultPath(bundle.assetsFolderPath, path)) : null;
    const remote = isNetworkCover(value);
    const url = remote ? commonsPreviewUrl(value, this.previewWidth()) : (local ? vault.getResourcePath(local) : "");
    const touch = this.useTouchControls();
    if (this.owner === file && this.value === value && this.imageUrl === url && this.touch === touch) return;
    this.touch = touch;
    this.owner = file;
    this.value = value;
    this.imageUrl = url;
    this.draw(file, value, url);
  }

  private select(file: TFile, image: File | TFile): void {
    const isCurrent = this.covers.beginSelection(file);
    if (!isCurrent()) return;
    void this.setLocalCover(file, image, isCurrent).catch(() => {
      if (isCurrent()) new Notice(this.plugin.t("cover.failed"));
    });
  }

  updateDownload(): void {
    if (!this.owner) return;
    const message = this.covers.downloadMessage(this.owner);
    const button = this.header.querySelector<HTMLButtonElement>(".documents-bundle-save-local");
    if (button) {
      button.disabled = !!message;
      button.textContent = message ?? this.plugin.t("cover.saveLocal");
    }
    this.sheet?.updateDownload(message);
  }

  private removeCover(file: TFile): void {
    void this.saveProperty(file, null, this.covers.beginSelection(file)).catch(() => new Notice(this.plugin.t("cover.failed")));
  }

  openSheet(file: TFile): void {
    const bundle = this.plugin.getBundleInfoForFile(file);
    if (this.signal.aborted || !bundle || this.view.file !== file || this.sheet) return;
    const raw: unknown = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter?.[COVER_PROPERTY];
    const value = typeof raw === "string" ? raw : "";
    this.sheet = new CoverSheet(this.plugin, this.signal, file, value, bundle.assetsFolderPath, {
      select: image => this.select(file, image),
      network: () => void this.covers.setNetworkCover(file, value, this.view, true),
      saveLocal: () => void this.covers.saveLocal(this.view, file, value),
      remove: () => this.removeCover(file),
      closed: () => { this.sheet = undefined; }
    });
    this.sheet.open();
    this.updateDownload();
  }

  private draw(file: TFile, value: string, url: string): void {
    const header = this.header;
    const t = this.plugin.t.bind(this.plugin);
    const prepared = this.preparedImage?.src === url ? this.preparedImage : null;
    this.preparedImage = null;
    header.empty();
    header.classList.toggle("has-cover", !!value);
    header.classList.toggle("documents-bundle-touch", this.touch);
    header.classList.remove("cover-failed");
    const surface = value ? header.createDiv({ cls: "documents-bundle-cover-banner" }) : header;
    const controls = surface.createDiv({ cls: "documents-bundle-cover-actions" });
    const addButton = (label: string, action: () => void) => {
      const button = controls.createEl("button", { text: label });
      button.type = "button";
      button.onclick = action;
      return button;
    };

    if (this.touch) {
      if (!value) {
        const add = addButton(t("cover.addCover"), () => this.openSheet(file));
        const icon = add.createSpan({ attr: { "aria-hidden": "true" } });
        setIcon(icon, "plus");
        add.prepend(icon);
        add.addClass("documents-bundle-add-cover");
        add.setAttribute("aria-haspopup", "dialog");
        return;
      }
      const tap = surface.createEl("button", { cls: "documents-bundle-cover-tap", attr: {
        type: "button", "aria-label": t("cover.edit"), "aria-haspopup": "dialog"
      } });
      tap.onclick = () => this.openSheet(file);
    } else {
      const input = header.createEl("input", { type: "file" });
      input.hidden = true;
      input.accept = coverImageTypes;
      input.onchange = () => {
        const image = input.files?.[0];
        input.value = "";
        if (image) this.select(file, image);
      };
      const chooseLocal = () => {
        const bundle = this.plugin.getBundleInfoForFile(file);
        if (bundle && !this.signal.aborted) chooseLocalCover(this.plugin, this.signal, bundle.assetsFolderPath, image => this.select(file, image), () => input.click());
      };
      const importImage = () => importVaultCover(this.plugin, this.signal, image => this.select(file, image));
      const chooseNetwork = () => void this.covers.setNetworkCover(file, value, this.view, true);
      if (!value) {
        addButton(t("cover.add"), chooseLocal);
        addButton(t("cover.addNetwork"), chooseNetwork);
        addButton(t("cover.import"), importImage);
        return;
      }
      const change = addButton(t("cover.change"), () => {
        const menu = new Menu().setUseNativeMenu(false);
        menu.addItem(item => item.setTitle(t("cover.chooseLocal")).setIcon("image").onClick(chooseLocal));
        menu.addItem(item => item.setTitle(t("cover.shuffle")).setIcon("shuffle").onClick(chooseNetwork));
        menu.addSeparator();
        menu.addItem(item => item.setTitle(t("cover.import")).setIcon("folder-input").onClick(importImage));
        const hide = () => menu.hide();
        this.signal.addEventListener("abort", hide, { once: true });
        menu.onHide(() => this.signal.removeEventListener("abort", hide));
        const rect = change.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom }, change.ownerDocument);
      });
      change.setAttribute("aria-haspopup", "menu");
      if (isNetworkCover(value)) {
        addButton(t("cover.saveLocal"), () => void this.covers.saveLocal(this.view, file, value)).addClass("documents-bundle-save-local");
        this.updateDownload();
      }
      addButton(t("cover.remove"), () => this.removeCover(file));
    }
    const status = surface.createSpan({ cls: "documents-bundle-cover-status", text: t("cover.loading"), attr: { role: "status" } });
    status.hidden = !!prepared || !isNetworkCover(value);
    const retry = addButton(t("cover.retry"), () => this.draw(file, value, url));
    retry.hidden = true;
    const failed = () => {
      header.classList.add("cover-failed");
      status.textContent = t("cover.unavailable");
      status.hidden = false;
      retry.hidden = !url;
    };
    if (!url) { failed(); return; }
    const img = prepared ?? header.ownerDocument.createElement("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.onload = () => { status.hidden = true; };
    img.onerror = () => { if (header.contains(img)) failed(); };
    if (!prepared) img.src = url;
    surface.appendChild(img);
    if (!this.touch && isNetworkCover(value)) {
      const credit = controls.createEl("a", {
        text: t("cover.source"),
        href: commonsFilePage(value),
        cls: "documents-bundle-cover-credit"
      });
      credit.target = "_blank";
      credit.rel = "noopener noreferrer";
    }
  }

  private async setLocalCover(note: TFile, image: File | TFile, isCurrent: () => boolean): Promise<void> {
    if (!isImageFilename(image.name)) throw new Error("Invalid cover image");
    const source = image instanceof TFile ? image : await image.arrayBuffer();
    if (!isCurrent()) return;
    const bundle = this.plugin.getBundleInfoForFile(note);
    if (!bundle) return;
    const folder = bundle.assetsFolderPath;
    if (source instanceof TFile && source.path.startsWith(folder + "/")) {
      await this.saveProperty(note, source, isCurrent);
      return;
    }
    await this.plugin.ensureFolder(folder);
    const name = await getAvailableFilename({ exists: path => this.plugin.pathExists(path) }, folder, image.name);
    if (!isCurrent()) return;
    const path = joinVaultPath(folder, name);
    const { vault } = this.plugin.app;
    const asset = source instanceof TFile ? await vault.copy(source, path) : await vault.createBinary(path, source);
    await this.saveProperty(note, asset, isCurrent);
  }

  private async saveProperty(note: TFile, asset: TFile | null, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return;
    if (this.view.file === note && this.view.getMode() === "source") await this.view.save();
    await this.plugin.app.fileManager.processFrontMatter(note, (properties: Record<string, unknown>) => {
      if (!isCurrent()) return;
      const bundle = this.plugin.getBundleInfoForFile(note);
      if (!bundle) return;
      if (!asset) delete properties[COVER_PROPERTY];
      else if (asset.path.startsWith(bundle.assetsFolderPath + "/") && this.plugin.app.vault.getFileByPath(asset.path) === asset) {
        properties[COVER_PROPERTY] = "./" + asset.path.slice(bundle.folderPath.length + 1);
      }
    });
  }
}
