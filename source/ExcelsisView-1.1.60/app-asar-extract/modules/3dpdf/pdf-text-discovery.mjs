import { compose, createPageHitIndex } from "./pdf-selection.mjs";

function textKey(text) {
  return String(text).normalize("NFKC").replace(/[\s\u0000\u00ad\u200b-\u200f]/gu, "");
}

function intersection(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, width) * Math.max(0, height);
}

function coverage(container, item) {
  return intersection(container, item) / Math.max(0.01, item.width * item.height);
}

function withPaint(text, textMetrics, bounds, parts) {
  return {
    kind: "text", text, bounds, textMetrics, textParts: parts,
    textColor: parts[0]?.color,
    operationIndices: parts.map(part => part.index),
    paintIndex: parts.at(-1)?.index || 0,
  };
}

// Plotters sometimes write glyphs in reverse order with negative TJ
// advances. Sort resolved single-glyph metrics along the actual baseline,
// retaining the original stream spelling for matching and exact movement.
function positionedWords(paint, metrics) {
  if (metrics.length<2 || !metrics.every(m=>m.baselineStart && textKey(m.text).length===1)) return null;
  const tokens=paint.text.match(/\S+/gu) || [];
  if (tokens.reduce((n,t)=>n+textKey(t).length,0)!==metrics.length) return null;
  let at=0;
  return tokens.map(token=>{
    const runs=metrics.slice(at,at+=textKey(token).length);
    const angle=runs[0].angle;
    const along=m=>m.baselineStart[0]*Math.cos(angle)+m.baselineStart[1]*Math.sin(angle);
    runs.sort((a,b)=>along(a)-along(b));
    const x=Math.min(...runs.map(m=>m.bounds.x)), y=Math.min(...runs.map(m=>m.bounds.y));
    const bounds={x,y,width:Math.max(...runs.map(m=>m.bounds.x+m.bounds.width))-x,
      height:Math.max(...runs.map(m=>m.bounds.y+m.bounds.height))-y};
    return {...withPaint(runs.map(m=>m.text.trim()).join(""),runs,bounds,[{...paint,text:token,bounds}]),
      word:tokens.length>1};
  });
}

// A single TJ can span widely separated columns. Conversely one word can
// span several Tj operators or font changes. Align both streams by glyphs,
// using the extracted baselines for geometry, before falling back to boxes.
function pairRuns(metrics, paints, usedMetrics, usedPaint, found) {
  const keys = metrics.map(m => textKey(m.text));
  const ink = paints.map(p => textKey(p.text));
  let at = 0;
  for (let i=0; i<metrics.length && at<paints.length; i++) {
    if (!keys[i]) continue;
    for (let j=at; j<Math.min(paints.length,at+10); j++) {
      if (!ink[j] || !intersection(metrics[i].bounds,paints[j].bounds)) continue;
      let a=i, b=j, left=keys[i], right=ink[j];
      // Some producers position every glyph with its own Tj. A normal
      // extracted line can then cover hundreds of operators. Consume an
      // exact prefix in linear time before trying the short mixed-run
      // alignment. Otherwise both the line and its letters survive.
      if (left.length<=4096 && left.startsWith(right)) {
        let length=right.length;
        while (length<left.length && ink[b+1] && left.startsWith(ink[b+1],length)) {
          length+=ink[++b].length;
        }
        right=left.slice(0,length);
      }
      while (left!==right && a-i<32 && b-j<32 && Math.max(left.length,right.length)<4096) {
        if (right.startsWith(left) && a+1<metrics.length) left+=keys[++a];
        else if (left.startsWith(right) && b+1<paints.length) right+=ink[++b];
        else break;
      }
      if (left!==right) continue;
      let cursor=0;
      const spans = paints.slice(j,b+1).map(paint=>{
        const from=cursor;
        cursor+=textKey(paint.text).length;
        return {from,to:cursor,paint};
      });
      cursor=0;
      const group=[];
      for (let k=i;k<=a;k++) {
        const metric=metrics[k], start=cursor;
        cursor+=keys[k].length;
        const parts=spans.filter(span=>span.from<cursor && span.to>start);
        if (!parts.some(({paint})=>intersection(metric.bounds,paint.bounds)>0)) break;
        const pieces=parts.map(({paint,from,to})=>{
          if (from>=start && to<=cursor) return paint;
          const text=left.slice(Math.max(start,from),Math.min(cursor,to));
          // A piece shared by adjacent metrics is matched by its own bounds.
          return {...paint,text,bounds:metric.bounds,words:null,partial:true,runOffset:Math.max(0,start-from)};
        });
        group.push(withPaint(metric.text,[metric],metric.bounds,pieces));
      }
      if (group.length!==a-i+1) continue;
      for (const native of group) usedMetrics.add(native.textMetrics[0]);
      const positioned=b===j && positionedWords(paints[j],metrics.slice(i,a+1));
      found.push(...(positioned || group));
      for (const {paint} of spans) usedPaint.add(paint.index);
      at=b+1;
      i=a;
      break;
    }
  }
}

// A missing or reordered glyph upstream can break the sequential match.
// Re-anchor on a complete local run in paint order. Never consume a
// partial word or fill in missing glyphs by guessing.
function nearbyFragments(key,local) {
  if (key.length<2 || key.length>4096 || local.length<2 || local.length>8192) return null;
  let joined="";
  const boundaries=new Map([[0,0]]);
  for (let i=0;i<local.length;i++) {
    joined+=textKey(local[i].text);
    if (joined.length>65536) return null;
    boundaries.set(joined.length,i+1);
  }
  for (let pos=joined.indexOf(key);pos>=0;pos=joined.indexOf(key,pos+1)) {
    const start=boundaries.get(pos),end=boundaries.get(pos+key.length);
    if (start!==undefined && end>start+1) return local.slice(start,end);
  }
  return null;
}

export function discoverNativeText(metrics, paints) {
  const paintIndex = createPageHitIndex(paints.map((paint, rank) => ({ box: paint.bounds, paint, rank })));
  const metricIndex = createPageHitIndex(metrics.map((metric, rank) => ({ box: metric.bounds, metric, rank })));
  const usedPaint = new Set();
  const usedMetrics = new Set();
  const found = [];
  pairRuns(metrics,paints,usedMetrics,usedPaint,found);
  for (const metric of metrics) {
    if (usedMetrics.has(metric)) continue;
    const key = textKey(metric.text);
    if (!key) continue;
    const local = paintIndex(metric.bounds)
      .map(item => item.paint)
      .filter(paint => !usedPaint.has(paint.index) && intersection(paint.bounds,metric.bounds)>0)
      .sort((a, b) => a.index - b.index);
    const possible = local.filter(paint => coverage(paint.bounds,metric.bounds)>.3);
    const same = possible.find(paint => textKey(paint.text)===key);
    const pieces = same ? [same] : nearbyFragments(key,local)
      || possible.filter(paint=>key.includes(textKey(paint.text)));
    if (!pieces.length || textKey(pieces.map(paint => paint.text).join("")) !== key) continue;
    found.push(withPaint(metric.text, [metric], metric.bounds, pieces));
    usedMetrics.add(metric);
    for (const paint of pieces) usedPaint.add(paint.index);
  }
  // PDF.js can report one painted run as several text metrics. The displayed
  // run is still an editable target even if no metric has exactly its string.
  for (const paint of paints) {
    if (usedPaint.has(paint.index)) continue;
    const key = textKey(paint.text);
    if (!key) continue;
    const nearby = metricIndex(paint.bounds)
      .map(item => item.metric)
      .filter(metric => !usedMetrics.has(metric) && coverage(paint.bounds, metric.bounds) > .3
        && key.includes(textKey(metric.text)))
      .sort((a, b) => a.id - b.id);
    const group = textKey(nearby.map(metric => metric.text).join("")) === key ? nearby : [];
    const positioned=group.length<=256 && positionedWords(paint,group);
    if (positioned) found.push(...positioned);
    else found.push(withPaint(group.length === 1 ? group[0].text : paint.text, group, paint.bounds, [paint]));
    for (const metric of group) usedMetrics.add(metric);
  }
  // Some fonts expose reliable extraction and bounds even when recording a
  // corresponding paint box fails. Keep those labels in the Text index.
  for (const metric of metrics) {
    if (!usedMetrics.has(metric)) found.push(withPaint(metric.text, [metric], metric.bounds, []));
  }
  return found;
}

// Recorded boxes can stretch to the end of the line because PDF.js records
// dependent operations as well as ink. For unpaired paint, validate the
// glyph advances against the recording before using the smaller footprint.
export function refinePaintTargets(items,layout,makeMetric,page) {
  const raw=items.filter(t=>!t.textMetrics.length && t.textParts.length===1);
  if (!raw.length) return items;
  const metrics=createPageHitIndex(items.filter(t=>t.textMetrics.length).map(target=>({target,box:target.bounds})));
  const omit=new Set(),dots=[],clipped=new Map();
  for (const target of raw) {
    const part=target.textParts[0],key=textKey(part.text);
    if (!key || /^([.·…])\1{3,}$/u.test(key)) {omit.add(target);continue;}
    const run=layout.runs.get(part.index),position=run?.position;
    if (!position) continue;
    const m=makeMetric({...position,str:part.text},{},part.index);
    if (!m) continue;
    const box=m.bounds;
    const b=part.bounds;
    const cumulative=b.width>box.width*1.6 || b.height>box.height*1.6;
    // At clip edges and after relative positioning the dependency box can
    // start beyond the glyph itself. Trust the projected extent only on
    // the same line, or where the two rectangles substantially overlap.
    const sameLine=Math.abs(Math.sin(m.angle))<.02
      ? b.y<box.y+box.height && box.y<b.y+b.height
      : Math.abs(Math.cos(m.angle))<.02 && b.x<box.x+box.width && box.x<b.x+b.width;
    if (coverage(b,box)<.18 && !(cumulative && sameLine)) {
      // Some producers repaint the same paragraph through adjacent clips.
      // A sliver along a shared clip edge is recorded for every off-clip
      // glyph. Keep real overprints whose projected origins coincide.
      if (sameLine && key.length<=4 && b.width<b.height*.5 && !intersection(b,box)) {
        const edge=run.line+"/"+b.x.toFixed(2);
        const list=clipped.get(edge) || [];
        list.push({target,x:box.x,size:m.fontSize});
        clipped.set(edge,list);
      }
      continue;
    }
    if (coverage(page,box)<.01) {omit.add(target);continue;}
    // A missed space, ligature or control character must not create
    // duplicate selectable letters over the extracted word. Keep true
    // additional labels, even if they occupy exactly the same position.
    const redundant=key.length<=16 && metrics(box).some(({target:t})=>{
      if (t.operationIndices.length || coverage(t.bounds,box)<.68) return false;
      const line=textKey(t.text);
      return line.length>key.length && line.includes(key);
    });
    if (redundant) {omit.add(target);continue;}
    target.bounds=box;
    if (m.fontSize>=.5) target.textMetrics=[m];
    target.textParts=[{...part,bounds:box}];
    if (/^[.·…]$/u.test(key)) dots.push(target);
  }
  for (const list of clipped.values()) {
    if (list.length<3) continue;
    const x=list.map(p=>p.x);
    if (Math.max(...x)-Math.min(...x)>list[0].size) for (const p of list) omit.add(p.target);
  }
  // Leaders between a heading and page number are often dozens of separate
  // Tj calls. Preserve punctuation in words and standalone decimal points.
  if (dots.length>=4) {
    const index=createPageHitIndex(dots.map(target=>({target,box:target.bounds})));
    for (const dot of dots) {
      const b=dot.bounds,h=b.height;
      const peers=index({x:b.x-3*h,y:b.y,width:b.width+6*h,height:h});
      if (peers.filter(({box})=>Math.abs(box.y-b.y)<h*.12 && Math.abs(box.height-h)<h*.1).length>=4) omit.add(dot);
    }
  }
  return items.filter(t=>!omit.has(t));
}

export function mightBeLetter(item) {
  const { width, height } = item.bounds;
  return (item.kind === "graphic" || (item.kind === "image" && item.maskLike))
    && Math.min(width, height) >= .2 && Math.min(width, height) <= 64
    && Math.max(width, height) <= 180;
}

export function reliableOcrWords(words, {allowSingle = false} = {}) {
  const kept = words.filter(word => word.confidence >= 62 && /[\p{L}\p{N}]{2,}/u.test(word.text));
  const letters = word => (word.text.match(/[\p{L}\p{N}]/gu) || []).length;
  const strength = kept.reduce((total,word)=>total+letters(word),0);
  if (kept.length >= 2 && strength >= 7 && kept.some(word=>word.confidence >= 75)) return kept;
  return allowSingle && kept.length === 1 && letters(kept[0]) >= 5 && kept[0].confidence >= 93 ? kept : [];
}

export function undoOcrRotation(word, turn, width, height) {
  const {left,top,width:w,height:h}=word;
  if (turn===90) return {...word,left:top,top:height-left-w,width:h,height:w,turn};
  if (turn===180) return {...word,left:width-left-w,top:height-top-h,turn};
  if (turn===270) return {...word,left:width-top-h,top:left,width:h,height:w,turn};
  return {...word,turn:0};
}

export function paintedWordPositions(glyphs) {
  let cursor = 0;
  const words = [];
  let word = null;
  for (const glyph of glyphs || []) {
    if (typeof glyph === "number") {
      cursor -= glyph;
      continue;
    }
    const text = glyph?.unicode || "";
    const width = Number.isFinite(glyph?.width) ? glyph.width : 0;
    if (text.trim()) {
      word ||= { text:"", start:cursor, end:cursor };
      word.text += text;
      word.end = cursor + width;
    } else if (word) {
      words.push(word);
      word = null;
    }
    cursor += width;
  }
  if (word) words.push(word);
  if (cursor <= 0 || !words.length) return [];
  return words.map(item => ({text:item.text,start:item.start/cursor,end:item.end/cursor}));
}

// PDF.js can join multiple paint calls into a single line, including
// justified words and spaces implied by a TJ adjustment. Keep origins in
// text space, then project onto the extracted (possibly rotated) baseline.
// The temporary map is discarded when discovery finishes.
export function trackWordLayout(ops,fontUnits=new Map()) {
  const runs=new Map(),stack=[];
  const identity=[1,0,0,1,0,0];
  let state={size:0,scale:1,word:0,spacing:0,unit:.001,ctm:identity,tm:identity,rise:0,leading:0};
  let line=0,origin=0,x=0,y=0;
  const reset=()=>{ line++;origin=x=y=0; };
  function record(op,args,index) {
    if (op===ops.save || op===ops.paintFormXObjectBegin || op===ops.beginGroup) {
      stack.push({state:{...state},origin,x,y});
      if (op===ops.paintFormXObjectBegin && args?.[0]?.length===6) state.ctm=compose(state.ctm,args[0]);
    } else if (op===ops.restore || op===ops.paintFormXObjectEnd || op===ops.endGroup) {
      const saved=stack.pop();
      if (saved) ({state,origin,x,y}=saved);
      line++;
    } else if (op===ops.transform && args?.length===6) state.ctm=compose(state.ctm,args);
    else if (op===ops.setCharSpacing) state.spacing=args[0];
    else if (op===ops.setTextRise) state.rise=args[0];
    else if (op===ops.setLeading) state.leading=args[0];
    else if (op===ops.setWordSpacing) state.word=args[0];
    else if (op===ops.setFont) { state.size=args[1];state.unit=fontUnits.get(args[0]) || .001; }
    else if (op===ops.setHScale) state.scale=args[0]/100;
    else if (op===ops.beginText) { reset();state.tm=identity; }
    else if (op===ops.setTextMatrix) {
      reset();
      state.tm=args?.[0]?.length===6 ? args[0] : args?.length===6 ? args : identity;
    } else if (op===ops.nextLine) { y-=state.leading;x=origin;line++; }
    else if (op===ops.moveText || op===ops.setLeadingMoveText) {
      if (op===ops.setLeadingMoveText) state.leading=-args[1];
      if (args[1]) {line++;y+=args[1];}
      origin+=args[0];x=origin;
    } else if (op===ops.showText || op===ops.showSpacedText) {
      const glyphs=args?.[0];
      if (!Array.isArray(glyphs) || !(state.size>0)) { reset();return; }
      // TJ numbers are in thousandths of the text size. Glyph widths
      // follow the font matrix (e.g. 2048 units per em for a subset).
      const em=state.size*state.scale,unit=em*state.unit,spacing=state.spacing*state.scale,word=state.word*state.scale;
      const run={line,x,glyphs,unit,adjust:em/1000,spacing,word};
      runs.set(index,run);
      let start=Infinity,end=-Infinity;
      for (const g of glyphs) {
        if (typeof g==="number") { x-=g*run.adjust; continue; }
        if (g.unicode?.trim()) { start=Math.min(start,x);end=Math.max(end,x+g.width*unit); }
        x+=g.width*unit+spacing+(g.isSpace || g.unicode===" " ? word : 0);
      }
      if (end>start && state.scale>0) {
        const [a,b,c,d,e,f]=compose(state.ctm,state.tm),h=y+state.rise;
        const transform=[a*em,b*em,c*state.size,d*state.size,e+a*start+c*h,f+b*start+d*h];
        const width=(end-start)*Math.hypot(a,b);
        if (transform.every(Number.isFinite) && width>0 && Number.isFinite(width)) run.position={transform,width};
      }
    }
  }
  return {runs,record};
}

function alignedSpans(native,tokens,runs) {
  if (!runs || native.textMetrics.length!==1 || !native.textParts.length || native.text.length>8192) return null;
  const spans=[];
  const expected=tokens.map(t=>textKey(t[0]));
  let line,token=0,offset=0,edge=-Infinity;
  for (const part of native.textParts) {
    const run=runs.get(part.index);
    if (!run || line!==undefined && run.line!==line || run.glyphs.length>16384) return null;
    line=run.line;
    let x=run.x,skip=part.runOffset||0,left=textKey(part.text).length;
    for (const g of run.glyphs) {
      if (!left) break;
      if (typeof g==="number") { x-=g*run.adjust;continue; }
      const ink=textKey(g.unicode||""),end=x+g.width*run.unit;
      if (ink && skip>0) {
        skip-=ink.length;
        if (skip<0) return null;
      } else if (ink) {
        if (token>=tokens.length || !(end>=x && end>edge)) return null;
        const span=spans[token] ||= {text:tokens[token][0],start:x};
        span.end=edge=end;
        if (!expected[token].startsWith(ink,offset)) return null;
        offset+=ink.length;
        left-=ink.length;
        if (offset===expected[token].length) { token++;offset=0; }
      }
      x=end+run.spacing+(g.isSpace || g.unicode===" " ? run.word : 0);
    }
    if (left || skip) return null;
  }
  if (token!==tokens.length || !(edge>spans[0].start)) return null;
  const start=spans[0].start,width=edge-start;
  return spans.map(s=>({text:s.text,start:(s.start-start)/width,end:(s.end-start)/width}));
}

export function splitNativeWords(native,layout) {
  if (native.annotation || native.legacyPatchedText || native.legacyRasterText) return [native];
  const tokens = [...native.text.matchAll(/\S+/gu)];
  if (tokens.length < 2) {
    if (native.textParts.some(p=>p.partial)) return [{...native,word:true}];
    return [native];
  }
  const metrics = native.textMetrics;
  const [whole] = metrics;
  if (metrics.length > 1 && tokens.length === metrics.length
      && metrics.every((metric,index)=>textKey(metric.text)===textKey(tokens[index][0]))) {
    return metrics.map(metric => ({
      ...native, text:metric.text, word:true, bounds:metric.bounds, textMetrics:[metric],
      textParts:native.textParts.filter(part=>textKey(part.text)===textKey(metric.text)
        && coverage(part.bounds,metric.bounds)>.45),
    }));
  }
  const source = native.textParts.length === 1 ? native.textParts[0] : null;
  const spans = alignedSpans(native,tokens,layout?.runs) || source?.words;
  const exact = spans?.length === tokens.length
    && spans.every((item,index)=>textKey(item.text)===textKey(tokens[index][0]));
  let position = 0;
  const runs = native.textParts.map(part=>{
    const start=position;
    position+=textKey(part.text).length;
    return {start,end:position,part};
  });
  position=0;
  return tokens.map((token,index)=>{
    const text = token[0];
    const start=position;
    position+=textKey(text).length;
    const from = exact ? spans[index].start : token.index/native.text.length;
    const to = exact ? spans[index].end : (token.index+text.length)/native.text.length;
    const b = native.bounds;
    const bounds = { x:b.x+b.width*from, y:b.y, width:Math.max(.25,b.width*(to-from)), height:b.height };
    const occurrence = source?.occurrence;
    if (!whole || metrics.length !== 1) {
      return { ...native, word:true, text, bounds, textMetrics:[], textParts:[{text,bounds,occurrence}] };
    }
    const baselineStart = whole.baselineStart.map((value,i)=>value+(whole.baselineEnd[i]-value)*from);
    const baselineEnd = whole.baselineStart.map((value,i)=>value+(whole.baselineEnd[i]-value)*to);
    const [x,y] = baselineStart, [right,top] = baselineEnd, height = whole.fontSize;
    const xNormal = -Math.sin(whole.angle)*height, yNormal = Math.cos(whole.angle)*height;
    const xs = [x-.2*xNormal,x+.8*xNormal,right-.2*xNormal,right+.8*xNormal];
    const ys = [y-.2*yNormal,y+.8*yNormal,top-.2*yNormal,top+.8*yNormal];
    Object.assign(bounds, {x:Math.min(...xs),y:Math.min(...ys),
      width:Math.max(.25,Math.max(...xs)-Math.min(...xs)),height:Math.max(.25,Math.max(...ys)-Math.min(...ys))});
    // Keep individual paint geometry when a word consists of separate
    // glyphs. Substituting the same word box on every letter makes repeated
    // characters indistinguishable to the source editor.
    const pieces=runs.filter(run=>run.start<position && run.end>start).map(run=>
      !run.part.partial && run.start>=start && run.end<=position ? run.part : {
        ...run.part, bounds, text:textKey(text).slice(Math.max(0,run.start-start),run.end-start),
      });
    return {
      ...native, word:true, wordLine:whole, text, bounds, textParts:pieces.length ? pieces : [{text,bounds,occurrence}],
      operationIndices:pieces.map(part=>part.index), paintIndex:pieces.at(-1)?.index ?? native.paintIndex,
      textMetrics:[{ ...whole, text, bounds, baselineStart, baselineEnd, width:whole.width*(to-from) }],
    };
  });
}

export function classifyRecognizedWords(words, text, glyphs) {
  const existing = createPageHitIndex(text.map(target => ({ box: target.bounds, target })));
  const graphics = createPageHitIndex(glyphs.map(target => ({ box: target.bounds, target })));
  const claimed = new Set();
  const replaced = new Set();
  const recognized = [];
  for (const word of words) {
    const b = word.bounds;
    const nearby = existing(b).map(item => item.target);
    // Recognition of the rendered sheet must not create another layer over
    // an embedded word, including one split into several metrics.
    if (nearby.some(item=>item.kind==="text" && (item.textMetrics?.length || item.annotation || item.operationIndices?.length)
      && (coverage(item.bounds,b)>.48 || coverage(b,item.bounds)>.55))) continue;
    const known = nearby.filter(item => coverage(item.bounds, b) > .62);
    if (known.some(item => item.operationIndices.length || item.annotation || item.editObjects?.length)) continue;
    const padding = Math.min(1.7, Math.min(b.width, b.height) * .16);
    const frame = { x: b.x - padding, y: b.y - padding, width: b.width + 2 * padding, height: b.height + 2 * padding };
    const parts = graphics(frame).map(item => item.target).filter(item => {
      const shape = item.bounds;
      return !claimed.has(item) && coverage(frame, shape) >= .8
        && shape.width <= frame.width && shape.height <= frame.height;
    });
    for (const part of parts) claimed.add(part);
    const metric = known.find(item => coverage(b, item.bounds) > .64 && textKey(item.text) === textKey(word.text));
    if (metric) replaced.add(metric);
    recognized.push({
      kind: "text", text: metric?.text || word.text, bounds: b,
      textMetrics: metric?.textMetrics || [], textParts: [],
      ocrWord: word, claimedGraphics: parts,
      paintIndex: parts.reduce((top, item) => Math.max(top, item.paintIndex || 0), 0),
      operationIndices: parts.flatMap(item => item.operationIndices),
    });
  }
  return { recognized, remaining: glyphs.filter(item => !claimed.has(item)), replaced };
}
