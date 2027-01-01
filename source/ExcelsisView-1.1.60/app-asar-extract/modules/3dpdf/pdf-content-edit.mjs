// Independently authored, bounded PDF text-stream editing (AGPL-3.0-or-later).
// Removes glyph strings, preserving cursor advance and all nontext operators.
const LIMIT = 32 * 1024 * 1024;
const identity = () => [1,0,0,1,0,0];
const multiply = (a,b) => [a[0]*b[0]+a[2]*b[1],a[1]*b[0]+a[3]*b[1],a[0]*b[2]+a[2]*b[3],a[1]*b[2]+a[3]*b[3],a[0]*b[4]+a[2]*b[5]+a[4],a[1]*b[4]+a[3]*b[5]+a[5]];
// PDF real numbers use decimal notation. An exponent in a tiny inverse
// translation would become a new operator and invalidate the following cm.
export function pdfNumber(n) {
  if (!Number.isFinite(n) || Math.abs(n)>=1e21) throw Error("Invalid PDF coordinate.");
  if (Math.abs(n)<5e-14) return "0";
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(13).replace(/0+$/,"").replace(/\.$/,"");
}
const number=pdfNumber;
const fontKey = name => String(name||'').replace(/^\//,'').toLowerCase();

// Different Type 3 resources may share one FontName while using the
// same byte for different letters. Select by their character encoding.
export function type3EncodingKey(differences) {
  return JSON.stringify(Array.from({length:256},(_,i)=>differences?.[i] || null));
}

export function fontResolver(dictionary,fonts,{PDFDict,PDFName,PDFArray,PDFNumber}) {
  const cache=new Map(),name=PDFName.of;
  return key=>{
    if (cache.has(key)) return cache.get(key);
    const font=dictionary?.lookupMaybe(name(key),PDFDict);
    const base=font?.lookupMaybe(name("BaseFont"),PDFName) ||
      font?.lookupMaybe(name("FontDescriptor"),PDFDict)?.lookupMaybe(name("FontName"),PDFName);
    let record=fonts?.get(fontKey(base?.decodeText()));
    if (record?.encodings) {
      const variants=record.encodings;
      const encoding=font.get(name("Encoding"));
      const enc=encoding && font.context.lookup(encoding);
      const diff=enc instanceof PDFDict && enc.lookupMaybe(name("Differences"),PDFArray);
      const codes=[];
      let code=0;
      if (diff && diff.size()<=512) {
        for (const value of diff.asArray()) {
          if (value instanceof PDFNumber) code=value.asNumber();
          else if (value instanceof PDFName && Number.isInteger(code) && code>=0 && code<256) codes[code++]=value.decodeText();
        }
      }
      record=variants.get(type3EncodingKey(codes));
      if (!record && variants.size===1) record=variants.values().next().value;
    }
    cache.set(key,record);
    return record;
  };
}
function latin(bytes) {
  let result='';for(let i=0;i<bytes.length;i+=8192)result+=String.fromCharCode(...bytes.subarray(i,i+8192));return result;
}
export function tokens(source) {
  let i=0;
  const space = c => /[\0\t\n\f\r ]/.test(c||'');
  function skip(){while(i<source.length){if(space(source[i]))i++;else if(source[i]==='%'){while(i<source.length&&!/[\r\n]/.test(source[i]))i++;}else break;}}
  function read(depthLimit = 0){
    if(depthLimit>32)throw Error('PDF operand nesting is too deep.');
    skip();if(i>=source.length)return null;
    const start=i,c=source[i++];
    if(c==='('){
      const bytes=[];let depth=1;
      while(i<source.length&&depth){let ch=source[i++];
        if(ch==='\\'){
          ch=source[i++];if(ch==='\r'||ch==='\n'){if(ch==='\r'&&source[i]==='\n')i++;continue;}
          if(/[0-7]/.test(ch||'')){let octal=ch;for(let k=0;k<2&&/[0-7]/.test(source[i]||'');k++)octal+=source[i++];bytes.push(parseInt(octal,8)&255);}
          else bytes.push(({n:10,r:13,t:9,b:8,f:12})[ch]??ch?.charCodeAt(0)??0);
        }else if(ch==='('){depth++;bytes.push(40);}else if(ch===')'){if(--depth)bytes.push(41);}else bytes.push(ch.charCodeAt(0));
      }
      if(depth)throw Error('Unclosed PDF string');return {kind:'bytes',value:bytes,start,end:i};
    }
    if(c==='<'&&source[i]!=='<'){
      const end=source.indexOf('>',i);if(end<0)throw Error('Unclosed PDF hex string');
      let hex=source.slice(i,end).replace(/\s/g,'');if(!/^[0-9a-f]*$/i.test(hex))throw Error('Invalid PDF hex string');if(hex.length%2)hex+='0';
      const bytes=[];for(let n=0;n<hex.length;n+=2)bytes.push(parseInt(hex.slice(n,n+2),16));i=end+1;return {kind:'bytes',value:bytes,start,end:i};
    }
    if(c==='['){const values=[];while(true){skip();if(source[i]===']'){i++;break;}const item=read(depthLimit+1);if(!item)throw Error('Unclosed PDF array');values.push(item);}return {kind:'array',value:values,start,end:i};}
    if(c==='<'&&source[i]==='<'){
      i++;let depth=1;while(i<source.length&&depth){skip();if(source.slice(i,i+2)==='>>'){i+=2;depth--;}else if(source.slice(i,i+2)==='<<'){i+=2;depth++;}else read(depthLimit+1);}
      if(depth)throw Error('Unclosed PDF dictionary');return {kind:'other',start,end:i};
    }
    if(c==='/'){while(i<source.length&&!space(source[i])&&!/[()[\]<>/%]/.test(source[i]))i++;return {kind:'name',value:source.slice(start+1,i).replace(/#([0-9a-f]{2})/gi,(_,h)=>String.fromCharCode(parseInt(h,16))),start,end:i};}
    while(i<source.length&&!space(source[i])&&!/[()[\]<>/%]/.test(source[i]))i++;
    if(i===start+1&&/[()[\]<>]/.test(c))throw Error('Invalid PDF delimiter');
    const word=source.slice(start,i);return {kind:/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)?'number':'word',value:/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)?Number(word):word,start,end:i};
  }
  const result=[];
  for(let token;(token=read());) {
    if(token.kind==='word'&&token.value==='BI')throw Error('Inline-image PDF streams cannot be edited individually.');
    if(result.length>=600000)throw Error('The PDF stream contains too many editing operands.');
    result.push(token);
  }
  return result;
}
const overlap = (a,b) => Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
export function rewriteTextStream(bytes, {fonts,resolveFont,regions=[],ctm=identity(),form,visitText,visitOperator}={}) {
  if(bytes.length>LIMIT)throw Error('The PDF content stream is too large to edit safely.');
  const source=latin(bytes),changes=[],stack=[];let operands=[],state={ctm,tm:identity(),lm:identity(),font:null,size:0,spacing:0,wordSpacing:0,hscale:1,leading:0,rise:0};
  let removed=0,unknown=0,operatorIndex=0,renderMode=0;
  const moveLine=(x,y)=>{state.lm=multiply(state.lm,[1,0,0,1,x,y]);state.tm=[...state.lm];};
  for(const token of tokens(source)){
    if(token.kind!=='word'){operands.push(token);continue;}
    const op=token.value,v=operands.map(t=>t.value),start=operands[0]?.start??token.start;
    if(op==='BI')throw Error('Inline-image PDF streams need area whiteout instead of native text removal.');
    if(op==='q')stack.push({...state,ctm:[...state.ctm],tm:[...state.tm],lm:[...state.lm],renderMode});
    else if(op==='Q'){if(stack.length){state=stack.pop();renderMode=state.renderMode;}}
    else if(op==='cm'&&v.length===6)state.ctm=multiply(state.ctm,v);
    else if(op==='Tr')renderMode=v[0];
    else if(op==='BT'){state.tm=identity();state.lm=identity();}
    else if(op==='Tf'){state.font=resolveFont?.(v[0]);state.size=v[1];}
    else if(op==='Tc')state.spacing=v[0];else if(op==='Tw')state.wordSpacing=v[0];
    else if(op==='Tz')state.hscale=v[0]/100;else if(op==='TL')state.leading=v[0];else if(op==='Ts')state.rise=v[0];
    else if(op==='Tm'&&v.length===6){state.tm=[...v];state.lm=[...v];}
    else if(op==='Td'||op==='TD'){if(op==='TD')state.leading=-v[1];moveLine(v[0],v[1]);}
    else if(op==='T*')moveLine(0,-state.leading);
    else if(op==='Do'&&form){const name=form(v[0],state.ctm,operatorIndex);if(name)changes.push({start,end:token.end,text:`/${name} Do`});}
    else if(['Tj','TJ',"'",'"'].includes(op)){
      if(op==="'"||op==='"')moveLine(0,-state.leading);
      if(op==='"'){state.wordSpacing=v[0];state.spacing=v[1];}
      const items=op==='TJ'?operands[0]?.value:[operands.at(-1)];
      const font=state.font?.glyphs ? state.font : fonts?.get(fontKey(state.font));let advance=0,valid=!!font&&!font.vertical,decoded='';
      const cells = [];
      for(const item of items||[]){
        if(item.kind==='number'){
          const end=advance-item.value/1000*state.size*state.hscale;
          cells.push({ operand:number(item.value), start:advance, end, text:"" });
          advance=end;
          continue;
        }
        if(item.kind!=='bytes'){valid=false;continue;}
        const count=font?.composite?2:1;
        if(item.value.length%count)valid=false;
        for(let i=0;i<item.value.length;i+=count){const code=count===2?item.value[i]*256+item.value[i+1]:item.value[i],glyph=font?.glyphs.get(code);
          if(!glyph){valid=false;continue;}decoded+=glyph.unicode||'';
          const end=advance+(glyph.width/1000*state.size+state.spacing+(glyph.isSpace?state.wordSpacing:0))*state.hscale;
          const hex=item.value.slice(i,i+count).map(value=>value.toString(16).padStart(2,"0")).join("");
          cells.push({ operand:`<${hex}>`, start:advance, end, text:glyph.unicode || "", space:!!glyph.isSpace });
          advance=end;
        }
      }
      const matrix=multiply(state.ctm,state.tm),x=matrix[4]+matrix[2]*state.rise,y=matrix[5]+matrix[3]*state.rise;
      const height=Math.hypot(matrix[2],matrix[3])*state.size;
      function glyphBounds(parts) {
        let low=Infinity, high=-Infinity;
        for(const cell of parts) {
          if (!cell.text.trim()) continue;
          low=Math.min(low,cell.start,cell.end);
          high=Math.max(high,cell.start,cell.end);
        }
        if (!Number.isFinite(low)) {low=0;high=advance;}
        const offsets=[low,high].flatMap(d=>[-.25,.95].map(h=>[
          x+matrix[0]*d+matrix[2]*state.size*h,y+matrix[1]*d+matrix[3]*state.size*h,
        ]));
        const xs=offsets.map(p=>p[0]),ys=offsets.map(p=>p[1]),pad=height*.08;
        return {x:Math.min(...xs)-pad,y:Math.min(...ys)-pad,
          width:Math.max(...xs)-Math.min(...xs)+pad*2,height:Math.max(...ys)-Math.min(...ys)+pad*2};
      }
      const box=glyphBounds(cells);
      const hit=decoded.trim()&&regions.some(region=>overlap(box,region)>Math.min(box.width*box.height,region.width*region.height)*.45);
      const show = valid && state.size > 0 && state.hscale && decoded.trim();
      let replacement;
      if (show) {
        const skip = distance => `[${number(-distance / (state.size * state.hscale) * 1000)}] TJ`;
        const prefix = op === '"' ? `${number(state.wordSpacing)} Tw\n${number(state.spacing)} Tc\nT*\n` : op === "'" ? "T*\n" : "";
        const textMatrix = [...state.tm], lineMatrix = [...state.lm], transform = [...state.ctm];
        const deltaX = textMatrix[4] - lineMatrix[4], deltaY = textMatrix[5] - lineMatrix[5];
        const axisLength = state.lm[0] ** 2 + state.lm[1] ** 2;
        const lineAdvance = axisLength ? (deltaX * state.lm[0] + deltaY * state.lm[1]) / axisLength : 0;
        const resumeAt = distance => `${lineMatrix.map(number).join(" ")} Tm\n${skip(lineAdvance + distance)}`;
        const original = group => `[${group.map(cell=>cell.operand).join(" ")}] TJ`;
        function moved(group, dx, dy, scale=1) {
          const [a,b,c,d,e,f] = transform, determinant = a*d-b*c;
          if (Math.abs(determinant) < 1e-10) throw new Error("The PDF text has an invalid transform.");
          const target = multiply(textMatrix,[1,0,0,1,group[0].start,0]);
          // Map this run to page coordinates, scale it about the fixed
          // corner, then return to the local CTM. Keep the encoded glyphs.
          if (scale!==1) {
            if (!Number.isFinite(scale) || scale<=0) throw new Error("Invalid text scale.");
            dx+=(scale-1)*(a*target[4]+c*target[5]+e);
            dy+=(scale-1)*(b*target[4]+d*target[5]+f);
            for(let i=0;i<4;i++)target[i]*=scale;
          }
          target[4] += (d*dx-c*dy)/determinant;
          target[5] += (a*dy-b*dx)/determinant;
          return `${target.map(number).join(" ")} Tm\n${original(group)}\n${resumeAt(group.at(-1).end)}`;
        }
        const groups = [];
        for (const cell of cells) {
          const delimiter = cell.space || (!!cell.text && !cell.text.trim());
          if (!groups.length || groups.at(-1).delimiter !== delimiter) groups.push({ delimiter, cells:[] });
          groups.at(-1).cells.push(cell);
        }
        const pieces = groups.map(group => {
          const parts = group.cells;
          const offset = parts[0].start, end = parts.at(-1).end;
          return {
            text:parts.map(cell=>cell.text).join("").trim(),
            bounds:glyphBounds(parts),
            original:original(parts), skip:skip(end-offset), resume:resumeAt(end),
            move:(dx,dy,scale)=>moved(parts,dx,dy,scale),
          };
        });
        replacement = visitText?.({
          index: operatorIndex, bounds: box, text: decoded.trim(), ctm: [...state.ctm],
          x, y, advance, renderMode, prefix, pieces, skip: `${prefix}${skip(advance)}`, resume:resumeAt(advance),
          move:(dx,dy,scale)=>prefix+moved(cells,dx,dy,scale),
        });
      }
      if (typeof replacement === "string") {
        changes.push({start,end:token.end,text:replacement});
      } else if(hit&&valid&&state.size>0&&state.hscale){
        const shift=-advance/(state.size*state.hscale)*1000;
        const prefix=op==='"'?`${number(state.wordSpacing)} Tw\n${number(state.spacing)} Tc\nT*\n`:op==="'"?'T*\n':'';
        changes.push({start,end:token.end,text:`${prefix}[${number(shift)}] TJ`});removed++;
      }else if(hit&&!valid)unknown++;
      if(valid)state.tm=multiply(state.tm,[1,0,0,1,advance,0]);
    }
    const replacements = visitOperator?.({ op, operands, start, end: token.end, ctm: state.ctm, index: operatorIndex, source });
    if (replacements?.length) changes.push(...replacements);
    operands=[];
    operatorIndex++;
  }
  if (!changes.length) return { bytes, removed, unknown, changed: false };
  let result=source;for(const change of changes.sort((a,b)=>b.start-a.start))result=result.slice(0,change.start)+change.text+result.slice(change.end);
  return {bytes:Uint8Array.from(result,c=>c.charCodeAt(0)),removed,unknown,changed:changes.length>0};
}

export function removePageText(page,regions,sourceFonts,runtime) {
  if(!regions.length)return {removed:0};
  const {PDFName,PDFDict,PDFArray,PDFRawStream,decodePDFRawStream}=runtime;
  const context=page.doc.context,name=PDFName.of;
  const resources=page.node.Resources();
  let removed=0,unknown=0,visited=0;
  function process(stream,resource,ctm,depth){
    if(depth>16||++visited>4096)throw Error('PDF form nesting is too complex to edit safely.');
    if(!(stream instanceof PDFRawStream))throw Error('Unsupported PDF text content stream.');
    const fontDictionary=resource?.lookupMaybe(name('Font'),PDFDict),xobjects=resource?.lookupMaybe(name('XObject'),PDFDict);
    let editedResources=null,editedXobjects=null;
    const result=rewriteTextStream(decodePDFRawStream(stream).decode(),{fonts:sourceFonts,regions,ctm,
      resolveFont:fontResolver(fontDictionary,sourceFonts,runtime),
      form:(key,matrix)=>{
        const child=xobjects?.lookupMaybe(name(key),PDFRawStream);if(child?.dict.lookupMaybe(name('Subtype'),PDFName)?.decodeText()!=='Form')return null;
        const formMatrix=child.dict.lookupMaybe(name('Matrix'),PDFArray)?.asArray().map(n=>context.lookup(n).asNumber())||identity();
        const childResources=child.dict.lookupMaybe(name('Resources'),PDFDict)||resource;
        const rewritten=process(child,childResources,multiply(matrix,formMatrix),depth+1);if(!rewritten.changed)return null;
        if(!editedResources){editedResources=resource.clone(context);editedXobjects=xobjects.clone(context);editedResources.set(name('XObject'),editedXobjects);}
        let newKey=`ExcelsisTextEdit${visited}`;while(editedXobjects.has(name(newKey)))newKey+='_';
        editedXobjects.set(name(newKey),context.register(rewritten.stream));return newKey;
      }});
    removed+=result.removed;unknown+=result.unknown;
    if(!result.changed&&!editedResources)return {changed:false,stream};
    const entries={};for(const [key,value]of stream.dict.entries()){const text=key.decodeText();if(!['Filter','DecodeParms','Length'].includes(text))entries[text]=value;}
    if(editedResources)entries.Resources=editedResources;
    return {changed:true,stream:context.flateStream(result.bytes,entries),resources:editedResources};
  }
  const contents=page.node.Contents();const refs=contents instanceof PDFArray?contents.asArray():contents?[page.node.get(name('Contents'))]:[];
  // Contents arrays are one continuous PDF program: state can cross stream
  // boundaries. Do not reset fonts/matrices between those streams.
  const chunks=refs.map(ref=>{const stream=context.lookup(ref);if(!(stream instanceof PDFRawStream))throw Error('Unsupported PDF content stream.');return decodePDFRawStream(stream).decode();});
  const length=chunks.reduce((n,c)=>n+c.length+1,0);if(length>LIMIT)throw Error('This page is too complex to edit safely.');
  const combined=new Uint8Array(length);let offset=0;for(const chunk of chunks){combined.set(chunk,offset);offset+=chunk.length;combined[offset++]=10;}
  const rewritten=process(context.flateStream(combined),resources,identity(),0);
  if(unknown)throw Error('Some original text could not be removed safely. Use Whiteout for a visual cover instead; the original file has not changed.');
  if(!removed)throw Error('The original text could not be located for replacement. The original file has not changed.');
  page.node.set(name('Contents'),context.obj([context.register(rewritten.stream)]));if(rewritten.resources)page.node.set(name('Resources'),rewritten.resources);
  return {removed};
}
