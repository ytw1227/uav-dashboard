// Read-only low-speed playback checks on an isolated candidate, with native data hashes.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const [url,output='test-results/incident-smooth']=process.argv.slice(2);
assert.ok(url);assert.notEqual(new URL(url).port,'8092','Use an isolated candidate');
const report={cases:[],errors:[],mutations:[]};
fs.mkdirSync(output,{recursive:true});
const save=()=>fs.writeFileSync(path.join(output,'smooth-playback.json'),JSON.stringify(report,null,2));
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 const page=await browser.newPage({viewport:{width:1500,height:1050},deviceScaleFactor:1});page.setDefaultTimeout(60000);
 page.on('pageerror',e=>report.errors.push(e.message));
 page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method())&&!/(?:socket\.io|_nicegui)/.test(new URL(r.url()).pathname))report.mutations.push(r.url());});
 const snapshot=()=>page.evaluate(()=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot());
 const seek=async t=>{
  await page.locator('#incidentTime').evaluate((e,t)=>{e.value=String(t);e.dispatchEvent(new Event('input',{bubbles:true}));},t);
  await page.waitForFunction(t=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.time===t&&(s.mode!=='pilot'||s.renderedTime===t&&s.renderedVisualTime===t)&&Number(document.getElementById('incidentDialog').dataset.renderedCursor)===t;},t);
 };
 async function digest(){return page.evaluate(async()=>{
  const s=window.__SWARM_DEBUG__.state;
  return Object.fromEntries(await Promise.all(Object.entries({positions:s.overview.positions,rf:s.overview.rf_frames,events:s.events,metrics:s.manifest.final_metrics}).map(async([key,value])=>[key,Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))).join(',')])));
 });}
 async function measure(rate,milliseconds){
  await seek(1649);await page.locator('#incidentSpeed').evaluate((e,rate)=>{if(![...e.options].some(o=>o.value===rate))e.add(new Option('test speed',rate));},rate);
  await page.locator('#incidentSpeed').selectOption(rate);await page.locator('#incidentPlay').click();
  const frames=await page.evaluate(milliseconds=>new Promise(resolve=>{
   const rows=[],started=performance.now();
   function next(now){const s=window.__UAV_INCIDENT_PILOT_TEST__.snapshot();rows.push({now,t:s.renderedTime,visual:s.renderedVisualTime,position:s.position,renderCount:s.renderCount,camera:s.camera,movement:s.movementPoints});if(now-started>=milliseconds)resolve(rows);else requestAnimationFrame(next);}requestAnimationFrame(next);
  }),milliseconds);
  await page.locator('#incidentPlay').click();
  const changed=frames.filter((r,i)=>i&&r.renderCount!==frames[i-1].renderCount);
  assert.ok(changed.length>=12,`Continuous position draws at ${rate}x: ${changed.length}`);
  assert.ok(changed.some(r=>Math.abs(r.visual*2-Math.round(r.visual*2))>.01),'Position time includes sub-0.5s frames');
  const distinct=new Set(changed.map(r=>r.position.x.toFixed(5)));
  assert.ok(distinct.size>=12,'Aircraft moves through intermediate recorded positions');
  for(let i=1;i<frames.length;i++)assert.ok(frames[i].visual>=frames[i-1].visual-1e-9,'Visual time never rewinds behind an async plot');
  for(const f of frames){assert.ok(f.t<=f.visual+1e-8&&f.visual-f.t<.501,'Evidence uses a completed RF tick');assert.ok(f.movement.every(p=>p.time_s<=f.t+1e-6),'Executed arrows never reveal future samples');}
  // Compare every actual draw to the same native linear position helper.
  const errors=await page.evaluate(async rows=>{const {positionAt}=await import('/part2/replay/B/render.js');const positions=window.__SWARM_DEBUG__.state.overview.positions;return rows.map(r=>{const p=positionAt(positions,r.visual).uavs.find(n=>n.id===r.position.id);return Math.hypot(p.x-r.position.x,p.y-r.position.y,p.z-r.position.z);});},changed);
  assert.ok(errors.every(e=>e<1e-5),'All presented positions come from unchanged native interpolation');
  await page.waitForTimeout(400);const paused=await snapshot();await page.waitForTimeout(500);const later=await snapshot();
  assert.equal(later.renderedVisualTime,paused.renderedVisualTime);assert.deepEqual(later.position,paused.position);assert.equal(later.renderCount,paused.renderCount,'Pause stops position rendering');
  const row={name:'continuous '+rate+'x',draws:changed.length,distinctPositions:distinct.size,wallSeconds:milliseconds/1000,first:frames[0].visual,last:frames.at(-1).visual,maxNativePositionError:Math.max(...errors)};report.cases.push(row);save();console.log(JSON.stringify(row));
 }
 try{
  await page.goto(url);await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading);
  await page.getByTestId('library-cards').locator('button[data-region="daegu_20261101_07"]').click();
  await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='daegu_20261101_07'&&!window.uavReplay.snapshot().loading);
  const main=await page.evaluate(()=>window.uavReplay.snapshot()),original=await digest();
  await page.locator('#incidentQuickSelect').selectOption('persistent_search_outage-000015');await page.locator('#incidentOpen').click();
  await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
  await page.waitForFunction(()=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.active&&!s.defaultPending&&s.selectedId==='uav-6';});
  await measure('1',2200);await measure('0.5',2600);
  await seek(1647.5);assert.equal((await snapshot()).movementSegmentCount,0,'No execution before native execution start');
  await seek(1656);assert.ok((await snapshot()).movementDistanceM>28,'Completed correction remains visible');
  await page.locator('#incidentDialog').screenshot({path:path.join(output,'pilot.png')});
  await seek(1649);await page.locator('[data-incident-view="overview"]').click();await page.locator('#incidentSpeed').selectOption('1');await page.locator('#incidentPlay').click();
  const overview=await page.evaluate(()=>new Promise(resolve=>{const rows=[],start=performance.now();function tick(now){const tr=document.getElementById('incidentMap').data.find(t=>t.meta?.role==='drones');rows.push({now,x:tr.x[tr.customdata.indexOf('uav-6')]});if(now-start>=1800)resolve(rows);else requestAnimationFrame(tick);}requestAnimationFrame(tick);}));
  await page.locator('#incidentPlay').click();assert.ok(new Set(overview.map(r=>r.x.toFixed(5))).size>7,'Overview position-only frames are also interpolated');
  report.cases.push({name:'overview positions',distinctPositions:new Set(overview.map(r=>r.x.toFixed(5))).size});
  await page.locator('[data-incident-view="2d"]').click();await seek(1650);await page.locator('[data-incident-view="pilot"]').click();
  await seek(1670.5);await page.locator('#incidentSpeed').selectOption('4');await page.locator('#incidentPlay').click();
  await page.waitForFunction(()=>{const i=window.__PLAYBACK_TEST__.snapshot().incident,s=window.__UAV_INCIDENT_PILOT_TEST__.snapshot();return !i.playing&&s.renderedVisualTime===1671;});
  const end=await snapshot();await page.waitForTimeout(300);assert.equal((await snapshot()).renderCount,end.renderCount,'Observation-window end stops RAF');
  await seek(1649);assert.equal((await snapshot()).renderedVisualTime,1649);await page.locator('#incidentClose').click();
  assert.equal((await snapshot()).initialized,false);assert.equal((await page.evaluate(()=>window.uavReplay.snapshot())).time,main.time);assert.deepEqual(await digest(),original);
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.mutations,[]);report.status='passed';save();
 }finally{save();await browser.close();}
})().catch(e=>{report.failure=String(e.stack||e);save();console.error(e);process.exitCode=1;});
