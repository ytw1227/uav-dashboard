// Layout-only regression on the isolated candidate; never runs a simulation,
// writes data, restarts a service, or accesses the primary dashboard.
// node lower_spacing_browser.cjs http://127.0.0.1:8199/regions OUTPUT_DIRECTORY
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/lower-spacing']=process.argv.slice(2);
assert.ok(url,'Pass the isolated candidate URL');
assert.notEqual(new URL(url).port,'8092','Use the isolated candidate, not the primary dashboard');

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const report={cases:[],errors:[],consoleErrors:[],mutationRequests:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'lower-spacing.json'),JSON.stringify(report,null,2));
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
  const record=(name,extra={})=>{report.cases.push({name,status:'passed',...extra});save();console.log('PASS '+name);};
  const frames=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const waitLower=()=>page.waitForFunction(()=>{
   const s=window.uavReplay?.snapshot(),l=window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot();
   return s&&!s.loading&&l?.active&&l.identity?.run_id===s.run_id&&l.identity?.revision===s.revision;
  });
  async function geometry(){await frames();return page.evaluate(()=>{
   const box=selector=>{
    const node=document.querySelector(selector);if(!node)return null;
    const b=node.getBoundingClientRect(),style=getComputedStyle(node);
    return {left:b.left+scrollX,right:b.right+scrollX,top:b.top+scrollY,bottom:b.bottom+scrollY,
     width:b.width,height:b.height,display:style.display,position:style.position};
   };
   const plot=document.querySelector('#flightRadioPlot');
   return {viewport:[innerWidth,innerHeight],scrollWidth:document.documentElement.scrollWidth,
    analysis:box('#analysisView'),grid:box('#analysisView .analysis-grid'),main:box('#analysisView .main-column'),
    sidebar:box('#analysisView .detail-column'),map:box('#mapPanel'),lower:box('#lowerAnalysis'),
    network:box('#flightMetricsPanel'),timeline:box('#analysisView .event-panel'),radio:box('#flightRadioPlot'),
    radioLayoutWidth:plot?._fullLayout?.width??null,
    lowerInMain:document.querySelector('#lowerAnalysis')?.parentElement===document.querySelector('#analysisView .main-column'),
    immediatelyAfterMap:document.querySelector('#mapPanel')?.nextElementSibling?.id==='lowerAnalysis',
    replay:window.uavReplay?.snapshot(),pilot:window.__UAV_PILOT_TEST__?.snapshot()?.layout,
    lowerTab:window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot()?.tab};
  });}
  function gap(g,label){
   assert.ok(g.map&&g.lower,label+' has both map and lower analysis');
   const distance=g.lower.top-g.map.bottom;
   assert.ok(Math.abs(distance-18)<=1,`${label}: map→lower gap ${distance}px must retain the shared 18px spacing`);
   return distance;
  }
  function overlap(a,b){return a&&b&&a.width>0&&b.width>0&&a.height>0&&b.height>0&&
   Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;}
  async function noProvenance(){
   for(const selector of ['.provenance-panel','#provenanceContent','#lowerAnalysisSources'])
    assert.equal(await page.locator(selector).count(),0,'Removed source/definition display has no remaining DOM: '+selector);
  }
  async function tab(name){
   await page.locator(name==='operations'?'#lowerAnalysisOperationsTab':'#lowerAnalysisRadioTab').click();
   await page.waitForFunction(name=>window.__UAV_LOWER_ANALYSIS_TEST__.snapshot().tab===name,name);
   if(name==='radio')await page.waitForFunction(()=>{
    const plot=document.querySelector('#flightRadioPlot');
    return document.querySelector('#fmRadioHost')?.dataset.loadState==='ready'&&plot?._fullLayout&&
     plot.getBoundingClientRect().width>200&&Math.abs(plot._fullLayout.width-plot.getBoundingClientRect().width)<=2;
   });
   await frames();
  }
  async function view(name){
   if(name==='overview'){
    await page.locator('[data-drone-view="overview"]').click();
    await page.waitForFunction(()=>!window.__UAV_PILOT_TEST__.snapshot().active&&window.__UAV_MAP_TEST__.snapshot().ready);
   }else{
    await page.locator('[data-drone-view="pilot"]').click();
    await page.locator(`button[data-pilot-layout="${name}"]`).click();
    await page.waitForFunction(name=>{
     const p=window.__UAV_PILOT_TEST__.snapshot();return p.active&&p.layout===name&&p.views.length===(name==='pair'?2:1);
    },name);
   }
   await waitLower();await frames();
  }
  async function screenshot(name){
   const filename=path.join(output,name+'.png');await page.locator('#analysisView').screenshot({path:filename});
   report.screenshots.push(filename);save();
  }

  await page.goto(url);
  const bundang=page.getByTestId('library-cards').locator('button[data-region="bundang"]');
  await bundang.waitFor();await bundang.click();await waitLower();await noProvenance();
  report.run=await page.evaluate(()=>window.uavReplay.snapshot());
  const initialTime=report.run.time;
  for(const width of [1720,2560]){
   await page.setViewportSize({width,height:1140});await waitLower();
   for(const mode of ['focus','pair','overview']){
    await view(mode);await tab('operations');
    const operations=await geometry();gap(operations,width+' '+mode+' operations');
    assert.equal(operations.lowerInMain,true,'Lower analysis belongs to the map column');
    assert.equal(operations.immediatelyAfterMap,true,'No intermediate empty grid row separates map and lower analysis');
    assert.ok(!overlap(operations.lower,operations.network)&&!overlap(operations.lower,operations.timeline));
    await tab('radio');const radio=await geometry();gap(radio,width+' '+mode+' radio');
    assert.ok(Math.abs(radio.radio.width-radio.radioLayoutWidth)<=2,'Radio graph uses its visible container width');
    assert.ok(radio.radio.left>=radio.lower.left-1&&radio.radio.right<=radio.lower.right+1,'Radio graph stays inside the left analysis column');
    assert.equal(radio.replay.run_id,report.run.run_id);assert.equal(radio.replay.time,initialTime);
    await noProvenance();
    record(width+'px '+mode+' keeps lower analysis immediately below replay',{operations,radio});
    if(width===1720&&mode==='focus')await screenshot('wide-1720-focus');
    if(width===2560&&mode==='overview')await screenshot('wide-2560-overview');
   }
  }

  // Increase only the existing timeline's CSS height, then restore it exactly.
  // This represents a much longer right column without changing events or data.
  await page.setViewportSize({width:1720,height:1140});await view('overview');await tab('operations');
  const before=await geometry();
  const priorStyle=await page.locator('#analysisView .event-panel').evaluate((node,extra)=>{
   const style=node.getAttribute('style');node.style.setProperty('min-height',Math.ceil(node.getBoundingClientRect().height+extra)+'px');
   return style;
  },900);
  let stretched;
  try{
   stretched=await geometry();gap(stretched,'stretched right timeline');
   assert.ok(stretched.timeline.height>=before.timeline.height+850,'Timeline stress actually lengthens the right column');
   assert.ok(Math.abs(stretched.lower.top-before.lower.top)<=1,'Right timeline height cannot push down the left analysis');
   assert.ok(Math.abs(stretched.map.bottom-before.map.bottom)<=1,'Right timeline height cannot stretch the replay map');
   await screenshot('long-right-timeline-independent');
  }finally{
   await page.locator('#analysisView .event-panel').evaluate((node,value)=>{
    if(value===null)node.removeAttribute('style');else node.setAttribute('style',value);
   },priorStyle);await frames();
  }
  record('right timeline height has no effect on left replay-to-analysis spacing',{before,stretched});

  await page.setViewportSize({width:520,height:900});await waitLower();await view('focus');await tab('radio');
  const narrow=await geometry();
  assert.ok(narrow.scrollWidth<=narrow.viewport[0]+1,'Narrow layout has no horizontal page overflow');
  assert.ok(narrow.map.bottom<=narrow.network.top+1,'Narrow layout shows overall communication after the map');
  assert.ok(narrow.network.bottom<=narrow.lower.top+1,'Narrow layout shows lower details after overall communication');
  assert.ok(narrow.lower.bottom<=narrow.timeline.top+1,'Narrow layout places the event timeline after lower details');
  for(const [name,rect] of Object.entries({map:narrow.map,network:narrow.network,lower:narrow.lower,timeline:narrow.timeline}))
   assert.ok(rect.left>=-1&&rect.right<=520+1,name+' fits the narrow viewport');
  const siblings=[narrow.map,narrow.network,narrow.lower,narrow.timeline];
  for(let i=0;i<siblings.length;i++)for(let j=i+1;j<siblings.length;j++)assert.equal(overlap(siblings[i],siblings[j]),false,'Narrow top-level regions do not overlap');
  assert.ok(Math.abs(narrow.radio.width-narrow.radioLayoutWidth)<=2);
  await noProvenance();await screenshot('narrow-520-natural-order');
  record('520px layout flows map, overall communication, details and timeline without overlap',{geometry:narrow});

  await page.setViewportSize({width:1720,height:1140});
  const other=page.getByTestId('library-cards').locator('button[data-region="sangam_dmc"]');await other.click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().region==='sangam_dmc'&&!window.uavReplay.snapshot().loading);
  await waitLower();
  await page.waitForFunction(()=>{
   const s=window.uavReplay.snapshot(),r=window.__UAV_RIGHT_NETWORK_TEST__.snapshot();
   return r.active&&r.identity.run_id===s.run_id&&r.identity.revision===s.revision;
  });
  const otherGeometry=await geometry();gap(otherGeometry,'Sangam regional layout');
  assert.equal(otherGeometry.replay.region,'sangam_dmc');
  assert.notEqual(otherGeometry.replay.run_id,report.run.run_id,'The shared layout uses the new region’s own saved flight');
  assert.equal(otherGeometry.lowerInMain,true);assert.equal(otherGeometry.immediatelyAfterMap,true);
  assert.equal(await page.locator('#lowerAnalysis').count(),1);
  assert.equal(await page.locator('#lowerAnalysisOperations #operationsPanel').count(),1);
  assert.equal(await page.locator('.main-column > #operationsPanel').count(),0);
  assert.equal(await page.locator('.detail-column > #flightMetricsPanel').count(),1);
  assert.equal(await page.locator('.detail-column > .inspector').count(),0);
  const otherFleet=await page.evaluate(()=>{
   const s=window.__SWARM_DEBUG__.state,l=window.__UAV_LOWER_ANALYSIS_TEST__.snapshot();
   return {run:s.runId,revision:s.revision,identity:l.identity,expected:s.manifest.fleet.map(n=>n.id).sort(),
    actual:l.fleet.map(n=>n.id).sort()};
  });
  assert.equal(otherFleet.identity.run_id,otherFleet.run);assert.equal(otherFleet.identity.revision,otherFleet.revision);
  assert.deepEqual(otherFleet.actual,otherFleet.expected,'Other-region common row shows its own fleet');
  assert.ok(!overlap(otherGeometry.lower,otherGeometry.network)&&!overlap(otherGeometry.lower,otherGeometry.timeline));
  await noProvenance();
  record('another team region shares the active single-container layout, own fleet and 18px spacing',{geometry:otherGeometry});
  await bundang.click();await waitLower();await view('focus');await tab('operations');
  const restored=await geometry();gap(restored,'Bundang re-entry');await noProvenance();
  record('Bundang re-entry keeps the corrected spacing without duplicate analysis containers',{geometry:restored});
  assert.equal(await page.locator('#lowerAnalysis').count(),1);
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.consoleErrors,[]);assert.deepEqual(report.mutationRequests,[]);
  console.log('PASS lower spacing '+report.cases.length+' scenarios');
 }catch(error){
  report.failure=String(error.stack||error);
  if(page){
   report.failureState=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),lower:window.__UAV_LOWER_ANALYSIS_TEST__?.snapshot(),
    nodes:['#analysisView','#mapPanel','#lowerAnalysis','#flightMetricsPanel','#analysisView .event-panel'].map(selector=>{
     const n=document.querySelector(selector),b=n?.getBoundingClientRect();return {selector,rect:b?{top:b.top,bottom:b.bottom,left:b.left,right:b.right,width:b.width,height:b.height}:null};
    })})).catch(()=>null);
   await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});
  }
  throw error;
 }finally{save();await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
