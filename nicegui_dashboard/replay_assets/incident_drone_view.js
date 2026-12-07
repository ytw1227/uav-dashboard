// One incident-local camera over the immutable event player's own replay clock.
import {DroneViewGL} from './drone_view_gl.js';
import {createCameraState,defaultCameraSettings,updateCamera,adjustCamera,resetFollow} from './drone_camera_math.js';
import {positionAt,intervalAt} from './render.js';
import {commAt} from './comm_state.js';
import {aircraftPaint} from './map_status.js';
import {droneMapLabel} from './map3d.js';
import {focusedIncidentMovementLayers,incidentMovementSummary} from './incident_movement_lifetime.js';

const finite=Number.isFinite;
const clone=value=>value==null?null:JSON.parse(JSON.stringify(value));
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=value=>finite(value)?value.toLocaleString('ko-KR',{maximumFractionDigits:1}):'—';
const nonzero=value=>Array.isArray(value)&&value.length>=2&&value.every(finite)&&Math.hypot(...value)>1e-6;
const identity=c=>({runId:c?.run?.id,revision:c?.run?.revision,eventId:c?.event?.id,region:c?.run?.region});

export function createIncidentDroneView(){
 let context=null,host=null,dialog=null,root=null,controls=null,gl=null,resize=null,raf=null,epoch=0;
 let mode='overview',nativeMode='overview',selectedId=null,selectionReason='',cameraState=null,camera=null,currentTime=null,renderedTime=null,visualTime=null,renderedVisualTime=null;
 let scene=null,ghost=false,pointer=null,error=null,position=null,readout=null,role=null,renderCount=0;
 let defaultPending=false,manualSelection=false,roleFrameListener=null,incidentLayers=[],cameraSnap=false,waitingForSeek=false;
 let movementState={droneIds:[],segmentCount:0,distanceM:0,points:[]};
 const el=name=>root?.querySelector('[data-ip="'+name+'"]');
 const sameOperations=()=>{const s=globalThis.uavReplay?.snapshot?.();return s?.run_id===context?.run.id&&s?.revision===context?.run.revision;};
 const getRole=id=>sameOperations()?globalThis.__UAV_OPERATIONS__?.getRole?.(id):null;
 const operation=id=>sameOperations()?globalThis.__UAV_OPERATIONS__?.getReadout?.(currentTime,id):null;
 const fleet=()=>context?.run.manifest.fleet||[];
 const name=id=>droneMapLabel(id,fleet());
 const roleLabel=id=>getRole(id)?.label||(fleet().find(n=>n.id===id)?.role==='relay'?'중계':'수색');
 const withinWindow=a=>finite(a.time_s)&&(!Array.isArray(context?.event.window)||
  a.time_s>=context.event.window[0]&&a.time_s<=context.event.window[1]);
 const actions=()=>[...(context?.event.prior_interventions||[]),...(context?.event.interventions||[])]
  .filter(withinWindow).sort((a,b)=>a.time_s-b.time_s);
 function defaultTarget(){
  const valid=id=>fleet().some(n=>n.id===id);
  const altitude=fleet().find(n=>getRole(n.id)?.duty==='altitude_relay');
  if(altitude)return {id:altitude.id,reason:'이 비행의 고도 조정 중계기 · 원하는 기체로 바꿀 수 있습니다'};
  const receivedAction=a=>withinWindow(a)&&valid(a.relay)&&a.command_received===true&&nonzero(a.applied_correction)&&
   a.executed_as_requested!==false&&a.motion_guard_blocked!==true;
  const received=(context.event.interventions||[]).find(receivedAction);
  if(received)return {id:received.relay,reason:'선택 사건 구간에서 보정 명령 수신이 기록된 기체'};
  const prior=(context.event.prior_interventions||[]).find(receivedAction);
  if(prior)return {id:prior.relay,reason:'사건 직전 관찰 구간에서 보정 수신이 기록된 기체'};
  if(valid(context.event.focus_relay))return {id:context.event.focus_relay,reason:'선택 사건의 분석 대상 중계기'};
  const relay=fleet().find(n=>n.role==='relay')||fleet()[0];
  return {id:relay?.id,reason:'선택 사건의 비행 기록 · 원하는 기체를 바꿀 수 있습니다'};
 }
 function expectsOperations(){
  const m={...context?.run.manifest?.metadata,...context?.run.manifest};
  return m.adapter_id==='team-halfsec'&&m.controller==='halfsec_planned_eight'&&['v21','v21_halfsec'].includes(m.mode);
 }
 const rolesReady=()=>fleet().length>0&&fleet().every(n=>typeof getRole(n.id)?.duty==='string');
 function stopRoleListener(){
  if(roleFrameListener)document.removeEventListener('uav-map-frame',roleFrameListener);
  roleFrameListener=null;
 }
 function refreshDefault(){
  if(!context||!root)return;
  const select=root.querySelector('[data-incident-pilot-drone]');
  if(defaultPending&&!manualSelection){
   const choice=defaultTarget();
   if(choice.id!==selectedId){selectedId=choice.id;cameraState=createCameraState(defaultCameraSettings(scene));}
   selectionReason=choice.reason;if(select)select.value=selectedId;
  }
  if(rolesReady()){
   for(const option of select?.options||[]){const label=name(option.value)+' · '+roleLabel(option.value);if(option.textContent!==label)option.textContent=label;}
   defaultPending=false;stopRoleListener();
  }
 }
 function waitForRoles(){
  if(!defaultPending)return;
  const expected=identity(context);
  roleFrameListener=event=>{
   if(!context||context.run.id!==expected.runId||context.run.revision!==expected.revision||context.event.id!==expected.eventId)return;
   const data=event.detail?.data,revision=data?.run?.revision||data?.run?.manifest?.bundle_revision;
   if(data?.runId!==expected.runId||revision!==expected.revision||!sameOperations())return;
   refreshDefault();request();
  };
  document.addEventListener('uav-map-frame',roleFrameListener);
 }
 function clear(){
  if(context){delete context.onPresentationFrame;delete context.presentationMode;}
  stopRoleListener();defaultPending=false;manualSelection=false;incidentLayers=[];waitingForSeek=false;
  movementState={droneIds:[],segmentCount:0,distanceM:0,points:[]};
  epoch++;if(raf)cancelAnimationFrame(raf);raf=null;resize?.disconnect();resize=null;gl?.dispose();gl=null;
  if(pointer&&el('stage')?.hasPointerCapture?.(pointer.id))el('stage').releasePointerCapture(pointer.id);
  pointer=null;host?.classList.remove('incident-pilot-active');dialog?.classList.remove('incident-drone-enabled','incident-pilot-mode');
  root?.remove();controls?.remove();root=null;controls=null;context=null;host=null;dialog=null;
  mode='overview';nativeMode='overview';selectedId=null;camera=null;cameraState=null;currentTime=null;renderedTime=null;visualTime=null;renderedVisualTime=null;position=null;readout=null;role=null;error=null;scene=null;
 }
 function request(){
  if(!context||mode!=='pilot'||raf||waitingForSeek||!dialog?.open)return;
  const ticket=epoch;raf=requestAnimationFrame(now=>{raf=null;if(ticket===epoch)draw(now);});
 }
 function setMode(next){
  if(!context||!['overview','pilot','2d'].includes(next))return;
  mode=next;context.presentationMode=next;pointer=null;host.classList.toggle('incident-pilot-active',next==='pilot');dialog.classList.toggle('incident-pilot-mode',next==='pilot');root.hidden=next!=='pilot';
  for(const button of controls.querySelectorAll('[data-incident-view]'))button.setAttribute('aria-pressed',String(button.dataset.incidentView===next));
  if(next==='pilot')request();
  else{
   if(raf)cancelAnimationFrame(raf);raf=null;
   if(next!==nativeMode){
    nativeMode=next;
    document.getElementById(next==='2d'?'incidentCameraTop':'incidentCameraOblique')?.click();
   }
  }
  context.onPresentationModeChange?.();
 }
 function setContext(c){
  clear();if(!c?.map||!c.run?.overview?.positions?.length||!c.run.manifest?.fleet?.length||!c.spec)return;
  // Earlier archival figures have no native top/oblique camera contract. Keep
  // their original controls rather than presenting nonfunctional view buttons.
  if(!document.getElementById('incidentCameraTop')||!document.getElementById('incidentCameraOblique'))return;
  context=c;host=c.map.parentElement;dialog=c.map.closest('dialog');
  if(!host||!dialog){clear();return;}
  visualTime=finite(c.visualTime)?c.visualTime:c.t;
  c.onPresentationFrame=frame=>{
   if(context!==c)return;
   currentTime=frame.recordTime;visualTime=frame.time;
   if(frame.seek){incidentLayers=[];cameraSnap=true;waitingForSeek=true;if(raf)cancelAnimationFrame(raf);raf=null;}
   request();
  };
  scene={bounds:c.spec.visual_metadata?.bounds,coordinate_system:c.spec.visual_metadata?.coordinate_system};
  if(!Array.isArray(scene.bounds)){
   const trace=c.spec.data?.find(t=>t.meta?.role==='buildings');
   const xs=(trace?.x||[]).filter(finite),ys=(trace?.y||[]).filter(finite);
   if(xs.length&&ys.length)scene.bounds=[xs.reduce((a,b)=>Math.min(a,b),Infinity),ys.reduce((a,b)=>Math.min(a,b),Infinity),
    xs.reduce((a,b)=>Math.max(a,b),-Infinity),ys.reduce((a,b)=>Math.max(a,b),-Infinity)];
  }
  cameraState=createCameraState(defaultCameraSettings(scene));
  const choice=defaultTarget();selectedId=choice.id;selectionReason=choice.reason;
  defaultPending=expectsOperations()&&!rolesReady();manualSelection=false;
  controls=document.createElement('div');controls.className='incident-drone-views';controls.setAttribute('role','group');controls.setAttribute('aria-label','사건 지도 보기 방식');
  controls.innerHTML='<button type="button" data-incident-view="overview" aria-pressed="true">3D(위에서)</button><button type="button" data-incident-view="pilot" aria-pressed="false">3D(드론 시점)</button><button type="button" data-incident-view="2d" aria-pressed="false">2D</button>';
  host.closest('.incident-spatial')?.querySelector('.incident-card-head')?.after(controls);
  controls.addEventListener('click',e=>{const button=e.target.closest('[data-incident-view]');if(button)setMode(button.dataset.incidentView);});
  root=document.createElement('section');root.className='incident-pilot-root';root.hidden=true;
  root.innerHTML=`<header class="ip-heading"><label>집중할 드론 <select data-incident-pilot-drone aria-label="사건에서 집중할 드론"></select></label><div><button type="button" data-ip-action="follow">후방 추적으로 복귀</button><button type="button" data-ip-action="ghost" aria-pressed="false">건물 연하게</button></div></header>
   <div class="ip-selection-reason" data-ip="reason"></div><div class="ip-stage" data-ip="stage"><canvas data-ip="canvas" aria-label="선택 사건의 한 기체 후방 3D 시점"></canvas><div class="ip-view-label"><b data-ip="name"></b><span data-ip="role"></span></div><div class="ip-camera-guide">기록된 이동 방향 기준의 후방 시점 · 실제 기수 영상이 아닙니다</div><div class="ip-time" data-ip="time"></div><div class="ip-error" data-ip="error" role="status" hidden></div><aside class="ip-mini"><b>전체 편대 · 위에서</b><canvas data-ip="mini" aria-label="선택 사건 시각의 편대 전체 지도"></canvas></aside></div>
   <footer class="ip-footer"><div><strong data-ip="height"></strong><span data-ip="target"></span><small data-ip="stage-text"></small></div><label>추적 거리 <input type="range" data-ip="distance" aria-label="사건 드론 시점 추적 거리" min="5" max="150" step="1"><output data-ip="distance-value"></output></label><p data-ip="correction"></p><small class="ip-gesture">드래그: 회전 · Shift+드래그: 이동 · 휠: 거리 · 사건 재생은 계속됩니다.</small></footer>`;
  host.append(root);dialog.classList.add('incident-drone-enabled');
  const select=root.querySelector('[data-incident-pilot-drone]');
  for(const node of fleet()){const o=document.createElement('option');o.value=node.id;o.textContent=name(node.id)+' · '+roleLabel(node.id);select.append(o);}
  select.value=selectedId;select.addEventListener('change',()=>{manualSelection=true;selectedId=select.value;selectionReason='직접 선택한 기체';cameraState=createCameraState(defaultCameraSettings(scene));request();});
  root.addEventListener('click',e=>{const action=e.target.closest('[data-ip-action]')?.dataset.ipAction;if(action==='follow'){resetFollow(cameraState);request();}if(action==='ghost'){ghost=!ghost;e.target.closest('button').setAttribute('aria-pressed',String(ghost));request();}});
  el('distance').addEventListener('input',e=>{cameraState.distance=Number(e.target.value);request();});
  const stage=el('stage');
  stage.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('button,select,input,.ip-mini'))return;pointer={id:e.pointerId,x:e.clientX,y:e.clientY};stage.setPointerCapture(e.pointerId);});
  stage.addEventListener('pointermove',e=>{if(pointer?.id!==e.pointerId)return;const dx=e.clientX-pointer.x,dy=e.clientY-pointer.y;pointer.x=e.clientX;pointer.y=e.clientY;if(e.shiftKey)adjustCamera(cameraState,{panDelta:[-dx*cameraState.distance*.001,dy*cameraState.distance*.001,0]});else adjustCamera(cameraState,{yawDelta:-dx*.005,pitchDelta:dy*.004});request();});
  const end=e=>{if(pointer?.id!==e.pointerId)return;pointer=null;if(stage.hasPointerCapture(e.pointerId))stage.releasePointerCapture(e.pointerId);request();};
  stage.addEventListener('pointerup',end);stage.addEventListener('pointercancel',end);stage.addEventListener('lostpointercapture',()=>{pointer=null;});
  stage.addEventListener('wheel',e=>{e.preventDefault();adjustCamera(cameraState,{zoomFactor:Math.exp(Math.max(-150,Math.min(150,e.deltaY))*.0015)});request();},{passive:false});
  stage.addEventListener('contextmenu',e=>e.preventDefault());
  resize=new ResizeObserver(request);resize.observe(stage);ghost=false;waitForRoles();update(c,c.t);setMode('pilot');
 }
 function correctionAt(t){
  const action=actions().filter(a=>a.relay===selectedId&&a.time_s<=t).at(-1);
  if(!action)return '현재 시각까지 이 기체의 보정 명령 기록 없음';
  const vector=action.applied_correction||action.command;
  const target=Array.isArray(vector)?' · 대형 목표 보정 ('+vector.slice(0,2).map(num).join(', ')+') m':'';
  const delivered=finite(action.delivered_at_s)?action.delivered_at_s:action.time_s;
  if(action.command_received!==true||t<delivered)return num(action.time_s)+'초 보정 명령 선택'+target+' · 이 시각에는 수신 미확인';
  const execution=incidentMovementSummary(context.event,t,selectedId);
  if(execution.segmentCount)return num(delivered)+'초 보정 수신'+target+
   ' · 이 사건의 보정 실행 이동 '+execution.segmentCount+'구간 · '+num(execution.distanceM)+' m';
  if(context.event.movement_recording_status==='available')return num(delivered)+'초 보정 수신'+target+
   ' · 현재 시각까지 확인된 보정 실행 이동 없음';
  return num(delivered)+'초 보정 수신'+target+' · 보정 실행 이동 기록 없음';
 }
 function draw(now){
  if(!context||mode!=='pilot'||!dialog?.open)return;
  refreshDefault();
  const box=el('stage').getBoundingClientRect(),t=currentTime,poseTime=visualTime??t;if(box.width<1||box.height<1)return;
  try{
   if(!gl){gl=new DroneViewGL(el('canvas'));gl.setScene(context.spec,scene);}
   const current=positionAt(context.run.overview.positions,poseTime),frame=intervalAt(context.run.overview.rf_frames,t);
   position=current.uavs.find(n=>n.id===selectedId)||null;readout=operation(selectedId);role=getRole(selectedId);
   camera=updateCamera(cameraState,{positions:context.run.overview.positions,id:selectedId,time:poseTime,position,now,snap:cameraSnap});cameraSnap=false;
   if(!camera)throw new Error('이 시각의 선택 기체 위치·고도 기록이 없습니다.');
   const run={...context.run,runId:context.run.id};
   const peer=context.event.default_pair?.observer===selectedId?context.event.default_pair?.peer:context.event.default_pair?.observer;
   const communication=commAt(run,frame,t,selectedId,peer);
   const focusedLayers=focusedIncidentMovementLayers(context,t,incidentLayers,selectedId);
   movementState=incidentMovementSummary(context.event,t,selectedId);
   const data={position:current,frame,communication,selectedNode:selectedId,selectedPeer:peer,layers:{links:true},incidentLayers:focusedLayers};
   gl.render([{id:selectedId,time:poseTime,viewport:{x:0,y:0,width:box.width,height:box.height},camera}],data,{ghost,width:box.width,height:box.height,pixelRatio:Math.min(1.5,window.devicePixelRatio||1)});
   el('reason').textContent=selectionReason;
   el('name').textContent=name(selectedId);el('role').textContent=roleLabel(selectedId)+' · '+aircraftPaint(communication,selectedId).description;
   el('time').textContent=num(poseTime)+'초';el('height').textContent='실제 고도 '+num(position.z)+' m';
   el('target').textContent=finite(readout?.selected?.targetHeight)?'기록된 목표 '+num(readout.selected.targetHeight)+' m':'';
   el('stage-text').textContent=readout?.stage?.droneId===selectedId?readout.stage.label:role?.duty==='fixed_relay'?'고정 중계 역할':readout?.progress?.label||'';
   el('distance').value=String(cameraState.distance);el('distance-value').textContent=Math.round(cameraState.distance)+' m';
   el('correction').textContent=correctionAt(t);el('error').hidden=true;
   drawMini(current,frame,communication);renderedTime=t;renderedVisualTime=poseTime;renderCount++;error=null;root.dataset.renderedTime=String(t);
  }catch(e){error=String(e.message||e);el('error').hidden=false;el('error').textContent='드론 시점을 표시할 수 없습니다. 3D(위에서) 또는 2D를 이용해 주세요. '+error;}
 }
 function drawMini(current,frame,communication){
  const canvas=el('mini'),draw=canvas.getContext('2d');canvas.width=200;canvas.height=145;
  draw.fillStyle='#102535';draw.fillRect(0,0,200,145);const b=scene.bounds;if(!Array.isArray(b))return;
  const scale=Math.min(180/Math.max(1,b[2]-b[0]),125/Math.max(1,b[3]-b[1]));
  const X=x=>100+(x-(b[0]+b[2])/2)*scale,Y=y=>72.5-(y-(b[1]+b[3])/2)*scale;
  const outline=context.spec.data?.find(t=>t.meta?.role==='buildingOutlines');
  draw.strokeStyle='#3b5769';draw.lineWidth=.7;draw.beginPath();let pen=false;
  for(let i=0;i<(outline?.x?.length||0);i++){const x=outline.x[i],y=outline.y[i];if(!finite(x)||!finite(y)){pen=false;continue;}if(pen)draw.lineTo(X(x),Y(y));else draw.moveTo(X(x),Y(y));pen=true;}draw.stroke();
  const nodes=new Map(current.uavs.filter(n=>finite(n.x)&&finite(n.y)).map(n=>[n.id,n]));
  draw.strokeStyle='#71c8d45c';draw.lineWidth=.8;
  for(const edge of frame?.links||[]){const a=nodes.get(edge.source),z=nodes.get(edge.target);if(!edge.available||!a||!z)continue;draw.beginPath();draw.moveTo(X(a.x),Y(a.y));draw.lineTo(X(z.x),Y(z.y));draw.stroke();}
  for(const [id,n]of nodes){draw.fillStyle=aircraftPaint(communication,id).color;draw.beginPath();draw.arc(X(n.x),Y(n.y),id===selectedId?4:2.7,0,Math.PI*2);draw.fill();if(id===selectedId){draw.strokeStyle='#fff';draw.lineWidth=1.5;draw.stroke();draw.font='bold 10px Arial';draw.fillStyle='#effaff';draw.fillText(name(id),X(n.x)+6,Y(n.y)-5);}}
  draw.fillStyle='#9db8c7';draw.font='10px Arial';draw.fillText('N ↑',172,13);
 }
 function update(c,time){
  if(!context||c.run?.id!==context.run.id||c.run?.revision!==context.run.revision||c.event?.id!==context.event.id)return;
  if(time!==c.t)return; // A completed old plot must not rewind a seek or the RAF clock.
  context=c;currentTime=finite(time)?time:c.t;
  // Freeze the small semantic paths at the same completed map-hook time. The
  // native player can advance its live Plotly arrays before our next RAF draw.
  incidentLayers=(c.map.data||[]).filter(trace=>['lostLinks','actualTrack','recoveryPath','trackedPath'].includes(trace.meta?.role)&&trace.visible!==false)
   .map(trace=>({meta:{role:trace.meta.role},visible:trace.visible,line:{...trace.line},
    x:Array.from(trace.x||[]),y:Array.from(trace.y||[]),z:Array.from(trace.z||[]),customdata:Array.from(trace.customdata||[])}));
  waitingForSeek=false;refreshDefault();request();
 }
 const api={setContext,update,clear,snapshot:()=>({initialized:Boolean(context),active:mode==='pilot'&&Boolean(context),mode,nativeMode,...identity(context),
  time:currentTime,renderedTime,visualTime,renderedVisualTime,selectedId,selectionReason,position:clone(position),camera:camera?{...clone(camera),yawOffset:cameraState?.yawOffset,panOffset:clone(cameraState?.panOffset)}:null,
  actualHeight:position?.z,targetHeight:readout?.selected?.targetHeight??null,role:clone(role),manual:Boolean(pointer),ghost,defaultPending,manualSelection,
  movementDroneIds:[...movementState.droneIds],movementSegmentCount:movementState.segmentCount,movementDistanceM:movementState.distanceM,movementPoints:clone(movementState.points),
  viewport:gl?.snapshot().viewport,renderer:gl?.snapshot()||null,renderCount,error})};
 globalThis.__UAV_INCIDENT_PILOT_TEST__={snapshot:api.snapshot};return api;
}
