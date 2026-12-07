// Initial camera target comes from recorded duties, without changing replay data.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

(async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../replay_assets/drone_views.js'),'utf8').replace(/^import .*;\r?\n/gm,'');
 const {DroneViews,preferredFocusTarget,preferredComparisonPair}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
 const fleet=[{id:'s',role:'search'},{id:'fixed',role:'relay'},{id:'altitude',role:'relay'},{id:'mobile',role:'relay'}];
 const roles={s:{duty:'search'},fixed:{duty:'fixed_relay'},altitude:{duty:'altitude_relay'},mobile:{duty:'mobile_relay'}};
 const read=id=>roles[id];
 assert.equal(preferredFocusTarget(fleet,'fixed',read).id,'altitude');
 assert.equal(preferredFocusTarget(fleet,'fixed',read).rolesReady,true);
 const ordinary=id=>({duty:id==='s'?'search':'mobile_relay'});
 assert.equal(preferredFocusTarget(fleet,'fixed',ordinary).id,'fixed','No altitude role preserves the current valid target');
 assert.equal(preferredFocusTarget(fleet,'missing',ordinary).id,'fixed','Missing target falls back to an actual relay');
 assert.deepEqual(preferredComparisonPair(fleet,'altitude',[],read).ids,['fixed','altitude'],'The existing role comparison order remains unchanged');

 let available=false;
 global.window={__UAV_OPERATIONS__:{getRole:id=>available?read(id):null}};
 const published=[];
 const view=Object.assign(Object.create(DroneViews.prototype),{
  disposed:false,active:false,enabled:false,layout:'focus',identity:'',viewPreference:null,renderer:{viewMode:'3d'},
  cameras:new Map(),toggle:{hidden:false},pair:[],selectedId:null,
  setActive(on){this.active=on;},ensureFleet(){},syncModes(){},request(){},rebuildPanes(){},
  publishSelection(id){published.push(id);},
 });
 const frame=(id='one',node='fixed',mode='v21')=>({runId:id,run:{revision:'revision',manifest:{adapter_id:'team-halfsec',controller:'halfsec_planned_eight',mode}},
  fleet,positions:[{sample_time_s:0,uavs:[]}],scene:{},selectedNode:node});
 const original=frame();const saved=JSON.stringify(original);
 view.update(original);
 assert.equal(view.selectedId,'fixed');assert.equal(view.focusDefaultPending,true);
 available=true;view.update(original);
 assert.equal(view.selectedId,'altitude','Late recorded roles resolve the default once');
 assert.equal(view.focusDefaultPending,false);assert.deepEqual(published,['altitude']);
 assert.equal(JSON.stringify(original),saved,'Camera defaults never mutate the incoming frame');
 view.update(frame('one','altitude'));
 view.update(frame('one','mobile'));
 assert.equal(view.selectedId,'mobile','A subsequent external user selection remains authoritative');

 available=false;view.update(frame('two'));
 assert.equal(view.focusDefaultPending,true,'Each different flight gets its own initial default');
 view.update(frame('two','mobile'));
 available=true;view.update(frame('two','mobile'));
 assert.equal(view.selectedId,'mobile','A user selection before role delivery is never overwritten');
 assert.equal(view.focusDefaultPending,false);

 view.update(frame('three','fixed','nominal'));
 assert.equal(view.focusDefaultPending,false,'Baseline flights do not await unsupported operational duties');
 assert.equal(view.selectedId,'fixed');
 console.log('PASS default altitude camera: recorded role priority, late roles, manual selection, per-flight reset, baseline fallback and unchanged role comparison');
})().catch(error=>{console.error(error);process.exitCode=1;});
