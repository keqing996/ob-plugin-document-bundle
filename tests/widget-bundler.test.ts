import { buildWidgetSrcdoc, INLINE_WIDGET_CSP } from "../src/core/widget-bundler";
import { parseInlineWidgetAlt } from "../src/core/widget-spec";

describe("widget-bundler", () => {
  it("builds strict single-file srcdoc with CSP and runtime bridge", () => {
    const built = buildWidgetSrcdoc({
      rawHtml: "<!DOCTYPE html><html><head><title>Oscillator</title><style>.box{color:red}</style></head><body><div id=\"app\">Hi</div><script>window.x='</script>';</script></body></html>",
      spec: parseInlineWidgetAlt(""),
      hostTheme: "dark",
      cssVars: { "--ob-bg-primary": "#111111" },
      token: "tok-1",
      initialVisible: true
    });

    expect(built.title).toBe("Oscillator");
    expect(built.resolvedTheme).toBe("dark");
    expect(built.html).toContain(INLINE_WIDGET_CSP);
    expect(INLINE_WIDGET_CSP).toContain("default-src 'none'");
    expect(INLINE_WIDGET_CSP).toContain("connect-src 'none'");
    expect(built.html).toContain("documents-bundle-inline-widget");
    expect(built.html).toContain("\"--ob-bg-primary\":\"#111111\"");
    expect(built.html).not.toContain("asset-request");
    expect(built.html).not.toContain("loadAsset");
  });

  it("wraps HTML fragments missing <html> or <head> and prefers spec title", () => {
    const built = buildWidgetSrcdoc({
      rawHtml: "<title>Ignored</title><div id=\"box\">Fragment</div>",
      spec: parseInlineWidgetAlt("Custom Title|400,light"),
      hostTheme: "dark",
      cssVars: {},
      token: "tok-2",
      initialVisible: false
    });

    expect(built.title).toBe("Custom Title");
    expect(built.resolvedTheme).toBe("light");
    expect(built.html).toContain("<!DOCTYPE html><html><head>");
    expect(built.html).toContain("<body><title>Ignored</title><div id=\"box\">Fragment</div></body>");
  });

  it("does not corrupt $' or $` or $$ sequences inside inline scripts", () => {
    const trickyScript = [
      "const idx = s.indexOf('$');",
      "const tail = \"foo $' bar $` baz $$\";",
      "const md = `${tex}`;"
    ].join("\n");

    const built = buildWidgetSrcdoc({
      rawHtml: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>${trickyScript}</script></body></html>`,
      spec: parseInlineWidgetAlt("Dollar Test"),
      hostTheme: "light",
      cssVars: {},
      token: "tok-dollar",
      initialVisible: true
    });

    expect(built.html).toContain("const idx = s.indexOf('$');");
    expect(built.html).toContain("const tail = \"foo $' bar $` baz $$\";");
    expect(built.html).toContain("const md = `${tex}`;");
    expect(built.html.indexOf("<script>")).toBeGreaterThan(-1);
  });
});
