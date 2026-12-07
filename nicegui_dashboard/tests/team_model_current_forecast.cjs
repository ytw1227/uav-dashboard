// Source-level UI guards: only the selected flight's native final scores render.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

(async()=>{
    const source=fs.readFileSync(path.join(__dirname,'../replay_assets/team_model.js'),'utf8')
        .replace(/^import .*;\r?\n/gm,'');
    const helpers=`
        const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
        const num=(value,digits=2)=>Number.isFinite(value)?value.toLocaleString('ko-KR',{maximumFractionDigits:digits}):'—';
        const fmt=(value,unit='',digits=2)=>!Number.isFinite(value)?'—':unit==='ratio'?num(value*100,digits)+'%':num(value,digits)+(unit?' '+unit:'');
        const mapName=manifest=>manifest.region;
        const operationIdentityMatches=()=>false;
    `;
    const m=await import('data:text/javascript;base64,'+Buffer.from(helpers+source).toString('base64'));
    const clone=value=>JSON.parse(JSON.stringify(value));
    const manifest={run_id:'team-current',bundle_revision:'revision-current',region:'bundang',region_name:'분당',
        team_commit:'c'.repeat(40),model_sha256:'a'.repeat(64),map_hash:'b'.repeat(64),
        controller:'halfsec_planned_eight',decision_interval_s:.5,simulation_end_s:1729.5,mode:'v21',fleet:[]};
    const official={events:3,hits:1,alerts:3,recall:1/3,precision:1/3,false_per_h:4.163052905,
        average_precision:.0910750932,ranking_rows:100,ranking_positives:9};
    const payload={status:'available',duration_s:manifest.simulation_end_s,
        identity:{run_id:manifest.run_id,revision:manifest.bundle_revision,region:manifest.region,
            team_commit:manifest.team_commit,model_sha256:manifest.model_sha256,map_hash:manifest.map_hash},
        forecast_summary:{...official,scope:'selected_applied_flight',time_scope:'flight_final'},
        verification:{method:'same_flight_pinned_native_evaluate',final_equal:true,official_summary:{...official},sources:{'official/evaluate.py':'source-sha'}}};
    const profile={status:'unverified',forecast:{recall:1,precision:1,average_precision:1,events:999,completed_at:'WARM_DATE'},
        source_refs:{'reports/halfsec-joint-results.json':'warm-sha','final_v1/control.py':'control-sha'},
        regional:{control:{flights:1,starts_per_h:7,cut_seconds_per_h:12,timely_pdr:.891234,relay_m:123},
            forecast:{recall:1,precision:1,average_precision:1,events:999,ranking_rows:99999},
            provenance:{control:{module:'official.control',function:'totals'},forecast:{duration_s:99999}},missing:['forecast.average_precision']}};
    const original=JSON.stringify({manifest,profile,payload});
    const card=html=>html.match(/<article class="summary-card final-summary" data-current-forecast[\s\S]*?<\/article>/)?.[0]||'';
    let html=m.renderTeamModel(manifest,profile,false,null,payload);
    assert.equal(m.currentFlightForecast(manifest,payload).status,'available');
    assert.match(card(html),/33\.33%/);assert.match(card(html),/9\.11%/);assert.match(card(html),/4\.16/);
    assert.match(card(html),/현재 적용 비행 · 전체 비행 완료 평가/);
    assert.match(card(html),/data-evaluation-run-id="team-current"/);
    assert.match(html,/89\.12%/,'existing regional control score is preserved');
    for(const obsolete of ['WARM_DATE','99999','halfsec-joint-results','별도 기준 비행','별도 예측 평가 기준 비행'])
        assert.ok(!html.includes(obsolete),'must not render warm-reference value/source: '+obsolete);
    assert.match(html,/final_v1\/control\.py/,'control source remains available');
    assert.equal(JSON.stringify({manifest,profile,payload}),original,'rendering does not alter immutable records');

    for(const key of ['run_id','revision','region','team_commit','model_sha256','map_hash']){
        const changed=clone(payload);changed.identity[key]='different';
        assert.equal(m.currentFlightForecast(manifest,changed).status,'unavailable',key+' mismatch');
    }
    for(const change of [p=>p.duration_s++,p=>p.forecast_summary.scope='warm_reference',
        p=>p.forecast_summary.time_scope='replay_current',p=>p.verification.final_equal=false,
        p=>p.verification.official_summary.average_precision=1,p=>delete p.forecast_summary.precision]){
        const changed=clone(payload);change(changed);
        assert.equal(m.currentFlightForecast(manifest,changed).status,'unavailable');
    }
    html=m.renderTeamModel(manifest,profile);
    assert.match(card(html),/미산출/);assert.ok(!card(html).includes('100%'),'missing same-flight data has no released-score fallback');
    assert.match(card(m.renderTeamModel(manifest,profile,true,null,payload)),/미적용/);
    assert.ok(!card(m.renderTeamModel(manifest,profile,true,null,payload)).includes('33.33%'));

    function variant(values){const next=clone(payload);Object.assign(next.forecast_summary,values);Object.assign(next.verification.official_summary,values);return next;}
    html=card(m.renderTeamModel(manifest,profile,false,null,variant({events:0,hits:0,recall:0,precision:0})));
    assert.match(html,/data-metric="recall"><span>선행 탐지율<\/span><strong>—<\/strong>/);
    assert.match(html,/평가 대상 단절이 없어/);
    html=card(m.renderTeamModel(manifest,profile,false,null,variant({alerts:0,hits:0,recall:0,precision:0})));
    assert.match(html,/data-metric="precision"><span>경보 정밀도<\/span><strong>—<\/strong>/);
    html=card(m.renderTeamModel(manifest,profile,false,null,variant({ranking_rows:0,ranking_positives:0,average_precision:null})));
    assert.match(html,/AP 미산출/);
    html=card(m.renderTeamModel(manifest,profile,false,null,variant({ranking_positives:0,average_precision:0})));
    assert.match(html,/AP 0은 이 평가 범위/);

    const modelData=pin=>({run_id:pin.run_id,revision:pin.bundle_revision,
        identity:{commit:pin.team_commit,checkpoint:pin.model_sha256,controller:pin.controller,interval:pin.decision_interval_s},profile});
    const requests=[];
    global.fetch=url=>new Promise(resolve=>requests.push({url,resolve}));
    const target={innerHTML:''},secondManifest={...manifest,run_id:'team-second'};
    const first=m.teamModel(manifest,target,()=>true);
    const second=m.teamModel(secondManifest,target,()=>true);
    assert.equal(requests.length,6,'model, operations and same-flight evaluation start concurrently');
    const resolveFlight=pin=>{
        for(const request of requests.filter(item=>item.url.includes('/'+pin.run_id+'/'))){
            const evaluation=clone(payload);evaluation.identity.run_id=pin.run_id;
            const value=request.url.endsWith('/model')?modelData(pin):request.url.endsWith('/operations')?null:evaluation;
            request.resolve({ok:true,json:async()=>value});
        }
    };
    resolveFlight(secondManifest);await second;
    assert.match(target.innerHTML,/data-evaluation-run-id="team-second"/);
    resolveFlight(manifest);await first;
    assert.match(target.innerHTML,/data-evaluation-run-id="team-second"/,'late previous-flight response cannot replace current card');
    const count=requests.length,currentHTML=target.innerHTML;
    await m.teamModel(manifest,target,()=>false);
    assert.equal(requests.length,count);assert.equal(target.innerHTML,currentHTML,'already stale call cannot invalidate current content');

    const nominalRequests=[];
    global.fetch=async url=>{nominalRequests.push(url);return {ok:true,json:async()=>url.endsWith('/model')?modelData(manifest):null};};
    await m.teamModel(manifest,target,()=>true,true);
    assert.equal(nominalRequests.length,2);assert.ok(!nominalRequests.some(url=>url.endsWith('/causal-recall')));
    assert.match(card(target.innerHTML),/미적용/);
    console.log('PASS current-flight model forecast: exact pin/duration, official scores, no warm fallback, zero cases, parallel reads, stale responses and nominal mode');
})().catch(error=>{console.error(error);process.exitCode=1;});
