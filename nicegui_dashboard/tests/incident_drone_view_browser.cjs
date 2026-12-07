// Read-only verification against prepared immutable regional results.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const [url,caseFile,output='test-results/incident-drone-view']=process.argv.slice(2);
assert.ok(url&&caseFile);assert.notEqual(new URL(url).port,'8092','Use an isolated candidate');
const fixtures=JSON.parse(fs.readFileSync(caseFile,'utf8'));
const near=(a,b,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<1e-4,`${label}: ${a} != ${b}`);
(async()=>{
 fs.mkdirSync(output,{recursive:true});const report={cases:[],errors:[],mutationRequests:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'incident-drone-view.json'),JSON.stringify(report,null,2));
 const pass=(name,details={})=>{report.cases.push({name,status:'passed',...details});save();console.log('PASS '+name);};
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});let page;
 const snapshot=()=>page.evaluate(()=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot());
 const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
 async function chooseRegion(f){
  await page.waitForFunction(()=>Boolean(window.uavReplay));
  if((await replay()).mode==='nominal'){
   await page.locator('#flightV21').click();
   await page.waitForFunction(()=>window.uavReplay?.snapshot().mode==='v21'&&!window.uavReplay.snapshot().loading);
  }
  await page.getByTestId('library-cards').locator(`button[data-region="${f.region}"]`).click();
  await page.waitForFunction(f=>{const s=window.uavReplay?.snapshot();return s&&!s.loading&&s.region===f.region&&s.mode==='v21';},f);
  if(f.kind==='nominal flight fallback'){
   await page.locator('#flightNominal').click();
   await page.waitForFunction(()=>window.uavReplay?.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);
  }
  await page.locator('#timeInput').fill('100.5');await page.locator('#timeInput').press('Enter');
  await page.waitForFunction(()=>window.uavReplay?.snapshot().time===100.5);
 }
 async function open(f){
  await page.locator('#incidentQuickSelect').selectOption(f.event_id);await page.locator('#incidentOpen').click();
  await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
  await page.waitForFunction(f=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.eventId===f.event_id&&s.runId===f.run_id;},f);
 }
 async function mode(name){
  const before=await replay();await page.locator(`[data-incident-view="${name}"]`).click();
  await page.waitForFunction(name=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.mode===name&&(name!=='pilot'||s.renderedTime===s.time);},name);
  const after=await replay();assert.equal(after.time,before.time);assert.equal(after.observer,before.observer);
 }
 async function seek(time){
  await page.locator('#incidentTime').evaluate((n,t)=>{n.value=String(t);n.dispatchEvent(new Event('input',{bubbles:true}));},time);
  await page.waitForFunction(time=>{const s=window.__UAV_INCIDENT_PILOT_TEST__?.snapshot();return s?.time===time&&s.renderedTime===time&&Number(document.querySelector('#incidentDialog')?.dataset.renderedCursor)===time;},time);
 }
 async function close(){await page.locator('#incidentClose').click();await page.locator('#incidentDialog').waitFor({state:'hidden'});const s=await snapshot();assert.equal(s.active,false);assert.equal(s.initialized,false);assert.ok(!s.renderer||s.renderer.contexts===0,'Close releases incident GL context');}
 async function screenshot(name){const p=path.join(output,name+'.png');await page.locator('#incidentDialog').screenshot({path:p});report.screenshots.push(p);save();}
 async function digest(){return page.evaluate(async()=>{
  const s=window.__SWARM_DEBUG__.state,values={positions:s.overview.positions,rf:s.overview.rf_frames,events:s.events,metrics:s.manifest.final_metrics};
  return Object.fromEntries(await Promise.all(Object.entries(values).map(async([k,v])=>[k,[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(v))))].map(x=>x.toString(16).padStart(2,'0')).join('')])));
 });}
 try{
  page=await browser.newPage({viewport:{width:1920,height:1180}});page.setDefaultTimeout(90000);
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method())&&!/(?:socket\.io|_nicegui)/.test(new URL(r.url()).pathname))report.mutationRequests.push(r.url());});
  await page.goto(url);
  for(const f of fixtures){
   await chooseRegion(f);const before=await replay(),unchanged=await digest();await open(f);
   assert.equal((await snapshot()).mode,'pilot','A new case starts in the single-aircraft 3D view');
   const labels=await page.locator('[data-incident-view]').allInnerTexts();
   assert.equal(labels.length,3);assert.ok(labels.some(x=>x.includes('2D')));
   await mode('pilot');let s=await snapshot();
   const altitude=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.find(n=>window.__UAV_OPERATIONS__?.getRole?.(n.id)?.duty==='altitude_relay')?.id);
   assert.equal(s.selectedId,altitude||f.expected_default||f.target,f.kind+' default aircraft');
   if(s.selectedId!==f.target){await page.locator('[data-incident-pilot-drone]').selectOption(f.target);await page.waitForFunction(id=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot().selectedId===id,f.target);}
   assert.equal(s.renderer.contexts,1);assert.equal(s.renderer.viewCount,1);assert.equal(s.error,null);
   const colors=await page.locator('[data-incident-pilot-drone]').evaluate(n=>({foreground:getComputedStyle(n).color,background:getComputedStyle(n).backgroundColor}));
   const luminance=c=>c.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);
   const luminances=[luminance(colors.foreground),luminance(colors.background)].sort((a,b)=>b-a);
   assert.ok((luminances[0]+.05)/(luminances[1]+.05)>=4.5,'Aircraft selector text is readable on its dark background');
   assert.equal(await page.locator('[data-incident-pilot-drone] option').count(),8);
   const positions=[];
   for(const p of f.positions){
    await seek(p.time_s);s=await snapshot();
    assert.equal(s.runId,f.run_id);assert.equal(s.revision,f.revision);assert.equal(s.eventId,f.event_id);
    for(const key of ['x','y','z'])near(s.position[key],p.position[key],f.kind+' native '+key);
    positions.push(s.position);
   }
   if(f.kind==='nonzero correction receiver'){
    near(Math.hypot(positions[1].x-positions[0].x,positions[1].y-positions[0].y),f.action.moved_m,'received correction motion');
    // This older fixture measures the position change after receipt. It need
    // not contain a native command-attributed execution leg. The separate
    // persistent-arrow suite verifies positive native-execution cases.
    if(s.movementSegmentCount>0)assert.ok(s.renderer.incidentVertices>0,'Verified execution overlays reach the focused 3D scene');
   }
   if(f.kind==='actual altitude change inside incident window')assert.ok(Math.abs(positions[1].z-positions[0].z)>3);
   await screenshot(f.region+'-'+(f.kind==='nominal flight fallback'?'nominal':'pilot'));
   if(f.kind==='nonzero correction receiver'){
    // The incident's manual camera and aircraft remain independent from the main map.
    await page.locator('[data-incident-pilot-drone]').selectOption('uav-7');
    await page.waitForFunction(()=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot().selectedId==='uav-7');
    await seek(f.onset_s);await page.locator('#incidentSpeed').selectOption('2');
    const canvas=page.locator('.incident-pilot-root [data-ip=canvas]');await canvas.scrollIntoViewIfNeeded();const box=await canvas.boundingBox();assert.ok(box&&box.width>300&&box.height>300);
    await page.locator('#incidentPlay').click();
    await page.waitForFunction(t=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot().time>t,f.onset_s);
    await page.mouse.move(box.x+box.width*.38,box.y+box.height*.55);await page.mouse.down();
    await page.mouse.move(box.x+box.width*.58,box.y+box.height*.60,{steps:8});await page.mouse.up();
    let rotated=await snapshot();assert.ok(Math.abs(rotated.camera.yawOffset)>.01,'Dragging changes the follow camera');
    await page.waitForFunction(t=>window.__UAV_INCIDENT_PILOT_TEST__.snapshot().time>t,rotated.time);
    let later=await snapshot();near(later.camera.yawOffset,rotated.camera.yawOffset,'Playing preserves dragged camera');assert.equal(later.selectedId,'uav-7');
    await page.locator('#incidentPlay').click();
    const paused=await snapshot();await mode('overview');await mode('2d');await mode('pilot');
    const resumed=await snapshot();near(resumed.camera.yawOffset,paused.camera.yawOffset,'Mode roundtrip preserves camera');assert.equal(resumed.selectedId,'uav-7');
    pass('independent one-aircraft selection, playback drag, and 3D/2D roundtrip preserve camera and incident time');
   }else{await mode('overview');await mode('2d');await mode('pilot');}
   assert.equal((await replay()).time,before.time);assert.equal((await replay()).observer,before.observer);
   assert.deepEqual(await digest(),unchanged,'Read-only incident views preserve native source values');
   await close();
   assert.equal((await replay()).time,before.time);pass(f.kind,{region:f.region,event:f.event_id,target:f.target,positions});
  }
  const f=fixtures[0];await chooseRegion(f);await open(f);await mode('pilot');
  await page.setViewportSize({width:650,height:900});await page.waitForTimeout(200);
  const narrow=await page.locator('.incident-pilot-root [data-ip=canvas]').boundingBox();assert.ok(narrow&&narrow.width>200&&narrow.height>300);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await screenshot('narrow-focus');await close();await open(f);await mode('pilot');
  assert.equal((await snapshot()).runId,f.run_id);assert.equal((await snapshot()).eventId,f.event_id);
  pass('narrow focus, close, and reopening stay usable without stale flight context');
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.mutationRequests,[]);report.status='passed';save();
 }catch(e){report.failure=String(e.stack||e);if(page){report.state=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),pilot:window.__UAV_INCIDENT_PILOT_TEST__?.snapshot()})).catch(()=>null);await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});}save();throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
