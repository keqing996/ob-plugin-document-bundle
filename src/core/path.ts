export function normalizeVaultPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function joinVaultPath(...parts: string[]): string {
  return normalizeVaultPath(parts.filter((part) => part.length > 0).join("/"));
}

export function normalizeDotSegments(path: string): string {
  const segments: string[] = [];
  for (const segment of normalizeVaultPath(path).split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }

  return segments.join("/");
}

export function toRelativeMarkdownTarget(noteDir: string, targetPath: string): string {
  const fromParts = normalizeVaultPath(noteDir).split("/").filter(Boolean);
  const toParts = normalizeVaultPath(targetPath).split("/").filter(Boolean);

  while (fromParts.length > 0 && toParts.length > 0 && fromParts[0] === toParts[0]) {
    fromParts.shift();
    toParts.shift();
  }

  const relativeParts = [...fromParts.map(() => ".."), ...toParts];
  const relativePath = relativeParts.join("/");
  return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
}

export function dirname(path: string): string {
  const normalized = normalizeVaultPath(path);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? "" : normalized.slice(0, index);
}

export function basename(path: string): string {
  const normalized = normalizeVaultPath(path);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

export function extname(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index).toLowerCase();
}

export function stripExtension(filename: string): string {
  const index = filename.lastIndexOf(".");
  return index <= 0 ? filename : filename.slice(0, index);
}

export function stripMarkdownExtension(filename: string): string {
  return filename.toLowerCase().endsWith(".md") ? filename.slice(0, -3) : filename;
}

export function sanitizeDocumentName(name: string): string {
  return name.trim().replace(/[/:\\]/g, "-").replace(/\s+/g, " ");
}

export function assertValidDocumentName(name: string): void {
  const trimmed = name.trim();
  const sanitized = sanitizeDocumentName(name);
  if (sanitized.length === 0) {
    throw new Error("Document name cannot be empty.");
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    hasControlCharacter(name) ||
    /[. ]$/.test(name) ||
    /[<>?"*|]/.test(sanitized) ||
    isWindowsReservedName(stripExtension(sanitized))
  ) {
    throw new Error("Document name contains unsupported characters.");
  }
}

export function incrementName(name: string, index: number): string {
  return index === 0 ? name : `${name} ${index}`;
}

export function incrementFilename(filename: string, index: number): string {
  if (index === 0) {
    return filename;
  }

  const extension = extname(filename);
  if (extension.length === 0) {
    return `${filename}-${index}`;
  }

  return `${filename.slice(0, -extension.length)}-${index}${extension}`;
}

const NON_ATTACHMENT_EXTENSIONS = new Set([".md", ".canvas", ".base"]);

export function isImageFilename(filename: string): boolean {
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"].includes(extname(filename));
}

export function isHtmlFilename(filename: string): boolean {
  const extension = extname(filename);
  return extension === ".html" || extension === ".htm";
}

export function isAttachmentFilename(filename: string): boolean {
  const extension = extname(filename);
  if (extension.length === 0 || NON_ATTACHMENT_EXTENSIONS.has(extension)) {
    return false;
  }

  return /^\.(?=.*[a-z])[a-z0-9]{1,10}$/i.test(extension);
}

export function resolveRelativeVaultPath(noteDir: string, relativePath: string): string | null {
  const segments = normalizeVaultPath(noteDir).split("/").filter(Boolean);
  for (const segment of relativePath.replace(/\\/g, "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
    } else {
      segments.push(segment);
    }
  }

  return segments.length > 0 ? segments.join("/") : null;
}

export function encodeMarkdownPath(path: string): string {
  return path.split("/").map(encodeMarkdownPathSegment).join("/");
}

function encodeMarkdownPathSegment(segment: string): string {
  return encodeURIComponent(segment)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function isWindowsReservedName(name: string): boolean {
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
}

function hasControlCharacter(name: string): boolean {
  return [...name].some((character) => {
    const code = character.charCodeAt(0);
    return code >= 0 && code <= 31;
  });
}

export function formatTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join("") + "-" + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join("");
}
