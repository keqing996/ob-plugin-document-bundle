import { App, PluginSettingTab, Setting } from "obsidian";
import DocumentsBundlePlugin from "../main";
import type { BundleBadgeMode } from "../types";
import { renderBundleBadge } from "./bundle-badge";

export class DocumentsBundleSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: DocumentsBundlePlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName(this.plugin.t("settings.title"))
      .setHeading();

    new Setting(containerEl)
      .setName(this.plugin.t("settings.bundleStructure.name"))
      .setDesc(this.plugin.t("settings.bundleStructure.desc"));

    new Setting(containerEl)
      .setName(this.plugin.t("settings.enableCovers.name"))
      .setDesc(this.plugin.t("settings.enableCovers.desc"))
      .addToggle(toggle => toggle.setValue(this.plugin.settings.enableCovers).onChange(async enabled => {
        this.plugin.settings.enableCovers = enabled;
        covers.settingEl.toggle(enabled);
        await this.plugin.saveSettings();
      }));
    const covers = new Setting(containerEl)
      .setName(this.plugin.t("settings.autoNetworkCover.name"))
      .setDesc(this.plugin.t("settings.autoNetworkCover.desc"));
    const source = covers.descEl.createEl("small", {
      cls: "documents-bundle-cover-source",
      text: this.plugin.t("settings.autoNetworkCover.source")
    });
    source.hidden = !this.plugin.settings.autoNetworkCover;
    covers.addToggle((toggle) => toggle.setValue(this.plugin.settings.autoNetworkCover).onChange(async (value) => {
      this.plugin.settings.autoNetworkCover = value;
      source.hidden = !value;
      await this.plugin.saveSettings();
    }));
    covers.settingEl.toggle(this.plugin.settings.enableCovers);

    new Setting(containerEl)
      .setName(this.plugin.t("settings.handleBundleAttachments.name"))
      .setDesc(this.plugin.t("settings.handleBundleAttachments.desc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.handleBundleAttachments)
          .onChange(async (value) => {
            this.plugin.settings.handleBundleAttachments = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settings.enableInlineWidgets.name"))
      .setDesc(this.plugin.t("settings.enableInlineWidgets.desc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableInlineWidgets)
          .onChange(async (value) => {
            this.plugin.settings.enableInlineWidgets = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settings.enhanceNativeFileExplorer.name"))
      .setDesc(this.plugin.t("settings.enhanceNativeFileExplorer.desc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enhanceNativeFileExplorer)
          .onChange(async (value) => {
            this.plugin.settings.enhanceNativeFileExplorer = value;
            await this.plugin.saveSettings();
          });
      });

    const badgeSetting = new Setting(containerEl)
      .setName(this.plugin.t("settings.bundleBadgeMode.name"))
      .setDesc(this.plugin.t("settings.bundleBadgeMode.preview"));
    badgeSetting.descEl.addClass("documents-bundle-preview-line");
    const preview = badgeSetting.descEl.createSpan({ cls: "documents-bundle-badge-preview" });
    preview.createSpan({ text: this.plugin.t("settings.bundleBadgeMode.sampleTitle") });
    const updatePreview = () => renderBundleBadge(preview, this.plugin.settings.bundleBadgeMode, this.plugin.t("badge.bundle"));
    updatePreview();

    badgeSetting.addDropdown((dropdown) => {
      dropdown
        .addOption("none", this.plugin.t("settings.bundleBadgeMode.none"))
        .addOption("icon-left", this.plugin.t("settings.bundleBadgeMode.iconLeft"))
        .addOption("icon", this.plugin.t("settings.bundleBadgeMode.iconRight"))
        .addOption("bold", this.plugin.t("settings.bundleBadgeMode.bold"))
        .addOption("text", this.plugin.t("settings.bundleBadgeMode.text"))
        .setValue(this.plugin.settings.bundleBadgeMode)
        .onChange(async (value) => {
          this.plugin.settings.bundleBadgeMode = value as BundleBadgeMode;
          updatePreview();
          await this.plugin.saveSettings();
        });
    });
  }
}
