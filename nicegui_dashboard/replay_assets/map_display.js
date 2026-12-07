import {UavMapRenderer as PlotlyMap, visualMapConfig} from './main_plotly.js';
import {MapRenderer} from './render.js';
import {commAt} from './comm_state.js';
import {DroneViews} from './drone_views.js';

export {visualMapConfig};

function supportsWebGL() {
    const canvas = document.createElement('canvas');
    try {
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return false;
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return true;
    } catch {
        return false;
    }
}

function showNotice(before, id, message) {
    const note = document.createElement('p');
    note.id = id;
    note.className = 'replay-graphics-note';
    note.setAttribute('role', 'note');
    note.textContent = message;
    before.before(note);
}

class CanvasMap extends MapRenderer {
    constructor(canvas, onSelect) {
        super(canvas, onSelect);
        this.wrap = canvas.parentElement;
        canvas.closest('.uav-replay').dataset.graphics = 'canvas';
        showNotice(this.wrap, 'simpleMapNotice', '간이 지도 · 이 브라우저에서는 WebGL을 사용할 수 없어 저장된 기체 위치와 링크를 Canvas로 표시합니다. 3D 정밀 지도를 보려면 그래픽 가속을 지원하는 브라우저에서 다시 여세요.');
        showNotice(document.getElementById('incidentMapHost'), 'simpleIncidentNotice', '사건 3D 지도는 WebGL이 필요합니다. 사건 단계를 눌러 해당 시각의 연결 상태와 아래의 양방향 신호 그래프를 계속 확인할 수 있습니다.');
    }

    update(data) {
        data.communication = commAt(data.run, data.frame, data.time, data.selectedNode, data.selectedPeer);
        super.update(data);
        this.canvas.setAttribute('aria-label', `간이 지도 · 기체 ${this.hit.length}대 · ${data.time}초`);
        // The evidence panel is attached by the controller after update returns.
        queueMicrotask(() => {
            if (this.data === data && this.canvas.isConnected) {
                document.dispatchEvent(new CustomEvent('uav-map-frame', {detail: {data, renderedTime: data.time}}));
            }
        });
    }
}

class PilotMap extends PlotlyMap {
    constructor(canvas,onSelect) {
        super(canvas,onSelect);
        this.pilotViews=new DroneViews(this,onSelect);
    }
    update(data) {
        super.update(data);
        this.pilotViews.update(data);
    }
    request() {
        if(this.pilotViews?.active&&this.ready&&this.spec) {
            this.dirty=false;
            this.pilotViews.update(this.data);
            return;
        }
        super.request();
    }
    async render() {
        if(this.pilotViews?.active&&this.ready&&this.spec) {
            this.dirty=false;
            this.pilotViews.update(this.data);
            return;
        }
        // A paused flight does not produce another playback tick when a new
        // region's asynchronous building mesh finishes loading. Wake its drone
        // view at that boundary so the former scene cannot remain on screen.
        await super.render();
        if(this.pilotViews?.active&&this.ready&&this.spec)
            this.pilotViews.update(this.data);
    }
    setViewMode(mode) {
        if(this.pilotViews?.active)this.pilotViews.setActive(false);
        super.setViewMode(mode);
    }
    reset() {
        if(this.pilotViews?.active)this.pilotViews.setActive(false);
        super.reset();
    }
}

export const UavMapRenderer = supportsWebGL() ? PilotMap : CanvasMap;
