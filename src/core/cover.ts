import { isImageFilename } from "./path";

export const COVER_PROPERTY = "bundle-cover";

export function isNetworkCover(value: string): boolean {
  return value.startsWith("https://upload.wikimedia.org/wikipedia/commons/");
}

export function localCoverPath(value: string): string | null {
  const prefix = "./assets/";
  if (!value.startsWith(prefix)) return null;
  const path = value.slice(prefix.length);
  if (path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) return null;
  return isImageFilename(path) ? path : null;
}
