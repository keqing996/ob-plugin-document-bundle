import type { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  Component,
  editorInfoField,
  getFrontMatterInfo,
  htmlToMarkdown,
  MarkdownView,
  Notice,
  parseYaml,
  TFile,
  TFolder
} from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { findCopiedImages, type CopiedImage } from "../core/copied-images";
import { COVER_PROPERTY, localCoverPath } from "../core/cover";
import {
  dirname,
  encodeMarkdownPath,
  incrementFilename,
  isAttachmentFilename,
  joinVaultPath,
  resolveRelativeVaultPath,
  toRelativeMarkdownTarget
} from "../core/path";
import type { BundleInfo } from "../types";

const clipboardType = "application/x-obsidian-document-bundle";
const EXTERNAL_URL_RE = /^(?:[a-z][\w+.-]*:|\/\/)/i;

interface Snippet {
  text: string;
  attachments: Array<CopiedImage & { file: TFile }>;
  source: TFile;
  token: string;
  plainText: string;
  mode: "editor" | "preview";
  cut: boolean;
  pendingCutFiles: Set<TFile>;
  movedFromSource: boolean;
}

interface SourceEditorState {
  state: EditorState;
  dom: HTMLElement;
}

interface PendingPaste {
  selection: EditorSelection;
}

// The file copies can finish after the user has moved the caret or typed elsewhere.
const pastePositions = ViewPlugin.fromClass(class {
  pending = new Set<PendingPaste>();

  update(update: ViewUpdate) {
    if (!update.docChanged) return;
    for (const item of this.pending) {
      if (item.selection.ranges.some(range => !range.empty && update.changes.touchesRange(range.from, range.to))) {
        this.pending.delete(item);
      } else {
        item.selection = item.selection.map(update.changes, 1);
      }
    }
  }

  destroy() { this.pending.clear(); }
});

export class BundleClipboard {
  private snippet?: Snippet;
  private queue: Promise<void> = Promise.resolve();

  constructor(private plugin: DocumentsBundlePlugin) {
    const workspace = plugin.app.workspace;
    // A native cut removes the selection before the clipboard event bubbles to the document.
    const sourceStates = new WeakMap<ClipboardEvent, SourceEditorState>();
    const rememberSource = (event: ClipboardEvent, editor: EditorView) => {
      if (plugin.settings.handleBundleAttachments) {
        sourceStates.set(event, { state: editor.state, dom: editor.dom });
      }
    };
    plugin.registerEditorExtension([pastePositions, EditorView.domEventObservers({ copy: rememberSource, cut: rememberSource })]);
    const documents = new Set([workspace.containerEl.ownerDocument]);
    workspace.iterateAllLeaves(leaf => documents.add(leaf.view.containerEl.ownerDocument));
    const listeners = new Map<Document, Component>();
    const listen = (doc: Document) => {
      if (listeners.has(doc)) return;
      const listener = plugin.addChild(new Component());
      const finish = (event: ClipboardEvent) => this.onClipboardWrite(doc, event, sourceStates.get(event));
      listener.registerDomEvent(doc, "copy", finish);
      listener.registerDomEvent(doc, "cut", finish);
      listeners.set(doc, listener);
    };
    documents.forEach(listen);
    workspace.onLayoutReady(() => workspace.iterateAllLeaves(leaf => listen(leaf.view.containerEl.ownerDocument)));
    plugin.registerEvent(workspace.on("window-open", (_workspaceWindow, win) => listen(win.document)));
    plugin.registerEvent(workspace.on("window-close", (_workspaceWindow, win) => {
      const listener = listeners.get(win.document);
      if (listener) plugin.removeChild(listener);
      listeners.delete(win.document);
    }));
  }

  private findSourceView(doc: Document, event: ClipboardEvent): MarkdownView | null {
    const { workspace } = this.plugin.app;
    const views: MarkdownView[] = [];
    workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.contentEl.ownerDocument === doc) {
        views.push(leaf.view);
      }
    });

    const win = doc.defaultView;
    const NodeCtor = win?.Node ?? (typeof Node !== "undefined" ? Node : undefined);
    const targetNode = NodeCtor && event.target instanceof NodeCtor ? event.target : null;
    if (targetNode) {
      const targetView = views.find((view) => view.contentEl.contains(targetNode));
      if (targetView) return targetView;
    }

    const selectionNode = doc.getSelection()?.anchorNode ?? null;
    if (selectionNode) {
      const selectionView = views.find((view) => view.contentEl.contains(selectionNode));
      if (selectionView) return selectionView;
    }

    const active = workspace.getActiveViewOfType(MarkdownView);
    return active && active.contentEl.ownerDocument === doc ? active : null;
  }

  private onClipboardWrite(doc: Document, event: ClipboardEvent, sourceState?: SourceEditorState) {
    const { plugin } = this;
    const selection = doc.getSelection();
    const hasDomSelection = Boolean(selection && !selection.isCollapsed);
    if (event.defaultPrevented || sourceState || hasDomSelection) {
      this.snippet = undefined;
    }

    const data = event.clipboardData;
    const view = this.findSourceView(doc, event);
    if (!data || !plugin.settings.handleBundleAttachments || !view?.file) return;
    const sourceBundle = plugin.getBundleInfoForFile(view.file);
    if (!sourceBundle || view.contentEl.ownerDocument !== doc) return;

    const source = view.file;
    let text: string;
    let attachments: CopiedImage[];
    let readingSelection: Range | undefined;

    if (view.getMode() === "preview") {
      if (event.type !== "copy") return;
      if (!selection?.rangeCount || selection.isCollapsed) return;
      readingSelection = selection.getRangeAt(0);
      const previewRoot = view.contentEl.querySelector(".markdown-preview-view");
      if (!previewRoot?.contains(readingSelection.commonAncestorContainer)) return;

      const expandedRange = readingSelection.cloneRange();
      const ElementCtor = doc.defaultView?.Element ?? (typeof Element !== "undefined" ? Element : undefined);
      const closestEmbed = (node: Node | null): Element | null => {
        const el = ElementCtor && node instanceof ElementCtor ? node : node?.parentElement ?? null;
        const embed = el?.closest(".internal-embed[src]") ?? null;
        return embed && previewRoot.contains(embed) ? embed : null;
      };
      const startEmbed = closestEmbed(expandedRange.startContainer);
      if (startEmbed) expandedRange.setStartBefore(startEmbed);
      const endEmbed = closestEmbed(expandedRange.endContainer);
      if (endEmbed) expandedRange.setEndAfter(endEmbed);

      const fragment = expandedRange.cloneContents();
      if (!this.prepareReadingFragment(fragment, doc, source, sourceBundle)) {
        return;
      }
      text = htmlToMarkdown(fragment);
      attachments = findCopiedImages(text);
    } else {
      if (!event.defaultPrevented || !sourceState) return;
      const editorFile = sourceState.state.field(editorInfoField, false)?.file;
      if (editorFile !== source && (editorFile || !view.contentEl.contains(sourceState.dom))) return;

      text = data.getData("text/plain").replace(/\r\n/g, "\n");
      if (!text || (!text.includes("[") && !/<(?:img|video|audio|source)\b/i.test(text))) return;

      const copiedRanges = getCopiedRanges(sourceState.state);
      const markdown = sourceState.state.doc.toString();
      const expectedText = copiedRanges.map(range => markdown.slice(range.from, range.to)).join("\n");
      if (expectedText !== text) return;

      attachments = [];
      let offset = 0;
      for (const range of copiedRanges) {
        for (const match of findCopiedImages(markdown, range.from, range.to)) {
          attachments.push({
            ...match,
            from: match.from + offset,
            to: match.to + offset
          });
        }
        offset += (range.to - range.from) + 1;
      }
    }

    const resolved = attachments.flatMap((attachment) => {
      const file = this.resolveAttachment(attachment, source);
      return file ? [{ ...attachment, file }] : [];
    });
    if (!resolved.length) return;

    if (readingSelection && !event.defaultPrevented) {
      // Preserve the native plain text and rich content for other destinations.
      const container = doc.createElement("div");
      container.appendChild(readingSelection.cloneContents());
      data.setData("text/plain", readingSelection.toString());
      data.setData("text/html", container.innerHTML);
      event.preventDefault();
    }

    const token = crypto.randomUUID();
    // Some mobile clipboards keep HTML but discard custom data types.
    const html = data.getData("text/html");
    if (html) data.setData("text/html", html + `<!--${clipboardType}:${token}-->`);
    data.setData(clipboardType, token);

    const cut = event.type === "cut";
    this.snippet = {
      token,
      source,
      text,
      attachments: resolved,
      plainText: data.getData("text/plain").replace(/\r\n/g, "\n"),
      mode: readingSelection ? "preview" : "editor",
      cut,
      pendingCutFiles: cut ? new Set(resolved.map(item => item.file)) : new Set(),
      movedFromSource: false
    };
  }

  private prepareReadingFragment(fragment: DocumentFragment, doc: Document, source: TFile, bundle: BundleInfo): boolean {
    let hasAttachment = false;

    for (const embed of Array.from(fragment.querySelectorAll(".internal-embed[src]"))) {
      const rawSrc = embed.getAttribute("src") ?? "";
      if (!rawSrc || EXTERNAL_URL_RE.test(rawSrc)) continue;
      const targetFile = this.resolveReadingTarget(rawSrc, source);
      if (!targetFile || !isAttachmentFilename(targetFile.name)) continue;

      const img = doc.createElement("img");
      img.setAttribute("src", this.encodeReadingHref(rawSrc, source));
      const original = embed.querySelector("img");
      const altText = original
        ? [original.alt, original.getAttribute("width")].filter(Boolean).join("|")
        : (embed.getAttribute("alt") ?? "");
      if (altText) img.alt = altText;
      if (original?.title) img.title = original.title;
      embed.replaceWith(img);
      hasAttachment = true;
    }

    let resourceToFile: Map<string, TFile> | null = null;
    for (const media of Array.from(fragment.querySelectorAll("img[src], video[src], audio[src], source[src]"))) {
      if (media.closest(".internal-embed")) continue;
      const src = media.getAttribute("src") ?? "";
      if (!src) continue;
      if (src.startsWith("app://")) {
        resourceToFile ??= this.buildAssetsResourceMap(bundle.assetsFolderPath);
        const file = resourceToFile.get(stripQuery(src));
        if (file && isAttachmentFilename(file.name)) {
          media.setAttribute("src", encodeMarkdownPath(toRelativeMarkdownTarget(dirname(source.path), file.path)));
          hasAttachment = true;
        }
      } else if (!EXTERNAL_URL_RE.test(src) && isAttachmentFilename(stripQueryAndHash(src))) {
        hasAttachment = true;
      }
    }

    for (const anchor of Array.from(fragment.querySelectorAll("a[href]"))) {
      const rawHref = anchor.getAttribute("data-href") ?? anchor.getAttribute("href") ?? "";
      if (!rawHref || EXTERNAL_URL_RE.test(rawHref)) continue;
      const targetFile = this.resolveReadingTarget(rawHref, source);
      if (!targetFile || !isAttachmentFilename(targetFile.name)) continue;
      anchor.setAttribute("href", this.encodeReadingHref(rawHref, source));
      hasAttachment = true;
    }

    return hasAttachment;
  }

  private buildAssetsResourceMap(assetsFolderPath: string): Map<string, TFile> {
    const { vault } = this.plugin.app;
    const map = new Map<string, TFile>();
    const folder = vault.getAbstractFileByPath(assetsFolderPath);
    if (!(folder instanceof TFolder)) return map;

    const walk = (current: TFolder) => {
      for (const child of current.children) {
        if (child instanceof TFolder) {
          walk(child);
        } else if (child instanceof TFile) {
          map.set(stripQuery(vault.getResourcePath(child)), child);
        }
      }
    };
    walk(folder);
    return map;
  }

  private resolveReadingTarget(rawRef: string, note: TFile): TFile | null {
    const decodedFull = decodeSafe(rawRef.trim());
    if (decodedFull) {
      const exact = this.resolveAttachmentPath(decodedFull, note, true)
        ?? this.resolveAttachmentPath(decodedFull, note, false);
      if (exact) return exact;
    }

    const base = stripQueryAndHash(rawRef.trim());
    const decodedBase = decodeSafe(base);
    if (!decodedBase) return null;
    return this.resolveAttachmentPath(decodedBase, note, true)
      ?? this.resolveAttachmentPath(decodedBase, note, false);
  }

  private encodeReadingHref(rawRef: string, note: TFile): string {
    const trimmed = rawRef.trim();
    const decodedFull = decodeSafe(trimmed);
    if (decodedFull) {
      const exact = this.resolveAttachmentPath(decodedFull, note, true)
        ?? this.resolveAttachmentPath(decodedFull, note, false);
      if (exact) {
        return encodeMarkdownPath(decodedFull);
      }
    }

    const delim = trimmed.search(/[?#]/);
    const base = delim === -1 ? trimmed : trimmed.slice(0, delim);
    const suffix = delim === -1 ? "" : trimmed.slice(delim);
    return encodeMarkdownPath(decodeSafe(base)) + suffix;
  }

  private resolveAttachment(attachment: CopiedImage, note: TFile): TFile | null {
    return this.resolveAttachmentPath(attachment.path, note, attachment.wiki);
  }

  private resolveAttachmentPath(path: string, note: TFile, wiki: boolean): TFile | null {
    const { vault, metadataCache } = this.plugin.app;
    const normalizedNoteDir = dirname(note.path);
    const relativePath = resolveRelativeVaultPath(normalizedNoteDir, path);
    const relative = relativePath ? vault.getFileByPath(relativePath) : null;

    if (path.startsWith("./") || path.startsWith("../")) {
      return isValidAttachmentFile(relative);
    }
    if (path.startsWith("/")) {
      return isValidAttachmentFile(vault.getFileByPath(path.slice(1)));
    }

    const indexed = metadataCache.getFirstLinkpathDest(path, note.path);
    const sourceBundle = this.plugin.getBundleInfoForFile(note);
    const inAssets = sourceBundle && !path.includes("/")
      ? vault.getFileByPath(joinVaultPath(sourceBundle.assetsFolderPath, path))
      : null;

    const file = wiki
      ? indexed ?? relative ?? inAssets
      : relative ?? indexed ?? inAssets;
    return isValidAttachmentFile(file);
  }

  handlePaste(event: ClipboardEvent, view: MarkdownView): boolean {
    const snippet = this.snippet;
    const note = view.file;
    const data = event.clipboardData;
    if (
      event.defaultPrevented ||
      !this.plugin.settings.handleBundleAttachments ||
      !snippet ||
      !data ||
      !note ||
      !this.plugin.getBundleInfoForFile(note)
    ) {
      return false;
    }

    if (note === snippet.source && !snippet.movedFromSource) return false;
    const customToken = data.getData(clipboardType);
    const html = data.getData("text/html");
    const plainText = data.getData("text/plain");
    if (!matchesClipboardSnippet(snippet, {
      plainText,
      html,
      customToken,
      fileCount: data.files?.length ?? 0
    })) {
      return false;
    }

    const win = view.contentEl.ownerDocument.defaultView;
    const ElementCtor = win?.Element ?? (typeof Element !== "undefined" ? Element : undefined);
    const NodeCtor = win?.Node ?? (typeof Node !== "undefined" ? Node : undefined);
    const targetEl = ElementCtor && event.target instanceof ElementCtor
      ? event.target
      : NodeCtor && event.target instanceof NodeCtor
        ? event.target.parentElement
        : null;
    const content = targetEl?.closest<HTMLElement>(".cm-content")
      ?? view.contentEl.querySelector<HTMLElement>(".markdown-source-view .cm-content");
    const cm = content && EditorView.findFromDOM(content);
    const positions = cm?.plugin(pastePositions);
    if (!cm || !positions || cm.state.readOnly) return false;

    const editorFile = cm.state.field(editorInfoField, false)?.file;
    const isMainEditor = editorFile === note;
    const isNestedEditor = !editorFile && view.contentEl.contains(cm.dom);
    if (!isMainEditor && !isNestedEditor) return false;

    event.preventDefault();
    const paste = { selection: cm.state.selection };
    positions.pending.add(paste);
    const current = () =>
      positions.pending.has(paste) &&
      cm.dom.isConnected &&
      (isMainEditor
        ? cm.state.field(editorInfoField, false)?.file === note
        : view.file === note && view.contentEl.contains(cm.dom));

    this.queue = this.queue.then(async () => {
      if (!current()) return;
      await this.pasteAttachments(snippet, note, current, text => {
        const change = cm.state.selection.eq(paste.selection)
          ? cm.state.replaceSelection(text)
          : { changes: paste.selection.ranges.map(({ from, to }) => ({ from, to, insert: text })) };
        cm.dispatch(change, { userEvent: "input.paste" });
      });
    }).catch(() => { new Notice(this.plugin.t("error.cannotHandleIncomingAttachment")); })
      .finally(() => positions.pending.delete(paste));
    return true;
  }

  private async pasteAttachments(snippet: Snippet, note: TFile, current: () => boolean, insert: (text: string) => void) {
    const plugin = this.plugin;
    const bundle = plugin.getBundleInfoForFile(note);
    if (!bundle) return;

    const targets = new Map<TFile, TFile>();
    const created: TFile[] = [];
    let committed = false;
    let copyFailed = false;

    try {
      for (const { file } of snippet.attachments) {
        if (!current()) return;
        if (targets.has(file)) continue;
        try {
          targets.set(file, await this.copyAttachment(file, bundle.assetsFolderPath, created));
        } catch {
          // A full disk or read-only destination should still allow pasting the passage.
          targets.set(file, file);
          copyFailed = true;
        }
      }

      if (!current() || plugin.getBundleInfoForFile(note)?.assetsFolderPath !== bundle.assetsFolderPath) return;

      let text = snippet.text;
      for (const attachment of [...snippet.attachments].reverse()) {
        const target = targets.get(attachment.file)!;
        const relative = toRelativeMarkdownTarget(dirname(note.path), target.path);
        const link = attachment.wiki ? relative : encodeMarkdownPath(relative);
        text = text.slice(0, attachment.from) + link + text.slice(attachment.to);
      }

      insert(text);
      committed = true;
      if (copyFailed) new Notice(plugin.t("notice.copiedImagesFallback"));
    } finally {
      if (!committed) {
        for (const file of created) {
          await plugin.app.fileManager.trashFile(file);
        }
      }
    }

    if (committed && snippet.cut && snippet.pendingCutFiles.size > 0) {
      await this.cleanupCutSources(snippet, targets);
    }
  }

  private async copyAttachment(source: TFile, folder: string, created: TFile[]): Promise<TFile> {
    if (source.path.startsWith(folder + "/")) return source;
    const { vault } = this.plugin.app;
    await this.plugin.ensureFolder(folder);
    const data = await vault.readBinary(source);
    const bytes = new Uint8Array(data);

    for (let index = 0; index < 1000; index++) {
      const path = joinVaultPath(folder, incrementFilename(source.name, index));
      const existing = vault.getFileByPath(path);
      if (!existing && !await this.plugin.pathExists(path)) {
        const file = await vault.createBinary(path, data);
        created.push(file);
        return file;
      }
      if (existing?.stat.size === bytes.length) {
        const other = new Uint8Array(await vault.readBinary(existing));
        if (other.length === bytes.length && bytes.every((byte, i) => byte === other[i])) return existing;
      }
    }
    throw new Error("No available attachment filename");
  }

  private async cleanupCutSources(snippet: Snippet, targets: Map<TFile, TFile>): Promise<void> {
    const { vault, workspace, fileManager } = this.plugin.app;
    const sourceBundle = this.plugin.getBundleInfoForFile(snippet.source);
    if (!sourceBundle || vault.getFileByPath(snippet.source.path) !== snippet.source) return;

    let sourceContent: string | null = null;
    workspace.iterateAllLeaves((leaf) => {
      if (
        sourceContent === null &&
        leaf.view instanceof MarkdownView &&
        leaf.view.file === snippet.source &&
        leaf.view.getMode() === "source" &&
        leaf.view.editor
      ) {
        sourceContent = leaf.view.editor.getValue();
      }
    });
    if (sourceContent === null) {
      sourceContent = await vault.read(snippet.source);
    }

    const stillReferenced = this.collectReferencedFilesInNote(sourceContent, snippet.source, sourceBundle);

    for (const file of [...snippet.pendingCutFiles]) {
      const target = targets.get(file);
      if (!target || target === file) {
        continue;
      }
      snippet.pendingCutFiles.delete(file);

      if (
        !file.path.startsWith(sourceBundle.assetsFolderPath + "/") ||
        vault.getFileByPath(file.path) !== file ||
        stillReferenced.has(file) ||
        this.isReferencedByOtherNotes(file.path, snippet.source.path)
      ) {
        continue;
      }

      try {
        await fileManager.trashFile(file);
        for (const entry of snippet.attachments) {
          if (entry.file === file) {
            entry.file = target;
          }
        }
        snippet.movedFromSource = true;
      } catch {
        // Keep the committed paste intact even if deleting the old source file fails.
      }
    }
  }

  private collectReferencedFilesInNote(content: string, note: TFile, bundle: BundleInfo): Set<TFile> {
    const { vault, metadataCache } = this.plugin.app;
    const referenced = new Set<TFile>();
    const fmInfo = getFrontMatterInfo(content);
    const body = fmInfo.exists ? content.slice(fmInfo.contentStart) : content;

    for (const attachment of findCopiedImages(body)) {
      const resolved = this.resolveAttachment(attachment, note);
      if (resolved) referenced.add(resolved);
    }

    if (fmInfo.exists) {
      let parsedSuccessfully = false;
      try {
        const fm: unknown = parseYaml(fmInfo.frontmatter);
        parsedSuccessfully = true;
        if (fm && typeof fm === "object" && !Array.isArray(fm)) {
          const coverValue = (fm as Record<string, unknown>)[COVER_PROPERTY];
          if (typeof coverValue === "string") {
            const coverRel = localCoverPath(coverValue);
            if (coverRel) {
              const coverFile = vault.getFileByPath(joinVaultPath(bundle.assetsFolderPath, coverRel));
              if (coverFile) referenced.add(coverFile);
            }
          }
        }
        this.collectYamlAttachmentRefs(fm, note, bundle, referenced);
      } catch {
        parsedSuccessfully = false;
      }

      if (!parsedSuccessfully) {
        for (const link of metadataCache.getFileCache(note)?.frontmatterLinks ?? []) {
          const resolved = metadataCache.getFirstLinkpathDest(link.link, note.path);
          if (resolved && isAttachmentFilename(resolved.name)) {
            referenced.add(resolved);
          }
        }
      }
    }

    return referenced;
  }

  private collectYamlAttachmentRefs(value: unknown, note: TFile, bundle: BundleInfo, referenced: Set<TFile>): void {
    if (typeof value === "string") {
      for (const attachment of findCopiedImages(value)) {
        const resolved = this.resolveAttachment(attachment, note);
        if (resolved) referenced.add(resolved);
      }

      const trimmed = value.trim();
      const decodedTrimmed = decodeSafe(stripQueryAndHash(trimmed));
      const coverRel = localCoverPath(decodedTrimmed) ?? localCoverPath(trimmed);
      if (coverRel) {
        const coverFile = this.plugin.app.vault.getFileByPath(joinVaultPath(bundle.assetsFolderPath, coverRel));
        if (coverFile) referenced.add(coverFile);
      } else if (isAttachmentFilename(decodedTrimmed)) {
        const resolved = this.resolveAttachmentPath(decodedTrimmed, note, true)
          ?? this.resolveAttachmentPath(decodedTrimmed, note, false);
        if (resolved) referenced.add(resolved);
      }
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        this.collectYamlAttachmentRefs(item, note, bundle, referenced);
      }
      return;
    }

    if (value && typeof value === "object") {
      for (const propValue of Object.values(value)) {
        this.collectYamlAttachmentRefs(propValue, note, bundle, referenced);
      }
    }
  }

  private isReferencedByOtherNotes(filePath: string, sourcePath: string): boolean {
    const resolvedLinks = this.plugin.app.metadataCache.resolvedLinks;
    for (const [notePath, targets] of Object.entries(resolvedLinks)) {
      if (notePath !== sourcePath && (targets[filePath] ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }
}

export interface ClipboardMatchInput {
  plainText: string;
  html: string;
  customToken: string;
  fileCount: number;
}

export function matchesClipboardSnippet(
  snippet: Pick<Snippet, "plainText" | "token" | "mode">,
  input: ClipboardMatchInput
): boolean {
  if (input.plainText.replace(/\r\n/g, "\n") !== snippet.plainText) {
    return false;
  }

  const hasToken = input.customToken === snippet.token || input.html.includes(`<!--${clipboardType}:${snippet.token}-->`);
  const editorPlainFallback = snippet.mode === "editor" && !input.customToken && input.fileCount === 0;
  return hasToken || editorPlainFallback;
}

export function getCopiedRanges(state: EditorState): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  if (state.selection.ranges.some(range => !range.empty)) {
    for (const range of state.selection.ranges) {
      if (!range.empty) {
        ranges.push({ from: range.from, to: range.to });
      }
    }
    return ranges;
  }

  let lastLine = -1;
  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.from);
    if (line.number > lastLine) {
      ranges.push({ from: line.from, to: line.to });
      lastLine = line.number;
    }
  }
  return ranges;
}

function isValidAttachmentFile(file: TFile | null): TFile | null {
  return file && isAttachmentFilename(file.name) ? file : null;
}

function stripQuery(value: string): string {
  const index = value.indexOf("?");
  return index === -1 ? value : value.slice(0, index);
}

function stripQueryAndHash(value: string): string {
  const index = value.search(/[?#]/);
  return index === -1 ? value : value.slice(0, index);
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
