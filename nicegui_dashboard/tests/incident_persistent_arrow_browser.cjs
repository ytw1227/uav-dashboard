// Read-only acceptance against an isolated candidate with verified execution records.
// node this.cjs CANDIDATE_URL OUTPUT_DIRECTORY [RESULT_DATA_ROOT]
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const [argumentURL,output='test-results/incident-persistent-arrow',dataArgument]=process.argv.slice(2);
const url=argumentURL||process.env.BASE_URL;
const dataRoot=dataArgument||process.env.UAV_TEST_DATA_ROOT||path.resolve(__dirname,'../../../tmp/nicegui_part3/service-data');
assert.ok(url);assert.notEqual(new URL(url).port,'8092','Use an isolated candidate');
const close=(a,b,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<=2e-5,`${label}: ${a} != ${b}`);
(async()=>{
 fs.mkdirSync(output,{recursive:true});const report={cases:[],errors:[],mutationRequests:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'incident-persistent-arrow.json'),JSON.stringify(report,null,2));
 const pass=(name,details={})=>{report.cases.push({name,status:'passed',...details});save();console.log('PASS '+name)};
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 let page,altitudeId,executions,original;
 const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
 const pilot=()=>page.evaluate(()=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot());
 const trace=()=>page.evaluate(()=>{
  const layer=document.getElementById('incidentMap')?.data?.find(t=>t.meta?.role==='actualTrack');
  if(!layer)return {points:[],count:0};const points=[];
  for(let i=0;i<(layer.x?.length||0);i++)if([layer.x[i],layer.y[i],layer.z[i]].every(Number.isFinite))points.push([layer.x[i],layer.y[i],layer.z[i],layer.customdata?.[i]??null]);
  return {points,count:points.length,color:layer.line?.color,visible:layer.visible!==false};
 });
 async function digest(){return page.evaluate(async()=>{
  const s=window.__SWARM_DEBUG__.state,values={positions:s.overview.positions,rf:s.overview.rf_frames,events:s.events,metrics:s.manifest.final_metrics};
  return Object.fromEntries(await Promise.all(Object.entries(values).map(async([key,value])=>[key,[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))].map(v=>v.toString(16).padStart(2,'0')).join('')])));
 })}
 async function choice(number,selector='#incidentQuickSelect'){
  const value=await page.locator(selector).evaluate((select,number)=>[...select.options].find(o=>new RegExp('^사건\\s*'+number+'(?:\\D|$)').test(o.textContent))?.value,number);
  assert.ok(value,`Incident ${number} exists`);return value;
 }
 async function waitIncident(eventId){
  await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
  await page.waitForFunction(({eventId,altitudeId})=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.eventId===eventId&&s.mode==='pilot'&&s.selectedId===altitudeId&&!s.defaultPending&&s.renderedTime===s.time;},{eventId,altitudeId});
 }
 async function seek(time){
  await page.locator('#incidentTime').evaluate((e,t)=>{e.value=String(t);e.dispatchEvent(new Event('input',{bubbles:true}));},time);
  await page.waitForFunction(t=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.time===t&&Number(document.getElementById('incidentDialog')?.dataset.renderedCursor)===t&&(s.mode!=='pilot'||s.renderedTime===t);},time);
 }
 async function selectAircraft(id){
  const before=(await pilot()).renderCount;
  await page.locator('[data-incident-pilot-drone]').selectOption(id);
  await page.waitForFunction(({id,before})=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.selectedId===id&&s.renderCount>before&&s.renderedTime===s.time;},{id,before});
 }
 async function mode(name){
  await page.locator(`[data-incident-view="${name}"]`).click();
  await page.waitForFunction(name=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.mode===name&&(name!=='pilot'||s.renderedTime===s.time);},name);
 }
 function expectedPoints(drone,time){return executions.filter(s=>s.drone_id===drone).flatMap(s=>s.points.filter(p=>p.time_s<=time+1e-6).map(p=>({segment_id:s.id,drone_id:s.drone_id,...p})))}
 function checkPoints(state,drone,time){
  const expected=expectedPoints(drone,time),actual=state.movementPoints;
  // A leg's initial stationary point becomes visible once its first motion sample arrives.
  const presentIds=new Set(actual.map(p=>p.segment_id));
  const comparable=expected.filter(p=>presentIds.has(p.segment_id));
  assert.equal(actual.length,comparable.length,'Rendered path contains exactly the observed execution samples');
  actual.forEach((p,i)=>{assert.equal(p.segment_id,comparable[i].segment_id);assert.equal(p.drone_id,drone);for(const k of ['time_s','x','y','z'])close(p[k],comparable[i][k],`native execution ${k}`)});
  assert.deepEqual(state.movementDroneIds,actual.length?[drone]:[]);
  assert.ok(actual.every(p=>p.time_s<=time+1e-6),'No future movement samples');
 }
 async function checkReplayPositions(state){
  const values=state.movementPoints.filter(p=>Math.abs(p.time_s*2-Math.round(p.time_s*2))<1e-6);
  const saved=await page.evaluate(values=>{const positions=window.__SWARM_DEBUG__.state.overview.positions;return values.map(p=>{
   const frame=positions.find(row=>Math.abs((row.sample_time_s??row.time_s)-p.time_s)<1e-6);return frame?.uavs.find(n=>n.id===p.drone_id)||null;
  })},values);
  values.forEach((p,i)=>{assert.ok(saved[i],'Native half-second position exists');for(const key of ['x','y','z'])close(p[key],saved[i][key],'Original replay '+key)});
 }
 async function shot(name){const destination=path.join(output,name+'.png');await page.locator('#incidentDialog').screenshot({path:destination});report.screenshots.push(destination);save()}
 try{
  page=await browser.newPage({viewport:{width:1920,height:1180}});page.setDefaultTimeout(90000);
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method())&&!/(?:socket\.io|_nicegui)/.test(new URL(r.url()).pathname))report.mutationRequests.push(r.url())});
  await page.goto(url);await page.waitForFunction(()=>Boolean(window.uavReplay));
  await page.getByTestId('library-cards').locator('button[data-region="sangam_dmc"]').click();
  await page.waitForFunction(()=>{const s=window.uavReplay?.snapshot();return s&&!s.loading&&s.region==='sangam_dmc'&&s.mode==='v21'});
  await page.waitForFunction(()=>{const s=window.__UAV_PILOT_TEST__?.snapshot();return s?.active&&window.__UAV_OPERATIONS__?.getRole?.(s.selectedId)?.duty==='altitude_relay'});
  altitudeId=await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot().selectedId);
  const pin=await replay();const recorded=JSON.parse(fs.readFileSync(path.join(dataRoot,'flight_corrections',pin.run_id,pin.revision+'.json'),'utf8'));
  executions=recorded.segments.filter(s=>s.command_s>=4077&&s.command_s<4173.5);
  assert.equal(executions.length,4,'Four verified execution legs, not ten command-adjacent displacements');
  assert.ok(executions.every(s=>s.proof.actual_end_node!==s.proof.reference_end_node));
  assert.ok(!executions.some(s=>Math.abs(s.command_s-4140)<1e-6||Math.abs(s.command_s-4108.5)<1e-6),'Commands without new induced legs cannot fabricate an arrow');
  pass('Recorded altitude default and same-state execution-proof fixtures',{altitudeId,executionIds:executions.map(s=>s.id)});
  await page.locator('#timeInput').fill('100.5');await page.locator('#timeInput').press('Enter');
  await page.waitForFunction(()=>window.uavReplay.snapshot().time===100.5);original=await replay();const originalDigest=await digest();
  const incident11=await choice(11);await page.locator('#incidentQuickSelect').selectOption(incident11);await page.locator('#incidentOpen').click();await waitIncident(incident11);
  assert.equal((await pilot()).movementSegmentCount,0,'A focused nonrecipient starts without other relays arrows');
  await seek(4111);assert.equal((await trace()).count,0,'The old 4109.5 displacement is not attributed to correction execution');
  assert.equal((await pilot()).movementSegmentCount,0);
  pass('No command-adjacent ordinary movement is substituted for execution');
  await selectAircraft('uav-4');await seek(4117.0);assert.equal((await pilot()).movementSegmentCount,0,'Reception before a new reservation is not yet execution');
  await seek(4118.0);let state=await pilot();checkPoints(state,'uav-4',4118.0);assert.equal(state.movementSegmentCount,1);
  await seek(4122.5);state=await pilot();checkPoints(state,'uav-4',4122.5);await checkReplayPositions(state);const finished=state.movementPoints,firstTrace=await trace();
  await seek(4126);state=await pilot();assert.deepEqual(state.movementPoints,finished,'A completed correction stays fixed through later ordinary flight and reception');
  assert.deepEqual(await trace(),firstTrace,'The complete arrow cannot grow with later ordinary movement');
  pass('Only the actually reserved execution leg is drawn and later general flight cannot extend it',{firstExecutionStart:4117.5,firstExecutionEnd:4122.4});
  await seek(4132.5);state=await pilot();checkPoints(state,'uav-4',4132.5);await checkReplayPositions(state);assert.equal(state.movementSegmentCount,2);
  await selectAircraft(altitudeId);assert.equal((await pilot()).movementSegmentCount,0);assert.deepEqual((await pilot()).movementDroneIds,[]);
  await selectAircraft('uav-7');await seek(4141);state=await pilot();checkPoints(state,'uav-7',4141);assert.equal(state.movementSegmentCount,1);
  assert.deepEqual([...new Set(state.movementPoints.map(p=>p.segment_id))],[executions.find(s=>s.command_s===4136).id],'The pre-existing execution keeps its original command ownership');
  await seek(4152);state=await pilot();checkPoints(state,'uav-7',4152);await checkReplayPositions(state);assert.equal(state.movementSegmentCount,2);const r5Finished=state.movementPoints;
  await seek(4165);assert.deepEqual((await pilot()).movementPoints,r5Finished,'Later noncausal correction request and ordinary flight add no execution samples');
  pass('Focused camera includes only its own verified execution and preserves old-leg ownership');
  const completeTrace=await trace();
  for(const name of ['overview','2d','pilot']){await mode(name);assert.deepEqual(await trace(),completeTrace);assert.equal((await pilot()).selectedId,'uav-7')}
  await seek(4173.5);await seek(4188.5);state=await pilot();assert.deepEqual(state.movementPoints,r5Finished);assert.deepEqual(await trace(),completeTrace);
  await shot('verified-execution-window-end-pilot');await mode('overview');await shot('verified-execution-window-end-overview');await mode('pilot');
  pass('Event arrows persist through view changes, recovery and the selected incident window');
  await seek(4111);assert.equal((await trace()).count,0);assert.equal((await pilot()).movementSegmentCount,0);
  await seek(4165);assert.deepEqual((await pilot()).movementPoints,r5Finished);
  const incident3=await choice(3,'#incidentEvent');await page.locator('#incidentEvent').selectOption(incident3);await waitIncident(incident3);
  assert.equal((await trace()).count,0);assert.equal((await pilot()).movementSegmentCount,0);assert.equal((await pilot()).selectedId,altitudeId);
  pass('Rewinding and changing incidents remove all unrelated execution arrows');
  assert.equal((await replay()).time,original.time);assert.equal((await replay()).observer,original.observer);assert.deepEqual(await digest(),originalDigest);
  await page.locator('#incidentClose').click();await page.locator('#incidentDialog').waitFor({state:'hidden'});state=await pilot();assert.equal(state.initialized,false);assert.equal(state.movementSegmentCount,0);assert.ok(!state.renderer||state.renderer.contexts===0);
  pass('Main clock, native source values, manual selection and graphics cleanup stay intact');
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.mutationRequests,[]);report.status='passed';save();
 }catch(error){report.status='failed';report.failure=String(error.stack||error);if(page){report.state=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),pilot:window.__UAV_INCIDENT_PILOT_TEST__?.snapshot()})).catch(()=>null);await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{})}save();throw error}
 finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
