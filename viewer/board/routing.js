// Copper routing inspector for Agora's board viewer, ported from the Valencia viewer. Everything drawn
// here comes from the released Gerber/drill files embedded in the board file (per-net split by the
// %TO.N attributes) and the KiCad footprint list; nothing is synthesized.
const NS='http://www.w3.org/2000/svg';
const el=(tag,attrs={},parent)=>{const e=document.createElementNS(NS,tag);for(const k in attrs)e.setAttribute(k,attrs[k]);parent?.append(e);return e};
// Board files are uploaded artifacts, so their SVG fragments are rebuilt from an allow-list of geometry
// elements and attributes instead of being assigned as markup.
const TAGS=new Set(['g','path','rect','circle','polygon','polyline','line','ellipse']);
const ATTRS=new Set(['d','x','y','width','height','cx','cy','r','rx','ry','points','x1','y1','x2','y2','fill','stroke-width','transform','fill-rule']);
const parser=new DOMParser();
function fill(target,markup){
  if(!markup)return target;
  const doc=parser.parseFromString('<svg xmlns="'+NS+'">'+markup+'</svg>','image/svg+xml');
  if(doc.querySelector('parsererror'))throw Error('Invalid routing geometry');
  (function copy(from,to){for(const n of from.children){
    if(!TAGS.has(n.localName))continue;
    const e=el(n.localName,{},to);
    for(const a of n.attributes)if(ATTRS.has(a.name)&&(a.name!=='fill'||a.value==='none'))e.setAttribute(a.name,a.value);
    copy(n,e);
  }})(doc.documentElement,target);
  return target;
}
const SIDE_NAME={F:'Front copper (F.Cu)',B:'Back copper (B.Cu, viewed from the rear)',X:'X-ray: front over back, viewed from the front'};
export function createInspector(host,ui){
  const svg=el('svg',{role:'img','aria-label':'Copper routing',preserveAspectRatio:'xMidYMid meet'},host);
  const defs=el('defs',{},svg);
  const world=el('g',{},svg);
  let data,id,label='',side='F',net='',vb=[0,0,1,1],base=[0,0,1,1],built={};
  const opts={pours:true,silk:true,labels:true};
  const readout=ui.readout;
  function build(){
    world.replaceChildren();built={};
    const [x,y,w,h]=data.box;
    const mirror=el('g',{},world);built.mirror=mirror;
        if(data.outline)el('path',{d:data.outline,class:'substrate','fill-rule':'evenodd'},mirror);
    else fill(el('g',{class:'edge'},mirror),data.edge);
    const layer=(s,list)=>{
      const g=el('g',{class:'copper side-'+s},mirror);
      const pours=el('g',{class:'pours'},g), tracks=el('g',{class:'tracks'},g);
      for(const [name,t,p] of list){
        fill(el('g',{'data-net':name},tracks),t);
        if(p&&p!=='<g></g>')fill(el('g',{'data-net':name},pours),p);
      }
      return g;
    };
    built.B=layer('B',data.B);built.F=layer('F',data.F);
    built.silkB=fill(el('g',{class:'silk side-B'},mirror),data.silkB);
    built.silkF=fill(el('g',{class:'silk side-F'},mirror),data.silkF);
    fill(el('g',{class:'holes'},mirror),(data.pth||'')+(data.npth||''));
    if(data.outline)el('path',{d:data.outline,class:'edge','fill-rule':'evenodd'},mirror);
    built.labels=el('g',{class:'labels'},world);
    const nets=[...new Set([...data.F,...data.B].map(n=>n[0]))].filter(Boolean).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
    ui.net.replaceChildren(new Option('All nets',''),...nets.map(n=>new Option(n.replace(/^\//,''),n)));
    base=[x-w*.03,y-h*.03,w*1.06,h*1.06];
  }
  function apply(){
    const [x,,w]=data.box;
    built.mirror.setAttribute('transform',side==='B'?`translate(${2*x+w} 0) scale(-1 1)`:'');
    svg.dataset.side=side;
    built.F.style.display=side==='B'?'none':'';built.B.style.display=side==='F'?'none':'';
    built.silkF.style.display=opts.silk&&side!=='B'?'':'none';built.silkB.style.display=opts.silk&&side==='B'?'':'none';
    svg.classList.toggle('no-pours',!opts.pours);
    for(const g of svg.querySelectorAll('[data-net]'))g.classList.toggle('on',!!net&&g.dataset.net===net);
    svg.classList.toggle('focus',!!net);
    built.labels.replaceChildren();
    if(opts.labels){
      const fs=Math.max(.55,Math.min(1.1,data.box[2]/90));
      for(const r of data.refs){
        if(!r.ref||r.x==null||(side==='F'&&r.side!=='F')||(side==='B'&&r.side!=='B'))continue;
        const t=el('text',{x:side==='B'?2*x+w-r.x:r.x,y:r.y,'font-size':fs,class:'ref side-'+r.side},built.labels);t.textContent=r.ref;
      }
    }
    caption();
  }
  function caption(){
    const s=data.source||{}, files=side==='F'?s.F_Cu:side==='B'?s.B_Cu:s.F_Cu+' + '+s.B_Cu;
    let text=label+' · '+SIDE_NAME[side]+' · from '+files;
    if(net){
      const count=k=>{const g=built[k].querySelector('.tracks [data-net="'+CSS.escape(net)+'"]');return g?g.querySelectorAll('path,rect,circle,polygon').length:0};
            text=net.replace(/^\//,'')+' · '+count('F')+' front / '+count('B')+' back copper features · '+label;
    }
    ui.caption.textContent=text;
  }
  function setView(next){vb=next;svg.setAttribute('viewBox',vb.join(' '));
    const px=vb[2]/Math.max(1,svg.clientWidth);svg.style.setProperty('--px',px);}
  function fit(){
    const W=svg.clientWidth||1,H=svg.clientHeight||1,[x,y,w,h]=base;
    const s=Math.max(w/W,h/H);setView([x+w/2-W*s/2,y+h/2-H*s/2,W*s,H*s]);
  }
  function toWorld(cx,cy){const r=svg.getBoundingClientRect();return [vb[0]+(cx-r.left)/r.width*vb[2],vb[1]+(cy-r.top)/r.height*vb[3]]}
  function zoomAt(f,cx,cy){
    const r=svg.getBoundingClientRect();if(cx==null){cx=r.left+r.width/2;cy=r.top+r.height/2}
    const [wx,wy]=toWorld(cx,cy);
    const minW=base[2]/60,maxW=base[2]*3;
    const nw=Math.min(maxW,Math.max(minW,vb[2]/f)),k=nw/vb[2];
    setView([wx-(wx-vb[0])*k,wy-(wy-vb[1])*k,nw,vb[3]*k]);
  }
  svg.addEventListener('wheel',e=>{e.preventDefault();zoomAt(Math.exp(-e.deltaY*(e.deltaMode?.05:.0016)),e.clientX,e.clientY)},{passive:false});
  const pts=new Map();let moved=0,pinch=null;
  svg.addEventListener('pointerdown',e=>{svg.setPointerCapture(e.pointerId);pts.set(e.pointerId,[e.clientX,e.clientY]);moved=0;
    if(pts.size===2){const [a,b]=[...pts.values()];pinch={d:Math.hypot(a[0]-b[0],a[1]-b[1])}}});
  svg.addEventListener('pointermove',e=>{
    if(readout&&e.pointerType==='mouse'){const [wx,wy]=toWorld(e.clientX,e.clientY);const [x,,w]=data.box;readout.textContent='x '+(side==='B'?2*x+w-wx:wx).toFixed(2)+' · y '+wy.toFixed(2)+' mm'}
    if(!pts.has(e.pointerId))return;
    const prev=pts.get(e.pointerId),now=[e.clientX,e.clientY];pts.set(e.pointerId,now);
    if(pts.size===1){
      const r=svg.getBoundingClientRect(),s=vb[2]/Math.max(1,r.width),dx=now[0]-prev[0],dy=now[1]-prev[1];moved+=Math.abs(dx)+Math.abs(dy);
      setView([vb[0]-dx*s,vb[1]-dy*s,vb[2],vb[3]]);
    }else if(pts.size===2&&pinch){
      const [a,b]=[...pts.values()],d=Math.hypot(a[0]-b[0],a[1]-b[1]);moved=99;
      zoomAt(d/pinch.d,(a[0]+b[0])/2,(a[1]+b[1])/2);pinch.d=d;
    }
  });
  const up=e=>{
    const tap=pts.size===1&&moved<5;pts.delete(e.pointerId);if(pts.size<2)pinch=null;
    if(!tap||e.type!=='pointerup')return;
    const hit=document.elementsFromPoint(e.clientX,e.clientY).map(n=>n.closest?.('[data-net]')).find(n=>n&&n.closest('svg')===svg&&n.closest('.copper').style.display!=='none'&&!(n.closest('.pours')&&!opts.pours));
    const name=hit?.dataset.net??'';
    net=name&&name!==net?name:'';ui.net.value=net;apply();
  };
  svg.addEventListener('pointerup',up);svg.addEventListener('pointercancel',up);
  ui.net.onchange=()=>{net=ui.net.value;apply()};
  for(const k of ['pours','silk','labels']){const b=ui[k];b.onclick=()=>{opts[k]=!opts[k];b.setAttribute('aria-pressed',opts[k]);apply()};b.setAttribute('aria-pressed',opts[k])}
  for(const b of ui.sides)b.onclick=()=>api.side(b.dataset.side);
  const api={
    show(nextId,nextData,nextLabel=nextId){
      if(id!==nextId){id=nextId;data=nextData;label=nextLabel;net='';build();apply();requestAnimationFrame(fit)}
      else apply();
      fit();
    },
    side(s){side=s;for(const b of ui.sides)b.setAttribute('aria-pressed',b.dataset.side===s);if(data)apply()},
    net(n){net=n;ui.net.value=n;apply()},
    fit, zoom:f=>zoomAt(f), resize:()=>{if(data)fit()},
    get state(){return {id,side,net,view:vb,opts:{...opts}}},
  };
  api.side('F');
  return api;
}