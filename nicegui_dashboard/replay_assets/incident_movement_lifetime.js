// Display only execution legs attributed by the observation-only native probe.
// Position differences after a command are not evidence of correction execution.
const finite=Number.isFinite;
const source='native_execution_counterfactual';
const epsilon=1e-6,maximumSampleGap=.100001;
const distance=(a,b)=>Math.hypot(b.x-a.x,b.y-a.y,b.z-a.z);
const validPoint=p=>p&&[p.time_s,p.x,p.y,p.z].every(finite);

function inIncident(event,time){
 if(!event||!finite(time)||!finite(event.start_s)||time<event.start_s)return false;
 const ends=[event.end_s,event.recovery_s].filter(finite);
 if(!ends.length)return false;
 const end=Math.min(...ends),right=finite(event.window?.[1])?event.window[1]:end;
 return time<=right;
}

/** Each path consists solely of contiguous, already available recorded samples. */
export function observedIncidentMovementSegments(event,time,droneId=null){
 if(!inIncident(event,time))return [];
 const end=Math.min(...[event.end_s,event.recovery_s].filter(finite)),observed=[],seen=new Set();
 for(const segment of event.executed_movements||[]){
  if(segment?.source!==source||typeof segment.id!=='string'||!segment.id||seen.has(segment.id)||typeof segment.drone_id!=='string'||
   droneId!==null&&segment.drone_id!==droneId||
   ![segment.command_s,segment.received_s,segment.start_s].every(finite)||
   segment.command_s<event.start_s||segment.command_s>=end||
   segment.received_s<segment.command_s-epsilon||segment.start_s<segment.received_s-epsilon||
   segment.start_s>time||!Array.isArray(segment.points)||
   segment.end_s!=null&&(!finite(segment.end_s)||segment.end_s<segment.start_s))continue;
  const paths=[];let path=[];
  const finish=()=>{if(path.length>1&&path.some(p=>distance(path[0],p)>epsilon))paths.push(path);path=[];};
  for(const point of segment.points){
   if(!validPoint(point)||point.time_s<segment.start_s-epsilon||
    finite(segment.end_s)&&point.time_s>segment.end_s+epsilon){finish();continue;}
   if(point.time_s>time+epsilon){finish();break;}
   const prior=path.at(-1),gap=prior?point.time_s-prior.time_s:0;
   if(prior&&(gap<=0||gap>maximumSampleGap))finish();
   path.push(point);
  }
  finish();if(paths.length){seen.add(segment.id);observed.push({segment,paths});}
 }
 return observed;
}

export function retainedIncidentMovements(event,time,droneId=null){
 return observedIncidentMovementSegments(event,time,droneId).map(item=>item.segment);
}

export function incidentMovementSummary(event,time,droneId=null){
 const observed=observedIncidentMovementSegments(event,time,droneId);
 let length=0;const points=[];
 for(const {segment,paths} of observed)for(const path of paths){
  path.forEach(p=>points.push({segment_id:segment.id,drone_id:segment.drone_id,...p}));
  for(let i=1;i<path.length;i++)length+=distance(path[i-1],path[i]);
 }
 return {droneIds:[...new Set(observed.map(item=>item.segment.drone_id))],
  segmentCount:observed.length,distanceM:length,points};
}

export function incidentMovementLayer(context,time,_positionAt,options={}){
 const rows={x:[],y:[],z:[],customdata:[]};
 const line=(from,to,id)=>{
  for(const p of [from,to]){rows.x.push(p.x);rows.y.push(p.y);rows.z.push(p.z);rows.customdata.push(id);}
  for(const key of Object.keys(rows))rows[key].push(null);
 };
 for(const {segment,paths} of observedIncidentMovementSegments(context?.event,time,options.droneId??null)){
  let length=0;
  for(const path of paths)for(let i=1;i<path.length;i++){
   line(path[i-1],path[i],segment.drone_id);length+=distance(path[i-1],path[i]);
  }
  const path=paths.at(-1),to=path.at(-1);
  // A small direction marker decorates only a completed execution leg. Its
  // wings are not additional visited coordinates or a requested displacement.
  if(!finite(segment.end_s)||time+epsilon<segment.end_s||Math.abs(to.time_s-segment.end_s)>epsilon)continue;
  const from=path.slice(0,-1).findLast(p=>Math.hypot(to.x-p.x,to.y-p.y)>.01);
  if(!from)continue;
  const dx=to.x-from.x,dy=to.y-from.y,scale=Math.min(length*.08,.35)/Math.hypot(dx,dy);
  for(const side of [-.5,.5])line(to,
   {x:to.x-scale*(dx+side*dy),y:to.y-scale*(dy-side*dx),z:to.z},segment.drone_id);
 }
 return rows;
}

/** Focused camera shows this aircraft's execution, never another relay's trace. */
export function focusedIncidentMovementLayers(context,time,layers,droneId){
 const template=(layers||[]).find(trace=>trace.meta?.role==='actualTrack')||
  {meta:{role:'actualTrack'},line:{color:'#b68cff',width:8,dash:'solid'},visible:true};
 return [...(layers||[]).filter(trace=>trace.meta?.role!=='actualTrack'),
  {...template,...incidentMovementLayer(context,time,null,{droneId})}];
}

export async function retainIncidentMovements(Plot,context,time,positionAt){
 const map=context?.map;
 if(Number.isFinite(context?.t)&&context.t!==time)return;
 if(!map?.isConnected||map.__visualDisposed||!map._fullLayout)return;
 const index=map.data?.findIndex(trace=>trace.meta?.role==='actualTrack');
 if(!(index>=0))return;
 const rows=incidentMovementLayer(context,time,positionAt);
 await Plot.restyle(map,Object.fromEntries(Object.entries(rows).map(([key,value])=>[key,[value]])),[index]);
}
