// Read-only regression. Use the prepared isolated snapshot, never the primary app.
// node right_network_browser.cjs http://127.0.0.1:8197/regions OUTPUT_DIRECTORY
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/right-network']=process.argv.slice(2);
assert.ok(url,'Pass the isolated prepared dashboard URL');
assert.notEqual(new URL(url).port,'8092','This test must not run against the primary dashboard');
const near=(actual,expected,label)=>assert.ok(Number.isFinite(actual)&&Math.abs(actual-expected)<1e-7,
 `${label}: ${actual} != ${expected}`);

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const report={cases:[],errors:[],consoleErrors:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'right-network.json'),JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 let page;
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});page.setDefaultTimeout(60000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
  const right=()=>page.evaluate(()=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot());
  const metrics=()=>page.evaluate(()=>window.__FLIGHT_METRICS_TEST__.snapshot());
  const record=(name,extra={})=>{report.cases.push({name,status:'passed',...extra});save();console.log('PASS '+name);};
  const waitRight=()=>page.waitForFunction(()=>{
   const r=window.uavReplay?.snapshot(),n=window.__UAV_RIGHT_NETWORK_TEST__?.snapshot();
   return r&&!r.loading&&n?.active&&n.status!=='loading'&&n.time===r.time&&
    n.identity.run_id===r.run_id&&n.identity.revision===r.revision;
  });
  async function seek(time){
   await page.locator('#timeInput').fill(String(time));await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(time=>window.uavReplay.snapshot().time===time,time);await waitRight();
   await page.waitForFunction(time=>window.__FLIGHT_METRICS_TEST__.snapshot().time===time,time);
  }
  async function screenshot(name){
   const file=path.join(output,name+'.png');await page.locator('#analysisView').screenshot({path:file});
   report.screenshots.push(file);save();
  }
  async function digest(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state;
   const raw=JSON.stringify({positions:s.overview.positions,rf_frames:s.overview.rf_frames,
    events:s.events,final_metrics:s.manifest.final_metrics});
   return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw)))].map(v=>v.toString(16).padStart(2,'0')).join('');
  });}
  async function assertRemoved(){
   assert.equal(await page.locator('#flightMetricsPanel').count(),1);
   assert.equal(await page.locator('.detail-column > #flightMetricsPanel').count(),1);
   for(const selector of ['.detail-column > .inspector','#nodeSelect','#peerSelect','#predictionDetail',
    '#controlTraceDetail','#actionDetail'])
    assert.equal(await page.locator(selector).count(),0,selector+' is removed from the current team-flight presentation');
   for(const selector of ['#fmPairs','#fmRadioTab','#fmRadioView','#fmForecast'])
    assert.equal(await page.locator('#flightMetricsPanel').locator(selector).count(),0,selector+' is absent from the right summary');
   assert.equal(await page.locator('#lowerAnalysisRadio #fmRadioView').count(),1,'Existing pair analysis remains once in its lower tab');
   assert.equal(await page.locator('.main-column > #flightMetricsPanel').count(),0);
   assert.equal(await page.locator('#currentFlightRecall').count(),1);
   assert.ok(!/도달 가능한|도달 수색쌍|쌍 도달률/.test(await page.locator('#flightMetricsPanel').innerText()),
    'Right panel does not expose reachable-pair counts or ratios');
  }

  await page.goto(url);
  const bundang=page.getByTestId('library-cards').locator('button[data-region="bundang"]');
  await bundang.waitFor();await bundang.click();await waitRight();
  const initial=await replay(),initialMetrics=await page.locator('#metricCards .metric-value').allInnerTexts();
  report.run=initial;report.sourceBefore=await digest();
  const response=await page.request.get(new URL('/part2/team/'+encodeURIComponent(initial.run_id)+'/'+
   encodeURIComponent(initial.revision)+'/causal-recall',url).href);
  assert.ok(response.ok());const source=await response.json();
  assert.equal(source.identity.run_id,initial.run_id);assert.equal(source.identity.revision,initial.revision);
  assert.equal(source.status,'available','Prepared sample must provide actual same-flight evaluation');
  await assertRemoved();assert.equal(await page.locator('#fmMetric').inputValue(),'network_margin');
  assert.match(await page.locator('#flightMetricsPanel .fm-heading h3').innerText(),/전체 통신/);
  await page.locator('#mapPanel .presentation-evidence[data-scope="main"] .pe-network').waitFor({state:'visible'});
  assert.equal(await page.locator('#mapPanel .pe-risk-probability').count(),1,'Existing map forecast probability stays in place');
  record('one reused overall communication panel replaces selected-aircraft details without reachable-pair displays');

  const times=new Set([0,56,79,87,94,314.5,316.5,source.duration_s]);
  for(const row of source.timeline){times.add(row.time_s);if(row.time_s>0)times.add(Math.max(0,row.time_s-.01));}
  const readouts=[];
  for(const time of [...times].sort((a,b)=>a-b)){
   if(time>source.duration_s)continue;
   await seek(time);const actual=await right(),expected=source.timeline.filter(row=>row.time_s<=time).at(-1);
   assert.ok(expected&&expected.time_s<=time);
   for(const key of ['hits','finalized','misses','pending','recall'])assert.equal(actual[key],expected[key],key+' at '+time);
   assert.equal(actual.recordedTime,expected.time_s);
   assert.equal(actual.finalized,actual.hits+actual.misses);
   if(!expected.finalized)assert.equal(await page.locator('[data-rn="value"]').innerText(),'—','No fabricated zero-denominator rate');
   const legacy=await metrics();assert.equal(legacy.runId,initial.run_id);assert.equal(legacy.time,time);
   const comm=await page.evaluate(async()=>{
    const s=window.__SWARM_DEBUG__.state,base='/part2/replay/'+window.uavReplay.snapshot().source+'/';
    const [{commAt,formatMargin},{num}]=await Promise.all([import(base+'comm_state.js'),import(base+'render.js')]);
    const frame=s.overview.rf_frames.find(row=>s.time>=row.interval_start_s&&s.time<row.interval_end_s);
    const value=commAt(s,frame,s.time,s.node,s.peer);
    return {margin:value.margin,connected:value.connected,display:formatMargin(value.margin),timeLabel:num(s.time,1)+'초'};
   });
   if(comm.margin==null)assert.equal(legacy.margin,null);else near(legacy.margin,comm.margin,'Existing margin definition is unchanged');
   await page.waitForFunction(expected=>document.querySelector('#fmMargin')?.textContent===expected.display&&
    document.querySelector('#fmTime')?.textContent===expected.timeLabel,comm);
   readouts.push({time,recordedTime:actual.recordedTime,hits:actual.hits,finalized:actual.finalized,
    misses:actual.misses,pending:actual.pending,recall:actual.recall});
  }
  report.timeline=readouts;
  record('all causal transition boundaries match source counts and unchanged network margins',{instants:readouts.length});
  await seek(0);const zero=await right();
  assert.equal(zero.finalized,0);assert.equal(zero.recall,null);
  assert.equal(await page.locator('[data-rn="value"]').innerText(),'—');
  record('rewind removes future outcomes and preserves the zero-denominator state');

  await seek(314.5);const before=await right(),networkBefore=await metrics();
  await page.locator('[data-drone-view="pilot"]').click();
  await page.waitForFunction(()=>window.__UAV_PILOT_TEST__.snapshot().active);
  const fleet=await page.evaluate(()=>window.__SWARM_DEBUG__.state.manifest.fleet.map(n=>n.id));
  const operationsResponse=await page.request.get(new URL('/part2/team/'+encodeURIComponent(initial.run_id)+'/'+
   encodeURIComponent(initial.revision)+'/operations',url).href);
  assert.ok(operationsResponse.ok());const operations=await operationsResponse.json();
  const special=operations.roles.filter(role=>['fixed_relay','altitude_relay'].includes(role.duty));
  const pilotTime=(await replay()).time;
  for(const role of special){
   await page.locator(`[data-pilot-drone="${role.drone_id}"]`).click();
   await page.waitForFunction(id=>{
    const m=window.__UAV_RELAY_MISSIONS_TEST__.snapshot();return m.focusId===id&&m.visibleIds.length===1;
   },role.drone_id);
   const slot=page.locator('#pilotRelayMissionSlot'),own=slot.locator('.rm-card');
   assert.equal(await own.count(),1);assert.equal(await own.getAttribute('data-drone-id'),role.drone_id);
   assert.equal(await page.locator('#mapPanel .rm-card').count(),2,'Focus reuses an existing card without duplication');
   if(role.duty==='fixed_relay'){
    assert.match(await own.locator('.rm-purpose').innerText(),/지정|기준/);
    const rawCoordinates=own.locator('.rm-coordinates');
    if(await rawCoordinates.count())assert.equal(await rawCoordinates.isVisible(),false,'Raw coordinates are not default explanatory content');
   }
   const mini=page.locator('#pilotViews .pv-mini');
   await mini.waitFor({state:'visible'});
   const cardBox=await own.boundingBox(),miniBox=await mini.boundingBox();
   assert.ok(cardBox&&miniBox&&cardBox.y+cardBox.height<=miniBox.y+1,'Selected relay card sits above its mini map');
   await page.locator('#pvMiniToggle').click();
   await page.waitForFunction(()=>document.querySelector('#pilotViews .pv-mini').hidden);
   assert.equal(await own.isVisible(),true,'Mini-map toggle preserves the own-mission card');
   assert.equal((await replay()).time,pilotTime);
   await page.locator('#pvMiniToggle').click();
  }
  const ordinary=operations.roles.find(role=>!['fixed_relay','altitude_relay'].includes(role.duty));
  await page.locator(`[data-pilot-drone="${ordinary.drone_id}"]`).click();
  await page.waitForFunction(()=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot().visibleIds.length===0);
  assert.equal(await page.locator('#pilotRelayMissionSlot .rm-card').count(),0,'Ordinary aircraft has no relay own-mission card');
  record('special relay focus reuses its own card above an independent mini map; ordinary focus shows none');
  for(const id of fleet.slice(0,2)){
   await page.locator(`[data-pilot-drone="${id}"]`).click();await waitRight();
   const after=await right();
   for(const k of ['time','hits','finalized','misses','pending','recall'])assert.equal(after[k],before[k],k+' does not depend on selected aircraft');
   assert.equal((await metrics()).margin,networkBefore.margin);
  }
  for(const layout of ['pair','all','focus']){
   await page.locator(`[data-pilot-layout="${layout}"]`).click();
   await page.waitForFunction(layout=>window.__UAV_PILOT_TEST__.snapshot().layout===layout,layout);
   await assertRemoved();assert.equal((await right()).recall,before.recall);
   assert.equal((await right()).requests,before.requests,'Changing layout does not refetch evaluation');
   if(layout!=='focus')assert.equal(await page.locator('#pilotRelayMissionSlot .rm-card').count(),0,'Pair/all views do not duplicate own-mission panels');
  }
  await page.locator('[data-drone-view="overview"]').click();
  record('aircraft cameras and 1/2/8 layouts retain one overall-flight panel and one cached evaluation');
  await page.locator('#fmMetric').selectOption('pdr_so_far');
  await page.waitForFunction(()=>window.__FLIGHT_METRICS_TEST__.snapshot().metric==='pdr_so_far');
  await page.locator('#fmMetric').selectOption('information_shared_fraction');
  await page.locator('#fmMetric').selectOption('network_margin');
  await page.locator('#fmRange').selectOption('full');
  assert.equal((await replay()).time,314.5);
  await page.locator('#fmTimeline').press('Home');await page.waitForFunction(()=>window.uavReplay.snapshot().time===0);
  await waitRight();assert.equal((await right()).finalized,0);
  record('metric selection, full range and keyboard timeline seeking remain connected to the same replay');

  assert.equal(await page.locator('#fmEvaluationTab,#fmEvaluationView').count(),0,
   'Retired independent-flight evaluation has no visible or hidden replacement view');
  assert.equal((await right()).finalized,0,'Removing reference presentation does not change same-flight counts');
  await seek(314.5);await screenshot('bundang-overall-network');
  record('independent-flight evaluation tab and view are removed while current-flight evaluation remains');
  await page.locator('#flightNominal').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);
  await waitRight();assert.equal((await right()).status,'not_applicable');
  assert.equal(await page.locator('[data-rn="value"]').innerText(),'—');await assertRemoved();
  record('nominal flight clearly reports prediction not applied');

  const other=page.getByTestId('library-cards').locator('button[data-region="sangam_dmc"]');await other.click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().region==='sangam_dmc'&&!window.uavReplay.snapshot().loading);
  await waitRight();
  await page.waitForFunction(()=>{
   const s=window.uavReplay.snapshot(),l=window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot();
   return l?.active&&l.identity.run_id===s.run_id&&l.identity.revision===s.revision;
  });
  const otherReplay=await replay(),otherRight=await right();
  assert.equal(otherRight.active,true);assert.equal(otherRight.region,'sangam_dmc');
  assert.equal(otherRight.identity.run_id,otherReplay.run_id);assert.equal(otherRight.identity.revision,otherReplay.revision);
  assert.notEqual(otherReplay.run_id,initial.run_id,'Region switch selects its own saved flight');
  await assertRemoved();assert.equal(await page.locator('#lowerAnalysis').count(),1);
  const otherLayout=await page.evaluate(()=>{
   const s=window.__SWARM_DEBUG__.state,l=window.__UAV_LOWER_ANALYSIS_TEST__.snapshot();
   return {fleet:s.manifest.fleet.map(n=>n.id).sort(),lowerFleet:l.fleet.map(n=>n.id).sort(),
    gap:document.querySelector('#lowerAnalysis').getBoundingClientRect().top-document.querySelector('#mapPanel').getBoundingClientRect().bottom};
  });
  assert.deepEqual(otherLayout.lowerFleet,otherLayout.fleet,'Common row belongs to the newly selected regional fleet');
  assert.ok(Math.abs(otherLayout.gap-18)<=1,'Regional map and lower analysis retain the shared 18px gap');
  assert.equal(await page.locator('#fmEvaluationTab,#fmEvaluationView').count(),0);
  record('another team region keeps one active summary and lower analysis pinned to its own flight and fleet');
  await bundang.click();await waitRight();
  if((await replay()).mode==='nominal'){await page.locator('#flightV21').click();await waitRight();}
  assert.equal((await replay()).run_id,initial.run_id);await seek(314.5);
  assert.deepEqual(await page.locator('#metricCards .metric-value').allInnerTexts(),initialMetrics);
  report.sourceAfter=await digest();assert.equal(report.sourceAfter,report.sourceBefore);
  record('original position, RF, event and final-result data remain unchanged');
  await page.setViewportSize({width:520,height:900});await waitRight();
  const geometry=await page.evaluate(()=>{
   const r=document.querySelector('#flightMetricsPanel').getBoundingClientRect(),m=document.querySelector('#mapPanel').getBoundingClientRect();
   const operations=document.querySelector('#operationsPanel')?.getBoundingClientRect();
   return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
    right:{left:r.left,right:r.right,top:r.top,bottom:r.bottom},mapBottom:m.bottom,operationsTop:operations?.top};
  });
  assert.ok(geometry.scrollWidth<=geometry.width+1);assert.ok(geometry.right.top>=geometry.mapBottom-1,'Narrow network panel flows immediately below map');
  assert.ok(geometry.operationsTop==null||geometry.right.bottom<=geometry.operationsTop+1,'Narrow network panel precedes operation details');
  assert.ok(geometry.right.left>=0&&geometry.right.right<=geometry.width+1);report.smallViewport=geometry;
  await screenshot('small-overall-network');record('narrow viewport uses normal flow without map overlay or horizontal overflow');
  assert.deepEqual(report.errors,[]);assert.ok(!report.consoleErrors.some(s=>/CONTEXT_LOST|Too many active WebGL|out of memory|INVALID_(?:VALUE|OPERATION)/i.test(s)));
  console.log('PASS right network '+report.cases.length+' scenarios');
 }catch(error){
  report.failure=String(error.stack||error);
  if(page){report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),right:window.__UAV_RIGHT_NETWORK_TEST__?.snapshot(),metrics:window.__FLIGHT_METRICS_TEST__?.snapshot()})).catch(()=>null);
   await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});}
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
