import { commonsPreviewUrl } from "../core/commons-photos";

/** One deadline for selecting the original URL and decoding its display-sized replacement. */
export async function loadNetworkCover(
  selection: Promise<string>, replacement: HTMLImageElement | null, width: number, signal: AbortSignal
): Promise<string> {
  let timer: number | undefined;
  let cancel!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Cover selection ended"));
    timer = window.setTimeout(() => reject(new Error("Network cover timed out")), 30_000);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const url = await Promise.race([selection, deadline]);
    if (replacement) {
      replacement.referrerPolicy = "no-referrer";
      replacement.src = commonsPreviewUrl(url, width);
      await Promise.race([replacement.decode(), deadline]);
    }
    return url;
  } catch (error) {
    replacement?.removeAttribute("src");
    throw error;
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
