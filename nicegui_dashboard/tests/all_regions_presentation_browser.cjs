// Read-only audit of the fifty prepared regional flights. No execution/update
// controls, simulation, source writes, or service restarts are used.
// node all_regions_presentation_browser.cjs http://127.0.0.1:8200/regions OUTPUT [--resume]
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/all-regions-presentation',...flags]=process.argv.slice(2);
assert.ok(url,'Pass the isolated candidate URL');
assert.notEqual(new URL(url).port,'8092','Do not run the all-region audit against the primary dashboard');
const rawGeography=fs.readFileSync(path.join(__dirname,'../vendor/sangam/geography.js'),'utf8').replace(/^\uFEFF/,'');
const geography=JSON.parse(rawGeography.slice(rawGeography.indexOf('[')).trim().replace(/;\s*$/,''));
const selection=JSON.parse(fs.readFileSync(path.join(__dirname,'../data/region_selection.json'),'utf8').replace(/^\uFEFF/,''));
const expectedRegions=selection.selected_regions;
const near=(actual,expected,label,tolerance=1e-5)=>assert.ok(Number.isFinite(actual)&&Number.isFinite(expected)&&
 Math.abs(actual-expected)<=tolerance,`${label}: ${actual} != ${expected}`);
const numeric=text=>Number(text.replace(/,/g,'').match(/[-+]?\d+(?:\.\d+)?/)?.[0]??NaN);

(async()=>{
 fs.mkdirSync(output,{recursive:true});const reportFile=path.join(output,'all-regions-presentation.json');
 let report={url,regions:[],representatives:[],errors:[],consoleErrors:[],mutationRequests:[],screenshots:[],attempts:[]};
 if(flags.includes('--resume')&&fs.existsSync(reportFile)){
  report=JSON.parse(fs.readFileSync(reportFile,'utf8'));assert.equal(report.url,url,'Resume the same frozen candidate URL');
  report.attempts??=[];report.attempts.push({failure:report.failure,errors:report.errors,consoleErrors:report.consoleErrors});
  delete report.failure;delete report.failureState;report.errors=[];report.consoleErrors=[];report.mutationRequests=[];
 }
 const save=()=>fs.writeFileSync(reportFile,JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 const sources=new Map(),operationsByRegion=new Map(),causalRequests=[];
 let page,currentRegion=null;
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});page.setDefaultTimeout(90000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  page.on('request',request=>{
   const pathname=new URL(request.url()).pathname;
   if(pathname.endsWith('/causal-recall'))causalRequests.push(request.url());
   if(!['GET','HEAD','OPTIONS'].includes(request.method())&&!/(?:socket\.io|_nicegui)/.test(pathname))
    report.mutationRequests.push({method:request.method(),url:request.url()});
  });
  page.on('response',response=>{
   if(!new URL(response.url()).pathname.endsWith('/causal-recall')||!response.ok())return;
   response.json().then(payload=>{
    if(payload.identity)sources.set(payload.identity.run_id+'|'+payload.identity.revision,payload);
   }).catch(()=>{});
  });
  const replay=()=>page.evaluate(()=>window.uavReplay.snapshot());
  const right=()=>page.evaluate(()=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot());
  const lower=()=>page.evaluate(()=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot());
  const pilot=()=>page.evaluate(()=>window.__UAV_PILOT_TEST__.snapshot());
  const frames=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  async function waitFlight(region,mode='v21'){
   await page.waitForFunction(({region,mode})=>{
    const s=window.uavReplay?.snapshot(),r=window.__UAV_RIGHT_NETWORK_TEST__?.snapshot(),l=window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot();
    const p=window.__UAV_PILOT_TEST__?.snapshot(),m=window.__UAV_MAP_TEST__?.snapshot(),host=document.querySelector('#flightMetricsPanel');
    return s&&!s.loading&&s.region===region&&s.mode===mode&&s.team_context&&r?.active&&l?.active&&p?.active&&
     r.identity?.run_id===s.run_id&&r.identity?.revision===s.revision&&r.time===s.time&&
     l.identity?.run_id===s.run_id&&l.identity?.revision===s.revision&&l.time===s.time&&
     p.runId===s.run_id&&p.revision===s.revision&&p.region===region&&p.renderedTime===s.time&&
     m.sceneRegion===region&&m.viewMode==='3d'&&
     host?.dataset.metricRunId===s.run_id&&host.dataset.metricRevision===s.revision&&
     host.dataset.chartRunId===s.run_id&&host.dataset.chartRevision===s.revision;
   },{region,mode});
   await page.waitForFunction(({region,mode})=>{
    const chosen=document.querySelector('[data-testid="library-cards"] button[aria-pressed="true"]');
    return chosen?.dataset.region===region&&chosen.dataset.flightMode===mode;
   },{region,mode});
   await frames();
  }
  async function open(region){
   currentRegion=region;await page.getByTestId('library-cards').locator(`button[data-region="${region}"]`).click();
   await waitFlight(region);
   await page.waitForFunction(()=>window.__UAV_OPERATIONS_TEST__?.snapshot().status==='available');
  }
  async function noRetiredUI(){
   for(const selector of ['.provenance-panel','#provenanceContent','#lowerAnalysisSources','.detail-column > .inspector',
    '#nodeSelect','#peerSelect','#nodeDetail','#predictionDetail','#controlTraceDetail','#actionDetail','#fmPairs',
    '#fmEvaluationTab','#fmEvaluationView','.forecast-evaluation'])assert.equal(await page.locator(selector).count(),0,'Retired display remains absent: '+selector);
  }
  async function digest(){return page.evaluate(async()=>{
   const s=window.__SWARM_DEBUG__.state,objects={positions:s.overview.positions,rf_frames:s.overview.rf_frames,
    events:s.events,final_metrics:s.manifest.final_metrics};
   const hash=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))]
    .map(value=>value.toString(16).padStart(2,'0')).join('');
   return Object.fromEntries(await Promise.all(Object.entries(objects).map(async([key,value])=>[key,await hash(value)])));
  });}
  async function context(){return page.evaluate(()=>{
   const s=window.__SWARM_DEBUG__.state,m={...s.manifest?.metadata,...s.manifest};
   return {runId:s.runId,revision:s.revision,region:m.region,mode:m.mode,adapter:m.adapter_id,
    fleet:m.fleet,metrics:m.final_metrics,duration:m.simulation_end_s,time:s.time};
  });}
  async function operationsFor(s){
   if(operationsByRegion.has(s.region))return operationsByRegion.get(s.region);
   const response=await page.request.get(new URL('/part2/team/'+encodeURIComponent(s.runId)+'/'+encodeURIComponent(s.revision)+'/operations',url).href);
   assert.equal(response.status(),200);const payload=await response.json();assert.equal(payload.status,'available');
   assert.equal(payload.identity.run_id,s.runId);assert.equal(payload.identity.revision,s.revision);
   const source={identity:payload.identity,roles:payload.roles,first:payload.progress[0],plan:payload.plan};
   operationsByRegion.set(s.region,source);return source;
  }
  async function checkCommon(s,source){
   const l=await lower(),p=await pilot(),r=await right();
   assert.equal(s.adapter,'team-halfsec');assert.equal(s.fleet.length,8);
   assert.deepEqual(source.roles.map(n=>n.drone_id),s.fleet.map(n=>n.id));
   assert.deepEqual(l.fleet.map(n=>n.id).sort(),s.fleet.map(n=>n.id).sort());
   assert.equal(await page.locator('#lowerAnalysisFleet [data-lower-drone]').count(),s.fleet.length);
   assert.equal(p.active,true);assert.equal(p.ghost,false);assert.equal(r.region,s.region);
   const expected=await page.evaluate(async()=>{
    const s=window.__SWARM_DEBUG__.state,base='/part2/replay/'+window.uavReplay.snapshot().source+'/';
    const [{commAt},{intervalAt},{aircraftPaint}]=await Promise.all([import(base+'comm_state.js'),import(base+'render.js'),import(base+'map_status.js')]);
    const comm=commAt(s,intervalAt(s.overview.rf_frames,s.time),s.time,s.node,s.peer);
    return {margin:comm.margin,connected:comm.connected,nodes:comm.nodes.map(n=>({id:n.id,status:n.status,color:aircraftPaint(comm,n.id).color}))};
   });
   for(const role of source.roles){
    const item=l.fleet.find(n=>n.id===role.drone_id),comm=expected.nodes.find(n=>n.id===role.drone_id);
    assert.equal(item.role,role.label);assert.equal(item.duty,role.duty);assert.equal(item.status,comm.status);assert.equal(item.color,comm.color);
   }
   const special=source.roles.filter(n=>['fixed_relay','altitude_relay'].includes(n.duty));
   await page.waitForFunction(count=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot().cards.length===count,special.length);
   const missions=await page.evaluate(()=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot());
   assert.deepEqual(missions.cards.map(n=>[n.id,n.duty]).sort(),special.map(n=>[n.drone_id,n.duty]).sort());
   assert.equal(await page.locator('#mapPanel .rm-card').count(),special.length);
   for(const card of missions.cards){
    const read=await page.evaluate(({time,id})=>window.__UAV_OPERATIONS__.getReadout(time,id),{time:s.time,id:card.id});
    near(card.actualHeight,read.selected.height,'Mission actual height');assert.equal(card.targetHeight,read.selected.targetHeight);
    if(card.stage)assert.equal(card.stage.droneId,card.id,'Mission stage belongs to its real aircraft');
   }
   assert.equal(await page.locator('#lowerAnalysis').count(),1);assert.equal(await page.locator('#flightMetricsPanel').count(),1);
   await noRetiredUI();return {special,missions,expected};
  }
  async function spacing(){await frames();return page.evaluate(()=>{
   const m=document.querySelector('#mapPanel').getBoundingClientRect(),l=document.querySelector('#lowerAnalysis').getBoundingClientRect();
   return {gap:l.top-m.bottom,width:l.width,mapWidth:m.width};
  });}
  async function screenshot(name){
   const filename=path.join(output,name+'.png');await page.locator('#analysisView').screenshot({path:filename});
   report.screenshots.push(filename);save();
  }
  async function seek(time){
   await page.locator('#timeInput').fill(String(time));await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(time=>window.uavReplay.snapshot().time===time&&window.__UAV_RIGHT_NETWORK_TEST__.snapshot().time===time&&
    window.__UAV_LOWER_ANALYSIS_TEST__.snapshot().time===time&&window.__UAV_PILOT_TEST__.snapshot().renderedTime===time,time);
  }
  async function lowerTab(tab){
   await page.locator(tab==='radio'?'#lowerAnalysisRadioTab':'#lowerAnalysisOperationsTab').click();
   await page.waitForFunction(tab=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot().tab===tab,tab);
   if(tab==='radio')await page.waitForFunction(()=>{
    const p=document.querySelector('#flightRadioPlot');return document.querySelector('#fmRadioHost')?.dataset.loadState==='ready'&&p?._fullLayout&&
     p.getBoundingClientRect().width>200&&Math.abs(p._fullLayout.width-p.getBoundingClientRect().width)<=2;
   });
  }
  async function causalSource(s){
   await page.waitForFunction(()=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot().status!=='loading');
   const id=s.runId+'|'+s.revision,deadline=Date.now()+5000;
   while(!sources.has(id)&&Date.now()<deadline)await page.waitForTimeout(100);
   assert.ok(sources.has(id),'Original UI response is available without a second AP request');
   const payload=sources.get(id);assert.equal(payload.status,'available');
   assert.equal(payload.identity.region,s.region);assert.equal(payload.duration_s,s.duration);return payload;
  }

  await page.goto(url);await page.getByTestId('library-cards').locator('button[data-region]').first().waitFor();
  const displayed=await page.getByTestId('library-cards').locator('button[data-region]').evaluateAll(nodes=>nodes.map(n=>n.dataset.region));
  assert.equal(displayed.length,50);assert.deepEqual([...displayed].sort(),[...expectedRegions].sort());
  assert.ok(!/탐지율/.test((await page.getByTestId('library-cards').allInnerTexts()).join(' ')));
  const passed=new Set(report.regions.filter(row=>row.status==='passed').map(row=>row.region));
  for(const region of displayed){
   if(passed.has(region))continue;
   await open(region);const s=await context(),source=await operationsFor(s),values=await page.locator('#metricCards .metric-value').allInnerTexts();
   assert.equal(s.region,region);assert.equal(s.time,0);
   const before=await digest(),checked=await checkCommon(s,source),m=s.metrics;
   const expected=[(m.ctr??m.search_connected_mean)*100,m.pdr*100,m.persistent_outage_count??m.persistent_onsets,m.persistent_cut_seconds];
   assert.equal(values.length,4);
   expected.forEach((v,i)=>{if(Number.isFinite(v))near(numeric(values[i]),v,'Preserved final metric '+i,i===3?.051:.0051);});
   await page.locator('[data-drone-view="overview"]').click();
   await page.waitForFunction(()=>!window.__UAV_PILOT_TEST__.snapshot().active&&window.__UAV_MAP_TEST__.snapshot().ready&&window.__UAV_MAP_TEST__.snapshot().renderedRunId===window.uavReplay.snapshot().run_id);
   const missionOverview=await page.evaluate(()=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot());
   assert.deepEqual(missionOverview.visibleIds.slice().sort(),checked.special.map(n=>n.drone_id).sort());
   const gap=await spacing();near(gap.gap,18,'Map-to-analysis spacing',.5);
   await page.locator('[data-drone-view="pilot"]').click();await waitFlight(region);
   const after=await digest();assert.deepEqual(after,before,'Camera presentation never mutates source channels');
   assert.deepEqual(await page.locator('#metricCards .metric-value').allInnerTexts(),values);
   const item={region,label:geography.find(n=>n.region===region)?.label,runId:s.runId,revision:s.revision,time:s.time,
    status:'passed',fleet:s.fleet.map(n=>n.id),specialRoles:checked.special.map(n=>({id:n.drone_id,duty:n.duty})),
    missionCards:checked.missions.cards.map(n=>({id:n.id,duty:n.duty,height:n.actualHeight})),spacing:gap,
    metrics:values,sourceBefore:before,sourceAfter:after};
   report.regions=report.regions.filter(n=>n.region!==region);report.regions.push(item);save();
   console.log('PASS '+report.regions.length+'/50 '+region+' ('+checked.special.length+' special roles)');
  }
  const selectedNames=geography.filter(n=>displayed.includes(n.region));
  const representativeNames=[
   selectedNames.find(n=>n.region==='bundang')||selectedNames.find(n=>/서울|경기도/.test(n.province)),
   selectedNames.find(n=>n.province.includes('광역시')&&!n.province.startsWith('인천')),
   selectedNames.find(n=>/^충청|^전라/.test(n.province)),
  ];
  assert.ok(representativeNames.every(Boolean),'Actual selected geography includes three representative groups');
  assert.equal(new Set(representativeNames.map(n=>n.region)).size,3);
  for(const name of representativeNames){
   if(report.representatives.some(n=>n.region===name.region&&n.status==='passed'))continue;
   await page.setViewportSize({width:1720,height:1140});await open(name.region);
   const s=await context(),source=await operationsFor(s),causal=await causalSource(s);
   const beforeCausalRequests=causalRequests.length;
   await page.locator('button[data-pilot-layout="pair"]').click();
   await page.waitForFunction(()=>{const p=window.__UAV_PILOT_TEST__.snapshot();return p.layout==='pair'&&p.views.length===2;});
   const pair=(await pilot()).views.map(n=>n.id),fixed=source.roles.find(n=>n.duty==='fixed_relay'),altitude=source.roles.find(n=>n.duty==='altitude_relay');
   assert.equal(new Set(pair).size,2);assert.ok(pair.every(id=>s.fleet.some(n=>n.id===id)));
   if(fixed)assert.equal(pair[0],fixed.drone_id);if(altitude)assert.ok(pair.includes(altitude.drone_id));
   if(!fixed&&altitude)assert.equal(pair[0],altitude.drone_id);
   await page.locator('button[data-pilot-layout="focus"]').click();
   const moment=causal.timeline.find(row=>row.finalized>0)?.time_s??Math.min(20,s.duration);
   await seek(moment);const expected=causal.timeline.filter(row=>row.time_s<=moment).at(-1),r=await right();
   for(const key of ['hits','finalized','misses','pending','recall'])assert.equal(r[key],expected[key],'Current causal '+key);
   await lowerTab('radio');
   assert.equal(await page.locator('.flight-radio-reading').count(),2);assert.equal(await page.locator('#flightRadioPlot').count(),1);
   const sourceIdentity=await lower();assert.equal(sourceIdentity.identity.run_id,s.runId);
   await page.locator('#pilotDistance').evaluate(node=>{node.value='67';node.dispatchEvent(new Event('input',{bubbles:true}));});
   await page.waitForFunction(()=>window.__UAV_PILOT_TEST__.snapshot().views[0]?.camera.distance===67);
   const cameraBefore=(await pilot()).views[0],old=await replay(),newPeer=s.fleet.find(n=>n.id!==old.observer&&n.id!==old.peer).id;
   await page.locator('#fmPeer').selectOption(newPeer);await page.waitForFunction(id=>window.uavReplay.snapshot().peer===id,newPeer);
   await lowerTab('operations');const cameraAfter=(await pilot()).views[0];
   assert.equal(cameraAfter.id,cameraBefore.id);near(cameraAfter.camera.distance,67,'Manual camera distance');
   near(cameraAfter.camera.yaw,cameraBefore.camera.yaw,'Peer/tab preserve camera yaw');
   assert.equal((await replay()).time,moment);assert.equal(causalRequests.length,beforeCausalRequests,'Camera and lower controls reuse one current-flight evaluation');
   await seek(0);assert.equal((await right()).finalized,0);assert.equal((await right()).recall,null);
   const beforeNominalRequests=causalRequests.length;
   await page.locator('#flightNominal').click();await waitFlight(name.region,'nominal');
   assert.equal((await right()).status,'not_applicable');assert.equal(causalRequests.length,beforeNominalRequests);
   const nominal=await lower();assert.ok(nominal.fleet.every(n=>!['fixed_relay','altitude_relay'].includes(n.duty)));
   assert.equal(await page.locator('#mapPanel .rm-card').count(),0);
   await page.locator('#lowerAnalysis [data-la="operations-empty"]').waitFor({state:'visible'});await noRetiredUI();
   await page.locator('#flightV21').click();await waitFlight(name.region);
   assert.equal((await replay()).run_id,s.runId);await lowerTab('radio');
   await page.setViewportSize({width:520,height:900});await frames();
   await page.waitForFunction(()=>{
    const p=document.querySelector('#flightRadioPlot');return p?._fullLayout&&Math.abs(p._fullLayout.width-p.getBoundingClientRect().width)<=2;
   });
   const narrow=await page.evaluate(()=>{
    const box=selector=>{const b=document.querySelector(selector).getBoundingClientRect();return {top:b.top,bottom:b.bottom,left:b.left,right:b.right};};
    return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,map:box('#mapPanel'),network:box('#flightMetricsPanel'),lower:box('#lowerAnalysis'),timeline:box('#analysisView .event-panel'),fleet:document.querySelectorAll('#lowerAnalysisFleet [data-lower-drone]').length};
   });
   assert.ok(narrow.scrollWidth<=521);assert.equal(narrow.fleet,s.fleet.length);
   assert.ok(narrow.map.bottom<=narrow.network.top+1&&narrow.network.bottom<=narrow.lower.top+1&&narrow.lower.bottom<=narrow.timeline.top+1);
   await noRetiredUI();await screenshot('representative-'+name.region+'-520');
   report.representatives.push({region:name.region,province:name.province,status:'passed',pair,causal:{time:moment,hits:r.hits,finalized:r.finalized,recall:r.recall},nominal:'not_applicable',cameraDistance:67,narrow});
   save();console.log('PASS representative '+name.region+' '+name.province);
  }
  assert.equal(report.regions.length,50);assert.equal(report.representatives.length,3);
  report.roleDistribution=report.regions.reduce((out,row)=>{const key=String(row.specialRoles.length);out[key]=(out[key]||0)+1;return out;},{});
  report.naturalCausalRequests=causalRequests.length;
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.mutationRequests,[]);
  assert.ok(!report.consoleErrors.some(e=>/CONTEXT_LOST|Too many active WebGL|out of memory|INVALID_(?:VALUE|OPERATION)/i.test(e)),JSON.stringify(report.consoleErrors));
  delete report.failedRegion;report.status='passed';save();
  console.log('PASS all-region presentation: 50 applied flights and 3 representative interaction/mode/responsive checks');
 }catch(error){
  report.failure=String(error.stack||error);report.failedRegion=currentRegion;
  if(page){report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),right:window.__UAV_RIGHT_NETWORK_TEST__?.snapshot(),
   lower:window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot(),pilot:window.__UAV_PILOT_TEST__?.snapshot(),map:window.__UAV_MAP_TEST__?.snapshot(),
   operations:window.__UAV_OPERATIONS_TEST__?.snapshot(),metricStamp:document.querySelector('#flightMetricsPanel')?.dataset})).catch(()=>null);
   await page.screenshot({path:path.join(output,'failure-'+(currentRegion||'initial')+'.png'),fullPage:true}).catch(()=>{});}
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
