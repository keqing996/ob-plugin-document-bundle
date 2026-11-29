import { downloadOriginal } from "../src/obsidian/cover-download";

function transfer() {
  const xhr = {
    open: vi.fn(), send: vi.fn(), abort: vi.fn(() => { xhr.onabort(); xhr.onloadend(); }),
    onprogress: (_e: { loaded: number; total: number; lengthComputable: boolean }) => {},
    onabort: () => {}, onloadend: () => {}, onload: () => {}, ontimeout: () => {},
    status: 200, response: Uint8Array.of(1, 2).buffer, getResponseHeader: () => "image/jpeg; charset=binary"
  };
  vi.stubGlobal("XMLHttpRequest", vi.fn(function () { return xhr; }));
  const controller = new AbortController();
  const progress = vi.fn();
  const task = downloadOriginal("https://upload.wikimedia.org/example.jpg", controller.signal, progress);
  return { xhr, progress, controller, task };
}

afterEach(() => vi.unstubAllGlobals());

it("reports transferred bytes with or without a known length and returns the full response", async () => {
  const { xhr, progress, task } = transfer();
  xhr.onprogress({ loaded: 1, total: 0, lengthComputable: false });
  xhr.onprogress({ loaded: 2, total: 2, lengthComputable: true });
  expect(progress.mock.calls).toEqual([[1, 0], [2, 2]]);
  xhr.onload(); xhr.onloadend();
  expect(await task).toEqual({ bytes: xhr.response, type: "image/jpeg" });
});

it("aborts the transfer when covers are turned off and rejects a stalled download", async () => {
  const pending = transfer();
  pending.controller.abort();
  await expect(pending.task).rejects.toThrow();
  expect(pending.xhr.abort).toHaveBeenCalledOnce();
  const stalled = transfer();
  stalled.xhr.ontimeout();
  await expect(stalled.task).rejects.toThrow();
});
