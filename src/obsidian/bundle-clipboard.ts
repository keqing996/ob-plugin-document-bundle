import type { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { Component, editorInfoField, htmlToMarkdown, MarkdownView, Notice, type TFile } from "obsidian";
import type DocumentsBundlePlugin from "../main";
import { findCopiedImages, type CopiedImage } from "../core/copied-images";
import { dirname, encodeMarkdownPath, incrementFilename, isImageFilename, joinVaultPath, normalizeDotSegments, toRelativeMarkdownTarget } from "../core/path";

const clipboardType = "application/x-obsidian-document-bundle";

interface Snippet {
  text: string;
  images: Array<CopiedImage & { file: TFile }>;
  source: TFile;
  token: string;
  plainText: string;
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
    const sourceStates = new WeakMap<ClipboardEvent, EditorState>();
    const rememberSource = (event: ClipboardEvent, editor: EditorView) => {
      if (plugin.settings.handleBundleAttachments) sourceStates.set(event, editor.state);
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
    plugin.registerEvent(workspace.on("window-open", (_workspaceWindow, win) => listen(win.document)));
    plugin.registerEvent(workspace.on("window-close", (_workspaceWindow, win) => {
      const listener = listeners.get(win.document);
      if (listener) plugin.removeChild(listener);
      listeners.delete(win.document);
    }));
  }

  private onClipboardWrite(doc: Document, event: ClipboardEvent, state?: EditorState) {
    const { plugin } = this;
    const data = event.clipboardData;
    const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
    if (!data || !plugin.settings.handleBundleAttachments || !view?.file || !plugin.getBundleInfoForFile(view.file)) return;
    if (view.contentEl.ownerDocument !== doc) return;
    let text: string;
    let images: CopiedImage[];
    let readingSelection: Range | undefined;
    if (view.getMode() === "preview") {
      if (event.type !== "copy") return;
      const selection = doc.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return;
      readingSelection = selection.getRangeAt(0);
      if (!view.contentEl.querySelector(".markdown-preview-view")?.contains(readingSelection.commonAncestorContainer)) return;
      const fragment = readingSelection.cloneContents();
      const embeds = fragment.querySelectorAll(".image-embed[src]");
      if (!embeds.length) return;
      for (const embed of Array.from(embeds)) {
        const img = doc.createElement("img");
        const path = embed.getAttribute("src") ?? "";
        if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(path)) continue;
        img.setAttribute("src", encodeMarkdownPath(path));
        const original = embed.querySelector("img");
        const width = original?.getAttribute("width");
        img.alt = [original?.alt, width].filter(Boolean).join("|");
        if (original?.title) img.title = original.title;
        embed.replaceWith(img);
      }
      text = htmlToMarkdown(fragment);
      images = findCopiedImages(text);
    } else {
      if (!event.defaultPrevented || !state || state.field(editorInfoField, false)?.file !== view.file) return;
      text = data.getData("text/plain").replace(/\r\n/g, "\n");
      if (!text.includes("![")) return;
      const range = state.selection.main;
      const start = range.empty ? state.doc.lineAt(range.from).from : range.from;
      const markdown = state.doc.toString();
      if (markdown.slice(start, start + text.length) !== text) return;
      images = findCopiedImages(markdown, start, start + text.length);
    }

    const source = view.file;
    const resolved = images.flatMap(image => {
      const file = this.resolveImage(image, source);
      return file ? [{ ...image, file }] : [];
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
    this.snippet = { token, source, text, images: resolved, plainText: data.getData("text/plain").replace(/\r\n/g, "\n") };
  }

  private resolveImage(image: CopiedImage, note: TFile): TFile | null {
    const { vault, metadataCache } = this.plugin.app;
    const path = image.path;
    const relative = vault.getFileByPath(normalizeDotSegments(joinVaultPath(dirname(note.path), path)));
    if (path.startsWith("./") || path.startsWith("../")) return relative;
    if (path.startsWith("/")) return vault.getFileByPath(path.slice(1));
    const indexed = metadataCache.getFirstLinkpathDest(path, note.path);
    const file = image.wiki ? indexed ?? relative : relative ?? indexed;
    return file && isImageFilename(file.name) ? file : null;
  }

  handlePaste(event: ClipboardEvent, view: MarkdownView): boolean {
    const snippet = this.snippet;
    const note = view.file;
    const data = event.clipboardData;
    if (event.defaultPrevented || !this.plugin.settings.handleBundleAttachments || !snippet || !data || !note
      || note === snippet.source || !this.plugin.getBundleInfoForFile(note)) return false;
    if (data.getData(clipboardType) !== snippet.token && !data.getData("text/html").includes(`<!--${clipboardType}:${snippet.token}-->`)) return false;
    if (data.getData("text/plain").replace(/\r\n/g, "\n") !== snippet.plainText) return false;
    const content = view.contentEl.querySelector<HTMLElement>(".markdown-source-view .cm-content");
    const cm = content && EditorView.findFromDOM(content);
    const positions = cm?.plugin(pastePositions);
    if (!cm || !positions || cm.state.readOnly) return false;
    event.preventDefault();
    const paste = { selection: cm.state.selection };
    positions.pending.add(paste);
    const current = () => positions.pending.has(paste) && cm.state.field(editorInfoField, false)?.file === note;
    this.queue = this.queue.then(async () => {
      if (!current()) return;
      await this.pasteImages(snippet, note, current, text => {
        const change = cm.state.selection.eq(paste.selection)
          ? cm.state.replaceSelection(text)
          : { changes: paste.selection.ranges.map(({ from, to }) => ({ from, to, insert: text })) };
        cm.dispatch(change, { userEvent: "input.paste" });
      });
    }).catch(() => { new Notice(this.plugin.t("error.cannotHandleIncomingAttachment")); })
      .finally(() => positions.pending.delete(paste));
    return true;
  }

  private async pasteImages(snippet: Snippet, note: TFile, current: () => boolean, insert: (text: string) => void) {
    const plugin = this.plugin;
    const bundle = plugin.getBundleInfoForFile(note);
    if (!bundle) return;
    const targets = new Map<TFile, TFile>();
    const created: TFile[] = [];
    let committed = false;
    let copyFailed = false;
    try {
      for (const { file } of snippet.images) {
        if (!current()) return;
        if (targets.has(file)) continue;
        try {
          targets.set(file, await this.copyImage(file, bundle.assetsFolderPath, created));
        } catch {
          // A full disk or read-only destination should still allow pasting the paragraph.
          targets.set(file, file);
          copyFailed = true;
        }
      }
      if (!current() || plugin.getBundleInfoForFile(note)?.assetsFolderPath !== bundle.assetsFolderPath) return;
      let text = snippet.text;
      for (const image of [...snippet.images].reverse()) {
        const target = targets.get(image.file)!;
        const relative = toRelativeMarkdownTarget(dirname(note.path), target.path);
        const link = image.wiki ? relative : encodeMarkdownPath(relative);
        text = text.slice(0, image.from) + link + text.slice(image.to);
      }
      insert(text);
      committed = true;
      if (copyFailed) new Notice(plugin.t("notice.copiedImagesFallback"));
    } finally {
      if (!committed) {
        for (const file of created) await plugin.app.fileManager.trashFile(file);
      }
    }
  }

  private async copyImage(source: TFile, folder: string, created: TFile[]): Promise<TFile> {
    if (source.path.startsWith(folder + "/")) return source;
    const { vault } = this.plugin.app;
    await this.plugin.ensureFolder(folder);
    const bytes = new Uint8Array(await vault.readBinary(source));
    for (let index = 0; index < 1000; index++) {
      const path = joinVaultPath(folder, incrementFilename(source.name, index));
      const existing = vault.getFileByPath(path);
      if (!existing && !await this.plugin.pathExists(path)) {
        const file = await vault.createBinary(path, bytes.buffer);
        created.push(file);
        return file;
      }
      if (existing?.stat.size === bytes.length) {
        const other = new Uint8Array(await vault.readBinary(existing));
        if (other.length === bytes.length && bytes.every((byte, i) => byte === other[i])) return existing;
      }
    }
    throw new Error("No available image filename");
  }
}
