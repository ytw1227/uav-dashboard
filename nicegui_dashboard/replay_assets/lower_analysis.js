// Presentation only. Existing flight operations, radio observations and graph
// controllers keep their data, identity checks, clocks and explicit seek policy.
import {commAt} from './comm_state.js';
import {intervalAt} from './render.js';
import {aircraftPaint} from './map_status.js';
import {operationRoleColor} from './operations.js';
import {mapName} from './library.js';

const finite=Number.isFinite;
const fields=manifest=>({...manifest?.metadata,...manifest});
const copy=value=>value==null?null:JSON.parse(JSON.stringify(value));
const number=value=>finite(value)?value.toLocaleString('ko-KR',{minimumFractionDigits:1,maximumFractionDigits:1}):'—';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function createLowerAnalysis({flightMetrics,operations,onSelectDrone=()=>{},onSelectPeer=null,onRefresh=()=>{}}={}) {
    let state=null,root=null,active=false,disposed=false,tab='operations',identity='',parts=null;
    let fleetKey='',resizeFrame=null,peerHandler=null,progressLabel=null,riskSummary=null,rangeBinding=null;
    const homes=new Map(),decorations=[],attributes=[];
    let snapshot={active:false,tab:'operations',time:null,identity:null,node:null,peer:null,fleet:[],operationStage:null};
    const api=Object.freeze({snapshot:()=>copy(snapshot)});
    globalThis.__UAV_LOWER_ANALYSIS_TEST__=api;
    const el=name=>root?.querySelector('[data-la="'+name+'"]');
    const byId=id=>document.getElementById(id);
    const eligible=manifest=>Boolean(manifest.region)&&manifest.adapter_id==='team-halfsec'&&
        Array.isArray(manifest.fleet)&&manifest.fleet.length>0;

    function move(node,parent,before=null,fallback=null) {
        if(!node||!parent)return;
        if(!homes.has(node)){
            let anchor=null;
            if(node.parentNode){anchor=document.createComment('lower analysis original position');node.before(anchor);}
            homes.set(node,{anchor,fallback});
        }
        if(before)parent.insertBefore(node,before);else if(node.parentNode!==parent)parent.append(node);
    }

    function mark(node,name,value='') {
        if(!node)return;
        attributes.push({node,name,value:node.getAttribute(name)});node.setAttribute(name,value);
    }

    function groupOperations(host) {
        const current=host.querySelector('.ops-current'),cards=current?[...current.querySelectorAll(':scope > .ops-card')]:[];
        if(cards.length<3)return;
        const selected=document.createElement('section');selected.className='la-selected-operation';
        selected.innerHTML='<h4>선택 기체 정보</h4>';
        const shared=document.createElement('section');shared.className='la-shared-operation';
        shared.innerHTML='<h4>별도 운용 현황</h4><div class="la-shared-operation-cards"></div>';
        current.append(selected,shared);decorations.push(selected,shared);
        move(cards[0],selected);move(cards[1],shared.lastElementChild);move(cards[2],shared.lastElementChild);
        mark(current,'data-lower-grouped','true');
        const label=cards[2].querySelector('.ops-label');
        if(label){progressLabel={node:label,text:label.textContent};label.textContent='편대 전체 · 수색 진행';}
    }

    function activate() {
        const operationsHost=byId('operationsPanel'),metricsHost=byId('flightMetricsPanel');
        const surface=operationsHost?.closest('.uav-replay'),map=surface?.querySelector('#mapPanel');
        const nextParts=flightMetrics?.getLowerAnalysisParts?.();
        if(!operationsHost||!metricsHost||!map?.closest('.main-column')||!nextParts?.radioView||!nextParts?.riskBasis)return false;
        parts=nextParts;
        root=document.createElement('section');root.id='lowerAnalysis';root.className='panel lower-analysis';
        root.setAttribute('aria-labelledby','lowerAnalysisHeading');
        root.innerHTML=`<header class="la-heading"><div><span class="la-eyebrow">현재 재생 비행의 상세 기록</span><h3 id="lowerAnalysisHeading">상세 분석</h3></div><div class="la-context"><span data-la="flight"></span><time data-la="time"></time></div></header>
            <div class="la-tabs" role="tablist" aria-label="현재 비행 상세 분석"><button type="button" id="lowerAnalysisOperationsTab" role="tab" aria-controls="lowerAnalysisOperations" aria-selected="true" data-lower-tab="operations">비행 운용</button><button type="button" id="lowerAnalysisRadioTab" role="tab" aria-controls="lowerAnalysisRadio" aria-selected="false" data-lower-tab="radio" tabindex="-1">통신 상세</button></div>
            <div class="la-fleet-heading"><span>공통 기체 현황 · 분석 대상 A 선택</span><small>상태색과 선택 테두리는 서로 다른 표시입니다.</small></div>
            <div id="lowerAnalysisFleet" class="la-fleet" role="group" aria-label="현재 비행 기체 현황과 분석 대상 선택"></div>
            <div id="lowerAnalysisOperations" class="la-tab-panel" role="tabpanel" aria-labelledby="lowerAnalysisOperationsTab" data-la="operations"><p class="la-operations-empty" data-la="operations-empty" hidden></p></div>
            <div id="lowerAnalysisRadio" class="la-tab-panel" role="tabpanel" aria-labelledby="lowerAnalysisRadioTab" data-la="radio" hidden></div>`;
        // Flow with the map, independently of the taller right-hand timeline.
        map.after(root);surface.classList.add('lower-analysis-active');
        root.addEventListener('click',click);root.addEventListener('keydown',keys);root.addEventListener('toggle',toggle,true);
        move(operationsHost,el('operations'));
        groupOperations(operationsHost);
        const body=operationsHost.querySelector('[data-ops="body"]');
        move(parts.riskBasis,body,body?.querySelector('[data-ops="chart-details"]'));
        const summary=parts.riskBasis.querySelector('summary');
        if(summary){riskSummary={node:summary,text:summary.textContent};summary.textContent='예측 판단 근거와 기록';}
        move(parts.radioView,el('radio'),null,metricsHost);

        const aSelect=parts.radioView.querySelector('#fmNode'),peer=parts.radioView.querySelector('#fmPeer');
        if(aSelect)mark(aSelect.closest('label'),'data-lower-native-a','true');
        const pairControls=parts.radioView.querySelector('.fm-pair-controls');
        if(pairControls){
            const a=document.createElement('span');a.className='la-current-a';a.dataset.la='current-a';
            pairControls.prepend(a);decorations.push(a);
            const nativeRange=byId('fmRange');
            if(nativeRange){
                const label=document.createElement('label');label.className='la-radio-range';
                label.innerHTML='통신 시간 범위<select id="lowerAnalysisRange" aria-label="통신 시간 범위"></select>';
                pairControls.append(label);decorations.push(label);
                rangeBinding={node:nativeRange,proxy:label.querySelector('select'),key:''};
                rangeBinding.proxy.onchange=()=>{
                    nativeRange.value=rangeBinding.proxy.value;
                    nativeRange.dispatchEvent(new Event('change',{bubbles:true}));
                };
                nativeRange.addEventListener('change',syncRange);syncRange();
            }
        }
        if(peer&&onSelectPeer){peerHandler={node:peer,handler:peer.onchange};peer.onchange=()=>{
            const id=peer.value;
            if(state&&id!==state.node&&(fields(state.manifest).fleet||[]).some(node=>node.id===id))onSelectPeer(id);
        };}
        const route=parts.radioView.querySelector('.fm-reach-cards > div:first-child');
        if(route){mark(route,'data-lower-route','true');move(route,parts.radioView,parts.radioView.querySelector('#fmRadioHost'));}
        const network=parts.radioView.querySelector('#fmReachNetwork')?.parentElement;
        if(network)mark(network,'data-lower-redundant','true');
        const nodeDetails=parts.nodeStates?.closest('details');
        if(nodeDetails)mark(nodeDetails,'data-lower-redundant','true');
        const reach=parts.radioView.querySelector('#fmReach');if(reach)mark(reach,'data-lower-old-reach','true');
        const groups=document.createElement('details');groups.className='la-group-evidence';
        groups.innerHTML='<summary>연결 그룹·고립 근거</summary><div></div>';
        el('radio').append(groups);decorations.push(groups);
        move(parts.groups,groups.lastElementChild);move(parts.colorRule,groups.lastElementChild);

        active=true;fleetKey='';applyTab(false);return true;
    }

    function resizeVisible() {
        if(resizeFrame||!active)return;
        resizeFrame=requestAnimationFrame(()=>{
            resizeFrame=null;if(!active)return;
            for(const graph of root.querySelectorAll('.js-plotly-plot')){
                if(graph.closest('[hidden]')||graph.getBoundingClientRect().width<1)continue;
                globalThis.Plotly?.Plots?.resize(graph);
            }
        });
    }

    function syncRange() {
        if(!rangeBinding)return;
        const {node,proxy}=rangeBinding;
        const options=[...node.options],key=options.map(option=>option.value+'|'+option.textContent).join('\n');
        if(key!==rangeBinding.key){
            rangeBinding.key=key;
            proxy.innerHTML=options.map(option=>'<option value="'+esc(option.value)+'">'+esc(option.textContent)+'</option>').join('');
        }
        // The original controller owns the only range state. This input simply
        // edits that same value and also mirrors changes made in the sidebar.
        proxy.value=node.value;proxy.disabled=node.disabled;
    }

    function applyTab(notify=true) {
        if(!active)return;
        flightMetrics.setLowerAnalysis?.({active:true,tab});
        el('operations').hidden=tab!=='operations';el('radio').hidden=tab!=='radio';
        parts.radioView.hidden=tab!=='radio';
        for(const button of root.querySelectorAll('[data-lower-tab]')){
            const selected=button.dataset.lowerTab===tab;
            button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;
        }
        root.dataset.tab=tab;flightMetrics.refresh?.();resizeVisible();
        if(notify)onRefresh();
    }

    function setTab(value,notify=true) {
        const next=value==='radio'?'radio':'operations';
        if(next===tab){if(active)applyTab(false);return;}
        tab=next;applyTab(notify);snapshot={...snapshot,tab};
    }

    function draw() {
        if(!state||!active)return;
        const manifest=fields(state.manifest),fleet=manifest.fleet||[];
        const frame=intervalAt(state.overview?.rf_frames||[],state.time);
        const comm=commAt({...state,manifest},frame,state.time,state.node,state.peer);
        const rows=fleet.map(item=>{
            const status=comm.nodes.find(node=>node.id===item.id),paint=aircraftPaint(comm,item.id);
            const role=operations?.getRole?.(item.id);
            return {id:item.id,label:status?.label||item.id,role:role?.label||(item.role==='search'?'수색':'중계'),
                duty:role?.duty||item.role,status:status?.status||'unknown',text:status?.text||'상태 확인 불가',
                detail:status?.detail||'',group:status?.group??null,
                color:operationRoleColor(role,status?.status,paint.color),selected:state.node===item.id};
        });
        const key=fleet.map(item=>item.id).join('|');
        const strip=byId('lowerAnalysisFleet');
        if(fleetKey!==key){fleetKey=key;strip.innerHTML=rows.map(row=>`<button type="button" class="la-drone" data-lower-drone="${esc(row.id)}"><span class="la-drone-name"><i aria-hidden="true"></i><b></b><em data-la-selected hidden>분석 A</em></span><span class="la-drone-role"></span><strong class="la-drone-status"></strong></button>`).join('');}
        for(const [index,row]of rows.entries()){
            const button=strip.children[index];
            button.dataset.status=row.status;button.dataset.selected=String(row.selected);button.style.setProperty('--la-state-color',row.color);
            button.setAttribute('aria-pressed',String(row.selected));button.title=[row.label,row.role,row.text,row.detail,row.group?'그룹 '+row.group:''].filter(Boolean).join(' · ');
            button.querySelector('b').textContent=row.label;button.querySelector('[data-la-selected]').hidden=!row.selected;
            button.querySelector('.la-drone-role').textContent=row.role;button.querySelector('.la-drone-status').textContent=row.text;
        }
        const selected=rows.find(row=>row.id===state.node),read=operations?.getReadout?.(state.time,state.node);
        const empty=el('operations-empty'),nominal=manifest.mode==='nominal';
        empty.hidden=!nominal;
        if(nominal)empty.textContent='기본 대형 비행에는 예측·고도 운용이 적용되지 않습니다. 현재 비행의 별도 운용 기록이 없습니다.';
        syncRange();
        el('flight').textContent=mapName(manifest)+' · '+(manifest.mode==='nominal'?'기본 대형 비행':'현재 적용 비행');
        el('time').textContent=number(state.time)+'초';
        const currentA=el('current-a');if(currentA)currentA.textContent='분석 A · '+(selected?[selected.label,selected.role].join(' · '):'선택 없음');
        const peer=parts.radioView.querySelector('#fmPeer');
        if(peer){peer.disabled=fleet.length<2;peer.setAttribute('aria-label','통신 상세의 상대 드론 B');}
        if(!state.peer||state.peer===state.node||!fleet.some(node=>node.id===state.peer)){
            const message=parts.radioView.querySelector('.flight-radio-message');
            if(message)message.textContent=fleet.length<2?'이 비행에는 상대 기체가 없어 쌍별 통신을 분석할 수 없습니다.':
                '공통 기체 줄에서 분석 A를 고르고, 통신 상세에서 서로 다른 상대 B를 선택하세요.';
        }
        snapshot={active:true,tab,time:state.time,identity:{run_id:manifest.run_id||state.runId,
            revision:manifest.bundle_revision||manifest.revision||state.revision},node:state.node,peer:state.peer,
            fleet:rows,operationStage:read?.stage?{...read.stage}:null};
    }

    function click(event) {
        const button=event.target.closest('button');if(!button||!root?.contains(button))return;
        if(button.dataset.lowerTab){setTab(button.dataset.lowerTab);return;}
        const id=button.dataset.lowerDrone;
        if(id&&snapshot.fleet.some(row=>row.id===id))onSelectDrone(id);
    }
    function keys(event) {
        const button=event.target.closest('[data-lower-tab]');if(!button)return;
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const next=event.key==='Home'?'operations':event.key==='End'?'radio':tab==='operations'?'radio':'operations';
        setTab(next);root.querySelector('[data-lower-tab="'+next+'"]').focus();
    }
    function toggle(){resizeVisible();}
    function normalize(){if(active)setTab('operations');}
    document.addEventListener('uav-lower-normalize',normalize);

    function deactivate() {
        if(!active&&!root)return;
        flightMetrics?.setLowerAnalysis?.({active:false,tab:'operations'});
        if(resizeFrame)cancelAnimationFrame(resizeFrame);resizeFrame=null;
        if(peerHandler){peerHandler.node.onchange=peerHandler.handler;peerHandler=null;}
        if(rangeBinding){rangeBinding.node.removeEventListener('change',syncRange);rangeBinding=null;}
        if(progressLabel){progressLabel.node.textContent=progressLabel.text;progressLabel=null;}
        if(riskSummary){riskSummary.node.textContent=riskSummary.text;riskSummary=null;}
        for(const [node,{anchor,fallback}]of [...homes].reverse()){
            if(anchor?.parentNode)anchor.after(node);else if(fallback)fallback.append(node);else node.remove();
            anchor?.remove();
        }
        homes.clear();
        for(const {node,name,value}of attributes.splice(0).reverse())if(value===null)node.removeAttribute(name);else node.setAttribute(name,value);
        for(const node of decorations.splice(0))node.remove();
        root?.closest('.uav-replay')?.classList.remove('lower-analysis-active');
        root?.removeEventListener('click',click);root?.removeEventListener('keydown',keys);root?.removeEventListener('toggle',toggle,true);
        root?.remove();root=null;parts=null;active=false;fleetKey='';
        snapshot={active:false,tab:'operations',time:null,identity:null,node:null,peer:null,fleet:[],operationStage:null};
    }

    return {
        update(next){
            if(disposed)return;state=next;
            const manifest=fields(state?.manifest);
            if(!state||!eligible(manifest)){deactivate();identity='';tab='operations';return;}
            const pin=[manifest.run_id,manifest.bundle_revision||manifest.revision,manifest.mode].join('|');
            if(pin!==identity){identity=pin;tab='operations';if(active)applyTab(false);}
            if(!active&&!activate())return;
            // The reused controller may normalise its own old navigation while
            // updating. The independent lower tab owns this panel's visibility.
            el('operations').hidden=tab!=='operations';el('radio').hidden=tab!=='radio';parts.radioView.hidden=tab!=='radio';
            draw();
        },
        refresh(){if(!disposed){if(!active&&state)this.update(state);else draw();}},
        setTab,
        reset(){state=null;identity='';tab='operations';deactivate();},
        dispose(){if(disposed)return;state=null;identity='';deactivate();disposed=true;
            document.removeEventListener('uav-lower-normalize',normalize);
            if(globalThis.__UAV_LOWER_ANALYSIS_TEST__===api)delete globalThis.__UAV_LOWER_ANALYSIS_TEST__;},
    };
}
