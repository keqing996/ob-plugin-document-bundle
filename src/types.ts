export type BundleBadgeMode = "none" | "icon-left" | "icon" | "bold" | "text";

export interface DocumentsBundleSettings {
  enableCovers: boolean;
  autoNetworkCover: boolean;
  handleBundleAttachments: boolean;
  enhanceNativeFileExplorer: boolean;
  bundleBadgeMode: BundleBadgeMode;
  enableInlineWidgets: boolean;
}

export interface BundleInfo {
  folderPath: string;
  folderName: string;
  mainFilePath: string;
  assetsFolderPath: string;
}

export interface BundlePaths {
  folderPath: string;
  mainFilePath: string;
  assetsFolderPath: string;
}

export interface AttachmentLinkOptions {
  filename: string;
  attachmentFolderName: string;
  isImage?: boolean;
  altText?: string;
}
