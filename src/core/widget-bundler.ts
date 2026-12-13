import { buildBridgeRuntimeScript } from "./widget-runtime";
import type { InlineWidgetSpec } from "./widget-spec";

export const INLINE_WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src 'none';";

export interface BuildWidgetSrcdocInput {
  rawHtml: string;
  spec: InlineWidgetSpec;
  hostTheme: "light" | "dark";
  cssVars: Record<string, string>;
  token: string;
  initialVisible: boolean;
}

export interface BuiltWidgetSrcdoc {
  html: string;
  title?: string;
  resolvedTheme: "light" | "dark";
}

export function buildWidgetSrcdoc(input: BuildWidgetSrcdocInput): BuiltWidgetSrcdoc {
  const resolvedTheme: "light" | "dark" = input.spec.theme === "auto" ? input.hostTheme : input.spec.theme;
  let html = input.rawHtml;

  if (!/<html[\s>]/i.test(html)) {
    html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  } else if (!/<head[\s>]/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (open) => `${open}\n<head><meta charset="utf-8"></head>`);
  }

  const runtimeScript = buildBridgeRuntimeScript({
    token: input.token,
    theme: resolvedTheme,
    cssVars: input.cssVars,
    autoResize: input.spec.height === "auto",
    initialVisible: input.initialVisible
  });

  const headInjections = [
    `<meta http-equiv="Content-Security-Policy" content="${INLINE_WIDGET_CSP}">`,
    baseLayoutStyleTag(),
    `<script>${runtimeScript}</script>`
  ].join("\n");

  return {
    html: injectIntoHead(html, headInjections),
    title: input.spec.title ?? extractHtmlTitle(input.rawHtml),
    resolvedTheme
  };
}

function injectIntoHead(html: string, snippet: string): string {
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b([^>]*)>/i, (open) => `${open}\n${snippet}`);
  }
  return `<head>\n${snippet}\n</head>\n${html}`;
}

function baseLayoutStyleTag(): string {
  return `<style>html, body { margin: 0; height: auto; min-height: 0; overflow-x: hidden; }</style>`;
}

function extractHtmlTitle(html: string): string | undefined {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) {
    return undefined;
  }
  const title = match[1].replace(/\s+/g, " ").trim();
  return title.length > 0 ? title : undefined;
}
