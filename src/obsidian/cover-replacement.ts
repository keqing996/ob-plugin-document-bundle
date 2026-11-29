/** One deadline for the search and, when replacing a cover, the image decode. */
export async function loadNetworkCover(selection: Promise<string>, replacement?: HTMLImageElement | null): Promise<string> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error("Network cover timed out")), 30_000);
  });
  try {
    const url = await Promise.race([selection, timeout]);
    if (replacement) {
      replacement.referrerPolicy = "no-referrer";
      replacement.src = url;
      await Promise.race([replacement.decode(), timeout]);
    }
    return url;
  } catch (error) {
    replacement?.removeAttribute("src");
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}
