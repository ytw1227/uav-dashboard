// Read-only regression on a prepared dashboard snapshot. Never starts a flight,
// updates team code, writes research data, or restarts an application.
// node relay_missions_browser.cjs http://127.0.0.1:8197/regions OUTPUT_DIRECTORY
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/relay-missions']=process.argv.slice(2);
assert.ok(url,'Pass the isolated dashboard URL and an optional output directory');
const parsed=new URL(url);
assert.ok(['http:','https:'].includes(parsed.protocol),'Use an HTTP dashboard URL');
assert.notEqual(parsed.port,'8092','Do not run this regression against the primary dashboard on port 8092');
const finite=Number.isFinite;
const near=(actual,expected,label,tolerance=1e-5)=>assert.ok(finite(actual)&&finite(expected)&&
 Math.abs(actual-expected)<=tolerance,`${label}: ${actual} != ${expected}`);

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const report={cases:[],errors:[],consoleErrors:[],mutationRequests:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'relay-missions.json'),JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 let page;
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});
  page.setDefaultTimeout(60000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  page.on('request',request=>{
   const method=request.method(),pathname=new URL(request.url()).pathname;
   // NiceGUI/Socket.IO transport is not a research mutation endpoint.
   if(!['GET','HEAD','OPTIONS'].includes(method)&&!/(?:socket\.io|_nicegui)/.test(pathname))
    report.mutationRequests.push({method,url:request.url()});
  });
  const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
  const missions=()=>page.evaluate(()=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot());
  const record=(name,extra={})=>{report.cases.push({name,status:'passed',...extra});save();console.log('PASS '+name);};
  const waitCards=(count=2)=>page.waitForFunction(count=>{
   const r=window.uavReplay?.snapshot(),m=window.__UAV_RELAY_MISSIONS_TEST__?.snapshot();
   return r&&!r.loading&&m&&m.enabled===(count>0)&&m.identity?.run_id===r.run_id&&m.identity?.revision===r.revision&&
    m.time===r.time&&m.cards?.length===count;
  },count);
  async function view(mode){
   const before=await replay();await page.locator(`[data-drone-view="${mode}"]`).click();
   await page.waitForFunction(mode=>{
    const p=window.__UAV_PILOT_TEST__?.snapshot(),r=window.uavReplay.snapshot();
    return p?.enabled&&p.active===(mode==='pilot')&&p.runId===r.run_id&&p.revision===r.revision&&
     (mode!=='pilot'||p.renderedTime===r.time&&p.views?.length);
   },mode);
   const after=await replay();assert.equal(after.time,before.time);assert.equal(after.playing,before.playing);
  }
  async function storedOperations(flight){
   const response=await page.request.get(new URL('/part2/team/'+encodeURIComponent(flight.run_id)+'/'+
    encodeURIComponent(flight.revision)+'/operations',url).href);
   assert.ok(response.ok(),'Stored operations source is readable');
   const data=await response.json();assert.equal(data.status,'available','Applied source has actual operation records');
   assert.equal(data.identity.run_id,flight.run_id);assert.equal(data.identity.revision,flight.revision);
   return data;
  }
  async function seek(time){
   await page.locator('#timeInput').fill(String(time));
   await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(time=>{
    const r=window.uavReplay.snapshot();return r.time===time&&!r.loading;
   },time);
   await waitCards();
  }
  async function screenshot(name,locator=page.locator('#mapPanel')){
   const filename=path.join(output,name+'.png');
   await locator.screenshot({path:filename});report.screenshots.push(filename);save();
  }
  async function digest(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state;
   const source={positions:s.overview.positions,rf_frames:s.overview.rf_frames,
    events:s.events,final_metrics:s.manifest.final_metrics};
   const hash=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify(value))))].map(v=>v.toString(16).padStart(2,'0')).join('');
   return Object.fromEntries(await Promise.all(Object.entries(source).map(async([key,value])=>[key,await hash(value)])));
  });}
  async function positionAt(time,id){return page.evaluate(({time,id})=>{
   // Independent interpolation of stored coordinates, using the documented replay boundary.
   const rows=window.__SWARM_DEBUG__.state.overview.positions;
   const previous=rows.filter(row=>row.sample_time_s<=time).at(-1);
   if(!previous)return null;
   const next=rows[rows.indexOf(previous)+1],a=previous.uavs.find(n=>n.id===id),b=next?.uavs.find(n=>n.id===id);
   if(!a)return null;
   const k=next?(time-previous.sample_time_s)/(next.sample_time_s-previous.sample_time_s):0;
   return Object.fromEntries(['x','y','z'].map(key=>[key,b&&Number.isFinite(a[key])&&Number.isFinite(b[key])?
    a[key]+(b[key]-a[key])*k:a[key]]));
  },{time,id});}
  async function assertAppliedEvidence(count=2){
   await waitCards(count);
   // The former main selected-pair overlay was removed by the panel redesign.
   // Validate real role cards and their pinned source, without requiring that UI.
   assert.equal(await page.locator('#mapPanel .rm-card').count(),count);
   const p=await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot());
   if(count&&!p.active)await page.locator('#relayMissions').waitFor({state:'visible'});
  }

  await page.goto(url);
  const bundang=page.getByTestId('library-cards').locator('button[data-region="bundang"]');
  await bundang.waitFor();await bundang.click();
  await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading);
  await page.waitForFunction(()=>window.__UAV_OPERATIONS_TEST__?.snapshot().status==='available');
  await waitCards();
  await page.waitForFunction(()=>{
   const p=window.__UAV_PILOT_TEST__?.snapshot(),r=window.uavReplay.snapshot();
   return p?.active&&p.runId===r.run_id&&p.revision===r.revision&&p.renderedTime===r.time;
  });
  assert.equal(await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot().ghost),false,'Rear view defaults to opaque buildings');
  await view('overview');
  const initial=await replay(),metrics=await page.locator('#metricCards .metric-value').allInnerTexts();
  report.run={runId:initial.run_id,revision:initial.revision,region:initial.region,mode:initial.mode};
  report.sourceBefore=await digest();
  const source=await storedOperations(initial);
  const roles=source.roles.filter(role=>['fixed_relay','altitude_relay'].includes(role.duty));
  assert.equal(roles.length,2,'Prepared flight has the two recorded relay duties');
  for(const role of roles){
   const binding=await page.evaluate(id=>window.__UAV_OPERATIONS__.getRole(id),role.drone_id);
   assert.equal(binding.duty,role.duty,'Card role is the actual operation binding');
  }
  assert.deepEqual((await missions()).cards.map(c=>[c.id,c.duty]).sort(),
   roles.map(r=>[r.drone_id,r.duty]).sort());
  await assertAppliedEvidence();
  record('initial rear view and overview share the two actual recorded relay roles');

  const scenes=[];
  for(const time of [56,79,87,94,314.5,316.5]){
   await seek(time);
   const snapshot=await missions();
   const row=source.progress.filter(row=>row.time_s<=time).at(-1);
   assert.ok(row&&row.time_s<=time,'Use only a current or earlier progress record');
   const checked=[];
   for(const card of snapshot.cards){
    const expected=await positionAt(time,card.id);
    const read=await page.evaluate(({time,id})=>window.__UAV_OPERATIONS__.getReadout(time,id),{time,id:card.id});
    assert.ok(read,'Operation readout exists for '+card.id);
    assert.equal(read.recordedTime,row.time_s);
    assert.equal(read.row.state,row.state,'Operation uses source state at '+time);
    near(card.actualHeight,expected.z,'Source and card altitude at '+time+' / '+card.id);
    near(card.actualHeight,read.selected.height,'Operation and card altitude at '+time+' / '+card.id);
    const target=card.id===row.altitude_relay_id&&finite(row.target_height_m)?row.target_height_m:null;
    assert.equal(card.targetHeight,target,'Target comes from this relay and the causal operation row');
    assert.equal(card.targetHeight,read.selected.targetHeight);
    const expectedStage=card.duty==='altitude_relay'&&read.stage.droneId===card.id?read.stage:null;
    if(expectedStage){
     assert.ok(card.stage,'Responsible relay has its current stage');
     for(const key of ['key','label','droneId'])assert.equal(card.stage[key],expectedStage[key],
      'Altitude stage '+key+' follows the operation readout');
    }else assert.equal(card.stage,null,'Only the responsible altitude relay receives the operation stage');
    if(card.duty==='fixed_relay'){
     assert.equal(card.stage,null,'Fixed relay never receives the other relay altitude action');
     const station=source.plan?.station?.xy_m;
     if(Array.isArray(station)&&station.length>=2)
      near(card.stationDistance,Math.hypot(expected.x-station[0],expected.y-station[1]),'Recorded station distance');
    }
    if(card.check){
     assert.ok(card.check.time_s<=time,'No future communication check after seek');
     assert.equal(card.check.drone_id,card.id,'Check belongs to the displayed aircraft');
     assert.ok(source.checks.some(c=>c.time_s===card.check.time_s&&c.drone_id===card.id&&
      c.kind===card.check.kind&&c.passed===card.check.passed),'Check exists in stored source');
    }
    const element=page.locator(`#relayMissions .rm-card[data-drone-id="${card.id}"]`);
    assert.equal(await element.getAttribute('data-duty'),card.duty);
    assert.ok((await element.locator('[data-rm="actual-height"]').innerText()).length,'Actual height is visible');
    checked.push({id:card.id,duty:card.duty,height:card.actualHeight,target:card.targetHeight,
     stage:card.stage,checkTime:card.check?.time_s??null,stationDistance:card.stationDistance});
   }
   scenes.push({time,recordedTime:row.time_s,state:row.state,cards:checked});
   await assertAppliedEvidence();
  }
  record('six replay instants match actual altitude, targets, recorded stages and causal checks',{scenes});
  await screenshot('bundang-relay-missions');

  await seek(0);
  const rewound=await missions();
  for(const card of rewound.cards){
   const expected=await positionAt(0,card.id);
   near(card.actualHeight,expected.z,'Rewind uses first recorded altitude');
   assert.ok(!card.check||card.check.time_s<=0,'Rewind cannot retain a future communication check');
   if(!source.checks.some(c=>c.drone_id===card.id&&c.time_s<=0))assert.equal(card.check,null);
  }
  record('rewind to zero removes every future altitude and communication-check state');

  await seek(94);
  for(const role of roles){
   const before=await replay();
   await page.locator(`#relayMissions [data-rm-action="select"][data-drone-id="${role.drone_id}"]`).click();
   await page.waitForFunction(id=>window.__SWARM_DEBUG__.state.node===id&&window.uavReplay.snapshot().observer===id,role.drone_id);
   await waitCards();
   const after=await replay();
   assert.equal(after.time,before.time,'Selecting a card does not seek');
   assert.equal(after.run_id,before.run_id);assert.equal(after.revision,before.revision);
   assert.ok((await missions()).cards.find(c=>c.id===role.drone_id).selected);
  }
  record('either relay card selects its real aircraft without changing replay time');

  const pilotButton=page.locator('#relayMissions [data-rm-action="pilot"]').first();
  if(await pilotButton.count()){
   const chosen=await pilotButton.getAttribute('data-drone-id'),before=await replay();
   await pilotButton.click();
   await page.waitForFunction(id=>{
    const p=window.__UAV_PILOT_TEST__?.snapshot();return p?.active&&p.selectedId===id;
   },chosen);
   assert.equal((await replay()).time,before.time,'Drone view action preserves replay instant');
   await page.locator('[data-drone-view="overview"]').click();
   await page.waitForFunction(()=>!window.__UAV_PILOT_TEST__.snapshot().active);
   await waitCards();
   record('relay drone-view action opens the chosen aircraft at the same instant');
  }

  await seek(56);
  const start=await replay();await page.locator('#playButton').click();
  await page.waitForFunction(time=>window.uavReplay.snapshot().time>time,start.time);
  const samples=await page.evaluate(async()=>{
   const samples=[],started=performance.now();
   while(performance.now()-started<1200){
    const replay=window.uavReplay.snapshot(),cards=window.__UAV_RELAY_MISSIONS_TEST__.snapshot();
    const rendered=window.__UAV_MAP_TEST__?.snapshot()?.renderedTime;
    samples.push({wall:performance.now()-started,replay:replay.time,cards:cards.time,rendered,
     identity:cards.identity,ids:cards.cards.map(card=>card.id)});
    await new Promise(resolve=>setTimeout(resolve,60));
   }return samples;
  });
  await page.locator('#playButton').click();await waitCards();
  assert.ok(samples.at(-1).replay>samples[0].replay,'Ordinary replay keeps advancing');
  assert.ok(new Set(samples.map(s=>s.cards)).size>1,'Card replay timestamp advances');
  for(const sample of samples){
   assert.ok(Math.min(Math.abs(sample.cards-sample.replay),Math.abs(sample.cards-sample.rendered))<=.51,
    'Cards share the replay/render clock, allowing one asynchronous UI frame');
   assert.equal(sample.identity.run_id,initial.run_id);assert.equal(sample.ids.length,2);
  }
  report.playback=samples;
  record('relay cards advance on the ordinary replay clock');

  // An incident keeps its separate clock. The retired selected-pair overlay is
  // not a UI requirement; raw operations/RF digests are checked independently.
  await seek(94);
  const quick=page.locator('#incidentQuickSelect');
  const optionCount=await quick.locator('option').count();
  assert.ok(optionCount,'Prepared Bundang source has incident evidence');
  await page.locator('#incidentOpen').click();
  await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
  const mainBeforeIncident=await replay(),slider=page.locator('#incidentTime');
  const incidentTarget=await slider.evaluate(node=>Math.min(Number(node.max),Number(node.value)+.5));
  await slider.fill(String(incidentTarget));await slider.dispatchEvent('input');
  await page.waitForFunction(time=>window.__PLAYBACK_TEST__.snapshot().incident.time===time,incidentTarget);
  assert.equal((await replay()).time,mainBeforeIncident.time,'Incident clock does not seek main replay');
  assert.equal((await missions()).time,mainBeforeIncident.time,'Main role cards retain main replay clock');
  await page.locator('#incidentClose').click();await waitCards();
  record('current-flight incident replay keeps its independent clock');

  await page.locator('#expandMap').click();
  await page.waitForFunction(()=>{
   const p=document.querySelector('#mapPanel');return document.fullscreenElement===p||p.classList.contains('bm-expanded');
  });
  await assertAppliedEvidence();
  assert.equal(await page.locator('#relayMissions').isVisible(),true);
  await screenshot('expanded-relay-missions');
  await page.locator('#expandMap').click();
  await page.waitForFunction(()=>!document.fullscreenElement&&!document.querySelector('#mapPanel').classList.contains('bm-expanded'));
  record('expanded map retains both recorded relay missions');

  await page.locator('#flightNominal').click();
  await page.waitForFunction(()=>{
   const r=window.uavReplay.snapshot(),m=window.__UAV_RELAY_MISSIONS_TEST__.snapshot();
   return !r.loading&&r.mode==='nominal'&&!m.enabled&&m.cards.length===0;
  });
  assert.equal(await page.locator('#relayMissions .rm-card').count(),0,'No stale role card DOM on nominal');
  assert.equal(await page.locator('#mapPanel').evaluate(n=>n.classList.contains('relay-missions-active')),false);
  await view('pilot');
  const nominal=await replay(),nominalView=await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot());
  assert.equal(nominalView.runId,nominal.run_id);assert.equal(nominalView.revision,nominal.revision);
  assert.equal(nominalView.enabled,true,'Nominal flights retain the same recorded-coordinate drone view');
  record('nominal flight supports its own drone view without fabricated relay-duty cards');
  await page.locator('#flightV21').click();
  await waitCards();
  assert.equal((await replay()).run_id,initial.run_id,'Return to the prepared applied flight');
  const other=page.getByTestId('library-cards').locator('button[data-region="sangam_dmc"]');
  await other.waitFor();await other.click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().region==='sangam_dmc'&&!window.uavReplay.snapshot().loading);
  const otherReplay=await replay(),otherSource=await storedOperations(otherReplay);
  const otherRoles=otherSource.roles.filter(role=>['fixed_relay','altitude_relay'].includes(role.duty));
  await waitCards(otherRoles.length);
  await view('pilot');
  const otherMissions=await missions(),otherView=await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot());
  assert.equal(otherView.region,otherReplay.region);assert.equal(otherView.runId,otherReplay.run_id);
  assert.equal(otherView.revision,otherReplay.revision);
  assert.deepEqual(otherMissions.cards.map(card=>[card.id,card.duty]).sort(),
   otherRoles.map(role=>[role.drone_id,role.duty]).sort(),'Only this region\'s actual recorded roles are shown');
  assert.equal(await page.locator('#mapPanel .rm-card').count(),otherRoles.length,'No stale or invented cards in another region');
  for(const card of otherMissions.cards){
   const expected=await positionAt(otherReplay.time,card.id);
   near(card.actualHeight,expected.z,'Other-region recorded card altitude');
   const binding=await page.evaluate(id=>window.__UAV_OPERATIONS__.getRole(id),card.id);
   assert.equal(binding.duty,card.duty);
  }
  record('another region uses the same drone UI and only its own recorded relay roles');

  await bundang.click();await waitCards();await view('overview');await seek(314.5);
  assert.deepEqual(await page.locator('#metricCards .metric-value').allInnerTexts(),metrics,'Original global KPIs stay unchanged');
  report.sourceAfter=await digest();
  assert.deepEqual(report.sourceAfter,report.sourceBefore,'Coordinates, RF frames, events and final metrics are immutable');
  record('research source digests and global outcome metrics remain unchanged');
  await page.setViewportSize({width:520,height:900});await waitCards();
  await assertAppliedEvidence();
  const geometry=await page.evaluate(()=>{
   const box=selector=>{const node=document.querySelector(selector),b=node?.getBoundingClientRect();
    return b?{left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height}:null;};
   const root=document.querySelector('#relayMissions');
   return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
    position:getComputedStyle(root).position,cards:[...root.querySelectorAll('.rm-card')].map(node=>{
     const b=node.getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height};}),
    plot:box('#bundangMainPlot'),canvas:box('#mapCanvas')};
  });
  assert.ok(geometry.scrollWidth<=geometry.width+1,'Small viewport has no horizontal page overflow');
  assert.ok(!['absolute','fixed'].includes(geometry.position),'Small-screen role cards stay in document flow');
  for(const card of geometry.cards){
   assert.ok(card.width>180&&card.height>80,'Both role cards remain usable');
   assert.ok(card.left>=-1&&card.right<=geometry.width+1,'Cards fit the small viewport');
   const core=geometry.plot&&geometry.plot.height>0?geometry.plot:geometry.canvas;
   assert.ok(!core||card.top>=core.bottom-1,'Role cards flow below the core map instead of covering aircraft');
  }
  report.smallViewport=geometry;
  await screenshot('small-viewport-relay-missions');
  record('small viewport flows both cards below the map without horizontal overflow');
  assert.deepEqual(report.mutationRequests,[],'Browser regression never calls a mutation endpoint');
  assert.deepEqual(report.errors,[],'No uncaught browser errors');
  assert.ok(!report.consoleErrors.some(e=>/CONTEXT_LOST|Too many active WebGL|out of memory|INVALID_(?:VALUE|OPERATION)/i.test(e)),
   JSON.stringify(report.consoleErrors));
  console.log('PASS relay missions '+report.cases.length+' scenarios');
 }catch(error){
  report.failure=String(error.stack||error);
  if(page){
   report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),
    missions:window.__UAV_RELAY_MISSIONS_TEST__?.snapshot(),operations:window.__UAV_OPERATIONS_TEST__?.snapshot()})).catch(()=>null);
   await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});
  }
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
