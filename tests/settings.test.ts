import { DEFAULT_SETTINGS, normalizeSettings } from "../src/settings";

describe("settings", () => {
  it("defaults to only active settings", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon"
    });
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
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: false,
      bundleBadgeMode: "bold"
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
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "none"
    });
  });

  it("migrates old disabled paste or drop handling to disabled unified handling", () => {
    expect(normalizeSettings({ handlePastedAttachments: false })).toEqual({
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon"
    });
    expect(normalizeSettings({ handleDroppedAttachments: false })).toEqual({
      autoNetworkCover: false,
      handleBundleAttachments: false,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon"
    });
  });

  it.each(["icon-left", "icon"])("preserves the saved %s badge placement", (bundleBadgeMode) => {
    expect(normalizeSettings({ bundleBadgeMode }).bundleBadgeMode).toBe(bundleBadgeMode);
  });

  it("falls back to the default badge mode when a saved value is invalid", () => {
    expect(normalizeSettings({ bundleBadgeMode: "localized-badge" })).toEqual({
      autoNetworkCover: false,
      handleBundleAttachments: true,
      enhanceNativeFileExplorer: true,
      bundleBadgeMode: "icon"
    });
  });
});
