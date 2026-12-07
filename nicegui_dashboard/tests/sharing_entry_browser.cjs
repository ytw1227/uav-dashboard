// All endpoints are fake: this test never contacts either actual sharing PC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');

const project = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(project, 'share_site/index.html'), 'utf8');
const config = JSON.parse(fs.readFileSync(path.join(project, 'share_site/hosts.json'), 'utf8'));
const entry = 'https://ytw1227.github.io/uav-dashboard/';
const ready = {application:'uav-dashboard', protocol:1, ready:true, state:'ready'};

async function scenario(browser, name, values, changeConfig) {
  const context = await browser.newContext({viewport:{width:1100,height:850}});
  const page = await context.newPage();
  const errors = [];
  const calls = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = route.request().url();
    calls.push({url,method:route.request().method()});
    if (url === entry) return route.fulfill({contentType:'text/html',body:html});
    if (url === entry + 'hosts.json') {
      const value = structuredClone(config);
      if (changeConfig) changeConfig(value);
      return route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    }
    const host = config.hosts.find(host => url === host.origin + '/api/share-health');
    if (host) {
      const value = values[host.id];
      if (value === 'timeout') return; // Fetch is released by AbortController.
      if (value === 'offline') return route.abort('connectionrefused');
      return route.fulfill({contentType:'application/json',headers:{'access-control-allow-origin':'*'},
                           body:typeof value === 'string' ? value : JSON.stringify(value)});
    }
    const destination = config.hosts.find(host => url === host.origin + '/regions');
    if (destination) return route.fulfill({contentType:'text/html',body:'<title>Opened</title><h1>지역 대시보드</h1>'});
    return route.abort();
  });
  await page.goto(entry);
  return {context,page,calls,errors,name};
}

async function run() {
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    for (const id of ['desktop','laptop']) {
      const s = await scenario(browser, 'single ' + id, {
        desktop:id === 'desktop' ? ready : 'offline', laptop:id === 'laptop' ? ready : 'offline'});
      await s.page.waitForURL(config.hosts.find(host => host.id === id).origin + '/regions');
      assert.equal(await s.page.title(), 'Opened');
      assert.deepEqual(s.errors,[]); await s.context.close();
    }
    {
      const s = await scenario(browser,'both',{desktop:ready,laptop:ready});
      await s.page.getByRole('heading',{name:'열 대시보드를 선택해 주세요'}).waitFor();
      assert.equal(s.page.url(),entry);
      assert.equal(await s.page.locator('a.button').count(),2);
      await s.page.getByRole('link',{name:'노트북 대시보드 열기'}).click();
      await s.page.waitForURL(config.hosts[1].origin + '/regions');
      assert.deepEqual(s.errors,[]); await s.context.close();
    }
    for (const [name,desktop,laptop] of [
      ['offline','offline','offline'],
      ['wrong app',{...ready,application:'another-app'},'offline'],
      ['wrong protocol',{...ready,protocol:2},'offline'],
      ['malformed','not-json','offline'],
      ['missing data',{...ready,ready:false},'offline'],
      ['truthy string',{...ready,ready:'true'},'offline'],
      ['timeout','timeout','offline'],
    ]) {
      const s = await scenario(browser,name,{desktop,laptop});
      await s.page.getByRole('heading',{name:'실행 중인 대시보드가 없습니다'}).waitFor({timeout:9000});
      assert.equal(s.page.url(),entry);
      assert.equal(await s.page.locator('a').count(),0);
      assert.equal(s.calls.filter(call => call.url.endsWith('/api/share-health')).length,2);
      if (name === 'offline') {
        await s.page.getByRole('button',{name:'다시 확인',exact:true}).click();
        await s.page.getByRole('heading',{name:'실행 중인 대시보드가 없습니다'}).waitFor();
        assert.equal(s.calls.filter(call => call.url.endsWith('/api/share-health')).length,4);
        // No timer starts a fresh check after the completed manual request.
        await s.page.waitForTimeout(1200);
        assert.equal(s.calls.filter(call => call.url.endsWith('/api/share-health')).length,4);
      }
      assert.ok(s.calls.every(call => call.method === 'GET'));
      assert.deepEqual(s.errors,[]); await s.context.close();
    }
    for (const origin of ['http://desktop-n974b01.tail71e39d.ts.net',
      'https://desktop-n974b01.tail71e39d.ts.net.evil.example',
      'https://user:password@desktop-n974b01.tail71e39d.ts.net',
      'https://desktop-n974b01.tail71e39d.ts.net/?next=evil']) {
      const s = await scenario(browser,'unsafe config',{desktop:ready,laptop:ready},
        value => {value.hosts[0].origin = origin;});
      await s.page.getByRole('heading',{name:'연결 정보를 읽지 못했습니다'}).waitFor();
      assert.equal(s.calls.filter(call => call.url.endsWith('/api/share-health')).length,0);
      assert.deepEqual(s.errors,[]); await s.context.close();
    }
    console.log('Sharing entry: 14 fake-endpoint scenarios passed; GET only, manual retry, no polling.');
  } finally {await browser.close();}
}
run().catch(error => {console.error(error);process.exitCode=1;});
