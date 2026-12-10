import React,{useEffect,useRef,useState} from 'react';
import {Mic,Pause,Play} from 'lucide-react';
import {t} from './lang';
import type {FileMeta} from './model';
import {adjacentVoice,type VoiceQueueEntry} from './voiceQueue';

// A single, reusable HTMLAudioElement is shared by all voice bubbles. On iOS,
// replacing the source of the SAME unlocked element also gives consecutive
// messages a better chance of playing under the browser's gesture policy.
// A second independent audio element is never started for the next message.
const BARS=39;
const MAX_BLOB=8*1024*1024;
const MAX_CACHE_BYTES=16*1024*1024;
const STALL_MS=2800;
const fallback=(key:string)=>{
  let seed=2166136261;
  for(const char of key)seed=Math.imul(seed^char.charCodeAt(0),16777619)>>>0;
  return Array.from({length:BARS},(_,i)=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.max(.16,Math.min(.95,.18+(seed/4294967296)*.57+Math.sin(i*.65)*.11));
  });
};
function displayTime(seconds:number){
  if(!Number.isFinite(seconds)||seconds<0)return '0:00';
  const s=Math.floor(seconds);
  return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;
}
function clamp(value:number,max:number){return Math.max(0,Math.min(value,max));}
function recordedDuration(name:string){
  const match=/^voice-\d+-(\d{3,9})ms\./i.exec(name);
  return match?Number(match[1])/1000:0;
}
function mediaDuration(element:HTMLAudioElement,recorded:number){
  if(Number.isFinite(element.duration)&&element.duration>0)return element.duration;
  if(recorded>0)return recorded;
  try{const ranges=element.seekable;if(ranges.length){const end=ranges.end(ranges.length-1);if(Number.isFinite(end)&&end>0)return end;}}catch{}
  return 0;
}
type PlayerState={playing:boolean;loading:boolean;position:number;duration:number;speed:number;error:boolean};
const idle=(file:FileMeta,speed=1):PlayerState=>({playing:false,loading:false,position:0,duration:recordedDuration(file.name),speed,error:false});
type Track={key:string;file:FileMeta};

class SharedVoiceEngine {
  private audio:HTMLAudioElement|null=null;
  private track:Track|null=null;
  private state:PlayerState|null=null;
  private listeners=new Map<string,Set<()=>void>>();
  private sequence:VoiceQueueEntry[]=[];
  private sequenceRoom:string|null=null;
  private wanted=false;
  private usingBlob=false;
  private didFallback=false;
  private recovering=false;
  private pendingSeek:number|null=null;
  private rate=1;
  private session=0;
  private lastProgressAt=0;
  private lastProgressPosition=0;
  private monitor:ReturnType<typeof setInterval>|null=null;
  private clock=0;
  private cache=new Map<string,{url:string;bytes:number}>();
  private pending=new Map<string,{promise:Promise<string|null>;controller:AbortController}>();
  private quietPrefetches=0;
  private cacheBytes=0;
  private cacheEpoch=0;

  private emit(previous:string|null=null){
    const keys=new Set([previous,this.track?.key??null]);
    for(const key of keys)if(key)for(const listener of this.listeners.get(key)??[])listener();
  }
  private change(patch:Partial<PlayerState>){
    if(!this.state)return;
    if(Object.entries(patch).every(([key,value])=>(this.state as unknown as Record<string,unknown>)[key]===value))return;
    this.state={...this.state,...patch};
    this.emit();
  }
  subscribe(key:string,listener:()=>void){
    let subscribers=this.listeners.get(key);
    if(!subscribers){subscribers=new Set();this.listeners.set(key,subscribers);}
    subscribers.add(listener);
    return ()=>{subscribers!.delete(listener);if(!subscribers!.size)this.listeners.delete(key);};
  }
  get(key:string,file:FileMeta):PlayerState{
    return key===this.track?.key&&this.state?this.state:idle(file,this.rate);
  }
  updateSequence(roomId:string,queue:VoiceQueueEntry[],enabled:boolean){
    this.sequenceRoom=roomId;
    this.sequence=enabled?queue:[];
    // Deleting an actively playing voice should stop it immediately.
    if(this.track&&queue.some(item=>item.messageId===this.track?.key&&item.voice===null))this.stop();
  }
  leaveRoom(roomId:string){
    if(this.sequenceRoom!==roomId)return;
    this.stop();
    this.sequenceRoom=null;this.sequence=[];
    ++this.cacheEpoch; // An in-flight private download must not outlive this room.
    for(const {controller} of this.pending.values())controller.abort();
    this.pending.clear();
    for(const cached of this.cache.values())URL.revokeObjectURL(cached.url);
    this.cache.clear();this.cacheBytes=0;this.quietPrefetches=0;
  }
  stop(){
    const previous=this.track?.key??null;
    ++this.session;
    this.wanted=false;
    if(this.audio){this.audio.pause();this.audio.removeAttribute('src');this.audio.load();}
    this.track=null;this.state=null;this.pendingSeek=null;this.didFallback=false;this.recovering=false;
    this.stopClock();this.emit(previous);
    if('mediaSession' in navigator){try{navigator.mediaSession.metadata=null;}catch{}}
  }
  private ensureAudio(){
    if(this.audio)return this.audio;
    const element=new Audio();element.preload='auto';
    element.addEventListener('loadedmetadata',()=>{this.refreshDuration();this.applyPendingSeek();});
    element.addEventListener('durationchange',()=>this.refreshDuration());
    element.addEventListener('canplay',()=>{this.refreshDuration();this.applyPendingSeek();});
    element.addEventListener('timeupdate',()=>this.progress());
    element.addEventListener('playing',()=>{
      if(!this.track||!this.wanted)return;
      this.lastProgressAt=performance.now();this.lastProgressPosition=element.currentTime;
      this.change({playing:true,loading:false,error:false});this.startClock();
    });
    element.addEventListener('waiting',()=>{if(this.wanted)this.change({loading:true});});
    element.addEventListener('stalled',()=>{if(this.wanted)this.change({loading:true});});
    element.addEventListener('seeking',()=>{this.lastProgressAt=performance.now();if(this.wanted)this.change({loading:true});});
    element.addEventListener('seeked',()=>{this.lastProgressAt=performance.now();this.progress();if(!element.paused)this.change({loading:false});});
    element.addEventListener('pause',()=>{if(!this.wanted)this.change({playing:false,loading:false});});
    element.addEventListener('ended',()=>this.ended());
    element.addEventListener('error',()=>{if(this.track&&this.wanted&&!this.recovering)void this.recover();});
    this.audio=element;
    return element;
  }
  private refreshDuration(){
    if(!this.track||!this.audio)return;
    const length=mediaDuration(this.audio,recordedDuration(this.track.file.name));
    if(length>0)this.change({duration:length});
  }
  private applyPendingSeek(){
    if(!this.audio||this.pendingSeek===null||this.audio.readyState<1)return;
    const target=this.pendingSeek;
    try{this.audio.currentTime=target;this.pendingSeek=null;}
    catch{/* wait for a seekable media timeline */}
  }
  private progress(){
    if(!this.audio||!this.track)return;
    const position=this.audio.currentTime;
    if(!Number.isFinite(position)||position<0)return;
    if(Math.abs(position-this.lastProgressPosition)>.04){
      this.lastProgressAt=performance.now();this.lastProgressPosition=position;
    }
    this.change({position});
  }
  private stopClock(){
    if(this.clock){cancelAnimationFrame(this.clock);this.clock=0;}
    if(this.monitor!==null){clearInterval(this.monitor);this.monitor=null;}
  }
  private startClock(){
    if(!this.clock){
      const tick=()=>{
        this.clock=0;
        if(this.wanted&&this.audio&&!this.audio.paused){this.progress();this.clock=requestAnimationFrame(tick);}
      };
      this.clock=requestAnimationFrame(tick);
    }
    if(this.monitor===null)this.monitor=setInterval(()=>{
      if(!this.track||!this.wanted||document.hidden||!this.audio)return;
      if(this.audio.seeking||this.recovering)return;
      if(this.audio.paused&&this.state?.playing){
        this.wanted=false;this.stopClock();this.change({playing:false,loading:false});return;
      }
      this.progress();
      if(performance.now()-this.lastProgressAt>STALL_MS)void this.recover();
    },380);
  }
  private updateMediaSession(){
    if(!('mediaSession' in navigator))return;
    try{
      navigator.mediaSession.metadata=new MediaMetadata({title:'Voice message',artist:'SoraChat',album:'SoraChat'});
      navigator.mediaSession.setActionHandler('play',()=>{if(this.track&&!this.wanted)this.resume();});
      navigator.mediaSession.setActionHandler('pause',()=>this.pause());
      navigator.mediaSession.setActionHandler('seekto',event=>{if(typeof event.seekTime==='number')this.seek(event.seekTime);});
      navigator.mediaSession.setActionHandler('seekbackward',event=>this.seek((this.state?.position??0)-(event.seekOffset??10)));
      navigator.mediaSession.setActionHandler('seekforward',event=>this.seek((this.state?.position??0)+(event.seekOffset??10)));
    }catch{/* Media Session is optional, particularly on older Safari */}
  }
  private cacheUrl(file:FileMeta){
    const cached=this.cache.get(file.id);
    if(!cached)return null;
    // Refresh insertion order for LRU eviction.
    this.cache.delete(file.id);this.cache.set(file.id,cached);
    return cached.url;
  }
  private async cacheFile(file:FileMeta):Promise<string|null>{
    if(file.size<=0||file.size>MAX_BLOB||!/^audio\//.test(file.type))return null;
    const cached=this.cacheUrl(file);if(cached)return cached;
    const pending=this.pending.get(file.id);if(pending)return pending.promise;
    const controller=new AbortController();
    const epoch=this.cacheEpoch;
    const timeout=setTimeout(()=>controller.abort(),9000);
    const promise=(async()=>{
      try{
        const response=await fetch('/api/files/'+encodeURIComponent(file.id),{
          credentials:'same-origin',cache:'no-store',signal:controller.signal
        });
        if(!response.ok||!response.headers.get('content-type')?.startsWith('audio/'))return null;
        // A truncated 200 response is never accepted as a playable local file.
        const raw=await response.arrayBuffer();
        if(raw.byteLength!==file.size||raw.byteLength>MAX_BLOB||epoch!==this.cacheEpoch)return null;
        const blob=new Blob([raw],{type:file.type.split(';')[0]});
        const url=URL.createObjectURL(blob);
        while(this.cacheBytes+raw.byteLength>MAX_CACHE_BYTES&&this.cache.size){
          const oldest=this.cache.entries().next().value as [string,{url:string;bytes:number}]|undefined;
          if(!oldest)break;
          if(this.audio?.src===oldest[1].url){
            // Do not revoke a source that is currently playing.
            this.cache.delete(oldest[0]);this.cache.set(oldest[0],oldest[1]);
            if(this.cache.size===1)break;
            continue;
          }
          this.cache.delete(oldest[0]);this.cacheBytes-=oldest[1].bytes;URL.revokeObjectURL(oldest[1].url);
        }
        this.cache.set(file.id,{url,bytes:raw.byteLength});this.cacheBytes+=raw.byteLength;
        return url;
      }catch{return null;}
      finally{
        clearTimeout(timeout);
        if(this.pending.get(file.id)?.controller===controller)this.pending.delete(file.id);
      }
    })();
    this.pending.set(file.id,{promise,controller});return promise;
  }
  warm(file:FileMeta,background=false){
    if(background){
      if(this.quietPrefetches>=3||file.size>1_500_000)return;
      if(!this.cache.has(file.id)&&!this.pending.has(file.id))this.quietPrefetches++;
    }
    void this.cacheFile(file);
  }
  private warmNext(){
    if(!this.track)return;
    const next=adjacentVoice(this.sequence,this.track.key);
    if(next?.voice)this.warm(next.voice);
  }
  private useSource(file:FileMeta){
    const element=this.ensureAudio();
    const blob=this.cacheUrl(file);
    this.usingBlob=Boolean(blob);
    element.src=blob??'/api/files/'+encodeURIComponent(file.id);
    element.preload='auto';element.playbackRate=this.rate;
    element.load();
  }
  private playNow(){
    const element=this.ensureAudio();
    this.lastProgressAt=performance.now();this.lastProgressPosition=element.currentTime||0;
    this.change({loading:true,error:false});this.startClock();
    // Called synchronously by the user's click OR from 'ended' on the same
    // unlocked audio element. Do not await a fetch before this play().
    const ticket=this.session;
    try{
      const promise=element.play();
      if(promise)void promise.catch(error=>{
        if(this.session!==ticket||!this.wanted)return;
        if(error?.name==='AbortError')return; // source replaced during recovery
        if(error?.name==='NotAllowedError'){this.fail();return;}
        // Network/decoder failures may reject play() before `error` fires.
        // Try one verified local copy; if already recovering, let it complete.
        if(!this.recovering)void this.recover();
      });
    }catch{void this.recover();}
  }
  private startTrack(key:string,file:FileMeta){
    ++this.session;
    const previous=this.track?.key??null;
    this.audio?.pause();this.stopClock();
    this.track={key,file};this.state={...idle(file,this.rate),loading:true};
    this.wanted=true;this.didFallback=false;this.recovering=false;this.pendingSeek=null;
    this.emit(previous);
    this.useSource(file);this.updateMediaSession();this.playNow();this.warmNext();
  }
  toggle(key:string,file:FileMeta){
    if(this.track?.key!==key||this.state?.error){this.startTrack(key,file);return;}
    if(this.wanted){this.pause();return;}
    this.resume();
  }
  private resume(){
    if(!this.track)return;
    const element=this.ensureAudio();
    const length=this.state?.duration||0;
    if(element.ended||(length>0&&element.currentTime>=length-.13))this.seek(0);
    this.wanted=true;this.playNow();
  }
  private pause(){
    this.wanted=false;this.audio?.pause();this.stopClock();
    this.change({playing:false,loading:false});
  }
  seek(target:number){
    if(!this.track||!this.audio)return;
    const seconds=this.state?.duration||0;if(seconds<=0)return;
    const time=clamp(target,seconds);
    this.change({position:time});this.lastProgressAt=performance.now();this.lastProgressPosition=time;
    if(this.audio.readyState<1){this.pendingSeek=time;return;}
    try{this.audio.currentTime=time;}catch{this.pendingSeek=time;}
  }
  // Scrubbing a different bubble must never seek the PREVIOUS active voice.
  // Selecting and seeking happen in the same pointer/key gesture.
  seekTrack(key:string,file:FileMeta,target:number){
    if(this.track?.key!==key)this.startTrack(key,file);
    this.seek(target);
  }
  changeRate(){
    this.rate=this.rate===1?1.5:this.rate===1.5?2:1;
    if(this.audio)this.audio.playbackRate=this.rate;
    this.change({speed:this.rate});
  }
  private async recover(){
    if(!this.track||!this.wanted||this.recovering)return;
    if(this.didFallback){this.fail();return;}
    this.didFallback=true;this.recovering=true;
    const {file}=this.track,ticket=this.session;
    const at=this.audio?.currentTime??0;
    this.change({loading:true});
    try{
      const blob=await this.cacheFile(file);
      if(ticket!==this.session||!this.track||!this.wanted)return;
      if(!blob){this.fail();return;}
      // Do not rewind a stream that recovered naturally during the download.
      if(!this.audio?.ended&&(this.audio?.currentTime??0)>at+.4){
        this.didFallback=false;this.change({loading:false});return;
      }
      const element=this.ensureAudio();
      element.pause();this.usingBlob=true;
      this.pendingSeek=Math.max(0,at-.08);
      element.src=blob;element.load();element.playbackRate=this.rate;
      this.applyPendingSeek();this.lastProgressAt=performance.now();
      this.playNow();
    }finally{this.recovering=false;this.lastProgressAt=performance.now();}
  }
  private fail(){
    this.wanted=false;this.audio?.pause();this.stopClock();
    this.change({playing:false,loading:false,error:true});
  }
  private ended(){
    if(!this.track||!this.wanted)return;
    const {key,file}=this.track;
    const expected=recordedDuration(file.name),actual=this.audio?.currentTime??0;
    // A media response that ends at 0:01 of a 0:15 recording is not success.
    // Recover the missing audio once; never auto-advance a truncated clip.
    if(expected>=4&&actual<expected-Math.max(1.4,expected*.20)){
      if(!this.didFallback){void this.recover();return;}
      this.fail();return;
    }
    const next=adjacentVoice(this.sequence,key);
    if(next?.voice){this.startTrack(next.messageId,next.voice);return;}
    this.wanted=false;this.stopClock();
    this.change({playing:false,loading:false,position:this.state?.duration??actual});
  }
}
export const voiceEngine=new SharedVoiceEngine();

export function VoicePlayer({file,messageId}:{file:FileMeta;messageId?:string}){
  const key=messageId??file.id;
  const [state,setState]=useState<PlayerState>(()=>voiceEngine.get(key,file));
  const waveform=useRef<HTMLDivElement>(null);
  const dragging=useRef<number|null>(null);
  const [preview,setPreview]=useState<number|null>(null);
  const bars=React.useMemo(()=>fallback(file.id),[file.id]);
  useEffect(()=>{
    setState(voiceEngine.get(key,file));
    return voiceEngine.subscribe(key,()=>setState(voiceEngine.get(key,file)));
  },[key,file.id]);
  useEffect(()=>{
    const element=waveform.current;if(!element)return;
    if(!('IntersectionObserver' in window))return;
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(entry=>entry.isIntersecting)){
        voiceEngine.warm(file,true);observer.disconnect();
      }
    },{rootMargin:'35px'});
    observer.observe(element);return()=>observer.disconnect();
  },[file.id]);
  function pointerTime(event:React.PointerEvent<HTMLDivElement>){
    const bounds=event.currentTarget.getBoundingClientRect();
    return state.duration>0&&bounds.width>0?clamp((event.clientX-bounds.left)/bounds.width,1)*state.duration:0;
  }
  function onScrubStart(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(state.duration<=0||(event.pointerType==='mouse'&&event.button!==0))return;
    event.preventDefault();dragging.current=event.pointerId;
    try{event.currentTarget.setPointerCapture(event.pointerId);}catch{}
    setPreview(pointerTime(event));
  }
  function onScrubMove(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(dragging.current===event.pointerId){event.preventDefault();setPreview(pointerTime(event));}
  }
  function onScrubEnd(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();if(dragging.current!==event.pointerId)return;
    const time=pointerTime(event);dragging.current=null;setPreview(null);
    voiceEngine.seekTrack(key,file,time);
    try{event.currentTarget.releasePointerCapture(event.pointerId);}catch{}
  }
  function onScrubCancel(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();if(dragging.current===event.pointerId){dragging.current=null;setPreview(null);}
  }
  function onScrubKey(event:React.KeyboardEvent<HTMLDivElement>){
    const increments=Math.max(1,Math.min(5,state.duration/20));
    let target:number;
    if(event.key==='ArrowLeft'||event.key==='ArrowDown')target=(preview??state.position)-increments;
    else if(event.key==='ArrowRight'||event.key==='ArrowUp')target=(preview??state.position)+increments;
    else if(event.key==='Home')target=0;
    else if(event.key==='End')target=state.duration;
    else return;
    event.preventDefault();event.stopPropagation();voiceEngine.seekTrack(key,file,target);
  }
  const shown=preview??state.position;
  const progress=state.duration>0?clamp(shown/state.duration,1):0;
  return <div className="voice-player" dir="ltr">
    <button className="voice-play" type="button" onClick={()=>voiceEngine.toggle(key,file)}
      onPointerEnter={()=>voiceEngine.warm(file)} onTouchStart={()=>voiceEngine.warm(file)}
      onPointerDown={event=>event.stopPropagation()}
      aria-label={t(state.playing?'Pause voice message':'Play voice message')} title={t(state.playing?'Pause voice message':'Play voice message')}>
      {state.loading?<span className="voice-buffering"/>:state.playing?<Pause size={20} fill="currentColor"/>:<Play size={20} fill="currentColor"/>}
    </button>
    <div className="voice-content">
      <div className={'voice-waveform'+(state.duration>0?' can-seek':'')} ref={waveform}
        style={{'--voice-progress':`${progress*100}%`} as React.CSSProperties}
        role="slider" tabIndex={state.duration>0?0:-1} aria-disabled={state.duration<=0}
        aria-label={t('Seek voice message')} aria-valuemin={0} aria-valuemax={Math.max(0,Math.floor(state.duration))}
        aria-valuenow={Math.floor(shown)} aria-valuetext={displayTime(shown)}
        onPointerDown={onScrubStart} onPointerMove={onScrubMove} onPointerUp={onScrubEnd}
        onPointerCancel={onScrubCancel} onKeyDown={onScrubKey}
        onClick={event=>event.stopPropagation()} onContextMenu={event=>event.stopPropagation()}>
        <div className="voice-bars" aria-hidden="true">{bars.map((height,i)=><i key={i} style={{height:`${Math.round(4+height*24)}px`}}/>)}</div>
        <div className="voice-wave-fill" aria-hidden="true"><div className="voice-bars">{bars.map((height,i)=><i key={i} style={{height:`${Math.round(4+height*24)}px`}}/>)}</div></div>
        {progress>0&&<span className="voice-playhead" aria-hidden="true"/>}
      </div>
      <div className="voice-meta"><time>{displayTime(state.playing||state.loading||shown>0?shown:state.duration)}</time>
        <span className="voice-meta-caption">{state.error?t('Audio unavailable'):state.loading?t('Loading…'):t('Voice message')}</span>
        <button type="button" className="voice-speed" onClick={()=>voiceEngine.changeRate()} aria-label={t('Playback speed')} title={t('Playback speed')}>{state.speed}×</button>
      </div>
    </div>
  </div>;
}

export function LiveVoiceWaveform({stream,paused}:{stream:MediaStream|null;paused:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    if(!stream||!canvas.current)return;
    const node=canvas.current;
    const AudioCtx=window.AudioContext;
    if(!AudioCtx)return;
    const context=new AudioCtx();
    const input=context.createMediaStreamSource(stream),analyser=context.createAnalyser();
    analyser.fftSize=1024;input.connect(analyser);
    const data=new Uint8Array(analyser.fftSize);
    const ctx=node.getContext('2d');
    let frame=0,lastPaint=0,ended=false;
    const draw=(now:number)=>{
      if(ended)return;
      frame=requestAnimationFrame(draw);
      if(now-lastPaint<50||!ctx)return;
      lastPaint=now;
      const width=node.clientWidth,height=node.clientHeight;
      if(!width||!height)return;
      const dpr=Math.min(window.devicePixelRatio||1,2);
      if(node.width!==Math.round(width*dpr)||node.height!==Math.round(height*dpr)){
        node.width=Math.round(width*dpr);node.height=Math.round(height*dpr);
      }
      ctx.setTransform(dpr,0,0,dpr,0,0);
      ctx.clearRect(0,0,width,height);
      if(!paused)analyser.getByteTimeDomainData(data);
      ctx.fillStyle=getComputedStyle(node).color;
      const count=38,step=width/count;
      for(let i=0;i<count;i++){
        let peak=0;
        const start=Math.floor(i*data.length/count),end=Math.floor((i+1)*data.length/count);
        for(let j=start;j<end;j+=3)peak=Math.max(peak,Math.abs(data[j]-128)/128);
        const bar=Math.max(3,Math.min(height-3,3+(paused?0:peak)*height*2.7));
        ctx.beginPath();ctx.roundRect(i*step+1,(height-bar)/2,Math.max(2,step-3),bar,2);ctx.fill();
      }
    };
    frame=requestAnimationFrame(draw);
    return()=>{ended=true;cancelAnimationFrame(frame);input.disconnect();analyser.disconnect();context.close().catch(()=>{});};
  },[stream,paused]);
  return <canvas className="voice-live-wave" ref={canvas} aria-hidden="true"/>;
}

// Original, very short UI feedback clicks (not a recording or a music sample).
// Never let audio feedback interfere with recording or sending a message.
let feedbackContext:AudioContext|null=null;
export function unlockVoiceFeedback(){
  try{
    feedbackContext??=new AudioContext();
    if(feedbackContext.state==='suspended')void feedbackContext.resume().catch(()=>{});
  }catch{}
}
export function voiceFeedback(kind:'start'|'lock'|'finish'){
  try{
    const context=feedbackContext;
    if(!context||context.state!=='running')return;
    const at=context.currentTime+.006;
    const osc=context.createOscillator(),gain=context.createGain();
    osc.type='sine';osc.frequency.setValueAtTime(kind==='finish'?620:kind==='lock'?950:880,at);
    osc.frequency.exponentialRampToValueAtTime(kind==='finish'?410:670,at+.075);
    gain.gain.setValueAtTime(.0001,at);
    gain.gain.exponentialRampToValueAtTime(.065,at+.008);
    gain.gain.exponentialRampToValueAtTime(.0001,at+.09);
    osc.connect(gain);gain.connect(context.destination);
    osc.start(at);osc.stop(at+.095);
    osc.onended=()=>{osc.disconnect();gain.disconnect();};
  }catch{}
}
