import { findCopiedImages } from "../src/core/copied-images";

describe("attachment references in copied Markdown", () => {
  it("locates Markdown and wiki embeds/links, preserving titles, captions, fragments and wiki sizes", () => {
    const text = '图 ![图|40](<./assets/山 (1)%23.png#view> "title") ![[图 (大).png|200]]';
    const attachments = findCopiedImages(text);
    expect(attachments.map(item => [item.path, item.wiki, item.kind, text.slice(item.from, item.to)])).toEqual([
      ["./assets/山 (1)#.png", false, "markdown", "./assets/山 (1)%23.png"],
      ["图 (大).png", true, "wiki", "图 (大).png"]
    ]);
  });

  it("supports unencoded spaces, balanced parens, query params, literal percent, brackets in wiki names and trailing text", () => {
    const text = [
      '![usp](./assets/Pasted image (1).png "cap")',
      "[doc](./assets/my report 100%.pdf?v=1#page=2)",
      "![[a [1].png]]",
      "![[a.png]](caption)",
      "![[brief.pdf#page=2|Report]]",
      "[[./assets/brief.pdf]]",
      "![[photo.heic]]"
    ].join("\n");
    const attachments = findCopiedImages(text);
    expect(attachments.map(item => [item.path, item.wiki, item.kind, text.slice(item.from, item.to)])).toEqual([
      ["./assets/Pasted image (1).png", false, "markdown", "./assets/Pasted image (1).png"],
      ["./assets/my report 100%.pdf", false, "markdown", "./assets/my report 100%.pdf"],
      ["a [1].png", true, "wiki", "a [1].png"],
      ["a.png", true, "wiki", "a.png"],
      ["brief.pdf", true, "wiki", "brief.pdf"],
      ["./assets/brief.pdf", true, "wiki", "./assets/brief.pdf"],
      ["photo.heic", true, "wiki", "photo.heic"]
    ]);
  });

  it("extracts HTML media tags while ignoring data-src and HTML comments", () => {
    const text = [
      '<img src="./assets/a.png" width="40">',
      "<img src='./assets/b photo.png?x=1' alt='![fake](fake.png)'>",
      "<img src=./assets/c.webp>",
      '<video src="./assets/clip.mp4"></video>',
      '<img data-src="./assets/ignored.png">',
      '<!-- <img src="./assets/commented.png"> -->'
    ].join("\n");
    const attachments = findCopiedImages(text);
    expect(attachments.map(item => [item.path, item.kind, text.slice(item.from, item.to)])).toEqual([
      ["./assets/a.png", "html", "./assets/a.png"],
      ["./assets/b photo.png", "html", "./assets/b photo.png"],
      ["./assets/c.webp", "html", "./assets/c.webp"],
      ["./assets/clip.mp4", "html", "./assets/clip.mp4"]
    ]);
  });

  it("leaves links to notes, prose numbers, web images, escaped syntax and code examples alone", () => {
    const text = [
      "[[Other Note]] [[Board.canvas]] [[View.base]] [[Release 1.2]] [n](./note.md)",
      "![](https://host/img.png) ![](//host/img.png) <img src=\"data:image/png;base64,AAA\">",
      "`![[inline.png]]` \\![[example.png]] \\[doc](./escaped.pdf)",
      "~~~md",
      "![](example.png)",
      "<img src=\"./assets/code.png\">",
      "~~~",
      "    ![indented](./assets/indented.png)",
      "![](real.png) [paper](./assets/paper.pdf)"
    ].join("\n");
    expect(findCopiedImages(text).map(item => item.path)).toEqual(["real.png", "./assets/paper.pdf"]);
    const from = text.indexOf("![](example.png)");
    expect(findCopiedImages(text, from, from + "![](example.png)".length)).toEqual([]);
  });

  it("uses offsets in the selection and skips partially selected embeds", () => {
    const text = "start ![[partial.png]] ![label](ok.png) ![[end.png]]";
    const from = text.indexOf("partial");
    const to = text.indexOf("end.png") + 1;
    const snippet = text.slice(from, to);
    expect(findCopiedImages(text, from, to).map(item => snippet.slice(item.from, item.to))).toEqual(["ok.png"]);
  });
});
