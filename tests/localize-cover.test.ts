import type { MarkdownView, TFile } from "obsidian";
import type DocumentsBundlePlugin from "../src/main";
import { COVER_PROPERTY } from "../src/core/cover";
import { localizeNetworkCover } from "../src/obsidian/localize-cover";

import { downloadOriginal } from "../src/obsidian/cover-download";
vi.mock("../src/obsidian/cover-download", () => ({ downloadOriginal: vi.fn() }));
const url = "https://upload.wikimedia.org/wikipedia/commons/9/98/Sunset_In_The_Dolomites_%28184317415%29.jpeg";
const bytes = Uint8Array.of(255, 216, 255, 217).buffer;
const response = { bytes, type: "image/jpeg" };
const decode = vi.fn(async () => {});

function fixture() {
  const folder = { path: "Note/assets" };
  const note = { path: "Note/Note.md" } as TFile;
  const fields: Record<string, unknown> = { [COVER_PROPERTY]: url, author: "River" };
  const files = new Map<string, ArrayBuffer>([[folder.path + "/cover.jpg", new ArrayBuffer(1)]]);
  const createBinary = vi.fn(async (path: string, data: ArrayBuffer) => {
    if (files.has(path)) throw Error("Collision");
    files.set(path, data);
    return { path, parent: folder };
  });
  const processFrontMatter = vi.fn(async (_file: TFile, update: (fm: Record<string, unknown>) => void) => update(fields));
  const plugin = {
    app: {
      vault: { getFileByPath: () => note, createBinary },
      fileManager: { processFrontMatter, trashFile: async (image: TFile) => files.delete(image.path) }
    },
    ensureFolder: vi.fn(), pathExists: async (path: string) => files.has(path),
    getBundleInfoForFile: () => ({ assetsFolderPath: folder.path })
  } as unknown as DocumentsBundlePlugin;
  const save = vi.fn();
  const view = { file: note, getMode: () => "source", save } as unknown as MarkdownView;
  const saving = vi.fn();
  return { fields, files, createBinary, processFrontMatter, save, saving, run: (isCurrent = () => true) =>
    localizeNetworkCover(plugin, view, note, url, isCurrent, new AbortController().signal, vi.fn(), saving) };
}

beforeEach(() => {
  vi.mocked(downloadOriginal).mockReset().mockResolvedValue(response);
  decode.mockClear();
  vi.stubGlobal("Image", class { decode = decode; });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps original image bytes, avoids collisions, and only changes the cover field", async () => {
  const f = fixture();
  expect(await f.run()).toBe(true);
  expect(downloadOriginal).toHaveBeenCalledWith(url, expect.any(AbortSignal), expect.any(Function));
  expect(f.saving).toHaveBeenCalledOnce();
  expect(f.fields).toEqual({ author: "River", [COVER_PROPERTY]: "./assets/cover-1.jpg" });
  expect(f.files.get("Note/assets/cover-1.jpg")).toBe(bytes);
  expect(f.files.get("Note/assets/cover.jpg")?.byteLength).toBe(1);
  expect(f.save).toHaveBeenCalled();
});

it("does not replace a newer cover during a download", async () => {
  const f = fixture();
  const first = f.run();
  f.fields[COVER_PROPERTY] = "./assets/new.jpg";
  expect(await first).toBe(false);
  expect(downloadOriginal).toHaveBeenCalledTimes(1);
  expect(f.fields[COVER_PROPERTY]).toBe("./assets/new.jpg");
  expect(f.files.size).toBe(1);
});

it("honors a newer selection even before it changes the frontmatter", async () => {
  const f = fixture();
  let current = true;
  const first = f.run(() => current);
  current = false;
  expect(await first).toBe(false);
  expect(f.createBinary).not.toHaveBeenCalled();
  expect(f.fields[COVER_PROPERTY]).toBe(url);
});

it("retains the URL after a network failure and permits a retry", async () => {
  const f = fixture();
  vi.mocked(downloadOriginal).mockRejectedValueOnce(Error("offline"));
  await expect(f.run()).rejects.toThrow("offline");
  expect(f.fields[COVER_PROPERTY]).toBe(url);
  expect(f.createBinary).not.toHaveBeenCalled();
  expect(await f.run()).toBe(true);
});

it("rejects a corrupt image before writing a file", async () => {
  const f = fixture();
  decode.mockRejectedValueOnce(Error("corrupt"));
  await expect(f.run()).rejects.toThrow("corrupt");
  expect(f.fields[COVER_PROPERTY]).toBe(url);
  expect(f.createBinary).not.toHaveBeenCalled();
});

it("rolls back the new file when updating the note fails", async () => {
  const f = fixture();
  f.processFrontMatter.mockImplementationOnce(async (_file, update) => {
    update({ ...f.fields });
    throw Error("write failed");
  });
  await expect(f.run()).rejects.toThrow("write failed");
  expect(f.fields[COVER_PROPERTY]).toBe(url);
  expect(f.files.size).toBe(1);
});
