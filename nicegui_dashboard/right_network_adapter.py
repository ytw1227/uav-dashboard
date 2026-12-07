"""Keep the reused replay component safe when its obsolete detail UI is removed."""


def _once(code, old, new):
    if code.count(old) != 1:
        raise ValueError('오른쪽 전체 통신 연결 경계가 변경되었습니다: ' + old)
    return code.replace(old, new)


def controller_controls(code):
    changes = {
        "function renderInspector(a){": "function renderInspector(a){if(!$('nodeDetail'))return;",
        "function renderActionDetail(a){": "function renderActionDetail(a){if(!$('actionDetail'))return;",
        "$('detailTime').textContent=": "if($('detailTime'))$('detailTime').textContent=",
        "  $(id).innerHTML = '';": "  if($(id))$(id).innerHTML = '';",
        " $('controlTraceBlock').classList.add('hidden');": " $('controlTraceBlock')?.classList.add('hidden');",
        "for(const id of ['nodeSelect','peerSelect'])$(id).onchange=":
            "for(const id of ['nodeSelect','peerSelect'])if($(id))$(id).onchange=",
        "function syncSelectionControls(){const fleet=S.manifest?.fleet||[];":
            "function syncSelectionControls(){const fleet=S.manifest?.fleet||[];"
            "if(!$('nodeSelect')||!$('peerSelect')){"
            "if(S.peer===S.node||!fleet.some(n=>n.id===S.peer))S.peer=fleet.find(n=>n.id!==S.node)?.id;return;}",
    }
    for old, new in changes.items():
        code = _once(code, old, new)
    return code


def flight_metrics_controls(code):
    changes = {
        "if(div._fullLayout&&div.getBoundingClientRect()": "if(div?._fullLayout&&div.getBoundingClientRect()",
        "el('fmRadioView').hidden=view!=='radio';": "if(el('fmRadioView'))el('fmRadioView').hidden=view!=='radio';",
        "function setView(value){": "function setView(value){if(value==='radio'&&!el('fmRadioTab'))value='fleet';",
        "function updatePair(){": "function updatePair(){if(!el('fmNode')||!el('fmPeer'))return;",
        "function pairAndFleet(comm){": "function pairAndFleet(comm){if(!el('fmNodeStates'))return;",
        "function riskPanel(comm,decision,used){": "function riskPanel(comm,decision,used){if(!el('fmForecast'))return;",
        "el('fmPairs').textContent=": "if(el('fmPairs'))el('fmPairs').textContent=",
        "if(used&&el('fmRiskBasis').open)": "if(used&&el('fmRiskBasis')?.open)",
        "el('fmRadioView').hidden=true;": "if(el('fmRadioView'))el('fmRadioView').hidden=true;",
        "Plot.purge(el('fmForecastPlot'))": "if(el('fmForecastPlot'))Plot.purge(el('fmForecastPlot'))",
        "host.querySelector('.fm-heading h3').textContent=isEvaluation?'예측 성능과 사건별 결과':'통신 상태와 판단 흐름';":
            "host.querySelector('.fm-heading h3').textContent=isEvaluation?'별도 기준 비행 평가':"
            "host.dataset.rightNetwork==='true'?'전체 통신':'통신 상태와 판단 흐름';",
        "host.querySelector('.fm-heading p').textContent=isEvaluation?'기존 보고서 평가 함수로 계산한 기준 비행의 결과입니다.':'전체 통신의 변화부터 살펴보고, 필요한 드론 쌍의 신호를 확인하세요.';":
            "host.querySelector('.fm-heading p').textContent=isEvaluation?'기존 보고서 평가 함수로 계산한 별도 기준 비행의 완료 평가입니다.':"
            "host.dataset.rightNetwork==='true'?'수색망 기준 · 현재 재생 시각의 연결 상태와 통신 여유입니다.':"
            "'전체 통신의 변화부터 살펴보고, 필요한 드론 쌍의 신호를 확인하세요.';",
    }
    for old, new in changes.items():
        code = _once(code, old, new)
    # Each has multiple lifecycle sites, all using the same optional subview.
    code = code.replace("el('fmRadioTab').setAttribute", "el('fmRadioTab')?.setAttribute")
    code = code.replace("el('fmRadioHost').replaceChildren()", "el('fmRadioHost')?.replaceChildren()")
    # The user retired the independent reference-flight presentation globally.
    # Its stored research data and server routes remain intact; no hidden copy
    # of the former view or another link to it is created in the dashboard.
    code = _once(code, '<button id="fmEvaluationTab" role="tab" aria-selected="false">예측 성능 평가</button>', '')
    code = _once(code, '<div id="fmEvaluationView" role="tabpanel" hidden></div>', '')
    code = _once(code, "el('fmEvaluationTab').onclick=()=>setView('evaluation');", '')
    code = _once(code, "el('fmEvaluationView').hidden=!isEvaluation;",
                 "if(el('fmEvaluationView'))el('fmEvaluationView').hidden=!isEvaluation;")
    code = code.replace("el('fmEvaluationTab').setAttribute", "el('fmEvaluationTab')?.setAttribute")
    code = code.replace("el('fmEvaluationView').replaceChildren()", "el('fmEvaluationView')?.replaceChildren()")
    code = _once(code, "function setView(value){", "function setView(value){if(value==='evaluation')value='fleet';")
    return lower_analysis_controls(code)


def lower_analysis_controls(code):
    """Reuse the original analytic instances after their DOM is moved below the map.

    The right-hand fleet view always keeps its own clock and graphs. Pair radio
    and the decision evidence are independent subviews, with no second controller
    or second playback timer. Cached DOM references retain the original listeners.
    """
    code = _once(code, " const el=id=>host.querySelector('#'+id);",
                 " const parts=new Map(Array.from(host.querySelectorAll('[id]'),node=>[node.id,node]));\n"
                 " const el=id=>parts.get(id)||host.querySelector('#'+id);\n"
                 " let lowerMode={active:false,tab:'operations'};\n"
                 " function radioState(comm){if(!radio)radio=createFlightRadio(el('fmRadioHost'),{Plot,seek,fetchObservations});"
                 "radio.setState({...state,route:comm.route,window:windowRange()});}\n")
    code = _once(code, "timeline();updatePair();",
                 "timeline();updatePair();\n if(lowerMode.active){pairAndFleet(comm);"
                 "if(lowerMode.tab==='radio'&&!el('fmRadioView').hidden)radioState(comm);}\n")
    code = _once(code, "if(used&&el('fmRiskBasis')?.open)",
                 "if(used&&el('fmRiskBasis')?.open&&(!lowerMode.active||lowerMode.tab==='operations'))")
    code = _once(code, "function setView(value){",
                 "function setView(value){if(lowerMode.active){"
                 "if(value==='evaluation')host.dispatchEvent(new CustomEvent('uav-lower-normalize',{bubbles:true}));"
                 "value='fleet';}")
    code = _once(code, "return {setState(s){",
                 "return {getLowerAnalysisParts(){return {radioView:el('fmRadioView'),riskBasis:el('fmRiskBasis'),"
                 "nodeStates:el('fmNodeStates'),groups:el('fmGroups'),colorRule};},"
                 "setLowerAnalysis(next){const tab=next?.tab==='radio'?'radio':'operations';"
                 "const changed=lowerMode.active!==!!next?.active||lowerMode.tab!==tab;"
                 "lowerMode={active:!!next?.active,tab};"
                 "if(lowerMode.active)view='fleet';if(changed&&state){viewVisibility();draw(true);}},setState(s){")
    code = _once(code, "reset(){state=null;",
                 "reset(){state=null;lowerMode={active:false,tab:'operations'};")
    # A pending Plotly operation may outlive a flight switch. Clear the former
    # flight's readouts immediately and reveal the chart only after its existing
    # run/revision/time guard confirms the new draw has completed.
    code = _once(code, "setState(s){state=s;const key=s.runId+':'+s.revision;",
                 "setState(s){const key=s.runId+':'+s.revision;"
                 "if(key!==runKey){for(const id of ['fmMargin','fmNetwork','fmMetricValue'])el(id).textContent='—';"
                 "el('fmGraphTime').textContent='';el('fmPlot').style.visibility='hidden';"
                 "delete host.dataset.metricRunId;delete host.dataset.metricRevision;delete host.dataset.metricTime;"
                 "delete host.dataset.chartRunId;delete host.dataset.chartRevision;delete host.dataset.chartTime;}state=s;")
    code = _once(code, "timeline();updatePair();",
                 "host.dataset.metricRunId=String(state.runId);host.dataset.metricRevision=String(state.revision);"
                 "host.dataset.metricTime=String(state.time);timeline();updatePair();")
    marker = "if(!state||drawRun!==runKey||state.time!==snap.time||view!=='fleet')return;"
    code = _once(code, marker, marker+
                 "host.dataset.chartRunId=String(state.runId);host.dataset.chartRevision=String(state.revision);"
                 "host.dataset.chartTime=String(state.time);el('fmPlot').style.visibility='';")
    # These labels describe the removed independent evaluation, not the current
    # flight's live record. No data or evaluation function is removed here.
    code = code.replace('선행 탐지율은 「예측 성능 평가」 탭의 별도 기준 비행에서 확인할 수 있습니다.',
                        '단절 가능성은 미래 위험의 추정이고, 누적 선행 탐지율은 현재 비행에서 평가가 확정된 단절의 탐지 실적입니다.')
    code = code.replace('<summary>현재 재생과 예측 평가의 차이</summary>',
                        '<summary>현재 비행 지표 읽기</summary>')
    code = code.replace("el('fmRecall').textContent=recordedForecast?.forecast_evaluation?.reason||'별도 기준 비행에서 평가합니다.';",
                        "el('fmRecall').textContent='현재 선택한 비행의 판단 기록입니다.';")
    return code
