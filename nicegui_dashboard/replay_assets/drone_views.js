// Camera/UI presentation over each selected immutable team replay.
import {DroneViewGL} from './drone_view_gl.js';
import {createCameraState,defaultCameraSettings,updateCamera,adjustCamera,resetFollow} from './drone_camera_math.js';
import {aircraftPaint,selectedReadout} from './map_status.js';
import {droneMapLabel,geometryPolygons} from './map3d.js';
import {focusPlaybackSurface} from './playback_shortcuts.js';

const finite=Number.isFinite;
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clone=value=>JSON.parse(JSON.stringify(value));
const clock=t=>`${String(Math.floor(t/60)).padStart(2,'0')}:${(t%60).toFixed(1).padStart(4,'0')}`;
const number=value=>finite(value)?value.toFixed(1):'—';
const roleName=role=>role?.label||({search:'수색',relay:'중계'}[role?.role])||'기체';
const eligible=data=>{
 const manifest=data?.run?.manifest||data?.manifest;
 return (manifest?.adapter_id||manifest?.metadata?.adapter_id)==='team-halfsec'&&Boolean(data?.scene)&&
  Array.isArray(data.fleet)&&data.fleet.length>0&&Array.isArray(data.positions)&&data.positions.length>0;
};
const expectsFocusRoles=data=>{
 const m={...data?.run?.manifest?.metadata,...data?.run?.manifest,...data?.manifest};
 return m.adapter_id==='team-halfsec'&&m.controller==='halfsec_planned_eight'&&['v21','v21_halfsec'].includes(m.mode);
};

export function preferredComparisonPair(fleet,selectedId,currentPair,getRole){
 const roles=fleet.map(node=>({id:node.id,role:getRole?.(node.id)||node})),ids=[];
 for(const duty of ['fixed_relay','altitude_relay']){
  const member=roles.find(item=>item.role?.duty===duty&&!ids.includes(item.id));
  if(member)ids.push(member.id);
 }
 for(const id of [selectedId,...currentPair,...fleet.map(node=>node.id)]){
  if(ids.length===2)break;
  if(fleet.some(node=>node.id===id)&&!ids.includes(id))ids.push(id);
 }
 return {ids,rolesReady:roles.length>0&&roles.every(item=>typeof item.role?.duty==='string')};
}

export function preferredFocusTarget(fleet,selectedId,getRole){
 const roles=fleet.map(node=>({id:node.id,role:getRole?.(node.id)||node}));
 return {id:roles.find(item=>item.role?.duty==='altitude_relay')?.id||
  (fleet.some(node=>node.id===selectedId)?selectedId:fleet.find(node=>node.role==='relay')?.id||fleet[0]?.id),
  rolesReady:roles.length>0&&roles.every(item=>typeof item.role?.duty==='string')};
}

export class DroneViews {
 constructor(renderer,onSelect){
  this.renderer=renderer;this.onSelect=onSelect;this.active=false;this.enabled=false;this.layout='focus';
  this.data=null;this.identity='';this.fleetKey='';this.selectedId=null;this.activePane=0;this.pair=[];
  this.viewPreference=null;this.pairDefaultPending=false;this.focusDefaultPending=false;this.focusDefaultObserver=null;
  this.cameras=new Map();this.views=[];this.panes=[];this.scene=null;this.spec=null;this.raf=null;this.disposed=false;
  this.pointer=null;this.ghost=false;this.mini=true;this.readError=null;this.renderedTime=null;this.renderCount=0;
  this.samples=[];this.latestOperation=null;this.gl=null;
  this.panel=document.getElementById('mapPanel');this.surface=this.panel.closest('.uav-replay');
  this.toggle=document.createElement('div');this.toggle.id='droneViewToggle';this.toggle.className='pv-view-toggle';this.toggle.hidden=true;
  this.toggle.innerHTML='<button type="button" data-drone-view="overview" aria-pressed="true">전체 지도 · 위에서</button><button type="button" data-drone-view="pilot" aria-pressed="false">드론 시점</button>';
  this.panel.querySelector('.panel-header').append(this.toggle);
  this.root=document.createElement('section');this.root.id='pilotViews';this.root.className='pv-root';this.root.hidden=true;this.root.dataset.layout='focus';
  this.root.innerHTML=`<header class="pv-heading"><div><b>드론 시점 · 고도 운용 따라보기</b><small>기록된 이동 방향 기준의 후방 시점 · 실제 기수 영상이 아닙니다</small></div><time class="pv-clock"></time></header>
   <div class="pv-mode-tools"><div class="pv-layouts" role="group" aria-label="드론 시점 화면 구성"><button type="button" data-pilot-layout="focus">집중 보기</button><button type="button" data-pilot-layout="pair">2대 비교</button><button type="button" data-pilot-layout="all">전체 시점</button></div><div class="pv-follow-tools"><span class="pv-active-label"></span><button type="button" id="pilotReturnFollow">후방 추적으로 복귀</button><button type="button" id="pvGhost" aria-pressed="false">건물 연하게</button><button type="button" id="pvMiniToggle" aria-pressed="true">작은 전체 지도</button></div></div>
   <div class="pv-fleet" role="group" aria-label="시점으로 볼 드론 선택"></div>
   <div class="pv-common"><b class="pv-network"></b><span>전체 수색망 통신 여유 <strong class="pv-margin"></strong></span><small>모든 칸은 같은 비행·같은 재생 시각입니다</small></div>
   <div class="pv-stage"><canvas class="pv-canvas" aria-label="드론별 후방 시점 3D 지도"></canvas><div class="pv-panels"></div><div class="pv-focus-rail"><section id="pilotRelayMissionSlot" class="pv-mission-slot" aria-label="선택 기체의 중계 임무" hidden></section><aside class="pv-mini"><b>전체 편대 · 위에서</b><canvas id="pilotMiniMap" aria-label="현재 편대와 실제 링크의 작은 전체 지도"></canvas><small>테두리: 선택 기체 · 선: 현재 가용 링크</small></aside></div><div class="pv-error" role="status" hidden></div></div>
   <footer class="pv-footer"><div class="pv-altitude-readout"></div><label class="pv-distance">추적 거리 <input id="pilotDistance" aria-label="활성 시점의 추적 거리" type="range" min="5" max="150" step="1"><output></output></label><canvas id="pilotAltitudeTrend" aria-label="선택 기체의 최근 실제 고도와 목표 고도 그래프"></canvas></footer>`;
  renderer.wrap.append(this.root);
  this.stage=this.root.querySelector('.pv-stage');this.canvas=this.root.querySelector('.pv-canvas');this.canvas.tabIndex=-1;this.panels=this.root.querySelector('.pv-panels');
  this.toggle.addEventListener('click',event=>{const button=event.target.closest('[data-drone-view]');if(button)this.setActive(button.dataset.droneView==='pilot',{user:true});});
  // Explicit overview/2D/3D controls outrank the first-entry default. Merely
  // loading another run may reset the renderer and must not create a preference.
  this.overviewChoice=event=>{if(event.target.closest('[data-map-view],#bmTop,#fitMap'))this.viewPreference='overview';};
  this.surface.addEventListener('click',this.overviewChoice,{capture:true});
  this.root.addEventListener('click',event=>{
   const button=event.target.closest('button');if(!button)return;
   if(button.dataset.pilotLayout)this.setLayout(button.dataset.pilotLayout,{preferRoles:button.dataset.pilotLayout==='pair'});
   if(button.dataset.pilotDrone)this.selectDrone(button.dataset.pilotDrone);
   if(button.dataset.pilotFocus!==undefined){this.activatePane(Number(button.dataset.pilotFocus));this.setLayout('focus');}
   if(button.id==='pilotReturnFollow'){resetFollow(this.camera(this.keyFor(this.activePane)));this.request();}
   if(button.id==='pvGhost'){this.ghost=!this.ghost;button.setAttribute('aria-pressed',String(this.ghost));this.request();}
   if(button.id==='pvMiniToggle'){this.mini=!this.mini;button.setAttribute('aria-pressed',String(this.mini));this.request();}
  });
  this.root.addEventListener('change',event=>{const select=event.target.closest('[data-pilot-target]');if(select){this.activatePane(Number(select.dataset.pilotTarget));this.selectDrone(select.value);}});
  this.root.querySelector('#pilotDistance').addEventListener('input',event=>{const state=this.camera(this.keyFor(this.activePane));state.distance=Number(event.target.value);this.request();});
  this.stage.addEventListener('pointerdown',event=>this.pointerDown(event));
  this.stage.addEventListener('pointermove',event=>this.pointerMove(event));
  this.stage.addEventListener('pointerup',event=>this.pointerEnd(event));
  this.stage.addEventListener('pointercancel',event=>this.pointerEnd(event));
  this.stage.addEventListener('contextmenu',event=>event.preventDefault());
  this.stage.addEventListener('dblclick',event=>{if(event.target.closest('button,select,input,.pv-focus-rail'))return;const pane=event.target.closest('[data-pilot-pane]');if(pane){this.activatePane(Number(pane.dataset.pilotPane));this.setLayout('focus');}});
  this.stage.addEventListener('wheel',event=>{
   const pane=event.target.closest('[data-pilot-pane]');if(!pane||event.target.closest('select,input,.pv-focus-rail'))return;
   event.preventDefault();this.activatePane(Number(pane.dataset.pilotPane));adjustCamera(this.camera(this.keyFor(this.activePane)),{zoomFactor:Math.exp(Math.max(-150,Math.min(150,event.deltaY))*.0015)});this.request();
  },{passive:false});
  this.resize=new ResizeObserver(()=>this.request());this.resize.observe(this.stage);
  this.visibility=()=>{if(!document.hidden)this.request();};document.addEventListener('visibilitychange',this.visibility);
  this.blur=()=>{this.pointer=null;};window.addEventListener('blur',this.blur);
  this.unload=()=>this.dispose();window.addEventListener('pagehide',this.unload,{once:true});
  window.__UAV_PILOT_TEST__={snapshot:()=>this.snapshot(),canvas:()=>this.canvas,setMode:mode=>this.setActive(mode!=='overview',{user:true})};
 }
 operation(id){return window.__UAV_OPERATIONS__?.getReadout?.(this.data?.time,id)||null;}
 recordedRole(id){return window.__UAV_OPERATIONS__?.getRole?.(id)||this.data?.fleet.find(n=>n.id===id)||null;}
 name(id){return droneMapLabel(id,this.data?.fleet||[]);}
 update(data){
  if(this.disposed)return;
  const enabled=eligible(data),identity=data?`${data.runId}|${data.run?.revision||data.run?.manifest?.bundle_revision||''}`:'';
  if(!enabled){if(this.active)this.setActive(false);this.enabled=false;this.toggle.hidden=true;this.data=data;this.identity='';this.focusDefaultPending=false;this.focusDefaultObserver=null;return;}
  this.enabled=true;this.toggle.hidden=false;this.data=data;
  const changed=identity!==this.identity;
  if(changed){this.identity=identity;this.cameras.clear();this.scene=null;this.spec=null;this.renderedTime=null;this.views=[];this.pointer=null;this.activePane=0;this.pairDefaultPending=false;
   this.selectedId=data.fleet.some(n=>n.id===data.selectedNode)?data.selectedNode:data.fleet[0]?.id;this.pair=[this.selectedId,data.fleet.find(n=>n.id!==this.selectedId)?.id].filter(Boolean);this.fleetKey='';
   this.focusDefaultPending=this.layout==='focus'&&expectsFocusRoles(data);this.focusDefaultObserver=data.selectedNode;}
  // A selection made elsewhere in the dashboard while roles are still loading
  // also takes precedence over the one-time automatic camera target.
  if(!changed&&this.focusDefaultPending&&data.selectedNode!==this.focusDefaultObserver)this.focusDefaultPending=false;
  if(this.layout==='focus'&&data.fleet.some(n=>n.id===data.selectedNode)&&this.selectedId!==data.selectedNode)this.selectedId=data.selectedNode;
  if(changed&&(this.viewPreference==='pilot'||this.viewPreference===null&&this.renderer.viewMode!=='2d'))this.setActive(true);
  this.applyPendingFocusDefault();
  this.applyPendingComparisonDefault();
  this.ensureFleet();this.syncModes();
  if(this.active)this.request();
 }
 setActive(on,{user=false}={}){
  if(user)this.viewPreference=on?'pilot':'overview';
  if(on&&!this.enabled)return;
  if(this.active===on){if(on)this.request();return;}
  this.active=on;this.root.hidden=!on;this.panel.classList.toggle('pilot-mode',on);this.surface.classList.toggle('pilot-layout-active',on);
  this.pointer=null;
  if(on){
   this.selectedId=this.data?.fleet.some(n=>n.id===this.data.selectedNode)?this.data.selectedNode:this.selectedId;
   this.applyPendingComparisonDefault();
   this.ensureGL();this.rebuildPanes();this.request();
  }else{
   if(this.raf)cancelAnimationFrame(this.raf);this.raf=null;
   // Resume exactly the overview camera; no fit/reset or replay seek is issued.
   this.renderer.resizePending=true;this.renderer.request();
  }
  this.syncModes();
 }
 ensureGL(){if(this.gl)return;try{this.gl=new DroneViewGL(this.canvas);this.readError=null;}catch(error){this.readError=String(error.message||error);}}
 camera(key){if(!this.cameras.has(key))this.cameras.set(key,createCameraState(defaultCameraSettings(this.data?.scene)));return this.cameras.get(key);}
 keyFor(index){return this.layout+':'+index;}
 ids(){const fleet=this.data?.fleet||[];return this.layout==='all'?fleet.map(n=>n.id):this.layout==='pair'?this.pair.filter(id=>fleet.some(n=>n.id===id)):[this.selectedId].filter(Boolean);}
 ensureFleet(){
  const key=(this.data?.fleet||[]).map(n=>`${n.id}:${n.role}`).join('|');if(key===this.fleetKey)return;
  this.fleetKey=key;this.root.querySelector('.pv-fleet').innerHTML=(this.data?.fleet||[]).map(n=>`<button type="button" data-pilot-drone="${esc(n.id)}" title="${esc(n.id)}"><i></i><b>${esc(this.name(n.id))}</b><small></small></button>`).join('');
  this.root.querySelector('[data-pilot-layout=all]').textContent=`${this.data.fleet.length}대 보기`;
  this.root.querySelector('[data-pilot-layout=pair]').disabled=this.data.fleet.length<2;this.rebuildPanes();
 }
 setLayout(layout,{preferRoles=false}={}){
  if(!['focus','pair','all'].includes(layout)||!this.data)return;
  this.focusDefaultPending=false;
  const previous=this.camera(this.keyFor(this.activePane)),id=this.ids()[this.activePane]||this.selectedId;
  this.selectedId=id;
  if(layout==='pair'){
   const plan=preferRoles?preferredComparisonPair(this.data.fleet,id,this.pair,target=>this.recordedRole(target)):null;
   this.pair=plan?.ids||[id,this.pair.find(n=>n!==id)||this.data.fleet.find(n=>n.id!==id)?.id].filter(Boolean);
   this.pairDefaultPending=Boolean(preferRoles&&!plan.rolesReady);
   this.selectedId=this.pair.includes(id)?id:this.pair[0];
  }else this.pairDefaultPending=false;
  this.layout=layout;this.activePane=layout==='all'?Math.max(0,this.data.fleet.findIndex(n=>n.id===id)):layout==='pair'?Math.max(0,this.pair.indexOf(this.selectedId)):0;
  const key=this.keyFor(this.activePane);if(!this.cameras.has(key))this.cameras.set(key,createCameraState({...previous}));
  this.rebuildPanes();this.syncModes();this.request();
  if(layout==='pair'&&preferRoles&&this.selectedId&&this.data.selectedNode!==this.selectedId)this.publishSelection(this.selectedId);
 }
 applyPendingFocusDefault(){
  if(!this.focusDefaultPending||!this.active||this.layout!=='focus'||!this.data)return;
  const plan=preferredFocusTarget(this.data.fleet,this.selectedId,id=>this.recordedRole(id));
  if(!plan.rolesReady)return;
  this.focusDefaultPending=false;
  if(plan.id&&plan.id!==this.selectedId){
   this.selectedId=plan.id;this.focusDefaultObserver=plan.id;this.cameras.delete(this.keyFor(0));this.rebuildPanes();
   if(this.data.selectedNode!==plan.id)this.publishSelection(plan.id);
  }
 }
 applyPendingComparisonDefault(){
  if(!this.pairDefaultPending||!this.active||this.layout!=='pair'||!this.data)return;
  const plan=preferredComparisonPair(this.data.fleet,this.selectedId,this.pair,id=>this.recordedRole(id));
  if(plan.rolesReady)this.setLayout('pair',{preferRoles:true});
 }
 activatePane(index){
  if(!Number.isInteger(index)||index<0||index>=this.ids().length)return;
  this.focusDefaultPending=false;
  if(this.layout==='pair')this.pairDefaultPending=false;
  this.activePane=index;const id=this.ids()[index];this.selectedId=id;
  if(this.data.selectedNode!==id)this.publishSelection(id);
  this.syncModes();this.request();
 }
 selectDrone(id){
  if(!this.data?.fleet.some(n=>n.id===id))return;
  this.focusDefaultPending=false;
  if(this.layout==='pair')this.pairDefaultPending=false;
  if(this.layout==='all')this.activePane=this.data.fleet.findIndex(n=>n.id===id);
  else if(this.layout==='pair'){
   const other=this.pair.findIndex((value,i)=>i!==this.activePane&&value===id);
   if(other>=0)this.pair[other]=this.pair[this.activePane];this.pair[this.activePane]=id;
  }
  this.selectedId=id;this.publishSelection(id);
  for(let i=0;i<this.panes.length;i++)this.panes[i].querySelector('select').value=this.ids()[i];
  this.syncModes();this.request();
 }
 publishSelection(id){
  const peer=this.data.selectedPeer===id?this.data.fleet.find(n=>n.id!==id)?.id:this.data.selectedPeer;
  this.onSelect({node:id,...(peer?{peer}: {})});
 }
 rebuildPanes(){
  const options=(this.data?.fleet||[]).map(n=>`<option value="${esc(n.id)}">${esc(this.name(n.id))} · ${esc(n.id)}</option>`).join('');
  this.panels.innerHTML=this.ids().map((id,index)=>`<article class="pv-pane" data-pilot-pane="${index}"><div class="pv-pane-heading"><label>드론 <select data-pilot-target="${index}" aria-label="${index+1}번 화면 드론">${options}</select></label><button type="button" data-pilot-focus="${index}" aria-label="${index+1}번 화면 크게 보기">크게</button></div><div class="pv-pane-state"></div><div class="pv-target-label"></div><div class="pv-height-ticks" aria-hidden="true"></div><div class="pv-pane-height"></div><div class="pv-pane-basis"></div><div class="pv-pane-missing" hidden>이 시각에 유효한 위치·고도 기록이 없습니다.</div></article>`).join('');
  this.panes=[...this.panels.children];this.panes.forEach((pane,i)=>{pane.querySelector('select').value=this.ids()[i];pane.querySelector('select').disabled=this.layout==='all';});
  this.root.dataset.layout=this.layout;this.panel.dataset.pilotLayout=this.layout;
 }
 syncModes(){
  this.toggle.querySelectorAll('[data-drone-view]').forEach(b=>b.setAttribute('aria-pressed',String((b.dataset.droneView==='pilot')===this.active)));
  this.root.querySelectorAll('[data-pilot-layout]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.pilotLayout===this.layout)));
  this.panes.forEach((p,i)=>p.setAttribute('data-active',String(i===this.activePane)));
  this.root.querySelector('.pv-active-label').textContent=`활성 시점 ${this.name(this.ids()[this.activePane])}`;
  this.root.dataset.selectedId=this.selectedId||'';this.root.dataset.runId=this.data?.runId||'';
  this.root.dataset.revision=this.data?.run?.revision||this.data?.run?.manifest?.bundle_revision||'';
  const pilotState={active:this.active,layout:this.layout,selectedId:this.selectedId,mini:this.mini,
   runId:this.data?.runId,revision:this.root.dataset.revision};
  const signature=JSON.stringify(pilotState);
  if(signature!==this.missionSignature){this.missionSignature=signature;this.panel.dispatchEvent(new CustomEvent('uav-pilot-state',{bubbles:true,detail:pilotState}));}
 }
 pointerDown(event){
  if(event.button!==0||event.target.closest('button,select,input,.pv-focus-rail'))return;
  const pane=event.target.closest('[data-pilot-pane]');if(!pane)return;
  focusPlaybackSurface(event,this.canvas,true);this.activatePane(Number(pane.dataset.pilotPane));
  this.pointer={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};this.stage.setPointerCapture(event.pointerId);
  event.preventDefault();
 }
 pointerMove(event){
  const pointer=this.pointer;if(!pointer||pointer.id!==event.pointerId)return;
  const dx=event.clientX-pointer.x,dy=event.clientY-pointer.y;pointer.x=event.clientX;pointer.y=event.clientY;
  if(Math.abs(dx)+Math.abs(dy)>.5)pointer.moved=true;
  const state=this.camera(this.keyFor(this.activePane));
  if(event.shiftKey)adjustCamera(state,{panDelta:[-dx*state.distance*.001,dy*state.distance*.001,0]});
  else adjustCamera(state,{yawDelta:-dx*.005,pitchDelta:dy*.004});
  this.request();
 }
 pointerEnd(event){if(this.pointer?.id===event.pointerId){this.pointer=null;if(this.stage.hasPointerCapture?.(event.pointerId))this.stage.releasePointerCapture(event.pointerId);this.request();}}
 request(){if(!this.active||this.disposed||document.hidden||this.raf)return;this.raf=requestAnimationFrame(now=>{this.raf=null;this.draw(now);});}
 draw(now){
  if(!this.active||!this.data||this.disposed)return;
  const data=this.data,figure=this.renderer.spec;
  const box=this.stage.getBoundingClientRect();if(box.width<1||box.height<1)return;
  if(!figure){this.showError('3D 건물 자료를 읽는 중입니다.');return;}
  if(this.readError){this.showError('드론 시점의 그래픽을 준비하지 못했습니다. 전체 지도에서 계속 확인할 수 있습니다. '+this.readError);return;}
  try{
   if(figure!==this.spec){this.gl.setScene(figure,data.scene);this.spec=figure;this.scene=data.scene;}
   this.root.querySelector('.pv-error').hidden=true;
   const nodes=new Map((data.position?.uavs||[]).map(n=>[n.id,n])),ids=this.ids();
   const views=[];
   for(let index=0;index<ids.length;index++){
    const id=ids[index],pane=this.panes[index],position=nodes.get(id),rect=pane.getBoundingClientRect();
    const viewport={x:rect.left-box.left,y:rect.top-box.top,width:rect.width,height:rect.height};
    const state=this.camera(this.keyFor(index)),camera=updateCamera(state,{positions:data.positions,id,time:data.time,position,now});
    const op=this.operation(id),role=this.recordedRole(id),paint=aircraftPaint(data.communication,id);
    const stage=op?.stage?.droneId===id?op.stage.label:role?.duty==='fixed_relay'?'고정 중계 역할':op?.progress?.label||'';
    pane.querySelector('.pv-pane-missing').hidden=Boolean(camera);pane.querySelector('.pv-target-label').hidden=!camera;
    pane.querySelector('.pv-pane-state').textContent=`${roleName(role)} · ${paint.description}`;
    pane.querySelector('.pv-pane-height').innerHTML=`실제 <b>${number(position?.z)} m</b>${finite(op?.selected?.targetHeight)?`<span>목표 ${number(op.selected.targetHeight)} m</span>`:''}${stage?`<small>${esc(stage)}</small>`:''}`;
    pane.querySelector('.pv-pane-basis').textContent=camera?.heading?.valid?(camera.heading.held?'이동 방향 유지 · 정지/수직 이동':'기록 이동 방향 기준'):'이동 방향 미확인 · 북쪽 기준';
    const label=pane.querySelector('.pv-target-label');label.textContent=this.name(id);label.style.setProperty('--pv-color',paint.color);
    if(camera)views.push({id,time:data.time,position:{x:position.x,y:position.y,z:position.z},viewport,camera,altitude:position.z,targetAltitude:op?.selected?.targetHeight??null,stage,role:roleName(role),status:paint.description,color:paint.color,index});
   }
   const drawing=this.gl.render(views,data,{ghost:this.ghost,pixelRatio:this.layout==='all'?1:Math.min(1.5,window.devicePixelRatio||1),width:box.width,height:box.height});
   for(const projection of drawing||[]){
    const view=views.find(v=>v.id===projection.id),p=projection.selectedProjection;if(!view)continue;
    const label=this.panes[view.index].querySelector('.pv-target-label');label.hidden=!p?.visible;
    if(p?.visible){label.style.left=`${p.x-view.viewport.x+14}px`;label.style.top=`${p.y-view.viewport.y-19}px`;}
    const ticks=this.panes[view.index].querySelector('.pv-height-ticks');
    ticks.innerHTML=this.layout==='all'?'':(projection.altitudeTicks||[]).filter(t=>t.visible&&t.height%20===0&&Math.abs(t.height-view.altitude)>=10&&t.y-view.viewport.y>70&&t.y-view.viewport.y<view.viewport.height-65)
     .map(t=>`<span style="left:${t.x-view.viewport.x+5}px;top:${t.y-view.viewport.y-5}px">${t.height}m</span>`).join('');
   }
   this.views=views;this.renderedTime=data.time;this.renderCount++;this.root.dataset.renderedTime=String(data.time);
   this.root.querySelector('.pv-clock').textContent=clock(data.time);
   const communication=data.communication;
   this.root.querySelector('.pv-network').textContent=communication?.connected===true?'전체 수색망 연결':communication?.connected===false?'전체 수색망 단절':'전체 수색망 기록 없음';
   this.root.querySelector('.pv-network').dataset.down=String(communication?.connected===false);
   this.root.querySelector('.pv-margin').textContent=finite(communication?.margin)?`${communication.margin>=0?'+':''}${communication.margin.toFixed(1)} dB`:'미산출';
   this.refreshReadouts();this.drawMiniMap();this.drawAltitudeTrend();this.syncModes();
   this.samples.push({time:data.time,ms:this.gl.snapshot().renderMs});if(this.samples.length>240)this.samples.shift();
   // Keep the original presentation's common evidence at this same time, even
   // while the overview Plotly camera is retained without drawing hidden frames.
   this.renderer.renderedTime=data.time;this.renderer.renderedRunId=data.runId;this.renderer.renderedData=data;
   selectedReadout(document.getElementById('bmSelectedStatus'),data.communication,data.selectedNode);
   this.renderer.wrap.dispatchEvent(new CustomEvent('uav-map-frame',{bubbles:true,detail:{data,renderer:this.renderer,renderedTime:data.time,pilot:true}}));
  }catch(error){this.readError=String(error.stack||error);this.showError('드론 시점 표시 오류 · 전체 지도는 계속 사용할 수 있습니다. '+error.message);}
 }
 showError(message){const host=this.root.querySelector('.pv-error');host.hidden=false;host.textContent=message;}
 refreshReadouts(){
  const data=this.data;
  for(const button of this.root.querySelectorAll('[data-pilot-drone]')){
   const id=button.dataset.pilotDrone,paint=aircraftPaint(data.communication,id),role=this.recordedRole(id);
   button.setAttribute('aria-pressed',String(id===this.selectedId));button.style.setProperty('--pv-color',paint.color);
   button.querySelector('small').textContent=roleName(role);button.title=`${this.name(id)} · ${id} · ${roleName(role)} · ${paint.description}`;
  }
  const active=this.views.find(v=>v.index===this.activePane),state=this.camera(this.keyFor(this.activePane));
  this.root.querySelector('#pilotDistance').value=String(state.distance);this.root.querySelector('.pv-distance output').textContent=`${state.distance.toFixed(0)} m`;
  this.root.querySelector('.pv-altitude-readout').innerHTML=active?`<strong>${esc(this.name(active.id))} · ${esc(active.role)}</strong><span>실제 고도 <b>${number(active.altitude)} m</b>${finite(active.targetAltitude)?` · 목표 ${number(active.targetAltitude)} m`:''}</span><small>${esc(active.stage)} · 드래그: 회전 / Shift+드래그: 이동 / 휠: 거리</small>`:'현재 시점의 위치·고도 기록을 확인할 수 없습니다.';
  this.root.querySelector('.pv-mini').hidden=!this.mini||this.layout!=='focus';
 }
 drawMiniMap(){
  const canvas=this.root.querySelector('#pilotMiniMap'),c=canvas.getContext('2d');canvas.width=240;canvas.height=175;c.clearRect(0,0,240,175);c.fillStyle='#102535';c.fillRect(0,0,240,175);
  const bounds=this.data.scene?.bounds;if(!Array.isArray(bounds)||bounds.length<4)return;
  const scale=Math.min(218/Math.max(1,bounds[2]-bounds[0]),149/Math.max(1,bounds[3]-bounds[1]));
  const x=v=>120+(v-(bounds[0]+bounds[2])/2)*scale,y=v=>87.5-(v-(bounds[1]+bounds[3])/2)*scale;
  c.fillStyle='#294451';c.strokeStyle='#45616d';c.lineWidth=.5;
  for(const building of this.data.scene.buildings||[])for(const polygon of geometryPolygons(building.geometry||building.geometry_local_m)){
   c.beginPath();for(const ring of polygon){ring.forEach((p,i)=>i?c.lineTo(x(p[0]),y(p[1])):c.moveTo(x(p[0]),y(p[1])));c.closePath();}c.fill('evenodd');c.stroke();
  }
  const nodes=new Map((this.data.position?.uavs||[]).filter(n=>finite(n.x)&&finite(n.y)).map(n=>[n.id,n]));
  c.strokeStyle='#69c9ce70';c.lineWidth=.8;
  for(const link of this.data.frame?.links||[]){const a=nodes.get(link.source),b=nodes.get(link.target);if(!a||!b||!link.available)continue;c.beginPath();c.moveTo(x(a.x),y(a.y));c.lineTo(x(b.x),y(b.y));c.stroke();}
  for(const [id,n]of nodes){c.fillStyle=aircraftPaint(this.data.communication,id).color;c.beginPath();c.arc(x(n.x),y(n.y),id===this.selectedId?4.7:3.1,0,Math.PI*2);c.fill();if(id===this.selectedId){c.strokeStyle='#fff';c.lineWidth=1.7;c.stroke();c.fillStyle='#effbff';c.font='bold 10px Arial';c.fillText(this.name(id),x(n.x)+7,y(n.y)-5);}}
  c.fillStyle='#a1bbc7';c.font='10px Arial';c.fillText('N ↑',215,15);
 }
 drawAltitudeTrend(){
  const canvas=this.root.querySelector('#pilotAltitudeTrend'),c=canvas.getContext('2d');canvas.width=330;canvas.height=78;c.clearRect(0,0,330,78);
  const view=this.views.find(v=>v.index===this.activePane);if(!view)return;
  const end=this.data.time,from=Math.max(0,end-30),points=[];
  for(const row of this.data.positions||[]){if(row.sample_time_s<from)continue;if(row.sample_time_s>end)break;const node=row.uavs?.find(n=>n.id===view.id);if(finite(node?.z))points.push([row.sample_time_s,node.z]);}
  points.push([end,view.altitude]);
  const targets=points.map(p=>[p[0],window.__UAV_OPERATIONS__?.getReadout?.(p[0],view.id)?.selected?.targetHeight]);
  const values=points.map(p=>p[1]).concat(targets.filter(p=>finite(p[1])).map(p=>p[1]));
  const low=Math.floor((Math.min(...values)-5)/5)*5,high=Math.ceil((Math.max(...values)+5)/5)*5;
  const X=t=>26+(t-from)/Math.max(5,end-from)*295,Y=z=>53-(z-low)/Math.max(10,high-low)*34;
  c.font='10px Arial';c.fillStyle='#a9c6d5';c.fillText('최근 고도 · 실선 실제 / 점선 목표 · m',28,11);c.fillText(`${high}`,0,22);c.fillText(`${low}`,0,56);
  c.strokeStyle='#355566';c.lineWidth=.7;for(const z of [low,high]){c.beginPath();c.moveTo(26,Y(z));c.lineTo(323,Y(z));c.stroke();}
  c.setLineDash([4,3]);c.strokeStyle='#f5dc9f';c.beginPath();let started=false;
  for(const p of targets){if(!finite(p[1])){started=false;continue;}if(started)c.lineTo(X(p[0]),Y(p[1]));else c.moveTo(X(p[0]),Y(p[1]));started=true;}c.stroke();c.setLineDash([]);
  c.strokeStyle='#5ee4db';c.lineWidth=1.8;c.beginPath();points.forEach((p,i)=>i?c.lineTo(X(p[0]),Y(p[1])):c.moveTo(X(p[0]),Y(p[1])));c.stroke();
  c.fillStyle='#e8ffff';c.beginPath();c.arc(X(end),Y(view.altitude),2.8,0,Math.PI*2);c.fill();c.fillStyle='#a9c6d5';c.fillText(`${from.toFixed(1)}초`,26,72);c.textAlign='right';c.fillText(`${end.toFixed(1)}초`,322,72);c.textAlign='left';
 }
 snapshot(){return {enabled:this.enabled,active:this.active,region:this.data?.region,runId:this.data?.runId,revision:this.data?.run?.revision||this.data?.run?.manifest?.bundle_revision,time:this.data?.time,
  layout:this.layout,selectedId:this.selectedId,activePane:this.activePane,paneCount:this.panes.length,renderedTime:this.renderedTime,contexts:this.gl?1:0,views:clone(this.views),
  renderCount:this.renderCount,renderer:this.gl?.snapshot(),samples:clone(this.samples),error:this.readError,manual:!!this.pointer,ghost:this.ghost,
  viewPreference:this.viewPreference,pairDefaultPending:this.pairDefaultPending,focusDefaultPending:this.focusDefaultPending};}
 dispose(){
  if(this.disposed)return;this.disposed=true;if(this.raf)cancelAnimationFrame(this.raf);this.raf=null;this.resize.disconnect();this.gl?.dispose();
  window.removeEventListener('blur',this.blur);document.removeEventListener('visibilitychange',this.visibility);this.toggle.remove();this.root.remove();
  this.surface.removeEventListener('click',this.overviewChoice,{capture:true});
  this.surface.classList.remove('pilot-layout-active');this.panel.classList.remove('pilot-mode');delete window.__UAV_PILOT_TEST__;
 }
}
