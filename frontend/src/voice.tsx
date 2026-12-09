import React,{useEffect,useRef,useState} from 'react';
import {Mic,Pause,Play} from 'lucide-react';
import {t} from './lang';
import type {FileMeta} from './model';

// Browser-native HTMLAudioElement handles streaming/range requests and decoding.
// This UI deliberately does not convert the playback stream to base64 or buffer
// the complete clip before allowing Play.
const BARS=39;
const waveformCache=new Map<string,number[]>();
const fallback=(key:string)=>{
  let seed=2166136261;
  for(const char of key)seed=Math.imul(seed^char.charCodeAt(0),16777619)>>>0;
  return Array.from({length:BARS},(_,i)=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.max(.16,Math.min(.95,.18+(seed/4294967296)*.57+Math.sin(i*.65)*.11));
  });
};
function amplitudes(buffer:AudioBuffer){
  const samples=buffer.getChannelData(0),stride=Math.max(1,Math.floor(samples.length/BARS));
  const peaks=Array.from({length:BARS},(_,bar)=>{
    const begin=bar*stride,end=Math.min(samples.length,(bar+1)*stride);
    let peak=0;
    // Sample at most 180 values in each bucket, keeping analysis inexpensive.
    for(let i=begin;i<end;i+=Math.max(1,Math.ceil((end-begin)/180)))peak=Math.max(peak,Math.abs(samples[i]));
    return peak;
  });
  const max=Math.max(.02,...peaks);
  return peaks.map(value=>Math.max(.13,Math.min(1,Math.sqrt(value/max))));
}
function displayTime(seconds:number){
  if(!Number.isFinite(seconds)||seconds<0)return '0:00';
  const s=Math.floor(seconds);
  return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;
}

export function VoicePlayer({file}:{file:FileMeta}){
  const url='/api/files/'+encodeURIComponent(file.id);
  const audio=useRef<HTMLAudioElement>(null);
  const playerToken=useRef(Symbol('voice-player'));
  const [playing,setPlaying]=useState(false),[loading,setLoading]=useState(false);
  const [duration,setDuration]=useState(0),[position,setPosition]=useState(0);
  const [speed,setSpeed]=useState(1),[error,setError]=useState(false);
  const [bars,setBars]=useState<number[]>(()=>waveformCache.get(file.id)||fallback(file.id));
  const [analyze,setAnalyze]=useState(false);
  const source=useRef<HTMLDivElement>(null);
  const seekRef=useRef(false);

  // Decode actual amplitudes only *after the first Play*, never on timeline load.
  // A chat with dozens of voice messages must not fetch whole recordings just
  // to draw preview bars. Playback remains native and starts independently.
  useEffect(()=>{
    const node=source.current;
    if(!analyze||!node||waveformCache.has(file.id)||file.size>2_000_000||typeof IntersectionObserver==='undefined')return;
    const controller=new AbortController();let context:AudioContext|null=null,disposed=false;
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(x=>x.isIntersecting))return;
      observer.disconnect();
      const task=async()=>{
        try{
          const response=await fetch(url,{credentials:'same-origin',signal:controller.signal});
          if(!response.ok||disposed)return;
          const bytes=await response.arrayBuffer();
          if(disposed||typeof window.AudioContext==='undefined')return;
          context=new AudioContext();
          const decoded=await context.decodeAudioData(bytes);
          if(disposed)return;
          const result=amplitudes(decoded);
          waveformCache.set(file.id,result);
          // Bound retained waveform metadata in long-lived sessions.
          if(waveformCache.size>180)waveformCache.delete(waveformCache.keys().next().value!);
          setBars(result);
        }catch{/* MediaRecorder codecs vary: fallback waveform is safe. */}
        finally{context?.close().catch(()=>{});}
      };
      // Do not compete with first paint or the initial audio metadata request.
      const id=setTimeout(()=>{if(!disposed)void task();},650);
      timeout=id;
    },{rootMargin:'40px'});
    let timeout:ReturnType<typeof setTimeout>|undefined;
    observer.observe(node);
    return()=>{disposed=true;observer.disconnect();clearTimeout(timeout);controller.abort();context?.close().catch(()=>{});};
  },[analyze,file.id,file.size,url]);

  useEffect(()=>{
    const stopOthers=(event:Event)=>{
      if((event as CustomEvent<symbol>).detail!==playerToken.current)audio.current?.pause();
    };
    document.addEventListener('sorachat-voice-play',stopOthers);
    return()=>{document.removeEventListener('sorachat-voice-play',stopOthers);audio.current?.pause();};
  },[file.id]);

  async function toggle(){
    const element=audio.current;
    if(!element)return;
    if(!element.paused){element.pause();return;}
    setError(false);setLoading(true);setAnalyze(true);
    document.dispatchEvent(new CustomEvent('sorachat-voice-play',{detail:playerToken.current}));
    try{element.playbackRate=speed;await element.play();}
    catch{setError(true);setPlaying(false);setLoading(false);}
  }
  function seek(value:number){
    const element=audio.current;
    if(!element||!Number.isFinite(element.duration)||element.duration<=0)return;
    element.currentTime=Math.max(0,Math.min(element.duration,value));
    setPosition(element.currentTime);
  }
  function changeRate(){
    const next=speed===1?1.5:speed===1.5?2:1;
    setSpeed(next);
    if(audio.current)audio.current.playbackRate=next;
  }
  const progress=duration>0?Math.max(0,Math.min(1,position/duration)):0;
  return <div className="voice-player" ref={source} dir="ltr">
    <audio ref={audio} src={url} preload="metadata"
      onLoadedMetadata={e=>setDuration(Number.isFinite(e.currentTarget.duration)?e.currentTarget.duration:0)}
      onDurationChange={e=>setDuration(Number.isFinite(e.currentTarget.duration)?e.currentTarget.duration:0)}
      onTimeUpdate={e=>{if(!seekRef.current)setPosition(e.currentTarget.currentTime);}}
      onPlay={()=>{setPlaying(true);setLoading(false);setError(false);}}
      onPlaying={()=>setLoading(false)} onWaiting={()=>setLoading(true)}
      onPause={()=>{setPlaying(false);setLoading(false);}}
      onEnded={()=>{setPlaying(false);setPosition(0);if(audio.current)audio.current.currentTime=0;}}
      onError={()=>{setError(true);setLoading(false);setPlaying(false);}}/>
    <button className="voice-play" type="button" onClick={toggle} aria-label={t(playing?'Pause voice message':'Play voice message')} title={t(playing?'Pause voice message':'Play voice message')}>
      {loading?<span className="voice-buffering"/>:playing?<Pause size={20} fill="currentColor"/>:<Play size={20} fill="currentColor"/>}
    </button>
    <div className="voice-content">
      <div className="voice-waveform" style={{'--voice-progress':`${progress*100}%`} as React.CSSProperties}>
        <div className="voice-bars" aria-hidden="true">{bars.map((height,i)=><i key={i} style={{height:`${Math.round(4+height*24)}px`,background:i/BARS<=progress?'var(--accent)':'var(--muted)'}}/>)}</div>
        <input aria-label={t('Seek voice message')} type="range" min={0} max={Math.max(duration,.001)} step="0.01" value={Math.min(position,Math.max(duration,.001))}
          onPointerDown={()=>{seekRef.current=true;}} onPointerUp={()=>{seekRef.current=false;}}
          onChange={e=>seek(Number(e.target.value))} disabled={!duration}/>
      </div>
      <div className="voice-meta"><time>{displayTime(playing||position>0?position:duration)}</time>
        <span className="voice-meta-caption">{error?t('Audio unavailable'):t('Voice message')}</span>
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
