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
    const bundleRenames = await verifyBundleRenameLinks(client);
    console.log(JSON.stringify({ ...result, bundleRenames }, null, 2));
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
    "--disable-gpu"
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
