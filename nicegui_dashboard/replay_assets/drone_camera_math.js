// Camera presentation only. World coordinates remain east/north/height metres.
// No research positions, RF values, event times or playback clocks are modified.
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const TAU = 2 * Math.PI;
const NORTH = Math.PI / 2;
const wrap = value => ((value + Math.PI) % TAU + TAU) % TAU - Math.PI;
const histories = new WeakMap();

function historicalDirections(positions) {
    let cached = histories.get(positions);
    if (cached) return cached;
    const rows = positions.filter(row => finite(row?.sample_time_s))
        .map((row, order) => ({row, order}))
        .sort((a, b) => a.row.sample_time_s - b.row.sample_time_s || a.order - b.order)
        .map(item => item.row);
    const steps = rows.slice(1).map((row, i) => row.sample_time_s - rows[i].sample_time_s)
        .filter(step => step > 0).slice(0, 100).sort((a, b) => a - b);
    const gapLimit = Math.max(2, 3 * (steps[Math.floor(steps.length / 2)] || .5));
    const previous = new Map(), lastDirection = new Map(), byId = new Map();
    for (const row of rows) {
        const present = new Set();
        for (const node of row.uavs || []) {
            if (typeof node.id !== 'string' || !finite(node.x) || !finite(node.y)) continue;
            present.add(node.id);
            const before = previous.get(node.id), dt = before ? row.sample_time_s - before.time : 0;
            const distance = before ? Math.hypot(node.x - before.x, node.y - before.y) : 0;
            let movement = false;
            // Do not infer a flight direction across a missing/unobserved interval.
            if (before && dt > 0 && dt <= gapLimit && distance >= .08) {
                lastDirection.set(node.id, {yaw:Math.atan2(node.y-before.y,node.x-before.x), sourceTime:row.sample_time_s});
                movement = true;
            }
            const known = lastDirection.get(node.id);
            const list = byId.get(node.id) || [];
            list.push({time:row.sample_time_s, yaw:known?.yaw ?? NORTH,
                sourceTime:known?.sourceTime ?? null, valid:Boolean(known), held:Boolean(known) && !movement});
            byId.set(node.id, list);
            previous.set(node.id, {x:node.x,y:node.y,time:row.sample_time_s});
        }
        for (const id of previous.keys()) if (!present.has(id)) previous.delete(id);
    }
    cached = {byId, gapLimit}; histories.set(positions, cached); return cached;
}

/** Deterministic current/past-only movement direction, including after rewind. */
export function headingAt(positions, id, time) {
    if (!Array.isArray(positions) || !finite(time))
        return {yaw:NORTH,valid:false,basis:'default',sourceTime:null,sampleTime:null,held:false};
    const rows = historicalDirections(positions).byId.get(id) || [];
    let low=0,high=rows.length;
    while (low<high) {const middle=(low+high)>>>1;if(rows[middle].time<=time+1e-8)low=middle+1;else high=middle;}
    const row=rows[low-1];
    return row ? {yaw:row.yaw,valid:row.valid,basis:row.valid?'movement':'default',
        sourceTime:row.sourceTime,sampleTime:row.time,held:row.held} :
        {yaw:NORTH,valid:false,basis:'default',sourceTime:null,sampleTime:null,held:false};
}

export function defaultCameraSettings(scene={}) {
    const bounds=scene.bounds;
    const span=Array.isArray(bounds)&&bounds.length>=4&&bounds.every(finite)
        ? Math.max(bounds[2]-bounds[0],bounds[3]-bounds[1]) : 500;
    const distance=clamp(span*.085,30,60);
    return {distance,pitch:.37,lookAhead:clamp(distance*.28,8,18),fovY:Math.PI*52/180,
        near:.25,far:Math.max(1200,span*3),yawRate:Math.PI*.55,yawResponse:.22};
}

export function createCameraState(settings={}) {
    const defaults=defaultCameraSettings();
    return {...defaults,...settings,distance:clamp(settings.distance??defaults.distance,5,220),
        pitch:clamp(settings.pitch??defaults.pitch,.10,1.18),lookAhead:clamp(settings.lookAhead??defaults.lookAhead,0,80),
        yawOffset:0,panOffset:[0,0,0],id:null,time:null,lastNow:null,headingYaw:null};
}

/** User camera adjustments persist; no automatic zoom is applied by updateCamera. */
export function adjustCamera(state,{yawDelta=0,pitchDelta=0,zoomFactor=1,panDelta=null}={}) {
    if (finite(yawDelta)) state.yawOffset=wrap(state.yawOffset+yawDelta);
    if (finite(pitchDelta)) state.pitch=clamp(state.pitch+pitchDelta,.10,1.18);
    if (finite(zoomFactor)&&zoomFactor>0) state.distance=clamp(state.distance*zoomFactor,5,220);
    if (Array.isArray(panDelta)&&panDelta.length===3&&panDelta.every(finite))
        state.panOffset=state.panOffset.map((value,i)=>value+panDelta[i]);
    return state;
}

/** Keep user distance, height angle and look-ahead while restoring rear alignment. */
export function resetFollow(state) {
    state.yawOffset=0;state.panOffset=[0,0,0];state.headingYaw=null;state.lastNow=null;
    return state;
}

/** now is a monotonic browser time in milliseconds (performance.now()). */
export function updateCamera(state,{positions,id,time,position,now=0,snap=false}={}) {
    if (!position || ![position.x,position.y,position.z,time].every(finite)) return null;
    const heading=headingAt(positions,id,time);
    const changed=state.id!==id;
    const jumped=finite(state.time)&&(time<state.time-1e-8 || Math.abs(time-state.time)>1.5);
    const targetYaw=heading.yaw;
    if (changed) {state.yawOffset=0;state.panOffset=[0,0,0];}
    if (snap||changed||jumped||!finite(state.headingYaw)) state.headingYaw=targetYaw;
    else {
        const dt=finite(state.lastNow)&&finite(now)?clamp((now-state.lastNow)/1000,0,.25):0;
        if(dt>0){
            const delta=wrap(targetYaw-state.headingYaw);
            const response=1-Math.exp(-dt/Math.max(.01,state.yawResponse));
            state.headingYaw=wrap(state.headingYaw+clamp(delta*response,-state.yawRate*dt,state.yawRate*dt));
        }
    }
    state.id=id;state.time=time;state.lastNow=now;
    const yaw=state.headingYaw+state.yawOffset,forward=[Math.cos(yaw),Math.sin(yaw),0];
    const pan=state.panOffset;
    const target=[position.x+forward[0]*state.lookAhead+pan[0],
        position.y+forward[1]*state.lookAhead+pan[1],position.z+2+pan[2]];
    const eye=[position.x-forward[0]*state.distance+pan[0],
        position.y-forward[1]*state.distance+pan[1],position.z+state.distance*Math.tan(state.pitch)+pan[2]];
    return {eye,target,up:[0,0,1],heading,yaw,distance:state.distance,pitch:state.pitch,
        lookAhead:state.lookAhead,id,time,reset:changed||jumped||snap};
}

const vector=value=>Array.isArray(value)||ArrayBuffer.isView(value)?Array.from(value):[value.x,value.y,value.z];
const subtract=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a.reduce((sum,v,i)=>sum+v*b[i],0);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const normalized=a=>{const length=Math.hypot(...a);return length>1e-10?a.map(v=>v/length):null;};

/** Column-major matrices, directly usable with WebGL uniformMatrix4fv. */
export function perspective(fovY,aspect,near=.25,far=2000) {
    if (![fovY,aspect,near,far].every(finite)||fovY<=0||fovY>=Math.PI||aspect<=0||near<=0||far<=near)
        throw new RangeError('Invalid perspective camera');
    const f=1/Math.tan(fovY/2),range=1/(near-far);
    return new Float32Array([f/aspect,0,0,0,0,f,0,0,0,0,(far+near)*range,-1,0,0,2*far*near*range,0]);
}

export function lookAt(eyeValue,targetValue,upValue=[0,0,1]) {
    const eye=vector(eyeValue),target=vector(targetValue),up=vector(upValue);
    const z=normalized(subtract(eye,target));
    if(!z)throw new RangeError('Camera eye and target coincide');
    let x=normalized(cross(up,z));
    if(!x)x=normalized(cross(Math.abs(z[2])<.99?[0,0,1]:[0,1,0],z));
    const y=cross(z,x);
    return new Float32Array([x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,-dot(x,eye),-dot(y,eye),-dot(z,eye),1]);
}

export function multiplyMatrices(a,b) {
    const result=new Float32Array(16);
    for(let col=0;col<4;col++)for(let row=0;row<4;row++)
        for(let k=0;k<4;k++)result[col*4+row]+=a[k*4+row]*b[col*4+k];
    return result;
}

export function cameraMatrix(pose,aspect,{near=.25,far=2000,fovY=Math.PI*52/180}={}) {
    return multiplyMatrices(perspective(fovY,aspect,near,far),lookAt(pose.eye,pose.target,pose.up));
}

/** Screen pixels are top-left based, including an optional viewport x/y offset. */
export function projectPoint(pointValue,matrix,viewport) {
    const p=vector(pointValue),v=[p[0],p[1],p[2],1];
    const q=Array.from({length:4},(_,row)=>matrix[row]*v[0]+matrix[row+4]*v[1]+matrix[row+8]*v[2]+matrix[row+12]);
    let x=0,y=0,width,height;
    if(Array.isArray(viewport)){
        if(viewport.length===2)[width,height]=viewport;else[x,y,width,height]=viewport;
    }else({x=0,y=0,width,height}=viewport);
    const valid=q.every(finite)&&Math.abs(q[3])>1e-10;
    const ndc=valid?q.slice(0,3).map(value=>value/q[3]):[NaN,NaN,NaN];
    return {x:x+(ndc[0]+1)*width/2,y:y+(1-ndc[1])*height/2,depth:ndc[2],w:q[3],
        visible:valid&&q[3]>0&&ndc.every(value=>value>=-1&&value<=1)};
}
