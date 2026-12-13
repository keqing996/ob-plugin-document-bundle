import { EditorSelection, EditorState } from "@codemirror/state";
import type DocumentsBundlePlugin from "../src/main";
import { basename, dirname } from "../src/core/path";

const { clipboardState, MockTFile, MockTFolder, MockMarkdownView } = vi.hoisted(() => {
  const clipboardState = {
    domObservers: null as null | { copy?: (event: unknown, editor: unknown) => void; cut?: (event: unknown, editor: unknown) => void },
    cmByDom: new WeakMap<object, unknown>(),
    positionsPlugin: { key: "positions" }
  };

  class MockTFolder {
    path: string;
    name: string;
    children: unknown[] = [];
    constructor(path: string) {
      this.path = path;
      this.name = path.split("/").pop() ?? path;
    }
  }

  class MockTFile {
    path: string;
    name: string;
    extension: string;
    stat: { size: number };
    constructor(path: string, name: string, extension: string, size: number) {
      this.path = path;
      this.name = name;
      this.extension = extension;
      this.stat = { size };
    }
  }

  class MockMarkdownView {
    file: MockTFile | null = null;
    contentEl: unknown;
    containerEl: unknown;
    editor: { getValue(): string };
    private mode: "source" | "preview" = "source";

    constructor(file: MockTFile, contentEl: unknown, getValue: () => string) {
      this.file = file;
      this.contentEl = contentEl;
      this.containerEl = contentEl;
      this.editor = { getValue };
    }

    getMode(): "source" | "preview" {
      return this.mode;
    }

    setMode(mode: "source" | "preview"): void {
      this.mode = mode;
    }
  }

  return { clipboardState, MockTFile, MockTFolder, MockMarkdownView };
});

class MockElement {
  ownerDocument: MockDocument;
  isConnected = true;
  children: MockElement[] = [];
  contentElRef?: MockElement;
  editorView?: unknown;

  constructor(ownerDocument: MockDocument) {
    this.ownerDocument = ownerDocument;
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  closest<T extends MockElement>(selector: string): T | null {
    if (selector === ".cm-content") {
      return this as unknown as T;
    }
    return null;
  }

  querySelector<T extends MockElement>(selector: string): T | null {
    if (selector === ".markdown-source-view .cm-content") {
      return (this.contentElRef ?? this.children[0] ?? null) as T | null;
    }
    return null;
  }
}

class MockDocument {
  listeners = new Map<string, Array<(event: unknown) => void>>();
  selection: { rangeCount: number; isCollapsed: boolean; anchorNode: unknown } | null = null;
  defaultView = { Node: MockElement, Element: MockElement };

  getSelection() {
    return this.selection;
  }

  dispatch(type: string, event: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(event);
    }
  }
}

vi.mock("obsidian", async () => {
  const { StateField } = await import("@codemirror/state");
  const editorInfoField = StateField.define<{ file: InstanceType<typeof MockTFile> | null }>({
    create: () => ({ file: null }),
    update: (value) => value
  });
  return {
    Component: class Component {
      registerDomEvent(doc: MockDocument, type: string, handler: (event: unknown) => void) {
        const list = doc.listeners.get(type) ?? [];
        list.push(handler);
        doc.listeners.set(type, list);
      }
    },
    TFile: MockTFile,
    TFolder: MockTFolder,
    MarkdownView: MockMarkdownView,
    Notice: class Notice {
      constructor(public message: string) {}
    },
    editorInfoField,
    getFrontMatterInfo(content: string) {
      if (!content.startsWith("---\n")) {
        return { exists: false, frontmatter: "", contentStart: 0 };
      }
      const end = content.indexOf("\n---\n", 4);
      if (end === -1) {
        return { exists: false, frontmatter: "", contentStart: 0 };
      }
      return {
        exists: true,
        frontmatter: content.slice(4, end),
        contentStart: end + 5
      };
    },
    parseYaml(yaml: string) {
      const result: Record<string, string> = {};
      for (const line of yaml.split("\n")) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          result[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
        }
      }
      return result;
    },
    htmlToMarkdown: () => ""
  };
});

vi.mock("@codemirror/view", () => ({
  ViewPlugin: {
    fromClass: () => clipboardState.positionsPlugin
  },
  EditorView: {
    domEventObservers(observers: { copy?: (event: unknown, editor: unknown) => void; cut?: (event: unknown, editor: unknown) => void }) {
      clipboardState.domObservers = observers;
      return { observers };
    },
    findFromDOM(dom: object) {
      return clipboardState.cmByDom.get(dom) ?? null;
    }
  }
}));

const obsidianMock = await import("obsidian");
const realEditorInfoField = obsidianMock.editorInfoField as import("@codemirror/state").StateField<{ file: InstanceType<typeof MockTFile> | null }>;
const { BundleClipboard, getCopiedRanges, matchesClipboardSnippet } = await import("../src/obsidian/bundle-clipboard");

describe("BundleClipboard helpers", () => {
  it("matches custom MIME, HTML comment fallback, and editor plain-text fallback", () => {
    const editorSnippet = {
      plainText: "Hello ![pic](./assets/a.png)",
      token: "tok-1",
      mode: "editor" as const
    };

    expect(matchesClipboardSnippet(editorSnippet, {
      plainText: "Hello ![pic](./assets/a.png)",
      html: "",
      customToken: "tok-1",
      fileCount: 0
    })).toBe(true);

    expect(matchesClipboardSnippet(editorSnippet, {
      plainText: "Hello ![pic](./assets/a.png)",
      html: "<span>Hello</span><!--application/x-obsidian-document-bundle:tok-1-->",
      customToken: "",
      fileCount: 0
    })).toBe(true);

    // Simulates Cmd+Shift+V / clipboard manager / mobile stripping custom MIME and HTML
    expect(matchesClipboardSnippet(editorSnippet, {
      plainText: "Hello ![pic](./assets/a.png)",
      html: "",
      customToken: "",
      fileCount: 0
    })).toBe(true);

    // Rejects mismatched custom token, incoming files, and CRLF-normalized mismatch
    expect(matchesClipboardSnippet(editorSnippet, {
      plainText: "Hello ![pic](./assets/a.png)",
      html: "",
      customToken: "other-token",
      fileCount: 0
    })).toBe(false);

    expect(matchesClipboardSnippet(editorSnippet, {
      plainText: "Hello ![pic](./assets/a.png)",
      html: "",
      customToken: "",
      fileCount: 1
    })).toBe(false);

    // Reading View requires token or HTML marker
    const previewSnippet = {
      plainText: "Paragraph",
      token: "tok-2",
      mode: "preview" as const
    };
    expect(matchesClipboardSnippet(previewSnippet, {
      plainText: "Paragraph",
      html: "",
      customToken: "",
      fileCount: 0
    })).toBe(false);
    expect(matchesClipboardSnippet(previewSnippet, {
      plainText: "Paragraph",
      html: "Paragraph<!--application/x-obsidian-document-bundle:tok-2-->",
      customToken: "",
      fileCount: 0
    })).toBe(true);
  });

  it("computes multi-range and deduplicated linewise copied ranges", () => {
    const docText = "line 0 ![a](a.png)\nline 1\nline 2 ![b](b.png)";
    const multiState = EditorState.create({
      doc: docText,
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([
        EditorSelection.range(0, 18),
        EditorSelection.range(26, docText.length)
      ])
    });
    expect(getCopiedRanges(multiState)).toEqual([
      { from: 0, to: 18 },
      { from: 26, to: docText.length }
    ]);

    const linewiseState = EditorState.create({
      doc: docText,
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([
        EditorSelection.cursor(2),
        EditorSelection.cursor(8),
        EditorSelection.cursor(28)
      ])
    });
    expect(getCopiedRanges(linewiseState)).toEqual([
      { from: 0, to: 18 },
      { from: 26, to: docText.length }
    ]);
  });
});

describe("BundleClipboard workflow", () => {
  function setupEnvironment() {
    const doc = new MockDocument();
    const files = new Map<string, { file: InstanceType<typeof MockTFile>; data: string | ArrayBuffer }>();
    const trashed: string[] = [];
    const resolvedLinks: Record<string, Record<string, number>> = {};

    const addFile = (path: string, data: string | ArrayBuffer) => {
      const name = basename(path);
      const extIndex = name.lastIndexOf(".");
      const extension = extIndex === -1 ? "" : name.slice(extIndex + 1);
      const size = typeof data === "string" ? data.length : data.byteLength;
      const file = new MockTFile(path, name, extension, size);
      files.set(path, { file, data });
      return file;
    };

    const noteA = addFile("Bundle A/Bundle A.md", "Keep text\n![pic](./assets/photo.png)");
    const photoA = addFile("Bundle A/assets/photo.png", new Uint8Array([1, 2, 3, 4]).buffer);
    const noteB = addFile("Bundle B/Bundle B.md", "");
    const standalone = addFile("Standalone.md", "Normal note");

    const makeView = (file: InstanceType<typeof MockTFile>, stateRef: { state: EditorState }) => {
      const rootEl = new MockElement(doc);
      const cmContent = new MockElement(doc);
      rootEl.children.push(cmContent);
      rootEl.contentElRef = cmContent;
      const pending = new Set<unknown>();
      const cm = {
        dom: cmContent,
        get state() {
          return stateRef.state;
        },
        plugin: () => ({ pending }),
        dispatch: (spec: { changes?: unknown }) => {
          stateRef.state = stateRef.state.update(spec as Parameters<EditorState["update"]>[0]).state;
        }
      };
      clipboardState.cmByDom.set(cmContent, cm);
      const view = new MockMarkdownView(file, rootEl, () => stateRef.state.doc.toString());
      return { view, cm, cmContent };
    };

    const stateARef = {
      state: EditorState.create({
        doc: "Keep text\n![pic](./assets/photo.png)",
        extensions: [realEditorInfoField.init(() => ({ file: noteA }))]
      })
    };
    const stateBRef = {
      state: EditorState.create({
        doc: "",
        extensions: [realEditorInfoField.init(() => ({ file: noteB }))]
      })
    };
    const stateSRef = {
      state: EditorState.create({
        doc: "Normal note",
        extensions: [realEditorInfoField.init(() => ({ file: standalone }))]
      })
    };

    const viewA = makeView(noteA, stateARef);
    const viewB = makeView(noteB, stateBRef);
    const viewS = makeView(standalone, stateSRef);
    let activeView: InstanceType<typeof MockMarkdownView> = viewA.view;
    const leaves = [
      { view: viewA.view },
      { view: viewB.view },
      { view: viewS.view }
    ];

    const plugin = {
      settings: { handleBundleAttachments: true },
      registerEditorExtension: () => {},
      registerEvent: () => {},
      addChild: <T>(c: T) => c,
      removeChild: () => {},
      ensureFolder: async () => {},
      pathExists: async (path: string) => files.has(path),
      getBundleInfoForFile: (file: InstanceType<typeof MockTFile>) => {
        if (file.path === "Standalone.md") return null;
        const folderPath = dirname(file.path);
        return {
          folderPath,
          folderName: basename(folderPath),
          mainFilePath: file.path,
          assetsFolderPath: `${folderPath}/assets`
        };
      },
      t: (key: string) => key,
      app: {
        workspace: {
          containerEl: { ownerDocument: doc },
          iterateAllLeaves: (cb: (leaf: { view: InstanceType<typeof MockMarkdownView> }) => void) => leaves.forEach(cb),
          onLayoutReady: (cb: () => void) => cb(),
          on: () => ({}),
          getActiveViewOfType: () => activeView
        },
        vault: {
          getFileByPath: (path: string) => files.get(path)?.file ?? null,
          getAbstractFileByPath: (path: string) => files.get(path)?.file ?? null,
          read: async (file: InstanceType<typeof MockTFile>) => String(files.get(file.path)?.data ?? ""),
          readBinary: async (file: InstanceType<typeof MockTFile>) => files.get(file.path)?.data as ArrayBuffer,
          createBinary: async (path: string, data: ArrayBuffer) => addFile(path, data)
        },
        metadataCache: {
          resolvedLinks,
          getFirstLinkpathDest: (linkpath: string) => files.get(linkpath)?.file ?? null,
          getFileCache: () => null
        },
        fileManager: {
          trashFile: async (file: InstanceType<typeof MockTFile>) => {
            trashed.push(file.path);
            files.delete(file.path);
          }
        }
      }
    } as unknown as DocumentsBundlePlugin;

    const clipboard = new BundleClipboard(plugin);

    const makeClipboardData = (initial: Record<string, string> = {}) => {
      const store = new Map<string, string>(Object.entries(initial));
      return {
        files: [] as File[],
        getData: (type: string) => store.get(type) ?? "",
        setData: (type: string, value: string) => { store.set(type, value); },
        get store() { return store; }
      };
    };

    const runCut = (targetView: typeof viewA, from: number, to: number) => {
      activeView = targetView.view;
      const before = targetView.cm.state.doc.toString();
      const cutText = before.slice(from, to);
      const selectedState = EditorState.create({
        doc: before,
        selection: EditorSelection.range(from, to),
        extensions: [realEditorInfoField.init(() => ({ file: targetView.view.file }))]
      });
      const data = makeClipboardData({ "text/plain": cutText });
      const event = {
        type: "cut",
        target: targetView.cmContent,
        clipboardData: data,
        defaultPrevented: true,
        preventDefault() { this.defaultPrevented = true; }
      };
      clipboardState.domObservers?.cut?.(event, { state: selectedState, dom: targetView.cmContent });
      // Native cut deletes the selection in the editor before bubbling to document
      targetView.cm.dispatch({ changes: { from, to, insert: "" } });
      doc.dispatch("cut", event);
      return data;
    };

    const runCopy = (targetView: typeof viewA, from: number, to: number) => {
      activeView = targetView.view;
      const docText = targetView.cm.state.doc.toString();
      const copiedText = docText.slice(from, to);
      const selectedState = EditorState.create({
        doc: docText,
        selection: EditorSelection.range(from, to),
        extensions: [realEditorInfoField.init(() => ({ file: targetView.view.file }))]
      });
      const data = makeClipboardData({ "text/plain": copiedText });
      const event = {
        type: "copy",
        target: targetView.cmContent,
        clipboardData: data,
        defaultPrevented: true,
        preventDefault() { this.defaultPrevented = true; }
      };
      clipboardState.domObservers?.copy?.(event, { state: selectedState, dom: targetView.cmContent });
      doc.dispatch("copy", event);
      return data;
    };

    const runPaste = async (targetView: typeof viewB, data: ReturnType<typeof makeClipboardData>) => {
      activeView = targetView.view;
      const event = {
        type: "paste",
        target: targetView.cmContent,
        clipboardData: data,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; }
      };
      const handled = clipboard.handlePaste(event as unknown as ClipboardEvent, targetView.view as unknown as import("obsidian").MarkdownView);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return handled;
    };

    return { files, trashed, resolvedLinks, addFile, noteA, photoA, noteB, viewA, viewB, viewS, stateARef, stateBRef, stateSRef, runCut, runCopy, runPaste, makeClipboardData };
  }

  it("trashes source attachment after cut-paste when no references remain", async () => {
    const env = setupEnvironment();
    const start = env.stateARef.state.doc.toString().indexOf("![pic]");
    const end = env.stateARef.state.doc.toString().length;
    const data = env.runCut(env.viewA, start, end);

    const handled = await env.runPaste(env.viewB, data);
    expect(handled).toBe(true);
    expect(env.files.has("Bundle B/assets/photo.png")).toBe(true);
    expect(env.files.has("Bundle A/assets/photo.png")).toBe(false);
    expect(env.trashed).toEqual(["Bundle A/assets/photo.png"]);
  });

  it("keeps source attachment after cut-paste if referenced in source bundle-cover frontmatter", async () => {
    const env = setupEnvironment();
    env.viewA.cm.dispatch({
      changes: {
        from: 0,
        to: env.stateARef.state.doc.length,
        insert: "---\nbundle-cover: ./assets/photo.png\n---\n![pic](./assets/photo.png)"
      }
    });
    const text = env.stateARef.state.doc.toString();
    const start = text.indexOf("![pic]");
    const data = env.runCut(env.viewA, start, text.length);

    const handled = await env.runPaste(env.viewB, data);
    expect(handled).toBe(true);
    expect(env.files.has("Bundle B/assets/photo.png")).toBe(true);
    expect(env.files.has("Bundle A/assets/photo.png")).toBe(true);
    expect(env.trashed).toEqual([]);
  });

  it("keeps source attachment after cut-paste if referenced by another note in the vault", async () => {
    const env = setupEnvironment();
    env.resolvedLinks["Other Note.md"] = { "Bundle A/assets/photo.png": 1 };
    const text = env.stateARef.state.doc.toString();
    const start = text.indexOf("![pic]");
    const data = env.runCut(env.viewA, start, text.length);

    const handled = await env.runPaste(env.viewB, data);
    expect(handled).toBe(true);
    expect(env.files.has("Bundle B/assets/photo.png")).toBe(true);
    expect(env.files.has("Bundle A/assets/photo.png")).toBe(true);
    expect(env.trashed).toEqual([]);
  });

  it("clears stale bundle snippet when copying from a normal note", async () => {
    const env = setupEnvironment();
    const text = env.stateARef.state.doc.toString();
    const start = text.indexOf("![pic]");
    const bundleData = env.runCopy(env.viewA, start, text.length);

    // Copy from Standalone.md
    env.runCopy(env.viewS, 0, env.stateSRef.state.doc.length);

    // Pasting old plain-text-only clipboard data should no longer match stale snippet
    const plainOnly = env.makeClipboardData({ "text/plain": bundleData.getData("text/plain") });
    const handled = await env.runPaste(env.viewB, plainOnly);
    expect(handled).toBe(false);
    expect(env.files.has("Bundle B/assets/photo.png")).toBe(false);
  });

  it("copies embedded single-file html widgets across bundles while preserving alt options", async () => {
    const env = setupEnvironment();
    const htmlBytes = new TextEncoder().encode("<!DOCTYPE html><body>Widget</body>").buffer;
    env.addFile("Bundle A/assets/spring-lab.html", htmlBytes);
    const embedLine = "![Spring Lab|400,light](./assets/spring-lab.html)";
    env.viewA.cm.dispatch({
      changes: { from: 0, to: env.stateARef.state.doc.length, insert: `Intro\n${embedLine}` }
    });
    const text = env.stateARef.state.doc.toString();
    const start = text.indexOf(embedLine);
    const data = env.runCopy(env.viewA, start, text.length);

    const handled = await env.runPaste(env.viewB, data);
    expect(handled).toBe(true);
    expect(env.stateBRef.state.doc.toString()).toBe(embedLine);
    expect(env.files.has("Bundle B/assets/spring-lab.html")).toBe(true);
    expect(env.files.has("Bundle A/assets/spring-lab.html")).toBe(true);
  });

  it("moves unreferenced single-file html widget on cut-paste between bundles", async () => {
    const env = setupEnvironment();
    const htmlBytes = new TextEncoder().encode("<!DOCTYPE html><body>Widget</body>").buffer;
    env.addFile("Bundle A/assets/spring-lab.html", htmlBytes);
    const embedLine = "![Spring Lab|400,light](./assets/spring-lab.html)";
    env.viewA.cm.dispatch({
      changes: { from: 0, to: env.stateARef.state.doc.length, insert: `Keep\n${embedLine}` }
    });
    const text = env.stateARef.state.doc.toString();
    const start = text.indexOf(embedLine);
    const data = env.runCut(env.viewA, start, text.length);

    const handled = await env.runPaste(env.viewB, data);
    expect(handled).toBe(true);
    expect(env.files.has("Bundle B/assets/spring-lab.html")).toBe(true);
    expect(env.files.has("Bundle A/assets/spring-lab.html")).toBe(false);
    expect(env.trashed).toEqual(["Bundle A/assets/spring-lab.html"]);
  });
});
