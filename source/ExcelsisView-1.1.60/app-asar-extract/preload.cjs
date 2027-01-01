const { contextBridge, ipcRenderer, webUtils } = require("electron");

function onAppChannel(channel, callback) {
  const listener = (_event, state) => callback(state);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  const bytes = value instanceof Uint8Array
    ? value
    : Uint8Array.from(value?.data || value || []);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

async function grantPathForFile(file) {
  const filePath = webUtils.getPathForFile(file);
  if (!filePath) return null;
  return ipcRenderer.invoke("fs:grant-local-file", filePath);
}

contextBridge.exposeInMainWorld("excelsisApp", {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  openModule: (moduleName, options) => ipcRenderer.invoke("app:open-module", moduleName, options),
});

contextBridge.exposeInMainWorld("excelsisUpdater", {
  getCatalog: () => ipcRenderer.invoke("update:get-catalog"),
  install: (productKey) => ipcRenderer.invoke("update:download-and-run", productKey),
  installMacros: () => ipcRenderer.invoke("update:install-macros"),
  onProgress: (callback) => onAppChannel("update:progress", callback),
});

contextBridge.exposeInMainWorld("excelsisRecents", {
  list: () => ipcRenderer.invoke("recents:list"),
  open: (id) => ipcRenderer.invoke("recents:open", id),
  onChanged: (callback) => onAppChannel("recents:changed", callback),
});

contextBridge.exposeInMainWorld("excelsisWorkspace", {
  getState: () => ipcRenderer.invoke("workspace:state"),
  action: (action, id) => ipcRenderer.invoke("workspace:action", action, id),
  report: state => ipcRenderer.invoke("workspace:document-state", state),
  openFiles: paths => ipcRenderer.invoke("workspace:open", paths),
  onChanged: callback => onAppChannel("workspace:changed", callback),
  onMenuChanged: callback => onAppChannel("workspace:menu-changed", callback),
});

contextBridge.exposeInMainWorld("dxfApp", {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  getInitialFileSet: () => ipcRenderer.invoke("app:get-initial-file-set"),
  claimFile: (filePath) => ipcRenderer.invoke("fs:claim-dxf", filePath),
  releaseFile: () => ipcRenderer.invoke("fs:release-dxf"),
  renameFile: (filePath, newName) => ipcRenderer.invoke("fs:rename-current-file", filePath, newName),
  deleteFile: (filePath) => ipcRenderer.invoke("fs:delete-current-file", filePath),
  cutFile: (filePath) => ipcRenderer.invoke("fs:cut-current-file", filePath),
  onCutState: (callback) => onAppChannel("app:file-cut-state", callback),
  onFilesChanged: (callback) => onAppChannel("app:files-changed", callback),
  readFile: (filePath) => ipcRenderer.invoke("fs:read-dxf", filePath),
  writeFile: (filePath, text) => ipcRenderer.invoke("fs:write-dxf", filePath, text),
  saveAs: (filePath, text) => ipcRenderer.invoke("fs:save-dxf-as", filePath, text),
  writeFixedCopy: (filePath, text) => ipcRenderer.invoke("fs:write-dxf-fixed-copy", filePath, text),
  writeFixedALCopy: (filePath, text) => ipcRenderer.invoke("fs:write-dxf-fixed-al-copy", filePath, text),
  writeMirrorCopy: (filePath, text) => ipcRenderer.invoke("fs:write-dxf-mirror-copy", filePath, text),
  writeScaleCopy: (filePath, text) => ipcRenderer.invoke("fs:write-dxf-scale-copy", filePath, text),
  listDxfFolder: (filePath) => ipcRenderer.invoke("fs:list-dxf-folder", filePath),
  isFileOpenElsewhere: (filePath) => ipcRenderer.invoke("fs:is-file-open-elsewhere", filePath),
  openFileInWindow: (filePath) => ipcRenderer.invoke("app:open-file-in-window", filePath),
  getPathForFile: grantPathForFile,
  onFileState: (callback) => onAppChannel("app:file-state", callback),
  onFileSaved: (callback) => onAppChannel("app:file-saved", callback),
});

contextBridge.exposeInMainWorld("pdfApp", {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  getInitialFileSet: () => ipcRenderer.invoke("app:get-initial-file-set"),
  claimFile: (filePath) => ipcRenderer.invoke("fs:claim-file", filePath),
  releaseFile: () => ipcRenderer.invoke("fs:release-file"),
  listFolder: (filePath) => ipcRenderer.invoke("fs:list-pdf-folder", filePath),
  isFileOpenElsewhere: (filePath) => ipcRenderer.invoke("fs:is-file-open-elsewhere", filePath),
  renameFile: (filePath, newName) => ipcRenderer.invoke("fs:rename-current-file", filePath, newName),
  deleteFile: (filePath) => ipcRenderer.invoke("fs:delete-current-file", filePath),
  cutFile: (filePath) => ipcRenderer.invoke("fs:cut-current-file", filePath),
  onCutState: (callback) => onAppChannel("app:file-cut-state", callback),
  readFile: async (filePath) => toArrayBuffer(await ipcRenderer.invoke("fs:read-binary-file", filePath)),
  detect3d: (filePath) => ipcRenderer.invoke("3d:detect-file", filePath),
  isPrc: (filePath) => ipcRenderer.invoke("prc:is-file", filePath),
  decodePrc: async (filePath) => {
    const result = await ipcRenderer.invoke("prc:decode-file", filePath);
    return { ...result, mesh: toArrayBuffer(result.mesh) };
  },
  decodeU3d: async (filePath, u3dBytes) => {
    const result = await ipcRenderer.invoke("u3d:decode-stream", filePath, u3dBytes);
    return { ...result, mesh: toArrayBuffer(result.mesh) };
  },
  writeFile: (filePath, bytes) => ipcRenderer.invoke("fs:write-pdf", filePath, bytes),
  copyPdfGraphics: (bytes, objects) => ipcRenderer.invoke("pdf-tools:copy-graphics",bytes,objects),
  readPdfGraphics: () => ipcRenderer.invoke("pdf-tools:paste-graphics"),
  codexOcrStatus: () => ipcRenderer.invoke("pdf-tools:codex-ocr-status"),
  recognizePdfWithCodex: bytes => ipcRenderer.invoke("pdf-tools:codex-ocr",bytes),
  cancelPdfCodexOcr: () => ipcRenderer.invoke("pdf-tools:codex-ocr-cancel"),
  exportPdfCopy: (bytes,label,format) => ipcRenderer.invoke("pdf-tools:export",bytes,label,format),
  searchPdfFolder: (method,id,page) => ipcRenderer.invoke("pdf-tools:folder-search",method,id,page),
  onPdfPageResult: (callback) => onAppChannel("pdf-tools:page-result",callback),
  recoverPdf: (method,path,record) => ipcRenderer.invoke("pdf-tools:recovery",method,path,record),
  openPrintPreview: (filePath, bytes, label, options) => ipcRenderer.invoke(
    "print:open-preview",
    filePath,
    bytes,
    label,
    options,
  ),
  saveAs: (filePath, bytes, suggestedName) => ipcRenderer.invoke(
    "fs:save-pdf-as",
    filePath,
    bytes,
    suggestedName,
  ),
  saveTransformedCopy: (filePath, bytes, suggestedName) => ipcRenderer.invoke(
    "fs:save-pdf-transformed-copy", filePath, bytes, suggestedName,
  ),
  getPathForFile: grantPathForFile,
  openFileInWindow: (filePath) => ipcRenderer.invoke("app:open-file-in-window", filePath),
  onFileState: (callback) => onAppChannel("app:file-state", callback),
  onFileSaved: (callback) => onAppChannel("app:file-saved", callback),
});
