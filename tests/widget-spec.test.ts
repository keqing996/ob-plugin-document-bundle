import {
  extractBundleAssetsRelativePath,
  findStandaloneHtmlEmbeds,
  parseInlineWidgetAlt,
  parseStandaloneMarkdownEmbedLine,
  resolveBundleWidgetSource
} from "../src/core/widget-spec";
import type { BundleInfo } from "../src/types";

const BUNDLE: BundleInfo = {
  folderPath: "Notes/Lab",
  folderName: "Lab",
  mainFilePath: "Notes/Lab/Lab.md",
  assetsFolderPath: "Notes/Lab/assets"
};

describe("widget-spec alt options", () => {
  it("parses default options for empty or raw-src alt text", () => {
    expect(parseInlineWidgetAlt("")).toEqual({
      title: undefined,
      height: "auto",
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "auto"
    });

    expect(parseInlineWidgetAlt("./assets/demo.html", "./assets/demo.html")).toEqual({
      title: undefined,
      height: "auto",
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "auto"
    });
  });

  it("parses plain titles and Obsidian-style pipe modifiers", () => {
    expect(parseInlineWidgetAlt("Spring Lab")).toEqual({
      title: "Spring Lab",
      height: "auto",
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "auto"
    });

    expect(parseInlineWidgetAlt("Spring Lab|400,light,click")).toEqual({
      title: "Spring Lab",
      height: 400,
      minHeight: 120,
      maxHeight: 1600,
      lazy: "click",
      theme: "light"
    });

    expect(parseInlineWidgetAlt("Spring Lab|360px|dark|eager")).toEqual({
      title: "Spring Lab",
      height: 360,
      minHeight: 120,
      maxHeight: 1600,
      lazy: "eager",
      theme: "dark"
    });

    expect(parseInlineWidgetAlt("|400,light")).toEqual({
      title: undefined,
      height: 400,
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "light"
    });

    expect(parseInlineWidgetAlt("A | B|light")).toEqual({
      title: "A | B",
      height: "auto",
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "light"
    });

    expect(parseInlineWidgetAlt("400")).toEqual({
      title: "400",
      height: "auto",
      minHeight: 120,
      maxHeight: 1600,
      lazy: "visible",
      theme: "auto"
    });
  });

  it("clamps numeric height options to [60, 4000]", () => {
    expect(parseInlineWidgetAlt("Tiny|10").height).toBe(60);
    expect(parseInlineWidgetAlt("Tall|99999").height).toBe(4000);
    expect(parseInlineWidgetAlt("Explicit|height:480,lazy=click,theme=dark")).toEqual({
      title: "Explicit",
      height: 480,
      minHeight: 120,
      maxHeight: 1600,
      lazy: "click",
      theme: "dark"
    });
  });
});

describe("widget-spec source resolution", () => {
  it("resolves html files inside bundle assets", () => {
    expect(extractBundleAssetsRelativePath("./assets/demo.html", "assets")).toBe("demo.html");
    expect(extractBundleAssetsRelativePath("assets/nested/my%20demo.htm?v=1#top", "assets")).toBe("nested/my demo.htm");
    expect(resolveBundleWidgetSource(BUNDLE, "./assets/spring-lab.html")).toEqual({
      assetRelPath: "spring-lab.html",
      vaultPath: "Notes/Lab/assets/spring-lab.html"
    });
  });

  it("rejects paths outside assets, external urls, and non-html files", () => {
    expect(resolveBundleWidgetSource(BUNDLE, "../Other/demo.html")).toBeNull();
    expect(resolveBundleWidgetSource(BUNDLE, "assets/../../escape.html")).toBeNull();
    expect(resolveBundleWidgetSource(BUNDLE, "/abs/demo.html")).toBeNull();
    expect(resolveBundleWidgetSource(BUNDLE, "https://example.com/demo.html")).toBeNull();
    expect(resolveBundleWidgetSource(BUNDLE, "./assets/diagram.png")).toBeNull();
    expect(resolveBundleWidgetSource(BUNDLE, "./assets/app.js")).toBeNull();
  });
});

describe("widget-spec markdown embed scanner", () => {
  it("parses standalone Markdown embeds and rejects inline or indented ones", () => {
    expect(parseStandaloneMarkdownEmbedLine("![Spring|400,light](./assets/spring-lab.html)")).toEqual({
      rawAlt: "Spring|400,light",
      rawSrc: "./assets/spring-lab.html"
    });
    expect(parseStandaloneMarkdownEmbedLine("   ![Space](<./assets/my demo.html> \"cap\")  ")).toEqual({
      rawAlt: "Space",
      rawSrc: "./assets/my demo.html"
    });
    expect(parseStandaloneMarkdownEmbedLine("![Unencoded](./assets/my demo.html)")).toEqual({
      rawAlt: "Unencoded",
      rawSrc: "./assets/my demo.html"
    });
    expect(parseStandaloneMarkdownEmbedLine("    ![Indented](./assets/demo.html)")).toBeNull();
    expect(parseStandaloneMarkdownEmbedLine("Text ![Inline](./assets/demo.html)")).toBeNull();
    expect(parseStandaloneMarkdownEmbedLine("![[./assets/demo.html]]")).toBeNull();
  });

  it("skips frontmatter and fenced code blocks while tracking exact offsets", () => {
    const md = [
      "---",
      "bundle-cover: ./assets/cover.png",
      "note: ![Fake](./assets/ignored.html)",
      "---",
      "",
      "```markdown",
      "![Inside Fence](./assets/ignored.html)",
      "```",
      "",
      "~~~",
      "![Inside Tilde](./assets/ignored.html)",
      "~~~",
      "",
      "![Png](./assets/shot.png)",
      "![Live Demo|420,dark](./assets/demo.html)",
      ""
    ].join("\n");

    const matches = findStandaloneHtmlEmbeds(md, BUNDLE);
    expect(matches).toHaveLength(1);
    expect(matches[0].spec).toMatchObject({
      title: "Live Demo",
      height: 420,
      theme: "dark"
    });
    expect(matches[0].resolved.vaultPath).toBe("Notes/Lab/assets/demo.html");
    expect(md.slice(matches[0].from, matches[0].to)).toBe("![Live Demo|420,dark](./assets/demo.html)");
  });
});
