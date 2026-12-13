import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const vaultRoot = resolve(projectRoot, "test-vault");
const userDataDir = resolve(projectRoot, `.tmp-obsidian-user-data-${process.pid}`);
const vaultId = "documentsbundleuitest";
const port = Number(process.env.OBSIDIAN_REMOTE_DEBUGGING_PORT ?? String(9300 + process.pid % 1000));
const obsidianApp = process.env.OBSIDIAN_APP_PATH ?? "/Applications/Obsidian.app";
const obsidianExecutable = process.env.OBSIDIAN_EXECUTABLE ?? "/Applications/Obsidian.app/Contents/MacOS/Obsidian";

type DevToolsPage = {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
};

type DevToolsClient = {
  ws: WebSocket;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
};

if (typeof WebSocket !== "function") {
  throw new Error("This smoke test requires a Node.js runtime with global WebSocket support.");
}

await terminateTestObsidian();
await prepareIsolatedUserData();

try {
  await launchObsidian();
  const page = await waitForObsidianPage();
  const client = await connectDevTools(page.webSocketDebuggerUrl);

  try {
    await client.send("Runtime.enable");
    await waitForPluginLoad(client);
    const result = await verifyPlugin(client);
    await verifyCrossBundlePaste(client);
    const bundleRenames = await verifyBundleRenameLinks(client);
    await client.send("Network.enable");
    await client.send("Network.setCacheDisabled", { cacheDisabled: true });
    // Serve a real two-pixel JPEG or a missing photo without contacting Wikimedia.
    const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwC8AAWj/9k=";
    const originalRequests: string[] = [];
    // A loopback HTTP response exercises the webview's real CORS headers, progress events and abort.
    // Give the original a valid JPEG comment segment and enough bytes to stream before completion.
    const photo = Buffer.from(jpeg, "base64");
    const photoBytes = Buffer.concat([photo.subarray(0, 2), Buffer.from([0xff, 0xfe, 0x80, 0x02]), Buffer.alloc(32768), photo.subarray(2)]);
    const split = Math.floor(photoBytes.length / 2);
    let canceled = false;
    const originals = createServer((request, response) => {
      response.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": photoBytes.length, "Access-Control-Allow-Origin": "*" });
      response.write(photoBytes.subarray(0, split));
      if (request.url === "/Cancel-ready.jpg") response.on("close", () => { canceled = true; });
      else setTimeout(() => response.end(photoBytes.subarray(split)), 800);
    });
    originals.listen(0, "127.0.0.1");
    await once(originals, "listening");
    originals.unref();
    const fixture = "http://127.0.0.1:" + (originals.address() as AddressInfo).port;
    client.ws.addEventListener("message", event => {
      const { method, params } = JSON.parse(String(event.data));
      if (method !== "Fetch.requestPaused") return;
      const url: string = params.request.url;
      if (url.startsWith("https://upload.wikimedia.org/")) {
        originalRequests.push(url);
        void client.send("Fetch.continueRequest", { requestId: params.requestId, url: fixture + "/" + url.split("/").pop() });
        return;
      }
      const valid = url.endsWith("-ready.jpg");
      void client.send("Fetch.fulfillRequest", {
        requestId: params.requestId, responseCode: valid ? 200 : 404,
        responseHeaders: [{ name: "Content-Type", value: valid ? "image/jpeg" : "text/plain" }, { name: "Access-Control-Allow-Origin", value: "*" }],
        body: valid ? jpeg : ""
      });
    });
    await client.send("Fetch.enable", { patterns: [{ urlPattern: "https://upload.wikimedia.org/*" }, { urlPattern: "https://thumb.wikimedia.org/*" }] });
    const covers = await verifyCovers(client);
    for (const [height, expected] of [[800, 240], [1000, 280]]) {
      await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height, deviceScaleFactor: 1, mobile: false });
      const heights: number[] = await evaluate(client, `[...document.querySelectorAll('.documents-bundle-cover-banner')]
        .map(banner => banner.getBoundingClientRect().height).filter(height => height > 0)`);
      assert(heights.length > 0 && heights.every(actual => Math.abs(actual - expected) < 1),
        `Expected ${expected}px covers at viewport height ${height}, got ${heights}.`);
    }
    await client.send("Emulation.clearDeviceMetricsOverride");
    assert(originalRequests.length === 0, "Viewing, resizing and replacing covers must only request previews");
    await verifySavingAndDisablingCovers(client, photoBytes.toString("base64"));
    assert(originalRequests.filter(url => url.endsWith("/Save-ready.jpg")).length === 1, "Expected a single original GET across panes");
    await verifyMobileCovers(client);
    assert(originalRequests.filter(url => url.endsWith("/Cancel-ready.jpg")).length === 1, "Opening the mobile sheet duplicated a download");
    const inlineWidgets = await verifyInlineWidgets(client);
    await sleep(100);
    originals.close();
    assert(canceled, "Turning off covers did not abort the original HTTP transfer");
    console.log(JSON.stringify({ ...result, crossBundlePaste: true, bundleRenames, covers, mobileCovers: true, inlineWidgets, originalSaveAndCancel: true }, null, 2));
  } finally {
    client.ws.close();
  }
} finally {
  await terminateTestObsidian();
}

async function prepareIsolatedUserData(): Promise<void> {
  await removeWithRetry(userDataDir);
  await mkdir(userDataDir, { recursive: true });
  const updatePackage = process.env.OBSIDIAN_UPDATE_ASAR;
  if (updatePackage) {
    await copyFile(updatePackage, resolve(userDataDir, basename(updatePackage)));
  }
  await writeFile(
    resolve(userDataDir, "obsidian.json"),
    JSON.stringify({
      vaults: {
        [vaultId]: {
          path: vaultRoot,
          ts: Date.now(),
          open: true
        }
      }
    }, null, 2)
  );
  await writeFile(resolve(userDataDir, `${vaultId}.json`), JSON.stringify({}, null, 2));
}

async function launchObsidian(): Promise<void> {
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    "--disable-gpu",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding"
  ];

  if (obsidianExecutable && existsSync(obsidianExecutable)) {
    spawn(obsidianExecutable, args, {
      detached: true,
      stdio: "ignore"
    }).unref();
    return;
  }

  if (!existsSync(obsidianApp)) {
    throw new Error(`Obsidian app not found: ${obsidianApp}. Set OBSIDIAN_APP_PATH or OBSIDIAN_EXECUTABLE.`);
  }

  spawnSync("open", ["-na", obsidianApp, "--args", ...args], {
    stdio: "ignore"
  });
}

async function waitForObsidianPage(): Promise<DevToolsPage> {
  for (let index = 0; index < 160; index += 1) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response): Promise<DevToolsPage[]> => response.json());
      const page = pages.find((entry) => entry.type === "page" && entry.url.startsWith("app://obsidian.md"));
      if (page) {
        return page;
      }
    } catch {
      // DevTools endpoint is not available until Electron finishes booting.
    }
    await sleep(500);
  }

  throw new Error("Obsidian DevTools page not found.");
}

function connectDevTools(webSocketDebuggerUrl: string): Promise<DevToolsClient> {
  const ws = new WebSocket(webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map<number, {
    resolve(value: any): void;
    reject(reason?: unknown): void;
  }>();

  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) {
      return;
    }

    const callbacks = pending.get(message.id);
    pending.delete(message.id);
    if (!callbacks) {
      return;
    }
    if (message.error) {
      callbacks.reject(new Error(JSON.stringify(message.error)));
    } else {
      callbacks.resolve(message.result);
    }
  });

  return new Promise<DevToolsClient>((resolve, reject) => {
    ws.addEventListener("open", () => {
      resolve({
        ws,
        send(method: string, params: Record<string, unknown> = {}) {
          const id = nextId;
          nextId += 1;
          ws.send(JSON.stringify({ id, method, params }));
          return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
        }
      });
    }, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
}

async function evaluate(client: DevToolsClient, expression: string): Promise<any> {
  const result = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  });

  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || JSON.stringify(result.exceptionDetails));
  }

  return result.result.value;
}

async function waitForPluginLoad(client: DevToolsClient): Promise<void> {
  let lastState = null;
  for (let index = 0; index < 80; index += 1) {
    const state = await evaluate(client, `(() => {
      const trustButton = [...document.querySelectorAll('button')]
        .find((element) => element.innerText.includes('Trust author and enable plugins'));
      if (trustButton) trustButton.click();
      return {
        clickedTrustButton: !!trustButton,
        loaded: !!window.app?.plugins?.plugins?.['documents-bundle'],
        enabledPlugins: Array.from(window.app?.plugins?.enabledPlugins || []),
        loadedPlugins: Object.keys(window.app?.plugins?.plugins || {}),
        pluginCommands: Object.keys(window.app?.commands?.commands || {}).filter((id) => id.startsWith('documents-bundle:')),
        hasDeletedExplorerCommand: !!window.app?.commands?.commands?.['documents-bundle:open-documents-bundle-explorer'],
        bodyText: document.body.innerText.slice(0, 500)
      };
    })()`);
    lastState = state;

    if (state.loaded && state.pluginCommands.length === 0 && !state.hasDeletedExplorerCommand) {
      return;
    }

    await sleep(500);
  }

  throw new Error(`Documents Bundle plugin did not load cleanly. Last state: ${JSON.stringify(lastState)}`);
}

async function verifyPlugin(client: DevToolsClient): Promise<any> {
  const result = await evaluate(client, `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const assert = (condition, message) => {
      if (!condition) throw new Error(message);
    };
    const plugin = window.app.plugins.plugins['documents-bundle'];
    const vault = window.app.vault;
    const pathExists = (path) => vault.getAbstractFileByPath(path) !== null;
    const readText = async (path) => {
      const file = vault.getAbstractFileByPath(path);
      assert(file, 'Missing file: ' + path);
      return vault.read(file);
    };
    const folder = (path) => {
      const entry = vault.getAbstractFileByPath(path);
      assert(entry && 'children' in entry, 'Missing folder: ' + path);
      return entry;
    };
    const file = (path) => {
      const entry = vault.getAbstractFileByPath(path);
      assert(entry && 'extension' in entry, 'Missing file: ' + path);
      return entry;
    };
    const commandExists = (id) => !!window.app.commands.commands[id];
    const pluginCommandIds = () => Object.keys(window.app.commands.commands).filter((id) => id.startsWith('documents-bundle:'));
    const makeIncomingEvent = (propertyName, files) => ({
      [propertyName]: { files },
      prevented: false,
      preventDefault() {
        this.prevented = true;
      }
    });

    assert(!commandExists('documents-bundle:open-documents-bundle-explorer'), 'Deleted custom explorer command is still registered.');
    assert(pluginCommandIds().length === 0, 'Documents Bundle should not register Obsidian commands: ' + pluginCommandIds().join(', '));
    assert(window.app.workspace.getLeavesOfType('documents-bundle-explorer').length === 0, 'Deleted custom explorer view still has leaves.');
    assert(plugin.settings.enhanceNativeFileExplorer === true, 'Native File Explorer enhancement should default to enabled.');
    assert(plugin.settings.handleBundleAttachments === true, 'Bundle attachment handling should default to enabled.');
    assert(plugin.settings.bundleBadgeMode === 'icon', 'Bundle marker style should default to the small icon badge.');

    const waitForTree = async (condition, message) => {
      for (let i = 0; i < 200; i++) {
        if (condition()) return;
        await sleep(25);
      }
      throw new Error(message);
    };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    window.app.workspace.leftSplit?.expand?.();
    if (commandExists('file-explorer:open')) {
      window.app.commands.executeCommandById('file-explorer:open');
    }
    await waitForTree(() => document.querySelector('.documents-bundle-native-bundle-title[data-documents-bundle-path="Existing Bundle"]'), 'Existing Bundle did not appear in the native Files pane.');

    const nativeBundleTitles = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .map((title) => ({
        text: (title.querySelector('.nav-folder-title-content')?.innerText || title.innerText || '').trim(),
        path: title.dataset.documentsBundlePath || '',
        fontWeight: getComputedStyle(title).fontWeight
      }))
      .filter((entry) => entry.text.length > 0 || entry.path.length > 0);
    const markedBundlePaths = nativeBundleTitles.map((entry) => entry.path).filter(Boolean);
    const existingNativeTitle = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .find((title) => title.dataset.documentsBundlePath === 'Existing Bundle' || title.innerText.includes('Existing Bundle'));
    const regularFolderMarked = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .some((title) => title.dataset.documentsBundlePath === 'Regular Folder' || title.innerText.trim() === 'Regular Folder');

    assert(existingNativeTitle, 'Existing Bundle was not marked in the native Files pane.');
    assert(existingNativeTitle.dataset.documentsBundleBadge === 'icon', 'Existing Bundle should use the default icon badge mode.');
    assert(!regularFolderMarked, 'Regular Folder was incorrectly marked as a Bundle.');
    const existingBundleDisclosureIcon = existingNativeTitle.querySelector('.nav-folder-collapse-indicator, .collapse-icon');
    const existingBundleDisclosureHidden = !existingBundleDisclosureIcon || getComputedStyle(existingBundleDisclosureIcon).display === 'none';
    assert(existingBundleDisclosureHidden, 'Existing Bundle native disclosure icon should be hidden.');
    existingNativeTitle.querySelector('.collapse-icon')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForTree(() => document.querySelector('.nav-folder[data-documents-bundle-path="Existing Bundle"] > .documents-bundle-native-bundle-children'), 'Expanded bundle children did not receive the bundle marker.');

    const existingNativeTitleAfterExpand = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .find((title) => title.dataset.documentsBundlePath === 'Existing Bundle' || title.innerText.includes('Existing Bundle'));
    const existingBundleNode = existingNativeTitleAfterExpand?.closest('.nav-folder');
    const existingBundleChildren = existingBundleNode?.querySelector(':scope > .nav-folder-children, :scope > .tree-item-children')
      || existingBundleNode?.querySelector('.nav-folder-children, .tree-item-children');
    const existingBundleInternalsHidden = !!existingBundleChildren
      && existingBundleChildren.classList.contains('documents-bundle-native-bundle-children')
      && getComputedStyle(existingBundleChildren).display === 'none';
    const regularFolderNode = [...document.querySelectorAll('.nav-folder')]
      .find((node) => node.querySelector('.nav-folder-title-content')?.innerText?.trim() === 'Regular Folder');
    const regularFolderChildrenHidden = !!regularFolderNode?.querySelector('.documents-bundle-native-bundle-children');
    const existingBundleChildrenDiagnostic = {
      nodeClass: existingBundleNode?.className || '',
      childClass: existingBundleChildren?.className || '',
      childDisplay: existingBundleChildren ? getComputedStyle(existingBundleChildren).display : '',
      childText: existingBundleChildren?.innerText?.slice(0, 200) || '',
      html: existingBundleNode?.outerHTML?.slice(0, 1000) || ''
    };
    assert(existingBundleInternalsHidden, 'Existing Bundle internals were not hidden in the native Files pane: ' + JSON.stringify(existingBundleChildrenDiagnostic));
    assert(!regularFolderChildrenHidden, 'Regular Folder children were incorrectly hidden.');

    // Drive the transition in both directions without opening a file or calling a plugin refresh.
    const markedExistingTitle = () => document.querySelector('.documents-bundle-native-bundle-title[data-documents-bundle-path="Existing Bundle"]');
    const extra = await vault.create('Existing Bundle/Extra.md', '');
    await waitForTree(() => !markedExistingTitle(), 'Adding an extra file did not clear the bundle marker.');
    await vault.delete(extra);
    await waitForTree(markedExistingTitle, 'Removing the extra file did not restore the bundle marker.');

    // Simulate a native tree row that mounts first and receives its path in a later frame.
    const lateRow = document.createElement('div');
    lateRow.className = 'nav-folder';
    const lateTitle = lateRow.appendChild(document.createElement('div'));
    lateTitle.className = 'nav-folder-title';
    // Mount beside the virtualized list so Obsidian does not remove our test row during layout.
    markedExistingTitle().closest('.workspace-leaf-content').appendChild(lateRow);
    try {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      lateTitle.dataset.path = 'Existing Bundle';
      await waitForTree(() => lateTitle.dataset.documentsBundlePath === 'Existing Bundle', 'A late folder path was missed.');
      lateTitle.dataset.path = 'Regular Folder';
      await waitForTree(() => !lateTitle.dataset.documentsBundlePath, 'A recycled folder row kept a stale bundle marker.');
    } finally {
      lateRow.remove();
    }

    const badgeSelector = '.documents-bundle-native-bundle-icon';
    const rowLabel = title => title.querySelector('.nav-folder-title-content');
    const regularTitle = regularFolderNode.querySelector(':scope > .nav-folder-title');
    const regularSlot = regularTitle.querySelector('.tree-item-icon');
    const centerX = element => {
      const rect = element.getBoundingClientRect();
      return rect.left + rect.width / 2;
    };
    const checkPreview = (select) => {
      const mode = select.value;
      const preview = select.closest('.setting-item').querySelector('.documents-bundle-badge-preview');
      assert(preview?.dataset.documentsBundleBadge === mode, 'Preview did not match dropdown: ' + mode);
      const name = preview.querySelector('span:not(' + badgeSelector + ')');
      const icon = preview.querySelector(badgeSelector);
      const nameRect = name.getBoundingClientRect();
      assert(nameRect.width > 0 && name.textContent.trim(), 'Preview name was missing.');
      if (mode === 'icon-left' || mode === 'icon') {
        const rect = icon?.getBoundingClientRect();
        assert(rect?.width > 0 && (mode === 'icon-left' ? rect.right <= nameRect.left : rect.left >= nameRect.right), 'Preview icon was on the wrong side: ' + mode);
      } else {
        assert(!icon, 'Unexpected package icon in preview: ' + mode);
      }
      const win = preview.ownerDocument.defaultView;
      assert((win.getComputedStyle(preview, '::after').content === '"Bundle"') === (mode === 'text'), 'Incorrect text badge in preview: ' + mode);
      assert((Number(win.getComputedStyle(name).fontWeight) >= 600) === (mode === 'bold'), 'Incorrect preview font weight: ' + mode);
    };
    const chooseBadge = async (mode) => {
      app.setting.open();
      app.setting.openTabById('documents-bundle');
      const badgeSelect = () => app.setting.activeTab?.containerEl.querySelector('select:has(option[value="icon-left"])');
      await waitForTree(() => badgeSelect()?.isConnected, 'Could not find the badge dropdown in Settings.');
      const select = badgeSelect();
      const settingsDoc = select.ownerDocument;
      settingsDoc.defaultView.focus();
      await waitForTree(() => activeDocument === settingsDoc, 'Settings did not gain focus.');
      checkPreview(select);
      select.value = mode;
      select.dispatchEvent(new select.ownerDocument.defaultView.Event('change', { bubbles: true }));
      checkPreview(select);
      await waitForTree(() => markedExistingTitle()?.dataset.documentsBundleBadge === mode, 'Files pane did not update from Settings: ' + mode);
      app.setting.close();
    };

    await chooseBadge('none');
    await chooseBadge('text');
    const textBadge = getComputedStyle(markedExistingTitle(), '::after');
    assert(textBadge.content === '"Bundle"' && textBadge.display !== 'none' && textBadge.visibility === 'visible', 'Text mode did not render the Bundle label.');

    // The settings modal can belong to a different window than the Files pane.
    const popout = app.workspace.getLeaf('window');
    try {
      await popout.openFile(file('Standalone.md'));
      const win = popout.view.containerEl.ownerDocument.defaultView;
      win.focus();
      await waitForTree(() => activeDocument === win.document, 'Popout did not gain focus.');
      await chooseBadge('bold');
    } finally {
      popout.detach();
      window.focus();
    }
    await waitForTree(() => activeDocument === document, 'Main window did not regain focus.');
    assert(Number(getComputedStyle(rowLabel(markedExistingTitle())).fontWeight) >= 600, 'Bold mode did not render a bold bundle name.');

    const clickRow = async (getElement) => {
      // The virtual list animates a newly expanded row before it can receive clicks.
      let hit;
      await waitForTree(() => {
        const element = getElement();
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return rect.height > 0 && hit && element.contains(hit);
      }, 'File tree row did not become clickable: ' + getElement()?.outerHTML?.slice(0, 160));
      hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    };
    await clickRow(() => rowLabel(regularFolderNode.querySelector('.nav-folder-title')));
    await clickRow(() => document.querySelector('.nav-file-title[data-path="Regular Folder/Loose Note.md"]'));
    await waitForTree(() => app.workspace.getActiveFile()?.path === 'Regular Folder/Loose Note.md', 'Normal file did not open after closing Settings.');

    await chooseBadge('icon-left');
    const leftTitle = markedExistingTitle();
    const leftBadge = leftTitle.querySelector(badgeSelector);
    assert(leftBadge?.parentElement.matches('.tree-item-icon'), 'Left badge did not use the native folder icon slot.');
    assert(leftBadge.getBoundingClientRect().width > 0 && Math.abs(centerX(leftBadge) - centerX(regularSlot)) < 1, 'Left badge did not align with the sibling folder icon.');
    assert(Math.abs(rowLabel(leftTitle).getBoundingClientRect().left - rowLabel(regularTitle).getBoundingClientRect().left) < 1, 'Left badge shifted the bundle name.');
    const centerY = element => {
      const rect = element.getBoundingClientRect();
      return rect.y + rect.height / 2;
    };
    const checkBadgeHeight = () => assert(Math.abs(centerY(leftBadge) - centerY(rowLabel(leftTitle))) < 1, 'Left badge was not centered on the text line.');
    checkBadgeHeight();
    leftTitle.style.lineHeight = '2';
    try { checkBadgeHeight(); } finally { leftTitle.style.removeProperty('line-height'); }
    await clickRow(() => markedExistingTitle()?.querySelector(badgeSelector));
    await waitForTree(() => window.app.workspace.getActiveFile()?.path === 'Existing Bundle/Existing Bundle.md', 'Clicking the left badge did not open the bundle.');

    await window.app.workspace.getLeaf(false).openFile(vault.getFileByPath('Standalone.md'));
    await chooseBadge('icon');
    const titleForOpen = markedExistingTitle();
    const rightBadge = titleForOpen.querySelector(badgeSelector);
    assert(titleForOpen.querySelectorAll(badgeSelector).length === 1 && rightBadge.getBoundingClientRect().left >= rowLabel(titleForOpen).getBoundingClientRect().right - 1, 'Right badge did not appear after the name.');
    await clickRow(markedExistingTitle);
    await sleep(750);
    const clickOpenedExisting = window.app.workspace.getActiveFile()?.path === 'Existing Bundle/Existing Bundle.md';
    const activeExistingBundleTitle = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .find((title) => title.dataset.documentsBundlePath === 'Existing Bundle' || title.innerText.includes('Existing Bundle'));
    const existingBundleTitleActive = !!activeExistingBundleTitle?.classList.contains('documents-bundle-native-bundle-title-active');
    assert(clickOpenedExisting, 'Clicking a marked native Bundle title did not open its main Markdown file.');
    assert(existingBundleTitleActive, 'Opened Bundle title did not receive the native active-state class.');

    const scan = plugin.scanBundles();

    await plugin.previewVaultAttachmentMigration();
    await sleep(1500);

    const reportFiles = window.app.vault.getMarkdownFiles()
      .map((file) => file.path)
      .filter((path) => path.startsWith('Documents Bundle Reports/'));

    const bundleSuggestionItems = plugin.getAllBundleInfos().map((bundle) => bundle.folderPath);
    await plugin.openBundle('Shared Attachment/Alpha');
    await sleep(500);
    const openedAlpha = window.app.workspace.getActiveFile()?.path === 'Shared Attachment/Alpha/Alpha.md';

    const editorLeaf = window.app.workspace.getLeaf('tab');
    await editorLeaf.openFile(file('Existing Bundle/Existing Bundle.md'));
    await sleep(500);
    const markdownView = editorLeaf.view;
    assert(markdownView?.editor && markdownView?.file?.path === 'Existing Bundle/Existing Bundle.md', 'Could not open Existing Bundle in a Markdown editor.');

    const pasteEvent = makeIncomingEvent('clipboardData', [
      new File(['paste image'], 'lifecycle-paste.png', { type: 'image/png' })
    ]);
    window.app.workspace.trigger('editor-paste', pasteEvent, markdownView.editor, markdownView);
    await sleep(750);
    assert(pasteEvent.prevented, 'editor-paste lifecycle event was not prevented by the plugin.');
    assert(pathExists('Existing Bundle/assets/lifecycle-paste.png'), 'editor-paste did not create pasted image in bundle assets.');
    assert(markdownView.editor.getValue().includes('![](./assets/lifecycle-paste.png)'), 'editor-paste did not insert the image Markdown link.');

    const dropEvent = makeIncomingEvent('dataTransfer', [
      new File(['drop pdf'], 'lifecycle-drop.pdf', { type: 'application/pdf' })
    ]);
    window.app.workspace.trigger('editor-drop', dropEvent, markdownView.editor, markdownView);
    await sleep(750);
    assert(dropEvent.prevented, 'editor-drop lifecycle event was not prevented by the plugin.');
    assert(pathExists('Existing Bundle/assets/lifecycle-drop.pdf'), 'editor-drop did not create dropped file in bundle assets.');
    assert(markdownView.editor.getValue().includes('[lifecycle-drop.pdf](./assets/lifecycle-drop.pdf)'), 'editor-drop did not insert the attachment Markdown link.');

    const normalNoteLeaf = window.app.workspace.getLeaf('tab');
    await normalNoteLeaf.openFile(file('Standalone.md'));
    await sleep(500);
    const normalNoteView = normalNoteLeaf.view;
    assert(normalNoteView?.editor && normalNoteView?.file?.path === 'Standalone.md', 'Could not open Standalone.md in a Markdown editor.');
    const normalPasteEvent = makeIncomingEvent('clipboardData', [
      new File(['normal note paste image'], 'standalone-lifecycle.png', { type: 'image/png' })
    ]);
    window.app.workspace.trigger('editor-paste', normalPasteEvent, normalNoteView.editor, normalNoteView);
    await sleep(500);
    assert(!normalPasteEvent.prevented, 'Normal-note editor-paste should not be intercepted by the plugin.');
    assert(pathExists('Standalone.md'), 'Normal-note editor-paste unexpectedly converted the note into a bundle.');
    assert(!pathExists('Standalone/assets/standalone-lifecycle.png'), 'Normal-note editor-paste unexpectedly wrote attachment into bundle assets.');

    const normalDropEvent = makeIncomingEvent('dataTransfer', [
      new File(['normal note drop pdf'], 'standalone-drop.pdf', { type: 'application/pdf' })
    ]);
    window.app.workspace.trigger('editor-drop', normalDropEvent, normalNoteView.editor, normalNoteView);
    await sleep(500);
    assert(!normalDropEvent.prevented, 'Normal-note editor-drop should not be intercepted by the plugin.');
    assert(!pathExists('Standalone/assets/standalone-drop.pdf'), 'Normal-note editor-drop unexpectedly wrote attachment into bundle assets.');

    await plugin.duplicateBundle('Existing Bundle');
    await sleep(250);
    assert(pathExists('Existing Bundle copy/Existing Bundle copy.md'), 'Duplicated bundle main file was not created.');
    assert(pathExists('Existing Bundle copy/assets'), 'Duplicated bundle assets folder was not created.');

    await plugin.moveBundleToParent('Existing Bundle copy', 'Regular Folder');
    await sleep(250);
    assert(!pathExists('Existing Bundle copy'), 'Moved bundle still exists at old root path.');
    assert(pathExists('Regular Folder/Existing Bundle copy/Existing Bundle copy.md'), 'Moved bundle main file missing.');

    const previousConfirm = plugin.confirm;
    plugin.confirm = async () => true;
    try {
      await plugin.deleteBundleWithConfirm('Regular Folder/Existing Bundle copy');
    } finally {
      plugin.confirm = previousConfirm;
    }
    await sleep(250);
    assert(!pathExists('Regular Folder/Existing Bundle copy'), 'Deleted bundle still exists.');

    const previousConfirmConversionMigration = plugin.confirmAttachmentMigration;
    plugin.confirmAttachmentMigration = async () => true;
    try {
      await plugin.convertFileToBundle(file('Conversion Links/Plan.md'));
    } finally {
      plugin.confirmAttachmentMigration = previousConfirmConversionMigration;
    }
    await sleep(500);
    assert(pathExists('Conversion Links/Plan/Plan.md'), 'Converted bundle main file missing.');
    assert(pathExists('Conversion Links/Plan/assets'), 'Converted bundle assets folder missing.');
    assert(!pathExists('Conversion Links/Plan.md'), 'Original converted markdown file still exists.');
    assert(pathExists('Conversion Links/Plan/assets/cover.png'), 'Converted bundle did not migrate cover.png.');
    assert(pathExists('Conversion Links/Plan/assets/brief.pdf'), 'Converted bundle did not migrate brief.pdf.');
    assert(pathExists('Conversion Links/Plan/assets/chart.png'), 'Converted bundle did not migrate chart.png.');
    assert(!pathExists('Conversion Links/External/cover.png'), 'Converted bundle left cover.png at source.');
    assert(!pathExists('Conversion Links/External/brief.pdf'), 'Converted bundle left brief.pdf at source.');
    assert(!pathExists('Conversion Links/External/chart.png'), 'Converted bundle left chart.png at source.');
    const convertedPlanContent = await readText('Conversion Links/Plan/Plan.md');
    assert(convertedPlanContent.includes('![Cover](./assets/cover.png)'), 'Conversion did not rewrite cover link to bundle assets.');
    assert(convertedPlanContent.includes('[Brief](./assets/brief.pdf)'), 'Conversion did not rewrite brief link to bundle assets.');
    assert(convertedPlanContent.includes('![Chart](./assets/chart.png)'), 'Conversion did not rewrite wiki chart link to bundle assets.');
    const indexContent = await readText('Conversion Links/Index.md');
    assert(indexContent.includes('[Plan](Plan.md)'), 'Conversion should not rewrite markdown document links in other notes.');
    assert(indexContent.includes('[[Plan|Plan wiki link]]'), 'Conversion should not rewrite wiki document links in other notes.');

    const previousConfirmAttachmentMigration = plugin.confirmAttachmentMigration;
    plugin.confirmAttachmentMigration = async () => true;
    try {
      await plugin.migrateCurrentBundleAttachments(file('Legacy Attachments/Project/Project.md'));
    } finally {
      plugin.confirmAttachmentMigration = previousConfirmAttachmentMigration;
    }
    await sleep(500);
    assert(pathExists('Legacy Attachments/Project/assets/diagram.png'), 'Current migration did not move diagram.png.');
    assert(pathExists('Legacy Attachments/Project/assets/brief.pdf'), 'Current migration did not move brief.pdf.');
    assert(pathExists('Legacy Attachments/Project/assets/chart.png'), 'Current migration did not move chart.png.');
    assert(!pathExists('Legacy Attachments/External/diagram.png'), 'Current migration left diagram.png at source.');
    assert(!pathExists('Legacy Attachments/External/brief.pdf'), 'Current migration left brief.pdf at source.');
    assert(!pathExists('Legacy Attachments/External/chart.png'), 'Current migration left chart.png at source.');
    const projectContent = await readText('Legacy Attachments/Project/Project.md');
    assert(projectContent.includes('![Diagram](./assets/diagram.png)'), 'Current migration did not rewrite image markdown link.');
    assert(projectContent.includes('[Brief](./assets/brief.pdf)'), 'Current migration did not rewrite document markdown link.');
    assert(projectContent.includes('![Chart](./assets/chart.png)'), 'Current migration did not rewrite wiki image link.');

    const beforeVaultMigration = await plugin.buildVaultAttachmentMigrationReport();
    assert(beforeVaultMigration.attachmentsToMove === 2, 'Expected 2 shared attachments left before vault migration, got ' + beforeVaultMigration.attachmentsToMove + '.');
    plugin.confirm = async () => true;
    try {
      await plugin.migrateVaultAttachments();
    } finally {
      plugin.confirm = previousConfirm;
    }
    await sleep(750);
    assert(pathExists('Shared Attachment/External/shared.png'), 'Shared source attachment should be preserved.');
    assert(pathExists('Shared Attachment/Alpha/assets/shared.png'), 'Vault migration did not copy shared attachment to Alpha.');
    assert(pathExists('Shared Attachment/Beta/assets/shared.png'), 'Vault migration did not copy shared attachment to Beta.');
    assert((await readText('Shared Attachment/Alpha/Alpha.md')).includes('![Shared](./assets/shared.png)'), 'Vault migration did not rewrite Alpha.');
    assert((await readText('Shared Attachment/Beta/Beta.md')).includes('![Shared](./assets/shared.png)'), 'Vault migration did not rewrite Beta.');
    const afterVaultMigration = await plugin.buildVaultAttachmentMigrationReport();
    assert(afterVaultMigration.attachmentsToMove === 0, 'Vault migration left pending attachments: ' + afterVaultMigration.attachmentsToMove + '.');

    await sleep(500);
    const postMutationScan = plugin.scanBundles();
    const postMutationMarkedBundles = [...document.querySelectorAll('.documents-bundle-native-bundle-title')]
      .map((title) => title.dataset.documentsBundlePath || '')
      .filter(Boolean);

    return {
      nativeFileExplorer: {
        deletedCommandAbsent: !commandExists('documents-bundle:open-documents-bundle-explorer'),
        noRegisteredCommands: pluginCommandIds().length === 0,
        markedBundlePaths,
        nativeBundleTitles,
        postMutationMarkedBundles,
        regularFolderMarked,
        existingBundleDisclosureHidden,
        existingBundleInternalsHidden,
        regularFolderChildrenHidden,
        clickOpenedExisting,
        existingBundleTitleActive
      },
      scan,
      reportFiles,
      bundleRegistry: {
        items: bundleSuggestionItems,
        openedAlpha
      },
      operations: {
        editorPasteLifecycle: true,
        editorDropLifecycle: true,
        normalNotePasteIgnored: true,
        normalNoteDropIgnored: true,
        convertedPlan: true,
        currentBundleMigrationMoved: 3,
        vaultMigrationMovedOrCopied: 2,
        postMutationScan
      }
    };
  })()`);
  assert(result.nativeFileExplorer.deletedCommandAbsent, "Deleted custom explorer command is still present.");
  assert(result.nativeFileExplorer.noRegisteredCommands, "Documents Bundle registered Obsidian commands.");
  assert(result.nativeFileExplorer.markedBundlePaths.includes("Existing Bundle"), "Native Files pane did not mark Existing Bundle.");
  assert(!result.nativeFileExplorer.regularFolderMarked, "Native Files pane incorrectly marked Regular Folder.");
  assert(result.nativeFileExplorer.existingBundleDisclosureHidden, "Native Files pane did not hide the Bundle disclosure icon.");
  assert(result.nativeFileExplorer.existingBundleInternalsHidden, "Native Files pane did not hide Bundle internals.");
  assert(!result.nativeFileExplorer.regularFolderChildrenHidden, "Native Files pane incorrectly hid normal folder children.");
  assert(result.nativeFileExplorer.clickOpenedExisting, "Native Files pane Bundle title click did not open the main Markdown file.");
  assert(result.nativeFileExplorer.existingBundleTitleActive, "Native Files pane Bundle title did not show active state.");
  assert(result.scan.bundles === 4, `Expected 4 bundles, got ${result.scan.bundles}.`);
  assert(result.scan.incompleteCandidates === 0, `Expected 0 incomplete bundle candidates, got ${result.scan.incompleteCandidates}.`);
  assert(result.reportFiles.length > 0, "Vault attachment migration dry-run did not create a report.");
  assert(result.bundleRegistry.items.includes("Existing Bundle"), "Bundle registry did not include Existing Bundle.");
  assert(result.bundleRegistry.items.includes("Shared Attachment/Alpha"), "Bundle registry did not include nested Alpha bundle.");
  assert(result.bundleRegistry.openedAlpha, "Direct bundle open path did not open Alpha bundle main file.");
  assert(result.operations.postMutationScan.bundles === 5, `Expected 5 bundles after conversion operations, got ${result.operations.postMutationScan.bundles}.`);
  const expectedNotes = result.scan.markdownFiles - 1 + result.reportFiles.length;
  assert(result.operations.postMutationScan.markdownFiles === expectedNotes, `Expected ${expectedNotes} normal markdown files after conversion and report creation, got ${result.operations.postMutationScan.markdownFiles}.`);
  assert(result.operations.postMutationScan.incompleteCandidates === 0, `Expected 0 incomplete candidates after operations, got ${result.operations.postMutationScan.incompleteCandidates}.`);

  return result;
}

async function verifyCovers(client: DevToolsClient): Promise<unknown> {
  return evaluate(client, `(async () => {
    const plugin = app.plugins.plugins['documents-bundle'];
    const { workspace, vault, metadataCache } = app;
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const wait = async (fn, label) => {
      for (let i = 0; i < 120; i++) {
        if (fn()) return;
        await new Promise(r => setTimeout(r, 50));
      }
      throw Error(label);
    };
    const cover = leaf => leaf.view.contentEl.querySelector('.documents-bundle-cover');
    const button = (leaf, key) => [...(cover(leaf)?.querySelectorAll('button') ?? [])].find(b => b.textContent === plugin.t(key));
    const preview = (leaf, original) => {
      const src = cover(leaf)?.querySelector('img')?.src ?? '';
      const name = original.split('/').pop();
      return src.startsWith('https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/' + name + '/') &&
        [500, 960, 1280, 1920].some(width => src.endsWith('/' + width + 'px-' + name));
    };
    const value = file => metadataCache.getFileCache(file)?.frontmatter?.['bundle-cover'];
    // Replace only the HTTP transport so the complete selection and writing paths run offline.
    let searches = 0;
    let beforeResponse = async () => {};
    let candidates = ['Mountains', 'Lake'];
    let networkDone;
    const setNetworkCover = plugin.covers.setNetworkCover.bind(plugin.covers);
    plugin.covers.setNetworkCover = (...args) => networkDone = setNetworkCover(...args);
    plugin.covers.queryCommons = async address => {
      searches++;
      check(new URL(address).hostname === 'commons.wikimedia.org', 'Unexpected search endpoint');
      await beforeResponse();
      return { query: { pages: candidates.map(name => ({ imageinfo: [{
        url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/' + name + '.jpg',
        mime: 'image/jpeg', width: 3000, height: 1800, size: 1000000,
        extmetadata: { LicenseShortName: { value: 'CC0' } }
      }] })) } };
    };
    const properties = leaf => cover(leaf)?.parentElement.querySelector(':scope > .metadata-container');
    const bannerFits = leaf => {
      const banner = cover(leaf)?.querySelector('.documents-bundle-cover-banner');
      const pane = banner?.closest('.cm-scroller, .markdown-preview-view');
      if (!pane?.clientWidth) return false;
      const bounds = banner.getBoundingClientRect();
      const paneBounds = pane.getBoundingClientRect();
      const left = paneBounds.left + pane.clientLeft;
      const top = paneBounds.top + pane.clientTop - pane.scrollTop;
      return Math.abs(bounds.top - top) <= 1 && Math.abs(bounds.left - left) <= 1 && Math.abs(bounds.width - pane.clientWidth) <= 1 &&
        pane.scrollWidth <= pane.clientWidth + 1;
    };
    const changeMode = (leaf, mode, source = false) => {
      const state = leaf.getViewState();
      return leaf.setViewState({ ...state, state: { ...state.state, mode, source } });
    };
    vault.setConfig('propertiesInDocument', 'visible');
    const toggle = enabled => {
      app.setting.open();
      app.setting.openTabById('documents-bundle');
      const source = app.setting.activeTab.containerEl.querySelector('.documents-bundle-cover-source');
      const button = source.closest('.setting-item').querySelector('.checkbox-container');
      check(source.hidden === !plugin.settings.autoNetworkCover, 'Source disclosure has wrong initial state');
      if (plugin.settings.autoNetworkCover !== enabled) button.click();
      check(source.hidden === !enabled && source.textContent.includes('Wikimedia Commons'), 'Source disclosure did not follow toggle');
      app.setting.close();
    };
    await vault.createFolder('Cover checks');
    check(!plugin.settings.autoNetworkCover, 'Network covers should be opt-in');
    await plugin.createBundleAndRename('Cover checks');
    const manual = workspace.getActiveFile();
    const first = workspace.getLeaf(false);
    await wait(() => cover(first)?.querySelector('input[type=file]'), 'Local cover control is missing');
    check((await vault.read(manual)) === '' && searches === 0, 'Opt-out searched for or saved a cover');
    let deviceClicks = 0;
    cover(first).querySelector('input[type=file]').addEventListener('click', event => {
      event.preventDefault();
      deviceClicks++;
    }, { once: true });
    button(first, 'cover.add').click();
    check(deviceClicks === 1 && !document.querySelector('.documents-bundle-gallery, .prompt-input'), 'Empty bundle did not go straight to device picker');
    check(button(first, 'cover.import') && !value(manual), 'Empty bundle lacks vault import or changed on cancel');
    await app.fileManager.processFrontMatter(manual, fm => { fm.author = 'River'; });
    await vault.process(manual, text => text + 'Field notes');
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const filename = '山 100%.png';
    await vault.createBinary(manual.parent.path + '/assets/' + filename, bytes.buffer);
    await changeMode(first, 'source');
    const originalPadding = getComputedStyle(cover(first).closest('.cm-scroller')).paddingTop;
    button(first, 'cover.add').click();
    const galleryTiles = () => [...document.querySelectorAll('.documents-bundle-gallery-tile')];
    await wait(() => galleryTiles().length === 1 && galleryTiles()[0].querySelector('img')?.naturalWidth === 1, 'Bundle thumbnail did not render');
    check(galleryTiles()[0].textContent === filename && !document.querySelector('.prompt-input'), 'Gallery displayed unrelated vault files');
    galleryTiles()[0].click();
    await wait(() => cover(first)?.querySelector('img')?.naturalWidth === 1, 'Local cover did not load');
    check(value(manual) === './assets/' + filename, 'Local cover did not reuse existing asset');
    check(![...cover(first).querySelectorAll('button')].some(b => b.textContent === plugin.t('cover.saveLocal')), 'Local cover offered another download');
    check([...cover(first).querySelectorAll('button')].every(b => !b.hidden || getComputedStyle(b).display === 'none'), 'Retry was visible for a loaded photo');
    first.view.contentEl.style.setProperty('--file-line-width', '250px');
    await wait(() => bannerFits(first), 'Live Preview banner did not reach both pane edges');
    check(cover(first).querySelector('.documents-bundle-cover-banner').offsetWidth > cover(first).offsetWidth,
      'Expanding the banner also widened the text column');
    check(properties(first)?.getBoundingClientRect().height > 0, 'Author and cover properties were hidden');
    const input = cover(first).querySelector('input');
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], filename, { type: 'image/png' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    await wait(() => value(manual) === './assets/山 100%-1.png', 'Device import did not handle a name collision');
    check(metadataCache.getFileCache(manual).frontmatter.author === 'River' && (await vault.read(manual)).includes('Field notes'), 'Cover edit damaged note');
    const inlineTitle = vault.getConfig('showInlineTitle');
    vault.setConfig('showInlineTitle', false);
    await changeMode(first, 'preview');
    await wait(() => first.view.contentEl.querySelector('.mod-header > .documents-bundle-cover img')?.naturalWidth === 1 &&
      cover(first).getBoundingClientRect().height > 0, 'Missing reading mode cover with inline titles hidden');
    await wait(() => bannerFits(first) && properties(first)?.getBoundingClientRect().height > 0,
      'Reading view lost full width or hid author properties');
    first.view.contentEl.style.removeProperty('--file-line-width');
    vault.setConfig('showInlineTitle', inlineTitle);
    check(first.view.contentEl.querySelectorAll('.documents-bundle-cover').length === 1, 'Duplicate header');
    await changeMode(first, 'source', true);
    await wait(() => !cover(first), 'Banner leaked into source mode');
    await changeMode(first, 'source');
    await wait(() => cover(first)?.querySelector('img'), 'Live Preview header was not restored');

    toggle(true);
    const second = workspace.getLeaf('split');
    await second.openFile(vault.getFileByPath('Standalone.md'));
    check(!cover(second), 'Normal note gained a header');
    let releaseSearch;
    beforeResponse = () => new Promise(resolve => { releaseSearch = resolve; });
    await plugin.createBundleAndRename('Cover checks');
    const network = workspace.getActiveFile();
    check(releaseSearch && !value(network), 'Network lookup blocked creation or wrote a placeholder');
    releaseSearch();
    beforeResponse = async () => {};
    await wait(() => value(network)?.startsWith('https://upload.wikimedia.org/') && cover(second)?.querySelector('img'), 'Network URL was not set at creation');
    const url = value(network);
    check(cover(second).querySelector('a.documents-bundle-cover-credit')?.href.endsWith('/wiki/File:' + url.split('/').pop()), 'Wrong Commons source page');
    await wait(() => bannerFits(first) && bannerFits(second), 'Banners did not fit resized split panes');
    const onlyCoverHidden = leaf => properties(leaf)?.querySelector('[data-property-key="bundle-cover"]') &&
      getComputedStyle(properties(leaf)).display === 'none';
    await wait(() => onlyCoverHidden(second), 'Cover-only Properties were visible in Live Preview');
    check(preview(second, url) && !preview(first, url), 'Split views mixed covers');
    check(vault.getFolderByPath(network.parent.path + '/assets').children.length === 0, 'Network image was copied into the vault');
    await changeMode(second, 'source');
    const editor = second.view.editor;
    editor.replaceRange('Offline field notes', { line: editor.lastLine(), ch: editor.getLine(editor.lastLine()).length });
    await second.view.save();
    check((await vault.read(network)).includes('Offline field notes'), 'A blocked image prevented editing');
    toggle(false);
    await changeMode(second, 'preview');
    await wait(() => preview(second, url), 'Mode switch or opt-out replaced existing cover');
    await wait(() => onlyCoverHidden(second) && bannerFits(second), 'Cover-only Properties or width incorrect in Reading view');
    await app.fileManager.processFrontMatter(network, fm => { fm.tags = ['travel']; });
    await wait(() => properties(second)?.getBoundingClientRect().height > 0 &&
      properties(second).querySelector('[data-property-key="tags"]'), 'Adding a property did not reveal Properties');
    await app.fileManager.processFrontMatter(network, fm => { delete fm.tags; });
    await wait(() => onlyCoverHidden(second), 'Removing the last other property did not hide Properties');
    check(value(network) === url, 'Hiding Properties changed the saved cover URL');
    check([...cover(second).querySelectorAll('button')].some(b => b.textContent === plugin.t('cover.saveLocal')), 'Existing remote cover could not be saved locally after opt-out');
    const img = cover(second).querySelector('img');
    await wait(() => cover(second).classList.contains('cover-failed') && !cover(second).querySelector('[role=status]').hidden, 'Blocked photo had no offline status');
    [...cover(second).querySelectorAll('button')].find(b => b.textContent === plugin.t('cover.retry')).click();
    check(cover(second).querySelector('img') !== img && preview(second, url), 'Retry changed the photo');
    await second.openFile(vault.getFileByPath('Standalone.md'));
    await wait(() => !cover(second), 'Cover leaked when reusing pane for normal note');
    await second.openFile(network);
    await wait(() => preview(second, url), 'Reopening randomized cover');
    check(searches === 1, 'Reopening or changing modes queried the photo library');
    toggle(true);
    const converted = await plugin.convertFileToBundle(await vault.create('Cover checks/Converted.md', 'Keep my text'));
    check((await vault.read(vault.getFileByPath(converted.mainFilePath))) === 'Keep my text', 'Conversion added an automatic cover');
    toggle(false);
    const remove = [...cover(first).querySelectorAll('button')].find(b => b.textContent === plugin.t('cover.remove'));
    remove.click();
    await wait(() => !value(manual) && !cover(first).querySelector('img'), 'Removal failed');
    check(getComputedStyle(cover(first).closest('.cm-scroller')).paddingTop === originalPadding, 'Removing the cover did not restore the note padding');
    check(vault.getFolderByPath(manual.parent.path + '/assets').children.length === 2, 'Removal deleted local images');
    // Existing coverless notes offer both actions immediately in every open pane.
    await second.openFile(manual);
    await changeMode(second, 'preview');
    const panes = [first, second];
    await wait(() => panes.every(leaf => button(leaf, 'cover.add')), 'Missing local action on existing note');
    check(panes.every(leaf => button(leaf, 'cover.addNetwork')), 'Manual network action missing with automatic covers off');
    const before = await vault.read(manual);
    toggle(true);
    await wait(() => panes.every(leaf => button(leaf, 'cover.addNetwork') && button(leaf, 'cover.add')), 'Open headers did not reflect opt-in');
    check(await vault.read(manual) === before, 'Opt-in modified an existing note before a click');
    toggle(false);
    check(panes.every(leaf => button(leaf, 'cover.addNetwork') && button(leaf, 'cover.add')), 'Turning off automatic covers hid manual actions');
    let lateFirstSearch, expireLookup;
    beforeResponse = () => new Promise(resolve => { lateFirstSearch = resolve; });
    const setTimer = window.setTimeout;
    try {
      window.setTimeout = (fn, delay, ...args) => {
        if (delay === 30000) expireLookup = fn;
        return setTimer(fn, delay, ...args);
      };
      button(second, 'cover.addNetwork').click();
    } finally { window.setTimeout = setTimer; }
    check(expireLookup && lateFirstSearch, 'First selection did not set a search deadline');
    expireLookup();
    await networkDone;
    check(await vault.read(manual) === before && [...document.querySelectorAll('.notice')].some(n => n.textContent.includes(plugin.t('cover.searchFailed'))),
      'First lookup timeout changed the note or gave no feedback');
    beforeResponse = async () => {};
    button(second, 'cover.addNetwork').click();
    await wait(() => value(manual)?.startsWith('https://upload.wikimedia.org/') &&
      panes.every(leaf => preview(leaf, value(manual)) && !button(leaf, 'cover.addNetwork')),
      'Manual network cover did not appear in both panes');
    const chosen = value(manual);
    candidates = ['Late'];
    lateFirstSearch();
    await new Promise(resolve => setTimeout(resolve, 0));
    check(value(manual) === chosen && (await vault.read(manual)).includes(chosen), 'Expired first lookup overwrote the retry');
    candidates = ['Mountains', 'Lake'];
    check(metadataCache.getFileCache(manual).frontmatter.author === 'River' && (await vault.read(manual)).includes('Field notes'), 'Manual network cover damaged existing content');
    check(vault.getFolderByPath(manual.parent.path + '/assets').children.length === 2, 'Manual network cover created an attachment');
    toggle(false);
    await second.openFile(vault.getFileByPath('Standalone.md'));
    await second.openFile(manual);
    await wait(() => preview(second, chosen), 'Manual network cover did not persist after reopening');
    const menuItem = key => [...document.querySelectorAll('.menu-item')].find(item => item.textContent.trim() === plugin.t(key));
    const openChangeMenu = async () => {
      button(second, 'cover.change').click();
      await wait(() => menuItem('cover.chooseLocal'), 'Change cover menu did not open');
    };
    await openChangeMenu();
    check(menuItem('cover.shuffle'), 'Manual replacement missing with automatic covers off');
    menuItem('cover.chooseLocal').click();
    await wait(() => galleryTiles().length === 2, 'Change menu did not show bundle thumbnails');
    const galleryDevice = [...document.querySelectorAll('.documents-bundle-gallery-actions button')].find(b => b.textContent === plugin.t('cover.device'));
    cover(second).querySelector('input[type=file]').addEventListener('click', event => { event.preventDefault(); deviceClicks++; }, { once: true });
    galleryDevice.click();
    check(deviceClicks === 2 && value(manual) === chosen, 'Canceling device selection changed the cover');
    await openChangeMenu();
    beforeResponse = async () => { throw Error('offline'); };
    menuItem('cover.shuffle').click();
    const failures = () => [...document.querySelectorAll('.notice')].filter(n => n.textContent.includes(plugin.t('cover.replaceFailed')));
    await wait(() => failures().length, 'Failed search gave no feedback');
    check(value(manual) === chosen, 'Failed search replaced a cover');
    beforeResponse = async () => {};
    candidates = ['Lake-ready'];
    await openChangeMenu();
    menuItem('cover.shuffle').click();
    await wait(() => value(manual)?.endsWith('/Lake-ready.jpg') && panes.every(leaf => cover(leaf)?.querySelector('img')?.naturalWidth === 2),
      'Replacement was not a displayable photo in both panes');

    const originalImage = cover(second).querySelector('img');
    const originalText = await vault.read(manual);
    const previousFailures = failures();
    candidates = ['Missing'];
    await openChangeMenu();
    menuItem('cover.shuffle').click();
    await wait(() => failures().some(n => !previousFailures.includes(n)), 'A missing image gave no replacement failure notice');
    check(cover(second).querySelector('img') === originalImage && originalImage.naturalWidth === 2 &&
      await vault.read(manual) === originalText, 'A missing replacement disturbed the displayed photo or the note');

    await vault.createFolder(manual.parent.path + '/assets/trips');
    await vault.createBinary(manual.parent.path + '/assets/trips/' + filename, bytes.buffer);
    candidates = ['Forest-ready'];
    let finishSearch;
    beforeResponse = () => new Promise(resolve => { finishSearch = resolve; });
    await openChangeMenu();
    menuItem('cover.shuffle').click();
    await wait(() => finishSearch, 'Replacement lookup did not start');
    check(cover(second).querySelector('img') === originalImage && await vault.read(manual) === originalText,
      'The old cover did not stay in place while waiting');
    await openChangeMenu();
    menuItem('cover.chooseLocal').click();
    await wait(() => galleryTiles().length === 3, 'Nested bundle image was missing');
    galleryTiles().find(tile => tile.textContent === 'trips/' + filename).click();
    await wait(() => value(manual) === './assets/trips/' + filename && cover(second).querySelector('img')?.naturalWidth === 1, 'Nested image was not reused');
    finishSearch();
    await networkDone;
    check(value(manual) === './assets/trips/' + filename && (await vault.read(manual)).includes('./assets/trips/' + filename),
      'Late network selection overwrote a newer local cover');

    const external = await vault.createBinary('Cover checks/' + filename, bytes.buffer);
    await openChangeMenu();
    menuItem('cover.import').click();
    await wait(() => document.querySelector('.prompt-input'), 'Explicit vault import did not open search');
    const search = document.querySelector('.prompt-input');
    search.value = external.path;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const result = () => [...document.querySelectorAll('.suggestion-item')].find(el => el.textContent === external.path);
    await wait(result, 'Could not find external photo by path');
    result().click();
    await wait(() => value(manual) === './assets/山 100%-2.png' && cover(second).querySelector('img')?.naturalWidth === 1, 'Vault import did not copy the selected image');
    check(vault.getFileByPath(external.path) === external && metadataCache.getFileCache(manual).frontmatter.author === 'River', 'Import damaged source or note metadata');

    // A device import started in one pane must yield to a remove or a pick in another.
    const importPane = plugin.covers.panes.get(first.view);
    const setLocalCover = importPane.setLocalCover.bind(importPane);
    let importDone;
    importPane.setLocalCover = (...args) => importDone = setLocalCover(...args);
    const readFile = File.prototype.arrayBuffer;
    let finishRead;
    File.prototype.arrayBuffer = function () {
      if (this.name === 'slow.png') return new Promise(resolve => { finishRead = () => resolve(bytes.buffer); });
      return readFile.call(this);
    };
    const slowImport = () => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'slow.png', { type: 'image/png' }));
      const input = cover(first).querySelector('input[type=file]');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
    };
    const assetFolder = manual.parent.path + '/assets';
    try {
      slowImport();
      await wait(() => finishRead, 'Device import did not start');
      button(second, 'cover.remove').click();
      await wait(() => !value(manual), 'Cover removal failed during import');
      finishRead();
      await importDone;
      check(!value(manual) && !(await vault.read(manual)).includes('bundle-cover'), 'Slow import undid cover removal');
      slowImport();
      button(second, 'cover.add').click();
      await wait(() => galleryTiles().length, 'No bundle gallery during slow import');
      galleryTiles().find(tile => tile.textContent === 'trips/' + filename).click();
      await wait(() => value(manual) === './assets/trips/' + filename, 'Newer local selection did not take effect');
      finishRead();
      await importDone;
      check((await vault.read(manual)).includes('./assets/trips/' + filename) && !vault.getFileByPath(assetFolder + '/slow.png'),
        'Canceled device import wrote an asset or overwrote a newer pick');
    } finally { File.prototype.arrayBuffer = readFile; }

    const standalone = vault.getFileByPath('Standalone.md');
    await first.openFile(standalone);
    await second.openFile(standalone);
    const selected = vault.getFileByPath(assetFolder + '/trips/' + filename);
    await app.fileManager.renameFile(selected, assetFolder + '/trips/River #1.png');
    await app.fileManager.renameFile(selected.parent, assetFolder + '/Trips renamed');
    const renamedValue = './assets/Trips renamed/River #1.png';
    await wait(() => value(manual) === renamedValue, 'Closed note lost a cover after consecutive image and folder renames');
    check((await vault.read(manual)).includes('Field notes') && metadataCache.getFileCache(manual).frontmatter.author === 'River', 'Asset rename damaged the note');
    await second.openFile(manual);
    await wait(() => cover(second)?.querySelector('img')?.naturalWidth === 1, 'Renamed cover did not display after reopening');
    return { manual: manual.path, remote: network.path, readingAndLivePreview: true, testedOfflineFailure: true, manualNetworkCover: true };
  })()`);
}

async function verifySavingAndDisablingCovers(client: DevToolsClient, original: string): Promise<void> {
  await evaluate(client, `(async () => {
    const plugin = app.plugins.plugins['documents-bundle'];
    const { vault, workspace, metadataCache } = app;
    const check = (ok, detail) => { if (!ok) throw Error(detail); };
    const wait = async (fn, detail) => {
      for (let i = 0; i < 120; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); } throw Error(detail);
    };
    const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Save-ready.jpg';
    await vault.createFolder('Download example');
    const note = await vault.create('Download example/Download example.md', '---\\nbundle-cover: ' + url + '\\n---\\nText');
    const [a, b] = workspace.getLeavesOfType('markdown');
    for (const leaf of [a, b]) await leaf.openFile(note);
    const header = leaf => leaf.view.contentEl.querySelector('.documents-bundle-cover');
    const save = leaf => header(leaf)?.querySelector('.documents-bundle-save-local');
    const value = () => metadataCache.getFileCache(note)?.frontmatter?.['bundle-cover'];
    await wait(() => save(a) && save(b), 'Missing save action in split panes');
    save(a).click();
    check(save(a).disabled && save(b).disabled && save(b).textContent === plugin.t('cover.downloading'), 'Saving did not lock both panes');
    save(b).click();
    await wait(() => save(a)?.disabled && save(a).textContent.includes('49%') && save(b)?.textContent === save(a).textContent, 'Split panes did not show byte progress');
    await wait(() => value() === './assets/cover.jpg', 'Original was not saved');
    const bytes = new Uint8Array(await vault.readBinary(vault.getFileByPath('Download example/assets/cover.jpg')));
    check(btoa(String.fromCharCode(...bytes)) === ${JSON.stringify(original)}, 'Saved bytes differ from original response');
    check(vault.getFolderByPath('Download example/assets').children.length === 1, 'Duplicate saved originals');

    plugin.settings.autoNetworkCover = true;
    await plugin.saveSettings();
    let finish;
    plugin.covers.queryCommons = () => new Promise(resolve => { finish = resolve; });
    const selection = plugin.covers.setNetworkCover(note, value(), a.view, true);
    const toggle = () => {
      app.setting.open(); app.setting.openTabById('documents-bundle');
      const el = app.setting.activeTab.containerEl;
      const parent = [...el.querySelectorAll('.setting-item')].find(item => item.querySelector('.setting-item-name')?.textContent === plugin.t('settings.enableCovers.name'));
      parent.querySelector('.checkbox-container').click();
      check(el.querySelector('.documents-bundle-cover-source').closest('.setting-item').getClientRects().length === (plugin.settings.enableCovers ? 1 : 0), 'Incorrect auto setting visibility');
      app.setting.close();
    };
    toggle();
    check(!plugin.covers && !header(a) && !header(b), 'Master switch did not detach covers in all panes');
    await plugin.createBundleAndRename('Cover checks');
    const empty = workspace.getActiveFile();
    check(!header(workspace.getLeaf(false)) && (await vault.read(empty)) === '', 'Disabled creation exposed cover controls or metadata');
    toggle();
    finish({query:{pages:[]}}); await selection;
    await wait(() => document.querySelector('.documents-bundle-cover img'), 'Existing cover did not return');
    check(value() === './assets/cover.jpg' && plugin.settings.autoNetworkCover && (await vault.read(empty)) === '', 'Toggling lost original or auto preference');
    plugin.settings.autoNetworkCover = false;
    await plugin.saveSettings();
  })()`);
}

async function verifyMobileCovers(client: DevToolsClient): Promise<void> {
  await client.send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 1, mobile: true });
  await client.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await evaluate(client, "setTimeout(() => app.emulateMobile(true), 0); true");
  await sleep(1200);
  await waitForPluginLoad(client);
  await client.send("Page.bringToFront");
  await evaluate(client, "new Promise(resolve => app.workspace.onLayoutReady(resolve))");

  const point = await evaluate(client, `(async () => {
    const plugin = app.plugins.plugins['documents-bundle'], t = k => plugin.t(k);
    const { workspace, vault } = app;
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const wait = async (fn, label) => {
      for (let i = 0; i < 120; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); }
      throw Error(label);
    };
    check(document.body.classList.contains('is-mobile'), 'Obsidian mobile layout was not enabled');
    plugin.settings.autoNetworkCover = false;
    let queries = 0;
    const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Mobile-ready.jpg';
    plugin.covers.queryCommons = async () => {
      queries++; return {query:{pages:[{imageinfo:[{url, width:3000, height:1800, size:1000000, mime:'image/jpeg',
        extmetadata:{LicenseShortName:{value:'CC0'}}}]}]}};
    };
    await vault.createFolder('Mobile example/assets');
    const note = await vault.create('Mobile example/Mobile example.md', 'A long paragraph for scrolling.\\n\\n'.repeat(140));
    const leaf = workspace.getLeaf(false);
    await leaf.openFile(note);
    const st = leaf.getViewState();
    await leaf.setViewState({...st, state:{...st.state,mode:'preview'}});
    const header = () => leaf.view.contentEl.querySelector('.documents-bundle-cover');
    const visibleButtons = () => [...header().querySelectorAll('button')].filter(b => b.offsetHeight && getComputedStyle(b).visibility !== 'hidden');
    const sheet = () => document.querySelector('.documents-bundle-sheet');
    const row = key => [...sheet().querySelectorAll('.documents-bundle-sheet-row')].find(b => b.textContent.startsWith(t(key)));
    await wait(() => header()?.querySelector('.documents-bundle-add-cover'), 'No mobile add cover control');
    const add = header().querySelector('.documents-bundle-add-cover');
    check(visibleButtons().length === 1 && add.offsetHeight >= 44, 'Empty mobile header should have one tappable button');
    add.click();
    await wait(sheet, 'Add cover sheet did not open');
    check(!row('cover.gallery') && row('cover.device') && row('cover.import') && row('cover.random')?.textContent.includes('Wikimedia Commons') &&
      !row('cover.remove') && !row('cover.saveLocal') && queries === 0, 'Incorrect empty sheet actions or unsolicited search');
    row('cover.random').click();
    await wait(() => header()?.querySelector('img')?.naturalWidth === 2, 'Manual mobile search failed with the setting disabled');
    check(queries === 1 && visibleButtons().length === 1 && visibleButtons()[0].matches('.documents-bundle-cover-tap') &&
      !header().querySelector('a'), 'Persistent mobile toolbar or source link covered the image');
    const menuItem = () => [...document.querySelectorAll('.menu-item')].find(item => item.textContent.trim() === t('cover.edit'));
    leaf.view.moreOptionsButtonEl.click();
    await wait(menuItem, 'Missing edit cover in the page menu');
    menuItem().click();
    await wait(sheet, 'Page menu did not open the cover sheet');
    check(row('cover.saveLocal') && row('cover.source')?.href.endsWith('/File:Mobile-ready.jpg') && row('cover.remove'), 'Missing remote-cover actions');
    await wait(() => Math.abs(sheet().getBoundingClientRect().bottom - window.innerHeight) < 3, 'Cover sheet did not open at the bottom');
    sheet().querySelector('.modal-close-button, .modal-header-button').click();
    await wait(() => !sheet(), 'Sheet did not close');
    const r = header().querySelector('.documents-bundle-cover-tap').getBoundingClientRect();
    return {x: r.left + r.width/2, y: r.top + r.height*0.8};
  })()`);
  const touch = (type: string, dy: number) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ x: point.x, y: point.y + dy }]
  });
  await touch("touchStart", 0);
  for (const dy of [-14, -32, -56, -81, -108]) { await touch("touchMove", dy); await sleep(45); }
  await touch("touchEnd", -108);
  await sleep(280);
  assert(await evaluate(client, `(() => {
    const el=app.workspace.getLeaf(false).view.contentEl.querySelector('.markdown-preview-view');
    const passed=el.scrollTop>0 && !document.querySelector('.documents-bundle-sheet');
    el.scrollTop=0; return passed;
  })()`), "Swiping on a cover should scroll the note without opening a sheet");
  await sleep(150);
  await touch("touchStart", 0);
  await touch("touchEnd", 0);
  await sleep(250);
  await evaluate(client, `(async () => {
    const p=app.plugins.plugins['documents-bundle'], leaf=app.workspace.getLeaf(false), note=leaf.view.file;
    const header=()=>leaf.view.contentEl.querySelector('.documents-bundle-touch');
    const sheet=()=>document.querySelector('.documents-bundle-sheet');
    const row=key=>[...sheet().querySelectorAll('.documents-bundle-sheet-row')].find(b=>b.textContent===p.t(key));
    const wait=async(fn,msg)=>{for(let i=0;i<120;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(msg);};
    if (!sheet()) throw Error('Tapping the photo did not open the sheet');
    const input=sheet().querySelector('input[type=file]');
    let deviceClicked=false;
    input.addEventListener('click', e=>{ e.preventDefault(); deviceClicked=true; }, {once:true});
    row('cover.device').click();
    if (!deviceClicked) throw Error('The device action did not open the file picker');
    const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), c=>c.charCodeAt(0));
    const transfer=new DataTransfer(); transfer.items.add(new File([bytes],'Phone.png',{type:'image/png'}));
    input.files=transfer.files; input.dispatchEvent(new Event('change'));
    await wait(()=>!sheet() && header().querySelector('img')?.naturalWidth===1,'Phone import did not finish and dismiss the sheet');
    header().querySelector('.documents-bundle-cover-tap').click();
    await wait(sheet,'Local sheet did not reopen');
    if (row('cover.source') || row('cover.saveLocal') || !row('cover.gallery')) throw Error('Incorrect local-cover actions');
    row('cover.gallery').click();
    await wait(()=>!sheet() && document.querySelector('.documents-bundle-gallery-tile'),'Bundle gallery did not open');
    document.querySelector('.documents-bundle-gallery-tile').click();
    await app.fileManager.processFrontMatter(note,fm=>{fm['bundle-cover']='https://upload.wikimedia.org/wikipedia/commons/a/ab/Missing.jpg';});
    await wait(()=>header().classList.contains('cover-failed'),'Missing cover had no error state');
    const retry=header().querySelector('.documents-bundle-cover-actions button');
    if (!retry.offsetHeight || retry.textContent!==p.t('cover.retry')) throw Error('Missing direct retry');
    header().querySelector('.documents-bundle-cover-tap').click(); await wait(sheet,'Failed cover could not be edited');
    row('cover.remove').click();
    await wait(()=>header().querySelector('.documents-bundle-add-cover'),'Cover removal did not restore add button');
    if (!app.vault.getFileByPath('Mobile example/assets/Phone.png')) throw Error('Removing mobile cover deleted the source file');
    const state=leaf.getViewState(); await leaf.setViewState({...state,state:{...state.state,mode:'source',source:false}});
    await wait(()=>!sheet() && leaf.view.contentEl.querySelector('.is-live-preview .documents-bundle-add-cover'), 'No add button in mobile Live Preview');
    header().querySelector('.documents-bundle-add-cover').click();
    await wait(()=>sheet() && row('cover.gallery'),'No sources in mobile Live Preview');
    const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Cancel-ready.jpg';
    await app.fileManager.processFrontMatter(note, fm=>{fm['bundle-cover']=url;});
    await wait(()=>!sheet() && header()?.querySelector('img')?.naturalWidth===2,'Preview did not load');
    header().querySelector('.documents-bundle-cover-tap').click();
    row('cover.saveLocal').click();
    await wait(()=>sheet()?.querySelector('button.is-separated:disabled')?.textContent.includes('%'),'Mobile saving did not show byte progress');
    sheet().querySelector('.modal-close-button, .modal-header-button').click();
    await wait(()=>!sheet(), 'Saving prevented closing the sheet');
    header().querySelector('.documents-bundle-cover-tap').click();
    await wait(()=>sheet()?.querySelector('button.is-separated:disabled')?.textContent.includes('%'),'Missing mobile download progress or duplicate download allowed');
    p.settings.enableCovers=false;
    await p.saveSettings();
    await wait(()=>!sheet() && !header(),'Master switch left mobile controls visible');
    leaf.view.moreOptionsButtonEl.click();
    await wait(()=>document.querySelector('.menu-item'),'Page menu missing');
    if ([...document.querySelectorAll('.menu-item')].some(el=>[p.t('cover.edit'),p.t('cover.addCover')].includes(el.textContent.trim()))) throw Error('Disabled mobile cover action in menu');
    if (app.metadataCache.getFileCache(note)?.frontmatter?.['bundle-cover']!==url ||
      app.vault.getFolderByPath('Mobile example/assets').children.length!==1) throw Error('Canceled download changed the note or assets');
  })()`);
}

async function verifyCrossBundlePaste(client: DevToolsClient): Promise<void> {
  await evaluate(client, `(async () => {
    const { vault, workspace, metadataCache } = app;
    const plugin = app.plugins.plugins['documents-bundle'];
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const wait = async (condition, message) => {
      for (let i = 0; i < 120; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error(message);
    };
    const text = 'Caption ![first](./assets/photo%20one.png "title") and ![[./assets/photo one.png|200]].';
    const imported = text.replaceAll('photo%20one.png', 'photo%20one-1.png').replaceAll('photo one.png', 'photo one-1.png');
    await vault.createFolder('Clipboard A/assets');
    await vault.createFolder('Clipboard B/assets');
    const source = await vault.create('Clipboard A/Clipboard A.md', text);
    const dest = await vault.create('Clipboard B/Clipboard B.md', 'Before');
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const different = png.slice().reverse();
    const original = await vault.createBinary('Clipboard A/assets/photo one.png', png.buffer);
    const other = await vault.createBinary('Clipboard B/assets/photo one.png', different.buffer);
    const leaf = workspace.getLeaf('tab');
    await leaf.openFile(source);
    const editorOf = () => leaf.view.editor;
    const cm = () => leaf.view.contentEl.querySelector('.markdown-source-view .cm-content');
    const copy = (target, data) => target.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
    const paste = (data) => cm().dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    editorOf().focus();
    editorOf().setSelection({line: 0, ch: 0}, {line: 0, ch: text.length});
    const data = new DataTransfer();
    copy(cm(), data);
    check(data.getData('text/plain') === text && data.getData('application/x-obsidian-document-bundle'), 'Editor copy lost text or source identity: ' + data.types);
    await leaf.openFile(dest);
    editorOf().focus();
    editorOf().setCursor({line: 0, ch: 6});
    paste(data);
    await wait(() => editorOf().getValue() === 'Before' + imported, 'Cross-bundle paste lost formatting or used the wrong same-name image: ' + editorOf().getValue());
    editorOf().undo();
    check(editorOf().getValue() === 'Before', 'Undo should remove the entire paragraph');
    editorOf().redo();
    paste(data);
    await wait(() => editorOf().getValue() === 'Before' + imported + imported, 'Repeated paste lost content');
    const copied = vault.getFileByPath('Clipboard B/assets/photo one-1.png');
    check(copied && vault.getFolderByPath('Clipboard B/assets').children.length === 2, 'Expected one new physical image after two pastes');
    for (const [file, bytes] of [[original,String(png)],[other,String(different)],[copied,String(png)]]) {
      check(String(new Uint8Array(await vault.readBinary(file))) === bytes, 'Wrong image bytes for ' + file.path);
    }
    await leaf.view.save();
    await new Promise(resolve => metadataCache.onCleanCache(resolve));
    const refs = metadataCache.getFileCache(dest).embeds;
    check(refs.length === 4 && refs.every(ref => metadataCache.getFirstLinkpathDest(ref.link,dest.path) === copied), 'Obsidian failed to resolve the rewritten image links');
    // A browser that retains only standard clipboard formats can still identify our copy.
    const standard = new DataTransfer();
    for (const type of ['text/plain','text/html']) standard.setData(type, data.getData(type));
    editorOf().setValue('');
    paste(standard);
    await wait(() => editorOf().getValue() === imported, 'Standard HTML clipboard fallback lost the image');

    // Paste without formatting (Cmd+Shift+V) or clipboard managers that strip custom MIME and HTML still copy editor images.
    const plainOnly = new DataTransfer();
    plainOnly.setData('text/plain', data.getData('text/plain'));
    editorOf().setValue('');
    paste(plainOnly);
    await wait(() => editorOf().getValue() === imported, 'Plain-text-only paste lost the image');

    // The original insert position survives caret movement and an unrelated edit while copying.
    let resumeRead;
    const readBinary = vault.readBinary;
    vault.readBinary = async function(file) {
      if (file === original) await new Promise(resolve => { resumeRead = resolve; });
      return readBinary.call(this, file);
    };
    try {
      editorOf().setValue('abcd');
      editorOf().setCursor({line:0, ch:2});
      paste(data);
      await wait(() => resumeRead, 'The paste never started reading the source');
      editorOf().setCursor({line:0, ch:0});
      editorOf().replaceSelection('x');
      resumeRead();
      await wait(() => editorOf().getValue() === 'xab' + imported + 'cd', 'Async paste used the new caret position');
      check(editorOf().getCursor().ch === 1, 'Async paste moved the caret away from the later edit');
    } finally { vault.readBinary = readBinary; }

    // A failed copy pastes the original paragraph with working links back to its source.
    vault.readBinary = function(file) {
      if (file === original) throw Error('Simulated read error');
      return readBinary.call(this, file);
    };
    try {
      editorOf().setValue('');
      paste(data);
      await wait(() => editorOf().getValue().includes('../Clipboard%20A/assets/photo%20one.png'), 'Copy failure lost the paragraph or broke its image');
      check(editorOf().getValue().includes('![[../Clipboard A/assets/photo one.png|200]]'), 'Wiki fallback lost image size or source path');
    } finally { vault.readBinary = readBinary; }

    // Close the destination while creating its first image. No text should land in the next note.
    await vault.createFolder('Clipboard C');
    const abandoned = await vault.create('Clipboard C/Clipboard C.md', 'Original text');
    await leaf.openFile(abandoned);
    const createBinary = vault.createBinary;
    let finishCreate;
    vault.createBinary = async function(path, bytes) {
      if (path.startsWith('Clipboard C/')) await new Promise(resolve => { finishCreate = resolve; });
      return createBinary.call(this, path, bytes);
    };
    try {
      paste(data);
      await wait(() => finishCreate, 'The pending paste did not start');
      await leaf.openFile(source);
      finishCreate();
      await leaf.openFile(dest);
      editorOf().setValue('');
      paste(data);
      await wait(() => editorOf().getValue() === imported, 'Next paste after closing the note did not finish');
      check((await vault.read(abandoned)) === 'Original text' && (await vault.read(source)) === text, 'Closing the destination changed a different document');
      check(!vault.getFileByPath('Clipboard C/assets/photo one.png'), 'Canceled paste left a new image behind');
    } finally { vault.createBinary = createBinary; }
    plugin.settings.handleBundleAttachments = false;
    try {
      const disabled = new ClipboardEvent('paste', {cancelable:true,clipboardData:data});
      workspace.trigger('editor-paste', disabled, editorOf(), leaf.view);
      check(!disabled.defaultPrevented, 'Disabled setting intercepted a snippet');
    } finally { plugin.settings.handleBundleAttachments = true; }

    // Cut uses the editor selection before native deletion. Leave the source open for undo.
    const retained = 'Another reference: ![[./assets/photo one.png]].';
    const beforeCut = retained + '\\n' + text + '\\nTail';
    await vault.createFolder('Cut source/assets');
    const cutOriginal = await vault.createBinary('Cut source/assets/photo one.png', png.buffer);
    const cutSource = await vault.create('Cut source/Cut source.md', beforeCut);
    await leaf.openFile(cutSource);
    editorOf().focus();
    editorOf().setSelection({line:1, ch:0}, {line:1, ch:text.length});
    const cut = new DataTransfer();
    cm().dispatchEvent(new ClipboardEvent('cut', {bubbles:true, cancelable:true, clipboardData:cut}));
    check(editorOf().getValue() === retained + '\\n\\nTail', 'Cut did not remove exactly the selected text');
    check(cut.getData('text/plain') === text && cut.getData('application/x-obsidian-document-bundle'), 'Cut lost the source of its images');
    check(vault.getFileByPath(cutOriginal.path) === cutOriginal, 'Cut removed an image still used by the source');

    await vault.createFolder('Cut target');
    const cutTarget = await vault.create('Cut target/Cut target.md', '');
    const cutLeaf = workspace.getLeaf('tab');
    await cutLeaf.openFile(cutTarget);
    cutLeaf.view.editor.focus();
    cutLeaf.view.contentEl.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste', {bubbles:true, cancelable:true, clipboardData:cut}));
    await wait(() => cutLeaf.view.editor.getValue() === text, 'The cut paragraph did not paste correctly');
    const cutImage = vault.getFileByPath('Cut target/assets/photo one.png');
    check(cutImage && String(new Uint8Array(await vault.readBinary(cutImage))) === String(png), 'Cut and paste did not create an independent image');
    await cutLeaf.view.save();
    await new Promise(resolve => metadataCache.onCleanCache(resolve));
    const cutRefs = metadataCache.getFileCache(cutTarget).embeds;
    check(cutRefs.length === 2 && cutRefs.every(ref => metadataCache.getFirstLinkpathDest(ref.link, cutTarget.path) === cutImage), 'Cut image links resolved outside the destination');

    await workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, {focus:true});
    editorOf().undo();
    check(editorOf().getValue() === beforeCut && vault.getFileByPath(cutOriginal.path) === cutOriginal, 'Undoing a cut did not restore the source paragraph and image');
    cutLeaf.detach();

    // Cut when source has no remaining references removes the source file on paste, while allowing repeat & paste-back.
    await vault.createFolder('Cut empty source/assets');
    await vault.createFolder('Cut empty target');
    await vault.createFolder('Cut empty target 2');
    await vault.createBinary('Cut empty source/assets/cutonly.png', png.buffer);
    const cutEmptySource = await vault.create('Cut empty source/Cut empty source.md', '![only](./assets/cutonly.png)');
    const cutEmptyTarget = await vault.create('Cut empty target/Cut empty target.md', '');
    const cutEmptyTarget2 = await vault.create('Cut empty target 2/Cut empty target 2.md', '');
    await leaf.openFile(cutEmptySource);
    editorOf().focus();
    editorOf().setSelection({line:0, ch:0}, {line:0, ch:29});
    const cutEmptyData = new DataTransfer();
    cm().dispatchEvent(new ClipboardEvent('cut', {bubbles:true, cancelable:true, clipboardData:cutEmptyData}));
    await leaf.openFile(cutEmptyTarget);
    editorOf().focus();
    paste(cutEmptyData);
    await wait(() => vault.getFileByPath('Cut empty target/assets/cutonly.png') && !vault.getFileByPath('Cut empty source/assets/cutonly.png'), 'Cut did not move unreferenced source image');
    await leaf.openFile(cutEmptyTarget2);
    editorOf().focus();
    paste(cutEmptyData);
    await wait(() => vault.getFileByPath('Cut empty target 2/assets/cutonly.png'), 'Second paste of moved cut snippet failed');
    check(vault.getFileByPath('Cut empty target/assets/cutonly.png'), 'Second paste disturbed first target image');
    await leaf.openFile(cutEmptySource);
    editorOf().focus();
    paste(cutEmptyData);
    await wait(() => vault.getFileByPath('Cut empty source/assets/cutonly.png') && editorOf().getValue().includes('./assets/cutonly.png'), 'Pasting cut snippet back into source failed');

    // Cut preserves source file when referenced as bundle-cover frontmatter.
    await vault.createFolder('Cut cover source/assets');
    await vault.createBinary('Cut cover source/assets/coverkeep.png', png.buffer);
    const cutCoverSource = await vault.create('Cut cover source/Cut cover source.md', '---\\nbundle-cover: ./assets/coverkeep.png\\n---\\n![cov](./assets/coverkeep.png)');
    await leaf.openFile(cutCoverSource);
    editorOf().focus();
    editorOf().setSelection({line:3, ch:0}, {line:3, ch:30});
    const cutCoverData = new DataTransfer();
    cm().dispatchEvent(new ClipboardEvent('cut', {bubbles:true, cancelable:true, clipboardData:cutCoverData}));
    await leaf.openFile(cutEmptyTarget);
    editorOf().focus();
    editorOf().setValue('');
    paste(cutCoverData);
    await wait(() => vault.getFileByPath('Cut empty target/assets/coverkeep.png'), 'Cut cover image did not copy to target');
    check(vault.getFileByPath('Cut cover source/assets/coverkeep.png'), 'Cut deleted an image still used as bundle-cover');

    // Cut preserves source file when referenced by another note in the vault.
    await vault.createFolder('Cut shared source/assets');
    await vault.createBinary('Cut shared source/assets/sharedkeep.png', png.buffer);
    const cutSharedSource = await vault.create('Cut shared source/Cut shared source.md', '![shared](./assets/sharedkeep.png)');
    await vault.create('Cut shared ref.md', '![[Cut shared source/assets/sharedkeep.png]]');
    await new Promise(resolve => metadataCache.onCleanCache(resolve));
    await leaf.openFile(cutSharedSource);
    editorOf().focus();
    editorOf().setSelection({line:0, ch:0}, {line:0, ch:34});
    const cutSharedData = new DataTransfer();
    cm().dispatchEvent(new ClipboardEvent('cut', {bubbles:true, cancelable:true, clipboardData:cutSharedData}));
    await leaf.openFile(cutEmptyTarget);
    editorOf().focus();
    editorOf().setValue('');
    paste(cutSharedData);
    await wait(() => vault.getFileByPath('Cut empty target/assets/sharedkeep.png'), 'Cut shared image did not copy to target');
    check(vault.getFileByPath('Cut shared source/assets/sharedkeep.png'), 'Cut deleted an image still referenced by another note');

    // Copying from a normal note invalidates any stale bundle snippet.
    await leaf.openFile(source);
    editorOf().focus();
    editorOf().setSelection({line: 0, ch: 0}, {line: 0, ch: text.length});
    const beforeNormalCopy = new DataTransfer();
    copy(cm(), beforeNormalCopy);
    await leaf.openFile(vault.getFileByPath('Standalone.md'));
    const origStandalone = editorOf().getValue();
    editorOf().focus();
    editorOf().setValue('Plain standalone text');
    editorOf().setSelection({line: 0, ch: 0}, {line: 0, ch: 21});
    copy(cm(), new DataTransfer());
    editorOf().setValue(origStandalone);
    await leaf.view.save();
    await leaf.openFile(dest);
    const staleTest = new DataTransfer();
    staleTest.setData('text/plain', beforeNormalCopy.getData('text/plain'));
    const staleEvent = new ClipboardEvent('paste', {cancelable:true, clipboardData:staleTest});
    workspace.trigger('editor-paste', staleEvent, editorOf(), leaf.view);
    check(!staleEvent.defaultPrevented, 'Copying from a normal note did not invalidate stale bundle snippet');

    await leaf.openFile(source);
    const state = leaf.getViewState();
    await leaf.setViewState({...state, state: {...state.state, mode:'preview'}});
    const sourceParagraph = () => [...leaf.view.contentEl.querySelectorAll('.markdown-preview-view p')]
      .find(p => p.textContent.startsWith('Caption') && p.querySelectorAll('.image-embed').length === 2);
    await wait(sourceParagraph, 'Reading view did not render the source paragraph with both images');
    const paragraph = sourceParagraph();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const rendered = new DataTransfer();
    copy(document.body, rendered);
    check(rendered.getData('application/x-obsidian-document-bundle'), 'Reading view did not tag the selected passage');
    await leaf.openFile(dest);
    await leaf.setViewState({...leaf.getViewState(), state: {...leaf.getViewState().state, mode:'source'}});
    editorOf().focus();
    editorOf().setValue('');
    paste(rendered);
    await wait(() => editorOf().getValue().includes('photo%20one-1.png'), 'Reading view copy lost its local image: ' + editorOf().getValue());
    check(editorOf().getValue().includes('Caption') && editorOf().getValue().includes('and'), 'Reading view copy lost surrounding text');
    await leaf.view.save();
    const pastedState = leaf.getViewState();
    await leaf.setViewState({...pastedState, state: {...pastedState.state, mode:'preview'}});
    await wait(() => {
      const images = [...leaf.view.contentEl.querySelectorAll('.markdown-preview-view p .image-embed img')];
      return images.length === 2 && images.every(img => img.complete && img.naturalWidth === 1);
    }, 'Copied images did not render in the destination');

    // Reading view selection strictly inside a single .image-embed still copies the local image.
    await leaf.openFile(source);
    await leaf.setViewState({...leaf.getViewState(), state: {...leaf.getViewState().state, mode:'preview'}});
    await wait(sourceParagraph, 'Reading view did not render source paragraph for single-embed selection');
    const singleEmbed = sourceParagraph().querySelector('.image-embed');
    const innerRange = document.createRange();
    innerRange.selectNodeContents(singleEmbed);
    selection.removeAllRanges();
    selection.addRange(innerRange);
    const singleRendered = new DataTransfer();
    copy(document.body, singleRendered);
    check(singleRendered.getData('application/x-obsidian-document-bundle'), 'Reading view single-embed selection was not tagged');
    await leaf.openFile(dest);
    await leaf.setViewState({...leaf.getViewState(), state: {...leaf.getViewState().state, mode:'source'}});
    editorOf().focus();
    editorOf().setValue('');
    paste(singleRendered);
    await wait(() => editorOf().getValue().includes('photo%20one-1.png') && !editorOf().getValue().includes('app://'), 'Reading view single-embed copy lost local image: ' + editorOf().getValue());

    // Unencoded spaces, HTML <img>, and non-image attachments (PDF) are also copied across bundles.
    await vault.createFolder('Clipboard Syntax/assets');
    await vault.createFolder('Clipboard Syntax Dest');
    await vault.createBinary('Clipboard Syntax/assets/photo one.png', png.buffer);
    await vault.createBinary('Clipboard Syntax/assets/brief.pdf', new TextEncoder().encode('%PDF-1.4').buffer);
    const syntaxText = 'Unencoded ![usp](./assets/photo one.png) html <img src="./assets/photo one.png" width="40"> pdf [brief](./assets/brief.pdf) ![[./assets/brief.pdf]]';
    const syntaxSource = await vault.create('Clipboard Syntax/Clipboard Syntax.md', syntaxText);
    const syntaxDest = await vault.create('Clipboard Syntax Dest/Clipboard Syntax Dest.md', '');
    await leaf.openFile(syntaxSource);
    editorOf().focus();
    editorOf().setSelection({line: 0, ch: 0}, {line: 0, ch: syntaxText.length});
    const syntaxData = new DataTransfer();
    copy(cm(), syntaxData);
    await leaf.openFile(syntaxDest);
    editorOf().focus();
    paste(syntaxData);
    await wait(() => editorOf().getValue().includes('./assets/brief.pdf') && editorOf().getValue().includes('./assets/photo%20one.png'), 'Mixed attachment syntax paste failed: ' + editorOf().getValue());
    check(vault.getFileByPath('Clipboard Syntax Dest/assets/photo one.png') && vault.getFileByPath('Clipboard Syntax Dest/assets/brief.pdf'), 'Missing copied image or PDF attachment');

    // Multi-cursor selection copy transfers images from every selected range.
    if (typeof editorOf().setSelections === 'function') {
      await vault.createFolder('Clipboard Multi/assets');
      await vault.createFolder('Clipboard Multi Dest');
      await vault.createBinary('Clipboard Multi/assets/a.png', png.buffer);
      await vault.createBinary('Clipboard Multi/assets/b.png', different.buffer);
      const multiSource = await vault.create('Clipboard Multi/Clipboard Multi.md', '![a](./assets/a.png)\\nmiddle\\n![b](./assets/b.png)');
      const multiDest = await vault.create('Clipboard Multi Dest/Clipboard Multi Dest.md', '');
      await leaf.openFile(multiSource);
      editorOf().focus();
      editorOf().setSelections([
        { anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 20 } },
        { anchor: { line: 2, ch: 0 }, head: { line: 2, ch: 20 } }
      ]);
      const multiData = new DataTransfer();
      copy(cm(), multiData);
      await leaf.openFile(multiDest);
      editorOf().focus();
      paste(multiData);
      await wait(() => editorOf().getValue() === '![a](./assets/a.png)\\n![b](./assets/b.png)', 'Multi-cursor copy failed: ' + editorOf().getValue());
      check(vault.getFileByPath('Clipboard Multi Dest/assets/a.png') && vault.getFileByPath('Clipboard Multi Dest/assets/b.png'), 'Multi-cursor copy missed an image');
    }

    leaf.detach();
  })()`);
}

async function verifyBundleRenameLinks(client: DevToolsClient): Promise<unknown> {
  return evaluate(client, `(async () => {
    const { vault, fileManager, metadataCache } = app;
    const root = 'Rename links';
    const old = root + '/Before';
    const image = 'assets/nested/same image.png';
    const portable = '![caption](./assets/nested/same%20image.png "title")';
    const noteText = '# Heading\\n\\n' + portable;
    const indexText = '[[' + old + '/Before#Heading|Alias]]\\n\\n[Image](' + old.replace(' ', '%20') + '/assets/nested/same%20image.png)';
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const indexed = () => new Promise(resolve => metadataCache.onCleanCache(resolve));
    await vault.createFolder(old + '/assets/nested');
    await vault.createFolder(root + '/Other');
    await vault.createBinary(root + '/Other/same image.png', new ArrayBuffer(1));
    const attachment = await vault.createBinary(old + '/' + image, new ArrayBuffer(2));
    const main = await vault.create(old + '/Before.md', noteText);
    const folder = main.parent;
    const index = await vault.create(root + '/Index.md', indexText);
    await indexed();
    check(!vault.getConfig('alwaysUpdateLinks'), 'This fixture must normally prompt to update links.');
    const checkIndex = () => {
      const embed = metadataCache.getFileCache(main).embeds[0];
      check(metadataCache.getFirstLinkpathDest(embed.link, main.path) === attachment, 'Embedded the wrong same-name attachment.');
      const refs = metadataCache.getFileCache(index).links;
      const targets = refs.map(ref => metadataCache.getFirstLinkpathDest(ref.link.split('#')[0], index.path));
      check(targets[0] === main && targets[1] === attachment, 'Index links resolved to the wrong files.');
      check(refs[0].original.includes('#Heading|Alias'), 'Lost heading or alias in backlink.');
    };
    checkIndex();
    let conflict;
    try {
      await fileManager.renameFile(main, old + '/Other.md');
    } catch (error) {
      conflict = error;
    }
    check(conflict && main.path === old + '/Before.md' && folder.path === old, 'Conflicting rename split the bundle.');
    for (const [entry, name] of [[main, 'From title'], [folder, 'From explorer']]) {
      const before = folder.path;
      const target = entry === main ? before + '/' + name + '.md' : root + '/' + name;
      let timeout;
      try {
        await Promise.race([
          fileManager.renameFile(entry, target),
          new Promise((_, reject) => {
            timeout = window.setTimeout(() => reject(Error('Bundle rename blocked: ' + document.querySelector('.modal')?.innerText)), 8000);
          })
        ]);
      } finally {
        window.clearTimeout(timeout);
      }
      await indexed();
      check(folder.path === root + '/' + name && main.path === folder.path + '/' + name + '.md', 'Bundle names diverged.');
      check(!await vault.adapter.exists(before), 'Original folder left on disk.');
      check(await vault.read(main) === noteText, 'Portable attachment link or surrounding markup changed.');
      check(attachment.path === folder.path + '/' + image, 'Attachment path changed.');
      checkIndex();
      check(!vault.getConfig('alwaysUpdateLinks'), 'Bundle rename changed global link settings.');
    }
    return { main: main.path, attachment: attachment.path };
  })()`);
}

async function verifyInlineWidgets(client: DevToolsClient): Promise<{
  disabledNative: boolean;
  readingRendered: boolean;
  readingResizedHeight: number;
  livePreviewRendered: boolean;
  livePreviewNoDuplicateEmbed: boolean;
  cursorRevealsRaw: boolean;
  sourceModeRaw: boolean;
  nonBundleIgnored: boolean;
  dropHtmlEmbedded: boolean;
  disabledCleanup: boolean;
}> {
  return evaluate(client, `(async () => {
    const { vault, workspace, plugins } = window.app;
    const plugin = plugins.plugins['documents-bundle'];
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const waitFor = async (fn, msg, ms = 6000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const res = fn();
        if (res) return res;
        await new Promise(r => setTimeout(r, 80));
      }
      throw Error(msg);
    };

    const htmlContent = "<!DOCTYPE html><html><head><title>Smoke Demo</title></head><body><div id='box' style='height:140px'>init</div><script>setTimeout(function(){document.getElementById('box').style.height='310px';},20);</script></body></html>";
    await vault.createFolder('Widget Check/assets');
    await vault.create('Widget Check/assets/demo.html', htmlContent);
    const md = '# Widget Check\\n\\n![Demo Widget](./assets/demo.html)\\n';
    const note = await vault.create('Widget Check/Widget Check.md', md);
    const nonBundle = await vault.create('Widget NonBundle.md', md);

    const readingLeaf = workspace.getLeaf('tab');
    await readingLeaf.openFile(note, { state: { mode: 'preview' } });

    // 1. Disabled by default -> zero widget iframes in Reading View
    await waitFor(
      () => readingLeaf.view.contentEl.querySelector('.internal-embed[src]'),
      'Disabled Reading View did not render native embed'
    );
    check(!readingLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'), 'Iframe mounted while disabled');

    // 2. Enable inline widgets live -> Reading View sandbox mounts and auto-resizes >= 300px
    plugin.settings.enableInlineWidgets = true;
    await plugin.saveSettings();

    const readingIframe = await waitFor(
      () => readingLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'),
      'Enabled Reading View embed did not mount iframe'
    );
    check(readingIframe.getAttribute('sandbox') === 'allow-scripts', 'Unexpected Reading sandbox attribute: ' + readingIframe.getAttribute('sandbox'));
    check(
      readingLeaf.view.contentEl.querySelector('.internal-embed[data-documents-bundle-widget="active"]') !== null,
      'Reading embed missing active attribute'
    );
    const readingResizedHeight = await waitFor(() => {
      const h = readingIframe.getBoundingClientRect().height;
      return h >= 300 ? Math.round(h) : 0;
    }, 'Reading widget iframe did not auto-resize');

    // 3. Live Preview -> mounts iframe when cursor is away from embed line, no duplicate native embed
    const editorLeaf = workspace.getLeaf('tab');
    await editorLeaf.openFile(note, { state: { mode: 'source', source: false } });
    const lpView = editorLeaf.view;
    await waitFor(() => lpView?.editor, 'Could not open note in Live Preview');
    lpView.editor.setCursor({ line: 0, ch: 0 });
    const lpIframe = await waitFor(
      () => lpView.contentEl.querySelector('.documents-bundle-widget-iframe'),
      'Live Preview embed did not mount iframe'
    );
    check(lpIframe.getAttribute('sandbox') === 'allow-scripts', 'Unexpected Live Preview sandbox attribute');
    await waitFor(() => lpIframe.getBoundingClientRect().height >= 300, 'Live Preview widget iframe did not auto-resize');

    const visibleNativeEmbeds = [...lpView.contentEl.querySelectorAll('.internal-embed.file-embed')]
      .filter((el) => !el.closest('.documents-bundle-widget-cm-host') && el.getBoundingClientRect().height > 0);
    const livePreviewNoDuplicateEmbed = visibleNativeEmbeds.length === 0;
    check(livePreviewNoDuplicateEmbed, 'Duplicate visible native embed rendered in Live Preview');

    // 4. Live Preview cursor on embed line -> collapses back to raw Markdown
    lpView.editor.setCursor({ line: 2, ch: 2 });
    await waitFor(
      () => !lpView.contentEl.querySelector('.documents-bundle-widget-iframe'),
      'Cursor on embed line did not reveal raw Markdown in Live Preview'
    );

    // Move cursor back away so Live Preview mounts again, then verify Source Mode
    lpView.editor.setCursor({ line: 0, ch: 0 });
    await waitFor(() => lpView.contentEl.querySelector('.documents-bundle-widget-iframe'), 'Live Preview did not re-mount after cursor left');

    // 5. Source Mode -> raw Markdown, zero iframes
    await editorLeaf.setViewState({ ...editorLeaf.getViewState(), state: { ...editorLeaf.getViewState().state, mode: 'source', source: true } });
    await waitFor(
      () => !editorLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'),
      'Source Mode still rendered widget iframe'
    );

    // Restore Live Preview for drop check later
    await editorLeaf.setViewState({ ...editorLeaf.getViewState(), state: { ...editorLeaf.getViewState().state, mode: 'source', source: false } });
    editorLeaf.view.editor.setCursor({ line: 0, ch: 0 });
    await waitFor(() => editorLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'), 'Failed to restore Live Preview');

    // 6. Non-bundle note in Reading View & Live Preview -> zero iframes, zero widget cards
    const nonBundleLeaf = workspace.getLeaf('tab');
    await nonBundleLeaf.openFile(nonBundle, { state: { mode: 'preview' } });
    await sleep(300);
    check(!nonBundleLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'), 'Non-bundle Reading View mounted iframe');
    check(!nonBundleLeaf.view.contentEl.querySelector('.documents-bundle-widget'), 'Non-bundle Reading View rendered widget card');

    await nonBundleLeaf.setViewState({ ...nonBundleLeaf.getViewState(), state: { ...nonBundleLeaf.getViewState().state, mode: 'source', source: false } });
    await sleep(250);
    check(!nonBundleLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe'), 'Non-bundle Live Preview mounted iframe');

    // 7. Drop .html into bundle while enabled -> inserts ![dropped](./assets/dropped.html)
    lpView.editor.setCursor({ line: 3, ch: 0 });
    const dropHtmlEvent = {
      dataTransfer: { files: [new File(['<!DOCTYPE html><body>Drop</body>'], 'dropped.html', { type: 'text/html' })] },
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }
    };
    workspace.trigger('editor-drop', dropHtmlEvent, lpView.editor, lpView);
    await waitFor(
      () => vault.getAbstractFileByPath('Widget Check/assets/dropped.html') !== null,
      'Dropped html file was not saved to bundle assets'
    );
    const dropHtmlEmbedded = lpView.editor.getValue().includes('![dropped](./assets/dropped.html)');
    check(dropHtmlEmbedded, 'Dropped html did not insert embed link: ' + lpView.editor.getValue());

    // 8. Disable again -> tears down iframes live in both Reading View and Live Preview
    plugin.settings.enableInlineWidgets = false;
    await plugin.saveSettings();
    await waitFor(
      () => !readingLeaf.view.contentEl.querySelector('.documents-bundle-widget-iframe')
        && !lpView.contentEl.querySelector('.documents-bundle-widget-iframe')
        && !readingLeaf.view.contentEl.querySelector('.internal-embed[data-documents-bundle-widget="active"]'),
      'Disabling inline widgets did not clean up Reading and Live Preview widgets'
    );

    readingLeaf.detach();
    editorLeaf.detach();
    nonBundleLeaf.detach();

    return {
      disabledNative: true,
      readingRendered: true,
      readingResizedHeight,
      livePreviewRendered: true,
      livePreviewNoDuplicateEmbed,
      cursorRevealsRaw: true,
      sourceModeRaw: true,
      nonBundleIgnored: true,
      dropHtmlEmbedded,
      disabledCleanup: true
    };
  })()`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function terminateTestObsidian(): Promise<void> {
  spawnSync("pkill", ["-f", `remote-debugging-port=${port}`], {
    stdio: "ignore"
  });
  spawnSync("pkill", ["-f", userDataDir], {
    stdio: "ignore"
  });
  await sleep(1500);
  await removeWithRetry(userDataDir);
}

async function removeWithRetry(path: string): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    try {
      await rm(path, { force: true, recursive: true });
      return;
    } catch (error) {
      if (index === 19) {
        throw error;
      }
      await sleep(250);
    }
  }
}
