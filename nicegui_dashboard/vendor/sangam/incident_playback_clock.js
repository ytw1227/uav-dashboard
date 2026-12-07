// Presentation time is continuous; research evidence stays on completed RF ticks.
export function incidentRecordTime(time,step=.5){
    return Math.floor((time+1e-9)/step)*step;
}

export function createIncidentPlaybackClock({time,min,max,step=.5,rate=1,onFrame,onEnd,
    now=()=>performance.now(),request=callback=>requestAnimationFrame(callback),cancel=id=>cancelAnimationFrame(id)}){
    let cursor=Math.max(min,Math.min(max,time)),speed=rate,last=null,frame=null,running=false,suspended=false;
    const emit=stamp=>onFrame(cursor,Math.max(min,Math.min(max,incidentRecordTime(cursor,step))),stamp);
    function advance(stamp){
        if(last!==null&&!suspended)cursor=Math.min(max,cursor+Math.max(0,stamp-last)/1000*speed);
        last=stamp;
    }
    function stop(){running=false;if(frame!==null)cancel(frame);frame=null;last=null;}
    function tick(stamp){
        frame=null;if(!running)return;
        advance(stamp);
        if(!suspended)emit(stamp);
        if(cursor>=max){stop();onEnd?.();return;}
        if(running)frame=request(tick);
    }
    return {
        start(){if(running)return;running=true;last=now();frame=request(tick);},
        stop,
        seek(value){cursor=Math.max(min,Math.min(max,value));last=running?now():null;},
        setRate(value){if(!Number.isFinite(value)||value<=0)return;if(running)advance(now());speed=value;},
        suspend(value){suspended=!!value;last=running?now():null;},
        snapshot:()=>({time:cursor,recordTime:Math.max(min,Math.min(max,incidentRecordTime(cursor,step))),running,suspended,rate:speed})
    };
}
