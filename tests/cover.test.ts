import { COVER_PROPERTY, localCoverPath } from "../src/core/cover";
import { randomCommonsCover, type CommonsResult } from "../src/core/commons-photos";
import { createBundleDocument, copyBundle, moveBundle } from "../src/core/operations";
import { getBundleInfoFromFolderPath } from "../src/core/bundle";
import { MemoryBundleFileSystem } from "./memory-fs";

describe("bundle covers", () => {
  it("stores only the selected photo URL in a new bundle and preserves it when copied or moved", async () => {
    const fs = new MemoryBundleFileSystem();
    const url = await randomCommonsCover("", async () => result(photo("Mountain.jpg")));
    const content = `---\n${COVER_PROPERTY}: "${url}"\n---\n\n`;
    const original = await createBundleDocument(fs, "", "Notes", "assets", content);
    const copy = await copyBundle(fs, getBundleInfoFromFolderPath(original.folderPath), "");
    expect(await fs.readTextFile(copy.mainFilePath)).toBe(content);
    await fs.createFolder("Elsewhere");
    const moved = await moveBundle(fs, copy, "Elsewhere");
    expect(await fs.readTextFile(moved.mainFilePath)).toBe(content);
  });

  it("resolves images within assets, including subfolders and literal percent signs", () => {
    expect(localCoverPath("./assets/山 100%.jpg")).toBe("山 100%.jpg");
    expect(localCoverPath("./assets/风景/山 100%.jpg")).toBe("风景/山 100%.jpg");
    for (const path of ["./assets/../x.jpg", "./assets/trip/../x.jpg", "./assets//x.jpg", "./assets/a\\b.jpg", "/x.png", "./assets/a.pdf", "https://example.org/x.png"]) {
      expect(localCoverPath(path)).toBeNull();
    }
  });
});

const base = "https://upload.wikimedia.org/wikipedia/commons/a/ab/";
function photo(filename: string) {
  return { url: base + filename, width: 2560, height: 1440, size: 2000000,
    mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" } } };
}
function result(...images: ReturnType<typeof photo>[]): CommonsResult {
  return { query: { pages: images.map(image => ({ imageinfo: [image] })) } };
}

describe("live Wikimedia Commons covers", () => {
  it("queries Commons for every selection and excludes only the current image", async () => {
    const a = photo("Lake_%28Alps%29.jpg?utm_source=commons");
    const b = photo("Falls.jpg");
    const query = vi.fn(async (_url: string) => result(a, b));
    expect(await randomCommonsCover(base + "Lake_(Alps).jpg", query)).toBe(b.url);
    expect(await randomCommonsCover(b.url, query)).toBe(base + "Lake_%28Alps%29.jpg");
    expect(query).toHaveBeenCalledTimes(2);
    const url = new URL(query.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe("https://commons.wikimedia.org/w/api.php");
    expect(url.searchParams.get("gsrsort")).toBe("random");
    expect(url.searchParams.get("gsrsearch")).toContain("haswbstatement:P275=Q6938433");
  });

  it("resamples a different subject for an empty batch and accepts only wide CC0 photos", async () => {
    const img = photo("Hills.jpg");
    const unsuitable = result({ ...img, width: 800 }, { ...img, height: 3000 }, { ...img, size: 20_000_000 },
      { ...img, mime: "image/svg+xml" }, { ...img, url: "https://example.com/photo.jpg" },
      { ...img, extmetadata: { LicenseShortName: { value: "CC BY-SA" } } });
    const query = vi.fn<(url: string) => Promise<CommonsResult>>()
      .mockResolvedValueOnce(unsuitable).mockResolvedValueOnce(result(img));
    expect(await randomCommonsCover("", query)).toBe(img.url);
    const subjects = query.mock.calls.map(([url]) => new URL(url).searchParams.get("gsrsearch"));
    expect(new Set(subjects).size).toBe(2);
  });

  it("keeps the current image out even if Commons only returns that image", async () => {
    const img = photo("Lake.jpg");
    const query = vi.fn(async () => result(img));
    await expect(randomCommonsCover(img.url, query)).rejects.toThrow("No matching");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("stops immediately on API or network errors", async () => {
    for (const query of [vi.fn(async () => ({ error: { code: "maxlag" } })),
      vi.fn(async () => { throw new Error("offline"); })]) {
      await expect(randomCommonsCover("", query)).rejects.toThrow();
      expect(query).toHaveBeenCalledTimes(1);
    }
  });
});
