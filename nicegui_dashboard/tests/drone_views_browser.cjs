// Read-only replay regression. No team update, new flight, or research mutation.
// node drone_views_browser.cjs http://127.0.0.1:PORT/regions OUTPUT_DIRECTORY
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/drone-views']=process.argv.slice(2);
const close=(actual,expected,label,tolerance=1e-5)=>assert.ok(Number.isFinite(actual)&&Math.abs(actual-expected)<=tolerance,`${label}: ${actual} != ${expected}`);

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 const report={cases:[],errors:[],consoleErrors:[],performance:{},screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'drone-views.json'),JSON.stringify(report,null,2));
 let page;
 try{
  const context=await browser.newContext({viewport:{width:1720,height:1140}});
  page=await context.newPage();page.setDefaultTimeout(45000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
  const pilot=()=>page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot());
  const record=(name,extra={})=>{report.cases.push({name,status:'passed',...extra});save();console.log('PASS '+name);};
  const waitPilot=()=>page.waitForFunction(()=>{
   const p=window.__UAV_PILOT_TEST__?.snapshot(),s=window.uavReplay?.snapshot();
   return p?.enabled&&p.active&&!s.loading&&p.runId===s.run_id&&p.revision===s.revision&&p.renderedTime===s.time&&p.views?.length;
  });
  async function seek(time){
   await page.locator('#timeInput').fill(String(time));await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(time=>window.uavReplay.snapshot().time===time&&!window.uavReplay.snapshot().loading,time);
   if(await page.locator('#pilotViews').isVisible())await waitPilot();
  }
  async function view(mode){
   const before=await replay();await page.locator(`[data-drone-view="${mode}"]`).click();
   if(mode==='pilot')await waitPilot();
   else await page.waitForFunction(()=>!window.__UAV_PILOT_TEST__.snapshot().active);
   const after=await replay();assert.equal(after.run_id,before.run_id);assert.equal(after.revision,before.revision);
   assert.equal(after.playing,before.playing);if(!before.playing)assert.equal(after.time,before.time);
  }
  async function layout(mode){
   const before=await replay(),selected=(await pilot()).selectedId;
   const preferred=mode==='pair'?await page.evaluate(()=>{
    const fleet=window.__SWARM_DEBUG__.state.manifest.fleet,ids=[];
    for(const duty of ['fixed_relay','altitude_relay']){
     const node=fleet.find(node=>window.__UAV_OPERATIONS__?.getRole(node.id)?.duty===duty&&!ids.includes(node.id));
     if(node)ids.push(node.id);
    }
    return ids;
   }):[];
   await page.locator(`[data-pilot-layout="${mode}"]`).click();
   await page.waitForFunction(mode=>window.__UAV_PILOT_TEST__.snapshot().layout===mode,mode);await waitPilot();
   const after=await replay();assert.equal(after.run_id,before.run_id);assert.equal(after.playing,before.playing);
   if(!before.playing)assert.equal(after.time,before.time);
   const current=await pilot();
   if(mode==='pair'){
    const ids=current.views.map(view=>view.id);
    assert.equal(ids.length,new Set(ids).size,'Comparison targets never duplicate an aircraft');
    for(const id of preferred)assert.ok(ids.includes(id),'Direct comparison prioritizes each actual recorded relay duty');
    if(preferred.length===2){
     assert.deepEqual(ids,preferred,'Comparison order is the recorded fixed and altitude relay');
     assert.equal(current.selectedId,preferred.includes(selected)?selected:preferred[0]);
    }
   }else assert.equal(current.selectedId,selected,'Ordinary layout changes preserve the selected aircraft');
  }
  async function sourceDigest(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state;
   const raw=JSON.stringify({positions:s.overview.positions,frames:s.overview.rf_frames,metrics:s.manifest.final_metrics,events:s.events});
   return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw)))].map(v=>v.toString(16).padStart(2,'0')).join('');
  });}
  async function expectedPositions(time){return page.evaluate(time=>{
   // Independently interpolate the existing replay contract without changing it.
   const rows=window.__SWARM_DEBUG__.state.overview.positions;
   let index=-1;for(let i=0;i<rows.length&&rows[i].sample_time_s<=time;i++)index=i;
   if(index<0)return [];
   const a=rows[index],b=rows[index+1],k=b?(time-a.sample_time_s)/(b.sample_time_s-a.sample_time_s):0;
   return a.uavs.map(node=>{const next=b?.uavs?.find(n=>n.id===node.id);return {
    id:node.id,x:next?node.x+(next.x-node.x)*k:node.x,y:next?node.y+(next.y-node.y)*k:node.y,
    z:next&&Number.isFinite(next.z)&&Number.isFinite(node.z)?node.z+(next.z-node.z)*k:node.z};});
  },time);}
  async function screenshot(name,locator=page.locator('#mapPanel')){
   const file=path.join(output,name+'.png');await locator.screenshot({path:file});report.screenshots.push(file);save();
  }
  await page.goto(url);
  const card=page.getByTestId('library-cards').locator('button[data-region="bundang"]');
  await card.waitFor();await card.click();
  await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading);
  await page.locator('#metricCards .metric-value').first().waitFor({state:'visible'});
  await page.waitForFunction(()=>window.__UAV_OPERATIONS_TEST__?.snapshot().status==='available');
  await waitPilot();
  const defaultAltitude=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.find(node=>
   window.__UAV_OPERATIONS__?.getRole(node.id)?.duty==='altitude_relay')?.id);
  assert.ok(defaultAltitude,'Initial Bundang view has a recorded altitude-control relay');
  await page.waitForFunction(id=>window.__UAV_PILOT_TEST__.snapshot().selectedId===id&&
   !window.__UAV_PILOT_TEST__.snapshot().focusDefaultPending,defaultAltitude);
  await waitPilot();
  assert.equal((await replay()).observer,defaultAltitude,'Initial camera selection is shared with existing drone controls');
  assert.equal((await pilot()).ghost,false,'Buildings start opaque in the default rear view');
  assert.equal(await page.locator('#pvGhost').getAttribute('aria-pressed'),'false');
  const initial=await replay(),initialMetrics=await page.locator('#metricCards .metric-value').allInnerTexts();
  report.run={runId:initial.run_id,revision:initial.revision,region:initial.region};
  const digest=await sourceDigest();
  const fleet=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.map(n=>({id:n.id,role:n.role})));
  assert.equal(fleet.length,8,'Real Bundang record contains eight aircraft');
  await seek(64);
  assert.equal(await page.locator('[data-pilot-drone]').count(),fleet.length);
  const buttons=await page.locator('[data-pilot-drone]').evaluateAll(nodes=>nodes.map(n=>n.dataset.pilotDrone));
  assert.deepEqual([...buttons].sort(),fleet.map(n=>n.id).sort());
  assert.equal((await pilot()).layout,'focus');
  record('initial 3D opens altitude-relay rear focus with opaque buildings and every recorded aircraft available');

  const altitudeId=await page.evaluate(()=>window.__UAV_OPERATIONS_TEST__.readout(314.5)?.row?.altitude_relay_id);
  assert.ok(fleet.some(n=>n.id===altitudeId),'Altitude controller ID comes from actual operation record');
  await page.locator(`[data-pilot-drone="${altitudeId}"]`).click();await waitPilot();
  assert.equal((await pilot()).selectedId,altitudeId);
  await page.waitForFunction(id=>window.uavReplay.snapshot().observer===id&&
   document.querySelector('#lowerAnalysisFleet [data-lower-drone="'+id+'"]')?.getAttribute('aria-pressed')==='true',altitudeId);
  const scenes=[];
  for(const time of [56,79,87,94,314.5,316.5]){
   await seek(time);
   const p=await pilot(),expected=(await expectedPositions(time)).find(n=>n.id===altitudeId);
   const active=p.views.find(v=>v.id===altitudeId);assert.ok(active);
   close(active.position.x,expected.x,'aircraft x');close(active.position.y,expected.y,'aircraft y');close(active.position.z,expected.z,'recorded altitude z');
   if(active.altitude!=null)close(active.altitude,expected.z,'altitude readout');
   const operation=await page.evaluate(({time,id})=>window.__UAV_OPERATIONS_TEST__.readout(time,id),{time,id:altitudeId});
   close(operation.selected.height,expected.z,'operation and camera height');
   scenes.push({time,id:altitudeId,height:expected.z,target:operation.selected.targetHeight,stage:operation.stage.label});
  }
  record('actual climb wait descent restore and crossing records',{scenes});
  await screenshot('rear-altitude-focus');

  await layout('pair');
  assert.equal((await pilot()).paneCount,2);
  const select=page.locator('[data-pilot-target]').nth(1);
  if(await select.count()){
   const other=fleet.find(n=>n.id!==altitudeId).id;
   await select.selectOption(other);await waitPilot();
   assert.ok((await pilot()).views.some(v=>v.id===other));
  }
  record('two independent aircraft cameras with one replay clock');
  await layout('all');
  let all=await pilot();assert.equal(all.paneCount,fleet.length);assert.equal(all.views.length,fleet.length);
  assert.deepEqual(all.views.map(v=>v.id).sort(),fleet.map(n=>n.id).sort());
  assert.equal(all.contexts,1,'A single WebGL context serves all rear viewports');
  const expected=await expectedPositions(all.time);
  for(const v of all.views){
   const n=expected.find(n=>n.id===v.id);assert.ok(n);close(v.time,all.renderedTime,'synchronized pane time');
   close(v.position.x,n.x,'multi-view x');close(v.position.y,n.y,'multi-view y');close(v.position.z,n.z,'multi-view z');
  }
  const paints=await page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state,{commAt}=await import('/part2/replay/B/comm_state.js'),{aircraftPaint}=await import('/part2/replay/B/map_status.js');
   const frame=s.overview.rf_frames.filter(f=>f.interval_start_s<=s.time).at(-1);
   const communication=commAt({runId:s.runId,revision:s.revision,manifest:s.manifest,overview:s.overview},frame,s.time,s.node,s.peer);
   return Object.fromEntries(s.manifest.fleet.map(n=>[n.id,aircraftPaint(communication,n.id).color]));
  });
  for(const v of all.views)assert.equal(v.color,paints[v.id],'Original communication and role color '+v.id);
  await screenshot('eight-rear-views');
  record('eight simultaneous recorded views and one graphics context');
  const third=all.views[2].id,still=await replay();
  await page.locator('[data-pilot-pane]').nth(2).locator('[data-pilot-focus]').click();
  await page.waitForFunction(id=>{const p=window.__UAV_PILOT_TEST__.snapshot();return p.layout==='focus'&&p.selectedId===id;},third);
  assert.equal((await replay()).time,still.time);
  await layout('all');
  record('a chosen multiview tile opens rear focus at the same instant');

  // Observe actual rendering while replay advances, without making an FPS promise.
  const perfStart=await pilot();await page.locator('#playButton').click();
  await page.waitForFunction(t=>window.uavReplay.snapshot().time>t,perfStart.time);
  const samples=await page.evaluate(async()=>{
   const out=[],start=performance.now();
   while(performance.now()-start<1600){
    const p=window.__UAV_PILOT_TEST__.snapshot();out.push({wall:performance.now()-start,time:p.time,renderedTime:p.renderedTime,views:p.views.map(v=>v.time),frames:p.frames??p.frameCount??null});
    await new Promise(resolve=>setTimeout(resolve,80));
   }return out;
  });
  for(const sample of samples)assert.ok(sample.views.every(t=>t===sample.renderedTime),'Every viewport uses one rendered timestamp');
  assert.ok(samples.at(-1).time>samples[0].time,'Eight-view replay continues');
  const wall=samples.at(-1).wall-samples[0].wall;
  report.performance={mode:'eight rear views',viewport:[1720,1140],samples: samples.length,wall_ms:wall,
   simulation_seconds_advanced:samples.at(-1).time-samples[0].time,
   unique_rendered_frames:new Set(samples.map(s=>s.renderedTime)).size,samples};
  await page.locator('#playButton').click();await layout('focus');
  record('measured eight-view synchronized playback');

  const pane=page.locator('[data-pilot-pane]').first();await pane.scrollIntoViewIfNeeded();
  const box=await pane.boundingBox();assert.ok(box&&box.width>200&&box.height>160);
  const camBefore=(await pilot()).views[0].camera;
  const startTime=(await replay()).time;await page.locator('#playButton').click();
  await page.mouse.move(box.x+box.width*.45,box.y+box.height*.55);await page.mouse.down();
  await page.mouse.move(box.x+box.width*.63,box.y+box.height*.43,{steps:15});
  await page.waitForFunction(t=>window.uavReplay.snapshot().time>t+.5,startTime);
  assert.equal((await replay()).playing,true,'Camera drag does not stop flight replay');
  await page.mouse.up();
  const camAfter=(await pilot()).views[0].camera;
  assert.ok(camAfter.manual||JSON.stringify(camAfter)!==JSON.stringify(camBefore),'Manual camera change remains recorded');
  await page.mouse.wheel(0,-220);
  await page.waitForTimeout(250);
  const zoomed=(await pilot()).views[0].camera.distance;
  await page.waitForTimeout(350);
  close((await pilot()).views[0].camera.distance,zoomed,'Wheel distance remains fixed',1e-4);
  await page.locator('#playButton').click();
  const chosen=(await pilot()).selectedId;
  const next=fleet.find(n=>n.id!==chosen).id;
  const beforeSwitch=await replay();await page.locator(`[data-pilot-drone="${next}"]`).click();await waitPilot();
  assert.equal((await replay()).time,beforeSwitch.time);assert.equal((await replay()).playing,false);
  close((await pilot()).views[0].camera.distance,zoomed,'Distance retained on aircraft change',1e-4);
  await page.locator('#pilotReturnFollow').click();await waitPilot();
  close((await pilot()).views[0].camera.distance,zoomed,'Return follow preserves chosen distance',1e-4);
  record('drag and wheel preserve live playback and user camera distance');

  await seek(1300);await seek(56);
  const rewound=await pilot();assert.equal(rewound.renderedTime,56);
  const n=(await expectedPositions(56)).find(n=>n.id===rewound.selectedId);
  close(rewound.views[0].position.z,n.z,'Rewind altitude is current, not future');
  assert.ok(rewound.views.every(v=>[...Object.values(v.position)].filter(x=>typeof x==='number').every(Number.isFinite)));
  record('rewind resets to recorded position without future-camera drift');

  for(let i=0;i<5;i++){await layout('all');await layout('focus');}
  assert.equal((await pilot()).contexts,1);
  assert.equal(await page.locator('#pilotViews').count(),1);
  record('repeat multiview entry exit does not duplicate the renderer');
  await page.locator('#timeInput').focus();await page.keyboard.press('Space');
  assert.equal((await replay()).playing,false,'Space inside a numeric input is not a playback shortcut');
  await page.locator('[data-pilot-pane]').first().click({position:{x:120,y:120}});
  report.spaceFocus=await page.evaluate(()=>({tag:document.activeElement.tagName,markup:document.activeElement.outerHTML.slice(0,200),replay:window.uavReplay.snapshot()}));
  await page.keyboard.press('Space');await page.waitForFunction(()=>window.uavReplay.snapshot().playing);
  await page.keyboard.press('Space');await page.waitForFunction(()=>!window.uavReplay.snapshot().playing);
  record('existing Space playback shortcut preserves native input exceptions');
  await seek(314.5);await view('overview');
  await page.locator('[data-map-view="2d"]').click();
  await page.waitForFunction(()=>window.__UAV_MAP_TEST__.snapshot().viewMode==='2d');
  await page.locator('[data-map-view="3d"]').click();
  await page.waitForFunction(()=>window.__UAV_MAP_TEST__.snapshot().viewMode==='3d');
  assert.equal((await replay()).time,314.5);
  await screenshot('overview-preserved');
  assert.deepEqual(await page.locator('#metricCards .metric-value').allInnerTexts(),initialMetrics);
  assert.equal(await sourceDigest(),digest,'Camera UI does not mutate research coordinates, RF frames, final metrics or events');
  record('existing overview top 2D 3D and research data unchanged');

  // Independent incident clock remains separate from the ordinary replay camera.
  const quick=page.locator('#incidentQuickSelect');
  if(await quick.locator('option').count()){
   const main=await replay();await page.locator('#incidentOpen').click();
   await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
   const slider=page.locator('#incidentTime');
   const target=await slider.evaluate(n=>Math.min(Number(n.max),Number(n.value)+.5));
   await slider.fill(String(target));await slider.dispatchEvent('input');
   await page.waitForFunction(t=>window.__PLAYBACK_TEST__.snapshot().incident.time===t,target);
   assert.equal((await replay()).time,main.time,'Incident time changes do not seek the ordinary replay');
   await page.locator('#incidentClose').click();
   record('incident replay keeps its independent clock');
  }
  const other=page.getByTestId('library-cards').locator('button[data-region]:not([data-region="bundang"])').first();
  const otherId=await other.getAttribute('data-region');await other.click();
  await page.waitForFunction(r=>window.uavReplay.snapshot().region===r&&!window.uavReplay.snapshot().loading,otherId);
  await page.waitForFunction(()=>{
   const p=window.__UAV_PILOT_TEST__?.snapshot(),s=window.uavReplay.snapshot();
   return p?.enabled&&p.region===s.region&&p.runId===s.run_id&&p.revision===s.revision;
  });
  // The explicit overview choice above survives a region change; the same rear
  // view remains available for this region's own immutable flight.
  await view('pilot');
  const otherPilot=await pilot(),otherReplay=await replay();
  const otherFleet=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.map(node=>node.id));
  assert.equal(otherPilot.region,otherId);assert.equal(otherPilot.runId,otherReplay.run_id);
  assert.equal(otherPilot.revision,otherReplay.revision);
  for(const view of otherPilot.views){
   assert.ok(otherFleet.includes(view.id),'Another region uses only its own recorded aircraft');
   const position=(await expectedPositions(otherReplay.time)).find(node=>node.id===view.id);
   close(view.position.x,position.x,'Other-region recorded x');close(view.position.y,position.y,'Other-region recorded y');
   close(view.position.z,position.z,'Other-region recorded altitude');
  }
  record('another region supports the same rear view with its own flight identity and coordinates');
  await page.setViewportSize({width:520,height:900});
  await card.click();await page.waitForFunction(()=>window.uavReplay.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading);
  await view('pilot');await layout('all');
  assert.equal((await pilot()).views.length,fleet.length,'Responsive layout does not silently omit aircraft');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await screenshot('mobile-eight-views');
  record('small viewport retains all aircraft and accessible view controls');
  assert.deepEqual(report.errors,[]);
  assert.ok(!report.consoleErrors.some(e=>/CONTEXT_LOST|Too many active WebGL|out of memory|INVALID_(?:VALUE|OPERATION)/i.test(e)),JSON.stringify(report.consoleErrors));
  console.log('PASS drone views '+report.cases.length+' scenarios');
 }catch(error){
  report.failure=String(error.stack||error);
  if(page){report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),pilot:window.__UAV_PILOT_TEST__?.snapshot()})).catch(()=>null);await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});}
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
