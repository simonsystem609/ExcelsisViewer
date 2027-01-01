import {
  boundsFromPoints,
  clamp,
  cropImageData,
  dominantForegroundColor,
  expandBounds,
  imageCropBoxFromBounds,
  normalizeBounds,
  ocrLineRegionsFromBlocks,
  parseTsvWordBoxes,
} from "./pdf-image-tools.mjs";
import { createWorkerTaskClient } from "../shared/worker-client.mjs";
import {
  editedSingleLineWidth,
  fittedTracking,
  pdfTextMetricFromItem,
  typographyFromPdfTextMetrics,
} from "./pdf-text-metrics.mjs";
import { removePageText, type3EncodingKey } from "./pdf-content-edit.mjs";
import { editPagePaint, itemTransform, matchedPaints } from "./pdf-paint-edit.mjs";
import { createPageHitIndex, hitAt, hoveredItems, layersAt, overlapsBox, paintGeometry, placeLayerBadges, snapMove, viewBounds, wordAtPointer } from "./pdf-selection.mjs";
import { createPdfCommandMenu, menuCommand } from "./pdf-command-menu.mjs";
import { askPdfAction } from "./pdf-action-dialog.mjs";
import { clipboardObject, graphicExtents, graphicPlacement, isReview, paintShape, pathForShape, validClipboardObject } from "./pdf-shapes.mjs";
import {
  classifyRecognizedWords, discoverNativeText, mightBeLetter, paintedWordPositions, reliableOcrWords,
  refinePaintTargets, splitNativeWords, trackWordLayout, undoOcrRotation,
} from "./pdf-text-discovery.mjs";

const ITEM_STYLE = ["fillColor","strokeEnabled","graphicAngle","flipX","flipY","clip","note","alignment","replaceAsset","underline","strike","textBox"];
const decorations=object=>[object.underline && "underline",object.strike && "line-through"].filter(Boolean).join(" ") || "none";
const textStyles={
  bold: {key:"fontWeight",on:"700",off:"400"},
  italic: {key:"fontStyle",on:"italic",off:"normal"},
  underline: {key:"underline",on:true,off:false},
  strike: {key:"strike",on:true,off:false},
};

const MAX_NATIVE_OBJECTS_PER_PAGE = 3000;
const EXTRA_DRAWING_PATHS_PER_DOCUMENT = 80000;
const MAX_EDIT_PIXELS = 8_000_000;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MIN_OBJECT_SIZE = 2;
const EDIT_RENDER_SCALE = 3;
const OCR_RENDER_SCALE = 4;
const HISTORY_LIMIT = 100;
const OCR_UNCERTAIN_CONFIDENCE = 70;
const MAX_SEGMENTED_OBJECTS = 120;
const EDITOR_FONT_FAMILIES = {
  sans: "Excelsis Liberation Sans",
  light: "Excelsis Roboto Light",
  serif: "Excelsis Liberation Serif",
  mono: "Excelsis Liberation Mono",
};
const EDITOR_FONT_FILES = {
  "sans:400:normal": "LiberationSans-Regular.ttf",
  "sans:700:normal": "LiberationSans-Bold.ttf",
  "sans:400:italic": "LiberationSans-Italic.ttf",
  "sans:700:italic": "LiberationSans-BoldItalic.ttf",
  "light:400:normal": "Roboto-Light.ttf",
  "light:700:normal": "Roboto-Bold.ttf",
  "light:400:italic": "Roboto-LightItalic.ttf",
  "light:700:italic": "Roboto-BoldItalic.ttf",
  "serif:400:normal": "LiberationSerif-Regular.ttf",
  "serif:700:normal": "LiberationSerif-Bold.ttf",
  "serif:400:italic": "LiberationSerif-Italic.ttf",
  "serif:700:italic": "LiberationSerif-BoldItalic.ttf",
  "mono:400:normal": "LiberationMono-Regular.ttf",
  "mono:700:normal": "LiberationMono-Bold.ttf",
  "mono:400:italic": "LiberationMono-Italic.ttf",
  "mono:700:italic": "LiberationMono-BoldItalic.ttf",
};
const EDITOR_FONT_CANDIDATES = Object.keys(EDITOR_FONT_FILES).map((key) => {
  const [family, weight, style] = key.split(":");
  return { family, weight, style };
});

function editorFontKey(object) {
  return `${object.fontFamily || "sans"}:${object.fontWeight || "400"}:${object.fontStyle || "normal"}`;
}

function editorFontFamily(object) {
  if (object.useNativeFont && object.nativeFontFamily) return object.nativeFontFamily;
  return EDITOR_FONT_FAMILIES[object.fontFamily] || EDITOR_FONT_FAMILIES.sans;
}

function editorCanvasFont(object, size = object.fontSize) {
  const family = editorFontFamily(object);
  return `${object.fontStyle || "normal"} ${object.fontWeight || "400"} ${Math.max(1, size)}px "${family}"`;
}

function copyBounds(bounds) {
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };
}

function boundsEqual(first, second) {
  return ["x", "y", "width", "height"].every(
    (key) => Math.abs(first[key] - second[key]) < 0.001,
  );
}

function textFromOperatorArguments(args) {
  let result = "";
  const visit = (value) => {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === "object" && typeof value.unicode === "string") {
      result += value.unicode;
    }
  };
  visit(args);
  return result;
}

function hexToRgb(hex) {
  const normalized = /^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : "111111";
  return [
    parseInt(normalized.slice(0, 2), 16) / 255,
    parseInt(normalized.slice(2, 4), 16) / 255,
    parseInt(normalized.slice(4, 6), 16) / 255,
  ];
}

function imageDataFromCanvas(canvas) {
  return canvas.getContext("2d", { willReadFrequently: true }).getImageData(
    0,
    0,
    canvas.width,
    canvas.height,
  );
}

function imageDataCanvas(imageData) {
  const canvas = document.createElement("canvas");
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext("2d").putImageData(
    imageData instanceof ImageData
      ? imageData
      : new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height),
    0,
    0,
  );
  return canvas;
}

function imageDataToDataUrl(imageData) {
  return imageDataCanvas(imageData).toDataURL("image/png");
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The selected image could not be decoded."));
    image.src = dataUrl;
  });
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("Could not read image."));
    reader.readAsDataURL(file);
  });
}

async function cropImageDataUrl(dataUrl, originalBounds, croppedBounds) {
  const image = await loadImage(dataUrl);
  const sourceBox = imageCropBoxFromBounds(
    originalBounds,
    croppedBounds,
    image.naturalWidth,
    image.naturalHeight,
  );
  const canvas = document.createElement("canvas");
  canvas.width = sourceBox.width;
  canvas.height = sourceBox.height;
  canvas.getContext("2d").drawImage(
    image,
    sourceBox.left,
    sourceBox.top,
    sourceBox.width,
    sourceBox.height,
    0,
    0,
    sourceBox.width,
    sourceBox.height,
  );
  return canvas.toDataURL("image/png");
}

function dataUrlBytes(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function cleanOcrText(text) {
  return String(text || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function operationSets(pdfjs) {
  const text = new Set([
    pdfjs.OPS.showText,
    pdfjs.OPS.showSpacedText,
    pdfjs.OPS.nextLineShowText,
    pdfjs.OPS.nextLineSetSpacingShowText,
  ].filter(Number.isFinite));
  const imageMasks = new Set([
    pdfjs.OPS.paintImageMaskXObject,
    pdfjs.OPS.paintImageMaskXObjectGroup,
    pdfjs.OPS.paintImageMaskXObjectRepeat,
    pdfjs.OPS.paintSolidColorImageMask,
  ].filter(Number.isFinite));
  const images = new Set([
    ...imageMasks,
    pdfjs.OPS.paintImageXObject,
    pdfjs.OPS.paintInlineImageXObject,
    pdfjs.OPS.paintInlineImageXObjectGroup,
    pdfjs.OPS.paintImageXObjectRepeat,
  ].filter(Number.isFinite));
  return { text, images, imageMasks };
}

function stateOf(object) {
  return {
    activated: object.activated,
    assetDataUrl: object.assetDataUrl,
    baselineOffset: object.baselineOffset,
    bounds: copyBounds(object.bounds),
    color: object.color,
    filled: object.filled,
    ...Object.fromEntries(ITEM_STYLE.map(key => [key, object[key]])),
    strokeWidth: object.strokeWidth,
    deleted: object.deleted,
    fontFamily: object.fontFamily,
    fontSize: object.fontSize,
    fontStyle: object.fontStyle,
    fontWeight: object.fontWeight,
    horizontalScale: object.horizontalScale,
    letterSpacing: object.letterSpacing,
    lineHeight: object.lineHeight,
    opacity: object.opacity,
    removed: object.removed,
    renderMode: object.renderMode,
    rotation: object.rotation,
    sourceTextWidth: object.sourceTextWidth,
    text: object.text,
    textInsetX: object.textInsetX,
    useNativeFont: object.useNativeFont,
  };
}

function statesEqual(first, second) {
  return (
    first.activated === second.activated
    && first.assetDataUrl === second.assetDataUrl
    && first.baselineOffset === second.baselineOffset
    && first.color === second.color
    && first.filled === second.filled
    && ITEM_STYLE.every(key => first[key] === second[key])
    && first.strokeWidth === second.strokeWidth
    && first.deleted === second.deleted
    && first.fontFamily === second.fontFamily
    && first.fontSize === second.fontSize
    && first.fontStyle === second.fontStyle
    && first.fontWeight === second.fontWeight
    && first.horizontalScale === second.horizontalScale
    && first.letterSpacing === second.letterSpacing
    && first.lineHeight === second.lineHeight
    && first.opacity === second.opacity
    && first.removed === second.removed
    && first.renderMode === second.renderMode
    && first.rotation === second.rotation
    && first.sourceTextWidth === second.sourceTextWidth
    && first.text === second.text
    && first.textInsetX === second.textInsetX
    && first.useNativeFont === second.useNativeFont
    && boundsEqual(first.bounds, second.bounds)
  );
}

export function createPdfEditor({
  pdfjs,
  getCurrentPage,
  getEntries,
  getSourceBytes,
  getSourceLabel,
  onStatus,
  onBusyChange,
  onChange,
  onPageAction,
  clipboard,
  undoDocument,
  redoDocument,
  hasPageUndo,
  hasPageRedo,
} = {}) {
  const editorBar = document.getElementById("pdfEditorBar");
  const selectButton = document.getElementById("pdfEditSelect");
  const controls = Object.fromEntries(["TextMode","ObjectsMode","PrimaryEdit","MoreButton","ToolHint","ToolCancel","ToolApply","LinkSize",
    "ShapeOutline","ShapeFillColor","TextAlignment","ShapeMenu","ReviewMenu"]
    .map(name => [name, document.getElementById("pdf"+name)]));
  const scroller = document.getElementById("pdfScroller");
  const addTextButton = document.getElementById("pdfAddText");
  const addImageButton = document.getElementById("pdfAddImage");
  const imageInput = document.getElementById("pdfImageFile");
  const ocrButton = document.getElementById("pdfOcrRegion");
  const undoButton = document.getElementById("pdfUndo");
  const redoButton = document.getElementById("pdfRedo");
  const deleteButton = document.getElementById("pdfDeleteObject");
  const objectKind = document.getElementById("pdfObjectKind");
  const widthInput = document.getElementById("pdfObjectWidth");
  const heightInput = document.getElementById("pdfObjectHeight");
  const textInput = document.getElementById("pdfObjectText");
  const fontSizeInput = document.getElementById("pdfFontSize");
  const fontFamilyInput = document.getElementById("pdfFontFamily");
  const fontVariantInput = document.getElementById("pdfFontVariant");
  const formatBar=document.getElementById("pdfTextFormat");
  const quickFont=document.getElementById("pdfQuickFont");
  const quickSize=document.getElementById("pdfQuickSize");
  const quickColor=document.getElementById("pdfQuickColor");
  const fontMatch=document.getElementById("pdfFontMatch");
  const underlineInput=document.getElementById("pdfUnderline"),strikeInput=document.getElementById("pdfStrike");
  const formatButtons=Array.from(formatBar.querySelectorAll("button[data-style]"));
  const characterSpacingInput = document.getElementById("pdfCharacterSpacing");
  const colorInput = document.getElementById("pdfObjectColor");
  const colorValue = document.getElementById("pdfObjectColorValue");
  const opacityInput = document.getElementById("pdfObjectOpacity");
  const propertiesPanel = document.getElementById("pdfSelectionProperties");
  const textProperties = document.getElementById("pdfTextProperties");
  const shapeProperties = document.getElementById("pdfShapeProperties");
  const shapeStrokeInput = document.getElementById("pdfShapeStroke");
  const shapeFillInput = document.getElementById("pdfShapeFill");
  const shapeBar=document.getElementById("pdfShapeFormat");
  const quickShape=Object.fromEntries(["Outline","StrokeColor","Stroke","Fill","FillColor"]
    .map(name=>[name,document.getElementById("pdfQuick"+name)]));
  const pen={color:"#d53f53",fillColor:"#d53f53",strokeWidth:1.5};
  const propertyHelp = document.getElementById("pdfPropertyHelp");
  const drawingTools = new Map([
    ["line", document.getElementById("pdfAddLine")],
    ["triangle", document.getElementById("pdfAddTriangle")],
    ["circle", document.getElementById("pdfAddCircle")],
    ["rectangle", document.getElementById("pdfAddRectangle")],
    ["ellipse", document.getElementById("pdfAddEllipse")],
    ["whiteout", document.getElementById("pdfWhiteout")],
  ]);
  const objectMenu = document.getElementById("pdfObjectMenu");
  const commandMenu = createPdfCommandMenu(objectMenu);
  const selectedGroup = new Set();
  const nativeDocumentCache = new WeakMap();
  let extraDrawingPaths = 0;
  const operationListCache = new WeakMap();
  const objects = new Map();
  const history = [];
  const redoHistory = [];
  const {
    text: textOperations,
    images: imageOperations,
    imageMasks: imageMaskOperations,
  } = operationSets(pdfjs);

  let nextObjectId = 1;
  let mode = "select";
  let editMode = "text";
  let revision = 0;
  let modeToken = 0;
  let hoverFrame = 0;
  let hoverEntry = null;
  let lastPointer = null;
  let nearby = [];
  let hoverFreeze = false;
  let drawingTextArea=false;
  let focusedTextArea=null;
  let rightAreaPointer=false;
  let abortDrag = null;
  let cropDraft = null;
  let placement = null;
  let temporaryTool = null;
  let matchStyle = null;
  let propertiesOpen = false;
  let snapGuides = true;
  let afterReplaceImage = null;
  let selectedObject = null;
  let readOnly = false;
  let busy = false;
  let controlBefore = null;
  let moveArmedObject = null;
  let cropModeObject = null;
  let inlineTextEditor = null;
  let pendingInlineEdit = null;
  let ocrWorkerPromise = null;
  let ocrTail = Promise.resolve();
  let showOcrProgress = false;
  let pageOcrTimer = 0;
  let pageOcrActive = false;
  let editorFontsPromise = null;
  const nativeFontPromises = new Map();
  const textMeasureCanvas = document.createElement("canvas");
  const textMeasureContext = textMeasureCanvas.getContext("2d");
  const imageWorker = createWorkerTaskClient(
    new URL("./pdf-image-worker.js", import.meta.url),
    {
      name: "excelsis-pdf-image",
      type: "classic",
      defaultTimeoutMs: 10 * 60 * 1000,
    },
  );

  function status(message) {
    onStatus?.(message);
  }

  function currentEntry() {
    const entries = getEntries?.() || [];
    return entries[clamp((Number(getCurrentPage?.()) || 1) - 1, 0, Math.max(0, entries.length - 1))] || null;
  }

  function closeObjectMenu() {
    commandMenu.close();
  }

  function setMoveArmed(object) {
    if (object && inlineTextEditor?.object === object) closeInlineTextEditor();
    const previous = moveArmedObject;
    moveArmedObject = object && object === selectedObject ? object : null;
    if (previous && previous !== moveArmedObject) refreshObject(previous);
    if (moveArmedObject) refreshObject(moveArmedObject);
    updateControls();
  }

  function setCropMode(object) {
    const previous = cropModeObject;
    cropDraft?.element.remove();
    cropDraft = null;
    cropModeObject = object && object === selectedObject && canCrop(object)
      ? object
      : null;
    if (cropModeObject) moveArmedObject = null;
    if (previous && previous !== cropModeObject) refreshObject(previous);
    if (cropModeObject) refreshObject(cropModeObject);
    updateControls();
  }

  function setToolbarMode(nextMode) {
    const switchingResize=mode==="resize-text" || nextMode==="resize-text";
    mode = nextMode;
    if (mode==="ocr") {selectObject(null);paintHover(true);}
    if (mode === "select") temporaryTool = null;
    editorBar?.classList.toggle("tool-open", mode !== "select");
    closeObjectMenu();
    selectButton?.setAttribute("aria-pressed", String(mode === "select"));
    addTextButton?.setAttribute("aria-pressed", String(mode === "text"));
    for (const [tool, button] of drawingTools) button?.setAttribute("aria-pressed", String(mode === tool));
    ocrButton?.setAttribute("aria-pressed", String(mode === "ocr"));
    for (const entry of getEntries?.() || []) {
      entry.editorLayer?.classList.toggle("region-mode", mode !== "select");
    }
    if (switchingResize && selectedObject) refreshObject(selectedObject);
  }

  function setEditMode(nextMode, { focus = false } = {}) {
    if (nextMode === editMode && (mode!=="select" || cropModeObject || matchStyle)) abortTool();
    if (nextMode !== editMode) {
      drawingTextArea=false;
      modeToken++;
      if (pendingInlineEdit) pendingInlineEdit.canceled = true;
      abortDrag?.();
      closeInlineTextEditor();
      selectObject(null);
      setCropMode(null);
      placement = null;
      matchStyle = null;
      editMode = nextMode;
      status("");
    }
    setToolbarMode("select");
    editorBar.dataset.editMode = editMode;
    controls.TextMode?.setAttribute("aria-pressed", String(editMode === "text"));
    controls.ObjectsMode?.setAttribute("aria-pressed", String(editMode === "objects"));
    if (focus) scroller?.focus({ preventScroll:true });
    updateControls();
    paintHover(true);
  }

  function changed() {
    revision++;
    closeObjectMenu();
    if (hoverEntry) hoverEntry.hitIndex = null;
    onChange?.(revision);
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    updateControls();
    onBusyChange?.();
  }

  function isDirty() {
    for (const object of objects.values()) {
      if (object.removed) continue;
      if (object.source !== "native" || object.activated) return true;
    }
    return false;
  }

  function updateHistoryControls() {
    if (undoButton) undoButton.disabled = readOnly || busy || (!history.length && !hasPageUndo?.());
    if (redoButton) redoButton.disabled = readOnly || busy || (!redoHistory.length && !hasPageRedo?.());
  }

  function updateControls() {
    const editable = !!selectedObject && !selectedObject.removed && !selectedObject.deleted;
    const textObject = editable && selectedObject.kind === "text";
    const textEditable = textObject && !selectedObject.locked && selectedObject.renderMode === "text";
    const shapeObject = editable && selectedObject.kind === "shape";
    const whiteout = editable && selectedObject.kind === "whiteout";
    const setValue = (control, value) => {
      // Keep incomplete decimal drafts, IME composition and the caret intact.
      if (!control) return;
      const id = selectedObject?.id || "";
      if (document.activeElement !== control || control.dataset.selectionId !== id) control.value = value;
      control.dataset.selectionId = id;
    };
    if (propertiesPanel) propertiesPanel.hidden = !editable || !propertiesOpen || !!editorBar?.hidden;
    const shapeStyle=mode==="select" ? shapeObject && !selectedObject.locked && selectedGroup.size<2
      && !isReview(selectedObject.shape) && selectedObject : temporaryTool?.style;
    shapeBar.hidden=!shapeStyle || readOnly || editMode!=="objects";
    if (!shapeBar.hidden) {
      const line=(mode==="select" ? shapeStyle.shape : mode)==="line";
      quickShape.Outline.parentElement.hidden=quickShape.Fill.parentElement.hidden=quickShape.FillColor.hidden=line;
      quickShape.Outline.checked=shapeStyle.strokeEnabled!==false;
      quickShape.Fill.checked=!!shapeStyle.filled;
      setValue(quickShape.StrokeColor,shapeStyle.color);
      setValue(quickShape.FillColor,shapeStyle.fillColor || shapeStyle.color);
      setValue(quickShape.Stroke,String(shapeStyle.strokeWidth));
      for (const field of Object.values(quickShape)) field.disabled=busy;
    }
    formatBar.hidden=!textObject || selectedObject.locked || selectedGroup.size>1 || readOnly || editMode!=="text" || mode!=="select";
    for (const control of [quickSize,quickFont,quickColor,...formatButtons]) control.disabled=busy || formatBar.hidden;
    if (!formatBar.hidden) {
      setValue(quickSize,String(Math.round(selectedObject.fontSize*100)/100));
      setValue(quickFont,selectedObject.fontFamily);
      setValue(quickColor,selectedObject.color);
      for (const button of formatButtons) {
        const {key,on}=textStyles[button.dataset.style];
        button.setAttribute("aria-pressed",String(selectedObject[key]===on));
      }
      const source=String(selectedObject.nativeFontName || "").replace(/^[A-Z]{6}\+/,"").slice(0,100);
      const family=EDITOR_FONT_FAMILIES[selectedObject.fontFamily]?.replace(/^Excelsis /,"") || "Liberation Sans";
      fontMatch.textContent=source ? `Original · ${source}   /   Editing · ${family}` : `Editing · ${family}`;
      quickFont.title=fontMatch.textContent;
    }
    underlineInput.checked=!!selectedObject?.underline;
    strikeInput.checked=!!selectedObject?.strike;
    underlineInput.disabled=strikeInput.disabled=!textEditable || busy || readOnly;
    controls.PrimaryEdit.hidden = !editable || mode !== "select";
    controls.PrimaryEdit.disabled = busy || readOnly || !!selectedObject?.locked;
    controls.PrimaryEdit.textContent = selectedGroup.size > 1 ? `${selectedGroup.size} items`
      : textObject ? "Edit text" : selectedObject?.note ? "Edit note" : canCrop(selectedObject) ? "Crop" : "Line and fill";
    controls.ToolCancel.hidden = mode === "select" && !cropModeObject && !matchStyle;
    controls.ToolApply.hidden = !cropDraft;
    controls.ShapeOutline.checked = selectedObject?.strokeEnabled !== false;
    setValue(controls.ShapeFillColor, selectedObject?.fillColor || selectedObject?.color || "#d53f53");
    setValue(controls.TextAlignment, selectedObject?.alignment || "left");
    document.getElementById("pdfTextAlignmentLabel").hidden = !textObject || !(selectedObject.textBox || selectedObject.text.includes("\n"));
    controls.ToolHint.textContent = moveArmedObject?.kind==="text" ? "Drag the selection to move · Esc to cancel"
      : selectedGroup.size > 1 ? `${selectedGroup.size} selected` : cropModeObject
      ? "Drag a crop frame. Apply or press Enter." : matchStyle ? "Select compatible items to apply the style."
        : mode !== "select" ? temporaryTool?.hint || (mode === "ocr" ? "Drag around the text." : mode==="text" ? "Click to place a text box or drag to set its size." : "Drag or click on a sheet.") : editable
          ? selectedObject.locked || (selectedObject.ocrUncertain ? "OCR · check this text"
            : selectedObject.kind==="text" ? "Double-click to edit · Drag to move" : itemLabel(selectedObject))
          : busy ? "Preparing selection…" : currentEntry()?.pendingPageText ? "Reading text locally…"
            : editMode === "text" ? "Double-click a word · Right-drag for area actions"
              : "Drag a picture or shape · Right-click for layers";
    controls.ToolHint.title=controls.ToolHint.textContent;
    if (textProperties) textProperties.hidden = !textObject;
    if (shapeProperties) shapeProperties.hidden = !shapeObject;
    if (shapeStrokeInput) { shapeStrokeInput.disabled = readOnly || busy || !shapeObject; setValue(shapeStrokeInput, shapeObject ? String(selectedObject.strokeWidth) : "1.5"); }
    if (shapeFillInput) { shapeFillInput.disabled = readOnly || busy || !shapeObject; shapeFillInput.checked = shapeObject && selectedObject.filled; }
    if (propertyHelp) propertyHelp.textContent = textObject
      ? "Formatting applies to the whole selection. Edited words use the closest available font. Use Match style to copy another word’s appearance."
      : whiteout
      ? "Covers every visible pixel in this area. This is a visual whiteout, not secure redaction. Undo restores it."
      : "Changes apply to the selected item. Drag a grip to move or resize.";
    for (const control of [selectButton, addTextButton, addImageButton, ocrButton, ...drawingTools.values()]) {
      if (control) control.disabled = readOnly || busy;
    }
    if (deleteButton) {
      deleteButton.hidden = !editable;
      deleteButton.disabled = readOnly || busy || !editable || !!selectedObject?.locked;
      deleteButton.textContent = selectedGroup.size > 1 ? `Delete ${selectedGroup.size}` : textObject ? "Delete text" : "Delete item";
    }
    if (widthInput) {
      widthInput.disabled = readOnly || busy || !editable;
      setValue(widthInput, editable ? String(toMillimeters(selectedObject, selectedObject.bounds.width)) : "");
    }
    if (heightInput) {
      heightInput.disabled = readOnly || busy || !editable;
      setValue(heightInput, editable ? String(toMillimeters(selectedObject, selectedObject.bounds.height)) : "");
    }
    if (textInput) {
      textInput.disabled = readOnly || busy || !textEditable;
      setValue(textInput, textEditable ? selectedObject.text : "");
    }
    if (fontSizeInput) {
      fontSizeInput.disabled = readOnly || busy || !textEditable;
      setValue(fontSizeInput, textEditable ? String(Math.round(selectedObject.fontSize * 100) / 100) : "");
    }
    if (fontFamilyInput) {
      fontFamilyInput.disabled = readOnly || busy || !textEditable;
      setValue(fontFamilyInput, textEditable ? selectedObject.fontFamily : "sans");
    }
    if (fontVariantInput) {
      fontVariantInput.disabled = readOnly || busy || !textEditable;
      setValue(fontVariantInput, textEditable
        ? `${selectedObject.fontWeight}:${selectedObject.fontStyle}`
        : "400:normal");
    }
    if (characterSpacingInput) {
      characterSpacingInput.disabled = readOnly || busy || !textEditable;
      setValue(characterSpacingInput, textEditable
        ? String(Math.round(selectedObject.letterSpacing * 100) / 100)
        : "");
    }
    if (colorInput) {
      colorInput.disabled = readOnly || busy || !(textEditable || shapeObject);
      setValue(colorInput, editable ? selectedObject.color : "#111111");
    }
    if (colorValue) colorValue.value = colorInput?.value || "#111111";
    if (opacityInput) {
      opacityInput.disabled = readOnly || busy || !editable || whiteout;
      setValue(opacityInput, editable ? String(selectedObject.opacity) : "1");
    }
    if (objectKind) {
      if (!editable) {
        objectKind.textContent = "No selection";
      } else if (selectedObject.source === "ocr") {
        const label = selectedObject.ocrUncertain
          ? "OCR uncertain"
          : "OCR";
        const appearance = selectedObject.renderMode === "image"
          ? "original appearance"
          : "editable matched text";
        objectKind.textContent = `${label} ${appearance}${moveArmedObject === selectedObject ? " - move unlocked" : ""}`;
      } else if (selectedObject.kind === "text" && selectedObject.renderMode === "image") {
        objectKind.textContent = `text - original appearance${moveArmedObject === selectedObject ? " - move unlocked" : ""}`;
      } else {
        objectKind.textContent = `${selectedObject.kind}`
          + `${cropModeObject === selectedObject ? " - crop handles" : ""}`
          + `${moveArmedObject === selectedObject ? " - move unlocked" : ""}`;
      }
    }
    updateHistoryControls();
  }

  function applyState(object, state) {
    object.activated = state.activated;
    object.assetDataUrl = state.assetDataUrl;
    object.baselineOffset = state.baselineOffset;
    object.bounds = copyBounds(state.bounds);
    object.color = state.color;
    object.filled = state.filled;
    for (const key of ITEM_STYLE) object[key] = state[key];
    object.strokeWidth = state.strokeWidth;
    object.deleted = state.deleted;
    object.fontFamily = state.fontFamily;
    object.fontSize = state.fontSize;
    object.fontStyle = state.fontStyle;
    object.fontWeight = state.fontWeight;
    object.horizontalScale = state.horizontalScale;
    object.letterSpacing = state.letterSpacing;
    object.lineHeight = state.lineHeight;
    object.opacity = state.opacity;
    object.removed = state.removed;
    object.renderMode = state.renderMode;
    object.rotation = state.rotation;
    object.sourceTextWidth = state.sourceTextWidth;
    object.text = state.text;
    object.textInsetX = state.textInsetX;
    object.useNativeFont = state.useNativeFont;
    refreshObject(object);
  }

  function pushStateHistory(object, before) {
    const after = stateOf(object);
    if (statesEqual(before, after)) return;
    recordHistory({ type: "state", object, before, after });
  }

  function recordHistory(action) {
    invalidateSelectionIndex(action);
    history.push(action);
    if (history.length > HISTORY_LIMIT) history.shift();
    redoHistory.length = 0;
    updateControls();
    changed();
  }

  function pushAddHistory(object) {
    recordHistory({ type: "add", object });
  }

  function pushAddGroupHistory(groupObjects) {
    if (!groupObjects.length) return;
    recordHistory({ type: "add-group", objects: [...groupObjects] });
  }

  function pushReplaceWithGroupHistory(object, before, groupObjects) {
    if (!object || !groupObjects.length) return;
    recordHistory({
      type: "replace-with-group",
      object,
      before,
      after: stateOf(object),
      objects: [...groupObjects],
    });
  }

  function invalidateSelectionIndex(action) {
    // History and toolbar actions also run with the pointer off the
    // sheet. Invalidate the affected pages even when hoverEntry is null.
    const reset=object=>{
      object.entry.hitIndex=null;
      object.entry.hoverSignature=null;
    };
    if (action.object) reset(action.object);
    for (const object of action.objects || []) reset(object);
    for (const item of action.items || []) reset(item.object);
  }

  function applyHistoryAction(action, undo) {
    invalidateSelectionIndex(action);
    if (action.type === "group") {
      for (const item of action.items) applyState(item.object, undo ? item.before : item.after);
      if (selectedObject?.removed || selectedObject?.deleted) selectObject(null);
      return;
    }
    if (action.type === "add") {
      action.object.removed = undo;
      refreshObject(action.object);
      if (undo && selectedObject === action.object) selectObject(null);
      return;
    }
    if (action.type === "add-group") {
      for (const object of action.objects) {
        object.removed = undo;
        refreshObject(object);
      }
      if (undo && action.objects.includes(selectedObject)) selectObject(null);
      return;
    }
    if (action.type === "replace-with-group") {
      applyState(action.object, undo ? action.before : action.after);
      for (const object of action.objects) {
        object.removed = undo;
        refreshObject(object);
      }
      if (undo && action.objects.includes(selectedObject)) selectObject(action.object);
      return;
    }
    applyState(action.object, undo ? action.before : action.after);
  }

  function undo() {
    if (readOnly || busy) return;
    if (!history.length) {Promise.resolve(undoDocument?.()).catch(reportError);return;}
    const action = history.pop();
    applyHistoryAction(action, true);
    redoHistory.push(action);
    updateControls();
    changed();
  }

  function redo() {
    if (readOnly || busy) return;
    if (!redoHistory.length) {Promise.resolve(redoDocument?.()).catch(reportError);return;}
    const action = redoHistory.pop();
    applyHistoryAction(action, false);
    history.push(action);
    updateControls();
    changed();
  }

  function pageBounds(entry) {
    const [x1, y1, x2, y2] = entry.page.view;
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  function constrainBounds(entry, sourceBounds) {
    const page = pageBounds(entry);
    const width = clamp(Math.abs(sourceBounds.width), MIN_OBJECT_SIZE, page.width);
    const height = clamp(Math.abs(sourceBounds.height), MIN_OBJECT_SIZE, page.height);
    return {
      x: clamp(sourceBounds.x, page.x - width + MIN_OBJECT_SIZE, page.x + page.width - MIN_OBJECT_SIZE),
      y: clamp(sourceBounds.y, page.y - height + MIN_OBJECT_SIZE, page.y + page.height - MIN_OBJECT_SIZE),
      width,
      height,
    };
  }

  function pdfTransformForBounds(bounds, viewport) {
    const topLeft = viewport.convertToViewportPoint(bounds.x, bounds.y + bounds.height);
    const topRight = viewport.convertToViewportPoint(
      bounds.x + bounds.width,
      bounds.y + bounds.height,
    );
    const bottomLeft = viewport.convertToViewportPoint(bounds.x, bounds.y);
    return [
      (topRight[0] - topLeft[0]) / Math.max(bounds.width, 0.001),
      (topRight[1] - topLeft[1]) / Math.max(bounds.width, 0.001),
      (bottomLeft[0] - topLeft[0]) / Math.max(bounds.height, 0.001),
      (bottomLeft[1] - topLeft[1]) / Math.max(bounds.height, 0.001),
      topLeft[0],
      topLeft[1],
    ];
  }

  function positionElement(element, bounds, viewport) {
    if (!element || !viewport) return;
    const transform = pdfTransformForBounds(bounds, viewport);
    element.style.width = `${Math.max(bounds.width, 0.001)}px`;
    element.style.height = `${Math.max(bounds.height, 0.001)}px`;
    element.style.transform = `matrix(${transform.join(",")})`;
  }

  function ensureEditorFonts() {
    if (editorFontsPromise) return editorFontsPromise;
    editorFontsPromise = document.fonts
      ? Promise.all(EDITOR_FONT_CANDIDATES.map(({ family, weight, style }) => (
        document.fonts.load(
          `${style} ${weight} 24px "${EDITOR_FONT_FAMILIES[family]}"`,
        )
      )))
      : Promise.resolve();
    return editorFontsPromise;
  }

  function ensureNativeFont(object) {
    if (!object?.useNativeFont || !object.nativeFontFamily || !object.nativeFontData) {
      return Promise.resolve();
    }
    let promise = nativeFontPromises.get(object.nativeFontKey || object.nativeFontFamily);
    if (!promise) {
      promise = (async () => {
        const source = object.nativeFontData instanceof Uint8Array
          ? object.nativeFontData
          : new Uint8Array(object.nativeFontData);
        const fontFace = new FontFace(
          object.nativeFontFamily,
          source.slice().buffer,
          {
            style: object.fontStyle || "normal",
            weight: object.fontWeight || "400",
          },
        );
        await fontFace.load();
        document.fonts?.add(fontFace);
        return true;
      })().catch((error) => {
        console.warn(`Could not load embedded PDF font ${object.nativeFontName || object.nativeFontFamily}.`, error);
        return false;
      });
      nativeFontPromises.set(object.nativeFontKey || object.nativeFontFamily, promise);
    }
    return promise.then((loaded) => {
      if (!loaded) object.useNativeFont = false;
    });
  }

  function measuredTextWidth(object, text = object.text, size = object.fontSize) {
    textMeasureContext.font = editorCanvasFont(object, size);
    return textMeasureContext.measureText(String(text)).width;
  }

  function fittedLetterSpacing(object, text = object.text, size = object.fontSize) {
    const characters = [...String(text)];
    return fittedTracking({
      sourceWidth: object.sourceTextWidth,
      naturalWidth: measuredTextWidth(object, text, size),
      horizontalScale: object.horizontalScale,
      characterCount: characters.length,
      fontSize: size,
    });
  }

  function dilateBinaryMask(mask, width, height, radius = 1) {
    const output = new Uint8Array(mask.length);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (!mask[y * width + x]) continue;
        for (let scanY = Math.max(0, y - radius); scanY <= Math.min(height - 1, y + radius); scanY += 1) {
          output.fill(1, scanY * width + Math.max(0, x - radius), scanY * width + Math.min(width, x + radius + 1));
        }
      }
    }
    return output;
  }

  function renderTypographyMask(width, height, text, typography) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.font = editorCanvasFont(typography, typography.fontSize);
    context.fillStyle = "#000";
    context.textBaseline = "alphabetic";
    const horizontalScale = typography.horizontalScale || 1;
    context.save();
    context.translate(typography.textInsetX, typography.baselineOffset);
    if (typography.rotation) context.rotate(-typography.rotation);
    context.scale(horizontalScale, 1);
    context.letterSpacing = `${typography.letterSpacing / horizontalScale}px`;
    context.fillText(text, 0, 0);
    context.restore();
    const pixels = context.getImageData(0, 0, width, height).data;
    const mask = new Uint8Array(width * height);
    for (let pixel = 0; pixel < mask.length; pixel += 1) {
      mask[pixel] = pixels[pixel * 4 + 3] >= 48 ? 1 : 0;
    }
    return mask;
  }

  function typographyMaskScore(sourceMask, dilatedSource, candidateMask, width, height) {
    const dilatedCandidate = dilateBinaryMask(candidateMask, width, height, 1);
    let sourcePixels = 0;
    let candidatePixels = 0;
    let sourceMatches = 0;
    let candidateMatches = 0;
    for (let index = 0; index < sourceMask.length; index += 1) {
      if (sourceMask[index]) {
        sourcePixels += 1;
        if (dilatedCandidate[index]) sourceMatches += 1;
      }
      if (candidateMask[index]) {
        candidatePixels += 1;
        if (dilatedSource[index]) candidateMatches += 1;
      }
    }
    if (!sourcePixels || !candidatePixels) return 0;
    const recall = sourceMatches / sourcePixels;
    const precision = candidateMatches / candidatePixels;
    const shapeScore = (2 * recall * precision) / Math.max(0.0001, recall + precision);
    const inkDensityScore = Math.pow(
      Math.min(sourcePixels, candidatePixels) / Math.max(sourcePixels, candidatePixels),
      0.8,
    );
    return shapeScore * inkDensityScore;
  }

  async function inferOcrTypography(foregroundCrop, region, scale) {
    await ensureEditorFonts();
    const width = foregroundCrop.width;
    const height = foregroundCrop.height;
    const sourceMask = new Uint8Array(width * height);
    for (let pixel = 0; pixel < sourceMask.length; pixel += 1) {
      sourceMask[pixel] = foregroundCrop.data[pixel * 4 + 3] >= 48 ? 1 : 0;
    }
    const dilatedSource = dilateBinaryMask(sourceMask, width, height, 1);
    const cropBox = foregroundCrop.box;
    const inkLeft = Number.isFinite(region.inkLeft)
      ? region.inkLeft
      : Math.min(...(region.words || []).map((word) => word.left), region.left);
    const inkWidth = Number.isFinite(region.inkWidth)
      ? region.inkWidth
      : Math.max(1, region.width - 4);
    const baselineY = Number.isFinite(region.baselineY)
      ? region.baselineY
      : region.top + region.height - 2;
    const basePixelSize = clamp(
      Number(region.fontSizePixels)
        || median((region.words || []).map((word) => word.height))
        || region.height * 0.78,
      4,
      512,
    );
    const smallText = basePixelSize <= 32;
    let best = null;
    const bestByFont = new Map();
    const considerCandidate = (candidate, typography, score) => {
      const selectionScore = score
        * (candidate.style === "italic" ? (smallText ? 0.9 : 0.94) : 1)
        * (candidate.weight === "700" ? (smallText ? 0.94 : 0.99) : 1)
        * (candidate.family === "serif" ? (smallText ? 0.97 : 0.995) : 1);
      const key = `${candidate.family}:${candidate.weight}:${candidate.style}`;
      const previous = bestByFont.get(key);
      if (!previous || selectionScore > previous.selectionScore) {
        bestByFont.set(key, { ...typography, score, selectionScore });
      }
      if (!best || selectionScore > best.selectionScore) {
        best = { ...typography, score, selectionScore };
      }
    };
    for (const candidate of EDITOR_FONT_CANDIDATES) {
      // OCR often reports the ink height. Uppercase strokes occupy about
      // seven tenths of the em square, so test full cap-height fits as well.
      for (const sizeFactor of [0.72, 0.8, 0.88, 0.96, 1.04, 1.12, 1.24, 1.36, 1.44, 1.52]) {
        const baseTypography = {
          ...candidate,
          fontFamily: candidate.family,
          fontWeight: candidate.weight,
          fontStyle: candidate.style,
          fontSize: basePixelSize * sizeFactor,
          textInsetX: clamp(inkLeft - cropBox.left, 0, width),
          baselineOffset: clamp(baselineY - cropBox.top, 1, height + basePixelSize),
          sourceTextWidth: clamp(inkWidth, 1, width),
          rotation: 0,
        };
        const naturalWidth = measuredTextWidth(
          baseTypography,
          region.text,
          baseTypography.fontSize,
        );
        const inferredScale = clamp(
          baseTypography.sourceTextWidth / Math.max(0.01, naturalWidth),
          0.45,
          2.2,
        );
        for (const horizontalScale of [
          clamp(inferredScale * 0.92, 0.45, 2.2),
          inferredScale,
          clamp(inferredScale * 1.08, 0.45, 2.2),
        ]) {
          const typography = {
            ...baseTypography,
            horizontalScale,
          };
          typography.letterSpacing = fittedLetterSpacing(
            typography,
            region.text,
            typography.fontSize,
          );
          const mask = renderTypographyMask(width, height, region.text, typography);
          const score = typographyMaskScore(sourceMask, dilatedSource, mask, width, height)
            / (1 + Math.abs(typography.letterSpacing) / typography.fontSize);
          considerCandidate(candidate, typography, score);
        }
      }
    }
    const divisor = Math.max(0.01, scale);
    const convertedTypography = (choice) => ({
      fontFamily: choice?.fontFamily || "sans",
      fontWeight: choice?.fontWeight || "400",
      fontStyle: choice?.fontStyle || "normal",
      fontSize: clamp((choice?.fontSize || basePixelSize) / divisor, 1, 500),
      horizontalScale: clamp(choice?.horizontalScale || 1, 0.05, 8),
      letterSpacing: (choice?.letterSpacing || 0) / divisor,
      baselineOffset: (choice?.baselineOffset || height * 0.8) / divisor,
      textInsetX: (choice?.textInsetX || 0) / divisor,
      sourceTextWidth: (choice?.sourceTextWidth || width) / divisor,
      rotation: 0,
      typographyScore: choice?.score || 0,
      selectionScore: choice?.selectionScore || 0,
    });
    return {
      ...convertedTypography(best),
      candidateTypographies: Object.fromEntries(
        [...bestByFont].map(([key, choice]) => [key, convertedTypography(choice)]),
      ),
    };
  }

  function harmonizeSmallOcrLines(specifications) {
    const groups = [];
    for (const specification of [...specifications].sort(
      (first, second) => (
        Number(first.region.baselineY) - Number(second.region.baselineY)
        || first.region.left - second.region.left
      ),
    )) {
      const baseline = Number(specification.region.baselineY);
      const height = Number(specification.region.fontSizePixels)
        || Number(specification.region.height)
        || 1;
      const group = groups.find((candidate) => (
        candidate.color === specification.color
        && Math.abs(candidate.baseline - baseline) <= Math.max(2, candidate.height * 0.3)
        && Math.max(candidate.height, height) / Math.max(1, Math.min(candidate.height, height)) <= 1.25
      ));
      if (group) {
        const count = group.items.length;
        group.items.push(specification);
        group.baseline = (group.baseline * count + baseline) / (count + 1);
        group.height = (group.height * count + height) / (count + 1);
      } else {
        groups.push({
          baseline,
          color: specification.color,
          height,
          items: [specification],
        });
      }
    }

    for (const group of groups) {
      if (
        group.items.length < 3
        || Math.max(...group.items.map((item) => item.typography.fontSize)) > 12
      ) {
        continue;
      }
      const candidateKeys = Object.keys(
        group.items[0].typography.candidateTypographies || {},
      ).filter((key) => group.items.every(
        (item) => item.typography.candidateTypographies?.[key],
      ));
      let sharedKey = "";
      let sharedScore = -Infinity;
      for (const key of candidateKeys) {
        let weightedLogScore = 0;
        let totalWeight = 0;
        for (const item of group.items) {
          const candidate = item.typography.candidateTypographies[key];
          const weight = Math.max(1, [...String(item.region.text || "")].length);
          weightedLogScore += Math.log(Math.max(0.000001, candidate.selectionScore)) * weight;
          totalWeight += weight;
        }
        const score = weightedLogScore / Math.max(1, totalWeight);
        if (score > sharedScore) {
          sharedKey = key;
          sharedScore = score;
        }
      }
      if (!sharedKey) continue;

      const selected = group.items.map(
        (item) => item.typography.candidateTypographies[sharedKey],
      );
      const maskSpecifications = group.items.map((item) => {
        const sourceMask = new Uint8Array(
          item.foregroundCrop.width * item.foregroundCrop.height,
        );
        for (let pixel = 0; pixel < sourceMask.length; pixel += 1) {
          sourceMask[pixel] = item.foregroundCrop.data[pixel * 4 + 3] >= 48 ? 1 : 0;
        }
        return {
          dilatedSource: dilateBinaryMask(
            sourceMask,
            item.foregroundCrop.width,
            item.foregroundCrop.height,
            1,
          ),
          sourceMask,
        };
      });
      const distinctNumbers = (values) => [...new Set(
        values.filter(Number.isFinite).map((value) => Math.round(value * 1_000_000) / 1_000_000),
      )];
      const baseFontSize = median(selected.map((candidate) => candidate.fontSize));
      let sharedFit = null;
      for (const fontSize of distinctNumbers([
        baseFontSize * 0.72,
        baseFontSize * 0.8,
        baseFontSize * 0.88,
        baseFontSize * 0.96,
        baseFontSize,
        baseFontSize * 1.04,
        baseFontSize * 1.12,
      ])) {
        const widths = group.items.map((item, index) => ({
          gaps: Math.max(0, [...String(item.region.text || "")].length - 1),
          naturalWidth: measuredTextWidth(
            { ...selected[index], fontSize },
            item.region.text,
            fontSize,
          ),
          sourceWidth: selected[index].sourceTextWidth,
        }));
        const baseScale = median(selected.map((candidate) => candidate.horizontalScale));
        const widthScale = median(widths.map(
          (item) => item.sourceWidth / Math.max(0.01, item.naturalWidth),
        ));
        for (const horizontalScale of distinctNumbers([
          baseScale * 0.92,
          baseScale,
          baseScale * 1.08,
          widthScale * 0.92,
          widthScale,
          widthScale * 1.08,
        ]).map((value) => clamp(value, 0.45, 2.2))) {
          const exactSpacing = median(widths.map((item) => fittedTracking({
            sourceWidth: item.sourceWidth,
            naturalWidth: item.naturalWidth,
            horizontalScale,
            characterCount: item.gaps + 1,
            fontSize,
          })));
          const baseSpacing = median(selected.map((candidate) => candidate.letterSpacing));
          for (const letterSpacing of distinctNumbers([
            0,
            baseSpacing,
            exactSpacing * 0.85,
            exactSpacing,
            exactSpacing * 1.15,
          ]).map((value) => clamp(
            value,
            -fontSize * horizontalScale * 0.95,
            fontSize * 2,
          ))) {
            let weightedLogScore = 0;
            let totalWeight = 0;
            for (const [index, item] of group.items.entries()) {
              const renderScale = Math.max(0.01, Number(item.renderScale) || 1);
              const typography = {
                ...selected[index],
                fontSize: fontSize * renderScale,
                horizontalScale,
                letterSpacing: letterSpacing * renderScale,
                baselineOffset: selected[index].baselineOffset * renderScale,
                textInsetX: selected[index].textInsetX * renderScale,
                sourceTextWidth: selected[index].sourceTextWidth * renderScale,
              };
              const candidateMask = renderTypographyMask(
                item.foregroundCrop.width,
                item.foregroundCrop.height,
                item.region.text,
                typography,
              );
              const score = typographyMaskScore(
                maskSpecifications[index].sourceMask,
                maskSpecifications[index].dilatedSource,
                candidateMask,
                item.foregroundCrop.width,
                item.foregroundCrop.height,
              );
              const weight = Math.max(1, [...String(item.region.text || "")].length);
              weightedLogScore += Math.log(Math.max(0.000001, score)) * weight;
              totalWeight += weight;
            }
            const score = weightedLogScore / Math.max(1, totalWeight);
            if (!sharedFit || score > sharedFit.score) {
              sharedFit = {
                fontSize,
                horizontalScale,
                letterSpacing,
                score,
              };
            }
          }
        }
      }
      if (!sharedFit) continue;

      for (const [index, item] of group.items.entries()) {
        item.typography = {
          ...selected[index],
          fontSize: sharedFit.fontSize,
          horizontalScale: sharedFit.horizontalScale,
          letterSpacing: sharedFit.letterSpacing,
          typographyScore: Math.exp(sharedFit.score),
          uniformMaskFit: true,
        };
      }
    }
  }

  function styleInlineTextEditor(session) {
    if (!session?.element?.isConnected || !session.object?.root) return;
    const { element, object, singleLine } = session;
    const horizontalScale = clamp(Number(object.horizontalScale) || 1, 0.05, 8);
    const viewportScale = Math.max(0.01, Number(object.entry?.displayViewport?.scale) || 1);
    const minimumLocalHeight = 18 / viewportScale;
    element.style.color = object.color;
    element.style.fontFamily = `"${editorFontFamily(object)}"`;
    element.style.fontSize = `${object.fontSize}px`;
    element.style.fontStyle = object.fontStyle;
    element.style.fontWeight = object.fontWeight;
    element.style.textDecorationLine=decorations(object);
    element.style.textAlign=object.alignment || "left";
    element.style.lineHeight = singleLine ? "1" : String(object.lineHeight);
    if (singleLine) {
      const localHeight = Math.max(object.fontSize * 1.25, minimumLocalHeight);
      textMeasureContext.font = editorCanvasFont(object);
      const measure = textMeasureContext.measureText("Hg");
      const baseline = (localHeight + (measure.fontBoundingBoxAscent || object.fontSize * .9)
        - (measure.fontBoundingBoxDescent || object.fontSize * .2)) / 2;
      const width = object.sourceTextWidth || (Math.abs(Math.sin(object.rotation)) > .7
        ? object.bounds.height : object.bounds.width);
      element.style.left = `${object.textInsetX}px`;
      element.style.top = `${object.baselineOffset - baseline}px`;
      element.style.width = `${Math.max(width / horizontalScale + 4, object.fontSize * 1.4)}px`;
      element.style.height = `${localHeight}px`;
      element.style.letterSpacing = `${object.letterSpacing / horizontalScale}px`;
      element.style.transform = `rotate(${-Number(object.rotation || 0)}rad) scaleX(${horizontalScale})`;
      element.style.transformOrigin = `0 ${baseline}px`;
    } else {
      element.style.inset = "0";
      element.style.width = "100%";
      element.style.height = "100%";
      element.style.letterSpacing = `${object.letterSpacing}px`;
      element.style.transform = "none";
    }
  }

  function closeInlineTextEditor({ commit = true, revert = false } = {}) {
    const session = inlineTextEditor;
    if (!session) return;
    inlineTextEditor = null;
    const { before, element, object } = session;
    element.remove();
    object.root?.classList.remove("inline-editing");
    session.stopSizing?.();
    if (session.combined) {
      // Scanned words keep independent background patches. A replacement
      // field and all of those patches form one undoable edit.
      if (revert || !commit || !object.text.trim()) {
        applyHistoryAction(session.combined,true);
        selectObject(null);
      } else {
        resizeEditedTextBounds(object);
        for (const item of session.combined.items) item.after=stateOf(item.object);
        recordHistory(session.combined);
        refreshObject(object);
      }
      paintHover(true);
      status("");
      return;
    }
    const newBox=session.newBox && history.at(-1)?.type==="add" && history.at(-1).object===object;
    if (newBox && (revert || commit && !object.text.trim())) {
      applyHistoryAction(history.pop(),true);
      updateControls();
      changed();
      status("");
      return;
    }
    if (hoverEntry) paintHover(true);
    status(!revert && commit && object.text !== before.text ? "Text updated. Ctrl+Z to undo." : "");
    if (revert) {
      applyState(object, before);
      if (object.native?.groupMembers && !before.activated) selectObject(null);
      return;
    }
    if (commit && (object.text !== before.text || session.formatted)) {
      resizeEditedTextBounds(object);
      if (newBox) { object.entry.hitIndex=null; changed(); }
      else pushStateHistory(object, before);
    }
    refreshObject(object);
  }

  function openInlineTextEditor(object) {
    if (
      readOnly
      || !object
      || object.locked
      || object.kind !== "text"
      || object.deleted
      || object.removed
    ) return;
    if (inlineTextEditor?.object === object) {
      inlineTextEditor.element.focus();
      inlineTextEditor.element.select();
      return;
    }
    closeInlineTextEditor();
    selectObject(object);
    const singleLine = !object.textBox && !object.text.includes("\n");
    const element = document.createElement(singleLine ? "input" : "textarea");
    if (singleLine) element.type = "text";
    element.className = "pdf-inline-text-editor";
    element.value = object.text;
    element.maxLength = 20_000;
    element.spellcheck = false;
    element.setAttribute("aria-label", "Edit PDF text in place");
    const session = {
      before: stateOf(object),
      element,
      object,
      singleLine,
    };
    inlineTextEditor = session;
    object.root.classList.remove("can-resize");
    object.root.classList.add("inline-editing");
    if (hoverEntry) paintHover(true);
    object.root.append(element);
    styleInlineTextEditor(session);
    element.addEventListener("pointerdown", (event) => event.stopPropagation());
    element.addEventListener("click", (event) => event.stopPropagation());
    element.addEventListener("dblclick", (event) => event.stopPropagation());
    element.addEventListener("input", () => {
      object.text = element.value.slice(0, 20_000);
      const edited = object.text !== session.before.text || !!session.formatted;
      object.activated = edited || session.before.activated;
      object.renderMode = edited ? "text" : session.before.renderMode;
      object.useNativeFont = edited ? false : session.before.useNativeFont;
      updateControls();
    });
    element.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeInlineTextEditor({ commit: false, revert: true });
        object.root?.focus({preventScroll:true});
      } else if (
        (singleLine && event.key === "Enter")
        || (!singleLine && event.key === "Enter" && (event.ctrlKey || event.metaKey))
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeInlineTextEditor();
        object.root?.focus({preventScroll:true});
      }
    });
    element.addEventListener("blur", () => {
      if (inlineTextEditor?.element === element) closeInlineTextEditor();
    });
    element.focus({preventScroll:true});
    element.select();
    status(singleLine ? "Enter to apply · Esc to cancel" : "Ctrl+Enter to apply · Esc to cancel");
  }

  async function beginInlineRewrite(object) {
    if (object?.locked) { status(object.locked); return; }
    if (!object || busy) return;
    await ensureEditorFonts();
    if (editMode === "text" && object.entry.editorLayer.isConnected) openInlineTextEditor(object);
  }

  async function requestInlineEdit(resolveObject) {
    if (pendingInlineEdit || readOnly) return;
    const request = { keys: [], canceled: false };
    pendingInlineEdit = request;
    const ticket = modeToken;
    try {
      const object = await resolveObject();
      if (request.canceled || ticket !== modeToken || object?.kind !== "text" || editMode !== "text") return;
      await beginInlineRewrite(object);
      if (request.canceled || inlineTextEditor?.object !== object) return;
      const input = inlineTextEditor.element;
      for (const key of request.keys) {
        if (key === "Enter") { closeInlineTextEditor(); break; }
        const start = input.selectionStart, end = input.selectionEnd;
        if (key === "Backspace") input.setRangeText("", start === end ? Math.max(0, start - 1) : start, end, "end");
        else input.setRangeText(key, start, end, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } finally { if (pendingInlineEdit === request) pendingInlineEdit = null; }
  }

  // Separating a native object is asynchronous. Keep the first keystrokes
  // addressed to that double-click instead of dropping them on the page.
  window.addEventListener("keydown", event => {
    if (!pendingInlineEdit || inlineTextEditor || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key.length === 1 || ["Backspace", "Enter", "Escape"].includes(event.key)) {
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.key === "Escape") pendingInlineEdit.canceled = true;
      else pendingInlineEdit.keys.push(event.key);
    }
  }, { capture: true });

  function refreshObject(object) {
    const { entry } = object;
    if (!entry?.displayViewport || !object.root) return;
    const showPatch = !object.removed && object.activated && !!object.patchDataUrl && !object.native?.paintRecords?.length;
    object.patchElement.hidden = !showPatch;
    if (showPatch) {
      object.patchElement.src = object.patchDataUrl;
      positionElement(object.patchElement, object.patchBounds, entry.displayViewport);
    }

    const showRoot = !object.removed && !object.deleted;
    object.root.hidden = !showRoot;
    object.root.style.zIndex = object.activated ? String(10 + Number(object.id.split("-").at(-1))) : "2";
    object.root.classList.toggle("selected", showRoot && selectedObject === object);
    const resizingText=showRoot && !object.locked && selectedObject===object && object.kind==="text" && mode==="resize-text";
    object.root.classList.toggle("text-sizing",resizingText);
    object.root.classList.toggle("box-sizing",resizingText && !!object.textBox);
    object.root.classList.toggle("can-resize", resizingText || showRoot && !object.locked && selectedObject===object && object.kind!=="text");
    object.root.classList.toggle("inactive", object.source === "native" && !object.activated);
    object.root.classList.toggle("move-armed", showRoot && moveArmedObject === object);
    object.root.classList.toggle("crop-mode", showRoot && cropModeObject === object);
    object.root.classList.toggle("inline-editing", inlineTextEditor?.object === object);
    if (showRoot) {
      positionElement(object.root, object.bounds, entry.displayViewport);
      object.root.style.opacity = String(object.opacity);
      object.content.replaceChildren();
      object.content.style.transform = `rotate(${-(object.graphicAngle || 0)}rad) scale(${object.flipX?-1:1},${object.flipY?-1:1})`;
      object.content.style.clipPath = object.clip
        ? `inset(${(1-object.clip[1]-object.clip[3])*100}% ${(1-object.clip[0]-object.clip[2])*100}% ${object.clip[1]*100}% ${object.clip[0]*100}%)` : "";
      if (object.renderMode === "shape") {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", `0 0 ${object.bounds.width} ${object.bounds.height}`);
        const item = document.createElementNS("http://www.w3.org/2000/svg", "path");
        const line = object.kind === "whiteout" || object.strokeEnabled === false ? 0 : object.strokeWidth;
        item.setAttribute("d",pathForShape(object.shape,object.bounds.width,object.bounds.height,line,object.reverse,object.vector).map(command=>command.join(" ")).join(" "));
        item.setAttribute("fill",object.filled ? object.fillColor || object.color : "none");
        item.setAttribute("stroke",line ? object.color : "none");
        item.setAttribute("stroke-width",String(line));
        svg.append(item);
        if (object.note) {
          const note=document.createElementNS(svg.namespaceURI,"text");
          note.textContent=object.note;
          note.setAttribute("x","4");note.setAttribute("y",String(Math.min(15,object.bounds.height*.3)));
          note.setAttribute("fill",object.color);note.setAttribute("font-size",String(Math.min(14,object.bounds.height*.22)));
          svg.append(note);
        }
        if (object.stampImage) {
          const image=new Image();image.src=object.stampImage;image.alt="";object.content.append(image);
        } else object.content.append(svg);
      } else if (object.renderMode === "text") {
        const family = editorFontFamily(object);
        if (!object.textBox && !object.text.includes("\n")) {
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", `0 0 ${object.bounds.width} ${object.bounds.height}`);
          svg.setAttribute("width", "100%");
          svg.setAttribute("height", "100%");
          svg.setAttribute("overflow", "visible");
          const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
          const rotationDegrees = -(Number(object.rotation) || 0) * 180 / Math.PI;
          group.setAttribute(
            "transform",
            `translate(${object.textInsetX} ${object.baselineOffset}) rotate(${rotationDegrees})`,
          );
          const horizontalScale = clamp(Number(object.horizontalScale) || 1, 0.05, 8);
          const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
          text.textContent = object.text;
          text.setAttribute("x", "0");
          text.setAttribute("y", "0");
          text.setAttribute("fill", object.color);
          text.setAttribute("font-family", family);
          text.setAttribute("font-size", String(object.fontSize));
          text.setAttribute("font-style", object.fontStyle);
          text.setAttribute("font-weight", object.fontWeight);
          text.setAttribute("text-decoration",decorations(object));
          text.setAttribute("letter-spacing", String(object.letterSpacing / horizontalScale));
          text.setAttribute("transform", `scale(${horizontalScale} 1)`);
          group.append(text);
          svg.append(group);
          object.content.append(svg);
        } else {
          const text = document.createElement("div");
          text.className = "pdf-edit-text";
          text.textContent = object.text;
          text.style.color = object.color;
          text.style.fontFamily = `"${family}"`;
          text.style.fontSize = `${object.fontSize}px`;
          text.style.fontStyle = object.fontStyle;
          text.style.fontWeight = object.fontWeight;
          text.style.textDecorationLine=decorations(object);
          text.style.letterSpacing = `${object.letterSpacing}px`;
          text.style.lineHeight = String(object.lineHeight);
          text.style.textAlign = object.alignment || "left";
          object.content.append(text);
        }
      } else if (object.assetDataUrl) {
        const image = document.createElement("img");
        image.alt = "";
        image.draggable = false;
        image.src = object.assetDataUrl;
        object.content.append(image);
      }
    }
    if (inlineTextEditor?.object === object) styleInlineTextEditor(inlineTextEditor);
    updateControls();
  }

  function refreshEntry(entry) {
    if (!entry?.displayViewport) return;
    entry.hitIndex = null;
    for (const object of entry.editObjects || []) refreshObject(object);
  }

  function publishCandidates(entry, candidates) {
    entry.nativeObjects = candidates;
    for (const candidate of candidates) {
      if (!candidate.candidateId) candidate.candidateId = `source-${entry.nextCandidate++}`;
    }
    refreshEntry(entry);
    if (getCurrentPage() === entry.pageNumber) updateControls();
    if (hoverEntry === entry) paintHover(true);
  }

  function schedulePageRecognition() {
    clearTimeout(pageOcrTimer);
    const entry = getEntries()?.[getCurrentPage()-1];
    if (!entry?.pendingPageText || pageOcrActive || document.hidden) return;
    // Let the first clean bitmap and navigation settle before fetching the
    // OCR worker or rendering its larger, detached page image.
    pageOcrTimer = setTimeout(() => {
      if (!entry.editorLayer.isConnected || getCurrentPage() !== entry.pageNumber || document.hidden) return;
      recognizePageInBackground(entry);
    }, 350);
  }

  async function recognizePageInBackground(entry) {
    const pending = entry.pendingPageText;
    if (!pending || pageOcrActive) return;
    pageOcrActive = true;
    let words = [], completed = false;
    try {
      const bounds = pageBounds(entry);
      const scale = Math.min(OCR_RENDER_SCALE, 3200 / Math.max(bounds.width, bounds.height));
      const spec = cropSpec(entry, bounds, Math.max(.5, scale));
      const canvas = await renderCrop(entry, spec);
      if (!entry.editorLayer.isConnected) return;
      for (const turn of [0,90,270,180]) {
        if (!entry.editorLayer.isConnected || getCurrentPage()!==entry.pageNumber) return;
        const bitmap = turn ? rotatedOcrCanvas(canvas,turn) : canvas;
        const result = await recognizeOcrCanvas(bitmap, { background: true });
        const confident = reliableOcrWords(parseTsvWordBoxes(result.data.tsv), {allowSingle:pending.glyphs.length>0});
        if (!confident.length) continue;
        words = confident.slice(0,MAX_NATIVE_OBJECTS_PER_PAGE).map(word => {
          const box = undoOcrRotation(word,turn,canvas.width,canvas.height);
          return {...box,bounds:pdfBoundsFromPixelRegion(spec,box)};
        });
        break;
      }
      completed = true;
    } catch (error) {
      completed = true;
      if (entry.editorLayer.isConnected) console.warn("This PDF page could not run background text recognition.", error?.name);
    } finally {
      pageOcrActive = false;
      if (completed && entry.editorLayer.isConnected && entry.pendingPageText === pending) {
        entry.pendingPageText = null;
        const { recognized, remaining, replaced } = classifyRecognizedWords(words, pending.known, pending.glyphs);
        publishCandidates(entry, [
          ...entry.nativeObjects.filter(item => !replaced.has(item)),
          ...recognized.map(native => ({ ...native, entry })),
          ...remaining,
        ]);
      }
      schedulePageRecognition();
    }
  }

  function applyCodexWords(entry) {
    if (!entry.ocrGlyphs || !entry.codexPageWords?.length) return;
    const glyphs=entry.ocrGlyphs.filter(item=>!item.editObjects?.length);
    const offeredGlyphs=new Set(glyphs);
    const current=entry.nativeObjects.filter(item=>!offeredGlyphs.has(item)
      && (!item.ocrWord || item.editObjects?.length));
    const {recognized,remaining,replaced}=classifyRecognizedWords(
      entry.codexPageWords,current.filter(item=>item.kind==="text"),glyphs,
    );
    entry.pendingPageText=null;
    publishCandidates(entry,[
      ...current.filter(item=>!replaced.has(item)),
      ...recognized.map(native=>({...native,entry})),
      ...remaining,
    ]);
  }

  function acceptCodexWords(entry, frame, words) {
    const confident=reliableOcrWords(words,{allowSingle:true});
    if (!confident.length) return false;
    const spec={left:0,top:0,viewport:frame.viewport};
    entry.codexPageWords=confident.map(word=>{
      const box={
        ...word,left:word.left*frame.canvas.width/1000,top:word.top*frame.canvas.height/1000,
        width:word.width*frame.canvas.width/1000,height:word.height*frame.canvas.height/1000,
        provider:"codex",turn:frame.viewport.rotation,
      };
      return {...box,bounds:pdfBoundsFromPixelRegion(spec,box)};
    });
    applyCodexWords(entry);
    return true;
  }

  function rotatedOcrCanvas(source, turn, alpha = false) {
    if (!turn) return source;
    const canvas = document.createElement("canvas");
    canvas.width = turn%180 ? source.height : source.width;
    canvas.height = turn%180 ? source.width : source.height;
    const context = canvas.getContext("2d",{alpha});
    context.translate(canvas.width/2,canvas.height/2);
    context.rotate(turn*Math.PI/180);
    context.drawImage(source,-source.width/2,-source.height/2);
    return canvas;
  }

  function selectObject(object, { group = false } = {}) {
    if (!object || !focusedTextArea?.has(object)) focusedTextArea=null;
    if (mode==="resize-text" && object!==selectedObject) setToolbarMode("select");
    if (!group) selectedGroup.clear();
    if (inlineTextEditor && inlineTextEditor.object !== object) closeInlineTextEditor();
    if (selectedObject === object) {
      updateControls();
      return;
    }
    const previous = selectedObject;
    const previouslyArmed = moveArmedObject;
    const previouslyCropped = cropModeObject;
    if (moveArmedObject && moveArmedObject !== object) moveArmedObject = null;
    if (cropModeObject && cropModeObject !== object) cropModeObject = null;
    if (previous !== object) {
      propertiesOpen = false;
      if (cropDraft) cropDraft.element.remove();
      cropDraft = null;
    }
    selectedObject = object;
    if (previous?.native?.groupMembers) previous.entry.hitIndex = null;
    if (selectedObject?.native?.groupMembers) selectedObject.entry.hitIndex = null;
    if (previous) refreshObject(previous);
    if (previouslyArmed && previouslyArmed !== previous) refreshObject(previouslyArmed);
    if (previouslyCropped && previouslyCropped !== previous) refreshObject(previouslyCropped);
    if (selectedObject) refreshObject(selectedObject);
    updateControls();
  }

  function activateObject(object) {
    object.activated = true;
    refreshObject(object);
  }

  function pointerToPdf(entry, event) {
    return entry.displayViewport.convertToPdfPoint(...pointerToView(entry, event));
  }


  function itemLabel(item) {
    if (!item) return "";
    if (item.kind==="image" && item.native?.paintRecords?.[0]?.shadow) return "Image with shadow";
    if (item.kind === "text") return item.source === "ocr" || item.ocrWord || item.native?.ocrWord ? "OCR text" : "Text";
    if (item.kind === "whiteout") return "Whiteout";
    const type = item.shape || item.native?.reviewType || item.reviewType || item.kind;
    return type[0].toUpperCase()+type.slice(1);
  }

  const belongsHere = target => !!target && (target.kind === "text") === (editMode === "text");
  const selectedItems = () => [...(selectedGroup.size ? selectedGroup : [selectedObject])]
    .filter(item => item && !item.deleted && !item.removed);
  const canCrop = item => !!item && !item.note && ["image","shape","graphic"].includes(item.kind)
    && !["line","arrow","highlight","stamp"].includes(item.shape) && !item.native?.annotation;
  const toMillimeters = (item,value) => Math.round(value*(item.entry.page.userUnit || 1)*25.4/72*100)/100;

  function pointerToView(entry,event) {
    const rect = entry.pageSurface.getBoundingClientRect();
    return [(event.clientX-rect.left)*entry.displayViewport.width/Math.max(1,rect.width),
      (event.clientY-rect.top)*entry.displayViewport.height/Math.max(1,rect.height)];
  }

  function selectionEntry(target,rank,viewport) {
    const b=target.bounds;
    let box=viewBounds(viewport,b);
    let ink=target.replaceAsset ? null : (target.native || target).ink;
    if (!ink && target.renderMode==="shape" && !target.stampImage) {
      const width=target.strokeEnabled===false ? 0 : target.strokeWidth;
      const path=pathForShape(target.shape,b.width,b.height,width,target.reverse,target.vector);
      ink={path:new Path2D(path.map(cmd=>cmd.join(" ")).join(" ")),matrix:[1,0,0,-1,b.x,b.y+b.height],
        line:width,rule:"nonzero",current:true,opaque:target.filled};
    }
    if (target.graphicAngle || target.clip) {
      const [x,y,w,h]=target.clip || [0,0,1,1];
      const transform=new DOMMatrix(itemTransform(target));
      box=boundsFromPoints([[x,y],[x+w,y],[x+w,y+h],[x,y+h]].map(([u,v])=>{
        const pt=transform.transformPoint({x:b.x+u*b.width,y:b.y+v*b.height});
        return viewport.convertToViewportPoint(pt.x,pt.y);
      }));
    }
    return {target,rank,box,viewport,ink};
  }

  // Draw only the visible contour. Keep small temporary masks bounded even
  // when a zoomed-in drawing extends far outside the viewport.
  function traceGraphic(outline,item,budget) {
    const {target:o,box,viewport,ink}=item;
    if (!ink || o.kind==="text" || !budget.left || !(box.width>0 && box.height>0)) return;
    const scale=Math.min(1.5,1200/box.width,1200/box.height,Math.sqrt(Math.min(320000,budget.left)/(box.width*box.height)));
    if (scale<.10) return;
    const canvas=document.createElement("canvas");
    const width=canvas.width=Math.ceil(box.width*scale)+2,height=canvas.height=Math.ceil(box.height*scale)+2;
    budget.left=Math.max(0,budget.left-width*height);
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    const base=new DOMMatrix().translate(1,1).scale(scale).translate(-box.x,-box.y).multiply(new DOMMatrix(viewport.transform));
    const local=o.originBounds ? base.multiply(new DOMMatrix(itemTransform(o))) : base;
    if (o.clip) {
      const [x,y,w,h]=o.clip,b=o.bounds;
      ctx.setTransform(local);
      ctx.beginPath();ctx.rect(b.x+x*b.width,b.y+y*b.height,w*b.width,h*b.height);ctx.clip();
    }
    const original=ink.current ? local : o.originBounds ? base.multiply(new DOMMatrix(itemTransform(o,true))) : base;
    for (let clip=ink.clip;clip;clip=clip.parent) {
      ctx.setTransform(original.multiply(new DOMMatrix(clip.matrix)));
      ctx.clip(clip.path,clip.rule);
    }
    const m=original.multiply(new DOMMatrix(ink.matrix));
    ctx.setTransform(m);
    if (ink.path) {
      if (o.filled===false) {
        ctx.lineWidth=Math.max(ink.line || 0,1.3/Math.max(.0001,Math.sqrt(Math.abs(m.a*m.d-m.b*m.c))));
        ctx.stroke(ink.path);
      } else ctx.fill(ink.path,ink.rule);
    } else {
      let image=ink.image;
      if (typeof image==="string") {
        const cache=image.startsWith("g_") ? o.entry.page.commonObjs : o.entry.page.objs;
        image=cache?.has(image) ? cache.get(image) : null;
      }
      if (image?.bitmap?.width) {
        ctx.translate(0,1);ctx.scale(1,-1);ctx.drawImage(image.bitmap,0,0,1,1);
      } else ctx.fillRect(0,0,1,1);
    }
    const pixels=ctx.getImageData(0,0,width,height),rgba=pixels.data;
    const edge=ctx.createImageData(width,height),out=edge.data;
    const stride=width*4;
    let found=false;
    for (let p=3;p<rgba.length;p+=4) {
      if (rgba[p]<12 || p>=stride && p<rgba.length-stride && rgba[p-stride]>=12 &&
          rgba[p+stride]>=12 && rgba[p-4]>=12 && rgba[p+4]>=12) continue;
      out[p-3]=167;out[p-2]=27;out[p-1]=68;out[p]=255;
      found=true;
    }
    if (!found) return;
    ctx.putImageData(edge,0,0);
    outline.classList.add("traced");
    elementBox(canvas,{x:-1/scale,y:-1/scale,width:width/scale,height:height/scale});
    outline.append(canvas);
  }

  function indexPage(entry) {
    if (entry.hitIndex) return entry.hitIndex;
    const entries = [];
    const point = (target,rank) => entries.push(selectionEntry(target,rank,entry.displayViewport));
    const groups = entry.editObjects.filter(object => object.native?.groupMembers && !object.removed
      && (object.activated || selectedObject === object));
    const grouped = new Set(groups.flatMap(object => object.native.groupMembers));
    for (const candidate of entry.nativeObjects) {
      if (!grouped.has(candidate) && !candidate.editObjects?.some(object => !object.removed)) point(candidate,candidate.paintIndex || 0);
    }
    for (const object of entry.editObjects) {
      if (!object.deleted && !object.removed && !grouped.has(object.native)
        && (!object.native?.groupMembers || groups.includes(object))) {
        point(object, object.native ? object.native.paintIndex || 0 : 1e6+(object.ordinal || 0));
      }
    }
    return entry.hitIndex = { entries, query:createPageHitIndex(entries) };
  }

  // Editable bounds include padding for inpainting, type and line wrapping.
  // Compute visible line quadrilaterals lazily, only around the pointer.
  function textFootprint(item) {
    if (item.footprint) return item.footprint;
    const o=item.target;
    if (o.kind!=="text" || item.lines) return item;
    const native=o.native || o,b=o.bounds,area=o.originBounds || b,v=item.viewport;
    const lines=[];
    const quad=(x,y,w,up,down,angle=0,source=false)=>{
      if (!(w>0 && up+down>0)) return;
      const c=Math.cos(angle),s=Math.sin(angle);
      const points=[[0,-down],[w,-down],[w,up],[0,up]].map(([u,h])=>{
        let px=x+c*u-s*h,py=y+s*u+c*h;
        if (source) {
          px=b.x+(px-area.x)*b.width/area.width;
          py=b.y+(py-area.y)*b.height/area.height;
        }
        return v.convertToViewportPoint(px,py);
      });
      if (points.flat().every(Number.isFinite)) lines.push(points);
    };
    const typeset=o.root && o.renderMode==="text" && (o.source==="added" || o.source==="ocr"
      || o.activated && (!o.originalTextStyle || o.text!==o.originalTextStyle.text
        || o.fontWeight!==o.originalTextStyle.fontWeight || o.fontStyle!==o.originalTextStyle.fontStyle
        || o.fontFamily!==o.originalTextStyle.fontFamily || o.letterSpacing!==o.originalTextStyle.letterSpacing
        || o.fontSize!==o.originalTextStyle.fontSize || o.renderMode!==o.originalTextStyle.renderMode));
    if (typeset) {
      const box=o.textBox || o.text.includes("\n"),size=o.fontSize;
      const font={widthOfTextAtSize:line=>measuredTextWidth(o,line)};
      const rows=box?wrapText(font,o.text,size,b.width,o.letterSpacing):[o.text];
      for (const [i,row] of rows.entries()) {
        if (!row.trim()) continue;
        const width=advanceWidth(font,row,size,o.letterSpacing,box ? 1 : o.horizontalScale);
        const metrics=textMeasureContext.measureText(row);
        const rest=Math.max(0,b.width-width);
        const inset=box ? (o.alignment==="right"?rest:o.alignment==="center"?rest/2:0) : o.textInsetX;
        const offset=box ? size*(1+i*o.lineHeight) : o.baselineOffset;
        quad(b.x+inset,b.y+b.height-offset,width,metrics.actualBoundingBoxAscent||size*.74,
          Math.max(metrics.actualBoundingBoxDescent||0,o.underline?size*.15:0),box?0:o.rotation);
      }
    } else if (native.ocrWord) {
      const n=native.bounds;
      quad(n.x,n.y,n.width,n.height,0,0,true);
    } else if (native.textMetrics?.length && native.textMetrics.length<=128) {
      for (const m of native.textMetrics) {
        if (!m.baselineStart || !(m.width>0) || !m.text?.trim()) continue;
        textMeasureContext.font=editorCanvasFont(m,100);
        const metrics=textMeasureContext.measureText(m.text);
        const hasInk=metrics.actualBoundingBoxAscent+metrics.actualBoundingBoxDescent>0;
        const up=(hasInk ? metrics.actualBoundingBoxAscent/100 : .75)*m.fontSize;
        const down=(hasInk ? metrics.actualBoundingBoxDescent/100 : .2)*m.fontSize;
        // A glyph's advance includes side bearings. Trim blank space
        // inside that advance, including the leading gap on digits.
        const unit=metrics.width>0 ? m.width/metrics.width : 0;
        const start=hasInk ? clamp(-metrics.actualBoundingBoxLeft*unit,0,m.width*.35) : 0;
        const end=hasInk ? clamp((metrics.width-metrics.actualBoundingBoxRight)*unit,0,m.width*.35) : 0;
        quad(m.baselineStart[0]+start*Math.cos(m.angle),m.baselineStart[1]+start*Math.sin(m.angle),
          m.width-start-end,up,down,m.angle,true);
      }
    }
    if (!lines.length) return item;
    const box=boundsFromPoints(lines.flat());
    // Malformed/reversed embedded metrics can point away from the paint.
    if (!overlapsBox(box,item.box) || !typeset && (box.width>item.box.width*1.3+2 || box.height>item.box.height*1.3+2)) return item;
    return item.footprint={...item,lines,box};
  }

  function drawTextOutline(outline,item) {
    if (!item.lines || item.lines.length===1 && item.lines[0].every(([x,y])=>
        Math.min(Math.abs(x-item.box.x),Math.abs(x-item.box.x-item.box.width))<.05 &&
        Math.min(Math.abs(y-item.box.y),Math.abs(y-item.box.y-item.box.height))<.05)) return;
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("width","100%");svg.setAttribute("height","100%");
    const path=document.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("d",item.lines.map(points=>"M"+points.map(([x,y])=>(x-item.box.x)+" "+(y-item.box.y)).join(" L")+" Z").join(" "));
    svg.append(path);
    outline.classList.add("traced");
    outline.append(svg);
  }

  function atPointer(entry,event) {
    const [x,y] = pointerToView(entry,event), rect = entry.pageSurface.getBoundingClientRect();
    const radius = (editMode==="text" ? 3 : 40) * entry.displayViewport.width/Math.max(1,rect.width);
    const nearbyItems=indexPage(entry).query({x:x-radius,y:y-radius,width:radius*2,height:radius*2});
    const candidates=editMode==="text" && nearbyItems.length<=160 ? nearbyItems.map(textFootprint) : nearbyItems;
    return { x,y,items:editMode==="text" ? wordAtPointer(candidates,x,y,radius)
      : hoveredItems(candidates,x,y,editMode,radius) };
  }

  function clearHover(entry = hoverEntry) {
    if (!entry) return;
    if (hoverEntry === entry) {
      hoverEntry = null;
      lastPointer = null;
      nearby = [];
    }
    entry.editorLayer.classList.remove("near-pointer");
    entry.hoverLayer.hidden = true;
    entry.hoverLayer.replaceChildren();
    entry.hoverSignature = null;
    entry.badgeRoute = null;
  }

  function queueHover(entry,event) {
    if (!entry.displayViewport || event.pointerType === "touch") return;
    if (hoverEntry !== entry) clearHover();
    hoverEntry = entry;
    lastPointer = { clientX:event.clientX, clientY:event.clientY, badge:!!event.target.closest(".pdf-layer-badge") };
    if (!hoverFrame) hoverFrame = requestAnimationFrame(() => { hoverFrame = 0; paintHover(); });
  }

  function elementBox(element,box) {
    for (const [style,value] of [["left",box.x],["top",box.y],["width",box.width],["height",box.height]]) {
      element.style[style] = `${value}px`;
    }
  }

  function paintHover(force = false) {
    const entry = hoverEntry;
    if (!entry?.editorLayer.isConnected || !lastPointer || editorBar.hidden) return;
    const layer = entry.hoverLayer;
    const rect = entry.pageSurface.getBoundingClientRect();
    if (lastPointer.clientX<rect.left || lastPointer.clientX>rect.right || lastPointer.clientY<rect.top || lastPointer.clientY>rect.bottom) return clearHover(entry);
    entry.editorLayer.classList.add("near-pointer");
    if (mode !== "select" || readOnly || inlineTextEditor || drawingTextArea) {
      layer.hidden=true;entry.hoverSignature=null;entry.badgeRoute=null;nearby=[];
      if (layer.childElementCount) layer.replaceChildren();
      return;
    }
    if (focusedTextArea?.has(selectedObject)) {
      // The box is the sole target until the user clears it. Moving the
      // cursor across neighboring words must not advertise more handles.
      const current=selectedItems().filter(object=>object.entry===entry);
      if (!force && entry.hoverSignature==="area") return;
      entry.hoverSignature="area";entry.badgeRoute=null;nearby=[];
      layer.replaceChildren();layer.hidden=!current.length;
      for (const object of current) {
        const outline=document.createElement("div");
        outline.className="pdf-target-outline active";
        const item=textFootprint({target:object,box:viewBounds(entry.displayViewport,object.bounds),viewport:entry.displayViewport});
        elementBox(outline,item.box);
        drawTextOutline(outline,item);
        layer.append(outline);
      }
      return;
    }
    if (hoverFreeze || (!force && lastPointer.badge && !layer.hidden)) return;
    if (!force && entry.badgeRoute && !layer.hidden) {
      const {x,y}=entry.badgeRoute;
      const dx=lastPointer.clientX-x, dy=lastPointer.clientY-y;
      // Keep a handle stationary while the pointer travels to it.
      if (entry.badgeRoute.boxes.some(b=>{
        const vx=b.x-x,vy=b.y-y, d=vx*vx+vy*vy;
        const t=d ? (dx*vx+dy*vy)/d : 0;
        return t>0 && t<=1 && Math.hypot(dx-vx*t,dy-vy*t)<8;
      })) return;
    }
    const {x,y,items} = atPointer(entry,lastPointer);
    const next = items.filter(item => !item.target.large || item.rank || item.target===selectedObject ||
      Math.min(x-item.box.x,item.box.x+item.box.width-x,y-item.box.y,item.box.y+item.box.height-y)<18);
    const signature = next.map(item => `${item.rank}:${item.target.id || item.target.candidateId}:${item.covered}:${item.target===selectedObject}`).join("|");
    if (!force && signature === entry.hoverSignature) return;
    entry.hoverSignature = signature;
    nearby = next;
    layer.replaceChildren();
    layer.hidden = !next.length;
    entry.badgeRoute=null;
    const outlines=new Map();
    const {width:pageWidth,height:pageHeight}=entry.displayViewport;
    const area=scroller.getBoundingClientRect();
    const left=Math.max(0,area.left-rect.left),right=Math.min(pageWidth,area.left+scroller.clientWidth-rect.left);
    const top=Math.max(0,area.top-rect.top),bottom=Math.min(pageHeight,area.top+scroller.clientHeight-rect.top);
    const placements=placeLayerBadges(next,pageWidth,pageHeight,{left,top,right,bottom,pointer:{x,y},selected:selectedObject});
    let previews=0;
    const budget={left:900000};
    for (const item of next) {
      const outline = document.createElement("div");
      outline.className = "pdf-target-outline"+(item.covered ? " covered" : "")+(selectedItems().includes(item.target) ? " active" : "");
      elementBox(outline,item.box);
      drawTextOutline(outline,item);
      if (item.target.kind!=="text") traceGraphic(outline,item,budget);
      layer.append(outline);
      outlines.set(item,outline);
      if (item.covered) {
        const showAsset = url => {
          if (!url || !outline.isConnected) return;
          const image = new Image();
          image.alt = "";
          image.src = url;
          outline.querySelector("img")?.remove();
          outline.prepend(image);
        };
        showAsset(item.target.assetDataUrl || item.target.ghost);
        if (previews++<4 && !item.target.assetDataUrl && !item.target.ghost && !readOnly) {
          scheduleReveal(item.target, showAsset);
        }
      }
    }
    const boxes=[];
    for (const {item,bounds,anchor} of placements) {
      if (!bounds) continue;
      const cx=bounds.x+bounds.width/2,cy=bounds.y+bounds.height/2;
      const leader=document.createElement("span");
      leader.className="pdf-badge-leader";
      const dx=anchor.x-cx,dy=anchor.y-cy;
      elementBox(leader,{x:cx,y:cy,width:Math.hypot(dx,dy),height:1});
      leader.style.transform="rotate("+Math.atan2(dy,dx)+"rad)";
      layer.append(leader);
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "pdf-layer-badge"+(item.covered ? " covered" : "");
      badge.textContent = String(item.rank);
      badge.tabIndex = -1;
      badge.setAttribute("aria-label", `Layer ${item.rank}, ${itemLabel(item.target)}${item.covered ? ", covered" : ""}`);
      badge.title=badge.getAttribute("aria-label")+" · Drag to move · Right-click for options";
      badge.classList.toggle("active",item.target===selectedObject);
      const identify=on=>{
        outlines.get(item).classList.toggle("identified",on);
        leader.classList.toggle("identified",on);
      };
      badge.addEventListener("pointerenter",()=>identify(true));
      badge.addEventListener("pointerleave",()=>identify(false));
      badge.addEventListener("pointerdown",event => {
        if (event.button !== 0) return;
        event.stopPropagation();
        beginTargetGesture(item.target,event,true);
      });
      badge.addEventListener("contextmenu",event => {
        event.preventDefault();
        event.stopPropagation();
        openTargetMenu(item.target,event,item.rank);
      });
      badge.addEventListener("click",event => event.stopPropagation());
      badge.addEventListener("dblclick",event => {
        event.preventDefault();
        event.stopPropagation();
        if (item.target.kind === "text") requestInlineEdit(() => resolveItem(item.target)).catch(reportError);
        else resolveItem(item.target).then(object=>{
          if (!object || object.locked) return;
          selectObject(object);
          if (object.note!=null) return editNote(object);
          if (object.kind==="shape") openProperties();
          else if (canCrop(object)) startCrop(object);
        }).catch(reportError);
      });
      elementBox(badge,bounds);
      layer.append(badge);
      boxes.push({x:rect.left+cx*rect.width/pageWidth,y:rect.top+cy*rect.height/pageHeight});
    }
    if (boxes.length) entry.badgeRoute={x:lastPointer.clientX,y:lastPointer.clientY,boxes};
  }

  let revealTimer = 0;
  let revealInFlight = false;
  function scheduleReveal(target, callback) {
    if (target.ghost === "" || revealTimer || revealInFlight || !target.operationIndices?.length) return;
    revealTimer = setTimeout(async () => {
      revealTimer = 0;
      if (!nearby.some(item => item.target === target) || !target.entry.editorLayer.isConnected) return;
      revealInFlight = true;
      try {
        const bounds = cropSpec(target.entry,target.bounds,Math.min(1.6,EDIT_RENDER_SCALE));
        const source = await renderIsolated(target,bounds);
        target.ghost = source?.toDataURL("image/png") || "";
        callback(target.ghost);
      } catch { target.ghost = ""; }
      finally {
        revealInFlight = false;
        const next = nearby.filter(item=>item.covered).slice(0,4).find(item=>item.target.ghost==null && item.target.operationIndices?.length);
        if (next) scheduleReveal(next.target,() => paintHover(true));
      }
    },120);
  }

  function reportError(error) { status(error?.message || String(error)); }
  function cmd(label,run,options) { return menuCommand(label,run,{error:reportError,...options}); }

  async function resolveItem(target) {
    if (!target || !belongsHere(target) || !target.entry.editorLayer.isConnected) return null;
    if (target.root) return target;
    const ticket = modeToken;
    const [object] = await materializeNative(target);
    return ticket === modeToken && target.entry.editorLayer.isConnected && belongsHere(object) ? object : null;
  }

  function mutateGroup(group, mutate) {
    if (readOnly || busy || !group.length || group.some(object => object.locked || object.removed
        || !belongsHere(object) || object.entry !== group[0].entry || !object.entry.editorLayer.isConnected)) {
      if (group.length) status("One of the selected items cannot be edited.");
      return;
    }
    const items = [];
    for (const object of group) {
      const before = stateOf(object);
      mutate(object);
      const after = stateOf(object);
      if (!statesEqual(before, after)) items.push({object,before,after});
    }
    if (!items.length) return;
    group[0].entry.hitIndex = null;
    for (const item of items) refreshObject(item.object);
    recordHistory({ type:"group",items });
    paintHover(true);
  }

  function addToSelection(object) {
    if (selectedObject && selectedObject.entry !== object.entry) selectedGroup.clear();
    if (!selectedGroup.size && selectedObject?.entry === object.entry && selectedObject !== object) selectedGroup.add(selectedObject);
    if (selectedGroup.has(object) || (selectedGroup.size===0 && selectedObject===object)) selectedGroup.delete(object);
    else selectedGroup.add(object);
    selectObject([...selectedGroup].at(-1) || null,{group:true});
    paintHover(true);
  }

  function beginTargetGesture(target,event,numbered) {
    if (readOnly || busy || event.button!==0) return;
    event.preventDefault();
    abortDrag?.();
    const entry=target.entry, start=pointerToPdf(entry,event), ticket=modeToken;
    const additive=event.shiftKey, original=selectedItems();
    const canMove=numbered || target===moveArmedObject
      || (!target.large && (original.includes(target) || (editMode==="objects" && !target.pageBackdrop)));
    let active=null, latest=null, canceled=false, ended=false, outline=null, guides=[];
    let snapped={};
    const pointerId=event.pointerId;
    hoverFreeze=true;
    function cleanup() {
      window.removeEventListener("pointermove",move,true);
      window.removeEventListener("pointerup",end,true);
      window.removeEventListener("pointercancel",cancel,true);
      outline?.remove();guides.forEach(guide=>guide.remove());guides=[];
      if (abortDrag===cancel) abortDrag=null;
      hoverFreeze=false;
    }
    const cancel=()=>{
      canceled=true;
      cleanup();
      clearHover(entry);
    };
    function inside(pointer) {
      const rect=entry.pageSurface.getBoundingClientRect();
      return pointer.clientX>=rect.left && pointer.clientX<=rect.right
        && pointer.clientY>=rect.top && pointer.clientY<=rect.bottom;
    }
    function movement(pointer) {
      if (!inside(pointer) || Math.hypot(pointer.clientX-event.clientX,pointer.clientY-event.clientY)<4) return null;
      const [x,y]=pointerToPdf(entry,pointer);
      const group=active || [target],bounds=groupBounds(group),page=pageBounds(entry);
      let dx=x-start[0],dy=y-start[1];
      if (snapGuides && !pointer.altKey) {
        const moved={...bounds,x:bounds.x+dx,y:bounds.y+dy};
        const viewport=viewBounds(entry.displayViewport,{...moved,x:moved.x-9,y:moved.y-9,width:moved.width+18,height:moved.height+18});
        const neighbors=indexPage(entry).query(viewport).filter(value=>belongsHere(value.target) && !group.includes(value.target)
          && !value.target.covered && !value.target.large);
        const scale=entry.displayViewport.scale;
        const candidate=snapMove(moved,neighbors.map(value=>value.target.bounds),scale);
        for (const [axis,extent] of [["x","width"],["y","height"]]) {
          const prior=snapped[axis];
          if (prior) {
            const delta=prior.guide-moved[axis]-moved[extent]*prior.basis;
            if (Math.abs(delta)*scale<9) candidate[axis]={...prior,delta};
          }
        }
        snapped=candidate;
        dx+=candidate.x?.delta || 0;dy+=candidate.y?.delta || 0;
      } else snapped={};
      const nextX=clamp(dx,page.x-bounds.x,page.x+page.width-bounds.x-bounds.width);
      const nextY=clamp(dy,page.y-bounds.y,page.y+page.height-bounds.y-bounds.height);
      return {dx:nextX,dy:nextY,bounds:{...bounds,x:bounds.x+nextX,y:bounds.y+nextY}};
    }
    function preview(pointer) {
      const state=movement(pointer);
      if (!state) {if (outline) outline.hidden=true;return;}
      if (!outline) {
        outline=document.createElement("div");
        outline.className="pdf-drag-preview";
        const budget={left:600000};
        for (const object of active || [target]) {
          const item=textFootprint(selectionEntry(object,0,entry.displayViewport));
          const part=document.createElement("div");
          part.className="pdf-target-outline identified";
          elementBox(part,item.box);
          drawTextOutline(part,item);
          if (object.kind!=="text") traceGraphic(part,item,budget);
          outline.append(part);
        }
        entry.editorLayer.append(outline);
      }
      outline.hidden=false;
      const [a,b,c,d]=entry.displayViewport.transform;
      outline.style.transform="translate("+(a*state.dx+c*state.dy)+"px,"+(b*state.dx+d*state.dy)+"px)";
      guides.forEach(guide=>guide.remove());guides=[];
      const page=pageBounds(entry);
      for (const [axis,guide] of Object.entries(snapped)) {
        const line=document.createElement("div");
        line.className="pdf-snap-guide";
        const box=axis==="x" ? {x:guide.guide,y:page.y,width:.2,height:page.height}
          : {x:page.x,y:guide.guide,width:page.width,height:.2};
        elementBox(line,viewBounds(entry.displayViewport,box));
        entry.editorLayer.append(line);guides.push(line);
      }
    }
    function commit(pointer) {
      if (!active || canceled || ticket!==modeToken || readOnly || !canMove) return;
      const next=movement(pointer);
      if (!next) return;
      mutateGroup(active,item=>{
        item.activated=true;
        item.bounds={...item.bounds,x:item.bounds.x+next.dx,y:item.bounds.y+next.dy};
      });
      if (active.includes(moveArmedObject)) setMoveArmed(null);
    }
    function move(pointer) {
      if (pointer.pointerId!==pointerId || !canMove || additive || matchStyle) return;
      latest=pointer;
      preview(pointer);
    }
    function end(pointer) {
      if (pointer.pointerId!==pointerId) return;
      latest=pointer;
      ended=true;
      cleanup();
      commit(pointer);
    }
    abortDrag=cancel;
    window.addEventListener("pointermove",move,true);
    window.addEventListener("pointerup",end,true);
    window.addEventListener("pointercancel",cancel,true);
    resolveItem(target).then(object=>{
      if (!object || canceled || ticket!==modeToken || readOnly || !object.entry.editorLayer.isConnected) return;
      if (matchStyle) return applyStyleTo(object);
      if (additive) return addToSelection(object);
      active=original.length>1 && original.includes(object) && !numbered ? original : [object];
      if (active.length===1) selectObject(object);
      if (ended && latest) commit(latest);
      else if (latest) preview(latest);
    }).catch(reportError);
  }

  function groupBounds(group) {
    return boundsFromPoints(group.flatMap(({bounds:b})=>[[b.x,b.y],[b.x+b.width,b.y+b.height]]));
  }

  async function resizeGroup() {
    const group = selectedItems(), expected = revision;
    if (group.length < 2) return;
    const answer = await askPdfAction("Resize selected items",[
      {id:"size",label:"Scale (%)",type:"number",value:100,min:10,max:500,step:"any",required:true},
    ]);
    if (!answer || revision !== expected || !group.every(object => selectedGroup.has(object))) return;
    const box=groupBounds(group), page=pageBounds(group[0].entry);
    const factor=Math.min(Number(answer.size)/100,(page.x+page.width-box.x)/box.width,(page.y+page.height-box.y)/box.height);
    mutateGroup(group,object => {
      object.activated=true;
      object.bounds={x:box.x+(object.bounds.x-box.x)*factor,y:box.y+(object.bounds.y-box.y)*factor,
        width:object.bounds.width*factor,height:object.bounds.height*factor};
      if (object.kind==="text") {
        for (const key of ["fontSize","baselineOffset","textInsetX","letterSpacing","sourceTextWidth"]) object[key]*=factor;
      }
    });
  }

  function showChooser(entry,targets,title,edit = false,location=null) {
    const rect = scroller.getBoundingClientRect();
    const list = targets.filter(belongsHere).slice(0,200);
    const commands=list.map((target,index)=>cmd(`${location?.stack[index]?.rank || nearby.find(item=>item.target===target)?.rank || index+1} · `
      + (target.kind==="text" ? String(target.text || "Text").slice(0,45) : itemLabel(target))
      + (location?.stack[index]?.covered ? " · covered" : ""),async () => {
      if (entry !== target.entry || !entry.editorLayer.isConnected) return;
      if (edit) return requestInlineEdit(()=>resolveItem(target));
      const object=await resolveItem(target);
      if (object) selectObject(object);
    }));
    if (!commands.length) commands.push(cmd("No selectable items nearby",()=>{}, {disabled:true}));
    commandMenu.show({x:location?.x ?? rect.left+10,y:location?.y ?? rect.top+8,title,commands});
  }

  function layerChooser(entry,location) {
    return cmd("Select underneath…",()=>showChooser(entry,location.stack.map(item=>item.target),"Select underneath",false,location));
  }

  function openProperties() { propertiesOpen=true; updateControls(); controls.MoreButton.setAttribute("aria-expanded","true"); }
  function startCrop(object) {
    if (!canCrop(object) || readOnly || busy || object.locked) return;
    setCropMode(cropModeObject === object ? null : object);
    paintHover(true);
  }

  function tool(name,hint,finish,{point = false} = {}) {
    closeInlineTextEditor();
    setCropMode(null);
    temporaryTool={name,hint,finish,point};
    setToolbarMode("external");
    updateControls();
  }

  function abortTool() {
    abortDrag?.();
    setCropMode(null);
    const previous=placement;
    placement=null;
    matchStyle=null;
    setToolbarMode("select");
    if (previous?.returnMode && previous.returnMode!==editMode) {
      setEditMode(previous.returnMode);
      for (const item of previous.returnSelection) if (item.entry.editorLayer.isConnected && !item.removed && !item.deleted) selectedGroup.add(item);
      selectObject([...selectedGroup].at(-1) || null,{group:true});
    }
    updateControls();
    paintHover(true);
  }

  function startTextResize(object) {
    if (busy || readOnly || object.locked || object.kind!=="text" || object!==selectedObject) return;
    closeInlineTextEditor();
    propertiesOpen=false;
    temporaryTool={hint:object.textBox ? "Drag a corner to scale text or an edge to reshape the box. Esc cancels."
      : "Drag a corner to resize text. Esc cancels."};
    setToolbarMode("resize-text");
    scroller.focus({preventScroll:true});
    paintHover(true);
  }

  function blankCommands(entry,point,offMode) {
    const action = (name, data) => onPageAction?.(name, { entry,point,...data });
    const text = editMode === "text";
    return [
      text ? cmd("Add text here",()=>addTextAt(entry,point),{disabled:readOnly}) : null,
      cmd("Paste here",()=>pasteFromClipboard(entry,point),{disabled:readOnly,keys:"Ctrl+V"}),
      text ? cmd("Recognize area",()=>{setToolbarMode("ocr");updateControls();},{disabled:readOnly})
        : cmd("Add image here",()=>{afterReplaceImage={entry,point};imageInput.click();},{disabled:readOnly}),
      !text && cmd("Shape…",()=>openShapeMenu(controls.ShapeMenu)),
      cmd("Select area",()=>action("area")),
      cmd("Page actions…",()=>action("page-menu")),
      cmd(offMode ? (text ? "Switch to Objects to edit this item" : "Switch to Text to edit this label")
        : (text ? "Switch to Objects" : "Switch to Text"),()=>setEditMode(text ? "objects" : "text",{focus:true})),
    ];
  }

  function targetCommands(object,location=null) {
    const unavailable = readOnly || busy || object.locked;
    const group = selectedItems();
    if (group.length > 1) return [
      cmd("Copy selection",copySelection,{keys:"Ctrl+C"}),
      cmd("Cut selection",cutSelection,{keys:"Ctrl+X",disabled:unavailable || group.some(item=>item.locked)}),
      cmd("Resize together…",resizeGroup,{disabled:unavailable}),
      cmd("Match style from first item",()=>startMatchStyle(group[0]),{disabled:unavailable}),
      cmd(`Delete ${group.length} selected items`,deleteSelectedObject,{danger:true,disabled:unavailable,keys:"Del"}),
    ];
    const commands = [];
    if (object.kind === "text") {
      commands.push(cmd("Edit text",()=>requestInlineEdit(()=>object),{keys:"Enter",disabled:unavailable}),
        cmd("Resize text",()=>startTextResize(object),{disabled:unavailable}),
        cmd("Copy text",copySelection,{keys:"Ctrl+C"}),
        cmd("Cut text",cutSelection,{keys:"Ctrl+X",disabled:unavailable}),
        cmd("Match style",()=>startMatchStyle(object),{disabled:unavailable}),
        cmd("Text properties",()=>beginRewriteText(object),{disabled:unavailable}));
      if (!object.native?.covered && !object.covered) commands.push(cmd("Highlight",()=>addHighlight(object),{disabled:unavailable}));
    } else {
      if (object.note != null && isReview(object.shape)) commands.push(cmd("Edit note…",()=>editNote(object),{disabled:unavailable}));
      if (canCrop(object)) commands.push(cmd(object.kind==="image" ? "Crop image" : "Crop graphic",()=>startCrop(object),{disabled:unavailable}));
      if (object.kind==="image") commands.push(cmd("Replace image…",()=>{afterReplaceImage={object};imageInput.click();},{disabled:unavailable}));
      if (object.renderMode==="shape") commands.push(cmd("Line and fill",openProperties,{disabled:unavailable}),
        cmd("Match style",()=>startMatchStyle(object),{disabled:unavailable}));
      commands.push(cmd("Copy",copySelection,{keys:"Ctrl+C"}),
        cmd("Cut",cutSelection,{keys:"Ctrl+X",disabled:unavailable}),
        cmd("Transform…",()=>transformGraphic(object),{disabled:unavailable}));
      if (object.large) commands.push(cmd("Move image",()=>setMoveArmed(object),{disabled:unavailable}));
    }
    const stack=location?.stack || nearby.filter(item=>item.rank && item.target.entry===object.entry && belongsHere(item.target));
    if (stack.length>1) commands.splice(1,0,layerChooser(object.entry,location || {stack}));
    commands.push(cmd("Page actions…",()=>onPageAction?.("page-menu",{entry:object.entry})));
    const label = object.kind==="text" ? "text" : object.kind==="whiteout" ? "cover" : object.kind==="shape" ? "shape" : object.kind;
    commands.push(cmd(`Delete ${label}`,deleteSelectedObject,{keys:"Del",danger:true,disabled:unavailable,reason:object.locked || ""}));
    return commands;
  }

  function openTargetMenu(target,event,rank = 0,location=null) {
    const ticket=modeToken;
    const x=event.clientX,y=event.clientY;
    resolveItem(target).then(object=>{
      if (!object || ticket!==modeToken || !object.entry.editorLayer.isConnected) return;
      if (rank || !selectedItems().includes(object)) selectObject(object);
      commandMenu.show({x,y,title:(rank ? `${rank} · ` : "")+(object.locked || itemLabel(object)),commands:targetCommands(object,location),focus:scroller});
    }).catch(reportError);
  }

  function onSheetContext(entry,event) {
    if (event.target.closest("input,textarea")) return;
    if (mode==="resize-text") abortTool();
    event.preventDefault();
    if (!entry.displayViewport) return;
    const { x,y,items }=atPointer(entry,event), point=pointerToPdf(entry,event);
    const area=onPageAction?.("area-menu",{entry,point});
    if (area?.length) return commandMenu.show({x:event.clientX,y:event.clientY,title:"Selected area",commands:area,focus:scroller});
    const result=hitAt(items,x,y);
    const location={x:event.clientX,y:event.clientY,stack:layersAt(items,x,y)};
    if (result) return openTargetMenu(result.target,event,0,location);
    const offMode=indexPage(entry).query({x:x-1,y:y-1,width:2,height:2}).some(value=>!belongsHere(value.target));
    const position={x:event.clientX,y:event.clientY,title:`Page ${entry.pageNumber}`,focus:scroller};
    const token=modeToken;
    const commands=blankCommands(entry,point,offMode);
    if (location.stack.length) commands.unshift(layerChooser(entry,location));
    Promise.resolve(onPageAction?.("link-commands",{entry,point})).then(links=>{
      if (token===modeToken && entry.editorLayer.isConnected) commandMenu.show({...position,commands:[...(links||[]),...commands]});
    }).catch(()=>commandMenu.show({...position,commands}));
  }

  function onSheetDoubleClick(entry,event) {
    if (editMode !== "text" || readOnly || mode !== "select" || event.target.closest("input,textarea")) return;
    const {x,y,items}=atPointer(entry,event), item=hitAt(items,x,y);
    if (!item) return;
    event.preventDefault();
    requestInlineEdit(()=>resolveItem(item.target)).catch(reportError);
  }

  async function editNote(object) {
    const ticket=revision;
    const answer=await askPdfAction("Edit note",[{id:"note",label:"Note",value:object.note,maxLength:1000,required:true}]);
    if (answer && ticket===revision) mutateGroup([object],item=>{item.note=answer.note;item.activated=true;});
  }

  async function transformGraphic(object) {
    const ticket=revision;
    const answer=await askPdfAction("Transform graphic",[
      {id:"action",label:"Action",value:"right",values:[["right","Rotate right 90°"],["left","Rotate left 90°"],
        ["custom","Rotate by degrees"],["x","Flip horizontally"],["y","Flip vertically"]]},
      {id:"degrees",label:"Custom angle (°)",type:"number",min:-360,max:360,step:"any",value:0},
    ]);
    if (!answer || ticket!==revision) return;
    mutateGroup([object],item=>{
      const rotated=object.entry.displayViewport.rotation%180!==0;
      if (answer.action==="x" || answer.action==="y") {
        const key=(answer.action==="x")!==rotated ? "flipX" : "flipY";
        item[key]=!item[key];
      } else {
        const delta=answer.action==="custom" ? Number(answer.degrees) : answer.action==="right" ? 90 : -90;
        item.graphicAngle=((Number(item.graphicAngle)||0)-delta*Math.PI/180)%(Math.PI*2);
      }
      item.activated=true;
    });
  }

  async function startMatchStyle(source) {
    if (source.kind==="text" && source.renderMode!=="text") await beginRewriteText(source,{focusToolbar:false});
    matchStyle=source;
    updateControls();
  }

  function applyStyleTo(object) {
    const source=matchStyle;
    if (!source || object===source) return;
    if (object.kind!==source.kind) return status("Choose an item of the same type.");
    const keys=source.kind==="text" ? ["fontFamily","fontSize","fontWeight","fontStyle","underline","strike","letterSpacing","color","opacity"]
      : ["color","fillColor","strokeWidth","strokeEnabled","filled","opacity"];
    mutateGroup([object],item=>{
      for (const key of keys) item[key]=source[key];
      if (item.kind==="text") { item.useNativeFont=false; resizeEditedTextBounds(item); }
      if (["line","arrow"].includes(item.shape)) { item.filled=false; item.strokeEnabled=true; }
      item.activated=true;
      if (item.native?.paintRecords?.length && item.renderMode==="shape") item.replaceAsset=true;
    });
    matchStyle=null;
    updateControls();
  }

  function addHighlight(object) {
    if (!object || object.kind!=="text" || object.native?.covered || readOnly) return;
    setEditMode("objects");
    registerObject({entry:object.entry,pageNumber:object.pageNumber,kind:"shape",source:"added",bounds:{...object.bounds},
      shape:"highlight",renderMode:"shape",color:"#e1b400",fillColor:"#ffe044",filled:true,strokeEnabled:false,opacity:.32},{historyEntry:true});
  }

  function chooseShape(shape,solid=false) {
    closeInlineTextEditor();
    setEditMode("objects");
    if (readOnly || busy) return;
    selectObject(null);
    temporaryTool={hint:shape==="whiteout" ? "Drag a visual cover. Hidden data remains in the PDF."
      : `Drag to draw a ${shape}. Shift constrains the shape.`};
    if (drawingTools.has(shape) && shape!=="whiteout") {
      temporaryTool.style={...pen,strokeEnabled:!solid,filled:solid};
    }
    setToolbarMode(shape);
    updateControls();
  }

  function openShapeMenu(button) {
    const variant=(shape,solid=false)=>{
      const icon=document.createElementNS("http://www.w3.org/2000/svg","svg");
      icon.setAttribute("aria-hidden","true");
      const width=["circle","triangle"].includes(shape)?16:22;
      icon.setAttribute("viewBox","-1 -1 "+(width+2)+" 18");
      const path=document.createElementNS(icon.namespaceURI,"path");
      path.setAttribute("d",pathForShape(shape,width,16,2).map(c=>c.join(" ")).join(" "));
      path.setAttribute("stroke","currentColor");
      path.setAttribute("stroke-width","1.6");
      path.setAttribute("fill",solid?"currentColor":"none");
      icon.append(path);
      return cmd(solid?"Filled "+shape:shape[0].toUpperCase()+shape.slice(1),()=>chooseShape(shape,solid),{icon,disabled:readOnly});
    };
    commandMenu.from(button,"Draw",[
      variant("line"),...["rectangle","circle","ellipse","triangle"].flatMap(name=>[variant(name),variant(name,true)]),
      cmd("Stamps…",chooseStamp,{disabled:readOnly}), cmd("Whiteout",()=>chooseShape("whiteout"),{disabled:readOnly}),
    ]);
  }

  function openReviewMenu(button) {
    commandMenu.from(button,"Review",[
      cmd("Highlight",()=>selectedObject?.kind==="text" ? addHighlight(selectedObject) : setEditMode("text"),{disabled:readOnly}),
      cmd("Arrow",()=>chooseShape("arrow"),{disabled:readOnly}),
      cmd("Callout",()=>chooseShape("callout"),{disabled:readOnly}),
      cmd("Cloud",()=>chooseShape("cloud"),{disabled:readOnly}),
      cmd("Stamps…",chooseStamp,{disabled:readOnly}),
    ]);
  }

  async function chooseStamp() {
    const remembered=JSON.parse(localStorage.getItem("excelsis-pdf-stamp") || '""');
    const result=await askPdfAction("Place stamp",[
      {id:"type",label:"Stamp",value:"Checked",values:[["Checked","Checked"],["Revise","Revise"],["date","Date"],["custom","Custom"],["image","Image"]]},
      {id:"note",label:"Custom text",value:typeof remembered==="string"?remembered:"",maxLength:100},
      {id:"file",label:"Stamp image",type:"file",accept:"image/png,image/jpeg,image/webp,image/gif,image/bmp"},
      {id:"store",label:"Remember custom text",type:"checkbox"},
    ]);
    if (!result || readOnly) return;
    const note=result.type==="date" ? new Intl.DateTimeFormat().format(new Date())
      : result.type==="custom" ? result.note.trim() : result.type==="image" ? "" : result.type;
    const image=result.type==="image" && result.file ? await normalizeImage(result.file) : null;
    if (!note && !image) return status("Choose an image or enter stamp text.");
    if (result.type==="custom" && result.store) localStorage.setItem("excelsis-pdf-stamp",JSON.stringify(note));
    setEditMode("objects");
    tool("stamp","Click to place the stamp.",(entry,point)=>{
      const bounds=constrainBounds(entry,{x:point[0],y:point[1]-34,width:Math.max(96,note.length*8),height:34});
      registerObject({entry,pageNumber:entry.pageNumber,kind:"shape",source:"added",shape:"stamp",renderMode:"shape",bounds,note,
        stampImage:image?.dataUrl,color:"#9d223c"},{historyEntry:true});
    },{point:true});
  }

  async function cutSelection() {
    const group=selectedItems(),ticket=revision,token=modeToken;
    if (busy || readOnly || !group.length || group.some(item=>item.locked)) return;
    const before=group.map(stateOf);
    await copySelection();
    const current=selectedItems();
    if (busy || readOnly || ticket!==revision || token!==modeToken || current.length!==group.length
        || group.some((item,i)=>item!==current[i] || item.locked || !item.entry.editorLayer.isConnected || !statesEqual(before[i],stateOf(item)))) {
      status("Selection changed during copy. Nothing was removed.");
      return;
    }
    deleteSelectedObject();
    if (group.every(item=>item.deleted)) status(group[0].kind==="text"
      ? "Text cut. Paste into a text box with Ctrl+V." : "Cut to clipboard. Ctrl+V to place, Ctrl+Z to undo.");
  }

  function copySelection() {
    const group=selectedItems();
    if (group.length && group.every(item=>item.kind==="text")) {
      return navigator.clipboard.writeText(group.map(item=>item.text).join("\n")).catch(()=>{
        const field=document.createElement("textarea");
        field.value=group.map(item=>item.text).join("\n");
        field.style.cssText="position:fixed;left:-1000px";
        document.body.append(field);
        field.select();
        const copied=document.execCommand("copy");
        field.remove();
        if (!copied) throw new Error("Windows could not copy the selected text.");
      });
    }
    return copyGraphics(group);
  }

  async function copyGraphics(group) {
    if (!clipboard?.write) throw new Error("The Windows graphics clipboard is unavailable.");
    if (!group.length) return;
    const specs=group.map(item=>clipboardObject(item,item.entry.page.userUnit || 1));
    if (specs.some(value=>!validClipboardObject(value)) || group.some(item=>item.locked)) {
      throw new Error("The selected artwork cannot be copied independently.");
    }
    const box=graphicExtents(group), canvas=document.createElement("canvas");
    const scale=Math.min(3,Math.sqrt(MAX_EDIT_PIXELS/(box.width*box.height)));
    canvas.width=Math.max(1,Math.ceil(box.width*scale));
    canvas.height=Math.max(1,Math.ceil(box.height*scale));
    const ctx=canvas.getContext("2d");
    ctx.scale(scale,scale);
    for (const item of group.slice().sort((a,b)=>(a.native?.paintIndex || a.ordinal)-(b.native?.paintIndex || b.ordinal))) {
      const {x,y,width,height}=item.bounds;
      ctx.save();
      ctx.translate(x-box.x+width/2,box.y+box.height-y-height/2);
      ctx.rotate(-(item.graphicAngle||0));
      ctx.scale(item.flipX?-1:1,item.flipY?-1:1);
      ctx.translate(-width/2,-height/2);
      ctx.globalAlpha=item.opacity;
      if (item.clip) {
        ctx.beginPath();ctx.rect(item.clip[0]*width,(1-item.clip[1]-item.clip[3])*height,item.clip[2]*width,item.clip[3]*height);ctx.clip();
      }
      if (item.renderMode==="shape" && !item.stampImage) paintShape(ctx,item);
      else ctx.drawImage(await loadImage(item.stampImage||item.assetDataUrl),0,0,width,height);
      ctx.restore();
    }
    const data=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
    if (!data) throw new Error("The selected artwork cannot be encoded for Windows.");
    const result=await clipboard.write(await data.arrayBuffer(),specs);
    if (result?.ok===false) throw new Error("Windows could not copy the selected artwork.");
    status(`${group.length===1 ? "Item" : "Selection"} copied.`);
  }

  async function pasteFromClipboard(entry = currentEntry(), point = null) {
    if (!entry || readOnly || busy) return;
    if (!clipboard?.read) throw new Error("The Windows graphics clipboard is unavailable.");
    const ticket=modeToken, content=await clipboard.read();
    if (ticket!==modeToken || !entry.editorLayer.isConnected || readOnly || !content) return;
    let specs=content.objects;
    if (!Array.isArray(specs) || !specs.length || !specs.every(validClipboardObject)) {
      if (!content.png?.length) throw new Error("Copy an image or an editable Viewer graphic first.");
      const image=await normalizeImage(new File([new Uint8Array(content.png)],"clipboard.png",{type:"image/png"}));
      specs=[{ kind:"image", x:0,y:0,width:image.width*.75,height:image.height*.75,assetDataUrl:image.dataUrl }];
    }
    if (ticket!==modeToken || !entry.editorLayer.isConnected || readOnly) return;
    const returnMode=editMode, returnSelection=selectedItems();
    setEditMode("objects");
    placement={entry,specs,returnMode,returnSelection};
    tool("paste","Click to place. Press Escape to cancel.",placeGraphics,{point:true});
    if (point) { placeGraphics(entry,point); setToolbarMode("select"); updateControls(); }
  }

  function placeGraphics(entry,point,dragBounds = null) {
    if (!placement || entry!==placement.entry || readOnly) return;
    const factor=entry.page.userUnit || 1, items=placement.specs;
    const {minX,minY,scale,...box}=graphicPlacement(items,pageBounds(entry),factor,point,dragBounds);
    const added=items.map(spec=>registerObject({
      entry,pageNumber:entry.pageNumber,kind:spec.kind,source:"added",renderMode:spec.kind,shape:spec.shape,vector:spec.vector,
      bounds:{x:box.x+(spec.x-minX)*scale,y:box.y+(spec.y-minY)*scale,width:spec.width*scale,height:spec.height*scale},
      assetDataUrl:spec.kind==="image"?spec.assetDataUrl:null,stampImage:spec.kind==="shape"?spec.assetDataUrl:null,
      opacity:spec.opacity,color:spec.color,fillColor:spec.fillColor,filled:spec.filled,strokeEnabled:spec.strokeEnabled,
      strokeWidth:Number.isFinite(spec.strokeWidth)?spec.strokeWidth*scale:undefined,graphicAngle:spec.graphicAngle,
      clip:spec.clip ? [...spec.clip] : null,note:spec.note,reverse:spec.reverse,flipX:spec.flipX,flipY:spec.flipY,
    },{select:false}));
    placement=null;
    selectedGroup.clear();
    if (added.length>1) added.forEach(item=>selectedGroup.add(item));
    selectObject(added.at(-1),{group:true});
    pushAddGroupHistory(added);
  }

  function onPrimaryEdit() {
    const object=selectedObject;
    if (!object) return;
    if (selectedItems().length>1) return commandMenu.from(controls.PrimaryEdit,"Selection",targetCommands(object));
    if (object.kind==="text") return requestInlineEdit(()=>object);
    if (object.note != null && isReview(object.shape)) return editNote(object);
    if (canCrop(object)) return startCrop(object);
    openProperties();
  }

  function moreCommands() {
    const entry=currentEntry();
    const all=entry?.displayViewport ? indexPage(entry).entries.filter(item=>belongsHere(item.target)).map(item=>item.target) : [];
    return [
      ...(selectedObject ? targetCommands(selectedObject) : []),
      cmd("Select item…",()=>showChooser(entry,all,"Select item"),{disabled:!all.length}),
      cmd("Select multiple",()=>tool("multi","Drag around visible items to select them.",boxSelect),{disabled:readOnly}),
      cmd("Paste here",()=>pasteFromClipboard(),{keys:"Ctrl+V",disabled:readOnly}),
      editMode==="text" && cmd("Recognize area",()=>{setToolbarMode("ocr");updateControls();},{disabled:readOnly}),
      editMode==="text" && cmd("AI OCR…",()=>document.getElementById("pdfAiOcr").click(),{disabled:readOnly}),
      cmd("Review…",()=>openReviewMenu(controls.MoreButton)),
      cmd(snapGuides?"Turn snap guides off":"Turn snap guides on",()=>{snapGuides=!snapGuides; status(snapGuides?"Snap guides on":"Snap guides off");}),
    ];
  }

  function beginObjectDrag(object, event) {
    if (readOnly || busy || event.button !== 0 || !belongsHere(object) || object.locked) return;
    const handle = event.target.closest(".pdf-resize-handle")?.dataset.handle || "move";
    const resizingText=mode==="resize-text" && object.kind==="text" && selectedObject===object;
    if (object.kind==="text" && handle!=="move" && !resizingText) return;
    const cropping = cropModeObject === object && canCrop(object) && handle !== "move";
    if (cropModeObject === object && handle === "move") {
      event.stopPropagation();
      selectObject(object);
      status("Crop mode is active. Drag a corner or edge handle inward.");
      return;
    }
    if (handle === "move" && (selectedObject !== object || moveArmedObject !== object)) {
      event.stopPropagation();
      selectObject(object);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    selectObject(object);
    const startPoint = pointerToPdf(object.entry, event);
    const startBounds = copyBounds(object.bounds);
    const before = stateOf(object);
    hoverFreeze = true;
    let cropBounds = null;
    let moved = false;
    try {
      object.root.setPointerCapture(event.pointerId);
    } catch {
      // Window-level listeners below still keep the resize active.
    }

    const onMove = (moveEvent) => {
      if (moveEvent.pointerId!==event.pointerId) return;
      const point = pointerToPdf(object.entry, moveEvent);
      const dx = point[0] - startPoint[0];
      const dy = point[1] - startPoint[1];
      if (!moved && Math.hypot(moveEvent.clientX - event.clientX, moveEvent.clientY - event.clientY) >= 4) {
        moved = true;
        if (!cropping) activateObject(object);
      }
      if (!moved) return;
      if (resizingText && handle.length===2) {
        const b=startBounds,west=handle.includes("w"),south=handle.includes("s");
        const vx=west ? -b.width : b.width,vy=south ? -b.height : b.height;
        const page=pageBounds(object.entry);
        const maxW=west ? b.x+b.width-page.x : page.x+page.width-b.x;
        const maxH=south ? b.y+b.height-page.y : page.y+page.height-b.y;
        const factor=clamp(1+(dx*vx+dy*vy)/(vx*vx+vy*vy),
          Math.max(1/before.fontSize,MIN_OBJECT_SIZE/b.width,MIN_OBJECT_SIZE/b.height),
          Math.min(500/before.fontSize,maxW/b.width,maxH/b.height));
        const width=b.width*factor,height=b.height*factor;
        object.bounds={x:west ? b.x+b.width-width : b.x,y:south ? b.y+b.height-height : b.y,width,height};
        for (const key of ["fontSize","baselineOffset","textInsetX","letterSpacing","sourceTextWidth"]) object[key]=before[key]*factor;
      } else if (handle === "move") {
        object.bounds = constrainBounds(object.entry, {
          ...startBounds,
          x: startBounds.x + dx,
          y: startBounds.y + dy,
        });
      } else {
        let x1 = startBounds.x;
        let y1 = startBounds.y;
        let x2 = startBounds.x + startBounds.width;
        let y2 = startBounds.y + startBounds.height;
        if (handle.includes("w")) x1 += dx;
        if (handle.includes("e")) x2 += dx;
        if (handle.includes("s")) y1 += dy;
        if (handle.includes("n")) y2 += dy;
        if (cropping) {
          x1 = clamp(x1, startBounds.x, startBounds.x + startBounds.width - MIN_OBJECT_SIZE);
          x2 = clamp(x2, startBounds.x + MIN_OBJECT_SIZE, startBounds.x + startBounds.width);
          y1 = clamp(y1, startBounds.y, startBounds.y + startBounds.height - MIN_OBJECT_SIZE);
          y2 = clamp(y2, startBounds.y + MIN_OBJECT_SIZE, startBounds.y + startBounds.height);
        }
        if (x2 - x1 < MIN_OBJECT_SIZE) {
          if (handle.includes("w")) x1 = x2 - MIN_OBJECT_SIZE;
          else x2 = x1 + MIN_OBJECT_SIZE;
        }
        if (y2 - y1 < MIN_OBJECT_SIZE) {
          if (handle.includes("s")) y1 = y2 - MIN_OBJECT_SIZE;
          else y2 = y1 + MIN_OBJECT_SIZE;
        }
        if (cropping) {
          cropBounds={x:x1,y:y1,width:x2-x1,height:y2-y1};
          if (!cropDraft) cropDraft={object,element:selectionElement(object.entry,cropBounds),bounds:cropBounds};
          cropDraft.bounds=cropBounds;
          positionElement(cropDraft.element,cropBounds,object.entry.displayViewport);
        } else {
          const lock=controls.LinkSize.checked && handle.length===2;
          const width=x2-x1;
          const height=lock ? width*startBounds.height/startBounds.width : y2-y1;
          object.bounds=constrainBounds(object.entry,{x:x1,y:lock && handle.includes("s") ? y2-height : y1,width,height});
        }
      }
      refreshObject(object);
    };

    const cancelResize=()=>onEnd({type:"pointercancel",pointerId:event.pointerId});
    const onEnd = (upEvent) => {
      if (upEvent.pointerId!==event.pointerId) return;
      if (abortDrag===cancelResize) abortDrag=null;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      if (object.root.hasPointerCapture(upEvent.pointerId)) object.root.releasePointerCapture(upEvent.pointerId);
      hoverFreeze=false;
      if (upEvent.type==="pointercancel") {
        applyState(object,before);setCropMode(null);
        if (resizingText) setToolbarMode("select");
        return;
      }
      if (moved && cropping) {
        updateControls();
      } else if (moved) {
        if (object.textBox && handle!=="move") { resizeEditedTextBounds(object); refreshObject(object); }
        object.entry.hitIndex=null;
        pushStateHistory(object,before);
        if (resizingText) setToolbarMode("select");
      }
      if (handle==="move") setMoveArmed(null);
      paintHover(true);
    };
    if (resizingText) abortDrag=cancelResize;
    window.addEventListener("pointermove",onMove,true);
    window.addEventListener("pointerup",onEnd,true);
    window.addEventListener("pointercancel",onEnd,true);
  }

  async function applyCrop() {
    const draft=cropDraft;
    if (!draft || draft.object!==selectedObject || readOnly || busy) return;
    const {object,bounds:b}=draft;
    const base=object.bounds;
    const clip=[(b.x-base.x)/base.width,(b.y-base.y)/base.height,b.width/base.width,b.height/base.height];
    mutateGroup([object],item=>{item.clip=clip;item.activated=true;});
    setCropMode(null);
    status("Crop applied. Undo restores the previous crop.");
  }

  function textNeedsOcr(text) {
    const cleaned = cleanOcrText(text);
    return !cleaned || /[\u0000-\u0008\uFFFD]/.test(cleaned);
  }

  async function prepareOcrCanvas(sourceCanvas) {
    const sourceImage = imageDataFromCanvas(sourceCanvas);
    const prepared = await imageWorker.run("prepare-ocr", {
      source: sourceImage,
    }, {
      transfer: [sourceImage.data.buffer],
    });
    const canvas = document.createElement("canvas");
    canvas.width = prepared.width;
    canvas.height = prepared.height;
    canvas.getContext("2d").putImageData(
      new ImageData(
        prepared.data instanceof Uint8ClampedArray
          ? prepared.data
          : new Uint8ClampedArray(prepared.data),
        prepared.width,
        prepared.height,
      ),
      0,
      0,
    );
    return canvas;
  }

  function recognizeOcrCanvas(sourceCanvas, { background = false, sparse = false } = {}) {
    const request = ocrTail.then(async () => {
      showOcrProgress = !background;
      try {
        const worker = await ensureOcrWorker();
        const ocrCanvas = await prepareOcrCanvas(sourceCanvas);
        const layout = background || sparse || ocrCanvas.width >= ocrCanvas.height * 1.8 ? "11" : "3";
        const output = { text: true, tsv: true, blocks: !background };
        await worker.setParameters({ tessedit_pageseg_mode: layout });
        const first = await worker.recognize(ocrCanvas, {}, output);
        if (cleanOcrText(first.data.text) || background) return first;
        await worker.setParameters({ tessedit_pageseg_mode: "6" });
        return worker.recognize(ocrCanvas, {}, output);
      } finally {
        showOcrProgress = false;
      }
    });
    ocrTail = request.catch(() => {});
    return request;
  }

  async function recognizeTextObject(object) {
    status(`Recognizing selected text on page ${object.pageNumber}...`);
    const spec = cropSpec(object.entry, object.originBounds || object.bounds, OCR_RENDER_SCALE, 1);
    const sourceCanvas = await renderCrop(object.entry, spec, "normal");
    const result = await recognizeOcrCanvas(sourceCanvas);
    const text = cleanOcrText(result.data.text);
    if (!text) throw new Error("No editable text was recognized in this object.");
    const lineRegions = ocrLineRegionsFromBlocks(
      result.data.blocks,
      sourceCanvas.width,
      sourceCanvas.height,
    );
    const recognizedLines = lineRegions
      .map((region) => cleanOcrText(region.text))
      .filter(Boolean);
    if (recognizedLines.length) object.text = recognizedLines.join("\n");
    let inferredTypography = null;
    if (lineRegions.length && object.assetDataUrl) {
      try {
        const asset = await loadImage(object.assetDataUrl);
        const assetCanvas = document.createElement("canvas");
        assetCanvas.width = asset.naturalWidth;
        assetCanvas.height = asset.naturalHeight;
        assetCanvas.getContext("2d").drawImage(asset, 0, 0);
        const assetImage = imageDataFromCanvas(assetCanvas);
        const scaleX = asset.naturalWidth / sourceCanvas.width;
        const scaleY = asset.naturalHeight / sourceCanvas.height;
        const primaryLine = [...lineRegions].sort(
          (first, second) => (second.inkWidth || second.width) - (first.inkWidth || first.width),
        )[0];
        const mappedRegion = {
          ...primaryLine,
          left: primaryLine.left * scaleX,
          top: primaryLine.top * scaleY,
          width: primaryLine.width * scaleX,
          height: primaryLine.height * scaleY,
          inkLeft: primaryLine.inkLeft * scaleX,
          inkWidth: primaryLine.inkWidth * scaleX,
          baselineY: primaryLine.baselineY * scaleY,
          fontSizePixels: primaryLine.fontSizePixels * scaleY,
          words: (primaryLine.words || []).map((word) => ({
            ...word,
            left: word.left * scaleX,
            top: word.top * scaleY,
            width: word.width * scaleX,
            height: word.height * scaleY,
          })),
        };
        const foregroundCrop = cropImageData(assetImage, mappedRegion);
        const assetScale = asset.naturalWidth / Math.max(0.01, object.originBounds.width);
        inferredTypography = await inferOcrTypography(
          foregroundCrop,
          mappedRegion,
          assetScale,
        );
      } catch (error) {
        console.warn("Could not infer selected text typography.", error);
      }
    }
    const fontNames = lineRegions
      .flatMap((region) => region.words || [])
      .map((word) => String(word.fontName || "").toLowerCase())
      .filter(Boolean);
    const fontDescription = fontNames.join(" ");
    if (inferredTypography) {
      object.fontFamily = inferredTypography.fontFamily;
      object.fontWeight = inferredTypography.fontWeight;
      object.fontStyle = inferredTypography.fontStyle;
      object.fontSize = inferredTypography.fontSize;
      object.horizontalScale = inferredTypography.horizontalScale;
      object.letterSpacing = inferredTypography.letterSpacing;
      object.baselineOffset = inferredTypography.baselineOffset;
      object.textInsetX = inferredTypography.textInsetX;
      object.sourceTextWidth = inferredTypography.sourceTextWidth;
      object.rotation = inferredTypography.rotation;
      object.useNativeFont = false;
    } else {
      if (/courier|mono|typewriter/.test(fontDescription)) object.fontFamily = "mono";
      else if (/times|serif|roman|georgia|garamond/.test(fontDescription)) object.fontFamily = "serif";
      else if (fontDescription) object.fontFamily = "sans";
      object.fontWeight = /bold|black|heavy/.test(fontDescription) ? "700" : "400";
      object.fontStyle = /italic|oblique/.test(fontDescription) ? "italic" : "normal";
    }
    const recognizedFontSizes = lineRegions
      .map((region) => Number(region.fontSizePixels) / spec.scale)
      .filter((size) => Number.isFinite(size) && size > 0);
    if (recognizedFontSizes.length && !inferredTypography) {
      object.fontSize = clamp(
        median(recognizedFontSizes),
        1,
        500,
      );
      const baselinePositions = lineRegions
        .map((region) => Number(region.baselineY) / spec.scale)
        .filter(Number.isFinite);
      const baselineGaps = baselinePositions
        .slice(1)
        .map((value, index) => value - baselinePositions[index])
        .filter((value) => value > 0);
      if (baselineGaps.length) {
        object.lineHeight = clamp(median(baselineGaps) / object.fontSize, 0.9, 1.8);
      }
      if (recognizedLines.length > 1) {
        object.fontSize = Math.min(
          object.fontSize,
          object.bounds.height / (recognizedLines.length * object.lineHeight),
        );
      }
      await ensureEditorFonts();
      const widestLine = Math.max(
        ...recognizedLines.map((line) => measuredTextWidth(object, line, object.fontSize)),
        0,
      );
      if (widestLine > object.bounds.width) {
        object.fontSize *= object.bounds.width / widestLine;
      }
      if (recognizedLines.length > 1) object.fontSize *= 0.9;
      object.fontSize = clamp(object.fontSize, 1, 500);
      object.baselineOffset = clamp(
        object.bounds.height * 0.82,
        object.fontSize,
        object.bounds.height + object.fontSize,
      );
    }
    if (!recognizedLines.length) object.text = text;
    if (object.text.includes("\n")) {
      object.sourceTextWidth = 0;
      object.horizontalScale = 1;
      object.letterSpacing = 0;
    } else if (!inferredTypography) {
      object.sourceTextWidth = object.bounds.width;
      object.horizontalScale = 1;
      fitOriginalTextSpacing(object);
    }
  }

  async function beginRewriteText(object, { focusToolbar = true } = {}) {
    if (
      readOnly
      || busy
      || !object
      || object.kind !== "text"
      || object.deleted
      || object.removed
    ) return;
    selectObject(object);
    const before = stateOf(object);
    const ticket = modeToken;
    let usedOcr = false;
    if (!object.native?.paintRecords?.length && textNeedsOcr(object.text)) {
      setBusy(true);
      try {
        await recognizeTextObject(object);
        usedOcr = true;
      } finally {
        setBusy(false);
      }
    }
    if (object.renderMode !== "text") {
      // PDF.js font programs use an internal glyph mapping and may be tiny
      // subsets. They are suitable for its own paint operations, not arbitrary
      // Unicode in an input/SVG or re-embedding with pdf-lib. Use our complete
      // Unicode editing font for replacement text in both preview and export.
      object.useNativeFont = false;
      await ensureEditorFonts();
      if (ticket !== modeToken || !object.entry.editorLayer.isConnected) return;
      fitOriginalTextSpacing(object);
      object.activated = true;
      object.renderMode = "text";
      refreshObject(object);
      status(
        usedOcr
          ? "OCR text is editable and replaces the original region. Undo restores the original appearance."
          : object.source === "ocr"
          ? "OCR text is editable and replaces the original region."
          : "Text is editable. Undo restores the exact original appearance.",
      );
    }
    pushStateHistory(object, before);
    if (focusToolbar) {
      propertiesOpen = true;
      updateControls();
      textInput?.focus();
      textInput?.select();
    }
  }

  async function beginEditObject(object) {
    if (!object || readOnly || busy) return;
    selectObject(object);
    if (object.kind === "text") {
      await beginRewriteText(object);
      return;
    }
    setCropMode(null);
    status("Image editing enabled. Drag the corner handles to resize, or right-click and choose Crop image.");
  }

  function recognitionBoundsForImage(object) {
    const base = normalizeBounds(object.originBounds || object.bounds);
    const baseArea = Math.max(0.01, base.width * base.height);
    let merged = copyBounds(base);
    for (const native of object.entry?.nativeObjects || []) {
      if (native.kind !== "image") continue;
      const candidate = normalizeBounds(native.bounds);
      const candidateArea = candidate.width * candidate.height;
      if (candidateArea < baseArea * 0.28 || candidateArea > baseArea * 3.25) continue;
      const overlapWidth = Math.max(
        0,
        Math.min(merged.x + merged.width, candidate.x + candidate.width)
          - Math.max(merged.x, candidate.x),
      );
      const overlapHeight = Math.max(
        0,
        Math.min(merged.y + merged.height, candidate.y + candidate.height)
          - Math.max(merged.y, candidate.y),
      );
      if (
        overlapWidth < Math.min(base.width, candidate.width) * 0.2
        || overlapHeight < Math.min(base.height, candidate.height) * 0.45
      ) continue;
      const union = normalizeBounds(boundsFromPoints([
        [merged.x, merged.y],
        [merged.x + merged.width, merged.y + merged.height],
        [candidate.x, candidate.y],
        [candidate.x + candidate.width, candidate.y + candidate.height],
      ]));
      if (
        union.width > base.width * 3.25
        || union.height > base.height * 2.25
        || union.width * union.height > baseArea * 5
      ) continue;
      merged = union;
    }
    return merged;
  }

  async function recognizeImageText(object) {
    if (
      readOnly
      || busy
      || !object
      || object.kind !== "image"
      || object.deleted
      || object.removed
    ) return;
    setCropMode(null);
    setMoveArmed(null);
    return liftOcrRegion(
      object.entry,
      recognitionBoundsForImage(object),
      { replaceObject: object },
    );
  }

  function createObjectDom(object) {
    const patch = document.createElement("img");
    patch.className = "pdf-edit-patch";
    patch.alt = "";
    patch.draggable = false;
    patch.hidden = true;

    const root = document.createElement("div");
    root.className = `pdf-edit-object ${object.kind}-object`;
    root.dataset.objectId = object.id;
    root.tabIndex = -1;
    const content = document.createElement("div");
    content.className = "pdf-edit-content";
    root.append(content);
    for (const handle of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
      const element = document.createElement("span");
      element.className = `pdf-resize-handle handle-${handle}`;
      element.dataset.handle = handle;
      root.append(element);
    }
    root.addEventListener("pointerdown", (event) => beginObjectDrag(object, event));
    object.entry.editorLayer.append(patch, root);
    object.patchElement = patch;
    object.root = root;
    object.content = content;
  }

  function registerObject(object, { historyEntry = false, select = true } = {}) {
    object.ordinal = nextObjectId++;
    object.id ||= `pdf-object-${object.ordinal}`;
    object.bounds = constrainBounds(object.entry, object.bounds);
    object.originBounds ||= copyBounds(object.bounds);
    object.patchBounds ||= copyBounds(object.originBounds);
    object.activated ??= object.source !== "native";
    object.color ||= "#111111";
    object.strokeWidth ??= 1.5;
    object.filled ??= false;
    object.strokeEnabled ??= true;
    object.fillColor ||= object.color;
    object.deleted ??= false;
    object.fontFamily ||= "sans";
    object.fontSize ||= 12;
    object.fontStyle ||= "normal";
    object.fontWeight ||= "400";
    object.underline ??= false;
    object.strike ??= false;
    object.text ||= "";
    object.horizontalScale = clamp(Number(object.horizontalScale) || 1, 0.05, 8);
    object.letterSpacing ??= 0;
    object.lineHeight ||= 1.18;
    object.opacity ??= 1;
    object.removed ??= false;
    object.renderMode ||= object.kind === "text" ? "text" : "image";
    object.rotation = Number(object.rotation) || 0;
    object.sourceTextWidth ??= 0;
    object.textInsetX ??= 0;
    object.baselineOffset ??= object.fontSize;
    object.useNativeFont ??= !!(object.nativeFontData && object.nativeFontFamily);
    objects.set(object.id, object);
    object.entry.editObjects ||= [];
    object.entry.editObjects.push(object);
    object.entry.hitIndex = null;
    createObjectDom(object);
    refreshObject(object);
    if (select) selectObject(object);
    if (historyEntry) pushAddHistory(object);
    return object;
  }

  function deleteSelectedObject() {
    if (readOnly || busy || !selectedObject || selectedObject.deleted || selectedObject.removed) return;
    const batch = selectedItems();
    if (batch.some(item=>item.kind==="image" && item.entry.editObjects.some(candidate=>candidate.source==="ocr"
        && !candidate.deleted && !candidate.removed && overlapsBox(candidate.patchBounds,item.bounds)))) {
      return status("This image backs an accepted OCR edit. Undo that edit before deleting the scan.");
    }
    if (batch.length > 1) {
      mutateGroup(batch, object => { object.activated = true; object.deleted = true; });
      selectObject(null);
      return;
    }
    const object = selectedObject;
    if (object.locked) return status(object.locked);
    const before = stateOf(object);
    if (object.source === "native" || object.source === "ocr") activateObject(object);
    object.deleted = true;
    refreshObject(object);
    selectObject(null);
    pushStateHistory(object, before);
  }

  async function getOperationList(entry) {
    if (entry.displayOperationList?.lastChunk) return entry.displayOperationList;
    let promise = operationListCache.get(entry.page);
    if (!promise) {
      promise = entry.page.getOperatorList();
      operationListCache.set(entry.page, promise);
    }
    return promise;
  }

  // Operator ranges ({ id, from, to }) of annotation appearances in one
  // render's own optimized list.
  function annotationOperationRanges(operationList) {
    const ranges = [];
    let start = -1, depth = 0, current = null;
    for (let index = 0; index < operationList.fnArray.length; index++) {
      const operation = operationList.fnArray[index];
      if (operation === pdfjs.OPS.beginAnnotation) {
        if (depth++ === 0) { start = index; current = operationList.argsArray[index]?.[0]; }
      } else if (operation === pdfjs.OPS.endAnnotation && depth > 0 && --depth === 0) {
        ranges.push({ id: current, from: start, to: index });
      }
    }
    return ranges;
  }

  const operationFilterCache = new WeakMap();
  function operationFilter(entry, operationList, variant) {
    if (variant === "normal") return null;
    // The renderer asks once per operator; build each filter once per list.
    let byVariant = operationFilterCache.get(operationList);
    if (!byVariant) operationFilterCache.set(operationList, byVariant = new Map());
    if (byVariant.has(variant)) return byVariant.get(variant);
    let filter;
    if (variant.startsWith("without-annotation")) {
      const id = variant === "without-annotations" ? null : variant.slice("without-annotation:".length);
      const ranges = annotationOperationRanges(operationList).filter(range => id === null || range.id === id);
      filter = index => !ranges.some(range => index >= range.from && index <= range.to);
    } else if (variant === "no-text-or-images") {
      filter = index => !textOperations.has(operationList.fnArray[index]) && !imageOperations.has(operationList.fnArray[index]);
    } else {
      const blocked = variant === "no-text" ? textOperations : imageOperations;
      filter = index => !blocked.has(operationList.fnArray[index]);
    }
    byVariant.set(variant, filter);
    return filter;
  }

  function cropSpec(entry, sourceBounds, desiredScale, padding = 0) {
    const bounds = expandBounds(sourceBounds, padding, entry.page.view);
    const unscaledWidth = Math.max(bounds.width, 0.1);
    const unscaledHeight = Math.max(bounds.height, 0.1);
    const limitedScale = Math.min(
      desiredScale,
      Math.sqrt(MAX_EDIT_PIXELS / Math.max(1, unscaledWidth * unscaledHeight)),
    );
    const scale = clamp(limitedScale, 0.5, desiredScale);
    const viewport = entry.page.getViewport({ scale, rotation: 0 });
    const corners = [
      viewport.convertToViewportPoint(bounds.x, bounds.y),
      viewport.convertToViewportPoint(bounds.x + bounds.width, bounds.y),
      viewport.convertToViewportPoint(bounds.x, bounds.y + bounds.height),
      viewport.convertToViewportPoint(bounds.x + bounds.width, bounds.y + bounds.height),
    ];
    const pixelBounds = boundsFromPoints(corners);
    const left = Math.max(0, Math.floor(pixelBounds.x));
    const top = Math.max(0, Math.floor(pixelBounds.y));
    const right = Math.min(Math.ceil(viewport.width), Math.ceil(pixelBounds.x + pixelBounds.width));
    const bottom = Math.min(Math.ceil(viewport.height), Math.ceil(pixelBounds.y + pixelBounds.height));
    const pdfCorners = [
      viewport.convertToPdfPoint(left, top),
      viewport.convertToPdfPoint(right, top),
      viewport.convertToPdfPoint(left, bottom),
      viewport.convertToPdfPoint(right, bottom),
    ];
    return {
      bounds: normalizeBounds(boundsFromPoints(pdfCorners)),
      height: Math.max(1, bottom - top),
      left,
      scale,
      top,
      viewport,
      width: Math.max(1, right - left),
    };
  }

  async function renderCrop(entry, spec, variant = "normal") {
    const canvas = document.createElement("canvas");
    canvas.width = spec.width;
    canvas.height = spec.height;
    const context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    // The untouched page bitmap already contains the exact original glyphs.
    // Reuse it for small native selections instead of replaying the entire
    // page twice. Fall back for rotation or insufficient display resolution.
    if (variant === "normal" && entry.hasBitmap && entry.displayViewport?.rotation === 0
        && entry.canvas.width >= spec.viewport.width * .9) {
      const ratio = entry.canvas.width / spec.viewport.width;
      context.drawImage(entry.canvas, spec.left*ratio, spec.top*ratio, spec.width*ratio, spec.height*ratio,
        0, 0, spec.width, spec.height);
      return canvas;
    }
    // Filter against this render task's own optimized list. The public
    // getOperatorList() disables optimization, so its indices cannot be used
    // here (especially after a PDF contains new fonts and image patches).
    let task;
    task = entry.page.render({
      background: "#ffffff",
      canvas,
      canvasContext: context,
      operationsFilter: variant === "normal" ? null : index => {
        const list = task?._internalRenderTask?.operatorList;
        if (!list?.fnArray) throw new Error("The PDF rendering program is unavailable for safe object separation.");
        return operationFilter(entry, list, variant)(index);
      },
      transform: [1, 0, 0, 1, -spec.left, -spec.top],
      viewport: spec.viewport,
    });
    await task.promise;
    return canvas;
  }

  function pdfBoundsFromPixelRegion(spec, region) {
    const left = spec.left + region.left;
    const top = spec.top + region.top;
    const right = left + region.width;
    const bottom = top + region.height;
    return normalizeBounds(boundsFromPoints([
      spec.viewport.convertToPdfPoint(left, top),
      spec.viewport.convertToPdfPoint(right, top),
      spec.viewport.convertToPdfPoint(left, bottom),
      spec.viewport.convertToPdfPoint(right, bottom),
    ]));
  }

  function isLargeScannedImage(native) {
    const page = pageBounds(native.entry);
    return native.bounds.width >= page.width * 0.18
      && native.bounds.height >= page.height * 0.075;
  }

  function nearestObject(objectsToSearch, point) {
    let nearest = objectsToSearch[0] || null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const object of objectsToSearch) {
      const inside = point[0] >= object.bounds.x
        && point[0] <= object.bounds.x + object.bounds.width
        && point[1] >= object.bounds.y
        && point[1] <= object.bounds.y + object.bounds.height;
      if (inside) return object;
      const centerX = object.bounds.x + object.bounds.width / 2;
      const centerY = object.bounds.y + object.bounds.height / 2;
      const distance = Math.hypot(point[0] - centerX, point[1] - centerY);
      if (distance < nearestDistance) {
        nearest = object;
        nearestDistance = distance;
      }
    }
    return nearest;
  }

  async function sourceDocument() {
    const bytes=getSourceBytes?.();
    if (!bytes) return null;
    let pending=nativeDocumentCache.get(bytes);
    if (!pending) {
      pending=import("./vendor/pdf-edit/pdf-export-runtime.mjs").then(async runtime=>({
        runtime, doc:await runtime.PDFDocument.load(bytes,{updateMetadata:false}),
      }));
      nativeDocumentCache.set(bytes,pending);
    }
    return pending;
  }

  async function paintRecords(entry, target = {kind:"text"}) {
    if (entry.sourcePaints) return entry.sourcePaints;
    const source=await sourceDocument();
    if (!source) return [];
    const {runtime,doc}=source;
    const page=doc.getPage(entry.pageNumber-1);
    if (entry.densePaint) {
      if (target.kind==="text" && !target.ocrWord) {
        return entry.textPaints ||= editPagePaint(page,entry.sourceFonts,runtime,null,{kind:"text"});
      }
      const {x,y,width,height}=target.bounds;
      return editPagePaint(page,entry.sourceFonts,runtime,null,{
        kind:target.ocrWord ? null : target.kind,bounds:{x:x-2,y:y-2,width:width+4,height:height+4},
      });
    }
    return entry.sourcePaints=editPagePaint(page,entry.sourceFonts,runtime);
  }

  async function renderIsolated(native,spec) {
    const chosen=new Set(native.operationIndices);
    if (!chosen.size) return null;
    const canvas=document.createElement("canvas");
    canvas.width=spec.width;canvas.height=spec.height;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    let task;
    // Leave graphics state and clip construction intact. Skip paint from
    // other occurrences. The optimized program is pinned with PDF.js.
    const paintOps=new Set([...textOperations,...imageOperations,
      pdfjs.OPS.constructPath,pdfjs.OPS.shadingFill,pdfjs.OPS.paintXObject]);
    task=native.entry.page.render({
      canvas,canvasContext:ctx,background:"rgba(0,0,0,0)",viewport:spec.viewport,
      transform:[1,0,0,1,-spec.left,-spec.top],
      operationsFilter:index=>{
        const list=task?._internalRenderTask?.operatorList;
        if (!list?.fnArray) return false;
        const op=list.fnArray[index];
        // Non-painting constructPath records are used to establish a clip.
        if (op===pdfjs.OPS.constructPath && list.argsArray[index]?.[0]===pdfjs.OPS.endPath) return true;
        return chosen.has(index) || !paintOps.has(op);
      },
    });
    await task.promise;
    return canvas;
  }

  async function materializeExact(native) {
    const {entry}=native;
    let matches=[];
    try {
      if (!native.annotation && (!native.ocrWord || native.claimedGraphics.length)) {
        const paints = await paintRecords(entry,native);
        if (native.ocrWord) {
          const parts = native.claimedGraphics.map(graphic => matchedPaints(graphic, paints)[0]);
          if (parts.every(Boolean) && new Set(parts).size === parts.length) matches = parts;
        } else matches=matchedPaints(native,paints);
      }
    }
    catch (error) {
      native.unavailable = /encrypted/i.test(error.message)
        ? "Read-only · this PDF is encrypted." : error.message;
    }
    if (!entry.editorLayer.isConnected) return [];
    if (native.ocrWord && !matches.length) return null;
    if (!native.annotation && (native.legacyPatchedText || native.legacyRasterText)) return null;
    const locked=(!matches.length && !native.annotation) || native.readOnly || (native.kind==="text" && !native.text)
      ? native.unavailable || "Read-only · this PDF item cannot be isolated safely." : null;
    native.paintRecords=native.legacyPatchedText || native.legacyRasterText ? [] : matches;
    const frame=native.kind==="text" ? native.bounds : matches[0]?.visibleBounds || native.bounds;
    const spec=cropSpec(entry,frame,EDIT_RENDER_SCALE,native.kind==="text" ? .75 : 0);
    let assetDataUrl=null;
    if ((native.kind!=="text" || native.ocrWord || native.groupMembers) && native.operationIndices.length) {
      const isolated=await renderIsolated(native,spec).catch(()=>null);
      assetDataUrl=isolated?.toDataURL("image/png");
    }
    if (!entry.editorLayer.isConnected) return [];
    const metrics=native.kind==="text" ? typographyFromPdfTextMetrics(native.textMetrics,spec.bounds) : null;
    const vector=matches[0]?.vector;
    const exactBounds=matches[0]?.visibleBounds || matches[0]?.bounds || spec.bounds;
    const originalBounds=native.kind==="text" ? spec.bounds : exactBounds;
    const object=registerObject({
      entry,pageNumber:entry.pageNumber,kind:vector && native.kind!=="text" ? "shape" : native.kind,source:"native",native,activated:false,
      bounds:{...originalBounds},originBounds:{...originalBounds},
      renderMode:native.kind==="text" && !assetDataUrl ? "text" : vector && native.kind!=="text" ? "shape" : "image",
      shape:vector ? "path" : undefined,
      assetDataUrl,ghost:native.ghost,color:native.annotation?.color || native.textColor || "#111111",text:native.text||"",
      fontSize:native.annotation?.fontSize || native.groupFont?.fontSize || clamp(native.bounds.height*.78,5,144),
      fontFamily:native.groupFont?.fontFamily,fontWeight:native.groupFont?.fontWeight,fontStyle:native.groupFont?.fontStyle,
      ...metrics,
      useNativeFont:false,large:native.large,locked,covered:native.covered,
      ocrConfidence:native.ocrWord?.confidence,ocrUncertain:(native.ocrWord?.confidence ?? 100) < OCR_UNCERTAIN_CONFIDENCE,
      ...(native.kind!=="text" ? vector : null),
    },{select:false});
    if (metrics?.sourceTextWidth) {
      await ensureEditorFonts();
      fitOriginalTextSpacing(object);
    }
    object.originalTextStyle = native.kind === "text" ? stateOf(object) : null;
    native.editObjects=[object];
    native.editObject=object;
    native.materialized=true;
    entry.hitIndex=null;
    return [object];
  }

  async function materializeRecognizedWord(native) {
    const { entry, ocrWord } = native;
    const spec = cropSpec(entry, native.bounds, EDIT_RENDER_SCALE, 1.5);
    const [left, top] = spec.viewport.convertToViewportPoint(native.bounds.x, native.bounds.y + native.bounds.height);
    const [right, bottom] = spec.viewport.convertToViewportPoint(native.bounds.x + native.bounds.width, native.bounds.y);
    const rawBox = {
      ...ocrWord, left: Math.floor(left - spec.left), top: Math.floor(top - spec.top),
      width: Math.ceil(right - left), height: Math.ceil(bottom - top), text: native.text,
    };
    // Separate ink in reading order. Restore the original coordinates for
    // both bitmap layers and for the baseline of the editable text.
    const turn = ocrWord.turn || 0;
    const upright = rotatedOcrCanvas(await renderCrop(entry, spec), turn);
    const box = undoOcrRotation(rawBox, (360-turn)%360, upright.width, upright.height);
    const source = imageDataFromCanvas(upright);
    const processed = await imageWorker.run("separate-ocr", {
      source, wordBoxes: [box], blocks: [], text: native.text,
    }, { transfer: [source.data.buffer] });
    if (!entry.editorLayer.isConnected) return [];
    const region = processed.regions?.[0] || box;
    const foreground = processed.maskedPixels
      ? cropImageData(processed.foreground,{left:0,top:0,width:upright.width,height:upright.height}) : null;
    const typography = foreground ? await inferOcrTypography(foreground, region, spec.scale) : null;
    if (turn && typography) {
      const anchor = undoOcrRotation({left:typography.textInsetX,top:typography.baselineOffset,width:0,height:0},
        turn, spec.bounds.width, spec.bounds.height);
      typography.textInsetX = anchor.left;
      typography.baselineOffset = anchor.top;
    }
    const restoreLayer = data => rotatedOcrCanvas(imageDataCanvas(data), -turn, true).toDataURL("image/png");
    if (!entry.editorLayer.isConnected) return [];
    const object = registerObject({
      entry, pageNumber: entry.pageNumber, kind: "text", source: "native", native, activated: false,
      bounds: spec.bounds, originBounds: copyBounds(spec.bounds), patchBounds: copyBounds(spec.bounds),
      patchDataUrl: processed.maskedPixels ? restoreLayer(processed.background) : null,
      assetDataUrl: processed.maskedPixels ? restoreLayer(processed.foreground) : null,
      renderMode: "image", text: native.text,
      fontSize: Math.max(2, (turn%180 ? native.bounds.width : native.bounds.height) * .9),
      color: foreground ? dominantForegroundColor(foreground) : "#111111", ...typography,
      rotation: ocrWord.turn ? ocrWord.turn*Math.PI/180 : typography?.rotation,
      useNativeFont: false, ocrConfidence: ocrWord.confidence,
      ocrUncertain: ocrWord.confidence < OCR_UNCERTAIN_CONFIDENCE,
      locked: processed.maskedPixels ? null : "Read-only · the recognized word could not be separated from its background.",
    }, { select: false });
    native.editObjects = [object];
    native.editObject = object;
    native.materialized = true;
    return [object];
  }

  async function materializeNative(native) {
    if (native.editObjects?.length) return native.editObjects;
    if (native.materializePromise) return native.materializePromise;
    native.materializePromise = (async () => {
      setBusy(true);
      status(`Separating ${native.kind} object on page ${native.entry.pageNumber}...`);
      try {
        const exact = await materializeExact(native);
        if (exact || native.ocrWord) {
          const result = exact || await materializeRecognizedWord(native);
          if (native.entry.editorLayer.isConnected) status(result[0]?.locked || "");
          return result;
        }
        const padding = native.kind === "text" ? 0.75 : 0.25;
        const spec = cropSpec(native.entry, native.bounds, EDIT_RENDER_SCALE, padding);
        const normalCanvas = await renderCrop(native.entry, spec, "normal");
        const backgroundCanvas = await renderCrop(
          native.entry,
          spec,
          native.annotation ? `without-annotation:${native.annotation.id}`
            : native.legacyRasterText || native.legacyPatchedText ? "no-text-or-images"
              : native.kind === "text" ? "no-text" : "no-images",
        );
        const normalImage = imageDataFromCanvas(normalCanvas);
        const renderedBackground = imageDataFromCanvas(backgroundCanvas);
        const processed = await imageWorker.run("separate-native", {
          source: normalImage,
          renderedBackground,
          maskLike: native.kind === "image" && native.maskLike,
          repairResidualText: !!native.legacyRasterText,
          segment: isLargeScannedImage(native),
        }, {
          transfer: [normalImage.data.buffer, renderedBackground.data.buffer],
        });
        const replacementBackground = processed.background;
        const foreground = processed.foreground;
        let textColor = null;
        if (native.legacyPatchedText) {
          // An old cover patch can hold baked pixels of another colour; take
          // the colour from the label's own text drawn without any images.
          const textOnly = imageDataFromCanvas(await renderCrop(native.entry, spec, "no-images"));
          const bare = imageDataFromCanvas(backgroundCanvas);
          const separatedText = await imageWorker.run("separate-native", {
            source: textOnly, renderedBackground: bare, maskLike: false, repairResidualText: false, segment: false,
          }, { transfer: [textOnly.data.buffer, bare.data.buffer] });
          textColor = dominantForegroundColor(separatedText.foreground);
        }
        if (native.kind === "image" && native.maskLike) {
          const regions = processed.regions || [];
          if (regions.length > 1 && regions.length <= MAX_SEGMENTED_OBJECTS) {
            const segmentSpecs = [];
            for (const region of regions) {
              const foregroundCrop = cropImageData(foreground, region);
              const backgroundCrop = cropImageData(replacementBackground, foregroundCrop.box);
              const bounds = pdfBoundsFromPixelRegion(spec, foregroundCrop.box);
              if (bounds.width < MIN_OBJECT_SIZE || bounds.height < MIN_OBJECT_SIZE) continue;
              segmentSpecs.push({ backgroundCrop, bounds, foregroundCrop });
            }
            if (segmentSpecs.length > 1) {
              const separated = segmentSpecs.map(({ backgroundCrop, bounds, foregroundCrop }) => (
                registerObject({
                  entry: native.entry,
                  pageNumber: native.entry.pageNumber,
                  kind: native.kind,
                  source: "native",
                  native,
                  activated: false,
                  bounds,
                  originBounds: copyBounds(bounds),
                  patchBounds: copyBounds(bounds),
                  patchDataUrl: imageDataToDataUrl(backgroundCrop),
                  assetDataUrl: imageDataToDataUrl(foregroundCrop),
                  renderMode: "image",
                  text: "",
                  fontSize: clamp(bounds.height * 0.78, 5, 144),
                  color: dominantForegroundColor(foregroundCrop),
                }, { select: false })
              ));
              native.editObjects = separated;
              native.editObject = separated[0];
              native.materialized = true;
              for (const object of separated) refreshObject(object);
              status(`Separated page ${native.entry.pageNumber} image into ${separated.length} visual objects.`);
              return separated;
            }
          }
        }
        const visualKind = native.kind;
        const nativeTypography = native.kind === "text"
          ? typographyFromPdfTextMetrics(native.textMetrics, spec.bounds)
          : null;
        const object = registerObject({
          entry: native.entry,
          pageNumber: native.entry.pageNumber,
          kind: visualKind,
          source: "native",
          native,
          activated: false,
          bounds: copyBounds(spec.bounds),
          originBounds: copyBounds(spec.bounds),
          patchBounds: copyBounds(spec.bounds),
          patchDataUrl: imageDataToDataUrl(replacementBackground),
          assetDataUrl: imageDataToDataUrl(foreground),
          renderMode: "image",
          text: native.text || "",
          fontSize: clamp(native.bounds.height * 0.78, 5, 144),
          color: textColor || dominantForegroundColor(foreground),
          ...nativeTypography,
        }, { select: false });
        if (native.annotation) {
          // Exact annotation values rather than pixel estimates.
          object.color = native.annotation.color;
          if (!nativeTypography) object.fontSize = native.annotation.fontSize;
        }
        if (nativeTypography?.sourceTextWidth) {
          await ensureNativeFont(object);
          if (!object.useNativeFont) await ensureEditorFonts();
          fitOriginalTextSpacing(object);
          refreshObject(object);
        }
        native.editObject = object;
        native.editObjects = [object];
        native.materialized = true;
        refreshObject(object);
        status(`${getSourceLabel?.() || "PDF"} - ${getEntries?.().length || 0} page(s)`);
        return [object];
      } finally {
        setBusy(false);
      }
    })();
    try {
      return await native.materializePromise;
    } finally {
      native.materializePromise = null;
    }
  }

  function boundsFromRecorded(entry, renderViewport, index) {
    const bboxes = entry.page.recordedBBoxes;
    if (!bboxes || bboxes.isEmpty(index)) return null;
    const left = bboxes.minX(index) * renderViewport.width;
    const top = bboxes.minY(index) * renderViewport.height;
    const right = bboxes.maxX(index) * renderViewport.width;
    const bottom = bboxes.maxY(index) * renderViewport.height;
    const bounds = normalizeBounds(boundsFromPoints([
      renderViewport.convertToPdfPoint(left, top),
      renderViewport.convertToPdfPoint(right, top),
      renderViewport.convertToPdfPoint(left, bottom),
      renderViewport.convertToPdfPoint(right, bottom),
    ]));
    return bounds.width >= 0.25 && bounds.height >= 0.25 ? bounds : null;
  }

  function mergeTextNatives(natives) {
    const merged = [];
    for (const native of natives) {
      const previous = merged.at(-1);
      if (previous) {
        const overlap = Math.max(
          0,
          Math.min(previous.bounds.y + previous.bounds.height, native.bounds.y + native.bounds.height)
            - Math.max(previous.bounds.y, native.bounds.y),
        );
        const overlapRatio = overlap / Math.max(0.1, Math.min(previous.bounds.height, native.bounds.height));
        const gap = native.bounds.x - (previous.bounds.x + previous.bounds.width);
        const maxHeight = Math.max(previous.bounds.height, native.bounds.height);
        if (overlapRatio > 0.55 && gap > -maxHeight * 0.25 && gap < maxHeight * 2.5) {
          previous.bounds = normalizeBounds(boundsFromPoints([
            [previous.bounds.x, previous.bounds.y],
            [previous.bounds.x + previous.bounds.width, previous.bounds.y + previous.bounds.height],
            [native.bounds.x, native.bounds.y],
            [native.bounds.x + native.bounds.width, native.bounds.y + native.bounds.height],
          ]));
          const needsSpace = previous.text && native.text
            && !/\s$/.test(previous.text)
            && !/^[,.;:!?)]/.test(native.text);
          previous.text += `${needsSpace ? " " : ""}${native.text}`;
          previous.operationIndices.push(...native.operationIndices);
          previous.textMetrics.push(...native.textMetrics);
          continue;
        }
      }
      merged.push(native);
    }
    return merged;
  }

  function mergeOccludedTextNatives(natives, images) {
    const result = [];
    for (const native of natives) {
      const metric = native.textMetrics?.[0];
      for (let i=result.length-1; metric && i>=0; i--) {
        const prior=result[i],before=prior.textMetrics?.[0];
        if (!before || Math.abs(Math.sin(before.angle-metric.angle))>.02) continue;
        const distance=Math.hypot(before.baselineStart[0]-metric.baselineStart[0],before.baselineStart[1]-metric.baselineStart[1]);
        if (distance>Math.max(before.fontSize,metric.fontSize)*.35) continue;
        const a=prior.bounds,b=native.bounds;
        const intersection=Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))
          *Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
        if (intersection/Math.max(1,Math.min(a.width*a.height,b.width*b.height))<.85) continue;
        const pad = Math.max(3,metric.fontSize*.5);
        const previousIndex=prior.paintIndex || -1;
        const nextIndex=native.paintIndex || Infinity;
        const cover=images.some(image=>{
          const b=image.bounds;
          return image.paintIndex>previousIndex && image.paintIndex<nextIndex
            && b.x>=a.x-pad && b.y>=a.y-pad && b.x+b.width<=a.x+a.width+pad && b.y+b.height<=a.y+a.height+pad
            && boundsOverlapRatio(b,a)>.75;
        });
        if (!cover) continue;
        // Earlier cover-and-add exports leave hidden, overlapping old text.
        // Expose only the latest run, but erase the full old footprint too.
        native.bounds=normalizeBounds(boundsFromPoints([[a.x,a.y],[a.x+a.width,a.y+a.height],[b.x,b.y],[b.x+b.width,b.y+b.height]]));
        native.occludedOldText=true;
        result.splice(i,1);
      }
      result.push(native);
    }
    return result;
  }

  function groupAdjacentTextNatives(natives) {
    const groups = [];
    const ordered = [...natives].sort((a, b) => {
      const ma = a.textMetrics?.[0], mb = b.textMetrics?.[0];
      return (ma?.angle || 0) - (mb?.angle || 0)
        || (mb?.baselineStart[1] || 0) - (ma?.baselineStart[1] || 0)
        || a.bounds.x - b.bounds.x;
    });
    for (const native of ordered) {
      const metric = native.textMetrics?.[0];
      const group = groups.find(candidate => {
        if (native.wordLine && candidate.wordLine===native.wordLine) return false;
        const first = candidate.textMetrics?.[0];
        if (!first || !metric || Math.abs(Math.sin(first.angle - metric.angle)) > .02) return false;
        const size = Math.max(first.fontSize, metric.fontSize);
        if (Math.min(first.fontSize, metric.fontSize) < size * .72) return false;
        // Independent text runs positioned on top of one another remain separate.
        if (boundsOverlapRatio(candidate.bounds,native.bounds)>.24) return false;
        if (Math.abs((candidate.paintIndex||0)-(native.paintIndex||0))>18) return false;
        const along = p => p[0] * Math.cos(first.angle) + p[1] * Math.sin(first.angle);
        const across = p => -p[0] * Math.sin(first.angle) + p[1] * Math.cos(first.angle);
        if (Math.abs(across(first.baselineStart) - across(metric.baselineStart)) > size * .12) return false;
        const end = Math.max(...candidate.textMetrics.map(m => along(m.baselineEnd)));
        const gap = along(metric.baselineStart) - end;
        // A space is a word boundary. Join only tightly set glyph fragments.
        return gap >= -size * .22 && gap <= size * .15;
      });
      if (!group) { groups.push({ ...native, textMetrics: [...(native.textMetrics || [])], operationIndices: [...native.operationIndices], textParts:[...(native.textParts || [])] }); continue; }
      const a = group.bounds, b = native.bounds;
      group.bounds = normalizeBounds(boundsFromPoints([[a.x,a.y],[a.x+a.width,a.y+a.height],[b.x,b.y],[b.x+b.width,b.y+b.height]]));
      group.occludedOldText ||= native.occludedOldText;
      group.textMetrics.push(...native.textMetrics);
      group.operationIndices.push(...native.operationIndices);
      group.textParts.push(...native.textParts);
      group.word ||= native.word;
      group.paintIndex=Math.max(group.paintIndex,native.paintIndex);
      const angle = group.textMetrics[0].angle, along = p => p[0]*Math.cos(angle)+p[1]*Math.sin(angle);
      const runs = [...group.textMetrics].sort((a,b)=>along(a.baselineStart)-along(b.baselineStart));
      group.text = runs.map((run,index) => {
        const gap = index ? along(run.baselineStart)-along(runs[index-1].baselineEnd) : 0;
        return (gap > run.fontSize*.18 ? " " : "") + run.text;
      }).join("");
    }
    return groups;
  }

  function hexFromRgbBytes(color) {
    return `#${Array.from(color || [0, 0, 0]).slice(0, 3)
      .map(value => clamp(Math.round(Number(value) || 0), 0, 255).toString(16).padStart(2, "0")).join("")}`;
  }

  function rectBounds(rect) {
    const [x1, y1, x2, y2] = Array.from(rect).map(Number);
    return normalizeBounds({ x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) });
  }

  function boundsIntersect(a, b) {
    return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  }

  let measureContext = null;
  function measureSansWidth(text, fontSize) {
    measureContext ||= document.createElement("canvas").getContext("2d");
    measureContext.font = `${fontSize}px Arial, Helvetica, sans-serif`;
    return Math.max(0.1, measureContext.measureText(text).width);
  }

  // Compare the page with and without annotation appearances inside a text's
  // box: when (almost) none of its own ink stays visible, a cover such as a
  // white ink "whiteout" stroke hides it.
  async function textHiddenByAnnotations(entry, native) {
    const spec = cropSpec(entry, native.bounds, 3, 0);
    const shown = imageDataFromCanvas(await renderCrop(entry, spec, "normal"));
    const bare = imageDataFromCanvas(await renderCrop(entry, spec, "without-annotations"));
    let ink = 0, visibleInk = 0;
    for (let index = 0; index < bare.data.length; index += 4) {
      const red = bare.data[index], green = bare.data[index + 1], blue = bare.data[index + 2];
      if (red + green + blue > 600) continue;
      ink++;
      if (Math.abs(red - shown.data[index]) + Math.abs(green - shown.data[index + 1])
        + Math.abs(blue - shown.data[index + 2]) < 60) visibleInk++;
    }
    return ink >= 12 && visibleInk / ink < 0.12;
  }

  // FreeText annotations (typed text added by other PDF tools) become editable
  // text natives and are updated in place on export, keeping their stacking
  // above covers. Page text hidden under an opaque annotation is not offered
  // through that cover.
  const ANNOTATIONS_THAT_NEVER_COVER = new Set(["Popup", "Link", "Widget"]);
  async function discoverAnnotationLayer(entry, renderViewport, operationList, pageText) {
    const annotationText = [], hiddenText = new Set();
    let annotations = [];
    try {
      annotations = await entry.page.getAnnotations({ intent: "display" });
    } catch (error) {
      console.warn("Could not read PDF annotations.", error);
      return { annotationText, hiddenText };
    }
    const visible = annotations.filter(annotation => annotation?.rect?.length === 4 && !annotation.noView && !annotation.hidden);
    const ranges = annotationOperationRanges(operationList);
    for (const annotation of visible) {
      if (annotation.annotationType !== pdfjs.AnnotationType.FREETEXT || (Number(annotation.rotation) || 0) % 360) continue;
      const lines = (annotation.textContent || []).map(line => String(line ?? ""));
      if (!lines.some(line => line.trim())) continue;
      const bounds = rectBounds(annotation.rect);
      if (bounds.width < MIN_OBJECT_SIZE || bounds.height < MIN_OBJECT_SIZE) continue;
      const appearance = annotation.defaultAppearanceData || {};
      const fontSize = clamp(Number(appearance.fontSize) || 10, 1, 500);
      const fontName = String(appearance.fontName || "Helv").replace(/[^A-Za-z0-9_.+-]/g, "") || "Helv";
      const color = hexFromRgbBytes(appearance.fontColor);
      // Glyph boxes recorded while the page was displayed give the exact extent.
      let glyphs = null;
      const range = ranges.find(candidate => candidate.id === annotation.id);
      if (range) for (let index = range.from; index <= range.to; index++) {
        if (!textOperations.has(operationList.fnArray[index])) continue;
        const box = boundsFromRecorded(entry, renderViewport, index);
        if (!box) continue;
        glyphs = glyphs ? normalizeBounds(boundsFromPoints([[glyphs.x, glyphs.y], [glyphs.x + glyphs.width, glyphs.y + glyphs.height],
          [box.x, box.y], [box.x + box.width, box.y + box.height]])) : box;
      }
      const text = lines.join("\n");
      const textMetrics = [];
      if (lines.length === 1) {
        const start = annotation.textPosition?.length === 2
          ? [bounds.x + Number(annotation.textPosition[0]), bounds.y + Number(annotation.textPosition[1])]
          : [bounds.x + 2, bounds.y + (bounds.height - fontSize) / 2 + fontSize * 0.22];
        const width = glyphs ? Math.max(0.1, glyphs.x + glyphs.width - start[0]) : measureSansWidth(text, fontSize);
        textMetrics.push({
          id: `annotation:${annotation.id}`, text, bounds: glyphs || bounds, baselineStart: start,
          baselineEnd: [start[0] + width, start[1]], fontSize, horizontalScale: 1, width, angle: 0, pdfFontName: fontName,
          fontFamily: /cour|mono/i.test(fontName) ? "mono" : /tim|serif/i.test(fontName) ? "serif" : "sans",
          fontWeight: /bold/i.test(fontName) ? "700" : "400",
          fontStyle: /ital|obl/i.test(fontName) ? "italic" : "normal",
        });
      }
      annotationText.push({
        entry, kind: "text", text, bounds, operationIndices: [], textMetrics,
        annotation: { id: annotation.id, fontSize, fontName, color, borderColor: hexFromRgbBytes(annotation.color), lines },
      });
    }
    for (const [index,annotation] of visible.entries()) {
      if (ANNOTATIONS_THAT_NEVER_COVER.has(annotation.subtype) || annotation.annotationType===pdfjs.AnnotationType.FREETEXT) continue;
      const range=ranges.find(candidate=>candidate.id===annotation.id);
      if (!range) continue;
      const reviewType={Line:"arrow",Polygon:"cloud",Highlight:"highlight",Stamp:"stamp"}[annotation.subtype];
      annotationText.push({ entry,kind:"annotation",reviewType,bounds:rectBounds(annotation.rect),
        paintIndex:range.to,text:annotation.contentsObj?.str || "",filled:reviewType!=="arrow",
        operationIndices:Array.from({length:range.to-range.from+1},(_,i)=>range.from+i),
        annotation:{id:annotation.id,reviewType,color:hexFromRgbBytes(annotation.color)},readOnly:!reviewType });
    }
    for (const native of annotationText.filter(item=>item.kind==="text")) {
      const range=ranges.find(candidate=>candidate.id===native.annotation.id);
      native.paintIndex=range?.to || operationList.fnArray.length;
      native.operationIndices=range ? Array.from({length:range.to-range.from+1},(_,i)=>range.from+i) : [];
    }
    return { annotationText, hiddenText };
  }

  async function discoverEntry(entry, renderViewport) {
    if (entry.nativeDiscovered) return;
    entry.nativeDiscovered = true;
    const operationList = await getOperationList(entry);
    entry.sourceFonts = new Map();
    const fontUnits = new Map();
    const encodings = new WeakMap();
    let sourceFont = null;
    let glyphUnit=.001;
    for (let index = 0; index < operationList.fnArray.length; index++) {
      if (operationList.fnArray[index] === pdfjs.OPS.setFont) {
        try { sourceFont = entry.page.commonObjs.get(operationList.argsArray[index][0]); } catch { sourceFont = null; }
        const unit=sourceFont?.fontMatrix?.[0];
        glyphUnit=Number.isFinite(unit) && unit>0 ? unit : .001;
        fontUnits.set(operationList.argsArray[index][0],glyphUnit);
      }
      if (!sourceFont?.name || !textOperations.has(operationList.fnArray[index])) continue;
      const key = sourceFont.name.toLowerCase();
      if (!entry.sourceFonts.has(key)) entry.sourceFonts.set(key, {
        composite: !!sourceFont.composite, vertical: !!sourceFont.vertical, glyphs: new Map(),
      });
      let record = entry.sourceFonts.get(key);
      if (sourceFont.type==="Type3") {
        record.encodings ||= new Map();
        if (!encodings.has(sourceFont)) encodings.set(sourceFont,type3EncodingKey(sourceFont.differences));
        const encoding=encodings.get(sourceFont);
        if (!record.encodings.has(encoding)) record.encodings.set(encoding,{composite:false,vertical:false,glyphs:new Map()});
        record=record.encodings.get(encoding);
      }
      for (const glyph of operationList.argsArray[index]?.[0] || []) {
        if (typeof glyph !== "object" || !Number.isFinite(glyph?.originalCharCode) || !Number.isFinite(glyph.width)) continue;
        record.glyphs.set(glyph.originalCharCode, { width: glyph.width*(glyphUnit*1000), unicode: glyph.unicode, isSpace: glyph.isSpace });
      }
    }
    let textMetrics = [];
    try {
      const textContent = await entry.page.getTextContent();
      textMetrics = textContent.items
        .map((item, index) => {
          let nativeFont = null;
          try {
            nativeFont = entry.page.commonObjs.get(item.fontName);
          } catch {
            // The text metric remains usable even when a malformed PDF omits its font program.
          }
          const metric = pdfTextMetricFromItem(
            item,
            {
              ...textContent.styles?.[item.fontName],
              fontFamily: nativeFont?.name
                || textContent.styles?.[item.fontName]?.fontFamily,
              loadedName: nativeFont?.loadedName,
              fontName: nativeFont?.name,
            },
            index,
          );
          if (!metric || !nativeFont) return metric;
          const nativeFontData = nativeFont.data instanceof Uint8Array
            ? nativeFont.data
            : nativeFont.data instanceof ArrayBuffer
              ? new Uint8Array(nativeFont.data)
              : null;
          metric.fontWeight = nativeFont.bold ? "700" : metric.fontWeight;
          metric.fontStyle = nativeFont.italic ? "italic" : metric.fontStyle;
          metric.nativeFontData = nativeFontData;
          metric.nativeFontFamily = String(nativeFont.loadedName || item.fontName || "");
          metric.nativeFontKey = [
            item.fontName,
            nativeFont.loadedName,
            nativeFont.name,
          ].filter(Boolean).join(":");
          metric.nativeFontName = String(nativeFont.name || "");
          return metric;
        })
        .filter(Boolean);
    } catch (error) {
      console.warn("Could not read native PDF text metrics.", error);
    }
    textMetrics = textMetrics.slice(0, MAX_NATIVE_OBJECTS_PER_PAGE);
    const displayText=[],byText=new Map();
    const geometry=paintGeometry(pdfjs.OPS,operationList,imageOperations);
    const annotationRanges=annotationOperationRanges(operationList);
    const inAnnotation=index=>annotationRanges.some(range=>index>=range.from && index<=range.to);
    let textRendering=0,paintColor="#000000";
    const wordLayout=trackWordLayout(pdfjs.OPS,fontUnits);
    const renderingStack=[];
    for (let index=0;index<operationList.fnArray.length;index++) {
      const op=operationList.fnArray[index];
      wordLayout.record(op,operationList.argsArray[index],index);
      if (op===pdfjs.OPS.save) renderingStack.push([textRendering,paintColor]);
      if (op===pdfjs.OPS.restore) [textRendering,paintColor]=renderingStack.pop() || [0,"#000000"];
      if (op===pdfjs.OPS.setFillRGBColor && /^#[0-9a-f]{6}$/i.test(operationList.argsArray[index]?.[0])) {
        paintColor=operationList.argsArray[index][0];
      }
      if (op===pdfjs.OPS.setTextRenderingMode) textRendering=operationList.argsArray[index]?.[0] || 0;
      if (!textOperations.has(op) || textRendering===3 || textRendering===7 || inAnnotation(index) || geometry.get(index)?.mask) continue;
      const text=textFromOperatorArguments(operationList.argsArray[index]).trim();
      const bounds=boundsFromRecorded(entry,renderViewport,index);
      if (!text || !bounds) continue;
      const previous=byText.get(text) || [];
      const occurrence=previous.filter(prior=>boundsOverlapRatio(prior,bounds)>.75).length;
      previous.push(bounds);
      byText.set(text,previous);
      displayText.push({text,bounds,index,occurrence,color:paintColor,words:paintedWordPositions(operationList.argsArray[index]?.[0])});
    }
    entry.glyphDisplay=displayText.length>textMetrics.length && displayText.length<=12000 ? displayText : null;
    const textNatives = discoverNativeText(textMetrics, displayText)
      .slice(0, MAX_NATIVE_OBJECTS_PER_PAGE).map(native => ({ ...native, entry }));

    const discoveredImageNatives = [];
    let indexedImages=0;
    for (let index = 0; index < operationList.fnArray.length; index += 1) {
      const operation = operationList.fnArray[index];
      if (!imageOperations.has(operation) || inAnnotation(index)) continue;
      const ink=geometry.get(index);
      if (ink?.mask) { indexedImages++; continue; }
      const bounds = boundsFromRecorded(entry, renderViewport, index);
      if (!bounds) continue;
      indexedImages++;
      discoveredImageNatives.push({
        entry,ink,
        kind: "image",
        text: "",
        bounds,
        maskLike: imageMaskOperations.has(operation),
        paintIndex:index,
        occurrence:discoveredImageNatives.filter(item=>boundsOverlapRatio(bounds,item.bounds)>.82).length,
        operationIndices: [index],
      });
      if (discoveredImageNatives.length + textNatives.length >= MAX_NATIVE_OBJECTS_PER_PAGE) break;
    }
    const coordinates = entry.page.imageCoordinates || [];
    const missingImages=coordinates.length>6*indexedImages;
    for (let index = 0; index + 5 < coordinates.length; index += 6) {
      const first = [
        coordinates[index] * renderViewport.width,
        coordinates[index + 1] * renderViewport.height,
      ];
      const second = [
        coordinates[index + 2] * renderViewport.width,
        coordinates[index + 3] * renderViewport.height,
      ];
      const third = [
        coordinates[index + 4] * renderViewport.width,
        coordinates[index + 5] * renderViewport.height,
      ];
      const fourth = [
        second[0] + third[0] - first[0],
        second[1] + third[1] - first[1],
      ];
      const bounds = normalizeBounds(boundsFromPoints(
        [first, second, third, fourth].map((point) => renderViewport.convertToPdfPoint(...point)),
      ));
      if (bounds.width < 0.5 || bounds.height < 0.5) continue;
      // Recorded operation boxes include effects/dependencies and may be
      // inflated. The image quad is the actual placement, not a second image.
      const duplicate = discoveredImageNatives.find(native => {
        if (native.coordinateMatched) return false;
        const a=native.bounds,intersection=Math.max(0,Math.min(a.x+a.width,bounds.x+bounds.width)-Math.max(a.x,bounds.x))
          *Math.max(0,Math.min(a.y+a.height,bounds.y+bounds.height)-Math.max(a.y,bounds.y));
        const union=a.width*a.height+bounds.width*bounds.height-intersection;
        return intersection/Math.max(1,union)>.5;
      });
      if (duplicate) { duplicate.bounds = bounds; duplicate.coordinateMatched = true; }
      if (!duplicate && missingImages) {
        discoveredImageNatives.push({
          entry,
          kind: "image",
          text: "",
          bounds,
          maskLike: false,
          paintIndex:discoveredImageNatives.at(-1)?.paintIndex || 0,
          occurrence:discoveredImageNatives.filter(item=>boundsOverlapRatio(bounds,item.bounds)>.82).length,
          operationIndices: [],
        });
      }
      if (discoveredImageNatives.length + textNatives.length >= MAX_NATIVE_OBJECTS_PER_PAGE) break;
    }
    const page = pageBounds(entry);
    const pageArea = Math.max(1, page.width * page.height);
    const imageNatives=discoveredImageNatives;
    for (const native of imageNatives) native.large=native.bounds.width*native.bounds.height/pageArea>=.82;
    entry.densePaint = operationList.fnArray.length > 12000;
    const positionedText=refinePaintTargets(textNatives,wordLayout,pdfTextMetricFromItem,page);
    const editableText = groupAdjacentTextNatives(mergeOccludedTextNatives(positionedText,imageNatives)
      .flatMap(native=>splitNativeWords(native,wordLayout)).slice(0,MAX_NATIVE_OBJECTS_PER_PAGE));
    for (const native of editableText) {
      // Older cover-and-add saves could bake portions of a fragmented label
      // into several small image patches. Repair that composite label as one
      // region, preserving the underlying vector lines. Large artwork or page
      // images never qualify for this narrow legacy repair.
      const bounds = native.bounds;
      const smallPatches = imageNatives.filter(image => {
        const b = image.bounds;
        return b.width <= bounds.width * 1.2 && b.height <= bounds.height * 1.6
          && b.x >= bounds.x - bounds.height && b.x + b.width <= bounds.x + bounds.width + bounds.height
          && b.y < bounds.y + bounds.height && b.y + b.height > bounds.y;
      });
      native.legacyRasterText = native.textMetrics.length >= 3 && smallPatches.length >= 3;
      // Older cover-and-add: a hidden previous run under the latest one plus a
      // padded raster cover patch that may hold baked glyphs of the original.
      // Its background drops page text and those patches, but keeps the vector
      // drawing (no residual inpainting, which would erase nearby leader lines).
      const pad = Math.max(3, (native.textMetrics?.[0]?.fontSize || 10) * .5);
      const coverPatches = native.legacyRasterText || !native.occludedOldText ? [] : imageNatives.filter(image => {
        const b = image.bounds;
        return b.x >= bounds.x - pad && b.y >= bounds.y - pad
          && b.x + b.width <= bounds.x + bounds.width + pad && b.y + b.height <= bounds.y + bounds.height + pad;
      });
      native.legacyPatchedText = coverPatches.length > 0;
      // Include the full bitmap footprint when a broken final character
      // extends just beyond its now-invalid Unicode text metric.
      const patches = native.legacyRasterText ? smallPatches.filter(image => image.bounds.height <= bounds.height) : coverPatches;
      for (const image of patches) {
        native.bounds = normalizeBounds(boundsFromPoints([[native.bounds.x,native.bounds.y],
          [native.bounds.x+native.bounds.width,native.bounds.y+native.bounds.height],
          [image.bounds.x,image.bounds.y],[image.bounds.x+image.bounds.width,image.bounds.y+image.bounds.height]]));
      }
    }
    const { annotationText } = await discoverAnnotationLayer(entry, renderViewport, operationList, editableText);
    if (!entry.editorLayer.isConnected) return;
    const known = [...annotationText, ...editableText.slice(0, MAX_NATIVE_OBJECTS_PER_PAGE)];
    if (entry.densePaint) publishCandidates(entry, known);
    const graphics=[], repeats=new Map();
    // Keep ordinary pages small, with a shared reserve for large drawings.
    // Yield regularly so the active sheet still responds to navigation.
    let sliceStart=performance.now();
    for (let index=0;index<operationList.fnArray.length;index++) {
      if ((index & 1023)===0 && performance.now()-sliceStart>9) {
        await new Promise(resolve=>setTimeout(resolve,0));
        if (!entry.editorLayer.isConnected) return;
        sliceStart=performance.now();
      }
      if (operationList.fnArray[index]!==pdfjs.OPS.constructPath || inAnnotation(index)) continue;
      const method=operationList.argsArray[index]?.[0];
      const ink=geometry.get(index);
      if (method===pdfjs.OPS.endPath || ink?.mask) continue;
      const bounds=boundsFromRecorded(entry,renderViewport,index);
      if (!bounds) continue;
      if (graphics.length>=MAX_NATIVE_OBJECTS_PER_PAGE) {
        if (extraDrawingPaths>=EXTRA_DRAWING_PATHS_PER_DOCUMENT) break;
        extraDrawingPaths++;
      }
      const key=[bounds.x,bounds.y,bounds.width,bounds.height].join(",");
      const occurrence=repeats.get(key) || 0;
      repeats.set(key,occurrence+1);
      graphics.push({ entry,kind:"graphic",text:"",bounds,ink,paintIndex:index,operationIndices:[index],occurrence,
        pageBackdrop:bounds.width*bounds.height>=pageArea*.95 && index<(known[0]?.paintIndex??100),
        filled:method!==pdfjs.OPS.stroke && method!==pdfjs.OPS.closeStroke });
    }
    const objects = [...imageNatives, ...graphics];
    const glyphs = objects.filter(mightBeLetter);
    entry.ocrGlyphs = glyphs;
    const held = new Set(glyphs);
    const background = !document.getElementById("pdfWorkspace")?.classList.contains("pdf-protected")
      && (imageNatives.length || (glyphs.length && !editableText.length)
      || glyphs.some(item=>item.maskLike) || glyphs.filter(item=>item.filled).length>=5);
    entry.pendingPageText = background ? { glyphs, known } : null;
    publishCandidates(entry, [...known, ...objects.filter(item => !background || !held.has(item))]);
    applyCodexWords(entry);
    schedulePageRecognition();
    if (!readOnly && entry.pageNumber===1 && known.length
      && (getSourceBytes?.()?.byteLength || 0)>8_000_000) {
      // Start parsing the editable copy only after the sharp first sheet.
      // The first double-click then reuses this promise, even during parsing.
      setTimeout(()=>{
        if (!document.hidden && entry.editorLayer.isConnected && !readOnly) sourceDocument().catch(()=>{});
      },650);
    }
  }

  function createEditorLayer(entry) {
    if (entry.editorLayer) return;
    const layer = document.createElement("div");
    layer.className = "pdf-editor-layer";
    layer.dataset.page = String(entry.pageNumber);
    (entry.pageSurface || entry.pageElement).insertBefore(layer, entry.loading);
    entry.editorLayer = layer;
    entry.editObjects = [];
    entry.nativeObjects = [];
    entry.nextCandidate = 0;
    const decorations = document.createElement("div");
    decorations.className = "pdf-hover-layer";
    decorations.hidden = true;
    layer.append(decorations);
    entry.hoverLayer = decorations;
    layer.addEventListener("pointerenter", event => queueHover(entry,event));
    layer.addEventListener("pointermove", event => queueHover(entry,event));
    layer.addEventListener("pointerleave", () => { if (!hoverFreeze) clearHover(entry); });
    // Chromium can send contextmenu on either press or release. A right
    // gesture in Text mode dispatches exactly one menu from pointerup.
    layer.addEventListener("contextmenu", event => {
      if (rightAreaPointer && event.button===2) {
        event.preventDefault();
        event.stopPropagation();
      }
    },true);
    layer.addEventListener("contextmenu", event => onSheetContext(entry,event));
    layer.addEventListener("dblclick", event => onSheetDoubleClick(entry,event));
    layer.addEventListener("pointerdown", event => beginPageTool(entry,event));
  }

  function centeredPlacement(entry, width, height) {
    const page = pageBounds(entry);
    return {
      x: page.x + (page.width - width) / 2,
      y: page.y + (page.height - height) / 2,
      width,
      height,
    };
  }

  function addTextAt(entry, point, event) {
    abortDrag?.();
    const page = pageBounds(entry);
    const width = Math.min(180, page.width * 0.42);
    const height = Math.min(42, page.height);
    const bounds = {
      x: clamp(point[0],page.x,page.x+page.width-width),
      y: clamp(point[1]-height,page.y,page.y+page.height-height),
      width,
      height,
    };
    const object = registerObject({
      entry,
      pageNumber: entry.pageNumber,
      kind: "text",
      source: "added",
      activated: true,
      bounds,
      renderMode: "text",
      textBox: true,
      text: "Text",
      fontSize: 14,
      color: "#111111",
    }, { historyEntry: true });
    setToolbarMode("select");
    openInlineTextEditor(object);
    const session=inlineTextEditor;
    if (!session) return object;
    session.newBox=true;
    // The first click can precede the editor font download. Recheck a
    // fast paste or commit once canvas has the same face as the PDF.
    ensureEditorFonts().then(()=>{
      if (object.removed || object.deleted || objects.get(object.id)!==object || !object.text) return;
      const oldHeight=object.bounds.height;
      resizeEditedTextBounds(object);
      if (oldHeight!==object.bounds.height) {
        entry.hitIndex=null;
        refreshObject(object);
        if (hoverEntry===entry) paintHover(true);
      }
    }).catch(error=>console.warn("Could not measure the new PDF text box.",error));
    if (event) {
      let moved=false;
      const move=e=>{
        if (e.pointerId!==event.pointerId || Math.hypot(e.clientX-event.clientX,e.clientY-event.clientY)<4) return;
        const [px,py]=pointerToPdf(entry,e);
        const w=Math.min(page.width,Math.max(28,Math.abs(px-point[0])));
        const h=Math.min(page.height,Math.max(18,Math.abs(py-point[1])));
        object.bounds={x:clamp(Math.min(px,point[0]),page.x,page.x+page.width-w),
          y:clamp(Math.max(py,point[1])-h,page.y,page.y+page.height-h),width:w,height:h};
        moved=true;
        refreshObject(object);
      };
      const stop=()=>{
        session.stopSizing=null;
        window.removeEventListener("pointermove",move,true);
        window.removeEventListener("pointerup",end,true);
        window.removeEventListener("pointercancel",end,true);
        if (moved) { entry.hitIndex=null; changed(); }
      };
      const end=e=>{
        if (e.pointerId!==event.pointerId) return;
        if (e.type==="pointerup") move(e);
        stop();
        if (e.type==="pointercancel") closeInlineTextEditor({commit:false,revert:true});
        else session.element.select();
      };
      session.stopSizing=stop;
      window.addEventListener("pointermove",move,true);
      window.addEventListener("pointerup",end,true);
      window.addEventListener("pointercancel",end,true);
    }
    return object;
  }

  function selectionElement(entry, bounds) {
    const element = document.createElement("div");
    element.className = "pdf-region-selection";
    entry.editorLayer.append(element);
    positionElement(element, bounds, entry.displayViewport);
    return element;
  }

  function enclosedItems(entry,bounds,includePartialWords=false) {
    const box=viewBounds(entry.displayViewport,bounds);
    const candidates=indexPage(entry).query(box);
    const enclosed=[];
    for (const candidate of candidates) {
      const {target}=candidate;
      if (!belongsHere(target) || target.large || target.covered) continue;
      const {box:b}=includePartialWords ? textFootprint(candidate) : candidate;
      if (includePartialWords ? boundsOverlapRatio(box,b)<.62 : b.x<box.x || b.y<box.y
        || b.x+b.width>box.x+box.width || b.y+b.height>box.y+box.height) continue;
      if (enclosed.length>=200) { status("Select a smaller area with up to 200 items."); return null; }
      const local=indexPage(entry).query(b);
      const hit=hoveredItems(local,b.x+b.width/2,b.y+b.height/2,editMode,Math.hypot(b.width,b.height))
        .find(item=>item.target===target);
      if (hit && !hit.covered) enclosed.push(hit);
    }
    return enclosed;
  }

  async function boxSelect(entry,bounds) {
    const enclosed=enclosedItems(entry,bounds);
    if (!enclosed) return;
    if (editMode==="text" && enclosed.length>1 && enclosed.every(({target:t})=>
      !t.activated && !(t.native || t).annotation && !(t.native || t).ocrWord)) {
      return editTextRegion(entry,bounds,{selection:enclosed.map(({target})=>target.native || target)});
    }
    await selectEnclosed(entry,enclosed);
  }

  async function selectEnclosed(entry,enclosed) {
    const ticket=modeToken;
    const group=[];
    for (const {target} of enclosed) {
      if (ticket!==modeToken || readOnly || !entry.editorLayer.isConnected) return;
      const object=await resolveItem(target);
      if (!object || object.deleted || object.removed) return;
      group.push(object);
    }
    if (ticket!==modeToken || readOnly || !entry.editorLayer.isConnected) return;
    selectedGroup.clear();
    group.forEach(object=>selectedGroup.add(object));
    selectObject(group.at(-1) || null,{group:true});
    paintHover(true);
    return group;
  }

  function textAreaMenu(entry,bounds,up) {
    // Keep this a preview until a command is chosen. Opening or dismissing
    // the menu must never lift a scan, combine words or change PDF bytes.
    const enclosed=enclosedItems(entry,bounds,true);
    if (!enclosed) return paintHover(true);
    const targets=enclosed.map(item=>item.target);
    const ticket=modeToken,expected=revision;
    const locked=targets.find(t=>t.locked || t.readOnly);
    const unavailable=!targets.length || !!locked;
    const run=action=>()=>{
      if (ticket!==modeToken || expected!==revision || !entry.editorLayer.isConnected || readOnly || busy) return;
      return selectArea(entry,async()=>{
        if (action==="recognize") {
          if (!targets.length) return liftOcrRegion(entry,bounds);
          if (targets.length===1) return requestInlineEdit(()=>resolveItem(targets[0]));
          if (targets.every(t=>!t.activated && !(t.native || t).ocrWord && !(t.native || t).annotation && (!t.root || t.native))) {
            return editTextRegion(entry,bounds,{selection:targets.map(t=>t.native || t)});
          }
        }
        const group=await selectEnclosed(entry,enclosed);
        if (!group?.length || group.length!==targets.length || expected!==revision) return;
        const blocked=group.find(item=>item.locked);
        if (blocked) return status(blocked.locked);
        if (action==="recognize") return combineTextSelection(group);
        if (action==="delete") return deleteSelectedObject();
        setMoveArmed(selectedObject);
        scroller?.focus({preventScroll:true});
        status("Drag the selected text to move it. Press Esc to cancel.");
      });
    };
    const frame=selectionElement(entry,bounds);
    drawingTextArea=true;
    paintHover(true);
    const title=targets.length ? `${targets.length} text ${targets.length===1?"item":"items"} selected` : "Recognize text in this area";
    commandMenu.show({x:up.clientX,y:up.clientY,title,focus:scroller,
      onClose:()=>{frame.remove();drawingTextArea=false;paintHover(true);},
      commands:[
        cmd("Recognize together",run("recognize"),{disabled:!!locked}),
        cmd("Move",run("move"),{disabled:unavailable}),
        cmd("Delete",run("delete"),{disabled:unavailable,danger:true}),
      ]});
  }

  async function selectArea(entry,action) {
    if (editMode!=="text") return action();
    const ticket=modeToken;
    drawingTextArea=true;
    paintHover(true);
    try {
      await action();
      if (ticket===modeToken && selectedObject?.entry===entry && selectedObject.kind==="text") {
        focusedTextArea=new Set(selectedItems());
      }
    } finally {
      if (ticket===modeToken) { drawingTextArea=false; paintHover(true); }
    }
  }

  function beginPageTool(entry,event) {
    if (!entry.displayViewport || event.target.closest("input,textarea,button")) return;
    const rightArea=event.button===2 && editMode==="text" && (mode==="select" || mode==="ocr")
      && !readOnly && !busy && !matchStyle && !cropModeObject;
    if (!rightArea && event.button!==0) return;
    if (rightArea) rightAreaPointer=true;
    queueHover(entry,event);
    if (mode==="resize-text") { event.preventDefault();abortTool();return; }
    if (!rightArea && (event.ctrlKey || event.metaKey) && mode==="select") {
      event.preventDefault();
      onPageAction?.("follow-link",{entry,point:pointerToPdf(entry,event)})?.catch(reportError);
      return;
    }
    if (busy) return;
    if (!rightArea && mode==="select" && !readOnly && !cropModeObject) {
      if (moveArmedObject?.kind==="text" && moveArmedObject.entry===entry) {
        const [px,py]=pointerToPdf(entry,event),b=groupBounds(selectedItems());
        if (px>=b.x && px<=b.x+b.width && py>=b.y && py<=b.y+b.height) {
          return beginTargetGesture(moveArmedObject,event,false);
        }
        setMoveArmed(null);
      }
      const {x,y,items}=atPointer(entry,event), item=hitAt(items,x,y);
      if (item && !(item.target.large && item.target!==moveArmedObject)) {
        return beginTargetGesture(item.target,event,false);
      }
    }
    if (readOnly && mode!=="external") return;
    if (!["select","text","ocr","external","arrow","callout","cloud"].includes(mode) && !drawingTools.has(mode)) return;
    event.preventDefault();
    event.stopPropagation();
    scroller?.focus({preventScroll:true});
    const start=pointerToPdf(entry,event);
    const priorMode=mode, action=temporaryTool;
    const ticket=modeToken;
    if (priorMode==="text") return addTextAt(entry,start,event);
    if (priorMode==="external" && action?.point && !placement) {
      setToolbarMode("select");
      updateControls();
      Promise.resolve().then(()=>action.finish(entry,start)).catch(reportError);
      return;
    }
    abortDrag?.();
    const selection=selectionElement(entry,{x:start[0],y:start[1],width:.1,height:.1});
    let bounds, moved=false, reverse=false;
    const onMove=move=>{
      if (move.pointerId!==event.pointerId) return;
      moved ||= Math.hypot(move.clientX-event.clientX,move.clientY-event.clientY)>=4;
      if (!moved) return;
      if (!drawingTextArea && editMode==="text" && ["select","ocr"].includes(priorMode)) {
        drawingTextArea=true;
        paintHover(true);
      }
      const point=pointerToPdf(entry,move);
      let dx=point[0]-start[0],dy=point[1]-start[1];
      if (priorMode==="circle" || move.shiftKey && ["triangle","rectangle","ellipse"].includes(priorMode)) {
        const extent=Math.max(Math.abs(dx),Math.abs(dy));
        dx=Math.sign(dx || 1)*extent;dy=Math.sign(dy || 1)*extent;
      }
      if (move.shiftKey && ["line","arrow"].includes(priorMode)) {
        const step=Math.PI/4,theta=Math.round(Math.atan2(dy,dx)/step)*step,len=Math.hypot(dx,dy);
        dx=len*Math.cos(theta);dy=len*Math.sin(theta);
      }
      reverse=dx*dy<0;
      bounds=normalizeBounds({x:start[0],y:start[1],width:dx,height:dy});
      if (["line","arrow"].includes(priorMode)) {
        bounds.width=Math.max(bounds.width,.5);bounds.height=Math.max(bounds.height,.5);
      }
      positionElement(selection,bounds,entry.displayViewport);
    };
    const cleanup=()=>{
      window.removeEventListener("pointermove",onMove,true);
      window.removeEventListener("pointerup",onEnd,true);
      window.removeEventListener("pointercancel",cleanup,true);
      selection.remove();
      drawingTextArea=false;
      abortDrag=null;
    };
    const onEnd=up=>{
      if (up.pointerId!==event.pointerId) return;
      onMove(up);
      cleanup();
      const rect=entry.pageSurface.getBoundingClientRect();
      if (ticket!==modeToken || up.clientX<rect.left || up.clientX>rect.right || up.clientY<rect.top || up.clientY>rect.bottom) return;
      if (rightArea) {
        if (!moved) return onSheetContext(entry,up);
        if (!bounds || !bounds.width || !bounds.height) return paintHover(true);
        if (priorMode==="ocr") {setToolbarMode("select");updateControls();}
        return textAreaMenu(entry,bounds,up);
      }
      if (priorMode==="select" && !cropModeObject && !moved) {selectObject(null);paintHover(true);return;}
      if (priorMode==="select" && !cropModeObject && bounds) return selectArea(entry,()=>boxSelect(entry,bounds)).catch(reportError);
      if (priorMode==="select" && cropModeObject && moved && bounds && cropModeObject.entry===entry) {
        const object=cropModeObject, b=object.bounds;
        const x=Math.max(b.x,bounds.x),y=Math.max(b.y,bounds.y), right=Math.min(b.x+b.width,bounds.x+bounds.width),top=Math.min(b.y+b.height,bounds.y+bounds.height);
        if (right-x<MIN_OBJECT_SIZE || top-y<MIN_OBJECT_SIZE) return;
        const crop={x,y,width:right-x,height:top-y};
        cropDraft?.element.remove();
        cropDraft={object,bounds:crop,element:selectionElement(entry,crop)};
        updateControls();
        return;
      }
      if (!moved && priorMode==="external" && action?.point) {
        setToolbarMode("select"); updateControls();
        return Promise.resolve().then(()=>action.finish(entry,start,null)).catch(reportError);
      }
      if (!bounds || !moved) return;
      setToolbarMode("select");
      updateControls();
      if (priorMode==="external") return Promise.resolve().then(()=>action.finish(entry,action.point?start:bounds,action.point?bounds:null)).catch(reportError);
      if (priorMode==="ocr") return selectArea(entry,()=>editTextRegion(entry,bounds)).catch(reportError);
      const add=note=>registerObject({
        entry,pageNumber:entry.pageNumber,source:"added",kind:priorMode==="whiteout"?"whiteout":"shape",
        shape:priorMode==="whiteout"?"rectangle":priorMode,renderMode:"shape",bounds,reverse,note,
        color:priorMode==="whiteout"?"#ffffff":"#d53f53",filled:priorMode==="whiteout",
        strokeWidth:priorMode==="whiteout"?0:1.5,
        ...action?.style,
      },{historyEntry:true});
      if (priorMode==="callout") {
        askPdfAction("Add callout",[{id:"note",label:"Note",required:true,maxLength:1000}]).then(result=>{
          if (result && ticket===modeToken && entry.editorLayer.isConnected && !readOnly) add(result.note);
        }).catch(reportError);
      } else add();
    };
    abortDrag=cleanup;
    window.addEventListener("pointermove",onMove,true);
    window.addEventListener("pointerup",onEnd,true);
    window.addEventListener("pointercancel",cleanup,true);
  }

  function loadClassicScript(url, marker) {
    const existing = document.querySelector(`script[data-pdf-runtime="${marker}"]`);
    if (existing?.dataset.loaded === "true") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = existing || document.createElement("script");
      script.dataset.pdfRuntime = marker;
      script.src ||= url;
      script.onload = () => {
        script.dataset.loaded = "true";
        resolve();
      };
      script.onerror = () => reject(new Error(`Could not load ${marker} runtime.`));
      if (!existing) document.head.append(script);
    });
  }

  async function ensureOcrWorker() {
    if (ocrWorkerPromise) return ocrWorkerPromise;
    ocrWorkerPromise = (async () => {
      await loadClassicScript(
        new URL("./vendor/tesseract/tesseract.min.js", import.meta.url).href,
        "ocr",
      );
      const Tesseract = globalThis.Tesseract;
      if (!Tesseract?.createWorker) throw new Error("OCR runtime is unavailable.");
      const workerPath = new URL("./vendor/tesseract/worker.min.js", import.meta.url).href;
      const corePath = new URL("./vendor/tesseract/core/", import.meta.url).href.replace(/\/$/, "");
      const langPath = new URL("./vendor/tesseract/lang/", import.meta.url).href.replace(/\/$/, "");
      const worker = await Tesseract.createWorker(["hun", "eng"], Tesseract.OEM.LSTM_ONLY, {
        workerPath,
        corePath,
        langPath,
        workerBlobURL: false,
        logger: (message) => {
          if (!showOcrProgress || !message?.status) return;
          const percent = Number.isFinite(message.progress) ? ` ${Math.round(message.progress * 100)}%` : "";
          status(`OCR: ${message.status}${percent}`);
        },
      });
      await worker.setParameters({
        hocr_font_info: "1",
        preserve_interword_spaces: "1",
      });
      return worker;
    })().catch((error) => {
      ocrWorkerPromise = null;
      throw error;
    });
    return ocrWorkerPromise;
  }

  function boundsOverlapRatio(first, second) {
    const width = Math.max(
      0,
      Math.min(first.x + first.width, second.x + second.width)
        - Math.max(first.x, second.x),
    );
    const height = Math.max(
      0,
      Math.min(first.y + first.height, second.y + second.height)
        - Math.max(first.y, second.y),
    );
    return width * height / Math.max(0.01, second.width * second.height);
  }

  function readingOrder(items) {
    const lines=[];
    const ordered=[...items].sort((a,b)=>b.bounds.y-a.bounds.y || a.bounds.x-b.bounds.x);
    for (const candidate of ordered) {
      const line=lines.find(group=>Math.abs(candidate.bounds.y-group.y)<Math.min(group.height,candidate.bounds.height)*.48);
      if (line) line.words.push(candidate);
      else lines.push({y:candidate.bounds.y,height:candidate.bounds.height,words:[candidate]});
    }
    const text=lines.map(line=>line.words.sort((a,b)=>a.bounds.x-b.bounds.x).map(item=>item.text).join(" ")).join("\n");
    return {ordered,text};
  }

  async function combineTextSelection(group) {
    const ticket=modeToken,expected=revision;
    await ensureEditorFonts();
    if (ticket!==modeToken || expected!==revision || busy || readOnly || inlineTextEditor ||
      !group.every(object=>selectedGroup.has(object) && object.entry.editorLayer.isConnected)) return;
    const {ordered,text}=readingOrder(group),first=ordered[0];
    if (text.length>20000) return status("Select a smaller area to edit the text together.");
    const entry=first.entry;
    const box=registerObject({entry,pageNumber:entry.pageNumber,kind:"text",source:"added",removed:true,
      text,textBox:true,bounds:groupBounds(group),fontFamily:first.fontFamily,fontSize:first.fontSize,
      color:first.color,fontWeight:first.fontWeight,fontStyle:first.fontStyle,underline:first.underline,
    },{select:false});
    const items=[...group,box].map(object=>({object,before:stateOf(object)}));
    for (const item of group) {
      item.activated=true;
      item.deleted=true;
      refreshObject(item);
    }
    box.removed=false;
    entry.hitIndex=null;
    openInlineTextEditor(box);
    const combined={type:"group",items};
    if (inlineTextEditor?.object===box) inlineTextEditor.combined=combined;
    else applyHistoryAction(combined,true);
  }

  async function editTextRegion(entry, bounds, {selection=null}={}) {
    const embeddedCandidates = selection || (entry.nativeObjects || []).filter((native) => (
      native.kind === "text"
      && !native.annotation && !native.ocrWord
      && !native.editObjects?.some(object=>object.activated)
      && boundsOverlapRatio(bounds, native.bounds) >= 0.62
    ));
    if (!embeddedCandidates.length) return selection ? [] : liftOcrRegion(entry, bounds);

    if (embeddedCandidates.length > 1) {
      const ticket = modeToken;
      const source = await paintRecords(entry).catch(()=>[]);
      const matches = embeddedCandidates.map(native=>matchedPaints(native,source));
      const exact = matches.flat();
      const ids = [...new Set(exact.map(record=>record.id))];
      if (ticket !== modeToken || !entry.editorLayer.isConnected) return [];
      if (matches.some(parts=>!parts.length) || ids.length !== exact.length) {
        if (selection) return status("These words cannot be grouped safely. Try Recognize area.");
        return liftOcrRegion(entry,bounds);
      }
      const {ordered,text}=readingOrder(embeddedCandidates);
      if (text.length>20000) return status("Select a smaller area to edit the text together.");
      const group = {
        entry,kind:"text",text,bounds:groupBounds(embeddedCandidates),textMetrics:[],
        textColor:ordered[0].textColor,paintIndex:Math.max(...embeddedCandidates.map(item=>item.paintIndex)),
        operationIndices:[...new Set(embeddedCandidates.flatMap(item=>item.operationIndices))],
        sourcePaintIds:ids,groupMembers:embeddedCandidates,
        groupFont:ordered.find(item=>item.textMetrics?.length)?.textMetrics[0],
      };
      return requestInlineEdit(async () => (await materializeNative(group))[0]);
    }
    return requestInlineEdit(()=>resolveItem(embeddedCandidates[0]));
  }

  async function liftOcrRegion(entry, bounds, { replaceObject = null } = {}) {
    setBusy(true);
    const ticket = modeToken;
    status(`No embedded text found; recognizing page ${entry.pageNumber} selection...`);
    try {
      const spec = cropSpec(entry, bounds, OCR_RENDER_SCALE, 1);
      const sourceCanvas = await renderCrop(entry, spec, "normal");
      const result = await recognizeOcrCanvas(sourceCanvas);
      const text = cleanOcrText(result.data.text);
      const wordBoxes = parseTsvWordBoxes(result.data.tsv, { minimumConfidence: 0 });
      if (!text && !wordBoxes.length) {
        status("No text was recognized in that region.");
        return null;
      }
      const sourceImage = imageDataFromCanvas(sourceCanvas);
      const processed = await imageWorker.run("separate-ocr", {
        source: sourceImage,
        wordBoxes,
        blocks: result.data.blocks,
        text,
      }, {
        transfer: [sourceImage.data.buffer],
      });
      if (!processed.maskedPixels) {
        throw new Error("Text was recognized, but its pixels could not be separated.");
      }
      const background = processed.background;
      const foreground = processed.foreground;
      let regions = processed.regions || [];
      regions = regions.slice(0, MAX_SEGMENTED_OBJECTS);
      const recognizedSpecifications = [];
      for (const region of regions) {
        const foregroundCrop = cropImageData(foreground, region);
        const backgroundCrop = cropImageData(background, foregroundCrop.box);
        const objectBounds = pdfBoundsFromPixelRegion(spec, foregroundCrop.box);
        if (objectBounds.width < MIN_OBJECT_SIZE || objectBounds.height < MIN_OBJECT_SIZE) continue;
        const confidence = Number.isFinite(region.confidence) ? region.confidence : 0;
        const typography = await inferOcrTypography(foregroundCrop, region, spec.scale);
        recognizedSpecifications.push({
          backgroundCrop,
          color: region.color || dominantForegroundColor(foregroundCrop),
          confidence,
          foregroundCrop,
          objectBounds,
          region,
          renderScale: spec.scale,
          typography,
        });
      }
      if (ticket !== modeToken || !entry.editorLayer.isConnected) return null;
      const tentative = recognizedSpecifications.filter(specification => specification.confidence < OCR_UNCERTAIN_CONFIDENCE).length;
      const review = await askPdfAction("Review recognized text", [], { apply:"Accept recognition",
        note: (tentative ? `${tentative} marks need review. ` : "") + text.slice(0,1000) });
      if (!review || ticket !== modeToken || !entry.editorLayer.isConnected || readOnly) return null;
      harmonizeSmallOcrLines(recognizedSpecifications);
      const recognizedObjects = recognizedSpecifications.map((specification) => {
        const {
          candidateTypographies,
          selectionScore,
          uniformMaskFit,
          ...typography
        } = specification.typography;
        return registerObject({
          entry,
          pageNumber: entry.pageNumber,
          kind: "text",
          source: "ocr",
          activated: true,
          bounds: specification.objectBounds,
          originBounds: copyBounds(specification.objectBounds),
          patchBounds: copyBounds(specification.objectBounds),
          patchDataUrl: imageDataToDataUrl(specification.backgroundCrop),
          assetDataUrl: imageDataToDataUrl(specification.foregroundCrop),
          renderMode: "text",
          text: specification.region.text || "",
          ...typography,
          color: specification.color,
          ocrConfidence: specification.confidence,
          ocrUncertain: specification.confidence < OCR_UNCERTAIN_CONFIDENCE,
          uniformMaskFit: !!uniformMaskFit,
        }, { select: false });
      });
      if (!recognizedObjects.length) {
        throw new Error("Text was recognized, but no editable visual crops could be created.");
      }
      if (replaceObject) {
        const before = stateOf(replaceObject);
        replaceObject.removed = true;
        refreshObject(replaceObject);
        pushReplaceWithGroupHistory(replaceObject, before, recognizedObjects);
      } else {
        pushAddGroupHistory(recognizedObjects);
      }
      selectObject(recognizedObjects[0]);
      textInput?.focus();
      textInput?.select();
      const uncertainCount = recognizedObjects.filter((object) => object.ocrUncertain).length;
      status(
        `Replaced the original region with ${recognizedObjects.length} editable OCR text object(s)`
          + `${uncertainCount ? `; ${uncertainCount} marked uncertain` : ""}.`,
      );
      return recognizedObjects;
    } finally {
      setBusy(false);
    }
  }

  async function normalizeImage(file) {
    if (!/^image\/(png|jpeg|webp|gif|bmp|x-ms-bmp)$/.test(file?.type || "")) {
      throw new Error("Choose a PNG, JPEG, WebP, GIF or BMP image.");
    }
    if (!file.size || file.size>MAX_IMAGE_BYTES) throw new Error("Image exceeds the 50 MiB editing limit.");
    const image=await loadImage(await fileToDataUrl(file));
    const width=image.naturalWidth,height=image.naturalHeight;
    if (!width || !height || width*height>40_000_000) throw new Error("Image exceeds the 40 megapixel editing limit.");
    const canvas=document.createElement("canvas");
    canvas.width=width;canvas.height=height;
    canvas.getContext("2d").drawImage(image,0,0);
    const dataUrl=canvas.toDataURL("image/png");
    canvas.width=canvas.height=0;
    return { dataUrl,width,height };
  }

  async function addImageFile(file) {
    if (!file || readOnly || busy) return;
    const request=afterReplaceImage;
    afterReplaceImage=null;
    const entry=request?.entry || request?.object?.entry || currentEntry();
    if (!entry) return;
    const ticket=modeToken;
    setBusy(true);
    let image;
    try { image=await normalizeImage(file); }
    finally { setBusy(false); imageInput.value=""; }
    if (ticket!==modeToken || readOnly || !entry.editorLayer.isConnected) return;
    if (request?.object) {
      if (selectedObject!==request.object) return;
      mutateGroup([request.object],item=>{item.assetDataUrl=image.dataUrl;item.replaceAsset=true;item.activated=true;});
      return;
    }
    const page=pageBounds(entry);
    const scale=Math.min(.75,page.width*.42/image.width,page.height*.42/image.height);
    setEditMode("objects");
    placement={entry,specs:[{kind:"image",x:0,y:0,width:image.width*scale,height:image.height*scale,assetDataUrl:image.dataUrl}]};
    tool("image","Click to place, or drag to size the image.",placeGraphics,{point:true});
    if (request?.point) { placeGraphics(entry,request.point);setToolbarMode("select");updateControls(); }
  }

  function advanceWidth(font,text,size,spacing=0,scale=1) {
    return font.widthOfTextAtSize(text,size)*scale+Math.max(0,Array.from(text).length-1)*spacing;
  }

  function wrapText(font,text,size,width,spacing=0) {
    const lines=[];
    for (const paragraph of String(text).split(/\r?\n/)) {
      let line="",used=0;
      for (const word of paragraph.match(/\s+|\S+/gu) || []) {
        const advance=advanceWidth(font,word,size,spacing);
        if (line && used+spacing+advance>width && !/^\s/.test(word)) {
          lines.push(line.trimEnd());
          line="";used=0;
        }
        if (advance<=width || /^\s/.test(word)) {
          used+=advance+(line?spacing:0);
          line+=word;
        } else {
          for (const ch of word) {
            const w=font.widthOfTextAtSize(ch,size);
            if (line && used+spacing+w>width) {
              lines.push(line);line="";used=0;
            }
            used+=w+(line?spacing:0);
            line+=ch;
          }
        }
      }
      lines.push(line);
    }
    return lines;
  }

  function textRules(runtime,object,size,x,y,angle,width) {
    if ((!object.underline && !object.strike) || !(width>0)) return [];
    const {setStrokingColor,rgb,setLineWidth,moveTo,lineTo,stroke}=runtime;
    const c=Math.cos(angle),s=Math.sin(angle);
    const ops=[setStrokingColor(rgb(...hexToRgb(object.color))),setLineWidth(Math.max(.4,size*.055))];
    for (const offset of [object.underline && -size*.12,object.strike && size*.30]) {
      if (!offset) continue;
      const left=x-s*offset,base=y+c*offset;
      ops.push(moveTo(left,base),lineTo(left+c*width,base+s*width),stroke());
    }
    return ops;
  }

  // Rewrite edited FreeText annotations in place: text, size, colour, rectangle
  // and a fresh appearance in the embedded editor font (full Unicode). A
  // deleted object removes its annotation (and popup). The annotation keeps
  // its position in /Annots, so it still draws above any cover annotations.
  async function applyAnnotationEdits(pdfDocument, page, edits, fontFor) {
    if (!edits.length) return;
    const runtime=await import("./vendor/pdf-edit/pdf-export-runtime.mjs");
    const {
      PDFArray, PDFDict, PDFName, PDFHexString, PDFString, rgb, beginText, endText, setFillingColor,
      setFontAndSize, setCharacterSqueeze, setCharacterSpacing, setTextMatrix, showText,
      pushGraphicsState, popGraphicsState,
    } = runtime;
    const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
    const number = value => String(Number(Number(value).toFixed(4)));
    const context = pdfDocument.context;
    for (const object of edits) {
      const match = /^(\d+)R(\d*)$/.exec(String(object.native.annotation.id));
      let index = -1;
      for (let i = 0; match && annots && i < annots.size(); i++) {
        const ref = annots.get(i);
        if (ref?.objectNumber === Number(match[1]) && ref?.generationNumber === Number(match[2] || 0)) { index = i; break; }
      }
      if (index < 0) throw new Error("An edited PDF annotation could not be found; nothing was saved.");
      const dict = annots.lookup(index, PDFDict);
      if (object.deleted) {
        const popup = dict.get(PDFName.of("Popup"));
        annots.remove(index);
        for (let i = annots.size() - 1; popup && i >= 0; i--) {
          const ref = annots.get(i);
          if (ref?.objectNumber === popup.objectNumber && ref?.generationNumber === popup.generationNumber) annots.remove(i);
        }
        continue;
      }
      const { bounds } = object;
      if (object.native.annotation.reviewType) {
        const from=object.originBounds,to=bounds;
        for (const key of ["QuadPoints","Vertices","L","CL"]) {
          const old=dict.lookupMaybe(PDFName.of(key),PDFArray);
          if (!old) continue;
          const values=old.asArray().map((value,index)=>{
            const oldPoint=context.lookup(value).asNumber();
            return index%2 ? to.y+(oldPoint-from.y)/from.height*to.height : to.x+(oldPoint-from.x)/from.width*to.width;
          });
          dict.set(PDFName.of(key),context.obj(values));
        }
        dict.set(PDFName.of("Rect"),context.obj([to.x,to.y,to.x+to.width,to.y+to.height]));
        continue;
      }
      const text = String(object.text ?? "");
      const fontSize = clamp(Number(object.fontSize) || 10, 1, 500);
      const [red, green, blue] = hexToRgb(object.color);
      const font = await fontFor(object);
      const supported = new Set(font.getCharacterSet());
      const lines=text.split("\n");
      if (lines.some(line=>[...line].some(character=>!supported.has(character.codePointAt(0))))) {
        throw new Error("The annotation font cannot write one of the selected characters. Choose a compatible font.");
      }
      const horizontalScale = clamp(Number(object.horizontalScale) || 1, 0.05, 8);
      const angle = Number(object.rotation) || 0, cosine = Math.cos(angle), sine = Math.sin(angle);
      const typed = lines.length === 1 && Number.isFinite(object.textInsetX) && Number.isFinite(object.baselineOffset);
      const leading = fontSize * (Number(object.lineHeight) || 1.15);
      const operators = [
        pushGraphicsState(), beginText(), setFillingColor(rgb(red, green, blue)), setFontAndSize("F0", fontSize),
        setCharacterSqueeze(horizontalScale * 100), setCharacterSpacing((Number(object.letterSpacing) || 0) / horizontalScale),
      ];
      const rules=[];
      lines.forEach((line, lineIndex) => {
        const advance=advanceWidth(font,line,fontSize,object.letterSpacing,horizontalScale);
        const spare=Math.max(0,bounds.width-advance-4);
        const x = typed ? object.textInsetX : 2+(object.alignment==="right" ? spare : object.alignment==="center" ? spare/2 : 0);
        const y = typed ? bounds.height - object.baselineOffset : bounds.height - fontSize - lineIndex * leading;
        operators.push(setTextMatrix(cosine, sine, -sine, cosine, x, y), showText(font.encodeText(line)));
        rules.push(...textRules(runtime,object,fontSize,x,y,angle,advance));
      });
      operators.push(endText(), ...rules, popGraphicsState());
      const appearance = context.register(context.formXObject(operators, {
        BBox: [0, 0, bounds.width, bounds.height],
        Resources: { Font: { F0: font.ref } },
      }));
      const annotation = object.native.annotation;
      dict.set(PDFName.of("Rect"), context.obj([bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height]));
      dict.set(PDFName.of("Contents"), PDFHexString.fromText(text));
      dict.delete(PDFName.of("RC"));
      dict.set(PDFName.of("DA"), PDFString.of(`/${annotation.fontName} ${number(fontSize)} Tf ${number(red)} ${number(green)} ${number(blue)} rg`));
      if (annotation.borderColor === annotation.color) dict.set(PDFName.of("C"), context.obj([red, green, blue]));
      dict.set(PDFName.of("AP"), context.obj({ N: appearance }));
      dict.set(PDFName.of("M"), PDFString.fromDate(new Date()));
    }
  }

  async function exportBytes({quiet=false} = {}) {
    const announce=quiet ? () => {} : status;
    const sourceBytes = new Uint8Array(getSourceBytes?.() || []);
    if (!isDirty()) return sourceBytes;
    const snapshot=[...objects.values()].filter(object=>!object.removed).map(object=>({...object,bounds:{...object.bounds}}));
    announce("Building edited PDF...");
    const runtime=await import("./vendor/pdf-edit/pdf-export-runtime.mjs");
    const {
      appendBezierCurve,beginText,clip,closePath,concatTransformationMatrix,endPath,endText,fill,fillAndStroke,lineTo,moveTo,
      PDFArray,PDFDict,PDFDocument,PDFHexString,PDFName,PDFString,fontkit,popGraphicsState,pushGraphicsState,rgb,
      setCharacterSpacing,setCharacterSqueeze,setFillingColor,setFontAndSize,setGraphicsState,setLineWidth,setStrokingColor,setTextMatrix,showText,stroke,
    } = runtime;
    announce("Loading edited PDF...");
    const pdfDocument = await PDFDocument.load(sourceBytes, {
      ignoreEncryption: false,
      updateMetadata: false,
    });
    const exportFontkit = {
      ...fontkit,
      create(fontData) {
        const parsedFont = fontkit.create(fontData);
        const bytes = fontData instanceof Uint8Array
          ? fontData
          : new Uint8Array(fontData);
        const openTypeCff = bytes.length >= 4
          && bytes[0] === 0x4f
          && bytes[1] === 0x54
          && bytes[2] === 0x54
          && bytes[3] === 0x4f
          && parsedFont?.["CFF "];
        if (openTypeCff && !parsedFont.cff) {
          Object.defineProperty(parsedFont, "cff", {
            configurable: true,
            value: parsedFont["CFF "],
          });
        }
        return parsedFont;
      },
    };
    pdfDocument.registerFontkit(exportFontkit);
    const fontCache = new Map();
    const nativeFontCache = new Map();
    const openTypeCffFonts = new Set();
    const fallbackFont = async (object) => {
      const key = editorFontKey(object);
      let promise = fontCache.get(key);
      if (!promise) {
        const fileName = EDITOR_FONT_FILES[key] || EDITOR_FONT_FILES["sans:400:normal"];
        promise = (async () => {
          announce("Embedding matched text font...");
          const fontUrl = new URL(`./vendor/pdf-edit/fonts/${fileName}`, import.meta.url);
          const fontBytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
          return pdfDocument.embedFont(fontBytes, { subset: false });
        })();
        fontCache.set(key, promise);
      }
      return promise;
    };
    const fontSupportsText = (font, text) => {
      const supportedCharacters = new Set(font.getCharacterSet());
      return [...String(text)].every((character) => (
        /\s/.test(character) || supportedCharacters.has(character.codePointAt(0))
      ));
    };
    const embeddedFont = async (object, text) => {
      if (object.useNativeFont && object.nativeFontData && object.nativeFontKey) {
        let promise = nativeFontCache.get(object.nativeFontKey);
        if (!promise) {
          promise = (async () => {
            announce("Embedding original PDF font...");
            const font = await pdfDocument.embedFont(object.nativeFontData, { subset: false });
            const bytes = object.nativeFontData;
            if (
              bytes?.length >= 4
              && bytes[0] === 0x4f
              && bytes[1] === 0x54
              && bytes[2] === 0x54
              && bytes[3] === 0x4f
              && font.embedder?.isCFF?.()
            ) {
              openTypeCffFonts.add(font);
            }
            return font;
          })().catch((error) => {
            console.warn(`Could not embed original PDF font ${object.nativeFontName || ""}.`, error);
            return null;
          });
          nativeFontCache.set(object.nativeFontKey, promise);
        }
        const nativeFont = await promise;
        if (nativeFont && fontSupportsText(nativeFont, text)) return nativeFont;
      }
      return fallbackFont(object);
    };
    const imageCache = new Map();
    const embedPng = async (dataUrl) => {
      let promise = imageCache.get(dataUrl);
      if (!promise) {
        promise = pdfDocument.embedPng(dataUrlBytes(dataUrl));
        imageCache.set(dataUrl, promise);
      }
      return promise;
    };

    function checkedText(font,value) {
      const supported=new Set(font.getCharacterSet());
      for (const character of value) if (character!=="\n" && !supported.has(character.codePointAt(0))) {
        throw new Error(`The selected font cannot write “${character}”. Choose a compatible font.`);
      }
      return value;
    }

    async function paint(page,object) {
      const {x,y,width,height}=object.bounds;
      const isGraphic=object.renderMode!=="text";
      if (isGraphic) {
        page.pushOperators(pushGraphicsState(),concatTransformationMatrix(...itemTransform(object)));
        if (object.clip) {
          const [left,down,w,h]=object.clip;
          page.pushOperators(moveTo(x+left*width,y+down*height),lineTo(x+(left+w)*width,y+down*height),
            lineTo(x+(left+w)*width,y+(down+h)*height),lineTo(x+left*width,y+(down+h)*height),closePath(),clip(),endPath());
        }
      }
      if (object.renderMode==="image" || object.stampImage) {
        const url=object.stampImage || object.assetDataUrl;
        if (!url) throw new Error("The original image could not be separated.");
        page.drawImage(await embedPng(url),{x,y,width,height,opacity:object.opacity});
        page.pushOperators(popGraphicsState());
        return;
      }
      if (object.renderMode==="shape") {
        const toColor=value=>rgb(...hexToRgb(value));
        const line=object.kind==="whiteout" || object.strokeEnabled===false ? 0 : object.strokeWidth;
        const gs=page.maybeEmbedGraphicsState({opacity:object.opacity,borderOpacity:object.opacity});
        const operators=[
          ...(gs ? [setGraphicsState(gs)] : []),
          setLineWidth(line),setStrokingColor(toColor(object.color)),setFillingColor(toColor(object.fillColor || object.color)),
        ];
        for (const [command,...coordinates] of pathForShape(object.shape,width,height,line,object.reverse,object.vector)) {
          const local=coordinates.map((number,index)=>index%2 ? y+height-number : x+number);
          if (command==="M") operators.push(moveTo(...local));
          if (command==="L") operators.push(lineTo(...local));
          if (command==="C") operators.push(appendBezierCurve(...local));
          if (command==="Z") operators.push(closePath());
        }
        operators.push(object.filled ? line ? fillAndStroke() : fill() : line ? stroke() : endPath());
        page.pushOperators(...operators);
        if (object.note) {
          const font=await embeddedFont({...object,useNativeFont:false},object.note);
          const size=Math.min(14,height*.22);
          const text=checkedText(font,object.note);
          if (font.widthOfTextAtSize(text,size)>width-8) throw new Error("Make the note wider to fit its text.");
          page.drawText(text,{x:x+4,y:y+height-size-3,font,size,color:toColor(object.color)});
        }
        page.pushOperators(popGraphicsState());
        return;
      }
      if (!object.text) return;
      const font=await embeddedFont(object,object.text);
      const safeText=checkedText(font,object.text);
      const fontSize=clamp(Number(object.fontSize)||12,1,500);
      const color=rgb(...hexToRgb(object.color));
      const box=object.textBox || safeText.includes("\n");
      const lines=box ? wrapText(font,safeText,fontSize,width,object.letterSpacing) : [safeText];
      const leading=fontSize*(Number(object.lineHeight)||1.18);
      // Embedded font advances can wrap a line earlier than Chromium,
      // especially during a quick tab switch. Added text boxes grow down
      // from the same top edge. Never spill into the page margin or
      // enlarge the appearance of an existing annotation.
      if (box && (lines.length-1)*leading+fontSize>height+.1) {
        const available=object.textBox && object.source==="added" ? y+height-pageBounds(object.entry).y : height;
        if (lines.length*leading>available+.1) throw new Error("Make the text box taller to fit every line.");
      }
      const angle=box?0:Number(object.rotation)||0, cosine=Math.cos(angle),sine=Math.sin(angle);
      const horizontalScale=box?1:clamp(Number(object.horizontalScale)||1,.05,8);
      const {oldFont,newFontKey}=page.setOrEmbedFont(font);
      const graphicsStateKey=page.maybeEmbedGraphicsState({opacity:object.opacity,borderOpacity:object.opacity});
      const ops=[pushGraphicsState(),...(graphicsStateKey?[setGraphicsState(graphicsStateKey)]:[]),
        beginText(),setFillingColor(color),setFontAndSize(newFontKey,fontSize),setCharacterSqueeze(horizontalScale*100),
        setCharacterSpacing(object.letterSpacing/horizontalScale)];
      const rules=[];
      for (const [index,line] of lines.entries()) {
        if (!line) continue;
        const advance=advanceWidth(font,line,fontSize,object.letterSpacing,horizontalScale);
        const spare=Math.max(0,width-advance);
        const shift=object.alignment==="right" ? spare : object.alignment==="center" ? spare/2 : 0;
        const baseX=x+(box ? shift : object.textInsetX),baseY=y+height-(box ? fontSize+index*leading : object.baselineOffset);
        ops.push(setTextMatrix(cosine,sine,-sine,cosine,baseX,baseY),showText(font.encodeText(line)));
        rules.push(...textRules(runtime,object,fontSize,baseX,baseY,angle,advance));
      }
      page.pushOperators(...ops,endText(),...rules,popGraphicsState());
      if (oldFont) page.setFont(oldFont);
      else page.resetFont();
    }

    const context=pdfDocument.context;
    const name=PDFName.of;
    let scratch=null;
    async function appearance(object, bbox, local=false) {
      if (!scratch) scratch=pdfDocument.addPage([72,72]);
      const stream=scratch.getContentStream(), start=stream.operators.length;
      await paint(scratch,object);
      let operators=stream.operators.splice(start);
      if (local) operators=[pushGraphicsState(),concatTransformationMatrix(1,0,0,1,-bbox[0],-bbox[1]),...operators,popGraphicsState()];
      const resources=scratch.node.Resources().clone(context);
      for (const key of ["Font","XObject","ExtGState"]) {
        const dictionary=resources.lookupMaybe(name(key),PDFDict);
        if (dictionary) resources.set(name(key),dictionary.clone(context));
      }
      return context.register(context.formXObject(operators,{
        BBox:local ? [0,0,bbox[2]-bbox[0],bbox[3]-bbox[1]] : bbox,Resources:resources,
      }));
    }

    async function addReview(page,object) {
      const b=object.bounds;
      const outer=["cloud","arrow"].includes(object.shape) ? 8 : 0;
      const rect=[b.x-outer,b.y-outer,b.x+b.width+outer,b.y+b.height+outer];
      const subtype={arrow:"Line",callout:"FreeText",cloud:"Polygon",highlight:"Highlight",stamp:"Stamp"}[object.shape];
      const extra={};
      if (object.shape==="highlight") extra.QuadPoints=[b.x,b.y+b.height,b.x+b.width,b.y+b.height,b.x,b.y,b.x+b.width,b.y];
      if (object.shape==="arrow") { extra.L=[b.x,b.y+(object.reverse?b.height:0),b.x+b.width,b.y+(object.reverse?0:b.height)];extra.LE=[name("None"),name("OpenArrow")]; }
      if (object.shape==="cloud") extra.Vertices=[b.x,b.y,b.x+b.width,b.y,b.x+b.width,b.y+b.height,b.x,b.y+b.height];
      if (object.shape==="callout") {
        extra.IT=name("FreeTextCallout");
        extra.CL=[b.x+b.width*.08,b.y,b.x+b.width*.28,b.y+b.height*.62];
        extra.DA=PDFString.of("/Helv 12 Tf 0 g");
      }
      if (object.shape==="stamp") extra.Name=name("Approved");
      const form=await appearance(object,rect,true);
      const annotation=context.register(context.obj({
        Type:name("Annot"),Subtype:name(subtype),Rect:rect,Contents:PDFHexString.fromText(object.note || ""),
        F:4,C:hexToRgb(object.color),AP:{N:form},P:page.ref,...extra,
      }));
      page.node.addAnnot(annotation);
    }

    const pages=pdfDocument.getPages().slice();
    for (const [pageIndex,page] of pages.entries()) {
      const pageObjects=snapshot.filter(object=>object.pageNumber===pageIndex+1);
      const actions=new Map();
      for (const object of pageObjects) {
        if (!object.activated || !object.native?.paintRecords?.length) continue;
        const records=object.native.paintRecords;
        const original = object.originalTextStyle;
        const scale=original ? object.bounds.width/original.bounds.width : 1;
        const movedInPlace = !object.deleted && original
          && ["text","fontFamily","fontWeight","fontStyle","color","opacity","rotation","horizontalScale","renderMode","underline","strike","alignment"].every(key=>object[key]===original[key])
          && ["fontSize","letterSpacing","baselineOffset","textInsetX"].every(key=>Math.abs(object[key]-scale*original[key])<.001)
          && Math.abs(object.bounds.height-scale*original.bounds.height)<.001;
        const delta = movedInPlace ? [object.bounds.x-scale*original.bounds.x, object.bounds.y-scale*original.bounds.y,scale] : null;
        for (const record of records) actions.set(record.id,{
          deleted:object.deleted, object, textMove:record.kind==="text" ? delta : null,
        });
        if (!object.deleted && !movedInPlace && (object.kind==="text" || object.replaceAsset)) {
          const boxBounds=page.getCropBox();
          const bbox=[boxBounds.x,boxBounds.y,boxBounds.x+boxBounds.width,boxBounds.y+boxBounds.height];
          const form=await appearance(object,bbox);
          actions.get(records.at(-1).id).form=form;
        }
      }
      if (actions.size) editPagePaint(page,pageObjects[0].entry.sourceFonts,runtime,actions);
      // Legacy cover-and-add labels use their identified repair region.
      const legacy=pageObjects.filter(object=>object.activated && object.source==="native" && !object.native?.annotation
        && !object.native?.paintRecords?.length && object.kind==="text" && !object.native?.ocrWord && object.native?.textMetrics?.length);
      if (legacy.length) removePageText(page,legacy.map(object=>object.patchBounds),legacy[0].entry.sourceFonts,runtime);
      await applyAnnotationEdits(pdfDocument,page,pageObjects.filter(object=>object.native?.annotation && object.activated),
        object=>embeddedFont({...object,useNativeFont:false},object.text));
      for (const object of pageObjects) {
        if (!object.activated || object.native?.annotation || object.native?.paintRecords?.length) continue;
        if (object.patchDataUrl) {
          const {x,y,width,height}=object.patchBounds;
          page.drawImage(await embedPng(object.patchDataUrl),{x,y,width,height});
        }
      }
      for (const object of pageObjects) {
        if (object.deleted || !object.activated || object.native?.annotation || object.native?.paintRecords?.length) continue;
        if (isReview(object.shape)) await addReview(page,object);
        else await paint(page,object);
      }
    }
    if (scratch) {
      pdfDocument.removePage(pdfDocument.getPageCount()-1);
      context.delete(scratch.ref);
    }
    for (const font of openTypeCffFonts) {
      await font.embed();
      const type0Font = pdfDocument.context.lookup(font.ref);
      const descendantFonts = type0Font?.lookup?.(PDFName.of("DescendantFonts"));
      const descendantFont = descendantFonts?.lookup?.(0);
      const descriptor = descendantFont?.lookup?.(PDFName.of("FontDescriptor"));
      const fontStream = descriptor?.lookup?.(PDFName.of("FontFile3"));
      if (!fontStream?.dict) {
        throw new Error(`Could not finalize embedded OpenType font ${font.name || ""}.`);
      }
      fontStream.dict.set(PDFName.of("Subtype"), PDFName.of("OpenType"));
    }
    announce("Writing edited PDF...");
    return pdfDocument.save({ useObjectStreams: true });
  }

  function beginControlMutation() {
    controlBefore = selectedObject ? {object:selectedObject,state:stateOf(selectedObject)} : null;
  }

  function finishControlMutation() {
    if (selectedObject && controlBefore?.object===selectedObject) pushStateHistory(selectedObject, controlBefore.state);
    controlBefore = null;
  }

  function trackControl(control) {
    if (!control) return;
    control.addEventListener("focus",beginControlMutation);
    // Steppers and color controls may commit several changes in one focus.
    control.addEventListener("input",()=>{
      if (controlBefore?.object!==selectedObject) beginControlMutation();
    },true);
    control.addEventListener("change",finishControlMutation);
    control.addEventListener("blur",finishControlMutation);
  }

  function toggleTextStyle(name) {
    const object=selectedObject,style=textStyles[name];
    if (!object || !style || formatBar.hidden || busy || object.locked || readOnly) return;
    const {key,on,off}=style;
    const inline=inlineTextEditor?.object===object ? inlineTextEditor : null;
    const before=stateOf(object);
    object[key]=object[key]===on ? off : on;
    object.renderMode="text";
    object.activated=true;
    object.useNativeFont=false;
    if (inline) {
      inline.formatted=Object.values(textStyles).some(s=>object[s.key]!==inline.before[s.key]);
      if (!inline.formatted && object.text===inline.before.text) {
        object.renderMode=inline.before.renderMode;
        object.activated=inline.before.activated;
        object.useNativeFont=inline.before.useNativeFont;
      }
    } else {
      if (key==="fontStyle" || key==="fontWeight") resizeEditedTextBounds(object);
      pushStateHistory(object,before);
    }
    refreshObject(object);
  }

  function mutateSelectedText(mutator) {
    if (
      readOnly
      || busy
      || !selectedObject
      || selectedObject.kind !== "text"
      || selectedObject.locked
    ) return;
    selectedObject.activated = true;
    selectedObject.renderMode="text";
    selectedObject.useNativeFont=false;
    mutator(selectedObject);
    refreshObject(selectedObject);
  }

  function fitOriginalTextSpacing(object) {
    if (object.sourceTextWidth) {
      object.letterSpacing = fittedLetterSpacing(object);
    }
  }

  function resizeEditedTextBounds(object) {
    if (object.textBox || object.text.includes("\n")) {
      const {bounds:b}=object, top=b.y+b.height,page=pageBounds(object.entry);
      const lines=wrapText({widthOfTextAtSize:line=>measuredTextWidth(object,line)},object.text,object.fontSize,b.width,object.letterSpacing);
      const needed=lines.length*object.fontSize*object.lineHeight;
      b.height=Math.min(page.height,Math.max(b.height,needed));
      b.y=Math.max(page.y,top-b.height);
      return;
    }
    const characters = [...String(object.text)];
    const rightPadding = Math.max(1, object.fontSize * 0.12);
    const naturalWidth = object.textInsetX
      + editedSingleLineWidth({
        naturalWidth: measuredTextWidth(object),
        horizontalScale: object.horizontalScale,
        letterSpacing: object.letterSpacing,
        characterCount: characters.length,
      })
      + rightPadding;
    const baselineX = object.bounds.x + object.textInsetX;
    const baselineY = object.bounds.y + object.bounds.height - object.baselineOffset;
    textMeasureContext.font = editorCanvasFont(object);
    const metrics = textMeasureContext.measureText(object.text || "M");
    const ascent = metrics.actualBoundingBoxAscent || object.fontSize * .8;
    const descent = metrics.actualBoundingBoxDescent || object.fontSize * .2;
    const padding = Math.max(1,object.fontSize*.1), angle = object.rotation || 0;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const width = Math.max(MIN_OBJECT_SIZE,naturalWidth-object.textInsetX);
    const corners = [[-padding,-descent-padding],[-padding,ascent+padding],[width,-descent-padding],[width,ascent+padding]]
      .map(([x,y])=>[baselineX+cos*x-sin*y,baselineY+sin*x+cos*y]);
    object.bounds = normalizeBounds(boundsFromPoints(corners));
    object.textInsetX = baselineX-object.bounds.x;
    object.baselineOffset = object.bounds.y+object.bounds.height-baselineY;
  }

  function mutateSelectedBounds(mutator) {
    if (readOnly || busy || !selectedObject || selectedObject.locked) return;
    const nextBounds = copyBounds(selectedObject.bounds);
    mutator(nextBounds);
    selectedObject.activated = true;
    selectedObject.bounds = constrainBounds(selectedObject.entry, nextBounds);
    refreshObject(selectedObject);
  }

  function clear() {
    drawingTextArea=false;
    focusedTextArea=null;
    extraDrawingPaths=0;
    modeToken++;
    revision++;
    abortTool();
    clearHover();
    clearTimeout(revealTimer);
    clearTimeout(pageOcrTimer);
    selectedGroup.clear();
    propertiesOpen=false;
    closeInlineTextEditor({ commit: false });
    closeObjectMenu();
    setMoveArmed(null);
    setCropMode(null);
    selectedObject = null;
    objects.clear();
    history.length = 0;
    redoHistory.length = 0;
    nextObjectId = 1;
    setEditMode("text");
  }

  function setReadOnly(nextReadOnly) {
    readOnly = !!nextReadOnly;
    if (readOnly) {
      abortDrag?.();
      closeInlineTextEditor();
      closeObjectMenu();
      setMoveArmed(null);
      setCropMode(null);
      setToolbarMode("select");
    }
    editorBar?.classList.toggle("read-only", readOnly);
    updateControls();
  }

  const switchMode = (mode,event) => setEditMode(mode,{focus:event.detail>0});
  controls.TextMode.addEventListener("click",event=>switchMode("text",event));
  controls.ObjectsMode.addEventListener("click",event=>switchMode("objects",event));
  document.getElementById("pdfEditModes").addEventListener("keydown",event=>{
    if (!["ArrowLeft","ArrowRight"].includes(event.key)) return;
    event.stopPropagation();
    event.preventDefault();
    (event.key==="ArrowLeft" ? controls.TextMode : controls.ObjectsMode).focus();
  });
  controls.PrimaryEdit.addEventListener("click",()=>Promise.resolve(onPrimaryEdit()).catch(reportError));
  controls.MoreButton.addEventListener("click",()=>commandMenu.from(controls.MoreButton,"Edit actions",moreCommands()));
  controls.ShapeMenu.addEventListener("click",()=>openShapeMenu(controls.ShapeMenu));
  controls.ReviewMenu.addEventListener("click",()=>openReviewMenu(controls.ReviewMenu));
  controls.ToolApply.addEventListener("click",()=>applyCrop().catch(reportError));
  controls.ToolCancel.addEventListener("click",abortTool);
  selectButton?.addEventListener("click",abortTool);
  addTextButton?.addEventListener("click",()=>{setToolbarMode("text");updateControls();});
  ocrButton?.addEventListener("click",()=>{setToolbarMode("ocr");updateControls();});
  addImageButton?.addEventListener("click",()=>{if (!readOnly && !busy) { afterReplaceImage=null; imageInput?.click(); }});
  imageInput?.addEventListener("cancel",()=>{afterReplaceImage=null;});
  imageInput?.addEventListener("change",()=>addImageFile(imageInput.files?.[0]).catch(reportError));
  document.addEventListener("pointerdown",event=>{
    rightAreaPointer=false;
    if (propertiesOpen && !propertiesPanel.contains(event.target) && !editorBar.contains(event.target)) {
      propertiesOpen=false;
      updateControls();
    }
  },true);
  window.addEventListener("blur",()=>{abortDrag?.();clearHover();});
  document.addEventListener("visibilitychange",()=>{if (document.hidden) {abortDrag?.();clearHover(); closeObjectMenu();}});
  undoButton?.addEventListener("click", undo);
  redoButton?.addEventListener("click", redo);
  deleteButton?.addEventListener("click", deleteSelectedObject);
  for (const button of formatButtons) {
    button.addEventListener("pointerdown",event=>{
      if (inlineTextEditor) event.preventDefault();
    });
    button.addEventListener("click",()=>toggleTextStyle(button.dataset.style));
  }
  underlineInput.addEventListener("change",()=>toggleTextStyle("underline"));
  strikeInput.addEventListener("change",()=>toggleTextStyle("strike"));
  for (const [quick,field] of [[quickSize,fontSizeInput],[quickFont,fontFamilyInput],[quickColor,colorInput]]) {
    quick.addEventListener("input",()=>{
      if (formatBar.hidden || busy || readOnly) return;
      if (quick===quickSize && (!quick.value.trim() || !Number.isFinite(quick.valueAsNumber))) return;
      field.value=quick.value;
      field.dispatchEvent(new Event("input",{bubbles:true}));
    });
    quick.addEventListener("keydown",event=>{
      if (event.key==="Enter" && quick===quickSize) quick.blur();
    });
    quick.addEventListener("blur",()=>{requestAnimationFrame(updateControls);});
  }
  for (const control of [
    quickSize,quickFont,quickColor,
    widthInput,
    heightInput,
    textInput,
    fontSizeInput,
    fontFamilyInput,
    fontVariantInput,
    characterSpacingInput,
    colorInput,
    opacityInput,
    shapeStrokeInput,
  ]) {
    trackControl(control);
  }
  textInput?.addEventListener("input", () => mutateSelectedText(
    (object) => {
      object.text = textInput.value.slice(0, 20_000);
      resizeEditedTextBounds(object);
    },
  ));
  widthInput?.addEventListener("input", () => {
    const width = Number(widthInput.value);
    if (widthInput.value.trim() && Number.isFinite(width) && selectedObject) {
      mutateSelectedBounds(bounds => {
        const value=width*72/(25.4*(selectedObject.entry.page.userUnit||1));
        if (controls.LinkSize.checked) bounds.height*=value/bounds.width;
        bounds.width=value;
      });
    }
  });
  heightInput?.addEventListener("input", () => {
    const height = Number(heightInput.value);
    if (heightInput.value.trim() && Number.isFinite(height) && selectedObject) {
      mutateSelectedBounds(bounds => {
        const value=height*72/(25.4*(selectedObject.entry.page.userUnit||1));
        if (controls.LinkSize.checked) bounds.width*=value/bounds.height;
        bounds.height=value;
      });
    }
  });
  fontSizeInput?.addEventListener("input", () => mutateSelectedText(
    (object) => {
      if (!fontSizeInput.value.trim() || !Number.isFinite(Number(fontSizeInput.value))) return;
      object.fontSize = clamp(Number(fontSizeInput.value), 1, 500);
      resizeEditedTextBounds(object);
    },
  ));
  fontFamilyInput?.addEventListener("input", () => mutateSelectedText(
    (object) => {
      object.fontFamily = EDITOR_FONT_FAMILIES[fontFamilyInput.value]
        ? fontFamilyInput.value
        : "sans";
      object.useNativeFont = false;
      resizeEditedTextBounds(object);
    },
  ));
  fontVariantInput?.addEventListener("input", () => mutateSelectedText(
    (object) => {
      const [weight, style] = String(fontVariantInput.value).split(":");
      object.fontWeight = weight === "700" ? "700" : "400";
      object.fontStyle = style === "italic" ? "italic" : "normal";
      object.useNativeFont = false;
      resizeEditedTextBounds(object);
    },
  ));
  characterSpacingInput?.addEventListener("input", () => mutateSelectedText(
    (object) => {
      const spacing = Number(characterSpacingInput.value);
      if (!characterSpacingInput.value.trim() || !Number.isFinite(spacing)) return;
      object.letterSpacing = clamp(spacing, -100, 500);
      resizeEditedTextBounds(object);
    },
  ));
  colorInput?.addEventListener("input", () => {
    if (readOnly || busy || !selectedObject) return;
    if (selectedObject.kind === "shape") {
      selectedObject.color = colorInput.value; activateShapeStyle(selectedObject); refreshObject(selectedObject);
    } else mutateSelectedText(object => { object.color = colorInput.value; });
    if (colorValue) colorValue.value = colorInput.value;
  });
  shapeStrokeInput?.addEventListener("input", () => {
    if (readOnly || busy || selectedObject?.kind !== "shape" || !shapeStrokeInput.value.trim()) return;
    const value=Number(shapeStrokeInput.value);if(!Number.isFinite(value))return;
    selectedObject.strokeWidth=clamp(value,.1,100);activateShapeStyle(selectedObject);refreshObject(selectedObject);
  });
  shapeFillInput?.addEventListener("change", () => {
    if (readOnly || busy || selectedObject?.kind !== "shape") return;
    const before=stateOf(selectedObject);
    selectedObject.filled=shapeFillInput.checked;
    if (!selectedObject.filled) selectedObject.strokeEnabled=true;
    activateShapeStyle(selectedObject);
    refreshObject(selectedObject);pushStateHistory(selectedObject,before);
  });
  for (const [tool,button] of drawingTools) button?.addEventListener("click", () => {
    if (!readOnly && !busy) mode===tool ? abortTool() : chooseShape(tool);
  });
  for (const [name,field] of Object.entries(quickShape)) {
    const toggle=field.type==="checkbox";
    if (!toggle) {
      trackControl(field);
      field.addEventListener("blur",()=>requestAnimationFrame(updateControls));
    }
    field.addEventListener(toggle?"change":"input",()=>{
      if (shapeBar.hidden || busy || readOnly) return;
      const drawing=mode!=="select", item=drawing ? temporaryTool?.style : selectedObject;
      if (!item || item.locked || name==="Stroke" && !Number.isFinite(field.valueAsNumber)) return;
      const before=!drawing && toggle && stateOf(item);
      if (name==="Fill") {
        item.filled=field.checked;
        if (!item.filled) item.strokeEnabled=true;
      } else if (name==="Outline") {
        item.strokeEnabled=field.checked;
        if (!item.strokeEnabled) item.filled=true;
      } else if (name==="FillColor") {
        item.fillColor=field.value;item.filled=true;
      } else {
        if (name==="Stroke") item.strokeWidth=clamp(field.valueAsNumber,.1,100);
        else item.color=field.value;
        item.strokeEnabled=true;
      }
      if (drawing) {
        Object.assign(pen,{color:item.color,fillColor:item.fillColor,strokeWidth:item.strokeWidth});
        updateControls();
      } else {
        activateShapeStyle(item);
        refreshObject(item);
        if (before) pushStateHistory(item,before);
      }
    });
  }
  document.getElementById("pdfCloseProperties")?.addEventListener("click",()=>{propertiesOpen=false;updateControls();});
  function activateShapeStyle(object) {
    object.activated=true;
    if (object.native?.paintRecords?.length) object.replaceAsset=true;
  }
  controls.ShapeOutline.addEventListener("change",()=>mutateGroup(selectedItems(),object=>{
    activateShapeStyle(object);
    object.strokeEnabled=controls.ShapeOutline.checked || !object.filled;
  }));
  controls.ShapeFillColor.addEventListener("change",()=>mutateGroup(selectedItems(),object=>{object.fillColor=controls.ShapeFillColor.value;activateShapeStyle(object);}));
  controls.TextAlignment.addEventListener("change",()=>mutateGroup(selectedItems(),object=>{object.alignment=controls.TextAlignment.value;object.activated=true;}));
  opacityInput?.addEventListener("input", () => {
    if (readOnly || busy || !selectedObject) return;
    const opacity = clamp(Number(opacityInput.value) || 0.05, 0.05, 1);
    selectedObject.activated = true;
    selectedObject.opacity = opacity;
    refreshObject(selectedObject);
  });
  addEventListener("keydown", (event) => {
    if (editorBar?.hidden || document.querySelector("dialog[open]") || event.defaultPrevented) return;
    const shortcut=({b:"bold",i:"italic",u:"underline"})[event.key.toLowerCase()];
    if (shortcut && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing
      && !formatBar.hidden && !event.target.closest?.('[role="menu"]')
      && (event.target===inlineTextEditor?.element || event.target===textInput
        || !event.target.closest?.("input,textarea,select,[contenteditable=true]"))) {
      event.preventDefault();
      if (!event.repeat) toggleTextStyle(shortcut);
      return;
    }
    const editingInput = event.target instanceof HTMLInputElement
      || event.target instanceof HTMLTextAreaElement
      || event.target instanceof HTMLSelectElement;
    if (editingInput || event.isComposing || event.target.closest?.('[role="menu"]')) return;
    if (event.key==="F10" && event.shiftKey) {
      event.preventDefault();
      if (selectedObject) commandMenu.from(controls.MoreButton,itemLabel(selectedObject),targetCommands(selectedObject));
      else commandMenu.from(controls.MoreButton,"Edit actions",moreCommands());
      return;
    }
    if (event.key==="Enter" && (cropDraft || selectedObject?.kind==="text" && event.target===scroller || placement && event.target===scroller)) {
      event.preventDefault();
      if (cropDraft) applyCrop().catch(reportError);
      else if (placement) {
        const entry=placement.entry,box=pageBounds(entry);
        placeGraphics(entry,[box.x+box.width*.3,box.y+box.height*.7]);setToolbarMode("select");updateControls();
      } else requestInlineEdit(()=>selectedObject).catch(reportError);
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase()==="x" && selectedObject && !readOnly) {
      event.preventDefault();
      if (!event.repeat) cutSelection().catch(reportError);
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase()==="c" && selectedObject) {
      event.preventDefault();Promise.resolve(copySelection()).catch(reportError);return;
    }
    if (event.ctrlKey && event.key.toLowerCase()==="v" && !readOnly) {
      event.preventDefault();pasteFromClipboard().catch(reportError);return;
    }
    if (event.key === "Delete" && !editingInput && selectedObject) {
      event.preventDefault();
      event.stopImmediatePropagation();
      deleteSelectedObject();
    } else if (event.key === "Escape" && !editingInput) {
      if (commandMenu.open) return commandMenu.close(true);
      if (moveArmedObject?.kind==="text") {abortDrag?.();setMoveArmed(null);selectObject(null);status("");paintHover(true);return;}
      if (mode!=="select" || cropModeObject || matchStyle || abortDrag) return abortTool();
      if (propertiesOpen) { propertiesOpen=false; updateControls(); return; }
      selectObject(null);
      paintHover(true);
    } else if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "z" && !editingInput) {
      event.preventDefault();
      undo();
    } else if (
      event.ctrlKey
      && (event.key.toLowerCase() === "y" || (event.shiftKey && event.key.toLowerCase() === "z"))
      && !editingInput
    ) {
      event.preventDefault();
      redo();
    }
  });
  addEventListener("beforeunload", () => {
    clearTimeout(pageOcrTimer);
    ocrWorkerPromise?.then((worker) => worker.terminate()).catch(() => {});
    imageWorker.dispose();
  }, { once: true });
  document.addEventListener("visibilitychange", schedulePageRecognition);

  setEditMode("text");

  return {
    attachEntry: createEditorLayer,
    clear,
    discoverEntry,
    acceptCodexWords,
    exportBytes,
    get mode() { return editMode; },
    get revision() { return revision; },
    setEditMode,
    tool,
    abortTool,
    pageChanged(nextPage) {
      if (selectedObject && selectedObject.entry.pageNumber!==nextPage) {
        selectObject(null);closeObjectMenu();clearHover();
      }
      schedulePageRecognition();
    },
    recognizeRegion:(entry,bounds)=>selectArea(entry,()=>editTextRegion(entry,bounds)),
    async editFoundText(entry,query) {
      if (readOnly) throw new Error("The PDF is read-only.");
      setEditMode("text");
      const needle=query.toLocaleLowerCase();
      const matches=indexPage(entry).entries.map(item=>item.target).filter(item=>item.kind==="text"
        && String(item.text||"").toLocaleLowerCase().includes(needle));
      if (!matches.length) throw new Error("The current match cannot be edited as an isolated text item.");
      if (matches.length>1) return showChooser(entry,matches,"Choose a match",true);
      return requestInlineEdit(()=>resolveItem(matches[0]));
    },
    positionElement,
    selectionElement,
    isDirty,
    isBusy: () => busy,
    refreshEntry,
    setReadOnly,
  };
}
