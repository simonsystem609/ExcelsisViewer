const RGB = /^#[0-9a-f]{6}$/i;
export const shapeNames = new Set(["path","line","rectangle","ellipse","circle","triangle","arrow","callout","cloud","highlight","stamp"]);
export const isReview = shape => ["arrow","callout","cloud","highlight","stamp"].includes(shape);

export function pathForShape(shape, width, height, lineWidth, reverse = false, vector = null) {
  if (shape==="path" && vector) return vector.map(([op,...coords])=>[op,...coords.map((value,i)=>value*(i%2?height:width))]);
  const x = Math.min(width/3, lineWidth/2);
  const y = Math.min(height/3, lineWidth/2);
  const right = width - x, bottom = height - y;
  const cx = width/2, cy = height/2;
  if (shape === "ellipse" || shape === "circle") {
    const rx = (right-x)/2, ry = (bottom-y)/2;
    const k = .552284749831;
    return [
      ["M",right,cy],["C",right,cy+ry*k,cx+rx*k,bottom,cx,bottom],
      ["C",cx-rx*k,bottom,x,cy+ry*k,x,cy],["C",x,cy-ry*k,cx-rx*k,y,cx,y],
      ["C",cx+rx*k,y,right,cy-ry*k,right,cy],["Z"],
    ];
  }
  if (shape === "triangle") return [["M",cx,y],["L",right,bottom],["L",x,bottom],["Z"]];
  if (shape === "line" || shape === "arrow") {
    const start = [x,reverse ? y : bottom], end = [right,reverse ? bottom : y];
    if (shape === "line") return [["M",...start],["L",...end]];
    const angle = Math.atan2(end[1]-start[1],end[0]-start[0]);
    const size = Math.min(20,Math.max(lineWidth*4,5),Math.hypot(width,height)*.5);
    const tip = turn => [end[0]-size*Math.cos(angle+turn),end[1]-size*Math.sin(angle+turn)];
    return [["M",...start],["L",...end],["M",...tip(Math.PI/6)],["L",...end],["L",...tip(-Math.PI/6)]];
  }
  if (shape === "cloud") {
    const edges = [[[x,y],[right,y],[0,-1]],[[right,y],[right,bottom],[1,0]],
      [[right,bottom],[x,bottom],[0,1]],[[x,bottom],[x,y],[-1,0]]];
    const path = [["M",x,y]];
    for (const [from,to,normal] of edges) {
      const dx=to[0]-from[0], dy=to[1]-from[1], length=Math.hypot(dx,dy);
      const n=Math.min(80,Math.max(1,Math.round(length/12))), bulge=Math.min(7,length/n*.55);
      const point = (fraction, lift=0) => [from[0]+dx*fraction+normal[0]*lift,from[1]+dy*fraction+normal[1]*lift];
      for (let i=0;i<n;i++) path.push(["C",...point((i+.24)/n,bulge),...point((i+.76)/n,bulge),...point((i+1)/n)]);
    }
    path.push(["Z"]);
    return path;
  }
  if (shape === "callout") {
    const top = height * .38, anchor = [width*.08,bottom];
    return [["M",...anchor],["L",width*.28,top],["M",x,y],["L",right,y],["L",right,top],["L",x,top],["Z"]];
  }
  return [["M",x,y],["L",right,y],["L",right,bottom],["L",x,bottom],["Z"]];
}

export function paintShape(canvas, object, box = object.bounds) {
  const line = object.kind === "whiteout" || object.strokeEnabled === false ? 0 : object.strokeWidth;
  const path = new Path2D(pathForShape(object.shape, box.width, box.height, line, object.reverse,object.vector)
    .map(command => command.join(" ")).join(" "));
  if (object.filled) { canvas.fillStyle = object.fillColor || object.color; canvas.fill(path); }
  if (line > 0) { canvas.lineWidth = line; canvas.strokeStyle = object.color; canvas.stroke(path); }
  if (object.note) {
    canvas.fillStyle = object.color;
    canvas.font = `${Math.min(14,box.height*.22)}px "Segoe UI",sans-serif`;
    canvas.textBaseline = "top";
    canvas.fillText(object.note,4,3,Math.max(1,box.width-8));
  }
}

// Both the PNG for other apps and the placement of the editable copy must
// include rotated corners and preserve the relative positions of a group.
export function graphicExtents(items) {
  let left=Infinity, bottom=Infinity, right=-Infinity, top=-Infinity;
  for (const item of items) {
    const {x,y,width,height}=item.bounds || item;
    const cx=x+width/2, cy=y+height/2, angle=item.graphicAngle || 0;
    const c=Math.abs(Math.cos(angle)), s=Math.abs(Math.sin(angle));
    const dx=(width*c+height*s)/2, dy=(width*s+height*c)/2;
    left=Math.min(left,cx-dx); right=Math.max(right,cx+dx);
    bottom=Math.min(bottom,cy-dy); top=Math.max(top,cy+dy);
  }
  return {x:left,y:bottom,width:right-left,height:top-bottom};
}

export function graphicPlacement(items,page,userUnit,point,drag) {
  const {x:minX,y:minY,width,height}=graphicExtents(items);
  const requested=drag ? Math.min(drag.width/width,drag.height/height) : 1/userUnit;
  const scale=Math.min(requested,page.width*.96/width,page.height*.96/height);
  const x=drag ? drag.x : point[0], y=drag ? drag.y : point[1]-height*scale;
  return {minX,minY,scale,
    x:Math.max(page.x,Math.min(x,page.x+page.width-width*scale)),
    y:Math.max(page.y,Math.min(y,page.y+page.height-height*scale))};
}

export function clipboardObject(item, pointsPerUnit = 1) {
  if (!item || item.deleted || item.removed) return null;
  let kind = item.renderMode === "shape" ? "shape" : item.assetDataUrl ? "image" : null;
  if (!kind || item.kind === "text") return null;
  return {
    kind, shape: kind === "shape" ? item.shape : undefined,
    vector:kind==="shape" ? item.vector : undefined,
    width: item.bounds.width * pointsPerUnit, height: item.bounds.height * pointsPerUnit,
    x: item.bounds.x * pointsPerUnit, y: item.bounds.y * pointsPerUnit,
    color: item.color, fillColor: item.fillColor, filled: item.filled === true,
    strokeEnabled: item.strokeEnabled !== false, strokeWidth: item.strokeWidth * pointsPerUnit,
    reverse: !!item.reverse, opacity: item.opacity,
    graphicAngle: item.graphicAngle, flipX: !!item.flipX, flipY: !!item.flipY,
    clip: item.clip || null, note: item.note || "",
    assetDataUrl: kind === "image" ? item.assetDataUrl : item.stampImage || undefined,
  };
}

function validVector(vector) {
  const size={M:2,L:2,C:6,Z:0};
  return Array.isArray(vector) && vector.length>0 && vector.length<=1000 && vector.every(command=>Array.isArray(command)
    && Object.hasOwn(size,command[0]) && command.length===size[command[0]]+1
    && command.slice(1).every(n=>Number.isFinite(n)&&Math.abs(n)<=4));
}

export function validClipboardObject(value) {
  if (!value || typeof value !== "object" || !["shape","image"].includes(value.kind)) return false;
  const within = (value, max) => Number.isFinite(value) && Math.abs(value) <= max;
  if (![value.x,value.y].every(n=>within(n,2e5))) return false;
  if (![value.width,value.height].every(n=>within(n,2e4)&&n>0)) return false;
  if (value.graphicAngle !== undefined && !within(value.graphicAngle,Math.PI*2)) return false;
  if (value.opacity !== undefined && !(within(value.opacity,1)&&value.opacity>0)) return false;
  if (value.clip && (!Array.isArray(value.clip) || value.clip.length !== 4
      || !value.clip.every(n=>within(n,1)&&n>=0) || value.clip[0]+value.clip[2]>1.00001
      || value.clip[1]+value.clip[3]>1.00001 || value.clip[2]<=0 || value.clip[3]<=0)) return false;
  if (value.assetDataUrl !== undefined && (typeof value.assetDataUrl !== "string"
      || value.assetDataUrl.length > 32*1024*1024 || !/^data:image\/png;base64,[a-z0-9+/=]+$/i.test(value.assetDataUrl))) return false;
  if (value.kind === "image") return !!value.assetDataUrl;
  if (value.shape==="path" && !validVector(value.vector)) return false;
  return shapeNames.has(value.shape) && RGB.test(value.color) && (!value.fillColor || RGB.test(value.fillColor))
    && within(value.strokeWidth,100) && value.strokeWidth>=0
    && (!value.note || typeof value.note === "string" && value.note.length<=1000);
}
