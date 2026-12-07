// Read-only regression on the isolated prepared candidate. Does not run a flight,
// update code, change research data, or restart any service.
// node lower_analysis_browser.cjs http://127.0.0.1:8198/regions OUTPUT_DIRECTORY
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/lower-analysis']=process.argv.slice(2);
assert.ok(url,'Pass the isolated prepared dashboard URL');
assert.notEqual(new URL(url).port,'8092','Use the isolated candidate, not the primary dashboard');
const near=(actual,expected,label,tolerance=1e-5)=>assert.ok(Number.isFinite(actual)&&Number.isFinite(expected)&&
 Math.abs(actual-expected)<=tolerance,`${label}: ${actual} != ${expected}`);

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const report={cases:[],errors:[],consoleErrors:[],mutationRequests:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'lower-analysis.json'),JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 let page;
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});page.setDefaultTimeout(60000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  page.on('request',request=>{
   if(!['GET','HEAD','OPTIONS'].includes(request.method())&&!/(?:socket\.io|_nicegui)/.test(new URL(request.url()).pathname))
    report.mutationRequests.push({method:request.method(),url:request.url()});
  });
  const lower=()=>page.evaluate(()=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot());
  const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
  const right=()=>page.evaluate(()=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot());
  const record=(name,extra={})=>{report.cases.push({name,status:'passed',...extra});save();console.log('PASS '+name);};
  const waitLower=()=>page.waitForFunction(()=>{
   const s=window.uavReplay?.snapshot(),l=window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot();
   return s&&!s.loading&&l?.active&&l.identity?.run_id===s.run_id&&l.identity?.revision===s.revision&&
    l.time===s.time&&l.node===s.observer&&l.peer===s.peer;
  });
  async function seek(time){
   await page.locator('#timeInput').fill(String(time));await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(time=>window.uavReplay.snapshot().time===time&&!window.uavReplay.snapshot().loading,time);
   await waitLower();
   await page.waitForFunction(time=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot().time===time,time);
  }
  async function tab(name){
   await page.locator(name==='operations'?'#lowerAnalysisOperationsTab':'#lowerAnalysisRadioTab').click();
   await page.waitForFunction(name=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot().tab===name,name);await waitLower();
  }
  async function select(id){
   await page.locator(`#lowerAnalysisFleet [data-lower-drone="${id}"]`).click();
   await page.waitForFunction(id=>window.uavReplay.snapshot().observer===id,id);await waitLower();
  }
  async function peer(id){
   await page.locator('#fmPeer').selectOption(id);
   await page.waitForFunction(id=>window.uavReplay.snapshot().peer===id,id);await waitLower();
  }
  async function details(selector,open){
   const node=page.locator(selector);
   if(await node.evaluate(n=>n.open)!==open)await node.locator(':scope > summary').click();
   assert.equal(await node.evaluate(n=>n.open),open);
  }
  async function screenshot(name,locator=page.locator('#lowerAnalysis')){
   const filename=path.join(output,name+'.png');await locator.screenshot({path:filename});
   report.screenshots.push(filename);save();
  }
  async function digest(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state;
   const source={positions:s.overview.positions,rf_frames:s.overview.rf_frames,
    events:s.events,final_metrics:s.manifest.final_metrics};
   const hash=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify(value))))].map(v=>v.toString(16).padStart(2,'0')).join('');
   return Object.fromEntries(await Promise.all(Object.entries(source).map(async([key,value])=>[key,await hash(value)])));
  });}
  async function camera(){return page.evaluate(()=>{
   const p=window.__UAV_PILOT_TEST__?.snapshot();
   if(p?.active)return {kind:'pilot',layout:p.layout,selectedId:p.selectedId,activePane:p.activePane,
    views:p.views.map(v=>({id:v.id,distance:v.camera.distance,yaw:v.camera.yaw,pitch:v.camera.pitch,
     lookAhead:v.camera.lookAhead,eye:v.camera.eye,target:v.camera.target}))};
   const m=window.__UAV_MAP_TEST__?.snapshot();
   return {kind:'overview',camera:m?.camera,follow:m?.follow,viewMode:m?.viewMode,frameMode:m?.frameMode};
  });}
  async function expectedFleet(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state,base='/part2/replay/'+window.uavReplay.snapshot().source+'/';
   const [{commAt},{aircraftPaint},{intervalAt}]=await Promise.all([import(base+'comm_state.js'),import(base+'map_status.js'),import(base+'render.js')]);
   const comm=commAt(s,intervalAt(s.overview.rf_frames,s.time),s.time,s.node,s.peer);
   return {connected:comm.connected,groups:comm.groups,nodes:s.manifest.fleet.map(node=>{
    const c=comm.nodes.find(n=>n.id===node.id),role=window.__UAV_OPERATIONS__.getRole(node.id);
    return {id:node.id,role:role?.label||(node.role==='search'?'수색':'중계'),duty:role?.duty||node.role,
     status:c?.status||'unknown',color:aircraftPaint(comm,node.id).color,selected:node.id===s.node};
   })};
  });}
  async function verifyFleet(){
   const l=await lower(),expected=await expectedFleet();
   assert.deepEqual(l.fleet.map(n=>n.id).sort(),expected.nodes.map(n=>n.id).sort());
   assert.equal(await page.locator('#lowerAnalysisFleet [data-lower-drone]').count(),expected.nodes.length);
   for(const e of expected.nodes){
    const actual=l.fleet.find(n=>n.id===e.id);assert.ok(actual);
    for(const key of ['role','status','color','selected'])assert.equal(actual[key],e[key],e.id+' '+key);
    if('duty' in actual)assert.equal(actual.duty??null,e.duty);
    const button=page.locator(`#lowerAnalysisFleet [data-lower-drone="${e.id}"]`);
    assert.ok((await button.innerText()).includes(e.role),'Role text survives status consolidation');
    assert.ok(actual.text&&(await button.innerText()).includes(actual.text),'Status has readable text as well as color');
   }
   return expected;
  }
  async function radioReady(){
   await page.waitForFunction(()=>document.querySelector('#fmRadioHost')?.dataset.loadState==='ready'&&
    document.querySelector('#flightRadioPlot')?._fullLayout&&document.querySelector('#flightRadioPlot').getBoundingClientRect().width>200);
  }
  async function radioSource(field){return page.evaluate(async field=>{
   const s=window.__SWARM_DEBUG__.state,base='/part2/replay/'+window.uavReplay.snapshot().source+'/';
   const {flightRadioReading}=await import(base+'flight_radio.js');
   const directions=[{observer:s.node,peer:s.peer},{observer:s.peer,peer:s.node}];
   const result=await Promise.all(directions.map(async query=>{
    const data=await window.__PORTABLE__.api('/api/runs/'+encodeURIComponent(s.runId)+'/timeline?'+
     new URLSearchParams({revision:s.revision,...query,from:0,to:s.duration,at:s.time,channels:'observations'}));
    const rows=Array.isArray(data)?data:[...(data.observations||[]),...(data.at?.observations||[])];
    const deduplicated=new Map(rows.filter(row=>row.observer_id===query.observer&&row.peer_id===query.peer)
     .map(row=>[row.available_at_s??row.observed_at_s,row]));
    const reading=flightRadioReading([...deduplicated.values()].sort((a,b)=>(a.available_at_s??a.observed_at_s)-(b.available_at_s??b.observed_at_s)),field,s.time);
    const unit=field.includes('power')?'dBm':'dB';
    return {...query,reading,display:reading.valid?reading.value.toLocaleString('ko-KR',{maximumFractionDigits:1})+' '+unit:reading.reason};
   }));return result;
  },field);}
  async function noReferenceUI(){
   for(const selector of ['#fmEvaluationTab','#fmEvaluationView','.forecast-evaluation','#feRecall','#fePlot','#feTableBody'])
    assert.equal(await page.locator(selector).count(),0,'Retired reference view is absent: '+selector);
   const help=page.locator('#fmRecallHelp');
   if(await help.count())assert.ok(!/별도\s*기준\s*비행|예측\s*성능\s*평가.*탭/.test(await help.textContent()),
    'Retained common help describes current-flight indicators without a retired reference-view entry');
  }

  await page.goto(url);
  const bundang=page.getByTestId('library-cards').locator('button[data-region="bundang"]');
  await bundang.waitFor();await bundang.click();await waitLower();
  await page.waitForFunction(()=>window.__UAV_OPERATIONS_TEST__.snapshot().status==='available');
  const initial=await replay();report.run=initial;report.sourceBefore=await digest();
  const response=await page.request.get(new URL('/part2/team/'+encodeURIComponent(initial.run_id)+'/'+
   encodeURIComponent(initial.revision)+'/operations',url).href);
  assert.ok(response.ok());const operations=await response.json();assert.equal(operations.status,'available');
  const fleet=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.map(n=>({id:n.id,role:n.role})));
  const altitude=operations.roles.find(n=>n.duty==='altitude_relay'),ordinary=operations.roles.find(n=>n.duty==='search');
  assert.ok(altitude&&ordinary,'Prepared source has distinct search and altitude-operation targets');
  const fixed=operations.roles.find(n=>n.duty==='fixed_relay');assert.ok(fixed);
  await page.waitForFunction(()=>window.__UAV_PILOT_TEST__?.snapshot().active);
  assert.equal(await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot().ghost),false,'Bundang starts in drone view with buildings unmodified');
  assert.equal((await lower()).tab,'operations','Flight operations is the default lower tab');
  assert.deepEqual(await page.locator('#lowerAnalysis [role="tab"]').allInnerTexts(),['비행 운용','통신 상세']);
  assert.equal(await page.locator('#lowerAnalysis').count(),1);
  assert.equal(await page.locator('#lowerAnalysisOperations #operationsPanel').count(),1);
  assert.equal(await page.locator('#lowerAnalysisRadio #fmRadioView').count(),1);
  assert.equal(await page.locator('#lowerAnalysisSources,#provenanceContent,.provenance-panel').count(),0);
  assert.equal(await page.locator('#flightMetricsPanel').count(),1);
  assert.equal(await page.locator('#lowerAnalysis #flightMetricsPanel').count(),0,'Overall graph remains on the right');
  assert.equal(await page.locator('#lowerAnalysis #currentFlightRecall').count(),0);
  assert.equal(await page.locator('[data-ops="roles"]').isVisible(),false,'Old duplicate role row is retired');
  await noReferenceUI();await verifyFleet();
  for(const selector of ['#fmRiskBasis','[data-ops="chart-details"]','[data-ops="records-details"]'])
   assert.equal(await page.locator(selector).evaluate(n=>n.open),false,'Large evidence starts collapsed');
  for(const selector of ['#nodeSelect','#peerSelect','#nodeDetail','#predictionDetail','#controlTraceDetail','#actionDetail','#fmPairs'])
   assert.equal(await page.locator(selector).count(),0,'Retired right-hand details are not recreated below');
  assert.equal(await page.getByTestId('library-cards').locator('button[data-region]').count(),50);
  assert.ok(!/탐지율/.test((await page.getByTestId('library-cards').allInnerTexts()).join(' ')),'Prior card cleanup is preserved');
  record('one lower analysis area contains two current-flight tabs and one common fleet without the retired provenance section');

  const instants=[];
  await select(ordinary.drone_id);
  for(const time of [10,79,314.5]){
   await seek(time);const expected=await verifyFleet(),l=await lower();
   const read=await page.evaluate(()=>window.__UAV_OPERATIONS_TEST__.snapshot().readout);
   assert.equal(read.selected.id,ordinary.drone_id);assert.equal(read.time,time);
   const height=await page.evaluate(({time,id})=>{
    const rows=window.__SWARM_DEBUG__.state.overview.positions,a=rows.filter(row=>row.sample_time_s<=time).at(-1),b=rows[rows.indexOf(a)+1];
    const first=a.uavs.find(n=>n.id===id),second=b?.uavs.find(n=>n.id===id);
    return second?first.z+(second.z-first.z)*(time-a.sample_time_s)/(b.sample_time_s-a.sample_time_s):first.z;
   },{time,id:ordinary.drone_id});
   near(read.selected.height,height,'Selected aircraft altitude follows source');
   const displayedHeight=Number((await page.locator('[data-ops="height"]').innerText()).replace(/,/g,'').match(/[-+]?\d+(?:\.\d+)?/)?.[0]);
   near(displayedHeight,height,'Visible selected-aircraft altitude',.051);
   assert.equal((await page.locator('[data-ops="target"]').innerText()).trim(),'','Search aircraft does not inherit the altitude relay target');
   assert.ok((await page.locator('[data-ops="selected-label"]').innerText()).includes(l.fleet.find(n=>n.id===ordinary.drone_id).label));
   if(read.stage.droneId){
    const owner=l.fleet.find(n=>n.id===read.stage.droneId);assert.ok(owner);
    assert.ok((await page.locator('[data-ops="stage-label"]').innerText()).includes(owner.label),'Separate altitude operation retains its actual target');
    assert.equal(l.operationStage.droneId,read.stage.droneId);
   }
   instants.push({time,node:l.node,selectedHeight:read.selected.height,stageOwner:read.stage.droneId,
    stage:read.stage.label,networkConnected:expected.connected,isolatedOrSeparated:expected.nodes.filter(n=>n.status==='down').map(n=>n.id)});
  }
  await seek(10);
  const wholeMission=await page.evaluate(()=>window.__UAV_OPERATIONS_TEST__.snapshot().readout.progress);
  assert.equal(wholeMission.reached,5);assert.equal(wholeMission.total,598);
  near(wholeMission.coverage,.046197583511,'Recorded whole-mission observation coverage',1e-10);
  const anotherSearch=operations.roles.find(n=>n.duty==='search'&&n.drone_id!==ordinary.drone_id);
  await select(anotherSearch.drone_id);
  assert.deepEqual(await page.evaluate(()=>window.__UAV_OPERATIONS_TEST__.snapshot().readout.progress),wholeMission,
   'Whole-mission progress does not become per-aircraft progress when A changes');
  const atTen=await verifyFleet();
  assert.equal(atTen.connected,true);
  assert.equal(atTen.nodes.find(n=>n.id===fixed.drone_id).status,'down','Recorded fixed relay can be isolated while search network is connected');
  assert.ok(atTen.groups.some(group=>group.length===1&&group[0]===fixed.drone_id));
  await select(ordinary.drone_id);
  record('selected height and altitude-operation target remain distinct; whole-mission progress and isolated relay retain their meaning',{instants,
   connectedWithSeparatedAircraft:instants.filter(s=>s.networkConnected===true&&s.isolatedOrSeparated.length)});
  await screenshot('flight-operations');

  await seek(64);await details('[data-ops="chart-details"]',true);await details('#fmRiskBasis',true);
  await page.waitForFunction(()=>document.querySelector('[data-ops="plot"]')?._fullLayout);
  const paused=await replay(),beforeCamera=await camera(),beforeRight=await right();
  await tab('radio');await radioReady();
  const oldPeer=(await replay()).peer,newPeer=fleet.find(n=>n.id!==paused.observer&&n.id!==oldPeer).id;
  await peer(newPeer);await radioReady();
  assert.equal((await replay()).time,paused.time);assert.equal((await replay()).playing,false);
  assert.deepEqual(await camera(),beforeCamera,'Changing tab or B preserves the current camera');
  assert.equal((await right()).recall,beforeRight.recall);
  await page.locator('#lowerAnalysisRange').selectOption('full');
  assert.equal(await page.locator('#fmRange').inputValue(),'full','Lower time range uses the existing shared range state');
  const duration=await page.evaluate(()=>window.__SWARM_DEBUG__.state.duration);
  await page.waitForFunction(duration=>{
   const range=document.querySelector('#flightRadioPlot')?._fullLayout?.xaxis?.range;
   return range&&range[0]===0&&range[1]===duration;
  },duration);
  await page.locator('#lowerAnalysisRange').selectOption('local');
  await page.waitForFunction(time=>{
   const range=document.querySelector('#flightRadioPlot')?._fullLayout?.xaxis?.range;
   return range&&range[0]===time-15&&range[1]===time+15;
  },paused.time);
  assert.equal((await replay()).time,paused.time);assert.deepEqual(await camera(),beforeCamera);
  const pair=(await replay());assert.notEqual(pair.observer,pair.peer);
  const route=page.locator('#fmRouteStatus'),plot=page.locator('#flightRadioPlot');
  assert.equal(await route.isVisible(),true);
  const routeBox=await route.boundingBox(),plotBox=await plot.boundingBox();
  assert.ok(routeBox&&plotBox&&routeBox.y+routeBox.height<plotBox.y,'Actual route appears before the signal graph');
  assert.equal(await page.locator('#fmGroups').count(),1,'Group/isolation evidence survives');
  if(await page.locator('#fmReachNetwork').count())assert.equal(await page.locator('#fmReachNetwork').isVisible(),false,
   'Lower radio does not duplicate the large whole-network state card');
  assert.ok(!/도달 가능한|도달 수색쌍|쌍 도달률/.test(await page.locator('#lowerAnalysis').innerText()));
  const observations=[];
  for(const field of ['beacon_received_sinr_db','beacon_received_power_dbm','last_ack_sinr_db','last_ack_received_power_dbm']){
   await page.locator('#flightRadioMetric').selectOption(field);await radioReady();
   const expected=await radioSource(field);
   for(let i=0;i<2;i++){
    const target=page.locator(`.flight-radio-reading[data-direction="${i}"]`);
    await page.waitForFunction(({i,text})=>document.querySelector(`.flight-radio-reading[data-direction="${i}"] .flight-radio-value`)?.textContent===text,{i,text:expected[i].display});
    assert.equal(await target.getAttribute('data-valid'),String(expected[i].reading.valid));
    if(expected[i].reading.valid)assert.ok(expected[i].reading.available<=pair.time,'Current radio card cannot use a future observation');
   }
   observations.push({field,directions:expected});
  }
  assert.equal(await page.locator('.flight-radio-details [data-rf-field]').count(),5);
  const graph=await plot.evaluate(node=>({width:node._fullLayout.width,shapes:node._fullLayout.shapes,
   traces:node.data.map(t=>({x:t.x,y:t.y,customdata:t.customdata,opacity:t.marker.opacity}))}));
  assert.ok(graph.width>200);assert.ok(graph.shapes.length>1,'Direct-link strips and outage shading remain');
  let future=0;
  for(const trace of graph.traces)for(let i=0;i<trace.x.length;i++){
   const isFuture=trace.customdata[i][0]>pair.time;assert.equal(trace.opacity[i],isFuture ? .25 : 1);
   if(isFuture){future++;assert.match(trace.customdata[i][1],/이후/);}
  }
  await tab('operations');
  assert.equal(await page.locator('[data-ops="chart-details"]').evaluate(n=>n.open),true);
  assert.equal(await page.locator('#fmRiskBasis').evaluate(n=>n.open),true);
  assert.equal((await replay()).peer,newPeer);assert.equal((await replay()).time,paused.time);
  record('radio retains causal bidirectional measurements, units, future markers, route order and evidence state',{observations,futurePoints:future});
  await tab('radio');await radioReady();await screenshot('communication-details');

  // Choosing the current peer as A must choose a valid different peer.
  await select(newPeer);const switched=await replay();assert.equal(switched.observer,newPeer);
  assert.notEqual(switched.observer,switched.peer);assert.ok(fleet.some(n=>n.id===switched.peer));
  await select(ordinary.drone_id);await tab('operations');
  const oldEntry=await page.evaluate(()=>{
   const action=window.__FLIGHT_METRICS_TEST__?.openEvaluation;if(!action)return false;action();return true;
  });
  if(oldEntry){await page.waitForFunction(()=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot().tab==='operations');await waitLower();}
  await noReferenceUI();assert.equal((await replay()).time,64);
  record('A/B normalization avoids self-pairs and retired evaluation entry cannot restore its old screen');

  await page.locator('[data-drone-view="pilot"]').click();
  await page.waitForFunction(()=>window.__UAV_PILOT_TEST__.snapshot().active&&window.__UAV_PILOT_TEST__.snapshot().renderedTime===64);
  await page.locator('#pilotDistance').evaluate(n=>{n.value='73';n.dispatchEvent(new Event('input',{bubbles:true}));});
  await page.waitForFunction(()=>window.__UAV_PILOT_TEST__.snapshot().views[0]?.camera.distance===73);
  const pane=page.locator('[data-pilot-pane]').first();await pane.scrollIntoViewIfNeeded();
  const box=await pane.boundingBox();
  await page.mouse.move(box.x+box.width*.4,box.y+box.height*.5);await page.mouse.down();
  await page.mouse.move(box.x+box.width*.55,box.y+box.height*.4,{steps:10});await page.mouse.up();
  await page.waitForTimeout(150);const manual=await camera();
  await tab('radio');const currentPair=await lower();
  await peer(fleet.find(n=>n.id!==currentPair.node&&n.id!==currentPair.peer).id);
  await radioReady();await details('.flight-radio-details',true);await tab('operations');await details('#fmRiskBasis',false);
  assert.deepEqual(await camera(),manual,'Tabs, B and evidence toggles preserve manual rear-camera distance and orientation');
  for(const layout of ['pair','all','focus']){
   await page.locator(`[data-pilot-layout="${layout}"]`).click();
   await page.waitForFunction(layout=>window.__UAV_PILOT_TEST__.snapshot().layout===layout,layout);
   if(layout==='pair'){
    await page.waitForFunction(()=>window.__UAV_PILOT_TEST__.snapshot().views.length===2);
    assert.deepEqual(await page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot().views.map(v=>v.id).sort()),
     [fixed.drone_id,altitude.drone_id].sort(),'Initial two-aircraft comparison prefers the recorded fixed and altitude relays');
   }
   assert.equal(await page.locator('#lowerAnalysis').count(),1);
   assert.equal(await page.locator('#lowerAnalysisFleet [data-lower-drone]').count(),fleet.length);
   assert.equal(await page.locator('#flightMetricsPanel').count(),1);
  }
  await page.locator('[data-drone-view="overview"]').click();
  record('one shared lower analysis survives manual rear camera and 1/2/all camera layouts');

  await seek(56);await page.locator('#speedSelect').selectOption('1');await page.locator('#playButton').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().time>56);
  const live=[];
  for(let i=0;i<3;i++){
   await tab('radio');await radioReady();
   const s=await replay();await peer(fleet.find(n=>n.id!==s.observer&&n.id!==s.peer).id);
   await tab('operations');await details('#fmRiskBasis',i%2===0);await waitLower();
   const r=await replay(),l=await lower();assert.equal(r.playing,true);near(l.time,r.time,'Live lower clock',.51);
   live.push({time:r.time,tab:l.tab,node:l.node,peer:l.peer});
  }
  assert.ok(live.at(-1).time>live[0].time,'Replay advances through tab and B interactions');
  await page.locator('#playButton').click();await waitLower();
  record('tab switching, peer changes and evidence expansion preserve live replay',{samples:live});

  await seek(314.5);await tab('operations');await details('[data-ops="records-details"]',true);
  const recordButton=page.locator('[data-record="altitude-window-0-verified"]');
  await recordButton.waitFor();await recordButton.click();
  const recorded=await replay();await waitLower();
  assert.notEqual(recorded.time,314.5,'Explicit operation record performs its documented seek');
  assert.equal((await right()).time,recorded.time);assert.equal((await lower()).time,recorded.time);
  await tab('radio');await radioReady();
  const axis=await page.locator('#flightRadioPlot').evaluate(node=>({x:node._fullLayout.xaxis._offset,
   y:node._fullLayout.yaxis._offset,width:node._fullLayout.xaxis._length,height:node._fullLayout.yaxis._length}));
  await page.locator('#flightRadioPlot').scrollIntoViewIfNeeded();
  const signalBox=await page.locator('#flightRadioPlot').boundingBox(),beforeSeek=(await replay()).time;
  await page.mouse.click(signalBox.x+axis.x+axis.width*.25,signalBox.y+axis.y+axis.height*.5);
  await page.waitForFunction(time=>window.uavReplay.snapshot().time!==time,beforeSeek);await waitLower();
  assert.equal((await right()).time,(await replay()).time);
  record('operation records and signal graphs explicitly seek the same map, right summary and lower clock');

  // Separate incident replay is not the removed reference-flight evaluation.
  await page.locator('#incidentOpen').click();
  await page.locator('#incidentDialog[open][data-ready="true"]').waitFor();
  const incidentMain=await replay(),slider=page.locator('#incidentTime');
  const target=await slider.evaluate(n=>Math.min(Number(n.max),Number(n.value)+.5));
  await slider.evaluate((n,value)=>{n.value=String(value);n.dispatchEvent(new Event('input',{bubbles:true}));},target);
  await page.waitForFunction(time=>window.__PLAYBACK_TEST__.snapshot().incident.time===time,target);
  assert.equal((await replay()).time,incidentMain.time);assert.equal((await lower()).time,incidentMain.time);
  await page.locator('#incidentClose').click();record('current-flight incident analysis retains its independent clock');
  await seek(0);await tab('radio');await radioReady();await verifyFleet();
  for(const field of ['beacon_received_sinr_db','last_ack_sinr_db']){
   await page.locator('#flightRadioMetric').selectOption(field);
   const expected=await radioSource(field);
   for(const reading of expected)assert.ok(!reading.reading.valid||reading.reading.available<=0);
  }
  assert.equal((await right()).finalized,0);record('rewind returns radio and cumulative outcomes to causal time zero');

  await page.locator('#flightNominal').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);
  await waitLower();await verifyFleet();assert.equal((await right()).status,'not_applicable');
  await page.locator('#lowerAnalysis [data-la="operations-empty"]').waitFor({state:'visible'});
  assert.match(await page.locator('#lowerAnalysis [data-la="operations-empty"]').innerText(),/기본|미적용|기록/);
  assert.ok((await lower()).fleet.every(n=>!['fixed_relay','altitude_relay'].includes(n.duty)),'Nominal clears applied-only duties');
  await noReferenceUI();record('nominal retains current fleet and clear unavailable-operation/prediction semantics');
  const other=page.getByTestId('library-cards').locator('button[data-region="sangam_dmc"]');await other.click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().region==='sangam_dmc'&&!window.uavReplay.snapshot().loading);
  await waitLower();
  await page.waitForFunction(()=>{
   const s=window.uavReplay.snapshot(),r=window.__UAV_RIGHT_NETWORK_TEST__.snapshot(),p=window.__UAV_PILOT_TEST__.snapshot();
   return r.active&&r.identity.run_id===s.run_id&&r.identity.revision===s.revision&&p.active&&p.runId===s.run_id;
  });
  const otherReplay=await replay(),otherLower=await lower(),otherRight=await right();
  assert.equal(otherLower.active,true);assert.equal(otherLower.identity.run_id,otherReplay.run_id);
  assert.equal(otherLower.identity.revision,otherReplay.revision);assert.notEqual(otherReplay.run_id,initial.run_id);
  assert.equal(otherRight.region,'sangam_dmc');assert.equal(otherLower.tab,'operations','New regional flight resets the lower tab to operations');
  assert.equal(await page.locator('#lowerAnalysis').count(),1);
  assert.equal(await page.locator('#lowerAnalysisOperations #operationsPanel').count(),1);
  assert.equal(await page.locator('#lowerAnalysisRadio #fmRadioView').count(),1);
  assert.equal(await page.locator('.detail-column > #flightMetricsPanel').count(),1);
  assert.equal(await page.locator('.detail-column > .inspector').count(),0);
  assert.equal(await page.locator('.main-column > #operationsPanel').count(),0);
  await verifyFleet();
  const otherGap=await page.evaluate(()=>document.querySelector('#lowerAnalysis').getBoundingClientRect().top-
   document.querySelector('#mapPanel').getBoundingClientRect().bottom);
  assert.ok(Math.abs(otherGap-18)<=1,'Other regions use the shared 18px map-to-analysis spacing');
  await noReferenceUI();record('another region uses the same active lower tabs, current fleet and pinned right summary');
  await bundang.click();await waitLower();
  if((await replay()).mode==='nominal'){await page.locator('#flightV21').click();await waitLower();}
  assert.equal((await replay()).run_id,initial.run_id);await seek(314.5);await verifyFleet();
  report.sourceAfter=await digest();assert.deepEqual(report.sourceAfter,report.sourceBefore);
  record('original positions, RF, events and final metrics are unchanged after every UI transition');

  await page.setViewportSize({width:520,height:900});await waitLower();await tab('radio');await radioReady();
  const geometry=await page.evaluate(()=>{
   const r=document.querySelector('#lowerAnalysis').getBoundingClientRect(),map=document.querySelector('#mapPanel').getBoundingClientRect();
   const buttons=[...document.querySelectorAll('#lowerAnalysisFleet [data-lower-drone]')].map(n=>{
    const b=n.getBoundingClientRect();return {left:b.left,right:b.right,width:b.width,height:b.height};});
   return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,lower:{left:r.left,right:r.right,top:r.top},mapBottom:map.bottom,buttons};
  });
  assert.ok(geometry.scrollWidth<=geometry.width+1,'Narrow viewport has no horizontal overflow');
  assert.ok(geometry.lower.top>=geometry.mapBottom-1,'Lower analysis flows below the map');
  assert.equal(geometry.buttons.length,fleet.length);
  for(const b of geometry.buttons)assert.ok(b.width>55&&b.height>25&&b.left>=-1&&b.right<=geometry.width+1,'Every aircraft remains accessible');
  report.smallViewport=geometry;await screenshot('small-communication-details');
  await page.waitForFunction(()=>{
   const plot=document.querySelector('#flightRadioPlot');
   return plot?._fullLayout&&Math.abs(plot._fullLayout.width-plot.getBoundingClientRect().width)<=2;
  });
  record('small viewport retains both tabs, all current aircraft and full-width signal graph');
  assert.deepEqual(report.mutationRequests,[]);assert.deepEqual(report.errors,[]);
  assert.ok(!report.consoleErrors.some(e=>/CONTEXT_LOST|Too many active WebGL|out of memory|INVALID_(?:VALUE|OPERATION)/i.test(e)),JSON.stringify(report.consoleErrors));
  console.log('PASS lower analysis '+report.cases.length+' scenarios');
 }catch(error){
  report.failure=String(error.stack||error);
  if(page){report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),
   lower:window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot(),right:window.__UAV_RIGHT_NETWORK_TEST__?.snapshot(),
   operations:window.__UAV_OPERATIONS_TEST__?.snapshot(),pilot:window.__UAV_PILOT_TEST__?.snapshot()})).catch(()=>null);
   await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});}
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
