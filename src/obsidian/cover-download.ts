/** Wikimedia's upload CDN allows cross-origin GETs. XHR exposes byte progress and cancellation on mobile too. */
export function downloadOriginal(
  url: string, signal: AbortSignal, progress: (bytes: number, total: number) => void
): Promise<{ bytes: ArrayBuffer; type: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Download canceled")); return; }
    const request = new XMLHttpRequest();
    request.open("GET", url);
    request.responseType = "arraybuffer";
    request.timeout = 180_000;
    const abort = () => request.abort();
    request.onloadend = () => signal.removeEventListener("abort", abort);
    request.onprogress = event => progress(event.loaded, event.lengthComputable ? event.total : 0);
    request.onabort = request.onerror = request.ontimeout = () => reject(new Error("Original download interrupted"));
    request.onload = () => {
      const bytes = request.response as ArrayBuffer | null;
      if (request.status !== 200 || !bytes?.byteLength) { reject(new Error("Invalid photo response")); return; }
      const type = (request.getResponseHeader("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
      resolve({ bytes, type });
    };
    request.send();
    signal.addEventListener("abort", abort, { once: true });
  });
}
