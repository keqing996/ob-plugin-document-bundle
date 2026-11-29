import { isNetworkCover } from "./cover";

// Wikidata subjects for mountains, waterfalls, forests, lakes and sunsets.
const subjects = ["Q8502", "Q34038", "Q4421", "Q23397", "Q166564"];

interface CommonsImage {
  url?: string;
  width?: number;
  height?: number;
  size?: number;
  mime?: string;
  extmetadata?: { LicenseShortName?: { value?: string } };
}

export interface CommonsResult {
  error?: { code: string };
  query?: { pages?: { imageinfo?: CommonsImage[] }[] };
}

function photoKey(url: string): string {
  // Old notes may use a different percent-encoding for the same filename.
  const path = url.split(/[?#]/, 1)[0];
  try { return decodeURIComponent(path); } catch { return path; }
}

export async function randomCommonsCover(
  current: string, query: (url: string) => Promise<CommonsResult>
): Promise<string> {
  const remaining = [...subjects];
  const previous = photoKey(current);
  for (let attempt = 0; attempt < 2; attempt++) {
    const [subject] = remaining.splice(Math.floor(Math.random() * remaining.length), 1);
    const params = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", generator: "search", gsrnamespace: "6",
      gsrsearch: `haswbstatement:P180=${subject} haswbstatement:P4082 haswbstatement:P275=Q6938433 filemime:"image/jpeg" filew:>1500`,
      gsrsort: "random", gsrlimit: "12", prop: "imageinfo", iiprop: "url|size|mime|extmetadata",
      iiextmetadatafilter: "LicenseShortName", maxlag: "5"
    });
    const response = await query("https://commons.wikimedia.org/w/api.php?" + params.toString());
    if (response.error) throw new Error(response.error.code);
    const urls: string[] = [];
    for (const page of response.query?.pages ?? []) {
      const image = page.imageinfo?.[0];
      if (!image?.url || !isNetworkCover(image.url) || image.mime !== "image/jpeg" ||
        image.extmetadata?.LicenseShortName?.value !== "CC0" || !image.width || !image.height ||
        image.width < 1500 || image.width / image.height < 1.3 || !image.size || image.size > 8 * 1024 * 1024) continue;
      const url = image.url.split(/[?#]/, 1)[0];
      if (photoKey(url) !== previous) urls.push(url);
    }
    if (urls.length) return urls[Math.floor(Math.random() * urls.length)];
  }
  throw new Error("No matching Commons photo");
}
