const {
  app,
  BrowserWindow,
  WebContentsView,
  clipboard,
  safeStorage,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  protocol,
  session,
  shell,
} = require("electron");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { promisify } = require("node:util");
const { convertedDxfPath, isDwgPath } = require("./dwg-converter.cjs");
const { decodeDxfBuffer, encodeDxfTextForWrite } = require("./dxf-encoding.cjs");
const { createRecentFiles, MAX_HISTORY_BYTES } = require("./recent-files.cjs");
const { createPdfDesktop } = require("./pdf-desktop.cjs");
const { createPdfCodexOcr } = require("./pdf-codex-ocr.cjs");
const { createFileActions } = require("./file-actions.cjs");
const { createFileClipboard } = require("./file-clipboard.cjs");
const { preparePdfMerge, readMergeFile, savePdfMerge, MAX_FILES: MAX_MERGE_FILES } = require("./pdf-merge.cjs");
const { startFileClipboard } = require("./file-clipboard-transport.cjs");
const { createViewerWorkspaces, sectionForPath } = require("./viewer-workspace.cjs");
const { ensureNetworkThumbnailPolicy } = require("./network-thumbnail-policy.cjs");
const { decodePrcFile, fileContainsPrcMarker } = require("./nano-prc-bridge.cjs");
const { decodeU3dStream, detectEmbedded3dMarker } = require("./u3d-bridge.cjs");
const { inspectInstalledMacros, isMacroLockError, replaceInstalledMacros } = require("./macro-update-files.cjs");
const {
  MAX_INSTALLER_BYTES,
  MAX_MACRO_BYTES,
  UPDATE_PRODUCTS,
  isAllowedFinalDownloadUrl,
  latestReleaseApiUrl,
  macroReleasesApiUrl,
  productForKey,
  selectLatestMacroRelease,
  updateStatusForVersions,
  validateLatestRelease,
} = require("./update-center-utils.cjs");

const execFileAsync = promisify(execFile);

const APP_ID = "local.excelsis.view";
const APP_NAME = "ExcelsisView";
const APP_SCHEME = "excelsis";
const WINDOW_ICON_PROFILES = Object.freeze({
  launcher: Object.freeze({
    appId: APP_ID,
    label: "Launcher",
    png: "icon-dxf-256.png",
    ico: "icon-dxf.ico",
  }),
  dxf: Object.freeze({
    appId: `${APP_ID}.dxf`,
    label: "DXF",
    png: "icon-file-dxf-256.png",
    ico: "icon-file-dxf.ico",
  }),
  dwg: Object.freeze({
    appId: `${APP_ID}.dwg`,
    label: "DWG",
    png: "icon-file-dwg-256.png",
    ico: "icon-file-dwg.ico",
  }),
  pdf: Object.freeze({
    appId: `${APP_ID}.pdf`,
    label: "PDF",
    png: "icon-file-pdf-256.png",
    ico: "icon-file-pdf.ico",
  }),
});
const MAX_CAD_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_DXF_SAVE_BYTES = 512 * 1024 * 1024;
const MAX_PDF_INPUT_BYTES = 512 * 1024 * 1024;
const MAX_PDF_SAVE_BYTES = 512 * 1024 * 1024;
const TRUSTED_MODULES = Object.freeze([
  "launcher",
  "update-center",
  "dxf",
  "3dpdf",
  "batch-print",
  "batch-print-document",
  "pdf-merge",
]);
const MAX_BATCH_PRINT_FILES = 100;
// Explorer's Document verbs start one process per selected PDF. Collect such a
// burst until it has been quiet briefly, within a bounded total window.
const EXPLORER_BURST_IDLE_MS = 1200;
const EXPLORER_BURST_MAX_MS = 10000;
const MAX_UPDATE_API_BYTES = 2 * 1024 * 1024;
const BATCH_PRINT_SETTINGS_FILE = "BatchPrintSettings.json";
const SINGLE_PRINT_SETTINGS_FILE = "PdfPrintSettings.json";
const DEFAULT_BATCH_PRINT_SETTINGS = Object.freeze({
  deviceName: "",
  paperSize: "A4",
  orientation: "auto",
  margins: "minimum",
  scaleMode: "fit",
  customScale: 100,
  copies: 1,
  qualityDpi: 600,
  color: true,
  duplexMode: "simplex",
  pageRanges: "all",
});
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' data: blob:",
].join("; ");

protocol.registerSchemesAsPrivileged([{
  scheme: APP_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
  },
}]);

const APP_WEB_ROOTS = Object.freeze({
  launcher: path.join(__dirname, "launcher"),
  modules: path.join(__dirname, "modules"),
  build: path.join(__dirname, "build"),
});

const CONTENT_TYPES = Object.freeze({
  ".bcmap": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".css": "text/css; charset=utf-8",
  ".gz": "application/gzip",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});

function isPathInside(rootPath, candidatePath) {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === "" || (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function applicationUrl(rootName, ...pathParts) {
  if (!Object.hasOwn(APP_WEB_ROOTS, rootName)) {
    throw new Error("Unknown application asset root.");
  }
  // Version the protected URLs so Chromium can safely retain parsed scripts,
  // fonts, and other immutable application assets between windows. A new
  // installer version gets a new URL namespace and therefore a clean cache.
  const encodedPath = [`v${app.getVersion()}`, rootName, ...pathParts]
    .map((part) => encodeURIComponent(String(part)))
    .join("/");
  return `${APP_SCHEME}://app/${encodedPath}`;
}

function resolveApplicationRequest(requestUrl) {
  const parsed = new URL(requestUrl);
  if (parsed.protocol !== `${APP_SCHEME}:` || parsed.hostname !== "app" ||
      parsed.username || parsed.password || parsed.port || parsed.search) {
    throw new Error("Invalid application asset URL.");
  }
  const encodedParts = parsed.pathname.split("/").filter(Boolean);
  const parts = encodedParts.map((part) => decodeURIComponent(part));
  if (parts.length < 3 || parts.some((part) => (
    !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0")
  ))) {
    throw new Error("Invalid application asset path.");
  }
  const [versionSegment, rootName, ...relativeParts] = parts;
  if (versionSegment !== `v${app.getVersion()}`) {
    throw new Error("Application asset version is unavailable.");
  }
  const rootPath = APP_WEB_ROOTS[rootName];
  if (!rootPath) throw new Error("Application asset root is unavailable.");
  const assetPath = path.resolve(rootPath, ...relativeParts);
  if (!isPathInside(rootPath, assetPath)) {
    throw new Error("Application asset escaped its root.");
  }
  return assetPath;
}

function registerApplicationProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const requestedPath = resolveApplicationRequest(request.url);
      const stat = await fs.stat(requestedPath);
      if (!stat.isFile()) return new Response("Not found", { status: 404 });
      const body = await fs.readFile(requestedPath);
      return new Response(body, {
        status: 200,
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Security-Policy": CONTENT_SECURITY_POLICY,
          "Content-Length": String(stat.size),
          "Content-Type": CONTENT_TYPES[path.extname(requestedPath).toLowerCase()] ||
            "application/octet-stream",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Last-Modified": stat.mtime.toUTCString(),
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fsSync.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyExternalRuntimeIntegrity() {
  if (!app.isPackaged) return;
  const manifestPath = path.join(__dirname, "external-integrity.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest?.format !== "Excelsis external runtime integrity 1" ||
      !Array.isArray(manifest.files) || manifest.files.length < 4) {
    throw new Error("The external runtime integrity manifest is invalid.");
  }
  const entries = manifest.files.map((entry) => {
    const relativePath = String(entry?.path || "");
    if (!/^[a-zA-Z0-9._/-]+$/.test(relativePath) ||
        relativePath.startsWith("/") || relativePath.split("/").includes("..") ||
        !/^[a-f0-9]{64}$/.test(String(entry?.sha256 || ""))) {
      throw new Error("The external runtime integrity manifest contains an invalid entry.");
    }
    const resolvedPath = path.resolve(process.resourcesPath, ...relativePath.split("/"));
    if (!isPathInside(process.resourcesPath, resolvedPath)) {
      throw new Error("An external runtime integrity path escaped the resources directory.");
    }
    return { entry, relativePath, resolvedPath };
  });
  // Hash independent native resources concurrently. Integrity still gates all
  // application windows, but SSD reads and crypto work no longer serialize.
  await Promise.all(entries.map(async ({ entry, relativePath, resolvedPath }) => {
    const actualHash = await sha256File(resolvedPath);
    const expectedBytes = Buffer.from(entry.sha256, "hex");
    const actualBytes = Buffer.from(actualHash, "hex");
    if (!crypto.timingSafeEqual(expectedBytes, actualBytes)) {
      throw new Error(`External runtime integrity verification failed for ${relativePath}.`);
    }
  }));
}

function commandLineValue(name) {
  const prefix = `${name}=`;
  const inline = process.argv.find((argument) => argument.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || "" : "";
}

const pdfThumbnailRequest = (() => {
  const input = commandLineValue("--pdf-thumbnail-input");
  const output = commandLineValue("--pdf-thumbnail-output");
  if (!input || !output) return null;
  return {
    input: path.resolve(input),
    output: path.resolve(output),
    pixels: Math.max(32, Math.min(2048, Number(commandLineValue("--pdf-thumbnail-size")) || 256)),
  };
})();

const MODULES = new Set(["dxf", "dwg", "3dpdf", "update-center"]);
const pendingFileSets = new Map();
const activeClaims = new Map();
const documentWrites = new Map();
const DOCUMENT_WRITE_CHANNELS = new Set([
  "fs:write-pdf", "fs:save-pdf-as", "fs:save-pdf-transformed-copy", "fs:write-dxf", "fs:save-dxf-as",
  "fs:write-dxf-fixed-copy", "fs:write-dxf-fixed-al-copy", "fs:write-dxf-scale-copy", "fs:write-dxf-mirror-copy",
  "fs:rename-current-file", "fs:delete-current-file",
]);
const grantedFilePaths = new Map();
const batchPrintJobs = new Map();
const printDocumentJobs = new Map();
const updateInstallTasks = new Map();
const fileActions = createFileActions({
  assertCurrent: assertCurrentFileAction,
  trash: (filePath) => shell.trashItem(filePath),
  confirmPermanentDelete: async (owner, filePath) => {
    const handle = windowForWebContentsId(owner);
    const win = handle?.nativeWindow || handle;
    if (!win || win.isDestroyed()) throw new Error("The viewer was closed; no permanent deletion was attempted.");
    const choice = await dialog.showMessageBox(win, {
      type: "warning", title: "Recycle Bin unavailable",
      message: `Permanently delete “${path.basename(filePath)}”?`,
      detail: `Windows could not move this file to the Recycle Bin.\n\n${filePath}\n\nPermanent deletion cannot be undone through the Recycle Bin. Only this exact file will be deleted, never its folder or other files. Unsaved changes will be lost. If deletion fails, Viewer stops and reports the error.`,
      buttons: ["Cancel", "Permanently delete file"], defaultId: 0, cancelId: 0, noLink: true,
    });
    return choice.response === 1;
  },
});
let claimSeq = 1;
const clipboardCuts = createFileClipboard({
  assertCurrent: assertCurrentFileAction,
  transport: (filePath, onEvent) => startFileClipboard(filePath, onEvent,
    { runtimeRoot: app.isPackaged ? process.resourcesPath : __dirname }),
  onState: async state => {
    broadcastLockStates();
    for (const handle of allRendererOwners()) {
      if (!handle.isDestroyed()) handle.webContents.send("app:file-cut-state", state);
    }
  },
  onMoved: async sourcePath => {
    const normalized = normalizePath(sourcePath);
    for (const [id, claim] of activeClaims) if (claim.normalizedPath === normalized) activeClaims.delete(id);
    for (const grants of grantedFilePaths.values()) grants.delete(normalized);
    await viewerWorkspaces.moved(sourcePath);
    await getRecentFiles().forget(sourcePath);
    broadcastRecentFilesChanged();
  },
});
let thumbnailWebContentsId = null;
let queuedBatchPrintPaths = new Map();
let queuedBatchPrintTimer = null;
let queuedBatchPrintStarted = 0;
// Opened once startup integrity/policy checks finish. Explorer verb windows wait
// for it; their files are queued earlier so second instances cannot win a race.
let openStartupGate;
const startupGate = new Promise((resolve) => { openStartupGate = resolve; });
const pdfMergeJobs = new Map();
// Views whose file was just deleted: settled by the next claim or release.
const pendingDeletedViews = new Map();
const DELETED_VIEW_FALLBACK_MS = 15000;
let queuedMergePaths = new Map();
let queuedMergeTimer = null;
let queuedMergeStarted = 0;

const viewerWorkspaces = createViewerWorkspaces({
  WebContentsView, dialog, entryUrl: moduleEntryUrl,
  showFolderContextMenu: (win, point, openFolder) => {
    const menu = Menu.buildFromTemplate([{ id: "workspace-open-folder", label: "Open folder",
      click: () => openFolder().catch(error => {
        if (!win.isDestroyed()) return dialog.showMessageBox(win, { type: "error", title: "Open folder",
          message: "Could not open this folder.", detail: error.message || String(error) });
      }) }]);
    menu.popup({ window: win, x: point.x, y: point.y });
  },
  openFolder: async folder => {
    if (!(await fs.stat(folder)).isDirectory()) throw new Error("The folder is no longer available.");
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  },
  isBusy: id => documentWrites.has(id) || fileActions.isBusy(id),
  preferences: () => ({ preload: path.join(__dirname, "preload.cjs"),
    contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false, spellcheck: false }),
  register: (handle, fileSet) => {
    secureWebContents(handle, moduleEntryUrl(handle.excelsisModuleName));
    if (fileSet) { pendingFileSets.set(handle.webContents.id, fileSet); grantFileSet(handle.webContents.id, fileSet); }
  },
  release: id => { activeClaims.delete(id); pendingFileSets.delete(id); grantedFilePaths.delete(id); broadcastLockStates(); },
});

function rendererOwner(contents) {
  return viewerWorkspaces.owner(contents) || BrowserWindow.fromWebContents(contents);
}
function nativeOwner(contents) {
  const handle = rendererOwner(contents);
  return handle?.nativeWindow || handle;
}
function allRendererOwners() {
  const native = BrowserWindow.getAllWindows();
  return [...native, ...viewerWorkspaces.documents().filter(handle => handle.nativeWindow)];
}

app.setName(APP_NAME);
app.enableSandbox();
if (pdfThumbnailRequest) {
  // Windows' Chromium sandbox can broker the normal AppData profile tree but
  // rejects an arbitrary profile rooted beside Explorer's temporary output.
  app.setPath("userData", path.join(app.getPath("appData"), APP_NAME, "ThumbnailRuntime"));
  app.commandLine.appendSwitch("disable-http-cache");
} else {
  app.setPath("userData", path.join(app.getPath("appData"), APP_NAME));
}
app.setAppUserModelId(APP_ID);

const gotLock = pdfThumbnailRequest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function bitmapToBmp(image) {
  const { width, height } = image.getSize();
  const pixels = image.toBitmap();
  const headerSize = 54;
  const bitmap = Buffer.alloc(headerSize + pixels.length);
  bitmap.write("BM", 0, 2, "ascii");
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(headerSize, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(width, 18);
  bitmap.writeInt32LE(-height, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(32, 28);
  bitmap.writeUInt32LE(pixels.length, 34);
  pixels.copy(bitmap, headerSize);
  return bitmap;
}

async function renderPdfThumbnail(request) {
  const completion = Promise.withResolvers();
  const timeout = setTimeout(
    () => completion.reject(new Error("PDF thumbnail rendering timed out.")),
    30000,
  );
  const assertThumbnailSender = (event) => {
    if (!thumbnailWebContentsId || event.sender.id !== thumbnailWebContentsId ||
        event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Untrusted thumbnail IPC sender.");
    }
  };
  ipcMain.handle("thumbnail:request", async (event) => {
    assertThumbnailSender(event);
    const inputStat = await fs.stat(request.input);
    if (!inputStat.isFile() || inputStat.size > MAX_PDF_INPUT_BYTES) {
      throw new Error("PDF thumbnail input exceeds the safety limit.");
    }
    return {
      bytes: await fs.readFile(request.input),
      pixels: request.pixels,
    };
  });
  ipcMain.handle("thumbnail:complete", async (event, pngBytes) => {
    assertThumbnailSender(event);
    if (!ArrayBuffer.isView(pngBytes) && !(pngBytes instanceof ArrayBuffer)) {
      throw new Error("Invalid thumbnail byte payload.");
    }
    if (pngBytes.byteLength > 64 * 1024 * 1024) {
      throw new Error("PDF thumbnail output exceeds the safety limit.");
    }
    const image = nativeImage.createFromBuffer(Buffer.from(pngBytes));
    if (image.isEmpty()) throw new Error("PDF thumbnail PNG was empty.");
    await fs.writeFile(request.output, bitmapToBmp(image));
    completion.resolve();
    return { ok: true };
  });
  ipcMain.handle("thumbnail:fail", (event, message) => {
    assertThumbnailSender(event);
    completion.reject(new Error(String(message || "PDF thumbnail rendering failed.")));
    return { ok: false };
  });
  const window = new BrowserWindow({
    show: false,
    width: request.pixels,
    height: request.pixels,
    webPreferences: {
      preload: path.join(__dirname, "thumbnail-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  thumbnailWebContentsId = window.webContents.id;
  const thumbnailEntryUrl = applicationUrl("modules", "3dpdf", "pdf-thumbnail.html");
  secureWebContents(window, thumbnailEntryUrl);
  try {
    await window.loadURL(thumbnailEntryUrl);
    await completion.promise;
  } finally {
    clearTimeout(timeout);
    ipcMain.removeHandler("thumbnail:request");
    ipcMain.removeHandler("thumbnail:complete");
    ipcMain.removeHandler("thumbnail:fail");
    thumbnailWebContentsId = null;
    if (!window.isDestroyed()) window.destroy();
  }
}

function assetPath(...parts) {
  return app.isPackaged
    ? path.join(process.resourcesPath, ...parts)
    : path.join(__dirname, ...parts);
}

function windowIconKind(moduleName, filePath = null) {
  if (moduleName === "launcher" || moduleName === "update-center") return "launcher";
  if (moduleName === "3dpdf" || moduleName === "batch-print") return "pdf";
  if (moduleName === "dxf" && isDwgPath(filePath)) return "dwg";
  return "dxf";
}

function windowIconProfile(iconKind) {
  return WINDOW_ICON_PROFILES[iconKind] || WINDOW_ICON_PROFILES.launcher;
}

function windowIconPath(iconKind, format) {
  const profile = windowIconProfile(iconKind);
  return assetPath("build", format === "ico" ? profile.ico : profile.png);
}

function applyWindowIcon(win, iconKind) {
  if (!win || win.isDestroyed()) return;
  const profile = windowIconProfile(iconKind);
  const icon = nativeImage.createFromPath(windowIconPath(iconKind, "png"));
  if (!icon.isEmpty()) win.setIcon(icon);
  if (process.platform === "win32" && typeof win.setAppDetails === "function") {
    win.setAppDetails({
      appId: profile.appId,
      appIconPath: windowIconPath(iconKind, "ico"),
      appIconIndex: 0,
      relaunchDisplayName: iconKind === "launcher" ? APP_NAME : `${APP_NAME} ${profile.label}`,
    });
  }
  win.excelsisIconKind = iconKind;
}

function firstExistingPath(paths) {
  return paths.find((entryPath) => fsSync.existsSync(entryPath)) || null;
}

function nanoPrcExporterPath() {
  return firstExistingPath([
    app.isPackaged
      ? path.join(process.resourcesPath, "native", "nano_prc_app_export.exe")
      : null,
    path.join(__dirname, "modules", "3dpdf", "native", "nano_prc_app_export.exe"),
  ].filter(Boolean));
}

function u3dRuntimePaths() {
  const runtimeRoot = firstExistingPath([
    app.isPackaged
      ? path.join(process.resourcesPath, "native", "u3d")
      : null,
    path.join(__dirname, "modules", "3dpdf", "native", "u3d"),
  ].filter(Boolean));
  if (!runtimeRoot) return null;
  return {
    exporterPath: path.join(runtimeRoot, "u3d_app_export.exe"),
    dependencyPaths: [
      path.join(runtimeRoot, "IFXCore.dll"),
      path.join(runtimeRoot, "IFXImporting.dll"),
      path.join(runtimeRoot, "libwinpthread-1.dll"),
    ],
  };
}

function nativeProcessGuardPath() {
  return firstExistingPath([
    app.isPackaged
      ? path.join(process.resourcesPath, "native", "process-guard.exe")
      : null,
    path.join(__dirname, "native", "process-guard.exe"),
  ].filter(Boolean));
}

function moduleEntryPath(moduleName) {
  const bundledModule = path.join(__dirname, "modules", moduleName, "index.html");
  const legacyDxfRoot = moduleName === "dxf" ? path.join(__dirname, "index.html") : null;
  return firstExistingPath([bundledModule, legacyDxfRoot].filter(Boolean));
}

function moduleEntryUrl(moduleName) {
  const entryPath = moduleEntryPath(moduleName);
  if (!entryPath) return null;
  if (isPathInside(APP_WEB_ROOTS.modules, entryPath)) {
    return applicationUrl("modules", moduleName, "index.html");
  }
  throw new Error(`Module is outside the protected application roots: ${moduleName}`);
}

function launcherEntryPath() {
  return path.join(__dirname, "launcher", "index.html");
}

function launcherEntryUrl() {
  if (!fsSync.existsSync(launcherEntryPath())) return null;
  return applicationUrl("launcher", "index.html");
}

function updateCenterEntryUrl() {
  const entryPath = path.join(__dirname, "launcher", "update-center.html");
  if (!fsSync.existsSync(entryPath)) return null;
  return applicationUrl("launcher", "update-center.html");
}

function secureWebContents(win, entryUrl) {
  win.excelsisEntryUrl = new URL(entryUrl).href;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, targetUrl) => {
    let normalizedTargetUrl = null;
    try {
      normalizedTargetUrl = new URL(targetUrl).href;
    } catch {
      // Malformed navigation targets are never application pages.
    }
    if (!normalizedTargetUrl || normalizedTargetUrl !== win.excelsisEntryUrl) {
      event.preventDefault();
    }
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
}

function normalizePath(filePath) {
  return path.resolve(filePath).toLowerCase();
}

function assertTrustedSender(event, allowedModules = TRUSTED_MODULES) {
  const win = rendererOwner(event.sender);
  if (!win || win.isDestroyed() || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Untrusted IPC sender.");
  }
  if (!allowedModules.includes(win.excelsisModuleName)) {
    throw new Error(`IPC capability is unavailable to module '${win.excelsisModuleName || "unknown"}'.`);
  }
  let senderUrl;
  try {
    senderUrl = new URL(event.senderFrame.url).href;
  } catch {
    throw new Error("IPC sender did not originate from an application page.");
  }
  if (!win.excelsisEntryUrl || senderUrl !== win.excelsisEntryUrl) {
    throw new Error("IPC sender page is not trusted.");
  }
  return win;
}

function handleTrusted(channel, allowedModules, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedSender(event, allowedModules);
    if (DOCUMENT_WRITE_CHANNELS.has(channel)) {
      const id = event.sender.id;
      if (args[0] != null && clipboardCuts.isLocked(String(args[0]))) {
        throw new Error("This file is cut to clipboard and read-only until pasted or Cut is canceled.");
      }
      if (documentWrites.has(id)) throw new Error("A document write is already in progress.");
      documentWrites.set(id, channel);
      return Promise.resolve().then(() => handler(event, ...args)).finally(() => {
        documentWrites.delete(id);
        setTimeout(() => viewerWorkspaces.finishedWrite(id).catch(() => {}), 0);
      });
    }
    return handler(event, ...args);
  });
}

function grantsFor(webContentsId) {
  if (!grantedFilePaths.has(webContentsId)) {
    grantedFilePaths.set(webContentsId, new Set());
  }
  return grantedFilePaths.get(webContentsId);
}

function grantFilePath(webContentsId, filePath) {
  const resolved = path.resolve(filePath);
  grantsFor(webContentsId).add(normalizePath(resolved));
  return resolved;
}

function grantFileSet(webContentsId, fileSet) {
  if (!fileSet) return;
  if (fileSet.path) grantFilePath(webContentsId, fileSet.path);
  for (const file of fileSet.files || []) {
    if (file?.path) grantFilePath(webContentsId, file.path);
  }
}

function requireFileCapability(event, filePath, expectedModule) {
  const resolved = path.resolve(String(filePath || ""));
  if (fileActions.isBusy(event.sender.id, resolved)) throw new Error("A file operation is in progress.");
  if (expectedModule && moduleForPath(resolved) !== expectedModule) {
    throw new Error("Unsupported file type for this viewer.");
  }
  if (!grantsFor(event.sender.id).has(normalizePath(resolved))) {
    throw new Error("The renderer has no user-granted capability for this file.");
  }
  return resolved;
}

async function requireBoundedFile(filePath, maximumBytes, label) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error(`${label} is not a file.`);
  if (stat.size <= 0 || stat.size > maximumBytes) {
    throw new Error(`${label} exceeds the ${Math.round(maximumBytes / 1024 / 1024)} MiB safety limit.`);
  }
  return stat;
}

async function readPrintFileBytes(file, label) {
  if (Buffer.isBuffer(file?.bytes)) {
    if (!file.bytes.length || file.bytes.length > MAX_PDF_INPUT_BYTES) {
      throw new Error(`${label} exceeds the 512 MiB safety limit.`);
    }
    return file.bytes;
  }
  if (!file?.path) throw new Error(`${label} is unavailable.`);
  await requireBoundedFile(file.path, MAX_PDF_INPUT_BYTES, label);
  return fs.readFile(file.path);
}

function isDxfPath(filePath) {
  return typeof filePath === "string" && path.extname(filePath).toLowerCase() === ".dxf";
}

function isCadPath(filePath) {
  return isDxfPath(filePath) || isDwgPath(filePath);
}

function isPdfPath(filePath) {
  return typeof filePath === "string" && path.extname(filePath).toLowerCase() === ".pdf";
}

function moduleForPath(filePath) {
  if (isCadPath(filePath)) return "dxf";
  if (isPdfPath(filePath)) return "3dpdf";
  return null;
}

async function pathExists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

// Explorer passes one selected PDF or folder per invocation. A folder adds the
// PDFs directly inside it in name order; null means this is not a batch print.
async function findBatchPrintArgs(argv) {
  const marker = argv.indexOf("--batch-print");
  if (marker < 0) return null;
  const unique = new Map();
  // One past the limit, so the burst can tell the selection was cut short.
  const add = resolved => {
    if (unique.size <= MAX_BATCH_PRINT_FILES) unique.set(normalizePath(resolved), resolved);
  };
  for (const argument of argv.slice(marker + 1)) {
    if (!argument || argument.startsWith("--")) continue;
    const resolved = path.resolve(argument);
    const stat = await fs.stat(resolved).catch(() => null);
    if (stat?.isDirectory()) {
      const entries = await fs.readdir(resolved, { withFileTypes: true }).catch(() => []);
      entries.filter(entry => entry.isFile() && isPdfPath(entry.name)).map(entry => entry.name)
        .sort((first, second) => first.localeCompare(second, undefined, { numeric: true, sensitivity: "base" }))
        .forEach(name => add(path.join(resolved, name)));
    } else if (stat?.isFile() && isPdfPath(resolved)) {
      add(resolved);
    }
    if (unique.size > MAX_BATCH_PRINT_FILES) break;
  }
  return [...unique.values()];
}

function findMergeArgs(argv) {
  const marker = argv.indexOf("--merge-pdf");
  if (marker < 0) return null;
  const paths = argv.slice(marker + 1).filter(value => typeof value === "string" && value && !value.startsWith("--"));
  if (!paths.length || paths.length > MAX_MERGE_FILES || paths.some(value => !isPdfPath(value))) throw new Error("Select 2 to 64 PDF files from the same folder.");
  return paths.map(value => path.resolve(value));
}

async function createPdfMergeWindow(paths) {
  const job = await preparePdfMerge(paths);
  const entryUrl = applicationUrl("modules", "3dpdf", "pdf-merge.html");
  const win = new BrowserWindow({ title: `${APP_NAME} Merge PDFs`, width: 830, height: 760,
    minWidth: 640, minHeight: 500, autoHideMenuBar: true, backgroundColor: "#151a1f",
    icon: windowIconPath("pdf", "png"), webPreferences: {
      preload: path.join(__dirname, "pdf-merge-preload.cjs"), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, spellcheck: false,
    } });
  secureWebContents(win, entryUrl); win.setMenu(null); applyWindowIcon(win, "pdf");
  win.excelsisModuleName = "pdf-merge";
  const id = win.webContents.id; pdfMergeJobs.set(id, job);
  win.on("close", event => { if (job.busy) event.preventDefault(); });
  win.on("closed", () => pdfMergeJobs.delete(id));
  await win.loadURL(entryUrl); return win;
}

function quitIfWindowless() {
  // An Explorer verb that fails before its window opens must not leave a
  // hidden primary instance holding the single-instance lock.
  if (!BrowserWindow.getAllWindows().length) app.quit();
}

function explorerBurstDelay(started) {
  return Math.max(0, Math.min(EXPLORER_BURST_IDLE_MS, EXPLORER_BURST_MAX_MS - (Date.now() - started)));
}

function queuePdfMerge(paths) {
  if (!queuedMergeStarted) queuedMergeStarted = Date.now();
  for (const file of paths) queuedMergePaths.set(normalizePath(file), path.resolve(file));
  clearTimeout(queuedMergeTimer);
  // Collect only explicit merge invocations in a bounded burst, never ordinary opens.
  queuedMergeTimer = setTimeout(flushPdfMerge, explorerBurstDelay(queuedMergeStarted));
}

async function flushPdfMerge() {
  queuedMergeTimer = null;
  await startupGate;
  if (queuedMergeTimer) return; // A later item re-armed the burst while startup finished.
  const selected = [...queuedMergePaths.values()];
  queuedMergePaths = new Map(); queuedMergeStarted = 0;
  if (!selected.length) return;
  try { await createPdfMergeWindow(selected); }
  catch (error) { dialog.showErrorBox(`${APP_NAME} Merge PDFs`, error?.message || "Could not open the merge selection."); quitIfWindowless(); }
}

function routeMergeArgs(argv) {
  try { const paths = findMergeArgs(argv); if (paths) { queuePdfMerge(paths); return true; } }
  catch (error) { dialog.showErrorBox(`${APP_NAME} Merge PDFs`, error.message); quitIfWindowless(); return true; }
  return false;
}

function validateBatchPrintSettings(value = {}, single = false) {
  const paperSizes = new Set(["A0", "A1", "A2", "A3", "A4", "A5", "A6", "Letter", "Legal", "Tabloid"]);
  const orientations = new Set(["auto", "portrait", "landscape"]);
  const margins = new Set(["none", "minimum", "normal"]);
  const scaleModes = new Set(["fit", "fit-border", "actual", "custom"]);
  if (single) scaleModes.add("shrink");
  const qualityDpis = new Set([150, 300, 600]);
  const duplexModes = new Set(["simplex", "longEdge", "shortEdge"]);
  const pageRanges = String(value.pageRanges || "all").trim().toLowerCase();
  if (pageRanges.length > (single ? 4000 : 200)) throw new Error("The page range is too long.");
  if (pageRanges !== "all" && !/^\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*$/.test(pageRanges)) {
    throw new Error("Page ranges must be 'all' or a list such as 1-3,5.");
  }
  const deviceName = String(value.deviceName || "").trim();
  if (deviceName.length > 512 || /[\0\r\n]/.test(deviceName)) {
    throw new Error("The selected printer name is invalid.");
  }
  return {
    deviceName,
    paperSize: paperSizes.has(value.paperSize) ? value.paperSize : DEFAULT_BATCH_PRINT_SETTINGS.paperSize,
    orientation: orientations.has(value.orientation) ? value.orientation : DEFAULT_BATCH_PRINT_SETTINGS.orientation,
    margins: margins.has(value.margins) ? value.margins : DEFAULT_BATCH_PRINT_SETTINGS.margins,
    scaleMode: scaleModes.has(value.scaleMode) ? value.scaleMode : DEFAULT_BATCH_PRINT_SETTINGS.scaleMode,
    customScale: Math.max(10, Math.min(200, Math.round(Number(value.customScale) || 100))),
    copies: Math.max(1, Math.min(99, Math.round(Number(value.copies) || 1))),
    qualityDpi: qualityDpis.has(Number(value.qualityDpi))
      ? Number(value.qualityDpi)
      : DEFAULT_BATCH_PRINT_SETTINGS.qualityDpi,
    color: value.color !== false,
    ...(single ? { single, blackLinework: value.blackLinework === true } : {}),
    duplexMode: duplexModes.has(value.duplexMode) ? value.duplexMode : DEFAULT_BATCH_PRINT_SETTINGS.duplexMode,
    pageRanges,
  };
}

function validateSinglePrintOptions(value = {}) {
  const page = Number(value?.currentPage);
  const currentPage = Number.isSafeInteger(page) && page > 0 ? page : 1;
  const initialRange = typeof value?.range === "string" ? validateBatchPrintSettings({ pageRanges: value.range }).pageRanges : "";
  const requested = value?.clip;
  const box = requested?.box;
  const clip = Number.isSafeInteger(requested?.page) && requested.page > 0
    && Array.isArray(box) && box.length === 4 && box.every(n => Number.isFinite(n) && Math.abs(n) <= 1e7)
    && box[2] > box[0] && box[3] > box[1] ? { page: requested.page, box: [...box] } : null;
  if (requested && !clip) throw new Error("Invalid print area.");
  return { currentPage, range: initialRange, clip, area: !!clip && value.area === true };
}

async function loadBatchPrintSettings(single = false) {
  try {
    const stored = JSON.parse(await fs.readFile(
      path.join(app.getPath("userData"), single ? SINGLE_PRINT_SETTINGS_FILE : BATCH_PRINT_SETTINGS_FILE),
      "utf8",
    ));
    const settings = validateBatchPrintSettings(stored, single);
    return single ? { ...settings, pageRanges: "all", copies: 1, orientation: "auto",
      customScale: 100, scaleMode: settings.scaleMode === "custom" ? "fit" : settings.scaleMode } : settings;
  } catch {
    return { ...DEFAULT_BATCH_PRINT_SETTINGS };
  }
}

async function saveBatchPrintSettings(settings, single = false) {
  await fs.mkdir(app.getPath("userData"), { recursive: true });
  await fs.writeFile(
    path.join(app.getPath("userData"), single ? SINGLE_PRINT_SETTINGS_FILE : BATCH_PRINT_SETTINGS_FILE),
    `${JSON.stringify(settings, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

async function findOpenArgs(argv) {
  const result = [], seen = new Set();
  for (const arg of argv) {
    if (!arg || arg.startsWith("--")) continue;
    const resolved = path.resolve(arg);
    const moduleName = moduleForPath(resolved);
    if (moduleName && !seen.has(normalizePath(resolved)) && await pathExists(resolved)) {
      seen.add(normalizePath(resolved)); result.push({ moduleName, filePath: resolved });
      if (result.length >= 100) break;
    }
  }
  return result;
}

async function filesInFolder(folderPath, extensions) {
  const normalizedExtensions = (Array.isArray(extensions) ? extensions : [extensions])
    .map((extension) => extension.toLowerCase());
  const entries = await fs.readdir(folderPath, { withFileTypes: true });
  return entries
    .filter((entry) => (
      entry.isFile()
      && normalizedExtensions.some((extension) => entry.name.toLowerCase().endsWith(extension))
    ))
    .map((entry) => ({
      name: entry.name,
      path: path.join(folderPath, entry.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

async function dxfFilesInFolder(folderPath) {
  return filesInFolder(folderPath, [".dxf", ".dwg"]);
}

async function pdfFilesInFolder(folderPath) {
  return filesInFolder(folderPath, ".pdf");
}

async function fileSetForFile(filePath, moduleName = moduleForPath(filePath)) {
  const resolved = path.resolve(filePath);
  const files = moduleName === "3dpdf"
    ? await pdfFilesInFolder(path.dirname(resolved))
    : await filesInFolder(path.dirname(resolved), path.extname(resolved));
  const index = Math.max(0, files.findIndex((file) => normalizePath(file.path) === normalizePath(resolved)));
  return { moduleName, path: resolved, files, index };
}

function ownerForPath(normalizedPath) {
  for (const claim of activeClaims.values()) {
    if (claim.normalizedPath === normalizedPath) return claim;
  }
  return null;
}

function lockStateFor(webContentsId, filePath) {
  const resolved = path.resolve(filePath);
  const normalizedPath = normalizePath(filePath);
  const owner = ownerForPath(normalizedPath);
  if (clipboardCuts.isLocked(resolved)) {
    return { path: resolved, readOnly: true, cutPending: true,
      reason: isDwgPath(resolved) ? "dwg-conversion" : "clipboard-cut", owner: null };
  }
  if (isDwgPath(resolved)) {
    return { path: resolved, readOnly: true, reason: "dwg-conversion", owner: null };
  }
  if (!owner || owner.webContentsId === webContentsId) {
    return { path: resolved, readOnly: false, owner: null };
  }
  return {
    path: resolved,
    readOnly: true,
    owner: {
      token: owner.token,
      filePath: owner.path,
      windowTitle: owner.windowTitle,
    },
  };
}

function broadcastLockStates() {
  for (const win of allRendererOwners()) {
    const claim = activeClaims.get(win.webContents.id);
    if (!claim) continue;
    win.webContents.send("app:file-state", lockStateFor(win.webContents.id, claim.path));
  }
}

function broadcastFileSaved(filePath, writerWebContentsId) {
  const normalizedPath = normalizePath(filePath);
  for (const win of allRendererOwners()) {
    if (win.webContents.id === writerWebContentsId) continue;
    const claim = activeClaims.get(win.webContents.id);
    if (claim?.normalizedPath === normalizedPath) {
      win.webContents.send("app:file-saved", { path: claim.path });
    }
  }
}

function requireWriteClaim(webContentsId, filePath) {
  if (clipboardCuts.isLocked(filePath)) throw new Error("Cancel Cut before editing or saving this file.");
  if (isDwgPath(filePath)) {
    throw new Error("DWG files open as read-only converted views. The original DWG cannot be overwritten.");
  }
  const normalizedPath = normalizePath(filePath);
  const claim = activeClaims.get(webContentsId);
  const owner = ownerForPath(normalizedPath);
  if (!claim || claim.normalizedPath !== normalizedPath || !owner || owner.webContentsId !== webContentsId) {
    throw new Error("This file is read-only because it is open in another window.");
  }
}

async function writeDxfSiblingCopy(filePath, text, suffix) {
  const resolved = path.resolve(filePath);
  if (isDwgPath(resolved)) {
    throw new Error("DWG converted views are read-only.");
  }
  requireBoundedDxfText(text);
  const parsed = path.parse(resolved);
  const outPath = path.join(parsed.dir, `${parsed.name}${suffix}.dxf`);
  await fs.writeFile(outPath, encodeDxfTextForWrite(text));
  const files = await dxfFilesInFolder(parsed.dir);
  const index = Math.max(0, files.findIndex((file) => normalizePath(file.path) === normalizePath(outPath)));
  return { path: outPath, name: path.basename(outPath), files, index };
}

function requireBoundedDxfText(text) {
  if (typeof text !== "string" || !text.length ||
      Buffer.byteLength(text, "utf8") > MAX_DXF_SAVE_BYTES) {
    throw new Error("DXF output exceeds the 512 MiB safety limit.");
  }
}

function createModuleWindow(moduleName, fileSet = null, options = {}) {
  const isLauncher = moduleName === "launcher";
  const isUpdateCenter = moduleName === "update-center";
  const isCompactWindow = isLauncher || isUpdateCenter;
  const entryUrl = isLauncher
    ? launcherEntryUrl()
    : (isUpdateCenter ? updateCenterEntryUrl() : moduleEntryUrl(moduleName));
  if (!entryUrl) throw new Error(`Module not found: ${moduleName}`);
  const iconKind = options.iconKind || windowIconKind(moduleName, fileSet?.path);
  if (!isCompactWindow) {
    const existing = viewerWorkspaces.find(iconKind === "pdf" ? "pdf" : iconKind);
    if (existing && !existing.window.isDestroyed()) return viewerWorkspaces.add(existing, fileSet);
  }

  const win = new BrowserWindow({
    title: isLauncher
      ? `${APP_NAME} Launcher`
      : (isUpdateCenter ? `${APP_NAME} Update Center` : APP_NAME),
    width: isLauncher ? 720 : (isUpdateCenter ? 780 : 1240),
    height: isLauncher ? 520 : (isUpdateCenter ? 620 : 820),
    minWidth: isCompactWindow ? 560 : 900,
    minHeight: isCompactWindow ? 420 : 620,
    autoHideMenuBar: true,
    backgroundColor: isCompactWindow ? "#f4f7fb" : "#050607",
    icon: windowIconPath(iconKind, "png"),
    ...(!isCompactWindow ? { titleBarStyle: "hidden",
      titleBarOverlay: { color: "#181d23", symbolColor: "#e8edf2", height: 42 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  secureWebContents(win, entryUrl);
  win.setMenu(null);
  applyWindowIcon(win, iconKind);

  win.excelsisModuleName = moduleName;
  const webContentsId = win.webContents.id;
  if (fileSet) {
    pendingFileSets.set(webContentsId, fileSet);
    grantFileSet(webContentsId, fileSet);
  }
  win.on("closed", () => {
    activeClaims.delete(webContentsId);
    pendingFileSets.delete(webContentsId);
    grantedFilePaths.delete(webContentsId);
    broadcastLockStates();
  });

  if (!isCompactWindow) viewerWorkspaces.attach(win, moduleName, iconKind === "pdf" ? "pdf" : iconKind, fileSet);

  win.loadURL(entryUrl);
  return win;
}

function createDxfWindow(fileSet = null, iconKind = null) {
  return createModuleWindow("dxf", fileSet, iconKind ? { iconKind } : {});
}

function create3dPdfWindow(fileSet = null) {
  return createModuleWindow("3dpdf", fileSet);
}

function normalizePrintFile(file) {
  if (typeof file === "string") {
    const filePath = path.resolve(file);
    return { path: filePath, name: path.basename(filePath), bytes: null };
  }
  const filePath = file?.path ? path.resolve(file.path) : null;
  const bytes = file?.bytes
    ? (Buffer.isBuffer(file.bytes) ? file.bytes : boundedPdfOutput(file.bytes))
    : null;
  if (!filePath && !bytes) throw new Error("The print PDF is unavailable.");
  const requestedName = path.basename(String(file?.name || (filePath && path.basename(filePath)) || "document.pdf"));
  const name = (requestedName || "document.pdf").slice(0, 260);
  return { path: filePath, name, bytes };
}

function createBatchPrintWindow(files, { mode = "batch", options = null } = {}) {
  const entryUrl = applicationUrl("modules", "3dpdf", "batch-print.html");
  const win = new BrowserWindow({
    title: mode === "single" ? `${APP_NAME} Print` : `${APP_NAME} Batch Print`,
    width: 1120,
    height: 780,
    minWidth: 900,
    minHeight: 650,
    autoHideMenuBar: true,
    backgroundColor: "#171315",
    icon: windowIconPath("pdf", "png"),
    webPreferences: {
      preload: path.join(__dirname, "batch-print-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  secureWebContents(win, entryUrl);
  win.setMenu(null);
  applyWindowIcon(win, "pdf");
  win.excelsisModuleName = "batch-print";
  const webContentsId = win.webContents.id;
  batchPrintJobs.set(webContentsId, {
    files: files.map(normalizePrintFile),
    mode: mode === "single" ? "single" : "batch",
    options,
    running: false,
    cancelRequested: false,
  });
  win.on("closed", () => {
    const job = batchPrintJobs.get(webContentsId);
    if (job) job.cancelRequested = true;
    batchPrintJobs.delete(webContentsId);
  });
  win.loadURL(entryUrl);
  return win;
}

function sendBatchPrintProgress(win, state) {
  if (!win?.isDestroyed()) win.webContents.send("batch-print:progress", state);
}

async function printOnePdf(owner, file, settings, batchIndex, batchTotal, maySubmit) {
  const entryUrl = applicationUrl("modules", "3dpdf", "print-document.html");
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1100,
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(__dirname, "print-document-preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  secureWebContents(win, entryUrl);
  win.setMenu(null);
  win.excelsisModuleName = "batch-print-document";
  const completion = Promise.withResolvers();
  const webContentsId = win.webContents.id;
  printDocumentJobs.set(webContentsId, {
    file,
    settings,
    completion,
  });
  const timeout = setTimeout(
    () => completion.reject(new Error(`Timed out preparing ${file.name} for printing.`)),
    180000,
  );
  try {
    await win.loadURL(entryUrl);
    const prepared = await completion.promise;
    if (maySubmit && !maySubmit()) return false;
    const qualityMessage = prepared.reducedQuality
      ? ` at ${prepared.effectiveDpi} DPI (memory-safe reduction from ${prepared.requestedDpi} DPI)`
      : ` at ${prepared.effectiveDpi} DPI`;
    const orientationMessage = settings.orientation === "auto" && prepared.mixedOrientation
      ? " with per-page Auto orientation"
      : "";
    sendBatchPrintProgress(owner, {
      phase: "printing",
      index: batchIndex,
      total: batchTotal,
      fileName: file.name,
      message: `Sending ${file.name} to the printer${qualityMessage}${orientationMessage}...`,
    });
    const printOptions = {
      silent: true,
      printBackground: true,
      color: settings.color,
      landscape: !!prepared.landscape,
      scaleFactor: 100,
      copies: settings.copies,
      collate: true,
      duplexMode: settings.duplexMode,
      margins: { marginType: "none" },
      pageSize: settings.paperSize,
      dpi: {
        horizontal: prepared.effectiveDpi,
        vertical: prepared.effectiveDpi,
      },
    };
    if (settings.deviceName) printOptions.deviceName = settings.deviceName;
    await new Promise((resolve, reject) => {
      win.webContents.print(printOptions, (success, failureReason) => {
        if (success) resolve();
        else reject(new Error(failureReason || `The printer rejected ${file.name}.`));
      });
    });
  } finally {
    clearTimeout(timeout);
    printDocumentJobs.delete(webContentsId);
    if (!win.isDestroyed()) win.destroy();
  }
}

async function runBatchPrintJob(win, job, settings) {
  job.running = true;
  const single = job.mode === "single";
  try {
    for (let index = 0; index < job.files.length; index += 1) {
      if (job.cancelRequested || win.isDestroyed()) break;
      const file = job.files[index];
      sendBatchPrintProgress(win, {
        phase: "preparing",
        index: index + 1,
        total: job.files.length,
        fileName: file.name,
        message: single
          ? `Preparing ${file.name} for printing...`
          : `Preparing ${file.name} (${index + 1} of ${job.files.length})...`,
      });
      let submitted = false;
      await printOnePdf(win, file, settings, index + 1, job.files.length, single ? () => {
        if (job.cancelRequested || win.isDestroyed()) return false;
        submitted = true;
        return true;
      } : null);
      if (single && submitted) job.cancelRequested = false;
    }
    if (!win.isDestroyed()) {
      sendBatchPrintProgress(win, job.cancelRequested
        ? {
            phase: "canceled",
            index: 0,
            total: job.files.length,
            message: single
              ? "Printing was stopped."
              : "Batch printing stopped before the next document.",
          }
        : {
            phase: "complete",
            index: job.files.length,
            total: job.files.length,
            message: single
              ? `${job.files[0].name} was sent to the printer.`
              : `${job.files.length} PDF document(s) sent to the printer.`,
          });
    }
  } catch (error) {
    sendBatchPrintProgress(win, {
      phase: "error",
      index: 0,
      total: job.files.length,
      message: error?.message || "Batch printing failed.",
    });
  } finally {
    job.running = false;
  }
}

function queueBatchPrint(filePaths) {
  if (!queuedBatchPrintStarted) queuedBatchPrintStarted = Date.now();
  for (const filePath of filePaths) {
    queuedBatchPrintPaths.set(normalizePath(filePath), path.resolve(filePath));
  }
  clearTimeout(queuedBatchPrintTimer);
  queuedBatchPrintTimer = setTimeout(flushBatchPrint, explorerBurstDelay(queuedBatchPrintStarted));
}

async function flushBatchPrint() {
  queuedBatchPrintTimer = null;
  await startupGate;
  if (queuedBatchPrintTimer) return; // A later item re-armed the burst while startup finished.
  const found = [...queuedBatchPrintPaths.values()];
  const paths = found.slice(0, MAX_BATCH_PRINT_FILES);
  queuedBatchPrintPaths = new Map();
  queuedBatchPrintStarted = 0;
  if (!paths.length) {
    // Folders without PDFs are skipped silently, never opening the launcher.
    quitIfWindowless();
    return;
  }
  try {
    for (const filePath of paths) {
      await requireBoundedFile(filePath, MAX_PDF_INPUT_BYTES, "Batch-print PDF");
    }
    const win = createBatchPrintWindow(paths);
    if (found.length > MAX_BATCH_PRINT_FILES) {
      dialog.showMessageBox(win, {
        type: "warning",
        title: `${APP_NAME} batch print`,
        message: `Batch print takes up to ${MAX_BATCH_PRINT_FILES} PDFs at a time.`,
        detail: `Only the first ${MAX_BATCH_PRINT_FILES} PDFs found are listed. Print the rest in another batch.`,
      }).catch(() => {});
    }
  } catch (error) {
    dialog.showErrorBox(`${APP_NAME} batch print`, error?.message || "Could not open the selected PDFs.");
    quitIfWindowless();
  }
}

function showLauncherWindow() {
  const existing = BrowserWindow.getAllWindows().find((win) => win.excelsisModuleName === "launcher");
  if (existing) {
    existing.show();
    existing.focus();
    return existing;
  }
  return createModuleWindow("launcher");
}

function showUpdateCenterWindow() {
  const existing = BrowserWindow.getAllWindows().find(
    (win) => win.excelsisModuleName === "update-center",
  );
  if (existing) {
    existing.show();
    existing.focus();
    return existing;
  }
  return createModuleWindow("update-center");
}

function createWindowForModule(moduleName, fileSet = null) {
  if (moduleName === "dxf") return createDxfWindow(fileSet);
  if (moduleName === "dwg") return createDxfWindow(fileSet, "dwg");
  if (moduleName === "3dpdf") return create3dPdfWindow(fileSet);
  if (moduleName === "update-center") return showUpdateCenterWindow();
  throw new Error(`Unknown module: ${moduleName}`);
}

function windowForWebContentsId(webContentsId) {
  return allRendererOwners().find((win) => win.webContents.id === webContentsId) || null;
}

// If the exact file is already open (loaded, or in the middle of loading) in
// some window, return that window so callers can focus it instead of opening
// a duplicate. Checks both confirmed claims and pendingFileSets (set
// synchronously at window creation, before the renderer has claimed the file)
// to close the race where a second open arrives while the first is still loading.
function findExistingWindowForFile(filePath) {
  const workspaceFile = viewerWorkspaces.findFile(filePath);
  if (workspaceFile) return workspaceFile;
  const normalized = normalizePath(filePath);
  for (const win of allRendererOwners()) {
    const claim = activeClaims.get(win.webContents.id);
    if (claim && claim.normalizedPath === normalized) return win;
    const pending = pendingFileSets.get(win.webContents.id);
    if (!claim && pending?.path && normalizePath(pending.path) === normalized) return win;
  }
  return null;
}

async function openFileInModule(moduleName, filePath) {
  const resolved = path.resolve(filePath);
  return createWindowForModule(moduleName, await fileSetForFile(resolved, moduleName));
}

function openHttpsResponse(rawUrl, headers) {
  return new Promise((resolve, reject) => {
    const request = https.get(rawUrl, {
      headers,
      timeout: 30000,
    }, resolve);
    request.once("timeout", () => request.destroy(new Error("The update server timed out.")));
    request.once("error", reject);
  });
}

async function readBoundedHttpsBody(response, byteLimit) {
  const declaredLength = Number(response.headers["content-length"] || 0);
  if (declaredLength && (!Number.isSafeInteger(declaredLength) || declaredLength > byteLimit)) {
    response.destroy();
    throw new Error("The update response exceeds its safety limit.");
  }
  const chunks = [];
  let total = 0;
  for await (const value of response) {
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > byteLimit) {
      response.destroy();
      throw new Error("The update response exceeds its safety limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function fetchLatestUpdate(productKey) {
  const response = await openHttpsResponse(latestReleaseApiUrl(productKey), {
    Accept: "application/vnd.github+json",
    "Accept-Encoding": "identity",
    "User-Agent": `${APP_NAME}/${app.getVersion()}`,
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`GitHub release lookup failed with HTTP ${response.statusCode || "unknown"}.`);
  }
  const body = await readBoundedHttpsBody(response, MAX_UPDATE_API_BYTES);
  let release;
  try {
    release = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("GitHub returned invalid release metadata.");
  }
  return validateLatestRelease(productKey, release);
}

async function fetchLatestMacroUpdate(installedHelperVersion) {
  const response = await openHttpsResponse(macroReleasesApiUrl(), {
    Accept: "application/vnd.github+json",
    "Accept-Encoding": "identity",
    "User-Agent": `${APP_NAME}/${app.getVersion()}`,
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`GitHub macro lookup failed with HTTP ${response.statusCode || "unknown"}.`);
  }
  const body = await readBoundedHttpsBody(response, MAX_UPDATE_API_BYTES);
  let releases;
  try { releases = JSON.parse(body.toString("utf8")); } catch {
    throw new Error("GitHub returned invalid macro release metadata.");
  }
  return selectLatestMacroRelease(releases, installedHelperVersion);
}

function registryQueryExecutable() {
  const systemRoot = path.resolve(String(process.env.SystemRoot || "C:\\Windows"));
  const executablePath = path.join(systemRoot, "System32", "reg.exe");
  if (!fsSync.existsSync(executablePath)) {
    throw new Error("Windows Registry query support is unavailable.");
  }
  return executablePath;
}

async function installedProductVersion(productKey) {
  const product = productForKey(productKey);
  if (process.platform !== "win32") {
    return product.key === "viewer" ? app.getVersion() : null;
  }
  const registryKey =
    `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product.uninstallGuid}`;
  for (const registryView of ["64", "32"]) {
    try {
      const { stdout } = await execFileAsync(registryQueryExecutable(), [
        "query",
        registryKey,
        "/v",
        "DisplayVersion",
        `/reg:${registryView}`,
      ], {
        encoding: "utf8",
        maxBuffer: 64 * 1024,
        timeout: 5000,
        windowsHide: true,
      });
      const version = /^\s*DisplayVersion\s+REG_\w+\s+(.+?)\s*$/mi.exec(stdout)?.[1]?.trim();
      if (!version || version.length > 80 || !/^[0-9A-Za-z._-]+$/.test(version)) {
        throw new Error(`Windows returned an invalid ${product.displayName} installed version.`);
      }
      return version;
    } catch (error) {
      if (error?.code === 1) continue;
      throw new Error(`Could not read the installed ${product.displayName} version.`);
    }
  }
  // A packaged Viewer can still identify itself even if its uninstall entry
  // was removed manually. Helper has no equivalent trusted runtime fallback.
  return product.key === "viewer" && app.isPackaged ? app.getVersion() : null;
}

function publicUpdateInfo(update, installedVersion, installedVersionError = null) {
  const status = installedVersionError
    ? "unknown"
    : updateStatusForVersions(installedVersion, update.version);
  return {
    key: update.productKey,
    displayName: update.displayName,
    tag: update.tag,
    releaseLabel: update.releaseLabel,
    latestVersion: update.version,
    installedVersion,
    installedVersionError,
    status,
    canInstall: status === "not-installed" || status === "update-available",
    publishedAt: update.publishedAt,
    assetName: update.asset.name,
    size: update.asset.size,
  };
}

async function updateCatalog() {
  const [products, macros] = await Promise.all([
    Promise.all(Object.keys(UPDATE_PRODUCTS).map(async (productKey) => {
    let installedVersion = null;
    let installedVersionError = null;
    try {
      installedVersion = await installedProductVersion(productKey);
    } catch (error) {
      installedVersionError = error?.message || "Could not read the installed version.";
    }
    try {
      return publicUpdateInfo(
        await fetchLatestUpdate(productKey),
        installedVersion,
        installedVersionError,
      );
    } catch (error) {
      const product = productForKey(productKey);
      return {
        key: product.key,
        displayName: product.displayName,
        installedVersion,
        installedVersionError,
        status: "unknown",
        canInstall: false,
        error: error?.message || "Could not check this update repository.",
      };
    }
    })),
    macroUpdateCatalog(),
  ]);
  return { currentViewerVersion: app.getVersion(), products, macros };
}

async function macroUpdateCatalog() {
  let installedVersion;
  try { installedVersion = await installedProductVersion("helper"); } catch (error) {
    return { status: "unknown", canInstall: false, error: error.message };
  }
  if (!installedVersion) {
    return { status: "not-installed", canInstall: false,
      detail: "Install Helper first, then launch it once to deploy bundled macros." };
  }
  const comparison = updateStatusForVersions(installedVersion, "1.4.19");
  if (comparison === "unknown" || comparison === "update-available") {
    return { installedVersion, status: "requires-helper", canInstall: false,
      detail: "Update Helper to 1.4.19 or newer first." };
  }
  try {
    const revision = await fetchLatestMacroUpdate(installedVersion);
    if (!revision) return { installedVersion, status: "unavailable", canInstall: false,
      detail: "No compatible macro-only revision has been published." };
    const names = revision.macros.map((item) => item.swp.name);
    const installed = await inspectInstalledMacros(app.getPath("documents"), installedVersion, names);
    const pending = revision.macros.filter((item) => (
      installed.current.find((entry) => entry.name === item.swp.name).sha256 !== item.swp.sha256
    ));
    return { installedVersion, revision: revision.revision, tag: revision.tag,
      status: pending.length ? "update-available" : "up-to-date", canInstall: pending.length > 0,
      detail: pending.length
        ? `${pending.length} macro file${pending.length === 1 ? "" : "s"} can be updated; originals will be backed up.`
        : "Installed macro hashes match the latest compatible revision." };
  } catch (error) {
    return { installedVersion, status: "unknown", canInstall: false, error: error.message };
  }
}

function sendUpdateProgress(event, productKey, percent, message) {
  if (event.sender.isDestroyed()) return;
  event.sender.send("update:progress", {
    productKey,
    percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
    message: String(message || ""),
  });
}

async function fileHasExpectedInstaller(filePath, asset) {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isFile() || stat.size !== asset.size) return false;
  const handle = await fs.open(filePath, "r");
  try {
    const signature = Buffer.alloc(2);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    if (bytesRead !== 2 || signature.toString("ascii") !== "MZ") return false;
  } finally {
    await handle.close();
  }
  const actual = Buffer.from(await sha256File(filePath), "hex");
  const expected = Buffer.from(asset.sha256, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function numberedInstallerPath(downloadsPath, installerName, index) {
  if (index === 0) return path.join(downloadsPath, installerName);
  const parsed = path.parse(installerName);
  return path.join(downloadsPath, `${parsed.name} (${index})${parsed.ext}`);
}

async function findExistingVerifiedInstaller(downloadsPath, asset) {
  for (let index = 0; index <= 20; index += 1) {
    const candidatePath = numberedInstallerPath(downloadsPath, asset.name, index);
    if (await fileHasExpectedInstaller(candidatePath, asset)) return candidatePath;
  }
  return null;
}

async function openInstallerDownloadResponse(assetUrl) {
  let currentUrl = assetUrl;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (!isAllowedFinalDownloadUrl(currentUrl)) {
      throw new Error("GitHub redirected the installer to an unapproved host.");
    }
    const response = await openHttpsResponse(currentUrl, {
      Accept: "application/octet-stream",
      "Accept-Encoding": "identity",
      "User-Agent": `${APP_NAME}/${app.getVersion()}`,
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      const location = response.headers.location;
      response.resume();
      if (!location) throw new Error("GitHub returned an invalid installer redirect.");
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    if (response.statusCode !== 200) {
      response.resume();
      throw new Error(`Installer download failed with HTTP ${response.statusCode || "unknown"}.`);
    }
    return response;
  }
  throw new Error("The installer download used too many redirects.");
}

async function downloadInstallerToPart(event, update, partPath) {
  const response = await openInstallerDownloadResponse(update.asset.downloadUrl);
  const declaredLength = Number(response.headers["content-length"] || 0);
  if (declaredLength && declaredLength !== update.asset.size) {
    response.destroy();
    throw new Error("The installer size does not match the immutable release metadata.");
  }
  const handle = await fs.open(partPath, "wx");
  let total = 0;
  let lastPercent = -1;
  try {
    for await (const value of response) {
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > update.asset.size || total > MAX_INSTALLER_BYTES) {
        response.destroy();
        throw new Error("The installer download exceeded its verified size.");
      }
      await handle.write(chunk);
      const percent = Math.floor((total / update.asset.size) * 100);
      if (percent !== lastPercent) {
        lastPercent = percent;
        sendUpdateProgress(
          event,
          update.productKey,
          percent,
          `Downloading ${update.asset.name} - ${percent}%`,
        );
      }
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (total !== update.asset.size) {
    throw new Error("The installer download ended before its verified size was reached.");
  }
}

async function publishVerifiedInstaller(partPath, downloadsPath, asset) {
  for (let index = 0; index <= 200; index += 1) {
    const targetPath = numberedInstallerPath(downloadsPath, asset.name, index);
    try {
      await fs.copyFile(partPath, targetPath, fsSync.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await fileHasExpectedInstaller(targetPath, asset)) return targetPath;
      continue;
    }
    if (!await fileHasExpectedInstaller(targetPath, asset)) {
      await fs.rm(targetPath, { force: true });
      throw new Error("The installer changed while it was copied into Downloads.");
    }
    return targetPath;
  }
  throw new Error("Downloads contains too many installers with the same name.");
}

async function downloadAndRunUpdate(event, productKey) {
  if (updateInstallTasks.has(productKey)) {
    throw new Error("That installer is already being downloaded.");
  }
  const task = (async () => {
    const update = await fetchLatestUpdate(productKey);
    const installedVersion = await installedProductVersion(productKey);
    const updateStatus = updateStatusForVersions(installedVersion, update.version);
    if (updateStatus === "up-to-date") {
      throw new Error(`${update.displayName} ${installedVersion} is already up to date.`);
    }
    if (updateStatus === "newer-installed") {
      throw new Error(
        `${update.displayName} ${installedVersion} is newer than the latest public version ${update.version}.`,
      );
    }
    if (updateStatus === "unknown") {
      throw new Error(`The installed ${update.displayName} version cannot be compared safely.`);
    }
    const downloadsPath = app.getPath("downloads");
    await fs.mkdir(downloadsPath, { recursive: true });
    sendUpdateProgress(event, productKey, 0, "Checking Downloads for a verified copy...");
    let installerPath = await findExistingVerifiedInstaller(downloadsPath, update.asset);
    if (!installerPath) {
      const partPath = path.join(
        downloadsPath,
        `.${update.asset.name}.${crypto.randomUUID()}.part`,
      );
      try {
        await downloadInstallerToPart(event, update, partPath);
        sendUpdateProgress(event, productKey, 100, "Verifying SHA-256 digest...");
        if (!await fileHasExpectedInstaller(partPath, update.asset)) {
          throw new Error("The downloaded installer failed its SHA-256 or PE verification.");
        }
        installerPath = await publishVerifiedInstaller(partPath, downloadsPath, update.asset);
      } finally {
        await fs.rm(partPath, { force: true }).catch(() => {});
      }
    } else {
      sendUpdateProgress(event, productKey, 100, "Using the verified installer already in Downloads.");
    }
    if (!await fileHasExpectedInstaller(installerPath, update.asset)) {
      throw new Error("The installer failed verification immediately before launch.");
    }
    const openError = await shell.openPath(installerPath);
    if (openError) throw new Error(`Windows could not open the installer: ${openError}`);
    sendUpdateProgress(event, productKey, 100, "Verified installer opened.");
    return { ok: true, path: installerPath, tag: update.tag };
  })();
  updateInstallTasks.set(productKey, task);
  try {
    return await task;
  } finally {
    updateInstallTasks.delete(productKey);
  }
}

async function downloadVerifiedMacro(event, asset, index, total) {
  const response = await openInstallerDownloadResponse(asset.downloadUrl);
  const declaredLength = Number(response.headers["content-length"] || 0);
  if (declaredLength && declaredLength !== asset.size) {
    response.destroy();
    throw new Error("The macro download size differs from immutable release metadata.");
  }
  const bytes = await readBoundedHttpsBody(response, Math.min(asset.size, MAX_MACRO_BYTES));
  if (bytes.length !== asset.size ||
      crypto.createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw new Error(`The downloaded ${asset.name} failed SHA-256 verification.`);
  }
  sendUpdateProgress(event, "macros", Math.round((index / total) * 70),
    `Verified ${asset.name} (${index}/${total}).`);
  return { name: asset.name, sha256: asset.sha256, bytes };
}

async function installMacroUpdate(event) {
  if (updateInstallTasks.has("macros") || updateInstallTasks.has("helper")) {
    throw new Error("Another Helper update is already in progress.");
  }
  const task = (async () => {
    const helperVersion = await installedProductVersion("helper");
    if (!helperVersion || updateStatusForVersions(helperVersion, "1.4.19") === "update-available") {
      throw new Error("Install Helper 1.4.19 or newer before updating macros.");
    }
    const revision = await fetchLatestMacroUpdate(helperVersion);
    if (!revision) throw new Error("No compatible macro revision is published.");
    const names = revision.macros.map((item) => item.swp.name);
    const installed = await inspectInstalledMacros(app.getPath("documents"), helperVersion, names);
    if (revision.macros.every((item) => (
      installed.current.find((entry) => entry.name === item.swp.name).sha256 === item.swp.sha256
    ))) return { ok: true, alreadyCurrent: true, revision: revision.revision };
    const window = BrowserWindow.fromWebContents(event.sender);
    const { response } = await dialog.showMessageBox(window, {
      type: "question", title: "Update Helper macros",
      message: `Install macro revision ${revision.revision}?`,
      detail: "Only the listed Helper SWP macros will be replaced. Existing copies are saved under Documents\\Excelsis Helper\\macrobackup. Save SOLIDWORKS work before continuing. If a macro is locked, you will be asked to close or restart SOLIDWORKS and retry.",
      buttons: ["Update macros", "Cancel"], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (response !== 0) return { ok: false, cancelled: true };
    const verified = [];
    for (let index = 0; index < revision.macros.length; index += 1) {
      verified.push(await downloadVerifiedMacro(event, revision.macros[index].swp,
        index + 1, revision.macros.length));
    }
    for (;;) {
      try {
        sendUpdateProgress(event, "macros", 80, "Backing up and replacing verified macros...");
        const result = await replaceInstalledMacros(app.getPath("documents"), helperVersion,
          revision.revision, verified);
        sendUpdateProgress(event, "macros", 100, "Verified macros installed; restart SOLIDWORKS before using them.");
        return { ok: true, revision: revision.revision, ...result };
      } catch (error) {
        if (!isMacroLockError(error)) throw error;
        const choice = await dialog.showMessageBox(window, {
          type: "warning", title: "SOLIDWORKS macro is locked",
          message: "Save work and close or restart SOLIDWORKS, including its VBA editor.",
          detail: `The macro revision is still pending. No locked file was overwritten. Choose Retry after SOLIDWORKS is fully closed, or Later to keep the current macros.\n\n${error.message}`,
          buttons: ["Retry", "Later"], defaultId: 0, cancelId: 1, noLink: true,
        });
        if (choice.response !== 0) return { ok: false, deferred: true, revision: revision.revision };
      }
    }
  })();
  updateInstallTasks.set("macros", task);
  try { return await task; } finally { updateInstallTasks.delete("macros"); }
}

const pdfDesktop = createPdfDesktop({
  app,dialog,clipboard,nativeImage,safeStorage,
  canUseClipboard:()=>!clipboardCuts.isStarting() && !clipboardCuts.hasPending(),
  async sequence() {
    const helper=path.join(app.isPackaged ? process.resourcesPath : __dirname,"native","file-clipboard.exe");
    const {stdout}=await promisify(execFile)(helper,["--sequence"],{windowsHide:true,timeout:2000,maxBuffer:64});
    return /^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : 0;
  },
  requirePath:(event,file)=>requireFileCapability(event,file,"3dpdf"),grantPath:grantFilePath,
  async openFile(_event,file,page) {
    const handle=await openFileInModule("3dpdf",file);
    if (handle && !handle.isDestroyed() && Number.isSafeInteger(page) && page>0 && page<=100000) {
      const notify=()=>{if (!handle.isDestroyed()) handle.webContents.send("pdf-tools:page-result",{file,page});};
      if (handle.webContents.isLoadingMainFrame()) handle.webContents.once("did-finish-load",notify);
      else notify();
    }
    return {ok:true};
  },
});
handleTrusted("pdf-tools:copy-graphics",["3dpdf"],(event,bytes,objects)=>pdfDesktop.copy(event,bytes,objects));
handleTrusted("pdf-tools:paste-graphics",["3dpdf"],event=>pdfDesktop.paste(event));
const codexOcr = createPdfCodexOcr({ app });
handleTrusted("pdf-tools:codex-ocr-status",["3dpdf"],()=>codexOcr.status());
handleTrusted("pdf-tools:codex-ocr",["3dpdf"],(event,bytes)=>codexOcr.recognize(event,bytes));
handleTrusted("pdf-tools:codex-ocr-cancel",["3dpdf"],event=>codexOcr.cancel(event));
handleTrusted("pdf-tools:export",["3dpdf"],(event,bytes,label,format)=>pdfDesktop.exportCopy(event,bytes,label,format));
handleTrusted("pdf-tools:folder-search",["3dpdf"],(event,method,id,page)=>pdfDesktop.search(event,method,id,page));
handleTrusted("pdf-tools:recovery",["3dpdf"],(event,method,file,record)=>{
  if (method!=="read") requireWriteClaim(event.sender.id,requireFileCapability(event,file,"3dpdf"));
  return pdfDesktop.recovery(event,method,file,record);
});

handleTrusted("app:get-version", TRUSTED_MODULES, () => app.getVersion());
handleTrusted("app:get-initial-file-set", ["dxf", "3dpdf"], (event) => (
  pendingFileSets.get(event.sender.id) || null
));

handleTrusted("workspace:state", ["dxf", "3dpdf"], event => viewerWorkspaces.getState(event.sender));
handleTrusted("workspace:action", ["dxf", "3dpdf"], (event, action, id) => viewerWorkspaces.action(event.sender, action, id));
handleTrusted("workspace:document-state", ["dxf", "3dpdf"], (event, state) => {
  viewerWorkspaces.report(event.sender, state); return { ok: true };
});
handleTrusted("workspace:open", ["dxf", "3dpdf"], async (event, filePaths) => {
  if (!Array.isArray(filePaths) || filePaths.length > 100) throw new Error("Select at most 100 files at a time.");
  const allowed = filePaths.map(filePath => requireFileCapability(event, filePath, rendererOwner(event.sender).excelsisModuleName));
  for (const resolved of allowed) {
    await openFileInModule(moduleForPath(resolved), resolved);
  }
  return { ok: true };
});

let recentFiles = null;
function getRecentFiles() {
  if (!recentFiles) {
    const historyPath = path.join(app.getPath("userData"), "RecentFiles.json");
    recentFiles = createRecentFiles({
      read: async () => {
        try {
          await requireBoundedFile(historyPath, MAX_HISTORY_BYTES, "Recent-file history");
          return await fs.readFile(historyPath, "utf8");
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      },
      write: async (text) => {
        await fs.mkdir(path.dirname(historyPath), { recursive: true });
        await fs.writeFile(`${historyPath}.tmp`, text, { encoding: "utf8", mode: 0o600 });
        await fs.rename(`${historyPath}.tmp`, historyPath);
      },
    });
  }
  return recentFiles;
}

async function rememberRecentFile(filePath) {
  await getRecentFiles().remember(filePath);
  broadcastRecentFilesChanged();
}

function broadcastRecentFilesChanged() {
  for (const win of allRendererOwners()) {
    if (!win.isDestroyed() && ["dxf", "3dpdf"].includes(win.excelsisModuleName)) {
      win.webContents.send("recents:changed");
    }
  }
}

function recentSectionForSender(event) {
  const win = rendererOwner(event.sender);
  // A DWG window uses the DXF renderer, but keeps its own recent-file section.
  return win.excelsisModuleName === "3dpdf" ? "pdf" : (win.excelsisIconKind === "dwg" ? "dwg" : "dxf");
}

handleTrusted("recents:list", ["dxf", "3dpdf"], (event) => getRecentFiles().list(recentSectionForSender(event)));
handleTrusted("recents:open", ["dxf", "3dpdf"], async (event, id) => {
  const section = recentSectionForSender(event);
  const entry = await getRecentFiles().resolve(section, id);
  if (!entry) return { ok: false, error: "This file is not in this viewer section's recent history." };
  try {
    await requireBoundedFile(entry.path, section === "pdf" ? MAX_PDF_INPUT_BYTES : MAX_CAD_INPUT_BYTES, "Recent file");
    let existing = findExistingWindowForFile(entry.path);
    if (!existing) {
      const moduleName = section === "pdf" ? "3dpdf" : "dxf";
      const fileSet = await fileSetForFile(entry.path, moduleName);
      // Another window may have opened it while the folder listing awaited I/O.
      existing = findExistingWindowForFile(entry.path);
      if (!existing) createWindowForModule(moduleName, fileSet);
    }
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      await rememberRecentFile(entry.path);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "This recent file could not be opened. It may have been moved, removed, or become unavailable, or exceed the viewer's file-size limit." };
  }
});

handleTrusted("pdf-merge:get-job", ["pdf-merge"], event => {
  const job = pdfMergeJobs.get(event.sender.id); if (!job) throw new Error("The merge selection is unavailable.");
  return { directory: job.directory, files: job.files.map(({ id, name, modified }) => ({ id, name, modified })) };
});
handleTrusted("pdf-merge:read-file", ["pdf-merge"], async (event, id) => {
  const job = pdfMergeJobs.get(event.sender.id); if (!job) throw new Error("The merge selection is unavailable.");
  return readMergeFile(job, id);
});
handleTrusted("pdf-merge:save", ["pdf-merge"], async (event, order) => {
  const job = pdfMergeJobs.get(event.sender.id); if (!job) throw new Error("The merge selection is unavailable.");
  return savePdfMerge(job, order);
});
handleTrusted("pdf-merge:open-result", ["pdf-merge"], async event => {
  const job = pdfMergeJobs.get(event.sender.id); if (!job?.savedPath) throw new Error("No merged file has been saved.");
  await openFileInModule("3dpdf", job.savedPath); return { ok: true };
});

handleTrusted("batch-print:get-job", ["batch-print"], async (event) => {
  const job = batchPrintJobs.get(event.sender.id);
  if (!job?.files?.length) throw new Error("The batch-print file list is unavailable.");
  const first = job.files[0];
  const printers = (await event.sender.getPrintersAsync()).map((printer) => ({
    name: String(printer.name || ""),
    displayName: String(printer.displayName || printer.name || ""),
    description: String(printer.description || ""),
    isDefault: !!printer.isDefault,
    status: Number(printer.status) || 0,
  }));
  return {
    files: job.files.map((file) => ({ name: file.name })),
    firstBytes: await readPrintFileBytes(first, "Print-preview PDF"),
    mode: job.mode,
    settings: await loadBatchPrintSettings(job.mode === "single"),
    options: job.options,
    printers,
  };
});

handleTrusted("print:open-preview", ["3dpdf"], async (event, filePath, bytes, label, options) => {
  let resolvedPath = null;
  if (filePath) {
    resolvedPath = requireFileCapability(event, filePath, "3dpdf");
    await requireBoundedFile(resolvedPath, MAX_PDF_INPUT_BYTES, "Print PDF");
  }
  const printBytes = bytes == null ? null : boundedPdfOutput(bytes);
  if (!resolvedPath && !printBytes) throw new Error("The print PDF is unavailable.");
  const requestedName = path.basename(String(label || (resolvedPath && path.basename(resolvedPath)) || "document.pdf"));
  const name = (requestedName || "document.pdf").slice(0, 260);
  const printOptions = validateSinglePrintOptions(options);
  createBatchPrintWindow([{
    path: resolvedPath,
    name,
    bytes: printBytes,
  }], { mode: "single", options: printOptions });
  return { ok: true };
});

handleTrusted("batch-print:start", ["batch-print"], async (event, requestedSettings) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const job = batchPrintJobs.get(event.sender.id);
  if (!job) throw new Error("The batch-print job is unavailable.");
  if (job.running) throw new Error("This batch is already printing.");
  const single = job.mode === "single";
  const settings = validateBatchPrintSettings(requestedSettings, single);
  if (single && requestedSettings.area) {
    if (!job.options?.clip) throw new Error("Choose an area on the PDF first.");
    settings.clip = job.options.clip;
    settings.pageRanges = String(settings.clip.page);
  }
  job.running = true;
  job.cancelRequested = false;
  try {
    const printers = await event.sender.getPrintersAsync();
    if (settings.deviceName && !printers.some((printer) => printer.name === settings.deviceName)) {
      throw new Error("The selected printer is no longer available.");
    }
    await saveBatchPrintSettings({ ...settings, clip: undefined }, single);
    setImmediate(() => runBatchPrintJob(win, job, settings));
  } catch (error) {
    job.running = false;
    throw error;
  }
  return { ok: true };
});

handleTrusted("batch-print:save-settings", ["batch-print"], async (event, requestedSettings) => {
  const single = batchPrintJobs.get(event.sender.id)?.mode === "single";
  const settings = validateBatchPrintSettings(requestedSettings, single);
  await saveBatchPrintSettings(settings, single);
  return { ok: true };
});

handleTrusted("batch-print:cancel", ["batch-print"], (event) => {
  const job = batchPrintJobs.get(event.sender.id);
  if (!job) return { ok: false };
  job.cancelRequested = true;
  return { ok: true };
});

handleTrusted("print-document:get-job", ["batch-print-document"], async (event) => {
  const job = printDocumentJobs.get(event.sender.id);
  if (!job) throw new Error("The print document is unavailable.");
  return {
    bytes: await readPrintFileBytes(job.file, "Print PDF"),
    label: job.file.name,
    settings: job.settings,
  };
});

handleTrusted("print-document:ready", ["batch-print-document"], (event, details = {}) => {
  const job = printDocumentJobs.get(event.sender.id);
  if (!job) return { ok: false };
  job.completion.resolve({
    landscape: !!details.landscape,
    pageCount: Math.max(1, Math.min(10000, Number(details.pageCount) || 1)),
    requestedDpi: Math.max(150, Math.min(600, Math.round(Number(details.requestedDpi) || 600))),
    effectiveDpi: Math.max(150, Math.min(600, Math.round(Number(details.effectiveDpi) || 300))),
    reducedQuality: !!details.reducedQuality,
    mixedOrientation: !!details.mixedOrientation,
  });
  return { ok: true };
});

handleTrusted("print-document:fail", ["batch-print-document"], (event, message) => {
  const job = printDocumentJobs.get(event.sender.id);
  if (!job) return { ok: false };
  job.completion.reject(new Error(String(message || "Could not prepare the PDF for printing.")));
  return { ok: true };
});

function claimFileForWebContents(webContentsId, filePath, { updateWorkspace = true } = {}) {
  const resolved = path.resolve(filePath);
  const normalizedPath = normalizePath(resolved);
  const state = lockStateFor(webContentsId, resolved);
  const win = windowForWebContentsId(webContentsId);
  if (win) applyWindowIcon(win, windowIconKind(win.excelsisModuleName, resolved));
  activeClaims.set(webContentsId, {
    token: claimSeq++,
    webContentsId,
    path: resolved,
    normalizedPath,
    windowTitle: win?.getTitle() || APP_NAME,
  });
  if (updateWorkspace) viewerWorkspaces.identity(webContentsId, resolved);
  // After a delete, claiming the next folder file keeps (and relabels) the view.
  if (updateWorkspace) settleDeletedView(webContentsId, false);
  broadcastLockStates();
  return state;
}

handleTrusted("app:open-module", ["launcher"], (event, moduleName, options = {}) => {
  if (!MODULES.has(moduleName)) return { ok: false, error: `Unknown module: ${moduleName}` };
  createWindowForModule(moduleName);
  if (options?.closeLauncher) BrowserWindow.fromWebContents(event.sender)?.close();
  return { ok: true };
});

handleTrusted("update:get-catalog", ["update-center"], () => updateCatalog());
handleTrusted("update:download-and-run", ["update-center"], (event, requestedProductKey) => {
  const productKey = productForKey(requestedProductKey).key;
  return downloadAndRunUpdate(event, productKey);
});
handleTrusted("update:install-macros", ["update-center"], (event) => installMacroUpdate(event));

handleTrusted("fs:grant-local-file", ["dxf", "3dpdf"], async (event, filePath) => {
  const resolved = path.resolve(String(filePath || ""));
  const win = rendererOwner(event.sender);
  if (moduleForPath(resolved) !== win.excelsisModuleName) {
    throw new Error("The selected file type does not match this viewer.");
  }
  await requireBoundedFile(
    resolved,
    win.excelsisModuleName === "dxf" ? MAX_CAD_INPUT_BYTES : MAX_PDF_INPUT_BYTES,
    "Selected file",
  );
  return grantFilePath(event.sender.id, resolved);
});

handleTrusted("fs:claim-file", ["3dpdf"], (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  return claimFileForWebContents(event.sender.id, resolved);
});

handleTrusted("fs:claim-dxf", ["dxf"], (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "dxf");
  return claimFileForWebContents(event.sender.id, resolved);
});

// Pure read, does not claim: lets a window ask "is this file open in some
// OTHER window right now" so prev/next can skip over it instead of loading
// it read-only.
handleTrusted("fs:is-file-open-elsewhere", ["dxf", "3dpdf"], (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, rendererOwner(event.sender).excelsisModuleName);
  const owner = ownerForPath(normalizePath(resolved));
  return (!!owner && owner.webContentsId !== event.sender.id) || viewerWorkspaces.isOpenElsewhere(resolved, event.sender);
});

// Used by the renderer's drag-and-drop handler when the dropped file's folder
// differs from what this window already shows (a same-window navigation
// wouldn't make sense, since each window's prev/next is scoped to one folder).
// Focuses an existing window for that file if one is already open, otherwise
// opens a new one.
handleTrusted("app:open-file-in-window", ["dxf", "3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath);
  const moduleName = moduleForPath(resolved);
  if (!moduleName) return { ok: false, error: "Unsupported file type." };
  const win = rendererOwner(event.sender);
  if (moduleName !== win.excelsisModuleName) {
    return { ok: false, error: "The selected file belongs to another viewer." };
  }
  if (!(await pathExists(resolved))) return { ok: false, error: "File not found." };
  await openFileInModule(moduleName, resolved);
  return { ok: true };
});

function releaseFileForWebContents(webContentsId) {
  if (fileActions.isBusy(webContentsId)) throw new Error("A file operation is in progress.");
  activeClaims.delete(webContentsId);
  broadcastLockStates();
  return { ok: true };
}

handleTrusted("fs:release-file", ["3dpdf"], (event) => {
  const result = releaseFileForWebContents(event.sender.id);
  settleDeletedView(event.sender.id, true);
  return result;
});

handleTrusted("fs:release-dxf", ["dxf"], (event) => {
  const result = releaseFileForWebContents(event.sender.id);
  settleDeletedView(event.sender.id, true);
  return result;
});

function assertCurrentFileAction(webContentsId, sourcePath, destinationPath) {
  const claim = activeClaims.get(webContentsId);
  const win = windowForWebContentsId(webContentsId);
  if (!win || win.isDestroyed() || !claim || claim.normalizedPath !== normalizePath(sourcePath)) {
    throw new Error("Only this window's current file can be renamed or deleted.");
  }
  const affected = new Set([sourcePath, destinationPath].filter(Boolean).map(normalizePath));
  for (const other of allRendererOwners()) {
    if (other.webContents.id === webContentsId) continue;
    const otherClaim = activeClaims.get(other.webContents.id);
    const otherPath = otherClaim?.path || pendingFileSets.get(other.webContents.id)?.path;
    if (otherPath && affected.has(normalizePath(otherPath))) {
      throw new Error("Close the other window showing this file before renaming or deleting it.");
    }
  }
  return claim.token;
}

async function changeCurrentFile(event, filePath, action, newName) {
  const sourcePath = requireFileCapability(event, filePath, rendererOwner(event.sender).excelsisModuleName);
  const result = await fileActions.run(event.sender.id, sourcePath, action, newName);
  if (result.canceled) return result;
  // The filesystem operation has succeeded. Keep all bookkeeping non-throwing
  // so a renderer never retries an already-completed rename/delete.
  for (const grants of grantedFilePaths.values()) {
    const hadAccess = grants.delete(normalizePath(sourcePath));
    if (hadAccess && action === "rename") grants.add(normalizePath(result.path));
  }
  pendingFileSets.delete(event.sender.id);
  if (action === "rename") {
    grantFilePath(event.sender.id, result.path);
    result.lockState = claimFileForWebContents(event.sender.id, result.path);
  } else releaseFileForWebContents(event.sender.id);
  await getRecentFiles().forget(sourcePath);
  if (action === "rename") await getRecentFiles().remember(result.path);
  broadcastRecentFilesChanged();
  for (const win of allRendererOwners()) {
    if (!win.isDestroyed() && win.webContents.id !== event.sender.id) {
      win.webContents.send("app:files-changed", { ...result, oldPath: sourcePath });
    }
  }
  if (action === "rename") viewerWorkspaces.changed(event.sender, action, result.path);
  else {
    // The renderer now opens the folder's next file (its claim relabels this
    // view) or releases an empty view (which removes it). A fixed short delay
    // could close a tile that was still opening the next file.
    settleDeletedView(event.sender.id, false);
    const timer = setTimeout(() => settleDeletedView(event.sender.id, true), DELETED_VIEW_FALLBACK_MS);
    pendingDeletedViews.set(event.sender.id, { path: sourcePath, timer });
  }
  return result;
}

function settleDeletedView(webContentsId, removeView) {
  const pending = pendingDeletedViews.get(webContentsId);
  if (!pending) return;
  pendingDeletedViews.delete(webContentsId);
  clearTimeout(pending.timer);
  // changed() leaves a view alone once it shows a different path.
  if (removeView) viewerWorkspaces.changed(webContentsId, "delete", null, pending.path);
}

handleTrusted("fs:rename-current-file", ["dxf", "3dpdf"], (event, filePath, newName) =>
  changeCurrentFile(event, filePath, "rename", newName));
handleTrusted("fs:delete-current-file", ["dxf", "3dpdf"], (event, filePath) =>
  changeCurrentFile(event, filePath, "delete"));

handleTrusted("fs:cut-current-file", ["dxf", "3dpdf"], async (event, filePath) => {
  const sourcePath = requireFileCapability(event, filePath, rendererOwner(event.sender).excelsisModuleName);
  if (clipboardCuts.isStarting()) throw new Error("Another Cut is being prepared.");
  const claim = activeClaims.get(event.sender.id);
  if (!claim || claim.normalizedPath !== normalizePath(sourcePath)) throw new Error("Only this window’s current file can be cut.");
  if (clipboardCuts.isLocked(sourcePath)) return clipboardCuts.cancel(event.sender.id, sourcePath);
  assertCurrentFileAction(event.sender.id, sourcePath, null);
  return viewerWorkspaces.cutFile(event.sender, sourcePath, () => clipboardCuts.start(event.sender.id, sourcePath));
});

handleTrusted("fs:read-dxf", ["dxf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "dxf");
  await requireBoundedFile(resolved, MAX_CAD_INPUT_BYTES, "CAD input");
  if (!isDwgPath(resolved)) {
    const text = decodeDxfBuffer(await fs.readFile(resolved));
    await rememberRecentFile(resolved);
    return text;
  }
  const convertedPath = await convertedDxfPath(resolved, {
    converterPath: assetPath("third_party", "libredwg", "dwg2dxf.exe"),
    cacheRoot: path.join(app.getPath("userData"), "DwgCache"),
    processGuardPath: nativeProcessGuardPath(),
  });
  await requireBoundedFile(convertedPath, 512 * 1024 * 1024, "Converted DXF");
  const text = decodeDxfBuffer(await fs.readFile(convertedPath));
  await rememberRecentFile(resolved);
  return text;
});
handleTrusted("fs:read-binary-file", ["3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  await requireBoundedFile(resolved, MAX_PDF_INPUT_BYTES, "PDF input");
  const bytes = await fs.readFile(resolved);
  await rememberRecentFile(resolved);
  return bytes;
});
handleTrusted("prc:is-file", ["3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  await requireBoundedFile(resolved, MAX_PDF_INPUT_BYTES, "PDF input");
  return isPdfPath(resolved) && fileContainsPrcMarker(resolved);
});
handleTrusted("3d:detect-file", ["3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  await requireBoundedFile(resolved, MAX_PDF_INPUT_BYTES, "PDF input");
  return isPdfPath(resolved) ? detectEmbedded3dMarker(resolved) : null;
});
handleTrusted("prc:decode-file", ["3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  await requireBoundedFile(resolved, MAX_PDF_INPUT_BYTES, "3D PDF input");
  const exporterPath = nanoPrcExporterPath();
  if (!exporterPath) throw new Error("The nanoPRC decoder is not installed.");
  const result = await decodePrcFile({
    filePath: resolved,
    exporterPath,
    cacheRoot: path.join(app.getPath("userData"), "NanoPrcCache"),
    processGuardPath: nativeProcessGuardPath(),
  });
  await rememberRecentFile(resolved);
  return result;
});
handleTrusted("u3d:decode-stream", ["3dpdf"], async (event, filePath, u3dBytes) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  await requireBoundedFile(resolved, MAX_PDF_INPUT_BYTES, "3D PDF input");
  const runtimePaths = u3dRuntimePaths();
  if (!runtimePaths) throw new Error("The U3D decoder is not installed.");
  return decodeU3dStream({
    u3dBytes,
    runtimePaths,
    cacheRoot: path.join(app.getPath("userData"), "U3dCache"),
    processGuardPath: nativeProcessGuardPath(),
  });
});

function boundedPdfOutput(bytes) {
  const outputBytes = Buffer.from(bytes);
  if (!outputBytes.length || outputBytes.length > MAX_PDF_SAVE_BYTES) {
    throw new Error("PDF output exceeds the 512 MiB safety limit.");
  }
  return outputBytes;
}

handleTrusted("fs:write-pdf", ["3dpdf"], async (event, filePath, bytes) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  requireWriteClaim(event.sender.id, resolved);
  const outputBytes = boundedPdfOutput(bytes);
  await fs.writeFile(resolved, outputBytes);
  broadcastFileSaved(resolved, event.sender.id);
  await rememberRecentFile(resolved);
  return { ok: true, path: resolved, name: path.basename(resolved) };
});

async function savePdfAs(event, filePath, bytes, suggestedName, copyOnly = false) {
  const sourcePath = requireFileCapability(event, filePath, "3dpdf");
  const initialClaim = activeClaims.get(event.sender.id);
  if (copyOnly && initialClaim?.normalizedPath !== normalizePath(sourcePath)) throw new Error("Only the current PDF can be transformed.");
  const outputBytes = boundedPdfOutput(bytes);
  const owner = nativeOwner(event.sender);
  const parsedSource = path.parse(sourcePath);
  const defaultName = path.basename(String(suggestedName || "document.pdf"));
  const result = await dialog.showSaveDialog(owner, {
    title: copyOnly ? "Save transformed PDF copy (new filename required)" : "Save PDF as",
    defaultPath: path.join(
      parsedSource.dir,
      defaultName.toLowerCase().endsWith(".pdf") ? defaultName : `${defaultName}.pdf`,
    ),
    filters: [{ name: "PDF documents", extensions: ["pdf"] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  const requestedPath = result.filePath.toLowerCase().endsWith(".pdf")
    ? result.filePath
    : `${result.filePath}.pdf`;
  const outputPath = path.resolve(requestedPath);
  if (copyOnly) {
    requireFileCapability(event, sourcePath, "3dpdf");
    if (activeClaims.get(event.sender.id)?.token !== initialClaim.token) throw new Error("The current PDF changed while saving. Please try again.");
    if (normalizePath(outputPath) === normalizePath(sourcePath)) throw new Error("Choose a new filename. The original PDF cannot be overwritten by Mirror/Scale.");
  }
  const existingOwner = ownerForPath(normalizePath(outputPath));
  if ((existingOwner && existingOwner.webContentsId !== event.sender.id) || viewerWorkspaces.isOpenElsewhere(outputPath, event.sender)) {
    throw new Error("That PDF is open in another ExcelsisView window.");
  }
  const previousClaim = activeClaims.get(event.sender.id);
  const lockState = claimFileForWebContents(event.sender.id, outputPath, { updateWorkspace: false });
  try {
    await fs.writeFile(outputPath, outputBytes, copyOnly ? { flag: "wx" } : undefined);
  } catch (error) {
    if (previousClaim) activeClaims.set(event.sender.id, previousClaim);
    else activeClaims.delete(event.sender.id);
    broadcastLockStates();
    if (copyOnly && error.code === "EEXIST") throw new Error("That file already exists. Choose a new filename for the transformed copy.");
    throw error;
  }
  broadcastFileSaved(outputPath, event.sender.id);
  const fileSet = await fileSetForFile(outputPath, "3dpdf");
  grantFileSet(event.sender.id, fileSet);
  viewerWorkspaces.identity(event.sender.id, outputPath, fileSet);
  await rememberRecentFile(outputPath);
  return {
    ok: true,
    path: outputPath,
    name: path.basename(outputPath),
    files: fileSet.files,
    index: fileSet.index,
    lockState,
  };
}
handleTrusted("fs:save-pdf-as", ["3dpdf"], (event, filePath, bytes, suggestedName) => savePdfAs(event, filePath, bytes, suggestedName));
handleTrusted("fs:save-pdf-transformed-copy", ["3dpdf"], (event, filePath, bytes, suggestedName) => savePdfAs(event, filePath, bytes, suggestedName, true));

handleTrusted("fs:list-dxf-folder", ["dxf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "dxf");
  const files = await filesInFolder(path.dirname(resolved), path.extname(resolved));
  grantFileSet(event.sender.id, { path: resolved, files });
  const index = Math.max(0, files.findIndex((file) => normalizePath(file.path) === normalizePath(resolved)));
  return { files, index };
});

handleTrusted("fs:list-pdf-folder", ["3dpdf"], async (event, filePath) => {
  const resolved = requireFileCapability(event, filePath, "3dpdf");
  const fileSet = await fileSetForFile(resolved, "3dpdf");
  requireFileCapability(event, resolved, "3dpdf");
  grantFileSet(event.sender.id, fileSet);
  return fileSet;
});

handleTrusted("fs:write-dxf", ["dxf"], async (event, filePath, text) => {
  const resolved = requireFileCapability(event, filePath, "dxf");
  requireWriteClaim(event.sender.id, resolved);
  requireBoundedDxfText(text);
  await fs.writeFile(resolved, encodeDxfTextForWrite(text));
  broadcastFileSaved(resolved, event.sender.id);
  await rememberRecentFile(resolved);
  return { ok: true };
});

handleTrusted("fs:save-dxf-as", ["dxf"], async (event, filePath, text) => {
  const sourcePath = requireFileCapability(event, filePath, "dxf");
  requireBoundedDxfText(text);
  const dialogOwner = nativeOwner(event.sender);
  const parsedSource = path.parse(sourcePath);
  const result = await dialog.showSaveDialog(dialogOwner, {
    title: "Save DXF as",
    defaultPath: path.join(parsedSource.dir, `${parsedSource.name}.dxf`),
    filters: [{ name: "DXF drawings", extensions: ["dxf"] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  const requestedPath = result.filePath.toLowerCase().endsWith(".dxf")
    ? result.filePath
    : `${result.filePath}.dxf`;
  const outputPath = path.resolve(requestedPath);
  const existingOwner = ownerForPath(normalizePath(outputPath));
  if ((existingOwner && existingOwner.webContentsId !== event.sender.id) || viewerWorkspaces.isOpenElsewhere(outputPath, event.sender)) {
    throw new Error("That DXF is open in another ExcelsisView window.");
  }
  const previousClaim = activeClaims.get(event.sender.id);
  if (!isDwgPath(sourcePath)) claimFileForWebContents(event.sender.id, outputPath, { updateWorkspace: false });
  try {
    await fs.writeFile(outputPath, encodeDxfTextForWrite(text));
  } catch (error) {
    if (previousClaim) activeClaims.set(event.sender.id, previousClaim);
    else activeClaims.delete(event.sender.id);
    broadcastLockStates();
    throw error;
  }
  broadcastFileSaved(outputPath, event.sender.id);
  const fileSet = await fileSetForFile(outputPath, "dxf");
  grantFileSet(event.sender.id, fileSet);
  await rememberRecentFile(outputPath);
  if (isDwgPath(sourcePath)) {
    createDxfWindow(fileSet);
    return { ok: true, openedInDxf: true, path: outputPath, name: path.basename(outputPath) };
  }
  viewerWorkspaces.identity(event.sender.id, outputPath, fileSet);
  return {
    ok: true,
    path: outputPath,
    name: path.basename(outputPath),
    files: fileSet.files,
    index: fileSet.index,
  };
});

for (const [channel, suffix] of [
  ["fs:write-dxf-fixed-copy", "_fixed"],
  ["fs:write-dxf-fixed-al-copy", "_fixedAL"],
  ["fs:write-dxf-scale-copy", "_scaled"],
]) {
  handleTrusted(channel, ["dxf"], async (event, filePath, text) => {
    const resolved = requireFileCapability(event, filePath, "dxf");
    requireWriteClaim(event.sender.id, resolved);
    const result = await writeDxfSiblingCopy(resolved, text, suffix);
    grantFileSet(event.sender.id, result);
    return result;
  });
}
handleTrusted("fs:write-dxf-mirror-copy", ["dxf"], async (event, filePath, text) => {
  const resolved = requireFileCapability(event, filePath, "dxf");
  requireWriteClaim(event.sender.id, resolved);
  requireBoundedDxfText(text);
  if (isDwgPath(resolved)) {
    throw new Error("DWG converted views are read-only.");
  }
  const parsed = path.parse(resolved);
  const mirrorPath = path.join(parsed.dir, `${parsed.name}_mirror.dxf`);
  await fs.writeFile(mirrorPath, encodeDxfTextForWrite(text));
  const files = await dxfFilesInFolder(parsed.dir);
  grantFileSet(event.sender.id, { path: mirrorPath, files });
  const index = Math.max(0, files.findIndex((file) => normalizePath(file.path) === normalizePath(mirrorPath)));
  return { path: mirrorPath, name: path.basename(mirrorPath), files, index };
});

function configureSessionSecurity() {
  const appSession = session.defaultSession;
  appSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  appSession.setPermissionCheckHandler(() => false);
  appSession.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try {
      const protocol = new URL(details.url).protocol;
      allowed = protocol === `${APP_SCHEME}:` || protocol === "data:" || protocol === "blob:" ||
        protocol === "devtools:";
    } catch {
      allowed = false;
    }
    callback({ cancel: !allowed });
  });
  appSession.webRequest.onHeadersReceived((details, callback) => {
    if (!details.url.startsWith(`${APP_SCHEME}:`)) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [CONTENT_SECURITY_POLICY],
      },
    });
  });
}

app.whenReady().then(async () => {
  registerApplicationProtocol();
  configureSessionSecurity();
  // Queue this instance's own Explorer verb file before the slower startup
  // checks; the other selected files arrive meanwhile as second instances.
  let explorerVerb = false;
  if (!pdfThumbnailRequest) {
    explorerVerb = routeMergeArgs(process.argv.slice(1));
    if (!explorerVerb) {
      const batchPrintPaths = await findBatchPrintArgs(process.argv.slice(1));
      if (batchPrintPaths) {
        queueBatchPrint(batchPrintPaths);
        explorerVerb = true;
      }
    }
  }
  try {
    // The Explorer PDF-thumbnail helper only loads the ASAR-protected PDF.js
    // renderer. It never executes the external CAD/PRC runtimes, so hashing
    // those large binaries for every thumbnail request only delays Explorer.
    if (!pdfThumbnailRequest) await verifyExternalRuntimeIntegrity();
  } catch (error) {
    console.error(error);
    dialog.showErrorBox(
      `${APP_NAME} integrity check failed`,
      "The installed runtime files were changed or are incomplete. Reinstall ExcelsisView.",
    );
    app.exit(1);
    return;
  }
  if (pdfThumbnailRequest) {
    try {
      await renderPdfThumbnail(pdfThumbnailRequest);
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
    return;
  }
  Menu.setApplicationMenu(null);
  const networkCachePolicy = await ensureNetworkThumbnailPolicy({
    platform: process.platform, isPackaged: app.isPackaged,
    isThumbnailHelper: !!pdfThumbnailRequest, isPrimaryInstance: gotLock,
    systemRoot: path.resolve(String(process.env.SystemRoot || "C:\\Windows")),
    resourcesPath: process.resourcesPath, userDataPath: app.getPath("userData"),
    execute: execFileAsync, fileSystem: fs,
  });
  if (networkCachePolicy.status === "not-changed") {
    console.warn("Network thumbnail cache policy was not changed; an existing policy or Windows permissions may prevent configuration.");
  }
  openStartupGate();
  if (explorerVerb) return;
  const openArgs = await findOpenArgs(process.argv.slice(1));
  if (openArgs.length) {
    for (const openArg of openArgs) await openFileInModule(openArg.moduleName, openArg.filePath);
  } else {
    showLauncherWindow();
  }
});

app.on("second-instance", async (_event, argv) => {
  if (routeMergeArgs(argv)) return;
  const batchPrintPaths = await findBatchPrintArgs(argv);
  if (batchPrintPaths) {
    queueBatchPrint(batchPrintPaths);
    return;
  }
  const openArgs = await findOpenArgs(argv);
  if (openArgs.length) for (const openArg of openArgs) await openFileInModule(openArg.moduleName, openArg.filePath);
  else showLauncherWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) showLauncherWindow();
});
