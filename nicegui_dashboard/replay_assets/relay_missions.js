// A read-only view of the relay duties recorded in the selected team flight.
import {commAt} from './comm_state.js';

const finite=Number.isFinite;
const fields=manifest=>({...manifest?.metadata,...manifest});
const copy=value=>value==null?null:JSON.parse(JSON.stringify(value));
const number=value=>finite(value)?value.toLocaleString('ko-KR',{minimumFractionDigits:1,maximumFractionDigits:1}):'—';
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const duties=['fixed_relay','altitude_relay'];

function previous(rows,time,key) {
    let low=0,high=rows.length;
    while(low<high){const middle=(low+high)>>>1;if(rows[middle][key]<=time)low=middle+1;else high=middle;}
    return low-1;
}

function positionAt(rows,time,id) {
    const index=previous(rows,time,'sample_time_s'),a=rows[index],b=rows[index+1];
    const first=a?.uavs?.find(node=>node.id===id),second=b?.uavs?.find(node=>node.id===id);
    if(!finite(first?.x)||!finite(first?.y))return null;
    const span=b?.sample_time_s-a.sample_time_s;
    const ratio=span>0?(time-a.sample_time_s)/span:0;
    const interpolated=ratio>0&&ratio<1&&finite(second?.x)&&finite(second?.y);
    return {x:interpolated?first.x+(second.x-first.x)*ratio:first.x,
        y:interpolated?first.y+(second.y-first.y)*ratio:first.y,
        z:finite(first.z)?interpolated&&finite(second?.z)?first.z+(second.z-first.z)*ratio:first.z:null,interpolated};
}

function droneName(id,fleet) {
    const item=fleet.find(node=>node.id===id);
    if(!item)return id;
    const index=fleet.filter(node=>node.role===item.role).findIndex(node=>node.id===id);
    return (item.role==='search'?'S':'R')+(index+1);
}

export function createRelayMissions({operations,onSelectDrone=()=>{}}={}) {
    let state=null,root=null,panel=null,evidence=null,notice=null,disposed=false,cardKey='';
    let panelResize=null,lastPanelWidth=null;
    let view={active:false,enabled:false,visible:false,time:null,identity:null,cards:[]};
    const cardNodes=new Map();
    const testAPI=Object.freeze({snapshot:()=>{
        const currentPanel=document.getElementById('mapPanel');
        const pilot=Boolean(currentPanel?.classList.contains('pilot-mode'));
        const slot=currentPanel?.querySelector('#pilotRelayMissionSlot');
        const ownCard=slot&&!slot.hidden?slot.querySelector('.rm-card'):null;
        const visible=Boolean(view.active&&(pilot?ownCard:root?.isConnected&&!root.hidden&&!evidence?.hidden));
        return copy({...view,visible,presentation:pilot?'pilot':'overview',focusId:ownCard?.dataset.droneId||null,
            visibleIds:visible?(pilot?[ownCard.dataset.droneId]:view.cards.map(card=>card.id)):[]});
    }});
    globalThis.__UAV_RELAY_MISSIONS_TEST__=testAPI;

    function clearNotice() {notice?.remove();notice=null;}

    function clear() {
        clearNotice();
        panelResize?.disconnect();panelResize=null;lastPanelWidth=null;
        restorePilotCard();
        panel?.classList.remove('relay-missions-active','relay-missions-flow','relay-missions-narrow');
        panel?.removeEventListener('click',click);
        panel?.removeEventListener('toggle',positionDetails,true);
        for(const card of cardNodes.values())card.remove();
        root?.remove();root=null;evidence=null;panel=null;cardKey='';cardNodes.clear();
        view={active:false,enabled:false,visible:false,time:finite(state?.time)?state.time:null,
            identity:state?.manifest?{run_id:fields(state.manifest).run_id,revision:fields(state.manifest).bundle_revision||fields(state.manifest).revision}:null,cards:[]};
    }

    function eligible(manifest) {
        return manifest.adapter_id==='team-halfsec'&&
            manifest.controller==='halfsec_planned_eight'&&['v21','v21_halfsec'].includes(manifest.mode);
    }

    function unassignedPlan(manifest) {
        // An absent record is not a rejected plan. getPlan() checks the current
        // flight's validated operations identity before returning native data.
        const plan=operations?.getPlan?.();
        const relays=(manifest.fleet||[]).filter(node=>node.role==='relay');
        return plan?.reason==='no placement improved the full-route check'&&plan.station===null&&
            Array.isArray(plan.windows)&&plan.windows.length===0&&relays.length>0&&
            relays.every(node=>operations?.getRole?.(node.id)?.duty==='mobile_relay')?{plan,count:relays.length}:null;
    }

    function showUnassigned(nextEvidence,manifest,time,source) {
        if(root)clear();
        const anchor=nextEvidence.querySelector('.pe-network');
        if(!notice?.isConnected){
            notice=document.createElement('aside');notice.className='rm-plan-notice';
            notice.setAttribute('role','note');notice.setAttribute('aria-label','중계기 배치 안내');
            notice.setAttribute('data-testid','relay-plan-notice');
            notice.innerHTML='<strong>고정·고도 조정 중계기 미배정</strong><p>전체 경로 검증을 통과한 배치안이 없습니다.</p><small></small>';
        }
        if(notice.previousElementSibling!==anchor)anchor.after(notice);
        const revision=manifest.bundle_revision||manifest.revision;
        notice.dataset.runId=manifest.run_id;notice.dataset.revision=revision;
        notice.querySelector('small').textContent='이 비행은 일반 중계기 '+source.count+'대로 운용합니다.';
        view={active:false,enabled:false,visible:false,time,
            identity:{run_id:manifest.run_id,revision},cards:[],
            unassigned:{reason:source.plan.reason,identity:{run_id:manifest.run_id,revision}}};
    }

    function ensureRoot(nextPanel,nextEvidence) {
        if(root?.isConnected&&panel===nextPanel&&evidence===nextEvidence)return;
        clear();panel=nextPanel;evidence=nextEvidence;
        root=document.createElement('section');root.id='relayMissions';root.className='relay-missions';
        root.setAttribute('aria-label','중계기 임무 현황과 현재 비행 기록');
        root.innerHTML='<div class="rm-heading"><b>중계기 임무 현황</b><time data-rm="time"></time></div><div class="rm-cards"></div>';
        panel.addEventListener('click',click);
        panel.addEventListener('toggle',positionDetails,true);
        evidence.querySelector('.pe-network').after(root);
        if(typeof ResizeObserver==='function'){
            panelResize=new ResizeObserver(()=>{
                if(!panel||disposed)return;
                const width=Math.round(panel.getBoundingClientRect().width*2)/2;
                // Card placement can change panel height. Only a width change
                // requires layout work, so it cannot trigger a height loop.
                if(width!==lastPanelWidth)placeRoot();
            });
            panelResize.observe(panel);
        }
    }

    function placeRoot() {
        if(!root||!panel||!evidence)return;
        const width=Math.round(panel.getBoundingClientRect().width*2)/2;
        if(width<=0)return;
        lastPanelWidth=width;
        const compact=width<1100;
        panel.classList.toggle('relay-missions-flow',compact);
        panel.classList.toggle('relay-missions-narrow',width<600);
        const wrap=panel.querySelector('.map-wrap');
        // Plotly measures the map wrapper itself. Keeping the flowing cards
        // outside that wrapper preserves its canvas size and camera projection.
        if(compact&&wrap){if(root.previousElementSibling!==wrap)wrap.after(root);}
        else if(root.parentElement!==evidence)evidence.querySelector('.pe-network')?.after(root);
        placePilotCard(width);
    }

    function restorePilotCard() {
        const host=root?.querySelector('.rm-cards'),slot=panel?.querySelector('#pilotRelayMissionSlot');
        if(host)for(const [index,card]of [...cardNodes.values()].entries())if(host.children[index]!==card)host.append(card);
        if(slot){slot.hidden=true;delete slot.dataset.droneId;}
        const rail=panel?.querySelector('.pv-focus-rail'),stage=panel?.querySelector('.pv-stage');
        if(rail&&stage&&rail.parentElement!==stage)stage.append(rail);
        panel?.classList.remove('pilot-mission-active','pilot-mission-flow');
        panel?.style.removeProperty('--pilot-mission-stage-height');
    }

    function placePilotCard(width=panel?.getBoundingClientRect().width) {
        const pilot=panel?.querySelector('#pilotViews'),slot=panel?.querySelector('#pilotRelayMissionSlot');
        const id=pilot?.dataset.selectedId,card=cardNodes.get(id);
        const manifest=fields(state?.manifest),runId=state?.runId||manifest.run_id;
        const revision=state?.revision||manifest.bundle_revision||manifest.revision;
        const sameFlight=pilot?.dataset.runId===runId&&(!pilot?.dataset.revision||!revision||pilot.dataset.revision===revision);
        if(!sameFlight||!panel?.classList.contains('pilot-mode')||pilot?.dataset.layout!=='focus'||!card||!slot){restorePilotCard();return;}
        const host=root.querySelector('.rm-cards');
        for(const [otherId,other]of cardNodes)if(otherId!==id&&other.parentElement!==host)host.append(other);
        if(card.parentElement!==slot)slot.replaceChildren(card);
        slot.hidden=false;slot.dataset.droneId=id;
        const flowing=width<720,rail=panel.querySelector('.pv-focus-rail'),stage=panel.querySelector('.pv-stage');
        panel.classList.add('pilot-mission-active');panel.classList.toggle('pilot-mission-flow',flowing);
        if(rail&&stage){
            if(flowing&&rail.parentElement===stage)stage.after(rail);
            else if(!flowing&&rail.parentElement!==stage)stage.append(rail);
            if(!flowing){
                const height=Math.max(650,Math.ceil(rail.getBoundingClientRect().height)+24)+'px';
                if(panel.style.getPropertyValue('--pilot-mission-stage-height')!==height)panel.style.setProperty('--pilot-mission-stage-height',height);
            }
        }
    }

    function makeCards(roles,manifest) {
        const key=roles.map(role=>role.drone_id+':'+role.duty).join('|');
        if(key===cardKey)return;
        restorePilotCard();
        cardKey=key;cardNodes.clear();
        root.querySelector('.rm-cards').innerHTML=roles.map(role=>{
            const fixed=role.duty==='fixed_relay',id=esc(role.drone_id),name=esc(droneName(role.drone_id,manifest.fleet||[]));
            return `<article class="rm-card" data-duty="${role.duty}" data-drone-id="${id}">
                <div class="rm-title-row"><h4>${name} · ${fixed?'고정 중계':'고도 조정 중계'}</h4><span class="rm-selected" data-rm="selected" hidden>선택</span></div>
                <p class="rm-purpose">${fixed?'지정 지점을 기준으로 통신을 중계':'높이를 조정해 통신을 지원하는 역할'}</p>
                ${fixed?'<p class="rm-role-detail">편대를 따라 이동하는 일반 중계와 달리, 미리 정한 중계 거점을 맡아 통신 경로를 지원합니다.</p>':''}
                ${fixed?'':'<div class="rm-stage"><span class="rm-label">현재 운용 단계</span><strong data-rm="stage">단계 기록 확인 중</strong><p data-rm="stage-detail"></p></div>'}
                <div class="rm-metrics"><div><span class="rm-label">실제 높이</span><strong class="rm-value" data-rm="actual-height"></strong></div><div><span class="rm-label">${fixed?'기준 지점과의 거리':'기록된 목표 높이'}</span><strong class="rm-value rm-secondary" data-rm="${fixed?'station-distance':'target-height'}"></strong></div></div>
                <p class="rm-position-note" data-rm="height-note"></p>
                ${fixed?'<details class="rm-position-details"><summary>배치 위치 확인</summary><dl class="rm-coordinates"><div><dt>기준 지점 X · Y</dt><dd data-rm="station-xy"></dd></div><div><dt>현재 위치 X · Y · Z</dt><dd data-rm="current-xyz"></dd></div></dl></details>':''}
                <div class="rm-communication" data-status="unknown"><span class="rm-label">현재 개별 통신</span><strong data-rm="comm-status"></strong><span data-rm="comm-detail" hidden></span></div>
                <p class="rm-check" data-rm="check" hidden></p>
                <div class="rm-actions"><button type="button" data-rm-action="select" data-drone-id="${id}" aria-label="${name} 선택">기체 선택</button><button type="button" data-rm-action="pilot" data-drone-id="${id}" aria-label="${name} 드론 시점">드론 시점 ↗</button></div>
            </article>`;
        }).join('');
        for(const card of root.querySelectorAll('.rm-card'))cardNodes.set(card.dataset.droneId,card);
    }

    function set(card,name,text,hideEmpty=false) {
        const node=card.querySelector('[data-rm="'+name+'"]');if(!node)return;
        if(node.textContent!==text)node.textContent=text;
        if(hideEmpty)node.hidden=!text;
    }

    function latestCheck(time,id) {
        const source=operations?.getChecks?.(time,id);
        const rows=Array.isArray(source)?source:source?[source]:[];
        const checks=rows.filter(check=>check.drone_id===id&&finite(check.time_s)&&check.time_s<=time&&typeof check.passed==='boolean');
        return checks.reduce((last,check)=>!last||check.time_s>=last.time_s?check:last,null);
    }

    function render() {
        if(disposed)return;
        const manifest=fields(state?.manifest),nextPanel=document.getElementById('mapPanel');
        const revision=manifest.bundle_revision||manifest.revision;
        if(view.identity&&(view.identity.run_id!==manifest.run_id||view.identity.revision!==revision))clear();
        const nextEvidence=nextPanel?.querySelector('.presentation-evidence[data-scope="main"]');
        const time=finite(state?.time)?state.time:0;
        const recorded=(manifest.fleet||[]).map(node=>({node,role:operations?.getRole?.(node.id)}))
            .filter(({node,role})=>node.role==='relay'&&role?.drone_id===node.id&&duties.includes(role.duty))
            .map(({role})=>({role,read:operations?.getReadout?.(time,role.drone_id)}))
            .filter(({role,read})=>read?.selected?.id===role.drone_id)
            .sort((a,b)=>duties.indexOf(a.role.duty)-duties.indexOf(b.role.duty));
        const roles=recorded.map(item=>item.role),reads=recorded.map(item=>item.read);
        if(!state||!eligible(manifest)||!nextEvidence?.querySelector('.pe-network')){clear();return;}
        if(!roles.length){
            const source=unassignedPlan(manifest);
            if(source)showUnassigned(nextEvidence,manifest,time,source);
            else clear();
            return;
        }
        clearNotice();
        ensureRoot(nextPanel,nextEvidence);makeCards(roles,manifest);placeRoot();
        panel.classList.add('relay-missions-active');root.hidden=false;
        root.dataset.time=String(time);root.querySelector('[data-rm="time"]').textContent=number(time)+'초';
        const frames=state.overview?.rf_frames||[],frame=frames[previous(frames,time,'interval_start_s')];
        const run={manifest,overview:state.overview,runId:state.runId||manifest.run_id,
            revision:state.revision||manifest.bundle_revision||manifest.revision};
        const communication=commAt(run,frame,time,state.node,state.peer);
        const station=operations?.getPlan?.()?.station?.xy_m;
        const cards=roles.map((role,index)=>{
            const id=role.drone_id,read=reads[index],fixed=role.duty==='fixed_relay',card=cardNodes.get(id);
            const actualHeight=finite(read.selected?.height)?read.selected.height:null;
            const targetHeight=!fixed&&finite(read.selected?.targetHeight)?read.selected.targetHeight:null;
            const position=fixed?positionAt(state.overview?.positions||[],time,id):null;
            const stationDistance=position&&Array.isArray(station)&&finite(station[0])&&finite(station[1])?
                Math.hypot(position.x-station[0],position.y-station[1]):null;
            const stage=!fixed&&read.stage?.droneId===id?copy(read.stage):null;
            const comm=communication.nodes?.find(node=>node.id===id);
            const commValue={status:comm?.status||'unknown',text:comm?.text||'상태 확인 불가',detail:comm?.detail||''};
            const check=!fixed?latestCheck(time,id):null;
            const displayedCheck=check&&['entry_wait','descent_check'].includes(stage?.key)&&
                check.kind==='confirmation'&&finite(check.stage)&&check.stage===read.row?.stage?check:null;
            const selected=state.node===id;
            card.dataset.selected=String(selected);card.querySelector('[data-rm="selected"]').hidden=!selected;
            card.querySelector('[data-rm-action="select"]').setAttribute('aria-pressed',String(selected));
            set(card,'actual-height',number(actualHeight)+' m');
            set(card,'target-height',finite(targetHeight)?number(targetHeight)+' m':'기록 없음');
            set(card,'station-distance',finite(stationDistance)?number(stationDistance)+' m':'위치 기록 없음');
            set(card,'height-note',fixed?'수평 거리 · 0 m는 기준 지점과 같은 XY 위치':(read.selected?.heightInterpolated?'실제 높이 · 재생 위치 보간':'실제 높이 · 현재 시각까지의 기록'));
            if(fixed){
                set(card,'station-xy',Array.isArray(station)&&finite(station[0])&&finite(station[1])?station.slice(0,2).map(value=>number(value)).join(' · ')+' m':'기록 없음');
                set(card,'current-xyz',position?[position.x,position.y,position.z].map(value=>number(value)).join(' · ')+' m':'기록 없음');
            }
            if(!fixed){
                set(card,'stage',stage?.label||'이 기체의 단계 기록 없음');
                set(card,'stage-detail',stage?.detail||'',true);
            }
            card.querySelector('.rm-communication').dataset.status=commValue.status;
            set(card,'comm-status',commValue.text);
            set(card,'comm-detail',commValue.detail,true);
            set(card,'check',displayedCheck?number(displayedCheck.time_s)+'초 통신 유지 확인 · '+(displayedCheck.passed?'조건 충족':'조건 미충족'):'',true);
            const pilot=panel.querySelector('[data-drone-view="pilot"]');
            card.querySelector('[data-rm-action="pilot"]').hidden=!pilot||pilot.closest('[hidden]')!==null;
            return {id,label:droneName(id,manifest.fleet||[]),duty:role.duty,actualHeight,targetHeight,
                heightInterpolated:Boolean(read.selected?.heightInterpolated),stage,stationDistance,
                communication:commValue,check:copy(check),displayedCheck:copy(displayedCheck),selected,
                ...(fixed?{stationXY:Array.isArray(station)?station.slice(0,2):null,position:copy(position)}:{})};
        });
        view={active:true,enabled:true,visible:!panel.classList.contains('pilot-mode')&&!evidence.hidden,
            time,identity:{run_id:manifest.run_id,revision:manifest.bundle_revision||manifest.revision},
            runId:manifest.run_id,region:manifest.region,mode:manifest.mode,cards};
        placePilotCard();
    }

    function click(event) {
        const button=event.target.closest('[data-rm-action]');
        if(!button||!panel?.contains(button)||!view.active)return;
        const id=button.dataset.droneId;
        if(cardNodes.get(id)!==button.closest('.rm-card'))return;
        if(!view.cards.some(card=>card.id===id))return;
        const selectedFlight=JSON.stringify(view.identity);
        onSelectDrone(id);
        if(button.dataset.rmAction==='pilot') {
            // Existing selection and camera controllers retain their own state.
            // Wait until the selection callback has synchronised the renderer.
            queueMicrotask(()=>{if(!disposed&&view.active&&JSON.stringify(view.identity)===selectedFlight)document.querySelector('#mapPanel [data-drone-view="pilot"]')?.click();});
        }
    }

    function frame(event) {
        const data=event.detail?.data,manifest=fields(state?.manifest);
        if(!state||data?.runId!==state.runId&&data?.runId!==manifest.run_id||data?.region!==manifest.region)return;
        render();
    }
    function positionDetails(event){if(event.target.classList?.contains('rm-position-details'))placePilotCard();}
    document.addEventListener('uav-map-frame',frame);
    function pilotChanged(event){if(panel&&event.target===panel)placeRoot();}
    document.addEventListener('uav-pilot-state',pilotChanged);
    globalThis.addEventListener('resize',placeRoot);
    return {
        update(next){if(disposed)return;state=next;render();},
        refresh:render,
        reset(){state=null;clear();},
        dispose(){disposed=true;state=null;clear();document.removeEventListener('uav-map-frame',frame);document.removeEventListener('uav-pilot-state',pilotChanged);globalThis.removeEventListener('resize',placeRoot);
            if(globalThis.__UAV_RELAY_MISSIONS_TEST__===testAPI)delete globalThis.__UAV_RELAY_MISSIONS_TEST__;},
    };
}
