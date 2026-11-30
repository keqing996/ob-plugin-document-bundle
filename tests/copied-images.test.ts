import { findCopiedImages } from "../src/core/copied-images";

describe("image embeds in copied Markdown", () => {
  it("locates only the destinations, preserving titles, captions, fragments and wiki sizes", () => {
    const text = '图 ![图|40](<./assets/山 (1)%23.png#view> "title") ![[图 (大).png|200]]';
    const images = findCopiedImages(text);
    expect(images.map(image => [image.path, image.wiki, text.slice(image.from, image.to)])).toEqual([
      ["./assets/山 (1)#.png", false, "./assets/山 (1)%23.png"],
      ["图 (大).png", true, "图 (大).png"]
    ]);
  });

  it("leaves links to notes, PDFs, web images, escaped syntax and code examples alone", () => {
    const text = [
      "[photo](a.png) ![[note]] ![[brief.pdf]] ![](https://host/img.png) ![](//host/img.png)",
      "`![[inline.png]]` \\![[example.png]]", "~~~md", "![](example.png)", "~~~", "![](real.png)"
    ].join("\n");
    expect(findCopiedImages(text).map(image => image.path)).toEqual(["real.png"]);
    const from = text.indexOf("![](example.png)");
    expect(findCopiedImages(text, from, from + "![](example.png)".length)).toEqual([]);
  });

  it("uses offsets in the selection and skips partially selected embeds", () => {
    const text = "start ![[partial.png]] ![label](ok.png) ![[end.png]]";
    const from = text.indexOf("partial");
    const to = text.indexOf("end.png") + 1;
    const snippet = text.slice(from, to);
    expect(findCopiedImages(text, from, to).map(image => snippet.slice(image.from, image.to))).toEqual(["ok.png"]);
  });
});
