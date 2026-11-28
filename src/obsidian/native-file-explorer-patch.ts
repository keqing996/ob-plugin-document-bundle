import { Platform, setIcon, TFolder, type App, type TAbstractFile } from "obsidian";
import { getBundleInfoFromFolderPath, isBundleFolderSnapshot, type BundleFolderChildSnapshot } from "../core/bundle";
import { dirname } from "../core/path";
import type { Translate } from "../i18n";
import type { BundleBadgeMode } from "../types";

export const NATIVE_BUNDLE_CLASS = "documents-bundle-native-bundle";
export const NATIVE_BUNDLE_TITLE_CLASS = "documents-bundle-native-bundle-title";
export const NATIVE_BUNDLE_TITLE_ACTIVE_CLASS = "documents-bundle-native-bundle-title-active";
export const NATIVE_BUNDLE_CHILDREN_CLASS = "documents-bundle-native-bundle-children";
export const NATIVE_BUNDLE_ICON_CLASS = "documents-bundle-native-bundle-icon";
const NATIVE_BUNDLE_ICON_ID = "package";
const FOLDER_ICON_SELECTOR = ".nav-folder-collapse-indicator, .tree-item-icon, .collapse-icon";

type OpenBundle = (folderPath: string) => Promise<void>;
type NativeFileExplorerPassName = "desktop" | "mobile";

interface NativeFileExplorerPass {
  name: NativeFileExplorerPassName;
  folderSelector: string;
  titleSelfSelector: string;
  titleSelector: string;
  childrenSelector: string;
}

const DESKTOP_FILE_EXPLORER_PASS: NativeFileExplorerPass = {
  name: "desktop",
  folderSelector: ".workspace-leaf-content[data-type='file-explorer'] .nav-folder, .nav-folder",
  titleSelfSelector: ".nav-folder-title",
  titleSelector: ":scope > .nav-folder-title, .nav-folder-title",
  childrenSelector: ":scope > .nav-folder-children, :scope > .tree-item-children, .nav-folder-children, .tree-item-children"
};

const MOBILE_FILE_EXPLORER_PASS: NativeFileExplorerPass = {
  name: "mobile",
  folderSelector: ".workspace-drawer .tree-item, .workspace-drawer .nav-folder, .mobile-sidebar .tree-item, .mobile-sidebar .nav-folder, .nav-files-container .tree-item, .nav-files-container .nav-folder, .tree-item, .nav-folder",
  titleSelfSelector: ".tree-item-self, .nav-folder-title",
  titleSelector: ":scope > .tree-item-self, :scope > .nav-folder-title, .tree-item-self, .nav-folder-title",
  childrenSelector: ":scope > .tree-item-children, :scope > .nav-folder-children, .tree-item-children, .nav-folder-children"
};

const NATIVE_PATH_ATTRIBUTES = ["data-path", "data-file-path", "data-folder-path", "aria-label", "title"] as const;

interface NativeFileExplorerPatchOptions {
  app: App;
  attachmentFolderName: string;
  badgeMode: BundleBadgeMode;
  openBundle: OpenBundle;
  t: Translate;
}

export class NativeFileExplorerPatch {
  private observer: MutationObserver | null = null;
  private observedBody: HTMLElement | null = null;
  // Cache the folder's own structure. Ancestor membership can change when a subtree moves.
  private bundleStatus = new WeakMap<TFolder, boolean>();
  private refreshFrame: number | null = null;
  private readonly listeners = new Map<Element, EventListener>();

  private readonly onTreeClick = (event: MouseEvent): void => {
    if (event.target instanceof Element && event.target.closest(getNativeFileExplorerPass().titleSelfSelector)) {
      this.scheduleRefresh();
    }
  };

  constructor(private readonly options: NativeFileExplorerPatchOptions) {}

  enable(): void {
    const doc = getActiveDocument();
    if (!doc.body) {
      return;
    }

    this.refresh();
    const pass = getNativeFileExplorerPass();
    this.observedBody = doc.body;
    doc.body.addEventListener("click", this.onTreeClick, true);
    this.observer = new MutationObserver((records) => {
      if (records.some((record) => affectsFileTree(record, pass))) {
        this.scheduleRefresh();
      }
    });
    this.observer.observe(doc.body, {
      attributes: true,
      attributeFilter: [...NATIVE_PATH_ATTRIBUTES, "aria-expanded"],
      childList: true,
      subtree: true
    });
  }

  disable(): void {
    this.observedBody?.removeEventListener("click", this.onTreeClick, true);
    this.observedBody = null;
    this.bundleStatus = new WeakMap();
    this.observer?.disconnect();
    this.observer = null;
    if (this.refreshFrame !== null) {
      window.cancelAnimationFrame(this.refreshFrame);
      this.refreshFrame = null;
    }

    for (const [element, listener] of this.listeners) {
      element.removeEventListener("click", listener, true);
    }
    this.listeners.clear();

    const doc = getActiveDocument();
    for (const icon of Array.from(doc.querySelectorAll(`.${NATIVE_BUNDLE_ICON_CLASS}`))) {
      icon.remove();
    }
    for (const element of Array.from(doc.querySelectorAll(`.${NATIVE_BUNDLE_CLASS}, .${NATIVE_BUNDLE_TITLE_CLASS}, .${NATIVE_BUNDLE_TITLE_ACTIVE_CLASS}, .${NATIVE_BUNDLE_CHILDREN_CLASS}`))) {
      element.classList.remove(NATIVE_BUNDLE_CLASS, NATIVE_BUNDLE_TITLE_CLASS, NATIVE_BUNDLE_TITLE_ACTIVE_CLASS, NATIVE_BUNDLE_CHILDREN_CLASS);
      delete (element as HTMLElement).dataset.documentsBundlePath;
      delete (element as HTMLElement).dataset.documentsBundleLabel;
      delete (element as HTMLElement).dataset.documentsBundleBadge;
    }
  }

  refresh(): void {
    const doc = getActiveDocument();
    if (!doc.body) {
      return;
    }

    const pass = getNativeFileExplorerPass();
    const folderNodes = doc.querySelectorAll(pass.folderSelector);
    const seenTitles = new Set<Element>();

    for (const node of Array.from(folderNodes)) {
      const title = getFolderTitleElement(node, pass);
      if (!title || seenTitles.has(title)) {
        continue;
      }
      seenTitles.add(title);

      const folderPath = getFolderPathFromNativeNode(node, title, this.isBundlePath);
      if (folderPath) {
        this.markBundleNode(node, title, folderPath, pass);
      } else {
        this.unmarkBundleNode(node, title, pass);
      }
    }

    for (const [title, listener] of this.listeners) {
      if (!title.isConnected) {
        title.removeEventListener("click", listener, true);
        this.listeners.delete(title);
      }
    }
  }

  handleVaultChange(file: TAbstractFile, oldPath?: string): void {
    if (file instanceof TFolder) {
      this.bundleStatus.delete(file);
    }
    // A deleted file may already be detached from its parent.
    for (const path of oldPath ? [oldPath, file.path] : [file.path]) {
      const parent = this.options.app.vault.getFolderByPath(dirname(path));
      if (parent) this.bundleStatus.delete(parent);
    }
    this.scheduleRefresh();
  }

  resetBundleCache(): void {
    this.bundleStatus = new WeakMap();
    this.scheduleRefresh();
  }

  scheduleRefresh(): void {
    if (this.refreshFrame !== null) {
      return;
    }

    this.refreshFrame = window.requestAnimationFrame(() => {
      this.refreshFrame = null;
      this.refresh();
    });
  }

  private markBundleNode(
    node: Element,
    title: Element,
    folderPath: string,
    pass: NativeFileExplorerPass = DESKTOP_FILE_EXPLORER_PASS
  ): void {
    const previousPath = (title as HTMLElement).dataset.documentsBundlePath;
    if (previousPath && previousPath !== folderPath) {
      this.unmarkBundleNode(node, title, pass);
    }

    node.classList.add(NATIVE_BUNDLE_CLASS);
    title.classList.add(NATIVE_BUNDLE_TITLE_CLASS);
    getFolderChildrenElement(node, pass)?.classList.add(NATIVE_BUNDLE_CHILDREN_CLASS);
    (node as HTMLElement).dataset.documentsBundlePath = folderPath;
    (title as HTMLElement).dataset.documentsBundlePath = folderPath;
    this.updateBundleBadge(title);
    this.updateBundleActiveState(title, folderPath);

    if (this.listeners.has(title)) {
      return;
    }

    const listener = ((event: MouseEvent) => {
      if (shouldLetNativeFolderClickContinue(event)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      void this.options.openBundle(folderPath);
    }) as EventListener;

    title.addEventListener("click", listener, true);
    this.listeners.set(title, listener);
  }

  private unmarkBundleNode(
    node: Element,
    title: Element,
    pass: NativeFileExplorerPass = DESKTOP_FILE_EXPLORER_PASS
  ): void {
    node.classList.remove(NATIVE_BUNDLE_CLASS);
    title.classList.remove(NATIVE_BUNDLE_TITLE_CLASS, NATIVE_BUNDLE_TITLE_ACTIVE_CLASS);
    getFolderChildrenElement(node, pass)?.classList.remove(NATIVE_BUNDLE_CHILDREN_CLASS);
    delete (node as HTMLElement).dataset.documentsBundlePath;
    delete (title as HTMLElement).dataset.documentsBundlePath;
    delete (title as HTMLElement).dataset.documentsBundleLabel;
    delete (title as HTMLElement).dataset.documentsBundleBadge;
    removeBundleIconElement(title);

    const listener = this.listeners.get(title);
    if (listener) {
      title.removeEventListener("click", listener, true);
      this.listeners.delete(title);
    }
  }

  private updateBundleBadge(title: Element): void {
    const titleEl = title as HTMLElement;
    titleEl.dataset.documentsBundleLabel = this.options.t("badge.bundle");
    titleEl.dataset.documentsBundleBadge = this.options.badgeMode;

    if (this.options.badgeMode !== "icon" && this.options.badgeMode !== "icon-left") {
      removeBundleIconElement(title);
      return;
    }

    const icon = ensureBundleIconElement(title, this.options.badgeMode === "icon-left");
    if (icon.dataset.documentsBundleIcon !== NATIVE_BUNDLE_ICON_ID) {
      icon.dataset.documentsBundleIcon = NATIVE_BUNDLE_ICON_ID;
      setIcon(icon, NATIVE_BUNDLE_ICON_ID);
    }
  }

  private updateBundleActiveState(title: Element, folderPath: string): void {
    const activePath = this.options.app.workspace.getActiveFile()?.path;
    const bundle = getBundleInfoFromFolderPath(folderPath, this.options.attachmentFolderName);
    title.classList.toggle(NATIVE_BUNDLE_TITLE_ACTIVE_CLASS, activePath === bundle.mainFilePath);
  }

  private readonly isBundlePath = (path: string): boolean => {
    const folder = this.options.app.vault.getFolderByPath(path);
    if (!folder?.parent || folder.path !== path || !this.matchesBundle(folder)) {
      return false;
    }

    // The explorer presents an outer bundle as one document, including its assets subtree.
    for (let ancestor = folder.parent; ancestor.parent; ancestor = ancestor.parent) {
      if (this.matchesBundle(ancestor)) return false;
    }
    return true;
  };

  private matchesBundle(folder: TFolder): boolean {
    const cached = this.bundleStatus.get(folder);
    if (cached !== undefined) return cached;

    const matches = folder.children.length <= 2
      && isBundleFolderSnapshot(folder.path, getBundleFolderChildSnapshots(folder), this.options.attachmentFolderName);
    this.bundleStatus.set(folder, matches);
    return matches;
  }
}

function affectsFileTree(record: MutationRecord, pass: NativeFileExplorerPass): boolean {
  if (record.target.instanceOf(Element) && record.target.closest(pass.folderSelector)) {
    return true;
  }

  // The explorer itself can be mounted after the plugin has loaded.
  return Array.from(record.addedNodes).some((node) =>
    node.instanceOf(Element) && (node.matches(pass.folderSelector) || node.querySelector(pass.folderSelector))
  );
}

function getActiveDocument(): Document {
  return activeDocument;
}

function getNativeFileExplorerPass(): NativeFileExplorerPass {
  return Platform.isDesktopApp
    ? DESKTOP_FILE_EXPLORER_PASS
    : MOBILE_FILE_EXPLORER_PASS;
}

export function getFolderPathFromNativeNode(node: Element, title: Element, isBundlePath: (path: string) => boolean): string | null {
  for (const element of getPathCandidateElements(node, title)) {
    for (const attribute of NATIVE_PATH_ATTRIBUTES) {
      const value = element.getAttribute(attribute)?.trim();
      if (value && isBundlePath(value)) {
        return value;
      }
    }
  }
  return null;
}

function* getPathCandidateElements(node: Element, title: Element): Iterable<Element> {
  yield title;
  yield node;

  const seen = new Set([title, node]);
  for (const attribute of NATIVE_PATH_ATTRIBUTES) {
    for (const candidate of [title.querySelector(`[${attribute}]`), node.querySelector(`[${attribute}]`)]) {
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        yield candidate;
      }
    }
  }
}

function getFolderTitleElement(node: Element, pass: NativeFileExplorerPass): Element | null {
  if (node.matches(pass.titleSelfSelector)) {
    return node;
  }
  return node.querySelector(pass.titleSelector);
}

function getFolderChildrenElement(node: Element, pass: NativeFileExplorerPass): Element | null {
  return node.querySelector(pass.childrenSelector);
}

function ensureBundleIconElement(title: Element, onLeft: boolean): HTMLElement {
  let icon = getBundleIconElement(title);
  if (!icon) {
    icon = (title.ownerDocument ?? getActiveDocument()).createElement("span");
    icon.classList.add(NATIVE_BUNDLE_ICON_CLASS);
    icon.setAttribute("aria-hidden", "true");
  }

  const slot = onLeft ? Array.from(title.children).find(child => child.matches(FOLDER_ICON_SELECTOR)) : null;
  if (onLeft && !slot) {
    // Some tree rows mount before Obsidian adds the folder icon.
    if (title.firstElementChild !== icon) title.prepend(icon);
  } else {
    const parent = slot ?? title;
    if (icon.parentElement !== parent) parent.appendChild(icon);
  }
  return icon;
}

function removeBundleIconElement(title: Element): void {
  getBundleIconElement(title)?.remove();
}

function getBundleIconElement(title: Element): HTMLElement | null {
  return title.querySelector(`.${NATIVE_BUNDLE_ICON_CLASS}`);
}

function shouldLetNativeFolderClickContinue(event: MouseEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return true;
  }

  const target = event.target instanceof Element ? event.target : null;
  const folderIcon = target?.closest(FOLDER_ICON_SELECTOR);
  return Boolean(folderIcon && !getBundleIconElement(folderIcon));
}

function getBundleFolderChildSnapshots(folder: TFolder): BundleFolderChildSnapshot[] {
  return folder.children.map((child) => ({
    name: child.name,
    type: child instanceof TFolder ? "folder" : "file"
  }));
}
