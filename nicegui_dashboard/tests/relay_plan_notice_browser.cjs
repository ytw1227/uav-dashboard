// Read-only display regression; research results and execution endpoints stay untouched.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/relay-plan-notice']=process.argv.slice(2);
assert.ok(url);assert.notEqual(new URL(url).port,'8092','Use an isolated candidate');
const selector='[data-testid="relay-plan-notice"]';
(async()=>{
 fs.mkdirSync(output,{recursive:true});const report={cases:[],errors:[],mutationRequests:[]};
 const save=()=>fs.writeFileSync(path.join(output,'relay-plan-notice.json'),JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 let page;
 const pass=(name,details={})=>{report.cases.push({name,status:'passed',...details});save();console.log('PASS '+name);};
 const notice=()=>page.locator(selector).filter({visible:true});
 async function open(region){
  await page.getByTestId('library-cards').locator(`button[data-region="${region}"]`).click();
  await page.waitForFunction(region=>{const s=window.uavReplay?.snapshot(),o=window.__UAV_OPERATIONS_TEST__?.snapshot();
   return s?.region===region&&!s.loading&&s.mode==='v21'&&o?.status==='available';},region);
  const s=await page.evaluate(()=>window.uavReplay.snapshot());
  const response=await page.request.get(new URL(`/part2/team/${s.run_id}/${s.revision}/operations`,url).href);
  assert.ok(response.ok());const source=await response.json();
  assert.equal(source.identity.run_id,s.run_id);assert.equal(source.identity.revision,s.revision);
  return {replay:s,source};
 }
 async function view(mode){
  await page.locator(`[data-drone-view="${mode}"]`).click();
  await page.waitForFunction(mode=>{const s=window.uavReplay.snapshot(),p=window.__UAV_PILOT_TEST__?.snapshot();
   return p?.active===(mode==='pilot')&&p.runId===s.run_id&&(mode!=='pilot'||p.renderedTime===s.time);},mode);
 }
 async function noNotice(){await page.waitForFunction(selector=>![...document.querySelectorAll(selector)].some(n=>n.checkVisibility({checkVisibilityCSS:true,visibilityProperty:true})),selector);}
 async function expectNotice(){
  await notice().first().waitFor({state:'visible'});assert.equal(await notice().count(),1);
  assert.match(await notice().innerText(),/고정.*고도.*미배정/);
  assert.match(await notice().innerText(),/전체 경로.*통과한 배치안이 없/);
 }
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});page.setDefaultTimeout(60000);
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method())&&!/(?:socket\.io|_nicegui)/.test(new URL(r.url()).pathname))report.mutationRequests.push(r.url());});
  await page.goto(url);
  for(const region of ['daejeon_20261101_b2_11','daegu_20261101_b2_06']){
   const {replay,source}=await open(region);
   assert.equal(source.plan.reason,'no placement improved the full-route check');
   assert.equal(source.plan.station,null);assert.deepEqual(source.plan.windows,[]);
   assert.equal(source.roles.filter(x=>['fixed_relay','altitude_relay'].includes(x.duty)).length,0);
   await view('overview');await expectNotice();
   await view('pilot');await noNotice();await view('overview');await expectNotice();
   await page.locator('#timeInput').fill('60');await page.locator('#timeInput').press('Enter');
   await page.waitForFunction(()=>window.uavReplay.snapshot().time===60);await expectNotice();
   await view('overview');
   const geometry=await notice().evaluate(n=>{const a=n.getBoundingClientRect(),b=n.closest('.presentation-evidence')?.querySelector('.pe-network')?.getBoundingClientRect();return {note:{top:a.top,bottom:a.bottom,left:a.left,right:a.right},network:b?{top:b.top,bottom:b.bottom}:null};});
   assert.ok(geometry.network&&geometry.note.top>=geometry.network.bottom-1,'Notice follows the network card');
   await page.locator('#mapPanel').screenshot({path:path.join(output,region+'.png')});
   pass(region+' shows the stored no-placement explanation beneath the overview network card without changing role counts',{runId:replay.run_id,geometry});
  }
  for(const [region,count]of [['bundang',2],['sangam_dmc',1]]){
   const {source}=await open(region);assert.equal(source.roles.filter(x=>['fixed_relay','altitude_relay'].includes(x.duty)).length,count);
   await noNotice();await view('overview');await noNotice();
   await page.waitForFunction(count=>window.__UAV_RELAY_MISSIONS_TEST__.snapshot().cards.length===count,count);
   pass(region+' retains its actual role cards without an empty-plan notice');
  }
  await open('daejeon_20261101_b2_11');await view('overview');await expectNotice();
  await page.locator('#flightNominal').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);await noNotice();
  pass('nominal flight removes the applied-flight plan explanation');
  await page.locator('#flightV21').click();await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='v21'&&!window.uavReplay.snapshot().loading);await expectNotice();
  await page.setViewportSize({width:520,height:900});await expectNotice();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.locator('#mapPanel').screenshot({path:path.join(output,'narrow.png')});
  pass('small viewport retains a readable explanation without horizontal page overflow');
  await page.setViewportSize({width:1720,height:1140});
  const empty=await open('daejeon_20261101_b2_11');
  const operationsURL=`**/part2/team/${empty.replay.run_id}/${empty.replay.revision}/operations`;
  for(const scenario of ['unknown_reason','not_recorded']){
   await page.route(operationsURL,async route=>{
    const response=await route.fetch(),data=await response.json();
    if(scenario==='unknown_reason')data.plan.reason='a different reason without supporting rejection evidence';
    else{data.status='not_recorded';delete data.plan;delete data.roles;delete data.progress;}
    await route.fulfill({response,json:data});
   });
   await page.reload();
   if(scenario==='unknown_reason')await open('daejeon_20261101_b2_11');
   else{
    await page.getByTestId('library-cards').locator('button[data-region="daejeon_20261101_b2_11"]').click();
    await page.waitForFunction(()=>{const r=window.uavReplay?.snapshot();return r&&!r.loading&&r.region==='daejeon_20261101_b2_11'&&document.querySelector('#operationsPanel [data-ops="message"]')?.textContent.includes('확인된 고도·진행 기록이 없어');});
   }
   await view('overview');await noNotice();
   pass(scenario+' never fabricates a failed-placement explanation');
   await page.unroute(operationsURL);
  }
  assert.deepEqual(report.errors,[]);assert.deepEqual(report.mutationRequests,[]);report.status='passed';save();
 }catch(e){report.failure=String(e.stack||e);if(page){report.state=await page.evaluate(()=>({replay:window.uavReplay?.snapshot(),missions:window.__UAV_RELAY_MISSIONS_TEST__?.snapshot()})).catch(()=>null);await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});}save();throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
