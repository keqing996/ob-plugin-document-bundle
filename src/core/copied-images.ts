import { parser } from "@lezer/markdown";
import { isImageFilename } from "./path";

export interface CopiedImage {
  from: number;
  to: number;
  path: string;
  wiki: boolean;
}

// Parse in the source document's context so selecting part of a code example
// doesn't turn the example into an attachment. Offsets refer to the copied text.
export function findCopiedImages(markdown: string, from = 0, to = markdown.length): CopiedImage[] {
  const images: CopiedImage[] = [];
  parser.parse(markdown).iterate({ from, to, enter(node) {
    if (node.name !== "Image" || node.from < from || node.to > to) return;
    const url = node.node.getChild("URL");
    const original = markdown.slice(node.from, node.to);
    const wiki = !url && original.startsWith("![[") && original.endsWith("]]");
    if (!url && !wiki) return;
    let start = url?.from ?? node.from + 3;
    let end = url?.to ?? node.to - 2;
    if (url && markdown[start] === "<" && markdown[end - 1] === ">") {
      start++;
      end--;
    }
    const raw = markdown.slice(start, end);
    const delimiter = wiki ? raw.search(/[|#]/) : raw.indexOf("#");
    if (delimiter !== -1) end = start + delimiter;
    let path = markdown.slice(start, end);
    if (!wiki) {
      try {
        path = decodeURIComponent(path.replace(/\\([()\\])/g, "$1"));
      } catch {
        return;
      }
    }
    if (!path || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(path) || !isImageFilename(path)) return;
    images.push({ from: start - from, to: end - from, path, wiki });
  } });
  return images;
}
