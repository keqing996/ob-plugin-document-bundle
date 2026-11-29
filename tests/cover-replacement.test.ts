import { loadNetworkCover } from "../src/obsidian/cover-replacement";

const url = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Lake.jpg";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function imageFixture(decode: () => Promise<void>) {
  const image = { src: "", referrerPolicy: "", decode: vi.fn(decode), removeAttribute: vi.fn(() => { image.src = ""; }) };
  return { image, load: (selection = Promise.resolve(url)) => loadNetworkCover(selection, image as unknown as HTMLImageElement) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("returns the chosen URL only once the same image element is ready to display", async () => {
  const decoding = deferred<void>();
  const { image, load } = imageFixture(() => decoding.promise);
  const ready = vi.fn();
  const result = load().then(ready);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(image.src).toBe(url);
  expect(image.referrerPolicy).toBe("no-referrer");
  expect(ready).not.toHaveBeenCalled();
  decoding.resolve();
  await result;
  expect(ready).toHaveBeenCalledWith(url);
  expect(image.src).toBe(url);
  expect(vi.getTimerCount()).toBe(0);
});

it("discards a broken photo", async () => {
  const { image, load } = imageFixture(async () => { throw new Error("Invalid image"); });
  await expect(load()).rejects.toThrow("Invalid image");
  expect(image.src).toBe("");
  expect(vi.getTimerCount()).toBe(0);
});

it("times out the first lookup on a coverless note and lets a retry finish independently", async () => {
  const slow = deferred<string>();
  const rejected = expect(loadNetworkCover(slow.promise)).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  await expect(loadNetworkCover(Promise.resolve(url))).resolves.toBe(url);
  slow.resolve("late result");
  expect(vi.getTimerCount()).toBe(0);
});

it("never starts loading a search result that arrives after the deadline", async () => {
  const search = deferred<string>();
  const { image, load } = imageFixture(async () => {});
  const rejected = expect(load(search.promise)).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  search.resolve(url);
  await vi.advanceTimersByTimeAsync(0);
  expect(image.decode).not.toHaveBeenCalled();
  expect(image.src).toBe("");
});

it("uses one deadline for search and decoding, and permits a fresh attempt", async () => {
  const search = deferred<string>();
  const decoding = deferred<void>();
  const { image, load } = imageFixture(() => decoding.promise);
  const rejected = expect(load(search.promise)).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(22_000);
  search.resolve(url);
  await vi.advanceTimersByTimeAsync(8_000);
  await rejected;
  expect(image.src).toBe("");
  decoding.resolve();
  await expect(load()).resolves.toBe(url);
});
