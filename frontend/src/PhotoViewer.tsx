import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ArrowDownToLine,ChevronLeft,ChevronRight,Minus,Plus,RotateCcw,X} from 'lucide-react';
import {clock,t} from './lang';
import type {FileMeta} from './model';

// Only already-authorized images from the currently loaded conversation appear here.
// File retrieval remains on the existing authenticated /api/files route.
export type ConversationPhoto={id:string;file:FileMeta;sender?:string;created?:number};
type Point={x:number;y:number};
const MIN_ZOOM=1,MAX_ZOOM=5;
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y);

export function PhotoViewer({photos,initialId,close}:{photos:ConversationPhoto[];initialId:string;close:()=>void}){
  const [selected,setSelected]=useState(initialId);
  const index=Math.max(0,photos.findIndex(item=>item.id===selected));
  const photo=photos[index];
  const [zoom,setZoom]=useState(1),[pan,setPan]=useState<Point>({x:0,y:0});
  const [loading,setLoading]=useState(true),[failed,setFailed]=useState(false),[attempt,setAttempt]=useState(0);
  const [interacting,setInteracting]=useState(false);
  const stage=useRef<HTMLDivElement>(null),image=useRef<HTMLImageElement>(null),closeButton=useRef<HTMLButtonElement>(null);
  const liveZoom=useRef(1),livePan=useRef<Point>({x:0,y:0});
  const pointers=useRef(new Map<number,Point>());
  const start=useRef<{id:number;point:Point;time:number;type:string}|null>(null);
  const lastTap=useRef<{time:number;point:Point}|null>(null);
  const pinch=useRef<{distance:number;zoom:number}|null>(null);
  const hadPinch=useRef(false),closeRef=useRef(close);
  const moveRef=useRef<(delta:number)=>void>(()=>{});
  closeRef.current=close;
  const url=photo?'/api/files/'+encodeURIComponent(photo.file.id):'';
  const source=url+(attempt?'?retry='+attempt:'');

  function panWithinBounds(next:Point,nextZoom:number):Point{
    const area=stage.current,el=image.current;
    if(!area||!el||nextZoom<=1)return {x:0,y:0};
    const maxX=Math.max(0,(el.clientWidth*nextZoom-area.clientWidth)/2);
    const maxY=Math.max(0,(el.clientHeight*nextZoom-area.clientHeight)/2);
    return {x:clamp(next.x,-maxX,maxX),y:clamp(next.y,-maxY,maxY)};
  }
  function updateView(nextZoom:number,nextPan=livePan.current){
    const z=clamp(nextZoom,MIN_ZOOM,MAX_ZOOM);
    const p=panWithinBounds(nextPan,z);
    liveZoom.current=z;livePan.current=p;
    setZoom(z);setPan(p);
  }
  function resetView(){updateView(1,{x:0,y:0});}
  function move(delta:number){
    const next=index+delta;
    if(next<0||next>=photos.length)return;
    pointers.current.clear();pinch.current=null;start.current=null;lastTap.current=null;
    setInteracting(false);setSelected(photos[next].id);
  }
  moveRef.current=move;
  useEffect(()=>{
    setLoading(true);setFailed(false);setAttempt(0);resetView();
  },[selected]);
  useEffect(()=>{if(!photo)closeRef.current();},[photo?.id]);
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const bodyOverflow=document.body.style.overflow;
    const root=document.getElementById('root');
    const wasInert=Boolean(root?.inert);
    document.body.style.overflow='hidden';
    if(root)root.inert=true;
    const raf=requestAnimationFrame(()=>closeButton.current?.focus());
    function onKey(e:KeyboardEvent){
      if(e.key==='Escape'){
        e.preventDefault();e.stopPropagation();closeRef.current();return;
      }
      if(e.key==='Tab'){
        const controls=Array.from(document.querySelectorAll<HTMLButtonElement|HTMLAnchorElement>('.sora-photo-viewer button:not(:disabled),.sora-photo-viewer a[href]')).filter(el=>el.getClientRects().length>0);
        if(!controls.length)return;
        const first=controls[0],last=controls[controls.length-1];
        if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
        else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
        return;
      }
      // Do not steal shortcuts when a different modal or editable control has focus.
      if(e.altKey||e.metaKey||e.ctrlKey||e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement)return;
      if(e.key==='ArrowRight'){e.preventDefault();e.stopPropagation();moveRef.current(1);}
      if(e.key==='ArrowLeft'){e.preventDefault();e.stopPropagation();moveRef.current(-1);}
      if(e.key==='+'||e.key==='='){e.preventDefault();updateView(liveZoom.current+.5);}
      if(e.key==='-'){e.preventDefault();updateView(liveZoom.current-.5);}
      if(e.key==='0'){e.preventDefault();resetView();}
    }
    function onResize(){resetView();}
    // Capture on window, before the existing chat/gallery modal's Escape handler.
    window.addEventListener('keydown',onKey,true);
    window.addEventListener('resize',onResize);
    return()=>{
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown',onKey,true);
      window.removeEventListener('resize',onResize);
      document.body.style.overflow=bodyOverflow;
      if(root)root.inert=wasInert;
      previous?.focus();
    };
  },[]);

  function pointerDown(e:React.PointerEvent<HTMLDivElement>){
    if(e.pointerType==='mouse'&&e.button!==0)return;
    const point={x:e.clientX,y:e.clientY};
    pointers.current.set(e.pointerId,point);
    try{e.currentTarget.setPointerCapture(e.pointerId);}catch{}
    setInteracting(true);
    if(pointers.current.size===1){
      start.current={id:e.pointerId,point,time:performance.now(),type:e.pointerType};
      hadPinch.current=false;
    }else if(pointers.current.size===2){
      const [a,b]=Array.from(pointers.current.values());
      pinch.current={distance:Math.max(1,distance(a,b)),zoom:liveZoom.current};
      hadPinch.current=true;start.current=null;lastTap.current=null;
    }
  }
  function pointerMove(e:React.PointerEvent<HTMLDivElement>){
    const prior=pointers.current.get(e.pointerId);
    if(!prior)return;
    const point={x:e.clientX,y:e.clientY};
    pointers.current.set(e.pointerId,point);
    if(pointers.current.size>=2){
      const [a,b]=Array.from(pointers.current.values());
      if(pinch.current)updateView(pinch.current.zoom*distance(a,b)/pinch.current.distance);
    }else if(liveZoom.current>1){
      updateView(liveZoom.current,{x:livePan.current.x+point.x-prior.x,y:livePan.current.y+point.y-prior.y});
    }
  }
  function pointerEnd(e:React.PointerEvent<HTMLDivElement>,cancelled=false){
    const first=start.current;
    pointers.current.delete(e.pointerId);
    if(pointers.current.size<2)pinch.current=null;
    if(!pointers.current.size)setInteracting(false);
    if(cancelled||!first||first.id!==e.pointerId||hadPinch.current){
      if(!pointers.current.size){start.current=null;hadPinch.current=false;}
      return;
    }
    start.current=null;
    const end={x:e.clientX,y:e.clientY};
    const dx=end.x-first.point.x,dy=end.y-first.point.y;
    if(liveZoom.current===1&&Math.abs(dx)>65&&Math.abs(dx)>Math.abs(dy)*1.3){
      move(dx<0?1:-1);lastTap.current=null;return;
    }
    if(first.type==='touch'&&Math.hypot(dx,dy)<16){
      const last=lastTap.current,now=performance.now();
      if(last&&now-last.time<340&&distance(last.point,end)<45){
        updateView(liveZoom.current>1?1:2.5,{x:0,y:0});lastTap.current=null;
      }else lastTap.current={time:now,point:end};
    }
  }

  if(!photo)return null;
  return createPortal(<div className="sora-photo-viewer" role="dialog" aria-modal="true" aria-label={t('Photo viewer')} dir="ltr">
    <header className="sora-photo-toolbar">
      <button type="button" className="sora-photo-close" ref={closeButton} onClick={close} aria-label={t('Close')} title={t('Close')}><X size={25}/></button>
      <div className="sora-photo-details" dir="auto">
        <strong>{photo.sender||t('Photo')}</strong>
        <small>{photos.length>1?`${index+1} / ${photos.length}`:photo.created?clock(photo.created):t('Photo')}{photo.created&&photos.length>1?' · '+clock(photo.created):''}</small>
      </div>
      <div className="sora-photo-toolbar-actions">
        <button type="button" onClick={()=>updateView(liveZoom.current-.5)} disabled={zoom<=1||failed} aria-label={t('Zoom out')} title={t('Zoom out')}><Minus size={20}/></button>
        <button type="button" className="sora-photo-zoom-label" onClick={resetView} title={t('Reset zoom')} aria-label={t('Reset zoom')}>{Math.round(zoom*100)}%</button>
        <button type="button" onClick={()=>updateView(liveZoom.current+.5)} disabled={zoom>=5||failed} aria-label={t('Zoom in')} title={t('Zoom in')}><Plus size={20}/></button>
        <a href={url} download={photo.file.name||'photo'} title={t('Download')} aria-label={t('Download')}><ArrowDownToLine size={21}/></a>
      </div>
    </header>
    <div ref={stage} className={'sora-photo-stage'+(interacting?' is-interacting':'')+(zoom>1?' is-zoomed':'')}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={e=>pointerEnd(e)} onPointerCancel={e=>pointerEnd(e,true)}
      onDoubleClick={()=>updateView(liveZoom.current>1?1:2.5,{x:0,y:0})}
      onWheel={e=>{e.preventDefault();updateView(liveZoom.current+(e.deltaY<0?.3:-.3));}}>
      {loading&&!failed&&<div className="sora-photo-loading" role="status" aria-label={t('Loading photo')}><span/></div>}
      {failed?<div className="sora-photo-error" role="alert"><span>{t('Could not load photo')}</span><button type="button" onClick={()=>{setFailed(false);setLoading(true);setAttempt(n=>n+1);}}><RotateCcw size={17}/>{t('Retry')}</button></div>:<img key={photo.file.id} ref={image} src={source} alt={photo.file.name||t('Photo')} draggable={false} onLoad={()=>setLoading(false)} onError={()=>{setLoading(false);setFailed(true);}} style={{transform:`translate3d(${pan.x}px,${pan.y}px,0) scale(${zoom})`,visibility:loading?'hidden':'visible'}}/>}
    </div>
    {photos.length>1&&<>
      <button type="button" className="sora-photo-nav previous" onClick={()=>move(-1)} disabled={index===0} aria-label={t('Previous photo')} title={t('Previous photo')}><ChevronLeft size={25}/></button>
      <button type="button" className="sora-photo-nav next" onClick={()=>move(1)} disabled={index===photos.length-1} aria-label={t('Next photo')} title={t('Next photo')}><ChevronRight size={25}/></button>
    </>}
    <footer className="sora-photo-footer" aria-hidden="true"><span>{t('Double tap or pinch to zoom')}</span>{photos.length>1&&<span>{t('Swipe to see more photos')}</span>}</footer>
  </div>,document.body);
}
