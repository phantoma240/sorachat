import {StoryViewer} from './StoryViewer';
import {encodeFile} from './api';
import {AvatarViewer} from './AvatarViewer';
import {PhotoViewer} from './PhotoViewer';
import React,{useEffect,useRef,useState} from 'react';
import {Archive,ArrowDownToLine,Check,CircleHelp,Copy,Ellipsis,FileText,Folder,Forward,Heart,Image,Info,Link,MessageCircle,Paperclip,Pencil,Phone,Pin,Plus,Radio,Reply,Search,Send,Shield,Star,Trash2,UserRound,UsersRound,VolumeX,X} from 'lucide-react';
import {api,smallPhoto} from './api';
import {t,count,day,clock} from './lang';
import {Avatar,Empty,IconButton,Modal,RoomAvatar,Row,roomName,useApp} from './common';
import {SearchBox} from './sidebar';
import {MediaFile,messageLabel,reactionSet,LinkedText} from './thread';
import {AccountDialog,accountKinds} from './account';
import type {Dialog,Message,Room} from './model';

export function Dialogs({value:v}:{value:Dialog}){
  if(accountKinds.includes(v.kind))return <AccountDialog v={v}/>;
  if(['directory','group','channel','community','list','add-member','rename','broadcast'].includes(v.kind))return <Create v={v}/>;
  if(['status-new','story'].includes(v.kind))return <StatusDialog v={v}/>;
  if(v.kind==='avatar')return <AvatarScreen v={v}/>;
  if(['gallery','starred','chat-search'].includes(v.kind))return <Gallery v={v}/>;
  return <Actions v={v}/>;
}
function AvatarScreen({v}:{v:Dialog}){const {dialog}=useApp();return <AvatarViewer person={v.id||''} name={v.mode||t('Profile photo')} close={()=>dialog(v.room?{kind:'info',id:v.room}:null)}/>;}
function Create({v}:{v:Dialog}){
  const {data,dialog,run,refresh,openRoom,startCall}=useApp(), [name,setName]=useState(''),[about,setAbout]=useState(''),[q,setQ]=useState(''),[ids,choose]=useState<string[]>([]),[busy,setBusy]=useState(false);
  const operation=useRef(crypto.randomUUID());
  const close=()=>dialog(null), kind=v.kind, room=data.rooms.find(r=>r.id===v.id);
  const toggle=(id:string)=>choose(a=>a.includes(id)?a.filter(x=>x!==id):[...a,id]);
  const people=data.people.filter(p=>p.id!==data.me.id&&p.enabled&&(!room||!room.members.includes(p.id))&&(p.name+' '+p.username).toLocaleLowerCase().includes(q.toLocaleLowerCase()));
  const title=({directory:v.mode==='call'?'New call':'New chat',group:'New group',channel:'New channel',community:'New community',list:'New list','add-member':'Add members',rename:'Name',broadcast:'New broadcast'})[kind]||'Create';
  const rooms=data.rooms.filter(r=>kind==='list'?r.kind!=='channel':r.kind==='group'&&r.owner===data.me.id&&!data.communities.some(c=>c.rooms.includes(r.id)));
  async function submit(){
    if(busy)return;setBusy(true);
    try{await run(async()=>{
      if(kind==='group'||kind==='channel'){const r=await api('/rooms',{kind,title:name,members:ids});await refresh();openRoom(r.id);}
      else if(kind==='community'||kind==='list'){await api(kind==='list'?'/lists':'/communities',{title:name,about,rooms:ids});await refresh();close();}
      else if(kind==='add-member'){for(const id of ids)await api('/rooms/'+v.id,{key:'add',value:id});await refresh();dialog({kind:'info',id:v.id});}
      else if(kind==='rename'){await api('/rooms/'+v.id,{key:'title',value:name});await refresh();close();}
      else if(kind==='broadcast'){for(const id of ids){const r=await api('/rooms',{kind:'direct',members:[id]});await api('/messages',{room:r.id,body:name,client:operation.current+'-'+id});}await refresh();close();}
    });}finally{setBusy(false);}
  }
  return <Modal title={t(title)} onClose={close}>{kind==='directory'?<><SearchBox value={q} change={setQ} label="Search people"/>{!v.mode&&<div className="settings-group"><Row icon={UsersRound} label={t('New group')} onClick={()=>dialog({kind:'group'})}/><Row icon={UsersRound} label={t('New community')} onClick={()=>dialog({kind:'community'})}/><Row icon={Radio} label={t('New channel')} onClick={()=>dialog({kind:'channel'})}/><Row icon={Send} label={t('New broadcast')} onClick={()=>dialog({kind:'broadcast'})}/></div>}
    {v.mode==='call'&&data.rooms.filter(r=>r.kind==='group').map(r=><button key={r.id} className="person-row" onClick={()=>{close();startCall(r.id,false);}}><RoomAvatar room={r}/><span><b>{r.title}</b><small>{t('Voice call')}</small></span></button>)}
    <h4>{t('Members of your workspace')}</h4>{people.map(p=><button key={p.id} className="person-row" onClick={()=>run(async()=>{const r=await api('/rooms',{kind:'direct',members:[p.id]});await refresh();openRoom(r.id);if(v.mode==='call')await startCall(r.id,false);if(v.mode==='camera')dialog({kind:'capture',id:r.id});})}><Avatar p={p}/><span><b>{p.name}</b><small>{p.about||'@'+p.username}</small></span></button>)}{!people.length&&<Empty title="No results"/>}</>:<form onSubmit={e=>{e.preventDefault();submit();}}>
    {kind!=='add-member'&&<label>{t(kind==='broadcast'?'Type a message':kind==='group'?'Group name':kind==='channel'?'Channel name':kind==='community'?'Community name':kind==='list'?'List name':'Name')}<input required value={name} maxLength={kind==='broadcast'?8000:70} onChange={e=>setName(e.target.value)}/></label>}
    {kind==='community'&&<><label>{t('About')}<textarea value={about} onChange={e=>setAbout(e.target.value)} maxLength={320}/></label><p>{t('Choose groups you manage.')}</p></>}
    {['group','add-member','broadcast'].includes(kind)&&<><SearchBox value={q} change={setQ} label="Search people"/>{people.map(p=><label key={p.id} className="pick-row"><Avatar p={p} small/><span>{p.name}</span><input type="checkbox" checked={ids.includes(p.id)} onChange={()=>toggle(p.id)}/></label>)}</>}
    {['community','list'].includes(kind)&&<>{rooms.map(r=><label key={r.id} className="pick-row"><RoomAvatar room={r} small/><span>{roomName(data,r)}</span><input type="checkbox" checked={ids.includes(r.id)} onChange={()=>toggle(r.id)}/></label>)}{!rooms.length&&<><Empty icon={UsersRound} title="No groups available"/><button type="button" className="text-button" onClick={()=>dialog({kind:'group'})}>{t('New group')}</button></>}</>}
    <button className="primary" disabled={busy||!ids.length&&!['rename','channel'].includes(kind)}>{t(kind==='rename'?'Save':kind==='add-member'?'Add':kind==='broadcast'?'Send':'Create')}</button></form>}</Modal>;
}
function StatusDialog({v}:{v:Dialog}){
  const {data,dialog,refresh,run}=useApp(),close=()=>dialog(null);
  const [body,setBody]=useState(''),[color,setColor]=useState('teal'),[photo,setPhoto]=useState<Awaited<ReturnType<typeof smallPhoto>>>(),[video,setVideo]=useState<Awaited<ReturnType<typeof encodeFile>>>(),[videoUrl,setVideoUrl]=useState(''),[busy,setBusy]=useState(false);
  const picker=useRef<HTMLInputElement>(null);
  useEffect(()=>()=>{if(videoUrl)URL.revokeObjectURL(videoUrl);},[videoUrl]);
  if(v.kind==='story')return <StoryViewer id={v.id||''} close={close}/>;
  return <Modal title={t('Add status')} onClose={close}><form onSubmit={e=>{e.preventDefault();if(busy)return;setBusy(true);run(async()=>{await api('/statuses',{body,color,photo,video});await refresh();close();}).finally(()=>setBusy(false));}}>
    <div className={'status-canvas '+color}>{photo&&<img src={'data:'+photo.type+';base64,'+photo.data} alt=""/>}{videoUrl&&<video src={videoUrl} controls playsInline/>}<textarea aria-label={t('Write a status')} placeholder={t('Write a status')} maxLength={650} value={body} onChange={e=>setBody(e.target.value)}/></div>
    <p>{t('Status updates disappear after 24 hours.')}</p><div className="color-row" aria-label={t('Background color')}>{['teal','violet','rose','forest','blue'].map((c,i)=><button type="button" key={c} className={'swatch '+c} aria-label={t('Background color')+' '+(i+1)} onClick={()=>setColor(c)}>{color===c&&<Check size={16}/>}</button>)}<IconButton icon={Image} label="Photo or video" action={()=>picker.current?.click()}/></div>
    <input type="file" hidden accept="image/*,video/mp4,video/webm" ref={picker} onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(!f)return;if(f.type.startsWith('video/')){if(f.size>Math.min(data.config.uploadBytes,4*1024*1024)){run(async()=>{throw Error('fileSize');});return;}run(async()=>{setVideo(await encodeFile(f,f.name));setPhoto(undefined);setVideoUrl(URL.createObjectURL(f));});}else{run(async()=>{setPhoto(await smallPhoto(f));setVideo(undefined);setVideoUrl('');});}}}/>
    <button className="primary" disabled={busy||!photo&&!video&&!body.trim()}>{t('Share status')}</button></form></Modal>;
}
function Actions({v}:{v:Dialog}){
  const {data,dialog,refresh,run,openRoom,say}=useApp(),close=()=>dialog(null), m=v.message, r=data.rooms.find(x=>x.id===(v.id||m?.room));
  const [text,setText]=useState(m?.body||''),[busy,setBusy]=useState(false),[dest,setDest]=useState(''),[password,setPassword]=useState('');
  const op=useRef(crypto.randomUUID());if(!r)return null;
  const act=(action:string,value?:any)=>run(async()=>{await api('/messages/'+m!.id,{action,value});await refresh();close();});
  const flag=(key:string,value:boolean)=>run(async()=>{await api('/rooms/'+r.id,{key,value});await refresh();close();});
  async function exportChat(){
    let before=0,all:Message[]=[];for(;;){const d=await api('/messages?room='+r!.id+(before?'&before='+before:''));all=[...d.items,...all];if(!d.more||!d.items.length)break;before=d.items[0].seq;}
    const url=URL.createObjectURL(new Blob([JSON.stringify({name:roomName(data,r!),messages:all},null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='sorachat-conversation.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
  }
  if(v.kind==='capture')return <Modal title={t('Camera')} onClose={close}><label>{t('Take a photo')}<input type="file" accept="image/*" capture="environment" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(!f)return;setBusy(true);run(async()=>{const file=await smallPhoto(f);await api('/messages',{room:r.id,body:'',client:op.current,file});await refresh();close();}).finally(()=>setBusy(false));}}/></label></Modal>;
  if(v.kind==='leave-group'||v.kind==='remove-member'){
    const leave=v.kind==='leave-group', label=leave?'Leave group':'Remove member';
    return <Modal title={t(label)} onClose={close}><p>{leave?(r.owner===data.me.id?t('Another member will manage the group when you leave.'):roomName(data,r)):data.people.find(p=>p.id===v.mode)?.name}</p><button className="primary danger-fill" onClick={()=>run(async()=>{await api('/rooms/'+r.id,{key:leave?'leave':'remove',value:v.mode});await refresh();close();})}>{t(label)}</button></Modal>;
  }
  if(['lock-chat','unlock-chat','clear-chat','delete-chat'].includes(v.kind))return <Modal title={t(v.kind==='lock-chat'?'Lock chat':v.kind==='unlock-chat'?'Unlock chat':v.kind==='clear-chat'?'Clear chat':'Delete chat')} onClose={close}>
    {['lock-chat','unlock-chat'].includes(v.kind)?<form onSubmit={e=>{e.preventDefault();run(async()=>{await api('/rooms/'+r.id+(v.kind==='unlock-chat'?'/unlock':'/lock'),{password,...(v.kind==='lock-chat'?{locked:!r.locked}:{})});await refresh();close();if(v.kind==='unlock-chat')openRoom(r.id,undefined,true);});}}><p>{t('Enter your account password to protect this conversation.')}</p><label>{t('Password')}<input type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)}/></label><button className="primary">{t('Confirm')}</button></form>:<><p>{t('This action only affects your account.')}</p><button className="primary danger-fill" onClick={()=>run(async()=>{await api('/rooms/'+r.id,{key:v.kind==='clear-chat'?'clear':'delete-chat'});await refresh();close();})}>{t('Confirm')}</button></>}
    </Modal>;
  if(v.kind==='room-menu'||v.kind==='info')return <Modal title={v.kind==='info'?t(r.kind==='group'?'Group info':'Contact info'):roomName(data,r)} onClose={close}>{<div className="identity"><button className="avatar-open" onClick={()=>{const p=r.kind==='saved'?data.me:r.kind==='direct'?data.people.find(p=>p.id===r.members.find(i=>i!==data.me.id)):null;if(p?.avatar)dialog({kind:'avatar',id:p.id,mode:p.name,room:r.id});}}><RoomAvatar room={r}/></button><h2>{roomName(data,r)}</h2></div>}<div className="settings-group">{v.kind==='room-menu'&&<Row icon={Info} label={t(r.kind==='group'?'Group info':'Contact info')} onClick={()=>dialog({kind:'info',id:r.id})}/>}<Row icon={Image} label={t('Media, docs and links')} onClick={()=>dialog({kind:'gallery',id:r.id})}/><Row icon={Search} label={t('Search messages')} onClick={()=>dialog({kind:'chat-search',id:r.id})}/><Row icon={Star} label={t(r.favorite?'Remove favorite':'Favorite')} onClick={()=>flag('favorite',!r.favorite)}/><Row icon={Pin} label={t(r.pinned?'Unpin chat':'Pin chat')} onClick={()=>flag('pinned',!r.pinned)}/><Row icon={Archive} label={t(r.archived?'Unarchive':'Archive')} onClick={()=>flag('archived',!r.archived)}/><Row icon={VolumeX} label={t(r.muted?'Unmute':'Mute')} onClick={()=>flag('muted',!r.muted)}/><Row icon={Shield} label={t(r.locked?'Unlock permanently':'Lock chat')} onClick={()=>dialog({kind:'lock-chat',id:r.id})}/><Row icon={Trash2} label={t('Clear chat')} onClick={()=>dialog({kind:'clear-chat',id:r.id})}/>{r.kind!=='saved'&&<Row alert icon={Trash2} label={t('Delete chat')} onClick={()=>dialog({kind:'delete-chat',id:r.id})}/>} {r.kind==='direct'&&<Row alert icon={Shield} label={t(r.blocked?'Unblock':'Block contact')} onClick={()=>run(async()=>{await api('/rooms/'+r.id,{key:'block',value:!r.blocked});await refresh();close();})}/>}<Row icon={ArrowDownToLine} label={t('Export chat')} onClick={()=>run(exportChat)}/>
    {r.kind==='group'&&<Row alert icon={UsersRound} label={t('Leave group')} onClick={()=>dialog({kind:'leave-group',id:r.id})}/>}
    {r.kind==='channel'&&r.owner!==data.me.id&&<Row icon={Radio} label={t('Unfollow')} onClick={()=>run(async()=>{await api('/rooms/'+r.id+'/follow',{follow:false});await refresh();close();})}/>}
    {r.owner===data.me.id&&['group','channel'].includes(r.kind)&&<Row icon={Pencil} label={t('Name')} onClick={()=>dialog({kind:'rename',id:r.id})}/>}</div>
    {v.kind==='info'&&<><h4>{t('Members')} · {count(r.members.length)}</h4>{r.kind==='group'&&r.owner===data.me.id&&<button className="text-button" onClick={()=>dialog({kind:'add-member',id:r.id})}>{t('Add members')}</button>}{r.members.map(id=>{const p=data.people.find(p=>p.id===id);return <div key={id} className="person-row"><Avatar p={p} small/><span><b>{p?.name}</b><small>{p?.about||'@'+p?.username}</small></span>{r.kind==='group'&&r.owner===data.me.id&&id!==data.me.id&&<button className="text-button danger" onClick={()=>dialog({kind:'remove-member',id:r.id,mode:id})}>{t('Remove member')}</button>}</div>;})}</>}</Modal>;
  if(!m)return null;
  if(v.kind==='message-info')return <Modal title={t('Message info')} onClose={close}><p>{messageLabel(m)}</p><h4>{t('Read by')}</h4>{m.readBy.filter(x=>x!==m.sender).map(id=><p key={id}>{data.people.find(p=>p.id===id)?.name}</p>)}{m.readBy.filter(x=>x!==m.sender).length===0&&<small>{t('No one has read this yet.')}</small>}</Modal>;
  if(v.kind==='edit')return <Modal title={t('Edit message')} onClose={close}><form onSubmit={e=>{e.preventDefault();act('edit',text);}}><textarea aria-label={t('Edit message')} maxLength={8000} value={text} onChange={e=>setText(e.target.value)} required/><button className="primary">{t('Save changes')}</button></form></Modal>;
  if(v.kind==='delete')return <Modal title={t('Confirm delete')} onClose={close}><div className="settings-group"><Row alert icon={Trash2} label={t('Delete for me')} onClick={()=>act('hide')}/>{m.sender===data.me.id&&<Row alert icon={Trash2} label={t('Delete for everyone')} onClick={()=>act('delete')}/>}</div></Modal>;
  if(v.kind==='forward')return <Modal title={t('Forward')} onClose={close}><SearchBox value={dest} change={setDest}/>{data.rooms.filter(r=>roomName(data,r).toLocaleLowerCase().includes(dest.toLocaleLowerCase())&&(r.kind!=='channel'||r.owner===data.me.id)).map(room=><button disabled={busy} className="person-row" key={room.id} onClick={()=>{setBusy(true);run(async()=>{await api('/messages',{room:room.id,body:'',client:op.current,forward:m.id});await refresh();openRoom(room.id);}).finally(()=>setBusy(false));}}><RoomAvatar room={room}/><span><b>{roomName(data,room)}</b></span></button>)}</Modal>;
  return <Modal title={t('Options')} onClose={close}><div className="message-action-menu"><div className="react-strip">{reactionSet.map(e=><button key={e} onClick={()=>act('react',m.reactions.some(x=>x.person===data.me.id&&x.emoji===e)?'':e)}>{e}</button>)}</div><div className="settings-group">{(r.kind!=='channel'||r.owner===data.me.id)&&<Row icon={Reply} label={t('Reply')} onClick={()=>openRoom(r.id,m)}/>}<Row icon={Forward} label={t('Forward')} onClick={()=>dialog({kind:'forward',message:m})}/>{m.body&&<Row icon={Copy} label={t('Copy')} onClick={()=>run(async()=>{await navigator.clipboard.writeText(m.body);close();say(t('Copied'));})}/>}<Row icon={Star} label={t(m.starred?'Unstar':'Star')} onClick={()=>act('star',!m.starred)}/><Row icon={Info} label={t('Message info')} onClick={()=>dialog({kind:'message-info',message:m})}/>{m.sender===data.me.id&&<Row icon={Pencil} label={t('Edit')} onClick={()=>dialog({kind:'edit',message:m})}/>}<Row alert icon={Trash2} label={t('Delete')} onClick={()=>dialog({kind:'delete',message:m})}/></div></div></Modal>;
}
function Gallery({v}:{v:Dialog}){
  const {data,dialog,revision,run,openRoom}=useApp();
  const [mode,setMode]=useState('media'),[q,setQ]=useState(''),[items,setItems]=useState<Message[]>([]),[more,setMore]=useState(false);
  const [openedPhoto,setOpenedPhoto]=useState<string|null>(null);
  const query=(before=0)=>(v.kind==='starred'?'/starred?':'/messages?room='+v.id+'&')+(v.kind==='gallery'?'gallery='+mode:'search='+encodeURIComponent(q))+(before?'&before='+before:'');
  useEffect(()=>{let alive=true;run(async()=>{const d=await api(query());if(alive){setItems(d.items.reverse());setMore(d.more);}});return()=>{alive=false;};},[mode,q,revision,v.kind]);
  const photos=items.filter(m=>!m.deleted&&m.file?.type.startsWith('image/')).map(m=>({
    id:m.file!.id,file:m.file!,sender:data.people.find(p=>p.id===m.sender)?.name||data.me.name,senderId:m.sender,created:m.created,message:m
  }));
  return <>
    <Modal title={t(v.kind==='starred'?'Starred messages':v.kind==='gallery'?'Media, docs and links':'Search messages')} onClose={()=>dialog(null)} wide={v.kind==='gallery'}>
      {v.kind==='gallery'?<div className="gallery-tabs">{['media','docs','links'].map(s=><button className={s===mode?'selected':''} key={s} onClick={()=>setMode(s)}>{t(s[0].toUpperCase()+s.slice(1))}</button>)}</div>:<SearchBox value={q} change={setQ} label="Search messages"/>}
      <div className={v.kind==='gallery'&&mode==='media'?'gallery-grid':'result-list'}>{items.map(m=><div key={m.id} className="result-item">
        {m.file&&<MediaFile file={m.file} messageId={m.id} onPhotoOpen={setOpenedPhoto}/>}<p dir="auto"><LinkedText text={m.body}/></p>
        <button className="text-button" onClick={()=>dialog({kind:'message',message:m})}>{data.people.find(p=>p.id===m.sender)?.name} · {day(m.created)}</button>
      </div>)}</div>
      {!items.length&&<Empty title={v.kind==='starred'?'No starred messages':'No results'}/>}
      {more&&<button className="text-button" onClick={()=>run(async()=>{const d=await api(query(items.at(-1)?.seq));setItems(old=>[...old,...d.items.reverse()]);setMore(d.more);})}>{t('Show more')}</button>}
    </Modal>
    {openedPhoto&&<PhotoViewer photos={photos} initialId={openedPhoto} close={()=>setOpenedPhoto(null)}
      onGoToMessage={id=>{const target=items.find(m=>m.file?.id===id||m.id===id);
        setOpenedPhoto(null);dialog(null);
        if(target){try{sessionStorage.setItem('sora-photo-focus',JSON.stringify({room:target.room,id:target.id,seq:target.seq}));}catch{}openRoom(target.room);}
      }}/>}
  </>;
}
