import { askPdfAction } from "./pdf-action-dialog.mjs";

export function measurement(points,type,unitScale=1) {
  if (type==="distance") return Math.hypot(points[1][0]-points[0][0],points[1][1]-points[0][1])*unitScale;
  if (type==="angle") {
    const [a,b,c]=points, u=[a[0]-b[0],a[1]-b[1]],v=[c[0]-b[0],c[1]-b[1]];
    const length=Math.hypot(...u)*Math.hypot(...v);
    if (!length) throw new Error("Choose three distinct points.");
    return Math.acos(Math.max(-1,Math.min(1,(u[0]*v[0]+u[1]*v[1])/length)))*180/Math.PI;
  }
  let double=0;
  for (const [index,p] of points.entries()) {
    const q=points[(index+1)%points.length];
    double+=p[0]*q[1]-p[1]*q[0];
  }
  if (!Math.abs(double)) throw new Error("Choose a nonzero area.");
  return Math.abs(double)*unitScale*unitScale/2;
}

export function alignedTransform(earlier,later) {
  if (earlier.length<2 || later.length<2) return [1,0,0,1,0,0];
  const [a,b]=earlier,[c,d]=later;
  const u=[b[0]-a[0],b[1]-a[1]],v=[d[0]-c[0],d[1]-c[1]],norm=v[0]*v[0]+v[1]*v[1];
  if (norm<4 || Math.hypot(...u)<2) throw new Error("Pick two distinct points on each revision.");
  const x=(u[0]*v[0]+u[1]*v[1])/norm,y=(u[1]*v[0]-u[0]*v[1])/norm;
  const scale=Math.hypot(x,y);
  if (!(scale>=.2&&scale<=5)) throw new Error("The corresponding points give an unreliable scale.");
  return [x,y,-y,x,a[0]-x*c[0]+y*c[1],a[1]-y*c[0]-x*c[1]];
}

function grayscale(data,index) {
  return (data[index]*.2126+data[index+1]*.7152+data[index+2]*.0722)/255;
}

export function paintRevisionDifference(earlier, later, output) {
  for (let index = 0; index < output.length; index += 4) {
    const before = grayscale(earlier, index);
    const difference = before - grayscale(later, index);
    if (Math.abs(difference) < .13) {
      output[index] = output[index + 1] = output[index + 2] = before * 200 + 55;
    } else if (difference < 0) {
      output[index] = 245;
      output[index + 1] = 235 + difference * 185;
      output[index + 2] = 240;
    } else {
      output[index] = 230 - difference * 210;
      output[index + 1] = 240 - difference * 65;
      output[index + 2] = 250 - difference * 25;
    }
    output[index + 3] = 255;
  }
}

export function symbolPattern(canvas) {
  const size=20;
  const probe=new OffscreenCanvas(size,size),ctx=probe.getContext("2d",{willReadFrequently:true});
  ctx.drawImage(canvas,0,0,size,size);
  const bytes=ctx.getImageData(0,0,size,size).data;
  const values=Float32Array.from({length:size*size},(_,i)=>grayscale(bytes,i*4));
  let ink=0;
  for (const value of values) if (value<.82) ink++;
  if (ink<7 || ink>values.length*.93) throw new Error("Select a small symbol that includes some clear background.");
  return {size,values,ink};
}

export async function symbolMatches(canvas,sample,dimensions,{quarterTurns=false,isCurrent=()=>true,pause=()=>Promise.resolve()}={}) {
  const data=canvas.getContext("2d",{willReadFrequently:true}).getImageData(0,0,canvas.width,canvas.height).data;
  const {size,values}=sample, found=[];
  const turns=quarterTurns ? [0,1,2,3] : [0];
  const onInk=[];
  for(let i=0;i<values.length;i++) if (i%2===0 && values[i]<.85) onInk.push(i);
  for (const turn of turns) {
    const width=Math.round(turn%2?dimensions.height:dimensions.width);
    const height=Math.round(turn%2?dimensions.width:dimensions.height);
    if (width<6 || height<6 || width>canvas.width || height>canvas.height) continue;
    const offsets=[],inkOffsets=[];
    for (let i=0;i<values.length;i++) {
      const col=i%size,row=Math.floor(i/size);
      const [x,y]=turn===0 ? [col,row] : turn===1 ? [size-row-1,col] : turn===2 ? [size-col-1,size-row-1] : [row,size-col-1];
      offsets.push(Math.floor((y+.5)*height/size)*canvas.width+Math.floor((x+.5)*width/size));
    }
    for (const i of onInk.slice(0,30)) inkOffsets.push(offsets[i]);
    const step=Math.max(2,Math.floor(Math.min(width,height)/9));
    const exactScore=(x,y)=>{
      const start=y*canvas.width+x;
      let total=0;
      for (let i=0;i<values.length;i++) total+=Math.abs(values[i]-grayscale(data,(start+offsets[i])*4));
      return total/values.length;
    };
    for (let y=0;y<=canvas.height-height;y+=step) {
      if (!isCurrent()) return [];
      if (y%(step*14)===0) await pause();
      for (let x=0;x<=canvas.width-width;x+=step) {
        const start=y*canvas.width+x;
        let ink=0;
        for (const offset of inkOffsets) if (grayscale(data,(start+offset)*4)<.91) ink++;
        if (ink<inkOffsets.length*.4) continue;
        let error=exactScore(x,y);
        if (error>.15) continue;
        let left=x,top=y;
        for (let dy=-step+1;dy<step;dy++) for (let dx=-step+1;dx<step;dx++) {
          if (x+dx<0 || y+dy<0 || x+dx+width>canvas.width || y+dy+height>canvas.height) continue;
          const score=exactScore(x+dx,y+dy);
          if (score<error) {error=score;left=x+dx;top=y+dy;}
        }
        if (error>.14) continue;
        const old=found.find(item=>Math.abs(item.x-left)<width*.45 && Math.abs(item.y-top)<height*.45);
        if (old) { if (error<old.error) Object.assign(old,{x:left,y:top,width,height,error,turn}); }
        else if (found.length<400) found.push({x:left,y:top,width,height,error,turn});
      }
    }
  }
  return found.sort((a,b)=>a.y-b.y || a.x-b.x);
}

export async function comparePdf(env) {
  const result=await askPdfAction("Compare PDF revisions",[
    {id:"file",label:"Earlier PDF",type:"file",accept:".pdf,application/pdf",required:true},
    {id:"page",label:"Earlier page",type:"number",min:1,step:1,value:env.page,required:true},
  ],{apply:"Compare",note:"The current drawing is the later revision."});
  if (!result || !env.valid()) return;
  if (!result.file.size || result.file.size>128*1024*1024) throw new Error("Choose a PDF up to 128 MiB for comparison.");
  const early=await env.openOther(new Uint8Array(await result.file.arrayBuffer()));
  let older,newer;
  try {
    const number=Number(result.page);
    if (number>early.doc.numPages) throw new Error("The earlier page number is unavailable.");
    [older,newer]=await Promise.all([env.render(await early.doc.getPage(number)),env.renderCurrent()]);
  } finally { await early.destroy(); }
  if (!env.valid()) return;
  const dialog=document.getElementById("pdfCompareDialog");
  const canvas=document.getElementById("pdfCompareCanvas");
  const legend=document.getElementById("pdfCompareLegend");
  const editModes=document.getElementById("pdfEditModes");
  let left=[],right=[],selection=null,mode="overlay",zoom=1,transform=[1,0,0,1,0,0];
  const width=older.width,height=older.height;
  const buffer=new OffscreenCanvas(width,height);
  const bufferContext=buffer.getContext("2d",{willReadFrequently:true});
  const earlier=older.getContext("2d",{willReadFrequently:true}).getImageData(0,0,width,height);
  canvas.width=width;canvas.height=height;
  const output=canvas.getContext("2d");
  function paint() {
    output.fillStyle="#fff";output.fillRect(0,0,width,height);
    if (mode==="earlier") output.drawImage(older,0,0);
    else if (mode==="later") {
      output.save();
      if (!selection) output.transform(...transform);
      output.drawImage(newer,0,0);output.restore();
    } else {
      bufferContext.setTransform(1,0,0,1,0,0);
      bufferContext.fillStyle="#fff";bufferContext.fillRect(0,0,width,height);
      bufferContext.setTransform(...transform);bufferContext.drawImage(newer,0,0);
      const later=bufferContext.getImageData(0,0,width,height),image=output.createImageData(width,height);
      paintRevisionDifference(earlier.data, later.data, image.data);
      output.putImageData(image,0,0);
    }
    if (selection) for (const [x,y] of (selection==="earlier" ? left:right)) {
      output.strokeStyle="#e11d48";output.strokeRect(x-4,y-4,8,8);
    }
    canvas.style.width=`${width*zoom}px`;
    legend.textContent=selection ? `Click ${(selection==="earlier" ? left:right).length ? "the second" : "the first"} matching point on the ${selection} sheet.`
      : mode==="overlay" ? `Earlier only: magenta · Later only: cyan · Scale ${(Math.hypot(transform[0],transform[1])*100).toFixed(2)}%`
        : mode==="earlier" ? "Earlier revision" : "Later revision";
  }
  const events=new AbortController(),listen=(id,fn)=>document.getElementById(id).addEventListener("click",fn,{signal:events.signal});
  for (const value of ["Overlay","Earlier","Later"]) listen("pdfCompare"+value,()=>{mode=value.toLowerCase();selection=null;paint();});
  listen("pdfCompareZoomIn",()=>{zoom=Math.min(3,zoom*1.25);paint();});
  listen("pdfCompareZoomOut",()=>{zoom=Math.max(.35,zoom/1.25);paint();});
  listen("pdfCompareAlign",()=>{left=[];right=[];selection=mode="earlier";paint();});
  listen("pdfCompareReset",()=>{transform=[1,0,0,1,0,0];mode="overlay";selection=null;paint();});
  listen("pdfCompareClose",()=>dialog.close());
  canvas.addEventListener("click",event=>{
    if (!selection) return;
    const bounds=canvas.getBoundingClientRect();
    const point=[(event.clientX-bounds.left)/bounds.width*width,(event.clientY-bounds.top)/bounds.height*height];
    if (selection==="earlier") {
      left.push(point);
      if (left.length===2) selection=mode="later";
    } else {
      right.push(point);
      if (right.length===2) {
        try {transform=alignedTransform(left,right);}
        catch(error) {selection=null;mode="overlay";paint();legend.textContent=error.message;return;}
        selection=null;mode="overlay";
      }
    }
    paint();
  },{signal:events.signal});
  dialog.addEventListener("close",()=>{events.abort();editModes.removeAttribute("aria-disabled");canvas.width=canvas.height=1;},{once:true});
  editModes.setAttribute("aria-disabled","true");
  dialog.showModal();
  paint();
}
