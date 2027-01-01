import { fontResolver, pdfNumber as number, rewriteTextStream, tokens } from "./pdf-content-edit.mjs";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_TARGETS = 12000;
const idMatrix = [1, 0, 0, 1, 0, 0];
const matrixText = matrix => matrix.map(number).join(" ");

function multiply([a,b,c,d,e,f], [g,h,i,j,k,l]) {
  return [a*g+c*h, b*g+d*h, a*i+c*j, b*i+d*j, a*k+c*l+e, b*k+d*l+f];
}

function invert([a,b,c,d,e,f]) {
  const scale = a*d-b*c;
  if (!Number.isFinite(scale) || Math.abs(scale) < 1e-10) throw new Error("The PDF item has an invalid transform.");
  return [d/scale,-b/scale,-c/scale,a/scale,(c*f-d*e)/scale,(b*e-a*f)/scale];
}

function quad([a,b,c,d,e,f], x, y, w, h) {
  return [[x,y],[x+w,y],[x,y+h],[x+w,y+h]].map(([px,py]) => [a*px+c*py+e,b*px+d*py+f]);
}

function boundsFor(points, min = 0.1) {
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(min, Math.max(...xs) - x), height: Math.max(min, Math.max(...ys) - y) };
}

const PATH_SIZE = new Map([["m",2],["l",2],["c",6],["v",4],["y",4],["h",0],["re",4]]);
const PAINT = new Set(["S","s","f","F","f*","B","B*","b","b*"]);
const GRAPHICS_STATE = new Set("cm w J j M d ri i gs CS cs SC SCN sc scn G g RG rg K k".split(" "));
const TEXT_STATE = new Set("Tf Tc Tw Tz TL Tr Ts".split(" "));

function intersection(a,b) {
  const x=Math.max(a.x,b.x),y=Math.max(a.y,b.y);
  const width=Math.min(a.x+a.width,b.x+b.width)-x, height=Math.min(a.y+a.height,b.y+b.height)-y;
  return width>0 && height>0 ? {x,y,width,height} : null;
}

// Each q/Q frame retains only state operators. Never copy a sibling's paint,
// text, marked content, or external object invocations when rebuilding a clip.
function stateFrame() {
  return {commands:[],size:0,limited:false};
}

function remember(frame,command) {
  if (frame.limited) return;
  if (frame.commands.length>=2048 || (frame.size+=(command.text || command).length)>256*1024) {
    frame.limited=true;
    return;
  }
  frame.commands.push(command);
}

function transformedClip(clip,transform) {
  const local=multiply(multiply(invert(clip.matrix),transform),clip.matrix);
  return matrixText(local)+" cm\n"+clip.text+"\n"+matrixText(invert(local))+" cm";
}

// A common exported drop shadow consists of an isolated dark, translucent
// Multiply rectangle and an image-only luminosity mask immediately behind
// the picture. Do not bind arbitrary neighbouring forms or backgrounds.
function shadowBounds(form,data,mask,matrix,decode,name) {
  const get=(dict,k)=>typeof k==="string" ? dict?.lookup?.(name(k)) : undefined;
  const label=(dict,k)=>get(dict,k)?.decodeText?.();
  if (!mask || data.length>1024 || !form.dict.has(name("Group")) || form.dict.has(name("OC")) || label(mask,"S")!=="Luminosity") return;
  const matte=get(mask,"G");
  if (label(matte?.dict,"Subtype")!=="Form" || get(matte.dict,"OC")) return;
  const program=decode(matte);
  if (program.length>1024) return;
  const parse=bytes=>tokens(String.fromCharCode(...bytes));
  const sequence=parts=>parts.filter(t=>t.kind==="word").map(t=>t.value).join(" ");
  const shape=parse(data),raster=parse(program);
  if (sequence(shape)!=="cs scn i gs re f" || sequence(raster)!=="q gs cm Do Q") return;
  const at=(parts,op)=>parts.findIndex(t=>t.kind==="word" && t.value===op);
  const colors=shape.slice(at(shape,"cs")+1,at(shape,"scn"));
  if (colors.length!==3 || colors.some(t=>t.kind!=="number" || t.value<0 || t.value>.3)) return;
  const style=get(get(get(form.dict,"Resources"),"ExtGState"),shape[at(shape,"gs")-1].value);
  const alpha=get(style,"ca")?.asNumber?.();
  if (label(style,"BM")!=="Multiply" || !(alpha>0 && alpha<1)) return;
  const image=get(get(get(matte.dict,"Resources"),"XObject"),raster[at(raster,"Do")-1].value);
  if (label(image?.dict,"Subtype")!=="Image") return;
  const rect=shape.slice(at(shape,"re")-4,at(shape,"re")).map(t=>t.value);
  if (rect.length===4 && rect.every(Number.isFinite)) return boundsFor(quad(matrix,...rect));
}

function matchesShadow(shadow,bounds) {
  return ["x","y"].every((axis,i)=>{
    const side=i ? "height" : "width",size=bounds[side],extra=shadow[side]-size;
    return extra>=0 && extra<=size*.22 && Math.abs(shadow[axis]+extra/2-bounds[axis])<size*.06;
  });
}

function rgbHex(values) {
  return "#"+values.map(n=>Math.round(Math.max(0,Math.min(1,n))*255).toString(16).padStart(2,"0")).join("");
}

function vectorStyle(path,bounds,matrix,op,style) {
  const scale=Math.hypot(matrix[0],matrix[1]),cross=Math.hypot(matrix[2],matrix[3]);
  if (style.complex || style.width*scale>100 || !scale || Math.abs(scale-cross)>scale*.02 || /\*/.test(op)) return null;
  const project=(x,y)=>{
    const point=quad(matrix,x,y,0,0)[0];
    return [(point[0]-bounds.x)/bounds.width,1-(point[1]-bounds.y)/bounds.height];
  };
  const vector=[];
  for (const command of path) {
    const {operation,values}=command;
    if (operation==="h") vector.push(["Z"]);
    else if (operation==="re") {
      const [x,y,w,h]=values;
      vector.push(["M",...project(x,y)],["L",...project(x+w,y)],["L",...project(x+w,y+h)],["L",...project(x,y+h)],["Z"]);
    } else if (["m","l","c"].includes(operation)) {
      const coordinates=[];
      for(let i=0;i<values.length;i+=2)coordinates.push(...project(values[i],values[i+1]));
      vector.push([operation.toUpperCase(),...coordinates]);
    } else return null;
  }
  if (["b","s"].includes(op)) vector.push(["Z"]);
  return { vector,color:style.stroke,fillColor:style.fill,strokeWidth:style.width*scale,
    strokeEnabled:["S","s","B","b"].includes(op),filled:!["S","s"].includes(op) };
}

export function itemTransform(item, original = false) {
  const b = item.bounds;
  const scaleX = item.flipX ? -1 : 1, scaleY = item.flipY ? -1 : 1;
  const theta = Number(item.graphicAngle) || 0;
  const cos = Math.cos(theta), sin = Math.sin(theta);
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  const matrix = [cos*scaleX,sin*scaleX,-sin*scaleY,cos*scaleY,x,y];
  if (!original) return multiply(matrix,[1,0,0,1,-x,-y]);
  const before = item.originBounds;
  return multiply(matrix,[b.width/before.width,0,0,b.height/before.height,
    -b.width/2-before.x*b.width/before.width,-b.height/2-before.y*b.height/before.height]);
}

export function clipCommand(item) {
  if (!item.clip) return "";
  const { x, y, width, height } = item.bounds;
  const box = item.clip.map((value, i) => value * (i % 2 ? height : width) + (i === 0 ? x : i === 1 ? y : 0));
  return `${matrixText(box)} re W n\n`;
}

const compactText=text=>text.normalize("NFKC").replace(/\s+/gu,"");

// For pages drawn letter by letter, a comma or accent may have very
// little ink inside the nominal font box. Validate both complete paint
// lists once instead of guessing at repeated letters by proximity.
const verifiedGlyphs=new WeakMap();
function orderedGlyphs(display,candidates) {
  const cached=verifiedGlyphs.get(candidates);
  if (cached?.display===display) return cached.matches;
  const whole=candidates.filter(item=>item.kind==="text" && !item.word);
  const matches=new Map();
  if (display.length===whole.length) {
    for (let i=0;i<display.length;i++) {
      const source=whole[i],paint=display[i],a=paint.bounds,b=source.bounds;
      const w=Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
      const h=Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y);
      if (!(w>0 && h>0 && w*h>=.25*Math.min(a.width*a.height,b.width*b.height))
        || compactText(source.text)!==compactText(paint.text)) {
        matches.clear();
        break;
      }
      if (Array.from(paint.text).length===1) matches.set(paint.index,source);
    }
  }
  verifiedGlyphs.set(candidates,{display,matches});
  return matches;
}

export function matchedPaints(native, candidates) {
  if (!native || native.annotation || !candidates?.length) return [];
  const exact = native.sourcePaintIds;
  if (exact) return candidates.filter(candidate => exact.includes(candidate.id));
  const sameText = (a,b) => compactText(a)===compactText(b);
  const forBounds = (target, choices) => choices.map(candidate => {
    const b = native.kind==="text" ? candidate.bounds : candidate.visibleBounds || candidate.bounds;
    const overlap = Math.max(0, Math.min(b.x+b.width,target.x+target.width)-Math.max(b.x,target.x))
      * Math.max(0, Math.min(b.y+b.height,target.y+target.height)-Math.max(b.y,target.y));
    const area = Math.min(b.width*b.height, target.width*target.height);
    const coverage = overlap / Math.max(0.01,area);
    const union = b.width*b.height + target.width*target.height-overlap;
    return {candidate,coverage,score:coverage+.6*overlap/Math.max(.01,union)};
  }).filter(item => item.coverage >= .52).sort((a,b) => b.score - a.score);
  const resolve = (choices, target, occurrence) => {
    const matches = forBounds(target, choices);
    if (!matches.length) return null;
    // Ranks disambiguate equal geometry only when the display paint is known.
    const tied = matches.filter(item => Math.abs(item.score - matches[0].score) < .02)
      .sort((a,b) => a.candidate.order - b.candidate.order);
    if (tied.length > 1 && (!Number.isSafeInteger(occurrence) || tied.length <= occurrence)) return null;
    return tied[occurrence || 0]?.candidate || tied[0].candidate;
  };
  if (native.kind === "text") {
    const portions = native.textParts?.length ? native.textParts : [native];
    const glyphs=native.entry?.glyphDisplay && orderedGlyphs(native.entry.glyphDisplay,candidates);
    const found = [],used=new Set();
    for (const part of portions) {
      const exact=!part.partial && glyphs?.get(part.index);
      const match = exact && sameText(exact.text,part.text) ? exact : resolve(candidates.filter(record => record.kind === "text"
        && (native.word || !record.word) && sameText(record.text, part.text)),
        part.bounds, part.occurrence);
      if (!match || match.renderMode > 2 || used.has(match.id)) return [];
      used.add(match.id);
      found.push(match);
    }
    return found;
  }
  const match = resolve(candidates.filter(record => record.kind === native.kind), native.bounds, native.occurrence);
  return match && match.safe ? [match] : [];
}

export function editPagePaint(page, sourceFonts, runtime, actions = null, focus = null) {
  const { PDFName, PDFDict, PDFArray, PDFRawStream, decodePDFRawStream } = runtime;
  const context = page.doc.context;
  const name = PDFName.of;
  const paints = [];
  const crop = page.getCropBox();
  // Dense drawings can contain tens of thousands of unrelated line segments.
  // Walk the same bounded program and retain only possible matches. On save
  // validate every requested ID again without building a second catalogue.
  function wanted(kind, bounds) {
    if (!focus) return true;
    if (focus.kind && focus.kind !== kind) return false;
    const box=focus.bounds;
    return !box || (bounds.x < box.x+box.width && box.x < bounds.x+bounds.width
      && bounds.y < box.y+box.height && box.y < bounds.y+bounds.height);
  }
  const used = new Set();
  const contents = page.node.Contents();
  if (!contents) return paints;
  const refs = contents instanceof PDFArray ? contents.asArray() : [page.node.get(name("Contents"))];
  function decoded(stream) {
    if (!(stream instanceof PDFRawStream)) throw new Error("Unsupported PDF paint stream.");
    const bytes = decodePDFRawStream(stream).decode();
    if (bytes.length > MAX_BYTES) throw new Error("The PDF content stream exceeds the editing limit.");
    return bytes;
  }
  const chunks = refs.map(ref => decoded(context.lookup(ref)));
  const length = chunks.reduce((sum, chunk) => sum + chunk.length + 1, 0);
  if (length > MAX_BYTES) throw new Error("The PDF page exceeds the editing limit.");
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
    bytes[offset++] = 10;
  }
  let visited = 0;
  let totalBytes = 0;
  let inserted = 0;
  function walk(source, sourceResources, ctm, prefix, depth, brokenGroup = false) {
    if (++visited > 4096 || depth > 16 || (totalBytes += source.length) > 4 * MAX_BYTES) {
      throw new Error("The PDF form tree exceeds the editing limit.");
    }
    const fonts = sourceResources?.lookupMaybe(name("Font"), PDFDict);
    const xobjects = sourceResources?.lookupMaybe(name("XObject"), PDFDict);
    let nextResources = null;
    let nextXobjects = null;
    function setForm(ref) {
      if (!nextResources) {
        nextResources = sourceResources?.clone(context) || context.obj({});
        nextXobjects = xobjects?.clone(context) || context.obj({});
        nextResources.set(name("XObject"), nextXobjects);
      }
      let key = `ExcelsisPaint${nextXobjects.keys().length}`;
      while (nextXobjects.has(name(key))) key += "_";
      nextXobjects.set(name(key), ref);
      return key;
    }
    function register(record) {
      if (actions ? !actions.has(record.id) : !wanted(record.kind, record.bounds)) return;
      if (paints.length >= MAX_TARGETS) throw new Error("This PDF page has too many paint items to edit by occurrence.");
      paints.push({ ...record, order: paints.length });
      const action = actions?.get(record.id);
      if (action) used.add(record.id);
      return action;
    }
    let path = [];
    let points = [];
    let pathMatrix = null;
    let pathSafe = true;
    let activeClip = null, pendingClip=null, blocked=false, mask=false, textClip=false;
    const frames=[stateFrame()];
    let wrapRoot=false, unbalanced=false;
    let shadow=null;
    let style={stroke:"#000000",fill:"#000000",width:1,complex:false};
    const styles=[];
    let markedContent = false;
    const marked=[];
    let textBlock = false;
    const clips = [];
    function resetPath() { path = []; points = []; pathMatrix = null; pathSafe = true; }
    function permitted() {
      if (brokenGroup || markedContent || blocked || mask || pendingClip || textClip) return false;
      if (!activeClip) return true;
      return !unbalanced && frames.length-activeClip.start<=32 && !frames.slice(activeClip.start).some(f=>f.limited);
    }
    // A clip only shrinks in PDF. Temporarily leave its q/Q scope, replay
    // the state with matching transformed clips for ONE occurrence, then
    // restore the original state and clips for everything that follows.
    function isolated(paint,transform) {
      if (!activeClip || !transform || transform.every((n,i)=>Math.abs(n-idMatrix[i])<1e-8)) return paint;
      if (activeClip.start===0) wrapRoot=true;
      const scopes=frames.slice(activeClip.start);
      const close="Q\n".repeat(scopes.length);
      const replay=moving=>scopes.map(frame=>"q\n"+frame.commands.map(cmd=>
        typeof cmd==="string" ? cmd : moving ? transformedClip(cmd,transform) : cmd.text
      ).join("\n")+"\n").join("");
      const output=close+replay(true)+paint+"\n"+close+replay(false);
      if ((inserted+=output.length)>8*1024*1024) throw Error("The edited PDF clip exceeds the safe output limit.");
      return output;
    }
    function visible(bounds) { return activeClip ? intersection(bounds,activeClip.bounds) : bounds; }
    const result = rewriteTextStream(source, {
      fonts: sourceFonts, ctm,
      resolveFont:fontResolver(fonts,sourceFonts,runtime),
      form(key, matrix, index) {
        const child = xobjects?.lookupMaybe(name(key), PDFRawStream);
        if (child?.dict.lookupMaybe(name("Subtype"), PDFName)?.decodeText() !== "Form") return null;
        const local = child.dict.lookupMaybe(name("Matrix"), PDFArray)?.asArray().map(n => context.lookup(n).asNumber()) || idMatrix;
        if (local.length !== 6 || !local.every(Number.isFinite)) throw new Error("Invalid PDF form matrix.");
        const resources = child.dict.lookupMaybe(name("Resources"), PDFDict) || sourceResources;
        const childGroup = child.dict.has(name("Group"));
        const data=decoded(child), childMatrix=multiply(matrix,local);
        const frame=frames.at(-1);
        if (frame.soft && frame.first+2===index && !activeClip && !blocked && !markedContent && !brokenGroup) {
          const bounds=shadowBounds(child,data,frame.soft,childMatrix,decoded,name);
          if (bounds) frame.shadow={start:frame.start,matrix,bounds};
        }
        const sub = walk(data, resources, childMatrix, `${prefix}${index}/`, depth + 1,
          !permitted() || childGroup || !!activeClip || child.dict.has(name("OC")));
        if (!sub.changed) return null;
        const entries = {};
        for (const [k,v] of child.dict.entries()) {
          if (!["Filter","DecodeParms","Length"].includes(k.decodeText())) entries[k.decodeText()] = v;
        }
        if (sub.resources) entries.Resources = sub.resources;
        return setForm(context.register(context.flateStream(sub.bytes, entries)));
      },
      visitText(record) {
        const id = prefix + record.index;
        const safe = permitted() && !!visible(record.bounds) && record.renderMode!==3 && !(activeClip && record.prefix);
        const mode = safe ? record.renderMode : 4;
        const whole = register({ ...record, id, kind: "text", renderMode: mode, clipped:!!activeClip });
        const multiword = record.pieces.filter(piece => piece.text).length > 1;
        const parts = multiword ? record.pieces.map((piece, index) => {
          if (!piece.text) return null;
          return register({ ...piece, id:`${id}#${index}`, kind:"text", word:true, clipped:!!activeClip,
            renderMode:visible(piece.bounds) ? mode : 4 });
        }) : [];
        if (!whole && !parts.some(Boolean)) return;
        if (!safe || record.renderMode > 2) throw new Error("The PDF text uses an unsupported clip or transparency group.");
        function edit(part, action) {
          if (!visible(part.bounds)) throw new Error("The selected text is outside its clip.");
          if (action.textMove) {
            const moved=part.move(...action.textMove);
            if (!activeClip) return moved;
            const [dx,dy,scale=1]=action.textMove;
            const paint=isolated("BT\n"+moved+"\nET",[scale,0,0,scale,dx,dy]);
            return part.skip+"\nET\n"+paint+"\nBT\n"+part.resume;
          }
          if (!action.form) return part.skip;
          const key = setForm(action.form);
          const form=`q\n${matrixText(invert(record.ctm))} cm\n/${key} Do\nQ`;
          const transform=activeClip && action.object?.originBounds ? itemTransform(action.object,true) : null;
          return part.skip+"\nET\n"+isolated(form,transform)+"\nBT\n"+part.resume;
        }
        if (whole) {
          if (parts.some(Boolean)) throw new Error("The edit contains both a text run and one of its words.");
          return edit(record,whole);
        }
        return record.prefix + record.pieces.map((piece,index) =>
          parts[index] ? edit(piece,parts[index]) : piece.original).join("\n");
      },
      visitOperator({ op, operands, start, end, ctm: matrix, index, source: program }) {
        if (pendingClip && op!=="n") { pendingClip=null; blocked=true; }
        if (path.length && !PATH_SIZE.has(op) && !PAINT.has(op) && !["W","W*","n"].includes(op)) pathSafe=false;
        if (op === "q") {
          clips.push({activeClip,blocked,mask,textClip});styles.push({...style});
          frames.push({...stateFrame(),first:index,start});
        }
        if (op === "Q") {
          if (frames.length===1) unbalanced=true;
          else {
            const previous=frames.pop();
            if (previous.shadow && index===previous.first+3) shadow={...previous.shadow,end,index};
            ({activeClip,blocked,mask,textClip}=clips.pop());
            style=styles.pop();
          }
        }
        const numbers=operands.map(item=>item.value);
        const frame=frames.at(-1);
        if (GRAPHICS_STATE.has(op)) remember(frame,program.slice(start,end));
        if (TEXT_STATE.has(op)) remember(frame,"BT "+program.slice(start,end)+" ET");
        if (op==="TD") remember(frame,"BT "+number(-numbers[1])+" TL ET");
        if (op==='"') remember(frame,"BT "+number(+numbers[0])+" Tw "+number(+numbers[1])+" Tc ET");
        if (op==="Tr" && numbers[0]>=4) textClip=true;
        if (op==="gs") {
          const gs=sourceResources?.lookupMaybe(name("ExtGState"),PDFDict)?.lookupMaybe(name(numbers[0] || ""),PDFDict);
          if (gs?.has(name("SMask"))) {
            const soft=gs.lookup(name("SMask"));
            mask=!(soft instanceof PDFName && soft.decodeText()==="None");
            if (soft instanceof PDFDict && frame.first+1===index) frame.soft=soft;
          }
        }
        if (op==="w" && Number.isFinite(numbers[0])) style.width=numbers[0];
        if ((op==="RG" || op==="rg") && numbers.length===3 && numbers.every(Number.isFinite)) style[op==="RG"?"stroke":"fill"]=rgbHex(numbers);
        if ((op==="G" || op==="g") && Number.isFinite(numbers[0])) style[op==="G"?"stroke":"fill"]=rgbHex(Array(3).fill(numbers[0]));
        if (["gs","CS","cs","SC","SCN","sc","scn","K","k","d","J","j"].includes(op)) style.complex=true;
        if (op === "W" || op === "W*") {
          if (pathSafe && points.length && ["re","m"].includes(path[0].operation) && !textBlock
            && Math.abs(pathMatrix[0]*pathMatrix[3]-pathMatrix[1]*pathMatrix[2])>1e-10) {
            const box=boundsFor(points,0);
            const boundary=path.length===1 && path[0].operation==="re" && !pathMatrix[1] && !pathMatrix[2]
              && box.x<=crop.x && box.y<=crop.y && box.x+box.width>=crop.x+crop.width && box.y+box.height>=crop.y+crop.height;
            pendingClip={matrix:pathMatrix,bounds:box,boundary,text:path.map(span=>span.text).join("\n")+"\n"+op+" n"};
          } else blocked=true;
          pathSafe = false;
        }
        if (op==="n" && pendingClip) {
          if (pendingClip.boundary) remember(frame,pendingClip.text);
          else {
            const bounds=visible(pendingClip.bounds);
            if (!bounds || !bounds.width || !bounds.height) blocked=true;
            else activeClip={start:activeClip?.start ?? frames.length-1,bounds};
            remember(frame,pendingClip);
          }
          pendingClip=null;
        }
        if (op==="BDC" || op==="BMC") {
          marked.push(markedContent);
          markedContent ||= operands[0]?.value==="OC";
        }
        if (op==="EMC") markedContent=marked.pop() ?? false;
        if (op === "BT") textBlock = true;
        if (op === "ET") textBlock = false;
        if (shadow && (index-shadow.index>64 || PAINT.has(op) || ["BT","sh","BMC","BDC","EMC"].includes(op))) shadow=null;
        const id = prefix + index;
        const previousShadow=shadow;
        if (op==="Do") shadow=null;
        if (op === "Do" && xobjects?.lookupMaybe(name(operands[0]?.value || ""), PDFRawStream)
            ?.dict.lookupMaybe(name("Subtype"), PDFName)?.decodeText() === "Image") {
          const bounds = boundsFor(quad(matrix,0,0,1,1));
          const visibleBounds=visible(bounds);
          const image=xobjects.lookup(name(operands[0].value));
          const safe=permitted() && !!visibleBounds && !textBlock && !path.length && !image.dict.has(name("OC"));
          const paired=previousShadow && activeClip && matchesShadow(previousShadow.bounds,bounds);
          const action = register({ id, safe, bounds, visibleBounds, clipped:!!activeClip, shadow:!!paired, kind: "image", ctm: [...matrix] });
          if (!action) return;
          if (!safe) throw new Error("The selected image is part of an unsupported PDF clip or group.");
          const changes=[{ start, end, text: "\n"+writeGraphic(action, matrix, program.slice(start,end))+"\n" }];
          if (paired) {
            const {start,end,matrix}=previousShadow;
            const paint=program.slice(start,end);
            changes.push({start,end,text:"\n"+writeGraphic({...action,form:null},matrix,paint,false)+"\n"});
          }
          return changes;
        }
        if (PATH_SIZE.has(op)) {
          const values = operands.map(operand => operand.value);
          // Keep the original stroke/fill operator, curve data and line style.
          if (values.length !== PATH_SIZE.get(op) || !values.every(Number.isFinite) || path.length >= 1000) {
            pathSafe = false;
            return;
          }
          path.push({ start, end, operation:op, values, text: program.slice(start,end) });
          if (pathMatrix && pathMatrix.some((value,i)=>value!==matrix[i])) pathSafe = false;
          else if (!pathMatrix) pathMatrix = [...matrix];
          if (op === "re") points.push(...quad(matrix, ...values));
          else for (let i=0;i<values.length;i+=2) points.push(quad(matrix,values[i],values[i+1],0,0)[0]);
          return;
        }
        if (op === "n") resetPath();
        if (!PAINT.has(op) || !path.length || !points.length) return;
        const bounds = boundsFor(points);
        if (actions ? !actions.has(id) : !wanted("graphic",bounds)) { resetPath(); return; }
        const filled = !["s","S"].includes(op);
        const visibleBounds=visible(bounds);
        const supported=permitted() && !textBlock && pathSafe && !!visibleBounds;
        const action = register({ id, bounds, visibleBounds, clipped:!!activeClip, filled, kind: "graphic", safe:supported,
          ctm:[...matrix],vector:pathSafe && !activeClip ? vectorStyle(path,bounds,matrix,op,style) : null });
        const old = path;
        resetPath();
        if (!action) return;
        if (!supported) throw new Error("The selected path is part of an unsupported PDF clip or group.");
        return old.map(span => ({ ...span, text: "" })).concat({
          start, end, text: writeGraphic(action, matrix, old.map(span => span.text).join("\n") + "\n" + op),
        });
      },
    });
    function writeGraphic(action, matrix, paint, followClip=true) {
      if (action.deleted) return "";
      const item = action.object;
      const back = invert(matrix);
      const transform = itemTransform(item, true);
      if (action.form) return isolated(`q\n${matrixText(back)} cm\n/${setForm(action.form)} Do\nQ`,transform);
      // Crop is stored relative to the resized frame and follows rotation.
      const rotateOnly = itemTransform(item);
      const scaleOnly = multiply(invert(rotateOnly), transform);
      const output=`q\n${matrixText(multiply(back, rotateOnly))} cm\n${clipCommand(item)}${matrixText(multiply(scaleOnly, matrix))} cm\n${paint}\nQ`;
      return followClip ? isolated(output,transform) : output;
    }
    if (wrapRoot) {
      if (unbalanced || frames.length!==1) throw Error("The PDF clipping scope is unbalanced.");
      const wrapped=new Uint8Array(result.bytes.length+5);
      wrapped.set([113,10]);wrapped.set(result.bytes,2);wrapped.set([10,81,10],wrapped.length-3);
      result.bytes=wrapped;
    }
    return { ...result, resources: nextResources };
  }
  const updated = walk(bytes, page.node.Resources(), idMatrix, "", 0);
  if (actions && used.size !== actions.size) throw new Error("A selected PDF paint occurrence changed. Reopen the selection and try again.");
  if (actions && updated.changed) {
    page.node.set(name("Contents"), context.obj([context.register(context.flateStream(updated.bytes))]));
    if (updated.resources) page.node.set(name("Resources"), updated.resources);
  }
  return paints;
}
