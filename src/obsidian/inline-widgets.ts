import { Prec, RangeSetBuilder, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  Component,
  editorInfoField,
  editorLivePreviewField,
  MarkdownRenderChild,
  Modal,
  Notice,
  setIcon,
  TFile,
  type MarkdownPostProcessorContext
} from "obsidian";
import type DocumentsBundlePlugin from "../main";
import type { BundleInfo } from "../types";
import { basename, isHtmlFilename } from "../core/path";
import { buildWidgetSrcdoc } from "../core/widget-bundler";
import { INLINE_WIDGET_BRIDGE_CHANNEL } from "../core/widget-runtime";
import {
  findStandaloneHtmlEmbeds,
  parseInlineWidgetAlt,
  resolveBundleWidgetSource,
  type InlineWidgetSpec,
  type ResolvedBundleWidgetSource
} from "../core/widget-spec";

const DEFAULT_IFRAME_MIN_HEIGHT = 120;
const ACTIVE_EMBED_ATTR = "data-documents-bundle-widget";
const BOUND_EMBED_ATTR = "data-documents-bundle-widget-bound";
const refreshInlineWidgetsEffect = StateEffect.define<null>();

interface MountedSandbox {
  iframe: HTMLIFrameElement;
  token: string;
  resolvedTheme: "light" | "dark";
  title?: string;
  dispose: () => void;
}

export class InlineWidgets extends Component {
  private readonly readingChildren = new Set<ReadingWidgetRenderChild>();
  private readonly activeHosts = new Set<InlineWidgetHost>();
  private readonly editorViews = new Set<EditorView>();
  private readonly cmHostMap = new WeakMap<HTMLElement, InlineWidgetHost>();
  private enabledHooks: Component | null = null;
  private reloadTimer: number | null = null;
  private pendingReloadPaths = new Set<string>();
  private enabled = false;

  constructor(private readonly plugin: DocumentsBundlePlugin) {
    super();
  }

  onload(): void {
    this.plugin.registerMarkdownPostProcessor(
      (el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
        this.processReadingSection(el, ctx);
      },
      100
    );

    this.plugin.registerEditorExtension(createInlineWidgetEditorExtension(this, this.editorViews));
    this.setEnabled(this.plugin.settings.enableInlineWidgets);
  }

  onunload(): void {
    this.clearReloadTimer();
    this.detachEnabledHooks();
    for (const child of [...this.readingChildren]) {
      child.teardownActiveWidget();
    }
    this.readingChildren.clear();
    for (const host of [...this.activeHosts]) {
      host.destroy();
    }
    this.activeHosts.clear();
    this.editorViews.clear();
  }

  setEnabled(nextEnabled: boolean): void {
    if (this.enabled === nextEnabled) {
      return;
    }

    this.enabled = nextEnabled;
    if (nextEnabled) {
      this.attachEnabledHooks();
    } else {
      this.clearReloadTimer();
      this.detachEnabledHooks();
    }

    for (const child of this.readingChildren) {
      child.refresh();
    }
    this.refreshAllEditorViews();
  }

  getPlugin(): DocumentsBundlePlugin {
    return this.plugin;
  }

  isEnabled(): boolean {
    return this.enabled && this.plugin.settings.enableInlineWidgets;
  }

  registerHost(host: InlineWidgetHost): void {
    this.activeHosts.add(host);
  }

  unregisterHost(host: InlineWidgetHost): void {
    this.activeHosts.delete(host);
  }

  unregisterReadingChild(child: ReadingWidgetRenderChild): void {
    this.readingChildren.delete(child);
  }

  mountCodeMirrorHost(
    dom: HTMLElement,
    spec: InlineWidgetSpec,
    resolved: ResolvedBundleWidgetSource,
    view: EditorView
  ): void {
    const existing = this.cmHostMap.get(dom);
    if (existing) {
      existing.destroy();
      this.unregisterHost(existing);
    }

    const host = new InlineWidgetHost(
      this.plugin,
      this,
      dom,
      spec,
      resolved,
      () => {
        try {
          const pos = view.posAtDOM(dom);
          if (pos >= 0 && pos <= view.state.doc.length) {
            view.dispatch({
              selection: { anchor: pos },
              scrollIntoView: true
            });
            view.focus();
          }
        } catch {
          // Ignore detached DOM coordinates.
        }
      }
    );

    this.cmHostMap.set(dom, host);
    this.registerHost(host);
    host.mount();
  }

  destroyCodeMirrorHost(dom: HTMLElement): void {
    const host = this.cmHostMap.get(dom);
    if (!host) {
      return;
    }
    this.cmHostMap.delete(dom);
    this.unregisterHost(host);
    host.destroy();
  }

  private processReadingSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    const sourceFile = this.plugin.app.vault.getFileByPath(ctx.sourcePath);
    const bundle = sourceFile ? this.plugin.getBundleInfoForFile(sourceFile) : null;
    if (!bundle) {
      return;
    }

    const embeds: HTMLElement[] = [];
    if (el.matches(".internal-embed[src]")) {
      embeds.push(el);
    }
    for (const found of Array.from(el.querySelectorAll<HTMLElement>(".internal-embed[src]"))) {
      embeds.push(found);
    }

    for (const embed of embeds) {
      if (embed.hasAttribute(BOUND_EMBED_ATTR)) {
        continue;
      }

      const rawSrc = embed.getAttribute("src") ?? "";
      if (!resolveBundleWidgetSource(bundle, rawSrc)) {
        continue;
      }

      embed.setAttribute(BOUND_EMBED_ATTR, "1");
      const rawAlt = embed.getAttribute("alt") ?? "";
      const spec = parseInlineWidgetAlt(rawAlt, rawSrc);
      const child = new ReadingWidgetRenderChild(this.plugin, this, embed, ctx.sourcePath, rawSrc, spec);
      this.readingChildren.add(child);
      ctx.addChild(child);
    }
  }

  private attachEnabledHooks(): void {
    if (this.enabledHooks) {
      return;
    }

    const hooks = this.addChild(new Component());
    this.enabledHooks = hooks;
    const { vault, workspace } = this.plugin.app;

    hooks.registerEvent(vault.on("rename", (entry, oldPath) => {
      for (const child of this.readingChildren) {
        if (child.getSourcePath() === oldPath && entry instanceof TFile) {
          child.setSourcePath(entry.path);
        }
      }
      if (isHtmlFilename(oldPath) || isHtmlFilename(entry.path)) {
        this.scheduleReloadForPaths([oldPath, entry.path]);
      }
      this.refreshBundleMembership();
    }));

    hooks.registerEvent(vault.on("modify", (file) => {
      if (isHtmlFilename(file.path)) {
        this.scheduleReloadForPaths([file.path]);
      }
    }));

    hooks.registerEvent(vault.on("create", (file) => {
      if (isHtmlFilename(file.path)) {
        this.scheduleReloadForPaths([file.path]);
      }
      this.refreshBundleMembership();
    }));

    hooks.registerEvent(vault.on("delete", (file) => {
      if (isHtmlFilename(file.path)) {
        this.scheduleReloadForPaths([file.path]);
      }
      this.refreshBundleMembership();
    }));

    hooks.registerEvent(workspace.on("css-change", () => {
      for (const host of this.activeHosts) {
        host.syncHostTheme();
      }
    }));
  }

  private detachEnabledHooks(): void {
    if (this.enabledHooks) {
      this.removeChild(this.enabledHooks);
      this.enabledHooks = null;
    }
  }

  private refreshBundleMembership(): void {
    for (const child of this.readingChildren) {
      child.refreshIfBundleStatusChanged();
    }
    this.refreshAllEditorViews();
  }

  private refreshAllEditorViews(): void {
    for (const view of this.editorViews) {
      view.dispatch({ effects: refreshInlineWidgetsEffect.of(null) });
    }
  }

  private clearReloadTimer(): void {
    if (this.reloadTimer !== null) {
      const win = this.plugin.app.workspace.containerEl.ownerDocument.defaultView ?? window;
      win.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    this.pendingReloadPaths.clear();
  }

  private scheduleReloadForPaths(paths: string[]): void {
    for (const path of paths) {
      if (path) {
        this.pendingReloadPaths.add(path);
      }
    }

    if (this.reloadTimer !== null) {
      return;
    }

    const win = this.plugin.app.workspace.containerEl.ownerDocument.defaultView ?? window;
    this.reloadTimer = win.setTimeout(() => {
      this.reloadTimer = null;
      const changed = [...this.pendingReloadPaths];
      this.pendingReloadPaths.clear();
      if (!this.isEnabled() || changed.length === 0) {
        return;
      }

      for (const host of [...this.activeHosts]) {
        if (host.isAffectedByPaths(changed)) {
          host.mount();
        }
      }
    }, 180);
  }
}

function createInlineWidgetEditorExtension(owner: InlineWidgets, editorViews: Set<EditorView>) {
  const trackViews = ViewPlugin.fromClass(
    class {
      constructor(readonly view: EditorView) {
        editorViews.add(view);
      }

      destroy(): void {
        editorViews.delete(this.view);
      }
    }
  );

  const buildDecorations = (state: EditorState): DecorationSet => {
    if (!owner.isEnabled()) {
      return Decoration.none;
    }

    if (!state.field(editorLivePreviewField, false)) {
      return Decoration.none;
    }

    const plugin = owner.getPlugin();
    const file = state.field(editorInfoField, false)?.file ?? null;
    const bundle = file instanceof TFile ? plugin.getBundleInfoForFile(file) : null;
    if (!bundle) {
      return Decoration.none;
    }

    const matches = findStandaloneHtmlEmbeds(state.doc.toString(), bundle);
    if (matches.length === 0) {
      return Decoration.none;
    }

    const builder = new RangeSetBuilder<Decoration>();
    for (const match of matches) {
      const touchedBySelection = state.selection.ranges.some(
        (range) => range.from <= match.to && range.to >= match.from
      );
      if (touchedBySelection) {
        continue;
      }

      builder.add(
        match.from,
        match.to,
        Decoration.replace({
          widget: new InlineWidgetCMWidget(owner, bundle, match.spec, match.resolved),
          block: true
        })
      );
    }

    return builder.finish();
  };

  const decorationField = StateField.define<DecorationSet>({
    create: (state) => buildDecorations(state),
    update: (value, transaction) => {
      const livePreviewChanged =
        transaction.startState.field(editorLivePreviewField, false) !==
        transaction.state.field(editorLivePreviewField, false);
      const forcedRefresh = transaction.effects.some((effect) => effect.is(refreshInlineWidgetsEffect));

      if (transaction.docChanged || transaction.selection || livePreviewChanged || forcedRefresh) {
        return buildDecorations(transaction.state);
      }

      return value;
    },
    provide: (field) => Prec.highest(EditorView.decorations.from(field))
  });

  return [trackViews, decorationField];
}

class InlineWidgetCMWidget extends WidgetType {
  constructor(
    private readonly owner: InlineWidgets,
    private readonly bundle: BundleInfo,
    private readonly spec: InlineWidgetSpec,
    private readonly resolved: ResolvedBundleWidgetSource
  ) {
    super();
  }

  get estimatedHeight(): number {
    return typeof this.spec.height === "number"
      ? this.spec.height + 34
      : Math.max(DEFAULT_IFRAME_MIN_HEIGHT, this.spec.minHeight) + 34;
  }

  eq(other: InlineWidgetCMWidget): boolean {
    return (
      this.bundle.folderPath === other.bundle.folderPath &&
      this.resolved.vaultPath === other.resolved.vaultPath &&
      this.spec.title === other.spec.title &&
      this.spec.height === other.spec.height &&
      this.spec.minHeight === other.spec.minHeight &&
      this.spec.maxHeight === other.spec.maxHeight &&
      this.spec.theme === other.spec.theme &&
      this.spec.lazy === other.spec.lazy
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const dom = view.dom.ownerDocument.createElement("div");
    dom.className = "documents-bundle-widget-cm-host";
    this.owner.mountCodeMirrorHost(dom, this.spec, this.resolved, view);
    return dom;
  }

  ignoreEvent(): boolean {
    return true;
  }

  destroy(dom: HTMLElement): void {
    this.owner.destroyCodeMirrorHost(dom);
  }
}

class ReadingWidgetRenderChild extends MarkdownRenderChild {
  private host: InlineWidgetHost | null = null;
  private slot: HTMLElement | null = null;
  private embedObserver: MutationObserver | null = null;
  private lastBundleActive = false;

  constructor(
    private readonly plugin: DocumentsBundlePlugin,
    private readonly owner: InlineWidgets,
    private readonly embedEl: HTMLElement,
    private sourcePath: string,
    private readonly rawSrc: string,
    private readonly spec: InlineWidgetSpec
  ) {
    super(embedEl);
  }

  onload(): void {
    this.refresh();
  }

  onunload(): void {
    this.teardownActiveWidget();
    this.embedEl.removeAttribute(BOUND_EMBED_ATTR);
    this.owner.unregisterReadingChild(this);
  }

  getSourcePath(): string {
    return this.sourcePath;
  }

  setSourcePath(nextPath: string): void {
    this.sourcePath = nextPath;
  }

  refreshIfBundleStatusChanged(): void {
    const currentlyActive = this.resolveCurrentBundleTarget() !== null;
    if (currentlyActive !== this.lastBundleActive) {
      this.refresh();
    }
  }

  teardownActiveWidget(): void {
    if (this.embedObserver) {
      this.embedObserver.disconnect();
      this.embedObserver = null;
    }
    if (this.host) {
      this.owner.unregisterHost(this.host);
      this.host.destroy();
      this.host = null;
    }
    if (this.slot) {
      this.slot.remove();
      this.slot = null;
    }
    this.embedEl.removeAttribute(ACTIVE_EMBED_ATTR);
    this.lastBundleActive = false;
  }

  refresh(): void {
    this.teardownActiveWidget();

    const target = this.resolveCurrentBundleTarget();
    if (!target) {
      return;
    }

    this.lastBundleActive = true;
    this.embedEl.setAttribute(ACTIVE_EMBED_ATTR, "active");

    const slot = this.embedEl.createDiv({ cls: "documents-bundle-widget-slot" });
    this.slot = slot;

    const host = new InlineWidgetHost(
      this.plugin,
      this.owner,
      slot,
      this.spec,
      target.resolved
    );
    this.host = host;
    this.owner.registerHost(host);
    host.mount();

    const ObserverCtor = this.embedEl.ownerDocument.defaultView?.MutationObserver ?? window.MutationObserver;
    if (typeof ObserverCtor === "function") {
      this.embedObserver = new ObserverCtor(() => {
        if (this.slot === slot && !slot.isConnected && this.embedEl.isConnected && this.owner.isEnabled()) {
          this.refresh();
        }
      });
      this.embedObserver.observe(this.embedEl, { childList: true });
    }
  }

  private resolveCurrentBundleTarget(): { bundle: BundleInfo; resolved: ResolvedBundleWidgetSource } | null {
    if (!this.owner.isEnabled()) {
      return null;
    }

    const sourceFile = this.plugin.app.vault.getFileByPath(this.sourcePath);
    const bundle = sourceFile ? this.plugin.getBundleInfoForFile(sourceFile) : null;
    if (!bundle) {
      return null;
    }

    const resolved = resolveBundleWidgetSource(bundle, this.rawSrc);
    return resolved ? { bundle, resolved } : null;
  }
}

class InlineWidgetHost {
  private sandbox: MountedSandbox | null = null;
  private visibilityObserver: IntersectionObserver | null = null;
  private isVisible = true;
  private hasMountedLazy = false;
  private renderGeneration = 0;
  private activeModal: InlineWidgetFullscreenModal | null = null;

  constructor(
    private readonly plugin: DocumentsBundlePlugin,
    private readonly owner: InlineWidgets,
    private readonly containerEl: HTMLElement,
    private readonly spec: InlineWidgetSpec,
    private readonly resolved: ResolvedBundleWidgetSource,
    private readonly onEditMarkdown?: () => void
  ) {}

  isAffectedByPaths(changedPaths: string[]): boolean {
    return changedPaths.includes(this.resolved.vaultPath);
  }

  syncHostTheme(): void {
    if (!this.sandbox || this.spec.theme !== "auto") {
      return;
    }

    const doc = this.containerEl.ownerDocument;
    const hostTheme = readObsidianTheme(doc);
    const cssVars = readObsidianCssVars(doc);
    this.sandbox.resolvedTheme = hostTheme;
    this.sandbox.iframe.contentWindow?.postMessage({
      channel: INLINE_WIDGET_BRIDGE_CHANNEL,
      token: this.sandbox.token,
      type: "theme-change",
      theme: hostTheme,
      cssVars
    }, "*");
  }

  destroy(): void {
    this.teardown();
    this.containerEl.empty();
  }

  mount(): void {
    this.teardown();
    const generation = this.renderGeneration;
    this.containerEl.empty();

    if (!this.owner.isEnabled()) {
      return;
    }

    const card = this.containerEl.createDiv({ cls: "documents-bundle-widget" });
    // Prevent Reading View .internal-embed click handlers from opening the HTML file as a tab.
    card.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    card.addEventListener("auxclick", (event) => {
      event.stopPropagation();
    });

    const toolbar = card.createDiv({ cls: "documents-bundle-widget-toolbar" });
    const titleEl = toolbar.createDiv({
      cls: "documents-bundle-widget-title",
      text: this.spec.title ?? basename(this.resolved.vaultPath)
    });

    const actions = toolbar.createDiv({ cls: "documents-bundle-widget-actions" });

    if (this.onEditMarkdown) {
      const editBtn = actions.createEl("button", {
        cls: "clickable-icon documents-bundle-widget-action",
        attr: { type: "button", "aria-label": this.plugin.t("widget.editSource"), title: this.plugin.t("widget.editSource") }
      });
      setIcon(editBtn, "pencil");
      editBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.onEditMarkdown?.();
      });
    }

    const reloadBtn = actions.createEl("button", {
      cls: "clickable-icon documents-bundle-widget-action",
      attr: { type: "button", "aria-label": this.plugin.t("widget.reload"), title: this.plugin.t("widget.reload") }
    });
    setIcon(reloadBtn, "rotate-cw");
    reloadBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.mount();
    });

    const fullscreenBtn = actions.createEl("button", {
      cls: "clickable-icon documents-bundle-widget-action",
      attr: { type: "button", "aria-label": this.plugin.t("widget.fullscreen"), title: this.plugin.t("widget.fullscreen") }
    });
    setIcon(fullscreenBtn, "maximize-2");
    fullscreenBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.openFullscreen(titleEl.textContent ?? this.plugin.t("widget.defaultTitle"));
    });

    const openSourceBtn = actions.createEl("button", {
      cls: "clickable-icon documents-bundle-widget-action",
      attr: { type: "button", "aria-label": this.plugin.t("widget.openSource"), title: this.plugin.t("widget.openSource") }
    });
    setIcon(openSourceBtn, "file-code");
    openSourceBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const target = this.plugin.app.vault.getFileByPath(this.resolved.vaultPath);
      if (target instanceof TFile) {
        void this.plugin.app.workspace.getLeaf(false).openFile(target);
      } else {
        new Notice(this.plugin.t("widget.missingSource", { path: this.resolved.vaultPath }));
      }
    });

    const stage = card.createDiv({ cls: "documents-bundle-widget-stage" });
    const initialHeight = typeof this.spec.height === "number"
      ? this.spec.height
      : Math.max(DEFAULT_IFRAME_MIN_HEIGHT, this.spec.minHeight);
    stage.setCssProps({ "--documents-bundle-widget-min-height": `${initialHeight}px` });

    if (this.spec.lazy === "click") {
      const placeholder = stage.createDiv({ cls: "documents-bundle-widget-placeholder" });
      const loadBtn = placeholder.createEl("button", {
        cls: "mod-cta documents-bundle-widget-load-btn",
        text: this.plugin.t("widget.clickToLoad"),
        attr: { type: "button" }
      });
      loadBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.hasMountedLazy = true;
        this.isVisible = true;
        void this.mountStage(stage, titleEl, generation);
        this.observeStageVisibility(stage, titleEl, generation, false);
      });
      return;
    }

    if (this.spec.lazy === "eager") {
      this.hasMountedLazy = true;
      this.isVisible = true;
      void this.mountStage(stage, titleEl, generation);
      this.observeStageVisibility(stage, titleEl, generation, false);
      return;
    }

    // Default: "visible"
    this.observeStageVisibility(stage, titleEl, generation, true);
  }

  private teardown(): void {
    this.renderGeneration += 1;
    if (this.visibilityObserver) {
      this.visibilityObserver.disconnect();
      this.visibilityObserver = null;
    }
    if (this.sandbox) {
      this.sandbox.dispose();
      this.sandbox = null;
    }
    if (this.activeModal) {
      this.activeModal.close();
      this.activeModal = null;
    }
    this.hasMountedLazy = false;
  }

  private observeStageVisibility(
    stage: HTMLElement,
    titleEl: HTMLElement,
    generation: number,
    mountOnIntersect: boolean
  ): void {
    const win = this.containerEl.ownerDocument.defaultView;
    const ObserverCtor = win?.IntersectionObserver ?? window.IntersectionObserver;
    if (typeof ObserverCtor !== "function") {
      if (mountOnIntersect && !this.hasMountedLazy) {
        this.hasMountedLazy = true;
        this.isVisible = true;
        void this.mountStage(stage, titleEl, generation);
      }
      return;
    }

    this.visibilityObserver = new ObserverCtor((entries) => {
      if (generation !== this.renderGeneration) {
        return;
      }

      const entry = entries[entries.length - 1];
      const intersecting = Boolean(entry?.isIntersecting || (entry?.intersectionRatio ?? 0) > 0);
      this.isVisible = intersecting;

      if (mountOnIntersect && intersecting && !this.hasMountedLazy) {
        this.hasMountedLazy = true;
        void this.mountStage(stage, titleEl, generation);
        return;
      }

      if (this.sandbox) {
        this.sandbox.iframe.contentWindow?.postMessage({
          channel: INLINE_WIDGET_BRIDGE_CHANNEL,
          token: this.sandbox.token,
          type: "visibility",
          visible: intersecting
        }, "*");
      }
    }, { rootMargin: "200px 0px" });

    this.visibilityObserver.observe(stage);
  }

  private async mountStage(
    stage: HTMLElement,
    titleEl: HTMLElement,
    generation: number
  ): Promise<void> {
    if (generation !== this.renderGeneration || !this.owner.isEnabled()) {
      return;
    }

    stage.empty();

    try {
      const mounted = await createSandboxedWidgetIframe({
        plugin: this.plugin,
        stage,
        spec: this.spec,
        resolved: this.resolved,
        initialVisible: this.isVisible,
        onResize: (height) => {
          if (generation !== this.renderGeneration || this.spec.height !== "auto") {
            return;
          }
          const clamped = Math.min(this.spec.maxHeight, Math.max(this.spec.minHeight, height));
          stage.setCssProps({ "--documents-bundle-widget-min-height": "0px" });
          mounted.iframe.setCssProps({ "--documents-bundle-widget-height": `${clamped}px` });
        }
      });

      if (generation !== this.renderGeneration) {
        mounted.dispose();
        return;
      }

      if (this.sandbox) {
        this.sandbox.dispose();
      }
      this.sandbox = mounted;

      if (typeof this.spec.height === "number") {
        stage.setCssProps({ "--documents-bundle-widget-min-height": `${this.spec.height}px` });
        mounted.iframe.setCssProps({ "--documents-bundle-widget-height": `${this.spec.height}px` });
      }

      if (!this.spec.title && mounted.title) {
        titleEl.setText(mounted.title);
      }
    } catch (error) {
      if (generation !== this.renderGeneration) {
        return;
      }
      stage.empty();
      const reason = error instanceof Error ? error.message : String(error);
      stage.createDiv({
        cls: "documents-bundle-widget-status is-error",
        text: this.plugin.t("widget.loadFailed", { reason })
      });
    }
  }

  private openFullscreen(title: string): void {
    if (this.activeModal) {
      this.activeModal.close();
    }

    const modal = new InlineWidgetFullscreenModal(
      this.plugin,
      title,
      this.spec,
      this.resolved,
      () => {
        if (this.activeModal === modal) {
          this.activeModal = null;
        }
      }
    );
    this.activeModal = modal;
    modal.open();
  }
}

class InlineWidgetFullscreenModal extends Modal {
  private sandbox: MountedSandbox | null = null;
  private disposed = false;

  constructor(
    private readonly plugin: DocumentsBundlePlugin,
    private readonly widgetTitle: string,
    private readonly spec: InlineWidgetSpec,
    private readonly resolved: ResolvedBundleWidgetSource,
    private readonly onClosed: () => void
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    this.disposed = false;
    this.modalEl.addClass("documents-bundle-widget-modal");
    this.titleEl.setText(this.widgetTitle);

    const stage = this.contentEl.createDiv({ cls: "documents-bundle-widget-modal-stage" });

    void createSandboxedWidgetIframe({
      plugin: this.plugin,
      stage,
      spec: this.spec,
      resolved: this.resolved,
      initialVisible: true,
      onResize: () => {}
    }).then((mounted) => {
      if (this.disposed) {
        mounted.dispose();
        return;
      }
      this.sandbox = mounted;
    }).catch((error) => {
      if (this.disposed) {
        return;
      }
      stage.empty();
      const reason = error instanceof Error ? error.message : String(error);
      stage.createDiv({
        cls: "documents-bundle-widget-status is-error",
        text: this.plugin.t("widget.loadFailed", { reason })
      });
    });
  }

  onClose(): void {
    this.disposed = true;
    if (this.sandbox) {
      this.sandbox.dispose();
      this.sandbox = null;
    }
    this.contentEl.empty();
    this.onClosed();
  }
}

async function createSandboxedWidgetIframe(options: {
  plugin: DocumentsBundlePlugin;
  stage: HTMLElement;
  spec: InlineWidgetSpec;
  resolved: ResolvedBundleWidgetSource;
  initialVisible: boolean;
  onResize: (height: number) => void;
}): Promise<MountedSandbox> {
  const { plugin, stage, spec, resolved } = options;
  const { vault } = plugin.app;

  const entryFile = vault.getFileByPath(resolved.vaultPath);
  const exists = entryFile instanceof TFile || await vault.adapter.exists(resolved.vaultPath);
  if (!exists) {
    throw new Error(plugin.t("widget.missingSource", { path: resolved.vaultPath }));
  }

  const rawHtml = entryFile instanceof TFile
    ? await vault.read(entryFile)
    : await vault.adapter.read(resolved.vaultPath);

  const doc = stage.ownerDocument;
  const win = doc.defaultView ?? window;
  const token = crypto.randomUUID();
  const hostTheme = readObsidianTheme(doc);
  const cssVars = readObsidianCssVars(doc);

  const built = buildWidgetSrcdoc({
    rawHtml,
    spec,
    hostTheme,
    cssVars,
    token,
    initialVisible: options.initialVisible
  });

  const iframe = stage.createEl("iframe", {
    cls: "documents-bundle-widget-iframe",
    attr: {
      sandbox: "allow-scripts",
      loading: "eager",
      title: built.title ?? spec.title ?? resolved.assetRelPath
    }
  });
  const initialIframeHeight = typeof spec.height === "number"
    ? `${spec.height}px`
    : `${Math.max(DEFAULT_IFRAME_MIN_HEIGHT, spec.minHeight)}px`;
  iframe.setCssProps({ "--documents-bundle-widget-height": initialIframeHeight });

  let disposed = false;

  const onMessage = (event: MessageEvent): void => {
    if (disposed || event.source !== iframe.contentWindow) {
      return;
    }

    const payload = event.data as Record<string, unknown> | null;
    if (!payload || payload.channel !== INLINE_WIDGET_BRIDGE_CHANNEL || payload.token !== token) {
      return;
    }

    if (payload.type === "resize") {
      const height = Number(payload.height);
      if (Number.isFinite(height) && height > 0) {
        options.onResize(height);
      }
    }
  };

  win.addEventListener("message", onMessage);
  iframe.srcdoc = built.html;

  return {
    iframe,
    token,
    resolvedTheme: built.resolvedTheme,
    title: built.title,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      win.removeEventListener("message", onMessage);
      iframe.remove();
    }
  };
}

function readObsidianTheme(doc: Document): "light" | "dark" {
  return doc.body?.classList.contains("theme-dark") ? "dark" : "light";
}

function readObsidianCssVars(doc: Document): Record<string, string> {
  const win = doc.defaultView;
  if (!win || !doc.body) {
    return {};
  }

  const style = win.getComputedStyle(doc.body);
  const vars: Record<string, string> = {};
  const mappings: Array<[string, string]> = [
    ["--ob-bg-primary", "--background-primary"],
    ["--ob-bg-secondary", "--background-secondary"],
    ["--ob-text-normal", "--text-normal"],
    ["--ob-text-muted", "--text-muted"],
    ["--ob-border", "--background-modifier-border"],
    ["--ob-accent", "--interactive-accent"]
  ];

  for (const [targetVar, sourceVar] of mappings) {
    const value = style.getPropertyValue(sourceVar).trim();
    if (value.length > 0) {
      vars[targetVar] = value;
    }
  }

  return vars;
}
