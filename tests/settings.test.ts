import { DEFAULT_SETTINGS, normalizeSettings } from "../src/settings";

describe("settings", () => {
  it("defaults to only active settings", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon",
      enableInlineWidgets: false
    });
  });

  it("keeps existing covers enabled on upgrade and remembers the auto preference while disabled", () => {
    expect(normalizeSettings({ autoNetworkCover: true })).toMatchObject({ enableCovers: true, autoNetworkCover: true });
    expect(normalizeSettings({ enableCovers: false, autoNetworkCover: true })).toMatchObject({ enableCovers: false, autoNetworkCover: true });
  });

  it("requires an explicit boolean opt-in for network covers", () => {
    expect(normalizeSettings({ autoNetworkCover: true }).autoNetworkCover).toBe(true);
    expect(normalizeSettings({ autoNetworkCover: "true" }).autoNetworkCover).toBe(false);
  });

  it("ignores obsolete settings fields", () => {
    expect(normalizeSettings({
      attachmentFolderName: "attachments",
      pasteIntoNormalNoteBehavior: "auto-convert",
      imageFilenamePattern: "custom",
      useRelativeMarkdownLinks: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: false,
      bundleBadgeMode: "bold"
    })).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: false,
      bundleBadgeMode: "bold",
      enableInlineWidgets: false
    });
  });

  it("preserves an explicit unified attachment handling setting", () => {
    expect(normalizeSettings({
      handleBundleAttachments: false,
      handlePastedAttachments: true,
      handleDroppedAttachments: true,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "none"
    })).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "none",
      enableInlineWidgets: false
    });
  });

  it("migrates old disabled paste or drop handling to disabled unified handling", () => {
    expect(normalizeSettings({ handlePastedAttachments: false })).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon",
      enableInlineWidgets: false
    });
    expect(normalizeSettings({ handleDroppedAttachments: false })).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon",
      enableInlineWidgets: false
    });
  });

  it.each(["icon-left", "icon"])("preserves the saved %s badge placement", (bundleBadgeMode) => {
    expect(normalizeSettings({ bundleBadgeMode }).bundleBadgeMode).toBe(bundleBadgeMode);
  });

  it("falls back to the default badge mode when a saved value is invalid", () => {
    expect(normalizeSettings({ bundleBadgeMode: "localized-badge" })).toEqual({
      enableCovers: true,
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon",
      enableInlineWidgets: false
    });
  });

  it("requires an explicit boolean opt-in for inline widgets", () => {
    expect(normalizeSettings({}).enableInlineWidgets).toBe(false);
    expect(normalizeSettings({ enableInlineWidgets: "true" }).enableInlineWidgets).toBe(false);
    expect(normalizeSettings({ enableInlineWidgets: true }).enableInlineWidgets).toBe(true);
  });
});
