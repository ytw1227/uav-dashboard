// One WebGL context, one immutable city mesh, several independent cameras.
// All geometry remains in the recorded east/north/height metre coordinates.
import {cameraMatrix, projectPoint} from './drone_camera_math.js';
import {aircraftPaint} from './map_status.js';

const finite=Number.isFinite;
const stride=11, strideBytes=stride*4;
const colourCache=new Map();
function rgba(value,fallback='#385569',alpha=1){
    const key=String(value||fallback)+'|'+alpha;
    if(colourCache.has(key))return colourCache.get(key);
    let v=String(value||fallback).trim(),out;
    if(/^#[\da-f]{3,8}$/i.test(v)){
        if(v.length===4||v.length===5)v='#'+[...v.slice(1)].map(c=>c+c).join('');
        out=[1,3,5].map(i=>parseInt(v.slice(i,i+2),16)/255);
        out.push(v.length===9?parseInt(v.slice(7,9),16)/255:alpha);
    }else if(/^rgba?\(/.test(v)){
        const n=v.match(/[\d.]+/g)?.map(Number)||[];
        out=n.length>=3?[n[0]/255,n[1]/255,n[2]/255,(n[3]??1)*alpha]:null;
    }
    if(!out||!out.every(finite))out=[.22,.33,.41,alpha];
    colourCache.set(key,out);return out;
}
const vector=node=>[node.x,node.y,node.z];
const validNode=node=>node&&[node.x,node.y,node.z].every(finite);
function normal(a,b,c){
    const u=b.map((v,i)=>v-a[i]),v=c.map((n,i)=>n-a[i]);
    const n=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
    const length=Math.hypot(...n);return length>1e-8?n.map(v=>v/length):[0,0,1];
}
function vertex(target,p,color,n=[0,0,1],size=1){target.push(...p,...n,...color,size);}
function segment(target,a,b,color){vertex(target,a,color);vertex(target,b,color);}
function dashedSegment(target,a,b,color,length=3){
    const distance=Math.hypot(...b.map((v,i)=>v-a[i]));
    const count=Math.max(1,Math.ceil(distance/length));
    for(let i=0;i<count;i+=2){
        const t=i/count,u=Math.min(count,i+1)/count;
        segment(target,a.map((v,k)=>v+(b[k]-v)*t),a.map((v,k)=>v+(b[k]-v)*u),color);
    }
}

const VERTEX=`
attribute vec3 a_position;
attribute vec3 a_normal;
attribute vec4 a_colour;
attribute float a_size;
uniform mat4 u_matrix;
uniform float u_ratio;
varying vec3 v_normal;
varying vec4 v_colour;
varying vec3 v_position;
void main(){
 gl_Position=u_matrix*vec4(a_position,1.0);
 gl_PointSize=a_size*u_ratio;
 v_colour=a_colour;v_normal=a_normal;v_position=a_position;
}`;
const FRAGMENT=`
precision mediump float;
uniform float u_lit;
uniform float u_shape;
uniform float u_alpha;
uniform float u_far;
uniform vec3 u_eye;
varying vec3 v_normal;
varying vec4 v_colour;
varying vec3 v_position;
void main(){
 float edge=1.0;
 if(u_shape>0.5){
  float r=length(gl_PointCoord-vec2(0.5));
  if(r>0.5)discard;
  if(u_shape>1.5 && r<0.36)discard;
  edge=1.0-smoothstep(0.43,0.5,r);
 }
 vec3 light=normalize(vec3(0.3,-0.55,0.85));
 float shade=mix(1.0,0.48+0.52*abs(dot(normalize(v_normal),light)),u_lit);
 vec3 colour=v_colour.rgb*shade;
 float fog=smoothstep(u_far*0.24,u_far*0.85,length(v_position-u_eye))*0.75;
 colour=mix(colour,vec3(0.045,0.085,0.13),fog);
 gl_FragColor=vec4(colour,v_colour.a*u_alpha*edge);
}`;

function shader(gl,type,source){
    const result=gl.createShader(type);gl.shaderSource(result,source);gl.compileShader(result);
    if(!gl.getShaderParameter(result,gl.COMPILE_STATUS)){
        const error=gl.getShaderInfoLog(result);gl.deleteShader(result);throw new Error('드론 시점 셰이더: '+error);
    }
    return result;
}
function program(gl){
    const result=gl.createProgram(),v=shader(gl,gl.VERTEX_SHADER,VERTEX),f=shader(gl,gl.FRAGMENT_SHADER,FRAGMENT);
    gl.attachShader(result,v);gl.attachShader(result,f);gl.linkProgram(result);gl.deleteShader(v);gl.deleteShader(f);
    if(!gl.getProgramParameter(result,gl.LINK_STATUS))throw new Error('드론 시점 WebGL 프로그램 연결 실패');
    return result;
}

export class DroneViewGL{
    constructor(canvas){
        this.canvas=canvas;this.gl=null;this.buffers=new Map();this.figure=null;this.scene=null;
        this.disposed=false;this.lost=false;this.sceneBuilds=0;this.renderCount=0;this.renderMs=0;
        this.lastError=null;this.lastViews=[];this.buildingTriangles=0;this.staticVertices=0;
        this.width=0;this.height=0;this.pixelRatio=1;this.far=1500;this.ground=0;
        this.onLost=event=>{event.preventDefault();this.lost=true;this.lastError='그래픽 연결이 일시 중단되었습니다.';};
        this.onRestored=()=>{
            if(this.disposed)return;
            try{this.lost=false;this.buffers.clear();this.initialize();this.uploadScene();this.lastError=null;}
            catch(error){this.lastError=String(error.message||error);}
        };
        canvas.addEventListener('webglcontextlost',this.onLost);
        canvas.addEventListener('webglcontextrestored',this.onRestored);
        this.initialize();
    }
    initialize(){
        const gl=this.canvas.getContext('webgl',{alpha:false,antialias:true,depth:true,stencil:false,preserveDrawingBuffer:false,powerPreference:'high-performance'});
        if(!gl)throw new Error('드론 시점에는 WebGL 그래픽 가속이 필요합니다. 기존 전체 지도를 사용할 수 있습니다.');
        this.gl=gl;this.program=program(gl);
        this.attributes=Object.fromEntries(['position','normal','colour','size'].map(name=>[name,gl.getAttribLocation(this.program,'a_'+name)]));
        this.uniforms=Object.fromEntries(['matrix','ratio','lit','shape','alpha','far','eye'].map(name=>[name,gl.getUniformLocation(this.program,'u_'+name)]));
        gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
        // Input meshes may use either winding convention; both sides stay visible.
        gl.disable(gl.CULL_FACE);gl.clearColor(.035,.07,.11,1);gl.clearDepth(1);
    }
    buffer(name,rows,dynamic=false){
        const gl=this.gl;let stored=this.buffers.get(name);
        if(!stored){stored={buffer:gl.createBuffer(),count:0};this.buffers.set(name,stored);}
        gl.bindBuffer(gl.ARRAY_BUFFER,stored.buffer);
        gl.bufferData(gl.ARRAY_BUFFER,rows instanceof Float32Array?rows:new Float32Array(rows),dynamic?gl.DYNAMIC_DRAW:gl.STATIC_DRAW);
        stored.count=rows.length/stride;return stored;
    }
    setScene(figure,scene){
        if(this.disposed)return;
        if(figure===this.figure&&scene===this.scene)return;
        this.figure=figure;this.scene=scene;
        this.uploadScene();
    }
    uploadScene(){
        if(!this.gl||this.lost||this.disposed)return;
        const scene=this.scene||{},figure=this.figure||{};
        const bounds=scene.bounds||figure.visual_metadata?.bounds||[-250,-250,250,250];
        const [left,bottom,right,top]=bounds;
        this.ground=scene.coordinate_system?.ground_z_m??figure.visual_metadata?.coordinate_system?.ground_z_m??0;
        const span=Math.max(100,right-left,top-bottom);this.far=Math.max(1200,span*3);
        const buildings=[],outlines=[],floor=[],grid=[];this.buildingTriangles=0;
        const ground=this.ground;
        const groundColor=rgba('#122937');
        for(const p of [[left,bottom,ground-.04],[right,bottom,ground-.04],[right,top,ground-.04],
                         [left,bottom,ground-.04],[right,top,ground-.04],[left,top,ground-.04]])vertex(floor,p,groundColor);
        const nice=10**Math.floor(Math.log10(span/18)),spacing=nice*(span/nice/18>2?2:1);
        for(let x=Math.ceil(left/spacing)*spacing;x<=right;x+=spacing)segment(grid,[x,bottom,ground],[x,top,ground],rgba('#345363',null,.40));
        for(let y=Math.ceil(bottom/spacing)*spacing;y<=top;y+=spacing)segment(grid,[left,y,ground],[right,y,ground],rgba('#345363',null,.40));
        for(const trace of figure.data||[]){
            const role=trace.meta?.role;
            if(trace.type==='mesh3d'&&(trace.meta?.visual_static||role==='buildings')&&role!=='groundPlane'){
                const count=Math.min(trace.i?.length||0,trace.j?.length||0,trace.k?.length||0);
                for(let face=0;face<count;face++){
                    const ids=[trace.i[face],trace.j[face],trace.k[face]];
                    const points=ids.map(i=>[trace.x?.[i],trace.y?.[i],trace.z?.[i]]);
                    if(!points.flat().every(finite))continue;
                    const n=normal(...points),source=trace.facecolor?.[face]||trace.color||'#466375';
                    for(let k=0;k<3;k++)vertex(buildings,points[k],rgba(trace.vertexcolor?.[ids[k]]||source),n);
                    this.buildingTriangles++;
                }
            }else if(trace.type==='scatter3d'&&role==='buildingOutlines'){
                let prior=null;const color=rgba(trace.line?.color||'#658090',null,.55);
                for(let i=0;i<(trace.x?.length||0);i++){
                    const p=[trace.x[i],trace.y?.[i],trace.z?.[i]];
                    if(!p.every(finite)){prior=null;continue;}
                    if(prior)segment(outlines,prior,p,color);prior=p;
                }
            }
        }
        this.buffer('ground',floor);this.buffer('grid',grid);this.buffer('buildings',buildings);this.buffer('outlines',outlines);
        this.staticVertices=(floor.length+grid.length+buildings.length+outlines.length)/stride;
        this.sceneBuilds++;
    }
    draw(name,primitive,{lit=0,shape=0,alpha=1,depth=true,depthWrite=true,width=1}={}){
        const gl=this.gl,stored=this.buffers.get(name);if(!stored?.count)return;
        if(depth)gl.enable(gl.DEPTH_TEST);else gl.disable(gl.DEPTH_TEST);
        gl.depthMask(depthWrite);gl.bindBuffer(gl.ARRAY_BUFFER,stored.buffer);
        const a=this.attributes;
        for(const [key,size,offset]of [['position',3,0],['normal',3,3],['colour',4,6],['size',1,10]]){
            if(a[key]<0)continue;
            gl.enableVertexAttribArray(a[key]);gl.vertexAttribPointer(a[key],size,gl.FLOAT,false,strideBytes,offset*4);
        }
        gl.uniform1f(this.uniforms.lit,lit);gl.uniform1f(this.uniforms.shape,shape);gl.uniform1f(this.uniforms.alpha,alpha);
        gl.lineWidth(width);gl.drawArrays(primitive,0,stored.count);
    }
    dynamicFor(id,data){
        const nodes=(data.position?.uavs||[]).filter(validNode),lookup=new Map(nodes.map(n=>[n.id,n]));
        const points=[],links=[],guide=[],selected=[],halo=[];const primary=lookup.get(id);
        const pointSize=this.currentViewCount>2?10:14;
        for(const node of nodes){
            const paint=aircraftPaint(data.communication,node.id),color=rgba(paint.color);
            vertex(points,vector(node),color,[0,0,1],node.id===id?pointSize+2:pointSize-2);
            if(node.id===id){vertex(selected,vector(node),color,[0,0,1],pointSize+2);vertex(halo,vector(node),rgba('#efffff'),[0,0,1],pointSize+12);}
        }
        const drawn=new Set();
        for(const edge of data.frame?.links||[]){
            const a=lookup.get(edge.source),b=lookup.get(edge.target);if(!a||!b)continue;
            const key=[edge.source,edge.target].sort().join('|');if(drawn.has(key))continue;
            const related=edge.source===id||edge.target===id;
            const chosen=(edge.source===data.selectedNode&&edge.target===data.selectedPeer)||(edge.source===data.selectedPeer&&edge.target===data.selectedNode);
            if(!related&&!chosen&&!data.layers?.links)continue;
            drawn.add(key);
            if(edge.available===true){
                segment(links,vector(a),vector(b),rgba(chosen?'#78ecf3':related?'#4fa1b5':'#416477',null,chosen?.88:related?.63:.26));
            }else if(edge.available===false&&(related||chosen))dashedSegment(links,vector(a),vector(b),rgba('#e6778b',null,.72));
        }
        if(primary){
            const a=[primary.x,primary.y,this.ground],b=vector(primary);
            dashedSegment(guide,a,b,rgba('#cbe4ef',null,.65),1.5);
            // Fixed metre ticks help reveal altitude change relative to the ground.
            const spacing=10;
            for(let z=Math.ceil(this.ground/spacing)*spacing;z<=primary.z;z+=spacing)
                segment(guide,[primary.x-1.4,primary.y,z],[primary.x+1.4,primary.y,z],rgba('#cbe4ef',null,.8));
        }
        this.buffer('nodes',points,true);this.buffer('links',links,true);this.buffer('guide',guide,true);
        this.buffer('selected',selected,true);this.buffer('halo',halo,true);
        return {nodes,primary};
    }
    incidentLayers(layers){
        // Reuse the current incident renderer's semantic traces. This adds no
        // event classification, future movement or new correction calculation.
        const lines=[];
        for(const trace of layers){
            if(!['lostLinks','actualTrack','recoveryPath','trackedPath'].includes(trace.meta?.role)||trace.visible===false)continue;
            const color=rgba(trace.line?.color||'#b68cff');
            let prior=null;
            for(let i=0;i<(trace.x?.length||0);i++){
                const point=[trace.x[i],trace.y?.[i],trace.z?.[i]];
                if(!point.every(finite)){prior=null;continue;}
                if(prior){
                    if(trace.line?.dash==='dash')dashedSegment(lines,prior,point,color);
                    else segment(lines,prior,point,color);
                }
                prior=point;
            }
        }
        this.buffer('incidentLayers',lines,true);
    }
    render(views,data,{ghost=false,pixelRatio=1.5,width,height}={}){
        if(this.disposed||this.lost||!this.gl)return [];
        const started=performance.now(),gl=this.gl;
        width=Math.max(1,Math.round(width||this.canvas.clientWidth));height=Math.max(1,Math.round(height||this.canvas.clientHeight));
        const ratio=Math.max(.75,Math.min(views.length>2?1.25:1.75,pixelRatio||1));
        const pixelWidth=Math.round(width*ratio),pixelHeight=Math.round(height*ratio);
        if(this.canvas.width!==pixelWidth||this.canvas.height!==pixelHeight){this.canvas.width=pixelWidth;this.canvas.height=pixelHeight;}
        this.width=width;this.height=height;this.pixelRatio=ratio;this.currentViewCount=views.length;
        gl.useProgram(this.program);gl.enable(gl.SCISSOR_TEST);gl.scissor(0,0,pixelWidth,pixelHeight);
        gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
        gl.uniform1f(this.uniforms.ratio,ratio);gl.uniform1f(this.uniforms.far,this.far);
        const output=[];
        try{
            for(const view of views){
                if(!view.camera||!view.viewport)continue;
                const r=view.viewport;
                if(r.width<1||r.height<1)continue;
                const x=Math.round(r.x*ratio),y=Math.round((height-r.y-r.height)*ratio),w=Math.round(r.width*ratio),h=Math.round(r.height*ratio);
                gl.viewport(x,y,w,h);gl.scissor(x,y,w,h);gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
                const matrix=cameraMatrix(view.camera,r.width/r.height,{near:.25,far:this.far,fovY:view.camera.fovY||Math.PI*52/180});
                gl.uniformMatrix4fv(this.uniforms.matrix,false,matrix);gl.uniform3fv(this.uniforms.eye,new Float32Array(view.camera.eye));
                this.draw('ground',gl.TRIANGLES,{lit:0});this.draw('grid',gl.LINES,{depthWrite:false});
                this.draw('buildings',gl.TRIANGLES,{lit:1,alpha:ghost?.32:1,depthWrite:!ghost});
                this.draw('outlines',gl.LINES,{alpha:ghost?.30:.68,depthWrite:false});
                const {nodes,primary}=this.dynamicFor(view.id,data);
                this.draw('links',gl.LINES,{depthWrite:false});
                if(Array.isArray(data.incidentLayers)){
                    this.incidentLayers(data.incidentLayers);
                    this.draw('incidentLayers',gl.LINES,{depth:false,depthWrite:false,width:2});
                }
                this.draw('nodes',gl.POINTS,{shape:1});
                this.draw('guide',gl.LINES,{depth:false,depthWrite:false});
                this.draw('halo',gl.POINTS,{shape:2,depth:false,depthWrite:false});
                this.draw('selected',gl.POINTS,{shape:1,depth:false,depthWrite:false});
                const projected=nodes.map(node=>({id:node.id,...projectPoint(vector(node),matrix,r)}));
                const groundProjection=primary?projectPoint([primary.x,primary.y,this.ground],matrix,r):null;
                const altitudeTicks=[];
                if(primary)for(let z=Math.ceil(this.ground/10)*10;z<=primary.z;z+=10)
                    altitudeTicks.push({height:z,...projectPoint([primary.x+2,primary.y,z],matrix,r)});
                output.push({id:view.id,matrix:Array.from(matrix),viewport:{...r},projected,
                    selectedProjection:projected.find(node=>node.id===view.id)||null,groundProjection,altitudeTicks});
            }
            this.lastError=null;this.renderCount++;this.lastViews=output;
        }catch(error){this.lastError=String(error.message||error);throw error;}
        finally{gl.depthMask(true);gl.enable(gl.DEPTH_TEST);gl.disable(gl.SCISSOR_TEST);this.renderMs=performance.now()-started;}
        return output;
    }
    snapshot(){return {contexts:this.gl&&!this.disposed?1:0,ready:Boolean(this.gl&&!this.lost&&!this.disposed),lost:this.lost,
        sceneBuilds:this.sceneBuilds,buildingTriangles:this.buildingTriangles,staticVertices:this.staticVertices,
        renderMs:this.renderMs,renderCount:this.renderCount,viewport:[this.width,this.height],pixelRatio:this.pixelRatio,
        lastError:this.lastError,viewCount:this.lastViews.length,incidentVertices:this.buffers.get('incidentLayers')?.count||0};}
    dispose(){
        if(this.disposed)return;this.disposed=true;
        this.canvas.removeEventListener('webglcontextlost',this.onLost);this.canvas.removeEventListener('webglcontextrestored',this.onRestored);
        const gl=this.gl;if(gl&&!this.lost){for(const stored of this.buffers.values())gl.deleteBuffer(stored.buffer);gl.deleteProgram(this.program);gl.getExtension('WEBGL_lose_context')?.loseContext();}
        this.buffers.clear();this.lastViews=[];this.figure=null;this.scene=null;this.gl=null;
    }
}
