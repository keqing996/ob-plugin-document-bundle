import { parser } from "@lezer/markdown";
import { isAttachmentFilename } from "./path";

export type CopiedAttachmentKind = "markdown" | "wiki" | "html";

export interface CopiedImage {
  from: number;
  to: number;
  path: string;
  wiki: boolean;
  kind: CopiedAttachmentKind;
}

interface TextSpan {
  from: number;
  to: number;
}

const EXCLUDED_AST_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode", "Comment"]);
const EXTERNAL_URL_RE = /^(?:[a-z][\w+.-]*:|\/\/)/i;
const HTML_MEDIA_TAG_RE = /<(?:img|video|audio|source)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const HTML_SRC_ATTR_RE = /(?:^|[\s/])src\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'=<>`\r\n]+))/i;

// Parse in the source document's context so selecting part of a code example
// doesn't turn the example into an attachment. Offsets refer to the copied text.
export function findCopiedImages(markdown: string, from = 0, to = markdown.length): CopiedImage[] {
  const tree = parser.parse(markdown);
  const codeSpans: TextSpan[] = [];
  const excluded: TextSpan[] = [];

  tree.iterate({
    enter(node) {
      if (EXCLUDED_AST_NODES.has(node.name)) {
        const span = { from: node.from, to: node.to };
        excluded.push(span);
        if (node.name !== "Comment") {
          codeSpans.push(span);
        }
        return false;
      }
      return undefined;
    }
  });

  const commentRegex = /<!--[\s\S]*?-->/g;
  let commentMatch: RegExpExecArray | null;
  while ((commentMatch = commentRegex.exec(markdown)) !== null) {
    const start = commentMatch.index;
    const end = start + commentMatch[0].length;
    if (!isOverlapping(start, end, codeSpans)) {
      excluded.push({ from: start, to: end });
    }
  }

  const matchedSpans: TextSpan[] = [];
  const attachments: CopiedImage[] = [];

  // Pass A: Wiki embeds and links (![[...]] and [[...]]).
  for (let i = 0; i < markdown.length - 1; i++) {
    if (markdown[i] !== "[" || markdown[i + 1] !== "[") {
      continue;
    }
    const hasBang = i > 0 && markdown[i - 1] === "!";
    const spanFrom = hasBang ? i - 1 : i;
    if (isEscaped(markdown, spanFrom) || isOverlapping(spanFrom, i + 2, excluded)) {
      continue;
    }

    const contentStart = i + 2;
    let closeIndex = -1;
    for (let j = contentStart; j < markdown.length - 1; j++) {
      const ch = markdown[j];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "]" && markdown[j + 1] === "]") {
        closeIndex = j;
        break;
      }
    }
    if (closeIndex === -1) {
      continue;
    }

    const spanTo = closeIndex + 2;
    const raw = markdown.slice(contentStart, closeIndex);
    const delimiter = raw.search(/[|#]/);
    const destEnd = delimiter === -1 ? closeIndex : contentStart + delimiter;
    const rawDest = markdown.slice(contentStart, destEnd);
    const leadingSpaces = rawDest.match(/^\s*/)?.[0].length ?? 0;
    const trailingSpaces = rawDest.match(/\s*$/)?.[0].length ?? 0;
    const start = contentStart + leadingSpaces;
    const end = Math.max(start, destEnd - trailingSpaces);
    const path = markdown.slice(start, end);

    if (
      spanFrom >= from &&
      spanTo <= to &&
      !isOverlapping(spanFrom, spanTo, excluded) &&
      !isOverlapping(spanFrom, spanTo, matchedSpans) &&
      isValidLocalAttachmentPath(path)
    ) {
      matchedSpans.push({ from: spanFrom, to: spanTo });
      attachments.push({
        from: start - from,
        to: end - from,
        path,
        wiki: true,
        kind: "wiki"
      });
    }
    i = spanTo - 1;
  }

  // Pass B: AST CommonMark Image and Link nodes.
  tree.iterate({
    from,
    to,
    enter(node) {
      if ((node.name !== "Image" && node.name !== "Link") || node.from < from || node.to > to) {
        return;
      }
      if (isOverlapping(node.from, node.to, excluded) || isOverlapping(node.from, node.to, matchedSpans)) {
        return;
      }
      const original = markdown.slice(node.from, node.to);
      if (original.startsWith("![[") || original.startsWith("[[")) {
        return;
      }
      const url = node.node.getChild("URL");
      if (!url) {
        return;
      }

      let start = url.from;
      let end = url.to;
      if (markdown[start] === "<" && markdown[end - 1] === ">") {
        start++;
        end--;
      }

      const raw = markdown.slice(start, end);
      const delimiter = raw.search(/[?#]/);
      if (delimiter !== -1) {
        end = start + delimiter;
      }

      const path = decodeMarkdownDestination(markdown.slice(start, end));
      if (!isValidLocalAttachmentPath(path)) {
        return;
      }

      matchedSpans.push({ from: node.from, to: node.to });
      attachments.push({
        from: start - from,
        to: end - from,
        path,
        wiki: false,
        kind: "markdown"
      });
    }
  });

  // Pass C: HTML media tags (<img>, <video>, <audio>, <source>).
  HTML_MEDIA_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = HTML_MEDIA_TAG_RE.exec(markdown)) !== null) {
    const tagStart = tagMatch.index;
    const tagEnd = tagStart + tagMatch[0].length;
    if (
      tagStart < from ||
      tagEnd > to ||
      isOverlapping(tagStart, tagEnd, excluded) ||
      isOverlapping(tagStart, tagEnd, matchedSpans)
    ) {
      continue;
    }

    const srcMatch = HTML_SRC_ATTR_RE.exec(tagMatch[0]);
    if (!srcMatch) {
      continue;
    }

    let valStart: number;
    let valEnd: number;
    if (srcMatch[1] !== undefined) {
      valEnd = tagStart + srcMatch.index + srcMatch[0].length - 1;
      valStart = valEnd - srcMatch[1].length;
    } else if (srcMatch[2] !== undefined) {
      valEnd = tagStart + srcMatch.index + srcMatch[0].length - 1;
      valStart = valEnd - srcMatch[2].length;
    } else if (srcMatch[3] !== undefined) {
      valEnd = tagStart + srcMatch.index + srcMatch[0].length;
      valStart = valEnd - srcMatch[3].length;
    } else {
      continue;
    }

    const rawValue = markdown.slice(valStart, valEnd);
    const delimiter = rawValue.search(/[?#]/);
    const pathEnd = delimiter === -1 ? valEnd : valStart + delimiter;
    const path = decodeHtmlAttributeDestination(markdown.slice(valStart, pathEnd));
    if (!isValidLocalAttachmentPath(path)) {
      continue;
    }

    matchedSpans.push({ from: tagStart, to: tagEnd });
    attachments.push({
      from: valStart - from,
      to: pathEnd - from,
      path,
      wiki: false,
      kind: "html"
    });
  }

  // Pass D: Fallback scanner for Markdown links/embeds with unencoded spaces.
  for (let i = 0; i < markdown.length; i++) {
    if (markdown[i] !== "[" || markdown[i + 1] === "[") {
      continue;
    }
    const hasBang = i > 0 && markdown[i - 1] === "!";
    const spanFrom = hasBang ? i - 1 : i;
    if (
      isEscaped(markdown, spanFrom) ||
      isOverlapping(spanFrom, i + 1, excluded) ||
      isOverlapping(spanFrom, i + 1, matchedSpans)
    ) {
      continue;
    }

    let bracketDepth = 1;
    let closeBracket = -1;
    for (let j = i + 1; j < markdown.length; j++) {
      const ch = markdown[j];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "\\") {
        j++;
        continue;
      }
      if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        bracketDepth--;
        if (bracketDepth === 0) {
          closeBracket = j;
          break;
        }
      }
    }

    if (closeBracket === -1 || markdown[closeBracket + 1] !== "(") {
      continue;
    }

    const parenStart = closeBracket + 2;
    let parenDepth = 1;
    let closeParen = -1;
    for (let k = parenStart; k < markdown.length; k++) {
      const ch = markdown[k];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          closeParen = k;
          break;
        }
      }
    }

    if (closeParen === -1) {
      continue;
    }

    const spanTo = closeParen + 1;
    if (
      spanFrom < from ||
      spanTo > to ||
      isOverlapping(spanFrom, spanTo, excluded) ||
      isOverlapping(spanFrom, spanTo, matchedSpans)
    ) {
      continue;
    }

    const inner = markdown.slice(parenStart, closeParen);
    const leadingSpaces = inner.match(/^\s*/)?.[0].length ?? 0;
    const trailingSpaces = inner.match(/\s*$/)?.[0].length ?? 0;
    const innerStart = parenStart + leadingSpaces;
    const innerEnd = Math.max(innerStart, closeParen - trailingSpaces);
    const trimmed = markdown.slice(innerStart, innerEnd);

    let destStart = innerStart;
    let destEnd = innerEnd;
    if (trimmed.startsWith("<")) {
      const gtIndex = trimmed.indexOf(">");
      if (gtIndex === -1) {
        continue;
      }
      destStart = innerStart + 1;
      destEnd = innerStart + gtIndex;
    } else {
      const titleMatch = trimmed.match(/^(.+?)\s+(?:"[^"\r\n]*"|'[^'\r\n]*')$/);
      if (titleMatch) {
        destEnd = innerStart + titleMatch[1].trimEnd().length;
      }
    }

    const rawDest = markdown.slice(destStart, destEnd);
    const delimiter = rawDest.search(/[?#]/);
    const pathEnd = delimiter === -1 ? destEnd : destStart + delimiter;
    const path = decodeMarkdownDestination(markdown.slice(destStart, pathEnd));
    if (!isValidLocalAttachmentPath(path)) {
      continue;
    }

    matchedSpans.push({ from: spanFrom, to: spanTo });
    attachments.push({
      from: destStart - from,
      to: pathEnd - from,
      path,
      wiki: false,
      kind: "markdown"
    });
    i = spanTo - 1;
  }

  return attachments.sort((a, b) => a.from - b.from);
}

function isOverlapping(start: number, end: number, spans: readonly TextSpan[]): boolean {
  for (const span of spans) {
    if (start < span.to && end > span.from) {
      return true;
    }
  }
  return false;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function isValidLocalAttachmentPath(path: string): boolean {
  return path.length > 0 && !EXTERNAL_URL_RE.test(path) && isAttachmentFilename(path);
}

function decodeMarkdownDestination(raw: string): string {
  const unescaped = raw.replace(/\\([()\\])/g, "$1");
  try {
    return decodeURIComponent(unescaped);
  } catch {
    return unescaped;
  }
}

function decodeHtmlAttributeDestination(raw: string): string {
  const entityDecoded = raw
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
  try {
    return decodeURIComponent(entityDecoded);
  } catch {
    return entityDecoded;
  }
}
