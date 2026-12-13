export const INLINE_WIDGET_BRIDGE_CHANNEL = "documents-bundle-inline-widget";

export interface BridgeRuntimeConfig {
  token: string;
  theme: "light" | "dark";
  cssVars: Record<string, string>;
  autoResize: boolean;
  initialVisible: boolean;
}

export function escapeInlineScriptContent(scriptSource: string): string {
  return scriptSource.replace(/<\/(script)/gi, "<\\/$1");
}

export function buildBridgeRuntimeScript(config: BridgeRuntimeConfig): string {
  const serializedConfig = JSON.stringify({
    channel: INLINE_WIDGET_BRIDGE_CHANNEL,
    token: config.token,
    theme: config.theme,
    cssVars: config.cssVars,
    autoResize: config.autoResize,
    initialVisible: config.initialVisible
  }).replace(/</g, "\\u003c");

  const rawScript = `(function () {
  var cfg = ${serializedConfig};
  var CHANNEL = cfg.channel;
  var TOKEN = cfg.token;
  var themeListeners = [];
  var visListeners = [];
  var pauseListeners = [];
  var resumeListeners = [];
  var reqSeq = 0;
  var visible = cfg.initialVisible !== false;
  var pausedCallbacks = [];
  var initialFrameBudget = 2;
  var origRaf = typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame.bind(window) : null;
  var origCancelRaf = typeof window.cancelAnimationFrame === "function" ? window.cancelAnimationFrame.bind(window) : null;
  var lastMeasuredHeight = -1;
  var resizeTimer = 0;

  function applyTheme(theme, cssVars) {
    var root = document.documentElement;
    if (!root) return;
    root.dataset.theme = theme;
    if (cssVars && typeof cssVars === "object") {
      Object.keys(cssVars).forEach(function (k) {
        if (typeof cssVars[k] === "string") {
          root.style.setProperty(k, cssVars[k]);
        }
      });
    }
  }

  applyTheme(cfg.theme, cfg.cssVars);

  if (origRaf) {
    window.requestAnimationFrame = function (cb) {
      if (visible || initialFrameBudget > 0) {
        if (!visible && initialFrameBudget > 0) initialFrameBudget -= 1;
        return origRaf(cb);
      }
      var id = -(++reqSeq);
      pausedCallbacks.push({ id: id, cb: cb });
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      if (id < 0) {
        pausedCallbacks = pausedCallbacks.filter(function (entry) { return entry.id !== id; });
        return;
      }
      if (origCancelRaf) origCancelRaf(id);
    };
  }

  function flushPausedRaf() {
    if (!origRaf || pausedCallbacks.length === 0) return;
    var queue = pausedCallbacks.splice(0, pausedCallbacks.length);
    for (var i = 0; i < queue.length; i++) {
      origRaf(queue[i].cb);
    }
  }

  function postToHost(payload) {
    try {
      window.parent.postMessage(Object.assign({ channel: CHANNEL, token: TOKEN }, payload), "*");
    } catch (_) {}
  }

  function computeContentHeight() {
    if (!document.body) return 0;
    var maxBottom = Math.max(document.body.offsetHeight || 0, document.body.scrollHeight || 0);
    var children = document.body.children;
    for (var i = 0; i < children.length; i++) {
      var rect = children[i].getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > maxBottom) {
        maxBottom = rect.bottom;
      }
    }
    return Math.ceil(maxBottom);
  }

  function sendResize() {
    if (!cfg.autoResize) return;
    var nextHeight = computeContentHeight();
    if (nextHeight <= 0) return;
    if (lastMeasuredHeight === -1 || Math.abs(nextHeight - lastMeasuredHeight) > 1) {
      lastMeasuredHeight = nextHeight;
      postToHost({ type: "resize", height: nextHeight });
    }
  }

  function scheduleResize() {
    if (!cfg.autoResize) return;
    if (resizeTimer) return;
    resizeTimer = window.setTimeout(function () {
      resizeTimer = 0;
      sendResize();
    }, 32);
  }

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.channel !== CHANNEL || data.token !== TOKEN) return;
    if (data.type === "theme-change") {
      cfg.theme = data.theme;
      applyTheme(data.theme, data.cssVars);
      themeListeners.forEach(function (fn) { try { fn(data.theme, data.cssVars); } catch (_) {} });
    } else if (data.type === "visibility") {
      var nextVisible = !!data.visible;
      if (nextVisible === visible) return;
      visible = nextVisible;
      if (visible) {
        flushPausedRaf();
        resumeListeners.forEach(function (fn) { try { fn(); } catch (_) {} });
      } else {
        pauseListeners.forEach(function (fn) { try { fn(); } catch (_) {} });
      }
      visListeners.forEach(function (fn) { try { fn(visible); } catch (_) {} });
    }
  });

  window.InlineWidget = {
    get theme() { return cfg.theme; },
    get visible() { return visible; },
    requestResize: sendResize,
    onThemeChange: function (cb) { if (typeof cb === "function") themeListeners.push(cb); },
    onVisibilityChange: function (cb) { if (typeof cb === "function") visListeners.push(cb); },
    onPause: function (cb) { if (typeof cb === "function") pauseListeners.push(cb); },
    onResume: function (cb) { if (typeof cb === "function") resumeListeners.push(cb); }
  };

  function setupObservers() {
    if (!document.body || !cfg.autoResize) return;
    if (typeof MutationObserver === "function") {
      var mo = new MutationObserver(function () {
        scheduleResize();
      });
      mo.observe(document.body, { childList: true, subtree: true });
    }
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(function () { scheduleResize(); });
      ro.observe(document.body);
    }
    sendResize();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setupObservers);
  } else {
    setupObservers();
  }
  window.addEventListener("load", function () {
    sendResize();
  });
})();`;

  return escapeInlineScriptContent(rawScript);
}
