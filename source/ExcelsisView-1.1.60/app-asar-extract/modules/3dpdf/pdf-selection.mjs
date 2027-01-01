const CELL = 96;
const MAX_CELLS = 64;

// The display list's recorded rectangles also include dependencies (e.g.
// the mask that made a shadow). Keep the original paths for pointer tests.
// Only inspect the few candidates near the pointer, never rasterize a page.
const identity = [1,0,0,1,0,0];
export function compose([a,b,c,d,e,f],[g,h,i,j,k,l]) {
  return [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f];
}

export function paintGeometry(ops, list, images) {
  const stack=[], result=new Map();
  let state={matrix:identity,alpha:1,line:1,mask:false}, pending=null;
  for (let i=0;i<list.fnArray.length;i++) {
    const op=list.fnArray[i], args=list.argsArray[i];
    if (op===ops.save || op===ops.beginGroup || op===ops.paintFormXObjectBegin) {
      stack.push(state);
      state={...state};
      if (op===ops.beginGroup && args[0]?.smask) state.mask=true;
      if (op===ops.paintFormXObjectBegin) {
        if (args[0]) state.matrix=compose(state.matrix,args[0]);
        if (args[1]?.length===4) {
          const [x,y,r,t]=args[1],path=new Path2D();
          path.rect(x,y,r-x,t-y);
          state.clip={path,matrix:state.matrix,rule:"nonzero",parent:state.clip};
        }
      }
    } else if (op===ops.restore || op===ops.endGroup || op===ops.paintFormXObjectEnd) {
      state=stack.pop() || state;
    } else if (op===ops.transform) state.matrix=compose(state.matrix,args);
    else if (op===ops.setLineWidth) state.line=args[0];
    else if (op===ops.setGState) {
      for (const [key,value] of args[0] || []) {
        if (key==="ca") state.alpha=value;
        if (key==="LW") state.line=value;
        if (key==="SMask") state.soft=!!value;
        if (key==="BM") state.blend=value!=="source-over";
      }
    } else if (op===ops.clip || op===ops.eoClip) pending=op===ops.eoClip ? "evenodd" : "nonzero";
    else if (op===ops.constructPath || images.has(op)) {
      const method=args?.[0], path=op===ops.constructPath ? args?.[1]?.[0] : null;
      const single=op===ops.paintImageXObject || op===ops.paintInlineImageXObject;
      if (state.mask) result.set(i,{mask:true});
      else if (single || (method!==ops.endPath && path instanceof Path2D)) {
        result.set(i,{matrix:state.matrix,clip:state.clip,path,line:state.line,image:single ? method : null,
          opaque:state.alpha>=.9 && !state.soft && !state.blend,
          rule:[ops.eoFill,ops.eoFillStroke,ops.closeEOFillStroke].includes(method) ? "evenodd" : "nonzero"});
      }
      if (op===ops.constructPath && pending) {
        if (path instanceof Path2D) state.clip={path,rule:pending,matrix:state.matrix,parent:state.clip};
        pending=null;
      }
    } else if (state.mask) result.set(i,{mask:true});
  }
  return result;
}

let pointerContext;
function imageAlpha(ink,entry,u,v) {
  let image=ink.image;
  if (typeof image==="string") {
    const cache=image.startsWith("g_") ? entry?.page.commonObjs : entry?.page.objs;
    image=cache?.has(image) ? cache.get(image) : null;
  }
  if (!image?.width || !image.height) return 255;
  const x=Math.min(image.width-1,Math.floor(u*image.width)),y=Math.min(image.height-1,Math.floor((1-v)*image.height));
  if (image.data?.length===image.width*image.height*4) return image.data[(y*image.width+x)*4+3];
  if (!image.bitmap?.width) return 255;
  if (ink.sample?.x===x && ink.sample.y===y) return ink.sample.alpha;
  // Sample one already decoded pixel. No full-size bitmap copy or GPU scan.
  pointerContext.clearRect(0,0,1,1);
  pointerContext.drawImage(image.bitmap,x,y,1,1,0,0,1,1);
  const alpha=pointerContext.getImageData(0,0,1,1).data[3];
  ink.sample={x,y,alpha};
  return alpha;
}

function onPaint(item,x,y,padding=0,cover=false) {
  if (item.lines) return item.lines.some(([a,b,,d])=>{
    const along=p=>{
      const dx=p[0]-a[0],dy=p[1]-a[1],length=Math.hypot(dx,dy);
      const dot=(x-a[0])*dx+(y-a[1])*dy;
      return length>0 && dot>=-padding*length && dot<=length*(length+padding);
    };
    return along(b) && along(d);
  });
  const ink=item.ink;
  if (!ink) return true;
  pointerContext ??= document.createElement("canvas").getContext("2d",{willReadFrequently:true});
  let [px,py]=item.viewport.convertToPdfPoint(x,y);
  const obj=item.target;
  if (obj.activated && obj.originBounds) {
    const b=obj.bounds, original=ink.current ? b : obj.originBounds;
    const dx=px-b.x-b.width/2,dy=py-b.y-b.height/2;
    const angle=obj.graphicAngle || 0,c=Math.cos(angle),s=Math.sin(angle);
    const u=.5+(dx*c+dy*s)*(obj.flipX ? -1 : 1)/b.width;
    const v=.5+(dy*c-dx*s)*(obj.flipY ? -1 : 1)/b.height;
    const clip=obj.clip;
    if (clip && (u<clip[0] || u>clip[0]+clip[2] || v<clip[1] || v>clip[1]+clip[3])) return false;
    px=original.x+original.width*u;
    py=original.y+original.height*v;
  }
  for (let shape=ink;shape;shape=shape===ink ? ink.clip : shape.parent) {
    const [a,b,c,d,e,f]=shape.matrix, det=a*d-b*c;
    if (!Number.isFinite(det) || Math.abs(det)<1e-12) return false;
    const u=((px-e)*d-(py-f)*c)/det, v=((py-f)*a-(px-e)*b)/det;
    if (!shape.path) {
      if (u<0 || v<0 || u>1 || v>1) return false;
      if (imageAlpha(ink,obj.entry,u,v)<(cover ? 230 : 12)) return false;
    } else if (shape===ink && item.target.filled===false) {
      const scale=Math.sqrt(Math.abs(det))*item.viewport.scale;
      pointerContext.lineWidth=Math.max(ink.line,1/scale)+2*padding/scale;
      if (!pointerContext.isPointInStroke(shape.path,u,v)) return false;
    } else if (!pointerContext.isPointInPath(shape.path,u,v,shape.rule)) return false;
  }
  return true;
}

export function overlapsBox(first, second, padding = 0) {
  return first.x + first.width + padding > second.x && second.x + second.width + padding > first.x
    && first.y + first.height + padding > second.y && second.y + second.height + padding > first.y;
}

export function containsPoint(box, x, y, padding = 0) {
  return x >= box.x - padding && y >= box.y - padding
    && x <= box.x + box.width + padding && y <= box.y + box.height + padding;
}

export function pointDistance(box, x, y) {
  return Math.hypot(Math.max(box.x - x, 0, x - box.x - box.width),
    Math.max(box.y - y, 0, y - box.y - box.height));
}

export function viewBounds(viewport, box) {
  const [x0,y0]=viewport.convertToViewportPoint(box.x,box.y);
  const [x1,y1]=viewport.convertToViewportPoint(box.x+box.width,box.y+box.height);
  return { x:Math.min(x0,x1), y:Math.min(y0,y1), width:Math.max(1,Math.abs(x1-x0)), height:Math.max(1,Math.abs(y1-y0)) };
}

export function createPageHitIndex(items) {
  const grid = new Map(), large = [];
  function visit(box, callback) {
    const x0 = Math.floor(box.x / CELL), x1 = Math.floor((box.x + box.width) / CELL);
    const y0 = Math.floor(box.y / CELL), y1 = Math.floor((box.y + box.height) / CELL);
    if ((x1-x0+1)*(y1-y0+1) > MAX_CELLS) return false;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) callback(`${x}:${y}`);
    return true;
  }
  for (const item of items) {
    if (!visit(item.box, key => {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(item);
    })) large.push(item);
  }
  return box => {
    const candidates = new Set(large);
    const local = visit(box, key => { for (const item of grid.get(key) || []) candidates.add(item); });
    return (local ? [...candidates] : items).filter(item => overlapsBox(item.box, box, 0.1));
  };
}

function crosses(first, second) {
  if (!overlapsBox(first.box, second.box)) return false;
  // Two words cut from one Tj/TJ have one paint order. Side bearings
  // and a large italic slant can overlap without there being a layer.
  if (first.target.kind==="text" && second.target.kind==="text" && !first.target.activated && !second.target.activated) {
    const a=first.target.native || first.target,b=second.target.native || second.target;
    if (a.operationIndices?.length===1 && b.operationIndices?.length===1
      && a.operationIndices[0]===b.operationIndices[0]) return false;
  }
  if (second.target.pageBackdrop && second.rank<first.rank) return false;
  const a=first.box,b=second.box;
  // Font ascent/descent and stroke padding often touch on adjacent lines.
  // Require real overlap before presenting them as stacked objects.
  if (first.target.kind==="text" || second.target.kind==="text") {
    const w=Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
    const h=Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y);
    if (w<Math.min(a.width,b.width)*.16 || h<Math.min(a.height,b.height)*.2) return false;
  }
  const containsRasterWord = (image,word) => {
    const source=word.target.native || word.target;
    if (!source.ocrWord || source.claimedGraphics?.length || image.target.kind!=="image"
      || image.target.source==="added") return false;
    const b=word.box, a=image.box;
    return b.x>=a.x-1 && b.y>=a.y-1 && b.x+b.width<=a.x+a.width+1 && b.y+b.height<=a.y+a.height+1;
  };
  if (containsRasterWord(first,second) || containsRasterWord(second,first)) return false;
  const enclosedByHollow = (outer, inner) => {
    const { box, target } = outer;
    if (target.filled !== false || !["shape","graphic"].includes(target.kind)) return false;
    const inset = Math.min(7, box.width/4, box.height/4);
    return inner.box.x > box.x+inset && inner.box.y > box.y+inset
      && inner.box.x+inner.box.width < box.x+box.width-inset
      && inner.box.y+inner.box.height < box.y+box.height-inset;
  };
  return !enclosedByHollow(first,second) && !enclosedByHollow(second,first);
}

export function hoveredItems(candidates, x, y, mode, radius = 40) {
  const relevant = item => (item.target.kind === "text") === (mode === "text");
  let nearby = candidates.filter(item => {
    const b=item.box;
    if (item.target.pageBackdrop && Math.min(x-b.x,b.x+b.width-x,y-b.y,b.y+b.height-y)>10) return false;
    return pointDistance(b,x,y) <= radius;
  });
  if (!nearby.some(relevant)) return [];
  // On dense plots narrow the hover radius to the closest strokes. A
  // rectangle selection uses the full set of enclosed items separately.
  if (nearby.length>128) {
    const distance=item=>pointDistance(item.box,x,y);
    const nearest=nearby.filter(relevant).sort((a,b)=>distance(a)-distance(b));
    const limit=Math.min(radius, Math.max(2,distance(nearest[11] || nearest.at(-1))));
    nearby=nearby.filter(item=>distance(item)<=limit)
      .sort((a,b)=>distance(a)-distance(b) || Number(relevant(b))-Number(relevant(a)) || b.rank-a.rank).slice(0,128);
  }
  nearby.sort((a,b) => b.rank - a.rank);
  const stack=new Set(), obscured=new Set();
  for (let i=0;i<nearby.length;i++) {
    const top=nearby[i];
    for (let j=i+1;j<nearby.length;j++) {
      const lower=nearby[j];
      if ((!relevant(top) && !relevant(lower)) || !crosses(top,lower)) continue;
      stack.add(top);stack.add(lower);
      if (top.rank>lower.rank && !["text","link"].includes(top.target.kind)
        && top.target.filled!==false && (top.target.opacity??1)>=.9) {
        const a=top.box,b=lower.box;
        const width=Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
        const height=Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y);
        if (width*height<b.width*b.height*.65 || top.ink?.opaque===false || obscured.has(lower)) continue;
        const here=containsPoint(b,x,y);
        const px=here ? x : b.x+b.width/2, py=here ? y : b.y+b.height/2;
        if (containsPoint(a,px,py) && onPaint(top,px,py,0,true)) obscured.add(lower);
      }
    }
  }
  const ranks=new Map(nearby.filter(item=>stack.has(item)).map((item,i)=>[item,i+1]));
  return nearby.filter(relevant).map(item => {
    const rank=ranks.get(item) || 0;
    const fromVisibleOcr = !!(item.target.ocrWord || item.target.native?.ocrWord);
    const covered = item.target.covered === true || !fromVisibleOcr && obscured.has(item);
    return { ...item, rank, covered };
  });
}

function touches(item,x,y,padding) {
    if (!containsPoint(item.box,x,y,padding) || !onPaint(item,x,y,padding)) return false;
    const { target, box } = item;
    if (item.ink || target.kind !== "shape" || target.filled || target.shape === "line") return true;
    const nx = Math.abs((x-box.x) / box.width * 2 - 1), ny = Math.abs((y-box.y) / box.height * 2 - 1);
    if (["ellipse","circle"].includes(target.shape)) return Math.abs(Math.hypot(nx,ny)-1) < .16;
    if (target.shape === "rectangle") return Math.max(nx,ny) > .87;
    return true;
}

export function layersAt(items,x,y) {
  return items.filter(item=>item.rank && touches(item,x,y,2));
}

export function hitAt(items, x, y) {
  const hit = padding => items.find(item=>!item.covered && touches(item,x,y,padding));
  return hit(0) || hit(3) || null;
}

// Ordinary text hover, click and right-click share one target. Nearby
// words on a line are not a layer stack. Retain the paint order of a
// genuine stack, including the intervening artwork covering a label.
export function wordAtPointer(candidates,x,y,radius=3) {
  const touching=candidates.filter(item=>item.target.kind==="text" && touches(item,x,y,radius));
  if (!touching.length) return [];
  const distance=item=>touches(item,x,y,0) ? 0 : pointDistance(item.box,x,y)+.01;
  touching.sort((a,b)=>distance(a)-distance(b) || b.rank-a.rank);
  const anchor=touching[0];
  const words=new Set(touching.filter(item=>item===anchor || crosses(item,anchor)
    && (touches(item,x,y,0) || !touches(anchor,x,y,0))));
  const stack=hoveredItems(candidates.filter(item=>item.target.kind!=="text" || words.has(item)),
    x,y,"text",radius*Math.SQRT2);
  if (stack.length===1 && !stack[0].covered) stack[0].rank=0;
  return stack;
}

export function placeLayerBadges(items, pageWidth, pageHeight, visible = {}) {
  const occupied=[];
  const {left=0,top=0,right=pageWidth,bottom=pageHeight,pointer}=visible;
  const limit=(v,min,max)=>Math.max(min,Math.min(v,max));
  return items.filter(item=>item.rank).map(item=>{
    const size=item.rank>99 ? 22 : 17, step=size+3;
    if (right-left<size+2 || bottom-top<size+2) return {item,bounds:null};
    const b=item.box, l=limit(b.x,left,right),r=limit(b.x+b.width,left,right);
    const t=limit(b.y,top,bottom),d=limit(b.y+b.height,top,bottom);
    let bounds=null,anchor=null,best=Infinity;
    // Keep an individual tab on each outline. Prefer a free edge to
    // displacing a tab, and keep the hit point and resize grips accessible.
    function consider(x,y,preference) {
      x=limit(Math.round(x),left+1,right-size-1);
      y=limit(Math.round(y),top+1,bottom-size-1);
      if (pointer && pointer.x>=x-5 && pointer.x<=x+size+5 && pointer.y>=y-5 && pointer.y<=y+size+5) return;
      if (occupied.some(a=>x<a.x+a.width+3 && x+size+3>a.x && y<a.y+a.height+3 && y+size+3>a.y)) return;
      const cx=x+size/2,cy=y+size/2;
      const ax=limit(cx,l,r),ay=limit(cy,t,d);
      const distance=Math.hypot(ax-cx,ay-cy);
      let score=distance+preference;
      if (score>=best) return;
      for (const other of items) {
        const q=other.box;
        // A small box nested inside a larger one needs its own edge.
        if (other!==item && q.x<=l && q.y<=t && q.x+q.width>=r && q.y+q.height>=d) continue;
        const w=Math.min(q.x+q.width,x+size)-Math.max(q.x,x);
        const h=Math.min(q.y+q.height,y+size)-Math.max(q.y,y);
        if (w>0 && h>0) score+=(other===item ? 100 : 18)*w*h/(size*size);
        if (score>=best) return;
      }
      bounds={x,y,width:size,height:size};
      // A short leader connects displaced tabs to their own nearest edge.
      const edges=[{x:l,y:ay},{x:r,y:ay},{x:ax,y:t},{x:ax,y:d}];
      anchor=edges.reduce((a,b)=>Math.hypot(a.x-cx,a.y-cy)<=Math.hypot(b.x-cx,b.y-cy)?a:b);
      best=score;
    }
    const startX=limit(r-size,l,r),endX=limit(l,l,r);
    const startY=limit(d-size,t,d);
    for (let ring=0;ring<=7;ring++) {
      const gap=(visible.selected===item.target && item.target ? 7 : 2)+ring*step;
      if (best<=gap+size/2) break;
      const above=t-size-gap,below=d+gap,before=l-size-gap,after=r+gap;
      consider(after,t,0);consider(startX,above,.25);
      consider(endX,above,.5);consider(startX,below,.75);
      consider(before,t,1);consider(endX,below,1.25);
      consider(after,startY,1.5);consider(before,startY,1.75);
      // Walk along an edge before expanding outwards on a dense stack.
      if (best<=gap+size/2+.5) break;
      for (let k=1;k<=Math.min(14,Math.ceil((r-l)/step)+ring);k++) {
        const x=startX-k*step;
        consider(x,above,2);consider(x,below,2);
      }
      for (let k=1;k<=Math.min(14,Math.ceil((d-t)/step)+ring);k++) {
        const y=t+k*step;
        consider(before,y,2);consider(after,y,2);
      }
      for (let k=1;k<=ring+1;k++) {
        consider(startX+k*step,above,3);consider(startX+k*step,below,3);
        consider(before,t-k*step,3);consider(after,t-k*step,3);
      }
    }
    if (bounds) occupied.push(bounds);
    return {item,bounds,anchor};
  });
}

export function snapMove(box, neighbors, scale) {
  const threshold = 6 / Math.max(0.01,scale);
  const result = {};
  for (const [axis,size] of [["x","width"],["y","height"]]) {
    let best = threshold;
    for (const other of neighbors) {
      for (const a of [0,.5,1]) for (const b of [0,.5,1]) {
        const part = other[axis]+other[size]*b;
        const delta = part-box[axis]-box[size]*a;
        if (Math.abs(delta) > best) continue;
        best = Math.abs(delta);
        result[axis] = { delta, guide:part,basis:a };
      }
    }
  }
  return result;
}
