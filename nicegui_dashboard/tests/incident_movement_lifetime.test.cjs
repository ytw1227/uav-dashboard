const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
(async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../replay_assets/incident_movement_lifetime.js'),'utf8');
 const {retainedIncidentMovements:visible,incidentMovementLayer:layer,incidentMovementSummary:summary,
  focusedIncidentMovementLayers:focus,retainIncidentMovements:retain}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
 const execution=(id,command,start,drone='r1',points=null)=>({id,drone_id:drone,source:'native_execution_counterfactual',
  command_s:command,received_s:command+.3,start_s:start,end_s:start+.2,
  points:points||[{time_s:start,x:1,y:2,z:50},{time_s:start+.1,x:1.1,y:2,z:50},{time_s:start+.2,x:1.3,y:2,z:50}]});
 const first=execution('one',11,12),second=execution('two',19,20,'r2');
 const event={start_s:10,end_s:30,recovery_s:30,window:[0,45],executed_movements:[first,second],
  interventions:[{time_s:11,relay:'r3',outcome_available_s:12,moved_m:999}]};
 const original=JSON.stringify(event),context={event,run:{overview:{positions:[]}}};
 assert.deepEqual(visible(event,12),[],'No movement before there are two actual execution samples');
 assert.deepEqual(visible(event,12.1),[first],'A partially executed native leg is already observable');
 assert.deepEqual(visible(event,29),[first,second],'Confirmed execution legs remain after later general flight');
 assert.deepEqual(visible(event,45),[first,second],'Execution persists through the selected incident observation tail');
 assert.deepEqual(visible(event,45.1),[],'Execution cannot outlive this incident');
 assert.deepEqual(visible(event,11.9),[],'Rewinding hides execution not yet observed');
 assert.deepEqual(visible({...event,executed_movements:undefined},25),[],'A command and position change alone never generate a correction arrow');
 assert.deepEqual(visible({...event,executed_movements:[{...first,source:'position_difference'}]},25),[],'Unverified provenance is never substituted');
 assert.deepEqual(visible({...event,executed_movements:[{...first,received_s:12.1}]},25),[],'Pre-reception movement is rejected');
 assert.deepEqual(visible({...event,executed_movements:[first,first]},25),[first],'Duplicate execution IDs cannot duplicate arrows');
 const partial=layer(context,12.1),complete=layer(context,12.2),later=layer(context,19);
 assert.deepEqual(partial.x,[1,1.1,null],'The partial path uses actual samples without a speculative arrowhead');
 assert.deepEqual(complete.x.slice(0,6),[1,1.1,null,1.1,1.3,null],'Every shaft point is an actual execution sample');
 assert.equal(complete.x.length,12,'The completed path gains only two small direction-marker wings');
 assert.deepEqual(later,complete,'Later ordinary flight never grows the executed path');
 assert.ok(Math.max(...complete.x.filter(Number.isFinite))-1.3<.1,'Arrowhead decorations remain small');
 const points=summary(event,12.1,'r1').points;
 assert.deepEqual(points.map(p=>p.time_s),[12,12.1],'Snapshots cannot expose future execution points');
 assert.ok(Math.abs(summary(event,25,'r1').distanceM-.3)<1e-12,'Only the actual execution path contributes distance');
 const gap=execution('gap',11,12,'r1',[{time_s:12,x:0,y:0,z:50},{time_s:12.1,x:1,y:0,z:50},
  {time_s:12.3,x:20,y:0,z:50},{time_s:12.4,x:21,y:0,z:50}]);gap.end_s=12.4;
 const gaps=layer({event:{...event,executed_movements:[gap]}},25);
 assert.deepEqual(gaps.x.slice(0,6),[0,1,null,20,21,null],'A missing observation is a path break, never a fabricated shortcut');
 const layers=[{meta:{role:'actualTrack'},line:{color:'#b68cff'},...layer(context,25)},
  {meta:{role:'lostLinks'},x:[1,2],y:[1,2],z:[50,50]}];
 const focused=focus(context,25,layers,'r2');
 assert.deepEqual([...new Set(focused.find(t=>t.meta.role==='actualTrack').customdata.filter(Boolean))],['r2']);
 assert.strictEqual(focused.find(t=>t.meta.role==='lostLinks'),layers[1],'Other network overlays keep their original data');
 assert.deepEqual(focus(context,25,layers,'r4').find(t=>t.meta.role==='actualTrack').x,[],'A focused nonrecipient cannot show other relays movements');
 context.map={isConnected:true,_fullLayout:{},data:[{meta:{role:'drones'}},{meta:{role:'actualTrack'}}]};
 const calls=[];await retain({restyle:async(...args)=>calls.push(args)},context,25,()=>{throw Error('Must not infer from ordinary replay positions')});
 assert.deepEqual(calls[0][2],[1]);assert.deepEqual(calls[0][1].x,[layer(context,25).x],'Only the movement layer changes');
 assert.equal(JSON.stringify(event),original,'Recorded execution and research actions stay immutable');
 console.log('PASS executed incident movements: provenance, actual samples, partial execution, persistence, rewind, gaps, no general-flight fallback, selected-drone isolation, small heads');
})().catch(error=>{console.error(error);process.exitCode=1});
