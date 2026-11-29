import { setIcon } from "obsidian";
import type { BundleBadgeMode } from "../types";

export const NATIVE_BUNDLE_ICON_CLASS = "documents-bundle-native-bundle-icon";
const NATIVE_BUNDLE_ICON_ID = "package";
export const FOLDER_ICON_SELECTOR = ".nav-folder-collapse-indicator, .tree-item-icon, .collapse-icon";

export function renderBundleBadge(title: Element, mode: BundleBadgeMode, label: string): void {
  const titleEl = title as HTMLElement;
  titleEl.dataset.documentsBundleLabel = label;
  titleEl.dataset.documentsBundleBadge = mode;

  if (mode !== "icon" && mode !== "icon-left") {
    removeBundleIconElement(title);
    return;
  }

  const icon = ensureBundleIconElement(title, mode === "icon-left");
  if (icon.dataset.documentsBundleIcon !== NATIVE_BUNDLE_ICON_ID) {
    icon.dataset.documentsBundleIcon = NATIVE_BUNDLE_ICON_ID;
    setIcon(icon, NATIVE_BUNDLE_ICON_ID);
  }
}

function ensureBundleIconElement(title: Element, onLeft: boolean): HTMLElement {
  let icon = getBundleIconElement(title);
  if (!icon) {
    icon = title.ownerDocument.createElement("span");
    icon.classList.add(NATIVE_BUNDLE_ICON_CLASS);
    icon.setAttribute("aria-hidden", "true");
  }

  const slot = onLeft ? Array.from(title.children).find(child => child.matches(FOLDER_ICON_SELECTOR)) : null;
  if (onLeft && !slot) {
    // Some tree rows mount before Obsidian adds the folder icon.
    if (title.firstElementChild !== icon) title.prepend(icon);
  } else {
    const parent = slot ?? title;
    if (icon.parentElement !== parent || (!onLeft && icon === title.firstElementChild && icon.nextElementSibling)) {
      parent.appendChild(icon);
    }
  }
  return icon;
}

export function removeBundleIconElement(title: Element): void {
  getBundleIconElement(title)?.remove();
}

export function getBundleIconElement(title: Element): HTMLElement | null {
  return title.querySelector(`.${NATIVE_BUNDLE_ICON_CLASS}`);
}
