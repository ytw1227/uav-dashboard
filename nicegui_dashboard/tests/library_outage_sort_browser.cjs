// Check the card order against sealed final counts, and the list's map-aligned height.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const [url,output,expectedFile]=process.argv.slice(2);assert.ok(url&&output&&expectedFile);
assert.notEqual(new URL(url).port,'8092');
const expected=JSON.parse(fs.readFileSync(expectedFile,'utf8'));
(async()=>{
 fs.mkdirSync(output,{recursive:true});const result={cases:[],errors:[]};
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader']});
 const page=await browser.newPage({viewport:{width:1920,height:1080}});page.setDefaultTimeout(60000);
 page.on('pageerror',e=>result.errors.push(e.message));
 const save=()=>fs.writeFileSync(path.join(output,'library-sort.json'),JSON.stringify(result,null,2));
 const pass=name=>{result.cases.push(name);save();console.log('PASS '+name);};
 try{
  await page.goto(url);const cards=page.getByTestId('library-cards');
  await cards.locator('button[data-region=bundang]').click();
  await page.waitForFunction(()=>window.uavReplay?.snapshot().region==='bundang'&&!window.uavReplay.snapshot().loading&&window.__UAV_PILOT_TEST__?.snapshot().renderedTime===0);
  await page.getByTestId('library-sort').click();
  const options=await page.locator('.q-menu .q-item').allInnerTexts();
  assert.equal(options.length,3);assert.ok(options.some(s=>s.trim()==='기본 순서'));
  assert.ok(options.some(s=>s.trim()==='단절 횟수 적은 순'));assert.ok(options.some(s=>s.trim()==='단절 횟수 많은 순'));
  assert.ok(!options.some(s=>/PDR/.test(s)));await page.keyboard.press('Escape');
  pass('menu keeps default and only two outage-count orders');
  const rows=()=>cards.locator('button[data-region]').evaluateAll(nodes=>nodes.map(n=>({region:n.dataset.region,mode:n.dataset.flightMode,count:n.dataset.outageCount,text:n.innerText})));
  async function choose(label,direction,mode){
   await page.getByTestId('library-sort').click();await page.locator('.q-menu .q-item').filter({hasText:label}).click();
   await page.waitForFunction(({mode,direction})=>{
    const nodes=[...document.querySelectorAll('[data-testid=library-cards] button[data-region]')],v=nodes.map(n=>Number(n.dataset.outageCount));
    return nodes.length===50&&nodes.every(n=>n.dataset.flightMode===mode&&n.innerText.includes('수색망 단절'))&&v.every((x,i)=>i===0||(direction==='asc'?v[i-1]<=x:v[i-1]>=x));
   },{mode,direction});
   const actual=await rows();for(const row of actual){assert.equal(Number(row.count),expected[row.region][mode]);assert.ok(row.text.includes('수색망 단절 '+row.count+'회'));}
   return actual;
  }
  await page.locator('#timeInput').fill('100.5');await page.locator('#timeInput').press('Enter');
  const before=await page.evaluate(()=>window.uavReplay.snapshot());
  for(const [label,direction]of [['단절 횟수 적은 순','asc'],['단절 횟수 많은 순','desc']])await choose(label,direction,'v21');
  const after=await page.evaluate(()=>window.uavReplay.snapshot());assert.equal(after.run_id,before.run_id);assert.equal(after.time,100.5);
  pass('both applied orders match all50 sealed counts and preserve selected flight/time');
  await page.locator('#flightNominal').click();await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='nominal'&&!window.uavReplay.snapshot().loading);
  for(const [label,direction]of [['단절 횟수 적은 순','asc'],['단절 횟수 많은 순','desc']])await choose(label,direction,'nominal');
  pass('both baseline orders match their own fifty sealed counts');
  await page.locator('#flightV21').click();await page.waitForFunction(()=>window.uavReplay.snapshot().mode==='v21'&&!window.uavReplay.snapshot().loading);
  await page.waitForFunction(()=>{
   const l=document.querySelector('[data-testid=library-cards]'),map=document.getElementById('mapPanel');
   return l.clientHeight>innerHeight*.62&&Math.abs(l.getBoundingClientRect().bottom+16-map.getBoundingClientRect().bottom)<6;
  });
  const geometry=await page.evaluate(()=>{const l=document.querySelector('[data-testid=library-cards]'),s=l.closest('.uav-library'),m=document.getElementById('mapPanel');
   const box=n=>{const b=n.getBoundingClientRect();return {top:b.top,bottom:b.bottom,height:b.height,width:b.width};};
   return {list:box(l),sidebar:box(s),map:box(m),limit:getComputedStyle(l).maxHeight,viewport:innerHeight,scrollHeight:l.scrollHeight};});
  assert.ok(geometry.list.height>geometry.viewport*.62+100);assert.ok(geometry.scrollHeight>geometry.list.height);
  result.geometry=geometry;await page.locator('.uav-library').screenshot({path:path.join(output,'extended-library.png')});
  pass('desktop list extends to replay bottom and retains its own scrolling');
  await page.setViewportSize({width:520,height:900});
  await page.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector('[data-testid=library-cards]')).maxHeight)<=innerHeight*.3+1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  pass('narrow view retains compact list and no page overflow');
  assert.deepEqual(result.errors,[]);result.status='passed';save();
 }catch(e){result.failure=String(e.stack||e);save();await page.screenshot({path:path.join(output,'failure.png'),fullPage:true});throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
