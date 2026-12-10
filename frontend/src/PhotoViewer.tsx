import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ArrowDownToLine,ArrowLeft,ChevronLeft,ChevronRight,Copy,Crop,Ellipsis,Forward,Image as ImageIcon,Maximize2,Minus,Plus,Reply,RotateCcw,RotateCw,Search,Send,Share2,Smile,Star,Trash2,X} from 'lucide-react';
import {api} from './api';
import {Avatar,useApp} from './common';
import {t} from './lang';
import type {FileMeta,Message} from './model';

// Photo selection is scoped to the authorized messages already loaded in one room.
// A file id is NOT treated as an authorization token: every file request is still
// authenticated by /api/files. Do not fetch or expose an unrestricted media URL.
export type ConversationPhoto={id:string;file:FileMeta;sender?:string;senderId?:string;created?:number;message?:Message};
type Point={x:number;y:number};
type Menu='none'|'more'|'reactions'|'share'|'edit';
const MIN_ZOOM=1,MAX_ZOOM=5;
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y);
const emojis=['👍','❤️','😂','😮','😢','🙏','🎉','🔥','👏','💚'];
const asFile=(blob:Blob,name:string)=>new File([blob],name||'photo.jpg',{type:blob.type||'image/jpeg'});
const imageUrl=(id:string)=>'/api/files/'+encodeURIComponent(id);

async function getPhotoBlob(photo:ConversationPhoto,signal?:AbortSignal):Promise<Blob>{
  const response=await fetch(imageUrl(photo.file.id),{credentials:'same-origin',cache:'no-store',signal});
  if(!response.ok)throw Error('photoUnavailable');
  const type=response.headers.get('Content-Type')?.split(';')[0]||'';
  if(!type.startsWith('image/'))throw Error('photoUnavailable');
  return response.blob();
}
function saveBlob(blob:Blob,name:string){
  const url=URL.createObjectURL(blob),link=document.createElement('a');
  link.href=url;link.download=name||'photo.jpg';document.body.appendChild(link);link.click();link.remove();
  window.setTimeout(()=>URL.revokeObjectURL(url),30_000);
}
async function pngForClipboard(blob:Blob):Promise<Blob>{
  if(blob.type==='image/png')return blob;
  const bitmap=await createImageBitmap(blob);
  try{
    const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap,0,0);
    return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(Error('copy')),'image/png'));
  }finally{bitmap.close();}
}

export function PhotoViewer({photos,initialId,close,onGoToMessage,onReply}:{
  photos:ConversationPhoto[];initialId:string;close:()=>void;
  onGoToMessage?:(id:string)=>void;onReply?:(message:Message)=>void;
}){
  const {data,dialog,refresh,openRoom,say}=useApp();
  const [selected,setSelected]=useState(initialId);
  const index=Math.max(0,photos.findIndex(p=>p.id===selected)),photo=photos[index],message=photo?.message;
  const [zoom,setZoom]=useState(1),[pan,setPan]=useState<Point>({x:0,y:0});
  const [loading,setLoading]=useState(true),[failed,setFailed]=useState(false),[attempt,setAttempt]=useState(0);
  const [interacting,setInteracting]=useState(false),[menu,setMenu]=useState<Menu>('none');
  const [replyText,setReplyText]=useState(''),[working,setWorking]=useState(false);
  const [shareBlob,setShareBlob]=useState<Blob|null>(null),[shareLoading,setShareLoading]=useState(false);
  const [notice,setNotice]=useState(''),[search,setSearch]=useState(false),[searchText,setSearchText]=useState('');
  const [rotation,setRotation]=useState(0),[cropSquare,setCropSquare]=useState(false);
  const viewerRoot=useRef<HTMLDivElement>(null),stage=useRef<HTMLDivElement>(null),image=useRef<HTMLImageElement>(null),closeButton=useRef<HTMLButtonElement>(null);
  const strip=useRef<HTMLDivElement>(null),replyInput=useRef<HTMLInputElement>(null);
  const liveZoom=useRef(1),livePan=useRef<Point>({x:0,y:0});
  const pointers=useRef(new Map<number,Point>()),start=useRef<{id:number;point:Point;time:number;type:string}|null>(null);
  const lastTap=useRef<{time:number;point:Point}|null>(null),pinch=useRef<{distance:number;zoom:number}|null>(null);
  const hadPinch=useRef(false),closeRef=useRef(close),moveRef=useRef<(delta:number)=>void>(()=>{});
  const shareRequest=useRef(0);
  closeRef.current=close;
  const url=photo?imageUrl(photo.file.id):'',source=url+(attempt?'?retry='+attempt:'');
  const sender=data.people.find(person=>person.id===photo?.senderId)|| (photo?.senderId===data.me.id?data.me:undefined);
  const canWrite=message?data.rooms.some(r=>r.id===message.room&&(r.kind!=='channel'||r.owner===data.me.id)):false;
  const [starredOverride,setStarredOverride]=useState<boolean|null>(null);
  const starred=starredOverride??message?.starred??false;

  function panWithinBounds(next:Point,nextZoom:number){
    const area=stage.current,el=image.current;
    if(!area||!el||nextZoom<=1)return {x:0,y:0};
    const maxX=Math.max(0,(el.clientWidth*nextZoom-area.clientWidth)/2);
    const maxY=Math.max(0,(el.clientHeight*nextZoom-area.clientHeight)/2);
    return {x:clamp(next.x,-maxX,maxX),y:clamp(next.y,-maxY,maxY)};
  }
  function updateView(nextZoom:number,nextPan=livePan.current){
    const z=clamp(nextZoom,MIN_ZOOM,MAX_ZOOM),p=panWithinBounds(nextPan,z);
    liveZoom.current=z;livePan.current=p;setZoom(z);setPan(p);
  }
  function resetView(){updateView(1,{x:0,y:0});}
  function move(delta:number){
    if(menu!=='none'||zoom>1)return;
    const next=index+delta;
    if(next<0||next>=photos.length)return;
    pointers.current.clear();pinch.current=null;start.current=null;lastTap.current=null;
    setInteracting(false);setSelected(photos[next].id);
  }
  moveRef.current=move;
  useEffect(()=>{
    setLoading(true);setFailed(false);setAttempt(0);setMenu('none');setReplyText('');
    ++shareRequest.current;setShareBlob(null);setShareLoading(false);setStarredOverride(null);setNotice('');
    setRotation(0);setCropSquare(false);resetView();
  },[selected]);
  useEffect(()=>{if(!photo)closeRef.current();},[photo?.id]);
  // VisualViewport (not 100vh alone) keeps the reply bar above iOS/Android
  // software keyboards, browser chrome and orientation changes.
  useEffect(()=>{
    const viewport=window.visualViewport,element=viewerRoot.current;
    if(!viewport||!element)return;
    const update=()=>{
      element.style.top=viewport.offsetTop+'px';
      element.style.height=viewport.height+'px';
    };
    update();viewport.addEventListener('resize',update);viewport.addEventListener('scroll',update);
    return()=>{viewport.removeEventListener('resize',update);viewport.removeEventListener('scroll',update);};
  },[]);
  useLayoutEffect(()=>{
    const active=strip.current?.querySelector<HTMLElement>('[aria-current="true"]');
    active?.scrollIntoView({block:'nearest',inline:'center',behavior:'instant'});
  },[selected]);
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const overflow=document.body.style.overflow,root=document.getElementById('root'),wasInert=Boolean(root?.inert);
    document.body.style.overflow='hidden';if(root)root.inert=true;
    const raf=requestAnimationFrame(()=>closeButton.current?.focus());
    function onKey(e:KeyboardEvent){
      if(e.key==='Escape'){
        e.preventDefault();e.stopPropagation();
        if(document.querySelector('.sora-photo-viewer .sora-photo-overlay')){window.dispatchEvent(new CustomEvent('sora-photo-dismiss-menu'));return;}
        closeRef.current();return;
      }
      if(e.key==='Tab'){
        const controls=Array.from(document.querySelectorAll<HTMLElement>('.sora-photo-viewer button:not(:disabled),.sora-photo-viewer a[href],.sora-photo-viewer input:not(:disabled)')).filter(el=>el.getClientRects().length>0);
        if(!controls.length)return;
        const first=controls[0],last=controls.at(-1)!;
        if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
        else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
        return;
      }
      if(e.altKey||e.metaKey||e.ctrlKey||e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement)return;
      if(e.key==='ArrowRight'){e.preventDefault();moveRef.current(1);}
      if(e.key==='ArrowLeft'){e.preventDefault();moveRef.current(-1);}
      if(e.key==='+'||e.key==='='){e.preventDefault();updateView(liveZoom.current+.5);}
      if(e.key==='-'){e.preventDefault();updateView(liveZoom.current-.5);}
      if(e.key==='0'){e.preventDefault();resetView();}
    }
    const reset=()=>resetView();
    window.addEventListener('keydown',onKey,true);window.addEventListener('resize',reset);
    return()=>{cancelAnimationFrame(raf);window.removeEventListener('keydown',onKey,true);window.removeEventListener('resize',reset);
      document.body.style.overflow=overflow;if(root)root.inert=wasInert;previous?.focus();};
  },[]);
  useEffect(()=>{
    const dismiss=()=>setMenu('none');window.addEventListener('sora-photo-dismiss-menu',dismiss);
    return()=>window.removeEventListener('sora-photo-dismiss-menu',dismiss);
  },[]);

  function pointerDown(e:React.PointerEvent<HTMLDivElement>){
    if(menu!=='none'||e.pointerType==='mouse'&&e.button!==0)return;
    const point={x:e.clientX,y:e.clientY};pointers.current.set(e.pointerId,point);
    try{e.currentTarget.setPointerCapture(e.pointerId);}catch{}
    setInteracting(true);
    if(pointers.current.size===1){start.current={id:e.pointerId,point,time:performance.now(),type:e.pointerType};hadPinch.current=false;}
    else if(pointers.current.size===2){const [a,b]=Array.from(pointers.current.values());pinch.current={distance:Math.max(1,distance(a,b)),zoom:liveZoom.current};hadPinch.current=true;start.current=null;lastTap.current=null;}
  }
  function pointerMove(e:React.PointerEvent<HTMLDivElement>){
    const prior=pointers.current.get(e.pointerId);if(!prior)return;
    const point={x:e.clientX,y:e.clientY};pointers.current.set(e.pointerId,point);
    if(pointers.current.size>=2){const [a,b]=Array.from(pointers.current.values());if(pinch.current)updateView(pinch.current.zoom*distance(a,b)/pinch.current.distance);}
    else if(liveZoom.current>1)updateView(liveZoom.current,{x:livePan.current.x+point.x-prior.x,y:livePan.current.y+point.y-prior.y});
  }
  function pointerEnd(e:React.PointerEvent<HTMLDivElement>,cancelled=false){
    const first=start.current;pointers.current.delete(e.pointerId);if(pointers.current.size<2)pinch.current=null;
    if(!pointers.current.size)setInteracting(false);
    if(cancelled||!first||first.id!==e.pointerId||hadPinch.current){if(!pointers.current.size){start.current=null;hadPinch.current=false;}return;}
    start.current=null;const end={x:e.clientX,y:e.clientY};
    const dx=end.x-first.point.x,dy=end.y-first.point.y;
    if(liveZoom.current===1&&Math.abs(dx)>65&&Math.abs(dx)>Math.abs(dy)*1.3){move(dx<0?1:-1);lastTap.current=null;return;}
    if(first.type==='touch'&&Math.hypot(dx,dy)<16){
      const last=lastTap.current,now=performance.now();
      if(last&&now-last.time<340&&distance(last.point,end)<45){updateView(liveZoom.current>1?1:2.5,{x:0,y:0});lastTap.current=null;}
      else lastTap.current={time:now,point:end};
    }
  }

  async function perform(task:()=>Promise<void>){
    if(working)return;setWorking(true);
    try{await task();}catch(e){setNotice(t('Action failed')+(e instanceof Error&&e.message?' · '+e.message:''));}
    finally{setWorking(false);}
  }
  function withMessage(action:(m:Message)=>void){if(message){action(message);}else setNotice(t('Message unavailable'));}
  function openMessageAction(kind:'forward'|'delete'){
    withMessage(m=>{close();requestAnimationFrame(()=>dialog({kind,message:m}));});
  }
  function replyToMessage(){withMessage(m=>{close();if(onReply)onReply(m);else openRoom(m.room,m);});}
  function goToMessage(){withMessage(m=>{close();if(onGoToMessage)onGoToMessage(m.id);else openRoom(m.room);});}
  function allMedia(){if(!message)return;close();requestAnimationFrame(()=>dialog({kind:'gallery',id:message.room}));}
  function toggleStar(){withMessage(m=>void perform(async()=>{
    const next=!starred;await api('/messages/'+m.id,{action:'star',value:next});setStarredOverride(next);
    await refresh();say(t(next?'Starred':'Unstar'));
  }));}
  function react(emoji:string){withMessage(m=>void perform(async()=>{
    const current=m.reactions.find(r=>r.person===data.me.id)?.emoji;
    await api('/messages/'+m.id,{action:'react',value:current===emoji?'':emoji});setMenu('none');await refresh();
  }));}
  function sendReply(){if(!message||!replyText.trim())return;
    const text=replyText.trim();void perform(async()=>{
      await api('/messages',{room:message.room,body:text,client:crypto.randomUUID(),reply:message.id});
      setReplyText('');await refresh();close();say(t('Sent'));
    });
  }
  async function download(){if(!photo)return;await perform(async()=>{saveBlob(await getPhotoBlob(photo),photo.file.name||'photo.jpg');setMenu('none');});}
  async function prepareShare(){if(!photo)return;
    setMenu('share');setShareLoading(true);setShareBlob(null);
    const request=++shareRequest.current;
    try{const blob=await getPhotoBlob(photo);if(request===shareRequest.current)setShareBlob(blob);}
    catch{if(request===shareRequest.current)setNotice(t('Could not load photo'));}
    finally{if(request===shareRequest.current)setShareLoading(false);}
  }
  function nativeShare(){if(!photo||!shareBlob||!navigator.share)return;
    const file=asFile(shareBlob,photo.file.name);
    if(navigator.canShare&&!navigator.canShare({files:[file]})){setNotice(t('Sharing is not supported on this device'));return;}
    // Must run in the actual user gesture (Safari rejects an awaited fetch+share).
    void navigator.share({files:[file],title:photo.file.name}).catch(error=>{if(error?.name!=='AbortError')setNotice(t('Sharing is not supported on this device'));});
  }
  function copyImage(){if(!shareBlob||!navigator.clipboard?.write||typeof ClipboardItem==='undefined'){
    setNotice(t('Copy image is not supported on this device'));return;
  }
    // ClipboardItem accepts promises; creating it in this click keeps user activation.
    void navigator.clipboard.write([new ClipboardItem({'image/png':pngForClipboard(shareBlob)})]).then(()=>{say(t('Copied'));setMenu('none');}).catch(()=>setNotice(t('Copy image is not supported on this device')));
  }
  function openExternally(){if(!photo)return;
    const tab=window.open(url,'_blank','noopener,noreferrer');
    if(!tab)setNotice(t('Allow popups to open the photo'));
    setMenu('none');
  }
  function editSave(){if(!photo)return;void perform(async()=>{
    const blob=await getPhotoBlob(photo),bitmap=await createImageBitmap(blob);
    try{
      const turned=Math.abs(rotation%180)===90;
      const width=turned?bitmap.height:bitmap.width,height=turned?bitmap.width:bitmap.height;
      const side=cropSquare?Math.min(width,height):0;
      const canvas=document.createElement('canvas');canvas.width=side||width;canvas.height=side||height;
      const ctx=canvas.getContext('2d');if(!ctx)throw Error('canvas');
      ctx.translate(canvas.width/2,canvas.height/2);ctx.rotate(rotation*Math.PI/180);
      ctx.drawImage(bitmap,-bitmap.width/2,-bitmap.height/2);
      const result=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(out=>out?resolve(out):reject(Error('export')),'image/png'));
      saveBlob(result,(photo.file.name||'photo').replace(/\.[^.]*$/,'')+'-edited.png');setMenu('none');
    }finally{bitmap.close();}
  });}

  if(!photo)return null;
  const mediaMessage=Boolean(message);
  const thumbPhotos=searchText?photos.filter(p=>(p.file.name+' '+(p.sender||'')).toLocaleLowerCase().includes(searchText.toLocaleLowerCase())):photos;
  const tool=(label:string,Icon:typeof X,action:()=>void,opts?:{active?:boolean;disabled?:boolean;className?:string})=><button type="button" title={t(label)} aria-label={t(label)} aria-pressed={opts?.active===undefined?undefined:opts.active} disabled={opts?.disabled||working} className={'sora-pv-tool '+(opts?.active?'is-active ':'')+(opts?.className||'')} onClick={action}><Icon size={20} strokeWidth={1.85}/></button>;

  return createPortal(<div className="sora-photo-viewer" ref={viewerRoot} role="dialog" aria-modal="true" aria-label={t('Photo viewer')} dir="ltr">
    <header className="sora-pv-header">
      <button ref={closeButton} className="sora-pv-tool sora-pv-back" aria-label={t('Close')} title={t('Close')} onClick={close}><ArrowLeft size={24}/></button>
      <div className="sora-pv-identity" dir="auto">
        <Avatar p={sender} name={photo.sender||t('Photo')} small/>
        <span><b>{photo.sender||t('Photo')}</b><small>{photo.created?new Date(photo.created).toLocaleString(document.documentElement.lang||'en',{dateStyle:'medium',timeStyle:'short'}):photo.file.name||t('Photo')}</small></span>
      </div>
      <div className="sora-pv-desktop-actions">
        {tool('Search',Search,()=>setSearch(s=>!s),{active:search})}
        {tool('Zoom out',Minus,()=>updateView(liveZoom.current-.5),{disabled:zoom<=1||failed})}
        {tool('Zoom in',Plus,()=>updateView(liveZoom.current+.5),{disabled:zoom>=MAX_ZOOM||failed})}
        {mediaMessage&&<>
          {tool('Reply',Reply,replyToMessage,{disabled:!canWrite})}
          {tool(starred?'Unstar':'Star',Star,toggleStar,{active:starred})}
          {tool('Reactions',Smile,()=>setMenu('reactions'))}
          {tool('Forward',Forward,()=>openMessageAction('forward'))}
        </>}
        {tool('Download',ArrowDownToLine,()=>void download())}
        {tool('More',Ellipsis,()=>setMenu(menu==='more'?'none':'more'))}
        {tool('Close',X,close,{className:'sora-pv-x'})}
      </div>
      <div className="sora-pv-mobile-actions">
        {tool('Edit copy',Crop,()=>setMenu('edit'))}
        {tool('More',Ellipsis,()=>setMenu(menu==='more'?'none':'more'))}
      </div>
    </header>
    {search&&<div className="sora-pv-search"><Search size={18}/><input autoFocus aria-label={t('Search')} placeholder={t('Search photos')} value={searchText} onChange={e=>setSearchText(e.target.value)}/>{tool('Close',X,()=>{setSearch(false);setSearchText('');})}</div>}
    <div ref={stage} className={'sora-photo-stage'+(interacting?' is-interacting':'')+(zoom>1?' is-zoomed':'')}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={e=>pointerEnd(e)} onPointerCancel={e=>pointerEnd(e,true)}
      onDoubleClick={()=>updateView(liveZoom.current>1?1:2.5,{x:0,y:0})}
      onWheel={e=>{if(e.ctrlKey||e.metaKey){e.preventDefault();updateView(liveZoom.current+(e.deltaY<0?.3:-.3));}}}>
      {loading&&!failed&&<div className="sora-photo-loading" role="status" aria-label={t('Loading photo')}><span/></div>}
      {failed?<div className="sora-photo-error" role="alert"><span>{t('Could not load photo')}</span><button type="button" onClick={()=>{setFailed(false);setLoading(true);setAttempt(n=>n+1);}}><RotateCcw size={17}/>{t('Retry')}</button></div>:<img key={photo.file.id} ref={image} src={source} alt={photo.file.name||t('Photo')} draggable={false} onLoad={()=>setLoading(false)} onError={()=>{setLoading(false);setFailed(true);}} style={{transform:`translate3d(${pan.x}px,${pan.y}px,0) scale(${zoom})`,visibility:loading?'hidden':'visible'}}/>}
    </div>
    {photos.length>1&&<>
      <button type="button" className="sora-photo-nav previous" onClick={()=>move(-1)} disabled={index===0||zoom>1} aria-label={t('Previous photo')}><ChevronLeft size={24}/></button>
      <button type="button" className="sora-photo-nav next" onClick={()=>move(1)} disabled={index===photos.length-1||zoom>1} aria-label={t('Next photo')}><ChevronRight size={24}/></button>
    </>}
    {message?.body&&<div className="sora-pv-caption" dir="auto">{message.body}</div>}
    <footer className="sora-pv-bottom">
      {photos.length>1&&<div className="sora-pv-filmstrip" ref={strip} role="group" aria-label={t('Photos')}>
        {thumbPhotos.map(p=><button key={p.id} type="button" className="sora-pv-thumb" aria-label={p.file.name||t('Photo')} aria-current={p.id===selected?'true':undefined} onClick={()=>setSelected(p.id)}><img src={imageUrl(p.file.id)} loading="lazy" decoding="async" alt=""/></button>)}
      </div>}
      <div className="sora-pv-mobile-reply">
        {mediaMessage&&canWrite?<form onSubmit={e=>{e.preventDefault();sendReply();}}><input ref={replyInput} value={replyText} maxLength={8000} dir="auto" onChange={e=>setReplyText(e.target.value)} placeholder={t('Reply...')} aria-label={t('Reply...')}/>{replyText.trim()?<button type="submit" disabled={working} title={t('Send')}><Send size={22}/></button>:<button type="button" title={t('Reactions')} aria-label={t('Reactions')} onClick={()=>setMenu('reactions')}><Smile size={22}/></button>}</form>:<span className="sora-pv-placeholder">{photo.file.name}</span>}
      </div>
      <div className="sora-pv-mobile-shortcuts">
        {tool('Share',Share2,()=>void prepareShare())}
        {mediaMessage&&<>
          {tool('Forward',Forward,()=>openMessageAction('forward'))}
          {tool(starred?'Unstar':'Star',Star,toggleStar,{active:starred})}
          {tool('Delete',Trash2,()=>openMessageAction('delete'))}
        </>}
        {!mediaMessage&&tool('Download',ArrowDownToLine,()=>void download())}
      </div>
      <div className="sora-pv-status" aria-live="polite">{notice|| (photos.length>1?`${index+1} / ${photos.length}`:'')}</div>
    </footer>
    {menu!=='none'&&<div className="sora-photo-overlay" onPointerDown={e=>e.stopPropagation()}>
      <button type="button" className="sora-pv-scrim" aria-label={t('Close')} onClick={()=>setMenu('none')}/>
      <section className={'sora-pv-menu '+(menu==='edit'?'sora-pv-edit':'')} role="group" aria-label={t(menu==='edit'?'Edit copy':menu==='more'?'More':menu==='share'?'Share':'Reactions')}>
        <div className="sora-pv-menu-top"><div><b>{t(menu==='edit'?'Edit copy':menu==='more'?'More':menu==='share'?'Share':'Reactions')}</b><small>{photo.file.name}</small></div><button type="button" onClick={()=>setMenu('none')} aria-label={t('Close')}><X size={21}/></button></div>
        {menu==='reactions'&&<div className="sora-pv-react-options">{emojis.map(emoji=><button key={emoji} type="button" onClick={()=>react(emoji)}>{emoji}</button>)}</div>}
        {menu==='more'&&<div className="sora-pv-menu-items">
          {mediaMessage&&<>
            <button type="button" onClick={allMedia}><ImageIcon size={19}/>{t('All media')}</button>
            <button type="button" onClick={goToMessage}><Reply size={19}/>{t('Go to message')}</button>
            <button type="button" onClick={replyToMessage} disabled={!canWrite}><Reply size={19}/>{t('Reply')}</button>
            <button type="button" onClick={toggleStar}><Star size={19}/>{t(starred?'Unstar':'Star')}</button>
            <button type="button" onClick={()=>openMessageAction('forward')}><Forward size={19}/>{t('Forward')}</button>
          </>}
          <button type="button" onClick={()=>void prepareShare()}><Share2 size={19}/>{t('Share')}</button>
          <button type="button" onClick={()=>void download()}><ArrowDownToLine size={19}/>{t('Save')}</button>
          <button type="button" onClick={openExternally}><Maximize2 size={19}/>{t('Open in a new tab')}</button>
          <button type="button" onClick={()=>setMenu('edit')}><Crop size={19}/>{t('Edit copy')}</button>
          {mediaMessage&&<button type="button" onClick={()=>openMessageAction('delete')} className="danger"><Trash2 size={19}/>{t('Delete')}</button>}
        </div>}
        {menu==='share'&&<div className="sora-pv-menu-items">
          <div className="sora-pv-share-preview"><img src={url} alt=""/><span>{shareLoading?t('Preparing photo…'):shareBlob?`${(shareBlob.size/1024).toFixed(0)} KB · ${photo.file.name}`:t('Could not load photo')}</span></div>
          {!!navigator.share&&<button type="button" onClick={nativeShare} disabled={!shareBlob}><Share2 size={20}/>{t('Share with another app')}</button>}
          <button type="button" onClick={copyImage} disabled={!shareBlob||!navigator.clipboard?.write}><Copy size={20}/>{t('Copy image')}</button>
          <button type="button" onClick={()=>void download()}><ArrowDownToLine size={20}/>{t('Save image')}</button>
          {mediaMessage&&<button type="button" onClick={()=>openMessageAction('forward')}><Forward size={20}/>{t('Forward in SoraChat')}</button>}
        </div>}
        {menu==='edit'&&<div className="sora-pv-editor">
          <p>{t('Rotate or crop a copy. The original message will not change.')}</p>
          <div className="sora-pv-editor-preview"><img src={url} alt={photo.file.name} style={{transform:`rotate(${rotation}deg)`,clipPath:cropSquare?'inset(15% 15%)':'none'}}/></div>
          <div className="sora-pv-editor-tools"><button type="button" onClick={()=>setRotation(r=>(r+270)%360)}><RotateCcw size={19}/>{t('Rotate left')}</button><button type="button" onClick={()=>setRotation(r=>(r+90)%360)}><RotateCw size={19}/>{t('Rotate right')}</button><button type="button" aria-pressed={cropSquare} onClick={()=>setCropSquare(c=>!c)}><Crop size={19}/>{t('Square crop')}</button></div>
          <button type="button" className="sora-pv-editor-save" onClick={editSave} disabled={working}><ArrowDownToLine size={20}/>{t('Save edited copy')}</button>
        </div>}
      </section>
    </div>}
  </div>,document.body);
}
