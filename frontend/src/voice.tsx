import React,{useEffect,useRef,useState} from 'react';
import {Mic,Pause,Play} from 'lucide-react';
import {t} from './lang';
import type {FileMeta} from './model';

// Browser-native HTMLAudioElement handles streaming/range requests and decoding.
// This UI deliberately does not convert the playback stream to base64 or buffer
// the complete clip before allowing Play.
const BARS=39;
// Preview peaks are intentionally stable. Unlike the previous implementation,
// playing a message never downloads and decodes a SECOND copy of the audio.
// The highlighted timeline and playhead are tied to the real media currentTime.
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
  const seekable=element.seekable;
  try{if(seekable.length){const end=seekable.end(seekable.length-1);if(Number.isFinite(end)&&end>0)return end;}}catch{}
  return 0;
}

export function VoicePlayer({file}:{file:FileMeta}){
  const url='/api/files/'+encodeURIComponent(file.id);
  const audio=useRef<HTMLAudioElement>(null);
  const playerToken=useRef(Symbol('voice-player'));
  const recorded=recordedDuration(file.name);
  const [playing,setPlaying]=useState(false),[loading,setLoading]=useState(false);
  const [duration,setDuration]=useState(recorded),[position,setPosition]=useState(0);
  const [speed,setSpeed]=useState(1),[error,setError]=useState(false);
  const [preview,setPreview]=useState<number|null>(null);
  const [preload,setPreload]=useState(false);
  const waveform=useRef<HTMLDivElement>(null);
  const dragging=useRef<number|null>(null);
  const pendingSeek=useRef<number|null>(null);
  const probeStarted=useRef(false);
  const probing=useRef(false);
  const probeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const bars=React.useMemo(()=>fallback(file.id),[file.id]);

  // Metadata requests on every audio message were flooding the private media
  // endpoint (and forcing Base64 decoding). Only nearby clips can preload.
  useEffect(()=>{
    const element=waveform.current;
    if(!element)return;
    if(typeof IntersectionObserver==='undefined'){setPreload(true);return;}
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(entry=>entry.isIntersecting)){
        setPreload(true);
        observer.disconnect();
      }
    },{rootMargin:'100px'});
    observer.observe(element);
    return()=>observer.disconnect();
  },[file.id]);

  // Retain one active voice at a time, including when the chat is re-rendered.
  useEffect(()=>{
    const stopOthers=(event:Event)=>{
      if((event as CustomEvent<symbol>).detail!==playerToken.current)audio.current?.pause();
    };
    document.addEventListener('sorachat-voice-play',stopOthers);
    return()=>{document.removeEventListener('sorachat-voice-play',stopOthers);clearTimeout(probeTimer.current);audio.current?.pause();};
  },[file.id]);

  // timeupdate fires only a few times per second. A lightweight animation
  // frame clock keeps the waveform moving smoothly even on longer recordings.
  useEffect(()=>{
    if(!playing)return;
    let frame=0,last=0;
    const tick=(now:number)=>{
      const element=audio.current;
      if(!element||element.paused)return;
      if(now-last>=45){
        last=now;
        if(dragging.current===null)setPosition(element.currentTime);
      }
      frame=requestAnimationFrame(tick);
    };
    frame=requestAnimationFrame(tick);
    return()=>cancelAnimationFrame(frame);
  },[playing]);

  function endProbe(element:HTMLAudioElement){
    if(!probing.current)return;
    probing.current=false;
    clearTimeout(probeTimer.current);
    if(element.paused){
      try{element.currentTime=0;}catch{}
      setPosition(0);
    }
  }
  function probeLegacyWebM(element:HTMLAudioElement){
    // Legacy MediaRecorder WebM files have no duration in their filename, and
    // Chromium reports Infinity even after metadata is loaded. Seeking to the
    // end once, *while paused*, discovers the real duration without another
    // network download. Restore position immediately on durationchange.
    if(recorded||probeStarted.current||!element.paused||Number.isFinite(element.duration)||!file.type.includes('webm'))return;
    probeStarted.current=true;
    probing.current=true;
    try{element.currentTime=1e9;}
    catch{probing.current=false;return;}
    probeTimer.current=setTimeout(()=>endProbe(element),800);
  }
  function refreshDuration(element:HTMLAudioElement){
    const seconds=mediaDuration(element,recorded);
    if(seconds>0){setDuration(seconds);if(probing.current)endProbe(element);}
    if(pendingSeek.current!==null&&element.readyState>=1){
      const target=pendingSeek.current;
      pendingSeek.current=null;
      try{element.currentTime=target;}catch{pendingSeek.current=target;}
    }
  }
  function commitSeek(value:number){
    const element=audio.current;
    if(!element||duration<=0)return;
    const target=clamp(value,duration);
    setPosition(target);
    if(element.readyState<1){pendingSeek.current=target;return;}
    try{element.currentTime=target;}catch{pendingSeek.current=target;}
  }
  async function toggle(){
    const element=audio.current;
    if(!element)return;
    if(!element.paused){element.pause();return;}
    // A user tap takes precedence over background metadata probing.
    if(probing.current)endProbe(element);
    setError(false);setLoading(true);setPreload(true);
    document.dispatchEvent(new CustomEvent('sorachat-voice-play',{detail:playerToken.current}));
    try{
      element.playbackRate=speed;
      // The play call stays inside the user gesture (important on iOS Safari).
      await element.play();
    }catch{setError(true);setPlaying(false);setLoading(false);}
  }
  function changeRate(){
    const next=speed===1?1.5:speed===1.5?2:1;
    setSpeed(next);
    if(audio.current)audio.current.playbackRate=next;
  }
  function pointerTime(event:React.PointerEvent<HTMLDivElement>){
    const bounds=event.currentTarget.getBoundingClientRect();
    return duration>0&&bounds.width>0?clamp((event.clientX-bounds.left)/bounds.width,1)*duration:0;
  }
  function onScrubStart(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(duration<=0||event.pointerType==='mouse'&&event.button!==0)return;
    event.preventDefault();
    dragging.current=event.pointerId;
    try{event.currentTarget.setPointerCapture(event.pointerId);}catch{}
    setPreview(pointerTime(event));
  }
  function onScrubMove(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(dragging.current===event.pointerId){event.preventDefault();setPreview(pointerTime(event));}
  }
  function onScrubEnd(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(dragging.current!==event.pointerId)return;
    const target=pointerTime(event);
    dragging.current=null;
    setPreview(null);
    commitSeek(target);
    try{event.currentTarget.releasePointerCapture(event.pointerId);}catch{}
  }
  function onScrubCancel(event:React.PointerEvent<HTMLDivElement>){
    event.stopPropagation();
    if(dragging.current===event.pointerId){dragging.current=null;setPreview(null);}
  }
  function onScrubKey(event:React.KeyboardEvent<HTMLDivElement>){
    const increments=Math.max(1,Math.min(5,duration/20));
    let target:number;
    if(event.key==='ArrowLeft'||event.key==='ArrowDown')target=(preview??position)-increments;
    else if(event.key==='ArrowRight'||event.key==='ArrowUp')target=(preview??position)+increments;
    else if(event.key==='Home')target=0;
    else if(event.key==='End')target=duration;
    else return;
    event.preventDefault();event.stopPropagation();
    commitSeek(target);
  }
  const shown=preview??position;
  const progress=duration>0?clamp(shown/duration,1):0;
  return <div className="voice-player" dir="ltr">
    <audio ref={audio} src={url} preload={preload?'metadata':'none'}
      onLoadedMetadata={e=>{refreshDuration(e.currentTarget);probeLegacyWebM(e.currentTarget);}}
      onDurationChange={e=>refreshDuration(e.currentTarget)}
      onCanPlay={e=>{refreshDuration(e.currentTarget);setError(false);}}
      onTimeUpdate={e=>{if(dragging.current===null&&!probing.current)setPosition(e.currentTarget.currentTime);}}
      onPlay={()=>{setError(false);}}
      onPlaying={()=>{setPlaying(true);setLoading(false);setError(false);}}
      onWaiting={()=>{if(!audio.current?.paused)setLoading(true);}}
      onSeeking={()=>{if(!audio.current?.paused)setLoading(true);}}
      onSeeked={e=>{if(dragging.current===null)setPosition(e.currentTarget.currentTime);setLoading(false);}}
      onPause={()=>{setPlaying(false);setLoading(false);}}
      onEnded={()=>{setPlaying(false);setLoading(false);setPosition(0);if(audio.current)audio.current.currentTime=0;}}
      onError={()=>{setError(true);setLoading(false);setPlaying(false);}}/>
    <button className="voice-play" type="button" onClick={toggle} aria-label={t(playing?'Pause voice message':'Play voice message')} title={t(playing?'Pause voice message':'Play voice message')}>
      {loading?<span className="voice-buffering"/>:playing?<Pause size={20} fill="currentColor"/>:<Play size={20} fill="currentColor"/>}
    </button>
    <div className="voice-content">
      <div className={'voice-waveform'+(duration>0?' can-seek':'')} ref={waveform}
        style={{'--voice-progress':`${progress*100}%`} as React.CSSProperties}
        role="slider" tabIndex={duration>0?0:-1} aria-disabled={duration<=0}
        aria-label={t('Seek voice message')} aria-valuemin={0} aria-valuemax={Math.max(0,Math.floor(duration))}
        aria-valuenow={Math.floor(shown)} aria-valuetext={displayTime(shown)}
        onPointerDown={onScrubStart} onPointerMove={onScrubMove} onPointerUp={onScrubEnd}
        onPointerCancel={onScrubCancel} onKeyDown={onScrubKey}
        onClick={event=>event.stopPropagation()} onContextMenu={event=>event.stopPropagation()}>
        <div className="voice-bars" aria-hidden="true">{bars.map((height,i)=><i key={i} style={{height:`${Math.round(4+height*24)}px`}}/>)}</div>
        <div className="voice-wave-fill" aria-hidden="true"><div className="voice-bars">{bars.map((height,i)=><i key={i} style={{height:`${Math.round(4+height*24)}px`}}/>)}</div></div>
        {progress>0&&<span className="voice-playhead" aria-hidden="true"/>}
      </div>
      <div className="voice-meta"><time>{displayTime(playing||loading||shown>0?shown:duration)}</time>
        <span className="voice-meta-caption">{error?t('Audio unavailable'):loading?t('Loading…'):t('Voice message')}</span>
        <button type="button" className="voice-speed" onClick={changeRate} aria-label={t('Playback speed')} title={t('Playback speed')}>{speed}×</button>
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
