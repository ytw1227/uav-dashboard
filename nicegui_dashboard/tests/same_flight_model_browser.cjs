// Ordinary read-only UI actions against the isolated registered result store.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output='test-results/same-flight-model']=process.argv.slice(2);
assert.ok(url);assert.notEqual(new URL(url).port,'8092','Use the isolated app');
(async()=>{
 fs.mkdirSync(output,{recursive:true});const report={cases:[],errors:[],screenshots:[]};
 const save=()=>fs.writeFileSync(path.join(output,'same-flight-model.json'),JSON.stringify(report,null,2));
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});let page;
 const pass=name=>{report.cases.push({name,status:'passed'});save();console.log('PASS '+name);};
 try{
  page=await browser.newPage({viewport:{width:1720,height:1140}});page.setDefaultTimeout(60000);
  page.on('pageerror',e=>report.errors.push(e.message));await page.goto(url);
  const cards=page.getByTestId('library-cards');await cards.locator('button[data-region=bundang]').click();
  await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading);
  assert.equal(await cards.locator('button[data-region]').count(),50);
  assert.doesNotMatch(await cards.innerText(),/선행\s*탐지율|평가 대상 단절|평가 단절/);
  await page.getByTestId('library-sort').click();const options=page.locator('.q-menu .q-item');await options.first().waitFor({state:'visible',timeout:10000});
  const choices=await options.allInnerTexts();assert.equal(choices.length,3);assert.doesNotMatch(choices.join(' '),/탐지/);
  assert.doesNotMatch(choices.join(' '),/PDR/);assert.match(choices.join(' '),/단절 횟수 적은 순/);assert.match(choices.join(' '),/단절 횟수 많은 순/);await page.keyboard.press('Escape');
  pass('all50 map cards omit recall and sort offers only default and two outage-count orders');
  assert.equal(await page.locator('#fmEvaluationTab,#fmEvaluationView').count(),0);
  pass('reference evaluation tab and its hidden view are removed');
  async function model(expected){
   await page.locator('[data-uav-tab=performance]').click();
   await page.locator(`[data-current-forecast="${expected}"]`).waitFor({state:'visible'});
  }
  async function compareCurrent(){
   const s=await page.evaluate(()=>window.uavReplay.snapshot());
   const response=await page.request.get(new URL(`/part2/team/${s.run_id}/${s.revision}/causal-recall`,url).href);
   assert.ok(response.ok());const data=await response.json();assert.equal(data.status,'available');
   const values=await page.evaluate(async summary=>{const {fmt}=await import('/part2/replay/B/render.js');return {
    recall:summary.events>0?fmt(summary.recall,'ratio',2):'—',precision:summary.alerts>0?fmt(summary.precision,'ratio',2):'—',
    false_per_h:fmt(summary.false_per_h,'회 / 편대·시간',2),average_precision:summary.ranking_rows>0?fmt(summary.average_precision,'ratio',2):'—'};
   },data.forecast_summary);
   const card=page.locator('[data-current-forecast=available]');
   assert.equal(await card.getAttribute('data-evaluation-run-id'),s.run_id);
   assert.equal(await card.getAttribute('data-evaluation-revision'),s.revision);
   for(const [key,text]of Object.entries(values))assert.equal(await card.locator(`[data-metric="${key}"] strong`).innerText(),text,key);
   assert.match(await card.innerText(),/현재 적용 비행 · 전체 비행 완료 평가/);
   assert.doesNotMatch(await page.locator('#performanceContent').innerText(),/별도 기준 비행|별도 평가 비행/);
   return {run:s,data:data.forecast_summary,values};
  }
  await model('available');report.bundang=await compareCurrent();
  assert.equal(report.bundang.data.hits,1);assert.equal(report.bundang.data.events,3);
  assert.equal(report.bundang.data.average_precision,0.09107509320826486);
  const image=path.join(output,'bundang-current-forecast.png');await page.locator('[data-current-forecast]').screenshot({path:image});report.screenshots.push(image);
  pass('Bundang forecast four metrics exactly match the same applied flight, including native AP');
  await page.locator('[data-uav-tab=map]').click();await page.locator('#timeInput').fill('0');await page.locator('#timeInput').press('Enter');
  await page.waitForFunction(()=>window.__UAV_RIGHT_NETWORK_TEST__.snapshot().time===0);
  assert.equal(await page.locator('#currentFlightRecall [data-rn=value]').innerText(),'—');
  await model('available');const again=await compareCurrent();assert.deepEqual(again.values,report.bundang.values);
  pass('model final evaluation stays final while the time-zero cumulative card has no finalized events');
  await page.locator('[data-uav-tab=map]').click();await page.locator('#flightNominal').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);
  await model('not_applicable');assert.match(await page.locator('[data-current-forecast]').innerText(),/미적용/);
  assert.deepEqual(await page.locator('[data-current-forecast] .summary-value strong').allInnerTexts(),['—','—','—','—']);
  pass('nominal flight reports prediction not applied without borrowing applied/reference percentages');
  await page.locator('[data-uav-tab=map]').click();await page.locator('#flightV21').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='v21'&&!window.uavReplay.snapshot().loading);
  await cards.locator('button[data-region=sangam_dmc]').click();
  await page.waitForFunction(()=>window.uavReplay.snapshot().region==='sangam_dmc'&&!window.uavReplay.snapshot().loading);
  assert.equal(await page.locator('#fmEvaluationTab,#fmEvaluationView').count(),0);
  await model('available');report.sangam=await compareCurrent();assert.notEqual(report.sangam.run.run_id,report.bundang.run.run_id);
  pass('another region uses its own applied flight and cannot retain Bundang evaluation');
  await page.locator('[data-uav-tab=compare]').click();await page.locator('#pairedTable tbody tr').first().waitFor({state:'visible'});
  assert.match(await page.locator('#pairedTable').innerText(),/패킷 전달률|PDR/);
  pass('existing paired experiment comparison remains available');
  assert.deepEqual(report.errors,[]);save();console.log('PASS same flight model '+report.cases.length+' scenarios');
 }catch(error){report.failure=String(error.stack||error);save();if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
 finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
