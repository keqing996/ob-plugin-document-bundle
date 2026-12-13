import type { BundleInfo } from "../types";
import { basename, isHtmlFilename, joinVaultPath, normalizeVaultPath } from "./path";

export type InlineWidgetLazyMode = "visible" | "click" | "eager";
export type InlineWidgetThemeMode = "auto" | "light" | "dark";

export interface InlineWidgetSpec {
  title?: string;
  height: "auto" | number;
  minHeight: number;
  maxHeight: number;
  lazy: InlineWidgetLazyMode;
  theme: InlineWidgetThemeMode;
}

export interface ResolvedBundleWidgetSource {
  assetRelPath: string;
  vaultPath: string;
}

export interface StandaloneHtmlEmbedMatch {
  from: number;
  to: number;
  rawAlt: string;
  rawSrc: string;
  spec: InlineWidgetSpec;
  resolved: ResolvedBundleWidgetSource;
}

const DEFAULT_MIN_HEIGHT = 120;
const DEFAULT_MAX_HEIGHT = 1600;
const MIN_CLAMP_HEIGHT = 60;
const MAX_CLAMP_HEIGHT = 4000;
const EXTERNAL_OR_URI_RE = /^(?:[a-z][\w+.-]*:|\/\/)/i;

type ParsedOption =
  | { kind: "height"; value: "auto" | number }
  | { kind: "theme"; value: InlineWidgetThemeMode }
  | { kind: "lazy"; value: InlineWidgetLazyMode };

export function parseInlineWidgetAlt(rawAlt: string, rawSrc?: string): InlineWidgetSpec {
  const parts = splitOnUnescapedPipe(rawAlt);
  let cutoff = parts.length;
  const recognizedSegments: ParsedOption[][] = [];

  for (let i = parts.length - 1; i >= 1; i--) {
    const parsedTokens = parseOptionSegment(parts[i]);
    if (!parsedTokens) {
      break;
    }
    cutoff = i;
    recognizedSegments.unshift(parsedTokens);
  }

  let height: "auto" | number = "auto";
  let theme: InlineWidgetThemeMode = "auto";
  let lazy: InlineWidgetLazyMode = "visible";

  for (const segmentTokens of recognizedSegments) {
    for (const opt of segmentTokens) {
      if (opt.kind === "height") {
        height = opt.value;
      } else if (opt.kind === "theme") {
        theme = opt.value;
      } else {
        lazy = opt.value;
      }
    }
  }

  const candidateTitle = parts.slice(0, cutoff).join("|").trim().replace(/\\\|/g, "|");
  const normalizedSrc = rawSrc?.trim();
  const title = candidateTitle.length === 0 || (normalizedSrc && candidateTitle === normalizedSrc)
    ? undefined
    : candidateTitle;

  return {
    title,
    height,
    minHeight: DEFAULT_MIN_HEIGHT,
    maxHeight: DEFAULT_MAX_HEIGHT,
    lazy,
    theme
  };
}

export function extractBundleAssetsRelativePath(rawSrc: string, assetsFolderName: string): string | null {
  const trimmed = rawSrc.trim();
  if (trimmed.length === 0 || EXTERNAL_OR_URI_RE.test(trimmed) || trimmed.startsWith("/")) {
    return null;
  }

  const clean = stripQueryAndHash(trimmed).replace(/\\/g, "/");
  if (clean.length === 0 || clean.startsWith("/")) {
    return null;
  }

  const decoded = decodeSafe(clean);
  if (decoded.length === 0 || decoded.startsWith("/")) {
    return null;
  }

  const segments: string[] = [];
  for (const segment of decoded.split("/")) {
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

  const normalized = segments.join("/");
  const prefix = `${assetsFolderName}/`;
  if (!normalized.startsWith(prefix)) {
    return null;
  }

  const assetRelPath = normalized.slice(prefix.length);
  return assetRelPath.length > 0 ? assetRelPath : null;
}

export function isVaultPathInsideFolder(targetPath: string, folderPath: string): boolean {
  const normalizedTarget = normalizeVaultPath(targetPath);
  const normalizedFolder = normalizeVaultPath(folderPath);
  if (normalizedTarget.length === 0 || normalizedFolder.length === 0) {
    return false;
  }

  return normalizedTarget.startsWith(`${normalizedFolder}/`);
}

export function resolveBundleWidgetSource(bundle: BundleInfo, rawSrc: string): ResolvedBundleWidgetSource | null {
  const assetsFolderName = basename(bundle.assetsFolderPath);
  const assetRelPath = extractBundleAssetsRelativePath(rawSrc, assetsFolderName);
  if (!assetRelPath) {
    return null;
  }

  const vaultPath = joinVaultPath(bundle.assetsFolderPath, assetRelPath);
  if (!isVaultPathInsideFolder(vaultPath, bundle.assetsFolderPath)) {
    return null;
  }

  if (!isHtmlFilename(vaultPath)) {
    return null;
  }

  return {
    assetRelPath,
    vaultPath
  };
}

export function parseStandaloneMarkdownEmbedLine(line: string): { rawAlt: string; rawSrc: string } | null {
  const leadingSpacesMatch = line.match(/^[ ]*/);
  const leadingSpaces = leadingSpacesMatch ? leadingSpacesMatch[0].length : 0;
  if (leadingSpaces >= 4) {
    return null;
  }

  const trimmed = line.slice(leadingSpaces).trimEnd();
  if (!trimmed.startsWith("![") || trimmed.startsWith("![[")) {
    return null;
  }

  let bracketDepth = 1;
  let closeBracket = -1;
  for (let i = 2; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
    }
  }

  if (closeBracket === -1 || trimmed[closeBracket + 1] !== "(") {
    return null;
  }

  const rawAlt = trimmed.slice(2, closeBracket);
  const parenStart = closeBracket + 2;
  let parenDepth = 1;
  let closeParen = -1;
  for (let i = parenStart; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }

  if (closeParen === -1 || closeParen !== trimmed.length - 1) {
    return null;
  }

  const inner = trimmed.slice(parenStart, closeParen).trim();
  if (inner.length === 0) {
    return null;
  }

  let destRaw: string;
  if (inner.startsWith("<")) {
    const gtIndex = inner.indexOf(">");
    if (gtIndex <= 1) {
      return null;
    }
    const remainder = inner.slice(gtIndex + 1).trim();
    if (remainder.length > 0 && !/^(?:"[^"\r\n]*"|'[^'\r\n]*')$/.test(remainder)) {
      return null;
    }
    destRaw = inner.slice(1, gtIndex);
  } else {
    const withTitle = inner.match(/^(.+?)\s+(?:"[^"\r\n]*"|'[^'\r\n]*')$/);
    destRaw = withTitle ? withTitle[1].trimEnd() : inner;
  }

  const rawSrc = destRaw.replace(/\\([()\\])/g, "$1").trim();
  return rawSrc.length > 0 ? { rawAlt, rawSrc } : null;
}

export function findStandaloneHtmlEmbeds(markdown: string, bundle: BundleInfo): StandaloneHtmlEmbedMatch[] {
  const lines = splitLinesWithOffsets(markdown);
  const matches: StandaloneHtmlEmbedMatch[] = [];
  if (lines.length === 0) {
    return matches;
  }

  let startIndex = 0;
  if (/^---[ \t]*$/.test(lines[0].text)) {
    for (let i = 1; i < lines.length; i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i].text)) {
        startIndex = i + 1;
        break;
      }
    }
  }

  let activeFence: { char: string; minLength: number } | null = null;
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];

    if (activeFence) {
      const closeMatch = line.text.match(/^[ ]{0,3}(`+|~+)[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.minLength) {
        activeFence = null;
      }
      continue;
    }

    const fenceOpen = line.text.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceOpen) {
      const fenceSeq = fenceOpen[1];
      const info = fenceOpen[2];
      if (fenceSeq[0] !== "`" || !info.includes("`")) {
        activeFence = { char: fenceSeq[0], minLength: fenceSeq.length };
        continue;
      }
    }

    const parsed = parseStandaloneMarkdownEmbedLine(line.text);
    if (!parsed) {
      continue;
    }

    const resolved = resolveBundleWidgetSource(bundle, parsed.rawSrc);
    if (!resolved) {
      continue;
    }

    matches.push({
      from: line.from,
      to: line.to,
      rawAlt: parsed.rawAlt,
      rawSrc: parsed.rawSrc,
      spec: parseInlineWidgetAlt(parsed.rawAlt, parsed.rawSrc),
      resolved
    });
  }

  return matches;
}

function splitOnUnescapedPipe(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      current += ch + value[i + 1];
      i += 1;
      continue;
    }
    if (ch === "|") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function parseOptionSegment(segment: string): ParsedOption[] | null {
  const tokens = segment.trim().split(/[,\s]+/).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }

  const parsed: ParsedOption[] = [];
  for (const rawToken of tokens) {
    const token = rawToken.toLowerCase();
    const opt = parseOptionToken(token);
    if (!opt) {
      return null;
    }
    parsed.push(opt);
  }
  return parsed;
}

function parseOptionToken(token: string): ParsedOption | null {
  if (token === "auto" || token === "height:auto" || token === "height=auto") {
    return { kind: "height", value: "auto" };
  }

  const heightMatch = token.match(/^(?:(?:height|h)[:=])?(\d+)(?:px)?$/);
  if (heightMatch) {
    const numeric = Number(heightMatch[1]);
    if (Number.isFinite(numeric) && numeric > 0) {
      return {
        kind: "height",
        value: Math.min(MAX_CLAMP_HEIGHT, Math.max(MIN_CLAMP_HEIGHT, Math.round(numeric)))
      };
    }
    return null;
  }

  if (token === "light" || token === "theme:light" || token === "theme=light") {
    return { kind: "theme", value: "light" };
  }
  if (token === "dark" || token === "theme:dark" || token === "theme=dark") {
    return { kind: "theme", value: "dark" };
  }
  if (token === "theme:auto" || token === "theme=auto") {
    return { kind: "theme", value: "auto" };
  }

  if (token === "visible" || token === "lazy:visible" || token === "lazy=visible") {
    return { kind: "lazy", value: "visible" };
  }
  if (token === "click" || token === "lazy:click" || token === "lazy=click") {
    return { kind: "lazy", value: "click" };
  }
  if (token === "eager" || token === "lazy:eager" || token === "lazy=eager") {
    return { kind: "lazy", value: "eager" };
  }

  return null;
}

function splitLinesWithOffsets(markdown: string): Array<{ from: number; to: number; text: string }> {
  const lines: Array<{ from: number; to: number; text: string }> = [];
  let lineStart = 0;

  for (let i = 0; i <= markdown.length; i++) {
    if (i === markdown.length || markdown[i] === "\n") {
      const hasCr = i > lineStart && markdown[i - 1] === "\r";
      const lineEnd = hasCr ? i - 1 : i;
      lines.push({
        from: lineStart,
        to: lineEnd,
        text: markdown.slice(lineStart, lineEnd)
      });
      lineStart = i + 1;
    }
  }

  return lines;
}

function stripQueryAndHash(value: string): string {
  const index = value.search(/[?#]/);
  return index === -1 ? value : value.slice(0, index);
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
