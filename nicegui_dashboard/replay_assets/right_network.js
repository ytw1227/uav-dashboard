// Presentation adapter only: the existing flight-metrics component continues
// to own network state, margins, metric graphs and the current-flight timeline.
import {mapName} from './library.js';

const finite=Number.isFinite;
const fields=manifest=>({...manifest?.metadata,...manifest});
const clone=value=>value==null?null:JSON.parse(JSON.stringify(value));
const number=(value,digits=1)=>finite(value)?value.toLocaleString('ko-KR',{
    minimumFractionDigits:digits,maximumFractionDigits:digits}):'—';
const text=(node,value)=>{if(node&&node.textContent!==value)node.textContent=value;};

function previous(rows,time) {
    let low=0,high=rows.length;
    while(low<high){const middle=(low+high)>>>1;if(rows[middle].time_s<=time)low=middle+1;else high=middle;}
    return low-1;
}

export function createRightNetwork({fetchJSON,onRestore=()=>{}}={}) {
    let state=null,host=null,surface=null,home=null,recall=null,active=false,disposed=false;
    let key='',data=null,loading=false,request=0,abort=null,requests=0;
    let view={active:false,time:null,identity:null,status:'inactive',recall:null,
        hits:null,finalized:null,misses:null,pending:null};
    const detached=new Map(),cache=new Map();
    const read=fetchJSON|| (async(url,options)=>{
        const response=await fetch(url,options);
        if(!response.ok)throw new Error('현재 비행 평가 조회 실패 ('+response.status+')');
        return response.json();
    });
    const testAPI=Object.freeze({snapshot:()=>clone({...view,requests,
        sidebar:active&&host?.parentElement?.classList.contains('detail-column'),
        inspectorRemoved:active&&!document.querySelector('.detail-column > .inspector')})});
    globalThis.__UAV_RIGHT_NETWORK_TEST__=testAPI;

    function pin(manifest) {
        return [manifest.run_id,manifest.bundle_revision||manifest.revision,manifest.region,
            manifest.team_commit,manifest.map_hash,manifest.model_sha256,manifest.mode,manifest.simulation_end_s].join('|');
    }
    function identity(manifest) {
        return {run_id:manifest.run_id,revision:manifest.bundle_revision||manifest.revision};
    }
    function eligible(manifest) {
        const fleet=manifest.fleet;
        return manifest.adapter_id==='team-halfsec'&&typeof manifest.region==='string'&&Boolean(manifest.region.trim())&&
            typeof manifest.run_id==='string'&&Boolean(manifest.run_id)&&
            typeof (manifest.bundle_revision||manifest.revision)==='string'&&Boolean(manifest.bundle_revision||manifest.revision)&&
            Array.isArray(fleet)&&fleet.length>0&&new Set(fleet.map(node=>node?.id)).size===fleet.length&&
            fleet.every(node=>typeof node?.id==='string'&&node.id.length>0&&['search','relay'].includes(node.role));
    }
    function regionLabel(manifest) {
        return manifest.region_name||manifest.display_name||mapName(manifest)||manifest.region||'선택 지역';
    }
    function detach(name,node) {
        if(!node)return;
        if(!detached.has(name)){
            const anchor=document.createComment('right-network '+name);
            node.before(anchor);detached.set(name,{node,anchor});
        }
        node.remove();
    }
    function restore() {
        for(const {node,anchor} of detached.values())if(anchor.parentNode&&!node.isConnected)anchor.after(node);
    }
    function ensureDOM() {
        if(host?.isConnected&&recall?.isConnected)return true;
        host=document.getElementById('flightMetricsPanel');
        surface=host?.closest('.uav-replay');
        const sidebar=surface?.querySelector('.detail-column');
        if(!host||!surface||!sidebar)return false;
        if(!home){home=document.createComment('flight-metrics original position');host.before(home);}
        if(!recall){
            recall=document.createElement('section');recall.id='currentFlightRecall';recall.className='rn-recall';
            recall.setAttribute('aria-labelledby','rnRecallHeading');
            recall.innerHTML=`<div class="rn-recall-heading"><h4 id="rnRecallHeading">현재 비행 누적 선행 탐지율</h4><span data-rn="status"></span></div>
                <div class="rn-recall-value"><strong data-rn="value">—</strong><span data-rn="basis">성공 — / 평가 확정 —</span></div>
                <div class="rn-recall-counts"><span data-rn="misses">미탐지 —</span><span data-rn="pending" hidden></span></div>
                <p class="rn-time-range" data-rn="range"></p><p class="rn-recall-note" data-rn="reason"></p>
                <p class="rn-latest" data-rn="latest" hidden></p>
                <details class="rn-criteria"><summary>평가 기준</summary><div data-rn="criteria"></div></details>`;
        }
        return true;
    }
    function headings() {
        if(!active||!host)return;
        const manifest=fields(state?.manifest);
        text(host.querySelector('.fm-heading h3'),'전체 통신');
        text(host.querySelector('.fm-heading .eyebrow'),regionLabel(manifest)+' · 수색망 기준');
        text(host.querySelector('.fm-heading p'),'현재 재생 시각의 연결 상태와 통신 여유입니다.');
    }
    function tabs(event) {
        if(event.target.closest('#fmFleet,#fmEvaluationTab'))queueMicrotask(headings);
    }
    function activate() {
        if(!ensureDOM())return false;
        if(!active){
            active=true;surface.classList.add('right-network-active');host.dataset.rightNetwork='true';
            host.addEventListener('click',tabs);
        }
        const sidebar=surface.querySelector('.detail-column');
        if(host.parentElement!==sidebar||sidebar.firstElementChild!==host)sidebar.prepend(host);
        detach('inspector',sidebar.querySelector(':scope > .inspector'));
        detach('pair-count',host.querySelector('#fmPairs')?.parentElement);
        detach('radio-tab',host.querySelector('#fmRadioTab'));
        detach('radio-view',host.querySelector('#fmRadioView'));
        detach('forecast-details',host.querySelector('#fmForecast'));
        // Keep the two primary explanations together before the graph controls.
        const stats=host.querySelector('.fm-stats');
        if(stats&&recall.previousElementSibling!==stats)stats.after(recall);
        else if(!recall.isConnected)host.append(recall);
        headings();
        return true;
    }
    function deactivate() {
        if(!active)return false;
        active=false;surface?.classList.remove('right-network-active');
        host?.removeAttribute('data-right-network');host?.removeEventListener('click',tabs);
        recall?.remove();restore();
        if(home?.parentNode&&host)home.after(host);
        if(host){
            const heading=host.querySelector('.fm-heading h3'),eyebrow=host.querySelector('.fm-heading .eyebrow');
            if(['전체 통신','별도 기준 평가'].includes(heading?.textContent))
                text(heading,'통신 상태와 판단 흐름');
            if(eyebrow?.textContent?.endsWith(' · 수색망 기준'))text(eyebrow,'재생 시각에 맞춘 분석');
            const note=host.querySelector('.fm-heading p');
            if(note?.textContent==='현재 재생 시각의 연결 상태와 통신 여유입니다.')
                text(note,'전체 통신의 변화부터 살펴보고, 필요한 드론 쌍의 신호를 확인하세요.');
        }
        return true;
    }
    function invalidate() {
        ++request;abort?.abort();abort=null;key='';data=null;loading=false;
    }
    function validate(payload,manifest) {
        const wanted=identity(manifest);
        if(!payload||payload.identity?.run_id!==wanted.run_id||payload.identity?.revision!==wanted.revision)
            throw new Error('선택한 비행과 누적 평가 자료가 일치하지 않습니다.');
        if(!['available','unavailable','not_applicable'].includes(payload.status))
            throw new Error('현재 비행 평가 자료의 상태를 확인할 수 없습니다.');
        const source={region:manifest.region,team_commit:manifest.team_commit,
            model_sha256:manifest.model_sha256,map_hash:manifest.map_hash};
        if(Object.entries(source).some(([name,value])=>payload.status==='available'
            ? !value||payload.identity[name]!==value : payload.identity[name]!=null&&payload.identity[name]!==value))
            throw new Error('선택한 지역·팀 코드·모델·지도와 누적 평가 자료의 출처가 다릅니다.');
        if(payload.status==='available'){
            const rows=payload.timeline;
            if(finite(manifest.simulation_end_s)&&payload.duration_s!==manifest.simulation_end_s)
                throw new Error('선택한 비행과 누적 평가의 시간 범위가 다릅니다.');
            if(!finite(payload.duration_s)||!Array.isArray(rows)||!rows.length||rows[0].time_s!==0||
                rows.some((row,index)=>!finite(row.time_s)||row.time_s<0||row.time_s>payload.duration_s||
                    index>0&&row.time_s<rows[index-1].time_s||
                    !['hits','finalized','misses','pending'].every(k=>Number.isInteger(row[k])&&row[k]>=0)||
                    row.finalized!==row.hits+row.misses||
                    row.finalized===0&&row.recall!=null||
                    row.finalized>0&&(!finite(row.recall)||row.recall<0||row.recall>1||
                        Math.abs(row.recall-row.hits/row.finalized)>1e-9)))
                throw new Error('현재 비행 누적 평가의 시각·건수를 확인할 수 없습니다.');
        }
        return payload;
    }
    async function load(manifest,expected) {
        const ticket=++request;abort?.abort();abort=new AbortController();loading=true;data=null;
        draw();
        try{
            ++requests;
            const wanted=identity(manifest);
            const result=validate(await read('/part2/team/'+encodeURIComponent(wanted.run_id)+'/'+
                encodeURIComponent(wanted.revision)+'/causal-recall',{signal:abort.signal}),manifest);
            if(disposed||ticket!==request||key!==expected||!active)return;
            data=result;cache.set(expected,result);loading=false;abort=null;draw();
        }catch(error){
            if(disposed||ticket!==request||key!==expected||error?.name==='AbortError')return;
            data={status:'unavailable',identity:identity(manifest),timeline:[],reason:String(error.message||error)};
            loading=false;abort=null;draw();
        }
    }
    function criteria(payload) {
        if(payload?.status==='not_applicable')return '기본 대형 비행은 예측·재배치 정책을 사용하지 않아 선행 탐지율 평가 대상이 아닙니다.';
        const rules=payload?.criteria;
        if(!rules)return '현재 비행과 일치하는 평가 기준 자료를 확인할 수 없습니다.';
        const minimum=finite(rules.minimum_outage_s)?number(rules.minimum_outage_s)+'초 이상 단절':'기록된 적격 단절';
        let lead='기록된 선행 인정 구간';
        if(finite(rules.lead_min_s)&&finite(rules.lead_max_s)){
            const bounds=rules.window_bounds||'[)';
            lead=number(rules.lead_min_s)+'초 '+(bounds[0]==='['?'이상':'초과')+' · '+
                number(rules.lead_max_s)+'초 '+(bounds[1]===']'?'이하':'미만')+' 선행';
        }
        return ['현재 비행에서 실제로 관측한 수색망 단절을 평가합니다.',minimum+' · '+lead+'.',
            rules.confirmation||'필요한 관측 공개와 사건 매칭이 확정된 뒤 집계합니다.',
            '평가 대기 사건은 분모에 포함하지 않습니다. 경보 대기와 구분합니다.',
            '이 비율은 모델의 일반 성능이나 예방 효과 전체를 뜻하지 않습니다.'].join(' ');
    }
    function draw() {
        if(!active||!state||!recall)return;
        const time=finite(state.time)?state.time:0,manifest=fields(state.manifest);
        let row=null,status=loading?'loading':data?.status||'unavailable',reason=data?.reason||'';
        if(status==='available'){
            if(time<0||time>data.duration_s){status='unavailable';reason='현재 재생 시각은 이 평가 자료의 유효 범위 밖입니다.';}
            else{
                row=data.timeline[previous(data.timeline,time)];
                if(!row){status='unavailable';reason='현재 시각까지 공개된 평가 상태가 없습니다.';}
                else status=row.status|| (row.finalized>0?'available':row.pending>0?'pending':'no_events');
            }
        }
        const query=name=>recall.querySelector('[data-rn="'+name+'"]');
        const statusText={loading:'평가 기록 확인 중',not_applicable:'미적용',unavailable:'미산출',
            no_events:'아직 평가할 단절 없음',pending:'평가 대기 · 아직 확정된 사건 없음',available:'평가 확정'};
        text(query('status'),statusText[status]||'미산출');
        text(query('value'),row&&row.finalized>0&&finite(row.recall)?number(row.recall*100)+'%':'—');
        text(query('basis'),row?'성공 '+number(row.hits,0)+'건 / 평가 확정 '+number(row.finalized,0)+'건':'성공 — / 평가 확정 —');
        text(query('misses'),row?'미탐지 '+number(row.misses,0)+'건':'미탐지 —');
        text(query('pending'),row?'평가 대기 사건 '+number(row.pending,0)+'건':'');
        query('pending').hidden=!row||row.pending===0;
        text(query('range'),'현재 비행 · 시작~현재 '+number(time)+'초');
        if(status==='loading')reason='선택한 비행의 기록을 확인하고 있습니다.';
        else if(status==='not_applicable')reason=reason||'현재 비행에는 해당 예측 정책이 적용되지 않았습니다.';
        else if(status==='unavailable')reason=reason||'현재 비행을 평가하는 데 필요한 기록이 부족합니다.';
        else if(status==='no_events')reason='평가가 확정된 적격 단절이 아직 없습니다.';
        else if(status==='pending')reason='확정 조건을 확인하는 실제 사건이 있습니다. 아직 비율에 포함하지 않습니다.';
        else reason='새 사건 평가가 확정되면 갱신됩니다.';
        text(query('reason'),reason);
        const latest=row?.latest_event;
        let latestText='';
        if(latest&&finite(latest.start_s)&&latest.start_s<=time&&typeof latest.hit==='boolean'){
            latestText='최근 확정 사건: '+(latest.hit?'선행 탐지 성공':'미탐지');
            if(latest.hit&&finite(latest.lead_s))latestText+=' · '+number(latest.lead_s)+'초 선행';
        }
        text(query('latest'),latestText);query('latest').hidden=!latestText;
        text(query('criteria'),criteria(data));
        recall.dataset.status=status;recall.dataset.time=String(time);
        view={active:true,time,identity:identity(manifest),region:manifest.region,status,recall:row?.recall??null,
            hits:row?.hits??null,finalized:row?.finalized??null,misses:row?.misses??null,pending:row?.pending??null,
            recordedTime:row?.time_s??null,latestEvent:latest||null,criteria:data?.criteria||null,reason};
        headings();
    }
    return {
        update(next) {
            if(disposed)return;
            state=next;
            const manifest=fields(next?.manifest);
            if(!next||!eligible(manifest)){
                invalidate();const restored=deactivate();view={active:false,time:finite(next?.time)?next.time:null,
                    identity:next?.manifest?identity(manifest):null,status:'inactive',recall:null,hits:null,
                    finalized:null,misses:null,pending:null};
                if(restored&&next)onRestore();
                return;
            }
            if(!activate())return;
            const nextKey=pin(manifest);
            if(nextKey!==key){
                ++request;abort?.abort();abort=null;key=nextKey;data=null;loading=false;
                if(manifest.mode==='nominal')data={status:'not_applicable',identity:identity(manifest),timeline:[],
                    reason:'기본 대형 비행은 비행 중 예측·재배치 정책을 사용하지 않습니다.'};
                else if(cache.has(key))data=cache.get(key);
                else{load(manifest,key);return;}
            }
            draw();
        },
        reset(){if(disposed)return;state=null;invalidate();deactivate();view={active:false,time:null,identity:null,
            status:'inactive',recall:null,hits:null,finalized:null,misses:null,pending:null};},
        dispose(){if(disposed)return;state=null;invalidate();deactivate();disposed=true;recall?.remove();
            for(const {anchor} of detached.values())anchor.remove();detached.clear();home?.remove();cache.clear();
            if(globalThis.__UAV_RIGHT_NETWORK_TEST__===testAPI)delete globalThis.__UAV_RIGHT_NETWORK_TEST__;},
    };
}
