import{$t as e,Ct as t,Fc as n,Fs as r,Lo as i,Ma as a,Mo as ee,Qo as te,Ro as ne,Uc as re,Wc as ie,Xs as ae,bt as o,cc as oe,cn as s,ga as c,hs as se,it as l,kc as ce,oo as le,qc as ue,r as de,so as fe,tc as u,ul as d,ws as pe,yn as f,yt as p}from"./wordmark-smI-1C8D.js";import{t as me}from"./types-C9vZymIy.js";import{t as m}from"./fps-BGOI9Z95.js";import{t as h}from"./scene-crWzpoGH.js";import{i as he}from"./three-DIYnmKB6.js";import{t as ge}from"./gpu-mnIAhgO_.js";import{n as _e,t as ve}from"./panel-DYxxMaaC.js";var ye=.35,be=777;function xe(){let e=new se,t=e.add(le,{count:170,boundsMin:[-800,0,-800],boundsMax:[800,0,800]}),r=e.add(te,{name:`scale`,tupleSize:3,value:(()=>{let e=n(ue(`mega`),0,1,5,13);return re(e,ce(e,1.6),e)})()}),i=e.add(a,{assetId:`megarock`});return e.connect(t,`out`,r,`in`),e.connect(r,`out`,i,`in`),e.output(i,`instances`,`instances`),{name:`landmarks`,cellSize:`unbounded`,generationRadius:1/0,graph:e,bind(e,n){e.setParam(t,`seed`,n.seed),e.setParam(r,`seed`,d(n.seed,9))}}}function Se(e){let{cellSize:t,generationRadius:ae,anchored:o}=e,s=e.halo?4:0,c=new se,l=o?c.add(fe,{density:ye,cellSize:7,latticeMode:`xz`,height:0}):c.add(le,{count:Math.round(ye*(t+2*s)**2)}),de=c.add(te,{name:`density`,tupleSize:1,value:n(pe(r,{seed:be,frequency:.02,octaves:3}),-1,1,0,1)}),u=c.add(ne,{mode:`probabilistic`}),f=c.add(ee,{radius:4,countAttr:`nbrCount`}),p=c.add(i,{mode:`inside`}),m=c.add(te,{name:`scale`,tupleSize:3,value:(()=>{let e=n(oe(ie(`nbrCount`),2,16),2,16,.4,1.35),t=ce(e,n(ue(`rock`),0,1,.85,1.15));return re(t,t,t)})()}),h=c.add(a,{assetId:`rock`});return c.connect(l,`out`,de,`in`),c.connect(de,`out`,u,`in`),c.connect(u,`out`,f,`in`),c.connect(f,`out`,p,`in`),c.connect(p,`out`,m,`in`),c.connect(m,`out`,h,`in`),c.output(h,`instances`,`instances`),{name:`rocks`,cellSize:t,generationRadius:ae,graph:c,bind(e,t){let{min:n,max:r}=me(t);e.setParam(l,`boundsMin`,[n[0]-s,0,n[1]-s]),e.setParam(l,`boundsMax`,[r[0]+s,0,r[1]+s]);let i=o?t.worldSeed:t.seed;e.setParam(l,`seed`,i),e.setParam(u,`seed`,d(i,1)),e.setParam(m,`seed`,d(i,2)),e.setParam(p,`boundsMin`,[n[0],-1,n[1]]),e.setParam(p,`boundsMax`,[r[0],1,r[1]])}}}function Ce(e){return e instanceof Error?e.message:String(e)}function we(e){let t=(e?.description??``)===``?e?.device:e?.description;return[e?.vendor,e?.architecture,t].filter(e=>typeof e==`string`&&e!==``).join(` · `)||`Adapter (no info exposed)`}async function Te(e){let t=navigator.gpu;if(t===void 0)return{error:`navigator.gpu is missing — this browser has no WebGPU.`};try{let n=await t.requestAdapter();if(n===null)return{error:`navigator.gpu.requestAdapter() returned null — no compatible GPU adapter.`};let r=n.info,i=await n.requestDevice(),a=i.lost;return a!==void 0&&a.then(t=>{e(`${t?.reason??`unknown`}: ${t?.message??`no detail`}`)}),{device:i,info:r,label:we(r)}}catch(e){return{error:`requestDevice() failed: ${Ce(e)}`}}}function Ee(e){let t=e.info===void 0?{}:{adapterInfo:e.info};return{derived:new ge(e.device,{...t,acceptDerivedSpecs:!0}),strict:new ge(e.device,t)}}var De=class{cacheSalt;residentTerminals;acceptDerivedSpecs;base;seen=new Set;constructor(e){this.base=e,this.cacheSalt=e.cacheSalt,this.residentTerminals=e.residentTerminals,this.acceptDerivedSpecs=e.acceptDerivedSpecs}resolveField(e,t,n){return n!==void 0&&this.seen.add(n),this.base.resolveField(e,t,n)}planRun(e,t,n){return n!==void 0&&this.seen.add(n),this.base.planRun(e,t,n)}executeRun(e,t,n){return n!==void 0&&this.seen.add(n),this.base.executeRun(e,t,n)}drain(){if(this.seen.size===0)return;let e=u();for(let t of this.seen){e.dispatches+=t.dispatches,e.pipelinesCompiled+=t.pipelinesCompiled,e.pipelineCacheHits+=t.pipelineCacheHits,e.residentRuns+=t.residentRuns,e.fusedNodes+=t.fusedNodes,e.readbacksSaved+=t.readbacksSaved;for(let[n,r]of Object.entries(t.fallbacks))e.fallbacks[n]=(e.fallbacks[n]??0)+r}return this.seen.clear(),e}};function Oe(e){let t=Object.entries(e).sort(([e],[t])=>e.localeCompare(t));return t.length===0?`none`:t.map(([e,t])=>`${e} ×${t}`).join(`, `)}var g=1,_=18,v=140,y=`gpu`,b=!0,x=20,S=!0,ke=!0,C=!0,Ae=7,je=12,Me=8,Ne=5e3;function Pe(e){return e instanceof Error?e.message:String(e)}var{scene:w,camera:T,start:Fe}=h({cameraPosition:[0,26,0],orbit:!1,fog:{near:140,far:640},far:1600}),Ie=new e(new f(4e3,4e3),new s({color:1449515,roughness:1}));Ie.rotation.x=-Math.PI/2,Ie.position.y=-.03,w.add(Ie);var Le=40,E;function Re(){E&&(w.remove(E),E.geometry.dispose(),E.material.dispose());let e=new p(x*Le,Le,4158656,2903936),t=e.material;t.transparent=!0,t.opacity=.45,t.depthWrite=!1,e.position.y=.02,e.visible=C,w.add(e),E=e}function ze(){!E||!E.visible||(E.position.x=Math.round(T.position.x/x)*x,E.position.z=Math.round(T.position.z/x)*x)}var Be=new s({color:8028816,roughness:.95,flatShading:!0}),Ve=new s({color:6121077,roughness:1,flatShading:!0}),He={megarock:{geometry:new l(1).translate(0,.62,0),material:Ve},rock:{geometry:new t(.55).translate(0,.33,0),material:Be}},D,Ue,O=`Requesting…`,k,A=!1,We=``,j;function M(){return D!==void 0&&!A}function Ge(){if(!(y===`cpu`||!M()))return b?D:Ue}var Ke;function qe(e,t){let n=[{name:`Landmarks`,graph:e},{name:`Rocks`,graph:t}];Ke?Ke.set(n):Ke=ve(n,{into:_t,title:`Infinite world`})}function Je(e,t){let n=e*1.25/t+1.5;return Math.max(256,Math.ceil(Math.PI*n*n))}function Ye(e){let t=0;for(let n of Object.keys(e))for(let r of e[n])if(r.kind===`instances`)for(let e of r.batches)t+=e.count;return t}var N,P=0,F,I=0,L=!1,Xe=0;function R(){N&&(N.disposed=!0,N.abort.abort(),N.binding.dispose(),w.remove(N.group));let e=new o;w.add(e);let t=new he({group:e,assets:He}),n=new Map,r=Ge(),i={world:void 0,group:e,binding:t,cellInstances:n,tap:r===void 0?void 0:new De(r),abort:new AbortController,disposed:!1},a=[xe(),Se({cellSize:x,generationRadius:v,anchored:S,halo:ke})];qe(a[0].graph,a[1].graph),i.world=new c({seed:g,levels:a,maxCellsPerLevel:Je(v,x),...i.tap===void 0?{}:{gpu:i.tap},onCellReady:(e,r,a)=>{i.disposed||(t.cellReady(e,r,a),n.set(`${e}|${r[0]},${r[1]}`,Ye(a)))},onCellEvicted:(e,r)=>{i.disposed||(t.cellEvicted(e,r),n.delete(`${e}|${r[0]},${r[1]}`))}}),N=i,P=0,j=void 0,F=void 0,gt(),Ze(i,je)}function Ze(e,t){let n=++Xe;$=!0,I=performance.now(),e.world.update([T.position.x,0,T.position.z],{budgetMs:t,maxCooksPerUpdate:Me,signal:e.abort.signal,...e.tap===void 0?{}:{gpu:e.tap}}).then(t=>{if(e.disposed)return;P=t.pending,F=t.elapsedMs;let n=e.tap?.drain();n!==void 0&&(j=n),gt(),L&&(L=!1,Z(ht()))}).catch(t=>{t instanceof ae||(console.error(t),e.disposed||Z(`Update failed: ${Pe(t)}`))}).finally(()=>{n===Xe&&($=!1)})}var z=0,Qe=0,B=new Set;window.addEventListener(`keydown`,e=>{let t=e.key.toLowerCase();if(t===`g`){J(y===`gpu`?`cpu`:`gpu`);return}B.add(t)}),window.addEventListener(`keyup`,e=>B.delete(e.key.toLowerCase())),document.addEventListener(`visibilitychange`,()=>{document.visibilityState===`visible`&&(I=performance.now())});var V=_e({title:`Infinite world`,info:`Unbounded landmark level + world-anchored rock cells streamed around a flying camera. Steer with A/D or arrow keys.`}),$e=document.createElement(`style`);$e.textContent=`
.pcg04-seg { display: flex; gap: 6px; margin: 4px 0 4px; }
.pcg04-seg button {
  flex: 1; padding: 6px 4px; cursor: pointer; border-radius: var(--ed-radius);
  border: 1px solid var(--ed-edge); background: var(--ed-well); color: var(--ed-ink-mid);
  font: 12px system-ui, sans-serif;
}
.pcg04-seg button:hover:not(:disabled) { border-color: var(--ed-accent); color: var(--ed-ink); }
.pcg04-seg button[aria-pressed="true"] { background: var(--ed-raised-hi); border-color: var(--ed-accent); color: var(--ed-ink-hi); }
.pcg04-seg button:disabled { opacity: 0.4; cursor: not-allowed; }
.pcg04-hint { margin: 0 0 10px; color: var(--ed-ink-faint); font-size: 11px; }
`,document.head.appendChild($e);var et=V.el.querySelector(`.pcg-stats`)?.previousElementSibling??V.el;V.addSeed(g,e=>{g=e,R()}),V.addSlider(`Speed`,{min:0,max:80,step:1,value:_,format:e=>`${e} u/s`},e=>{_=e}),V.addSlider(`Gen radius`,{min:60,max:240,step:10,value:v,format:e=>`${e} u`},e=>{v=e,R()}),V.addSlider(`Cell size`,{min:20,max:80,step:20,value:x,format:e=>`${e} u`},e=>{x=e,Re(),R()}),V.addCheckbox(`World-anchored`,S,e=>{S=e,mt(),R()}),V.addCheckbox(`Halo (4 u)`,ke,e=>{ke=e,R()}),V.addCheckbox(`Cell grid`,C,e=>{C=e,E&&(E.visible=e),ze()});var H=document.createElement(`div`);H.className=`pcg04-seg`;var U=document.createElement(`button`);U.type=`button`,U.textContent=`GPU per-node`;var W=document.createElement(`button`);W.type=`button`,W.textContent=`CPU`,H.append(U,W);var G=document.createElement(`p`);G.className=`pcg04-hint`,G.textContent=`G switches path · A/D or ←/→ steer`;var K=document.createElement(`div`);K.className=`pcg-row`;var tt=document.createElement(`label`);tt.textContent=`Derived specs`;var q=document.createElement(`input`);q.type=`checkbox`,q.checked=b,q.addEventListener(`change`,()=>{b=q.checked,R()}),K.append(tt,q),et.prepend(H,G,K);function J(e){if(e!==y){if(e===`gpu`&&!M()){Z(A?Q():k??`GPU path not ready yet.`);return}y=e,Y(),R(),Z(ht())}}U.addEventListener(`click`,()=>J(`gpu`)),W.addEventListener(`click`,()=>J(`cpu`));function Y(){U.setAttribute(`aria-pressed`,String(y===`gpu`)),W.setAttribute(`aria-pressed`,String(y===`cpu`)),U.disabled=!M(),U.title=k===void 0?A?Q():``:k,q.disabled=!M()||y===`cpu`}var X=V.addStat(`Adapter`),nt=V.addStat(`FPS`),rt=V.addStat(`Rock source`),it=V.addStat(`Rock cells`),at=V.addStat(`Cooked / evicted`),ot=V.addStat(`Pending`),st=V.addStat(`Instances`),ct=V.addStat(`Position`),lt=V.addStat(`Cook`),ut=V.addStat(`Resident runs / fused members`),dt=V.addStat(`Device dispatches`),ft=V.addStat(`GPU fallbacks`),pt=V.addStat(`Status`);function Z(e){pt(e)}function mt(){rt(S?`pointScatterInWorld`:`pointScatterInBounds`)}function Q(){return`Device lost (${We}) — the GPU path is disabled; reload for a fresh device`}function ht(){return A?Q():y===`cpu`?`CPU path — no resolver passed to the cook`:M()?b?`GPU per-node — combinator fields accepted via acceptDerivedSpecs`:`GPU per-node — acceptDerivedSpecs off, so every field falls back`:k??`Requesting WebGPU adapter…`}function gt(){if(lt(F===void 0?`–`:`${F.toFixed(1)} ms`),j===void 0){ut(N?.tap===void 0?`– (no GPU resolver)`:`–`),dt(`–`),ft(`–`);return}ut(`${j.residentRuns} / ${j.fusedNodes}`),dt(String(j.dispatches)),ft(Oe(j.fallbacks))}var _t=V.addSlot();de(),V.addNote(`Drag “Cell size”: the blue grid re-cells the world and the rocks do not move or resize. Untick “Halo” to watch every border grow a band of undersized rocks, and “World-anchored” to watch the same drag re-roll the world from scratch.`);var vt=V.addCollapsible(`Anchoring · what the fine level actually does`);vt.textContent=`pointScatterInWorld scatters over an INFINITE lattice fixed to
world coordinates and returns the points inside the query
window. Position and per-point seed are a pure function of the
node seed, the seed param, the lattice mode, the lattice cellSize
and the point's own lattice cell and index — never of the window.
Three consequences, and this page leans on all three:

  1  The window only SELECTS. Re-cell the world (the cell size
     slider) and the same rocks come back, because nothing in
     their derivation ever saw a cell.
  2  A halo is just a wider query. Each rock's SIZE comes from
     pointNeighborhood counting the rocks within 4 u of it,
     which does not stop at a border — so each cell queries
     itself grown by 4 u, measures over that, and only then
     clips back with filterByBounds. Both cells sharing a border
     derive the same points in the overlap and count the same
     neighbours, so a rock is the same size either way.
     A counted neighbourhood has a FINITE halo width, exactly
     the radius; a greedy op like selfPrune, whose verdict for
     one point depends on verdicts for others, has none, which
     is why size here is measured rather than competed for.
  3  A cell never asks a sibling for anything. It derives the
     halo from world coordinates, so cook order, eviction and
     which neighbours happen to be resident change nothing.

The lattice cellSize is 7 u here — the content's own scale,
deliberately NOT the World cell size. Tying the two would make
the world a function of the runtime's partitioning, which is
exactly what the cell size slider is there to disprove.

Downstream ops stay anchored because their randomness and their
orderings key on point IDENTITY (stored position bits plus the
per-point seed attribute), not on array index: filterByDensity's
probabilistic draw, pointNeighborhood's tie-break and summation
order, and randomField inside the scale field all decide the
same way for the same rock in whichever cell derived it, however
many points were filtered out of the array first.

bind therefore seeds those nodes from ctx.worldSeed, which is
cell-INVARIANT, and passes only the window per cell. It never
calls graph.setSeed: a per-cell whole-graph reseed reaches the
source's node seed too and quietly turns it back into a per-cell
scatter — still deterministic, no longer anchored.

Unticking "World-anchored" swaps in pointScatterInBounds over
the identical window, at the same expected population. Its
positions are a function OF the window, so the halo reproduces
nothing: every rock re-rolls when the partition changes, and
each cell measures its seams against neighbours the cell next
door has never heard of. Deterministic, still — and useless for
anything that has to see past its own bounds.`;var yt=V.addCollapsible(`Diagnostics · why nothing fuses here`);yt.textContent=`Resident runs / fused members reads 0 / 0 on BOTH paths, and
that is a property of these graphs, not of the device.

A device-resident run needs two or more ADJACENT fusable nodes.
Of the node types used here, only setAttribute declares a CHAIN
resident descriptor. The scatter sources, the two filters and
pointNeighborhood declare none, and spawnInstances declares a
TERMINAL one, which joins a run only when the resolver advertises
that kind in residentTerminals — this page does not (see 09).

  landmarks   scatter -> setAttribute -> spawnInstances
                         ^ lone fusable node: a run of one, so no run

  rocks       scatter -> setAttribute -> filterByDensity
                      -> pointNeighborhood -> filterByBounds
                      -> setAttribute -> spawnInstances
                         ^ two fusable nodes, three non-members
                           between them: two runs of one

Every member of a run must be element-count preserving on one
geometry in/out, which rules out filterByDensity and
filterByBounds outright. pointNeighborhood does preserve the
count, but it declares no resident descriptor — a spatial query
is not a per-element kernel — so it cannot be a member either.
The three of them are exactly what breaks the only chain here
that could have fused: delete them and the two setAttribute nodes
become a single 2-member run.

What acceptDerivedSpecs buys on this page is the PER-NODE path.
Every field in levels.ts is combinator-built (remap, vec, mul,
randomField, fbm(perlinNoise)), so each derives its spec rather
than having one authored via fieldFromJson:

  flag off   each field counts a "derived-spec" fallback and
             evaluates on the CPU -> 0 dispatches
  flag on    each field compiles to WGSL -> 1 dispatch per
             resolved field column

Field columns offered to the device per cook:
  landmarks   1   (the scale vec)
  rocks       2   (the density fbm, the scale vec)

Reading the numbers: "Cook" is UpdateStats.elapsedMs, the wall time
of one budgeted update, which may cook several cells or none. World
discards each cell's CookStats, so the three counters under it are
summed from the CookStats.gpu objects captured by the resolver tap
over that same update, and hold their last non-empty value when an
update cooks nothing.`;function bt(e){A=!0,We=e,O=`Device lost`,X(O),Z(Q()),Y(),y===`gpu`&&(y=`cpu`,Y(),R())}async function xt(){let e=await Te(bt);if(`error`in e){k=e.error,O=`No WebGPU adapter`,X(O),y=`cpu`,Y(),Z(`${e.error} Running the CPU path.`);return}try{let t=Ee(e);D=t.derived,Ue=t.strict}catch(e){k=`GpuFieldEvaluator construction failed: ${Pe(e)}`,O=`Evaluator unavailable`,X(O),y=`cpu`,Y(),Z(`${k} Running the CPU path.`);return}A||(O=e.label,X(O),Y(),Z(ht()),y===`gpu`&&R())}var $=!1,St=m(e=>nt(e));X(O),Z(`Requesting WebGPU adapter…`),Y(),mt(),gt(),Re(),R(),xt(),Fe(e=>{St(),Qe=(B.has(`a`)||B.has(`arrowleft`)?1:0)-(B.has(`d`)||B.has(`arrowright`)?1:0),z+=Qe*1.1*e,T.position.x+=Math.sin(z)*_*e,T.position.z+=Math.cos(z)*_*e,T.position.y=26,T.lookAt(T.position.x+Math.sin(z)*60,5,T.position.z+Math.cos(z)*60),ze();let t=N;if(t&&!$?Ze(t,Ae):$&&!L&&performance.now()-I>Ne&&(L=!0,Z(`A cook has been in flight for over 5 s — the GPU device may have been lost.`)),t){let e=t.world.stats(),n=e.levels.find(e=>e.name===`rocks`)?.cellCount??0;it(String(n)),at(`${e.totalCooked} / ${e.totalEvicted}`),ot(String(P));let r=0;for(let e of t.cellInstances.values())r+=e;st(String(r)),ct(`${T.position.x.toFixed(0)}, ${T.position.z.toFixed(0)}`)}});