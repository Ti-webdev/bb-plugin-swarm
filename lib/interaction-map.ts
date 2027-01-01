import {lead,type Activity,type Run} from '../swarm';

export const nodeWidth=74, nodeHeight=28;
const width=370, height=334;
export const mapViewBox=`0 0 ${width} ${height}`;

type Link={a:string;b:string;kind:Activity['kind'];count:number};

export function interactionMap(run:Run,focus:string) {
  const nodes=[lead,...run.workers.map(w=>w.name),...(run.board?['Board']:[]),...(run.events.some(e=>e.kind==='advice')?['Advisors']:[])];
  const points=new Map(nodes.map((name,i)=>{
    const angle=i*2*Math.PI/nodes.length-Math.PI/2;
    return [name,{x:width/2+138*Math.cos(angle),y:height/2+140*Math.sin(angle)}];
  }));
  const links=new Map<string,Link>();
  for (const e of run.events) {
    if (e.queue || e.kind==='error'||e.kind==='result'||e.kind==='retry') continue;
    const a=e.kind==='advice'?'Advisors':e.from,b=e.to;
    if (!points.has(a)||!points.has(b)||a===b) continue;
    const key=`${a}:${b}:${e.kind}`;
    const old=links.get(key);
    if (old) old.count++; else links.set(key,{a,b,kind:e.kind,count:1});
  }

  const occupied=nodes.map(name=>({...points.get(name)!,rx:nodeWidth/2+1,ry:nodeHeight/2+1}));
  const arrows=Array.from(links,([key,{a,b,kind,count}])=>{
    const p=points.get(a)!,q=points.get(b)!;
    const dx=q.x-p.x,dy=q.y-p.y,len=Math.hypot(dx,dy);
    const mx=(p.x+q.x)/2,my=(p.y+q.y)/2;
    let offset=kind==='assign'?0:kind==='handoff'?-18:26;
    // An outward bend can run under the intervening card on a crowded ring.
    // Bend inward instead, leaving a lane for traffic in the reverse direction.
    const midX=mx-dy/len*offset/2,midY=my+dx/len*offset/2;
    for (const n of points.values()) {
      if (n!==p && n!==q && Math.abs(midX-n.x)<nodeWidth/2+3 && Math.abs(midY-n.y)<nodeHeight/2+5) {
        offset=offset>0?-64:64;
        break;
      }
    }
    const x=mx-dy/len*offset,y=my+dx/len*offset;
    const scale=1/Math.max(Math.abs(q.x-x)/(nodeWidth/2+3),Math.abs(q.y-y)/(nodeHeight/2+3));
    const tipX=q.x-(q.x-x)*scale,tipY=q.y-(q.y-y)*scale;
    const pinned=!focus||focus===a||focus===b;
    if (pinned) {
      const back=5/Math.hypot(q.x-x,q.y-y);
      occupied.push({x:tipX-(q.x-x)*back,y:tipY-(q.y-y)*back,rx:7,ry:7});
    }
    const type=kind==='post'||kind==='read'?'board':kind;
    return {key,a,b,kind,type,count,pinned,p,x,y,tipX,tipY};
  });

  // Sample the actual clipped quadratic, starting at its midpoint. Never cover
  // a node or an arrowhead; on saturated paths the full count stays in the title.
  const counts=[];
  for (const edge of arrows) {
    if (!edge.pinned||edge.count<2) continue;
    const rx=4.5*String(edge.count).length+3,ry=10;
    for (let step=0;step<=16;step++) {
      const t=0.5+(step%2 ? step+1 : -step)/40;
      const s=1-t;
      const x=s*s*edge.p.x+2*s*t*edge.x+t*t*edge.tipX;
      const y=s*s*edge.p.y+2*s*t*edge.y+t*t*edge.tipY;
      if (x<rx||x>width-rx||y<ry||y>height-ry) continue;
      if (occupied.some(box=>Math.abs(x-box.x)<rx+box.rx && Math.abs(y-box.y)<ry+box.ry)) continue;
      occupied.push({x,y,rx,ry});
      counts.push({key:edge.key,type:edge.type,count:edge.count,x,y});
      break;
    }
  }
  arrows.sort((a,b)=>Number(a.pinned)-Number(b.pinned)||Number(b.kind==='assign')-Number(a.kind==='assign'));
  return {nodes,points,arrows,counts};
}
