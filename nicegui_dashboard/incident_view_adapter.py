"""Connect the single-aircraft camera to the existing independent incident clock."""


def incident_view_controls(code: str) -> str:
    hooks = {
        "const Plot=window.Plotly;":
            "const Plot=window.Plotly;\n    const incidentDroneView=createIncidentDroneView();",
        "globalThis.__UAV_PRESENTATION__?.resetIncident();":
            "globalThis.__UAV_PRESENTATION__?.resetIncident();\n        incidentDroneView.clear();",
        "c.initialized=true;renderCurrent();":
            "c.initialized=true;incidentDroneView.setContext(c);renderCurrent();",
        "await Promise.all([updateIncidentMap(Plot,mapView,t),c.radio.setTime(t)]);":
            "await Promise.all([updateIncidentMap(Plot,mapView,t),c.radio.setTime(t)]);"
            "if(ctx===c)await retainIncidentMovements(Plot,c,t,positionAt);",
        "globalThis.__UAV_PRESENTATION__?.updateIncident({context:mapView,replayContext:c,time:t});":
            "globalThis.__UAV_PRESENTATION__?.updateIncident({context:mapView,replayContext:c,time:t});"
            "incidentDroneView.update(c,t);",
    }
    for marker, replacement in hooks.items():
        if code.count(marker) != 1:
            raise ValueError("사건 드론 시점을 연결할 재생 경계가 변경되었습니다: " + marker)
        code = code.replace(marker, replacement)
    # The old 0.5-second receipt observation is still useful evidence, but it
    # is not the newly verified command-dependent execution displayed in purple.
    code = code.replace("['moved','개입 뒤 실제 이동']", "['moved','보정 실행 이동']")
    code = code.replace("label:'개입 뒤 이동 확인'", "label:'수신 뒤 위치 확인'")
    code = code.replace("+'의 실제 변위 기록'", "+'의 수신 뒤 관측 위치'")
    code = code.replace("+' 실제 변위 '", "+' 수신 뒤 관측 변위 '")
    return ("import {createIncidentDroneView} from './incident_drone_view.js';\n"
            "import {retainIncidentMovements} from './incident_movement_lifetime.js';\n" + code)
