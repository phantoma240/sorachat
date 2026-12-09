import {subscriptionKeys} from './push-content.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from './vendor/ws/wrapper.mjs';
import { root,read,write,initialize,notify,audience,everyone } from './store.mjs';
import { cookie,identity,login,throttle,addAccount,resetAccount,newPassword,changeOwn,bootstrapAdmin,verifyOwnPassword,problem } from './auth.mjs';
import { searchWorkspace, membership,createRoom,updateRoom,follow,messages,sendMessage,actMessage,delivered,markRead,getFile,attachmentLimit } from './messaging.mjs';
import { storyReply, snapshot,updateProfile,story,storyAction,collection,startCall,callAction,callView } from './workspace.mjs';
import { initializePush,pushEndpoint,pushRoom,pushSecurity,testPush } from './push.mjs';

const publicDir=path.join(root,'frontend/dist');
const sockets=new Set();
let pushKey='', cursor=0, polling=false, maintenance=false;
const originSetting=process.env.SORA_ORIGIN || (process.env.NETLIFY==='true' ? process.env.DEPLOY_PRIME_URL||process.env.URL : '');
let origin=originSetting?new URL(originSetting).origin:'';
const secure=origin.startsWith('https:')||!!process.env.TLS_CERT;
const result=(res,value,status=200)=>{
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value??{ok:true}));
};
function validOrigin(req) {
  const o=req.headers.origin;
  const host=req.headers.host;
  if(req.headers['sec-fetch-site']==='cross-site')return false;
  if(origin) return o?o===origin:true;
  if(!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host))return false;
  if(!o)return true;
  try{return new URL(o).host===host;}catch{return false;}
}
function clientAddress(req) {
  const remote=req.socket.remoteAddress||'';
  const loopback=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote);
  const forwarded=process.env.NETLIFY==='true'?req.headers['x-nf-client-connection-ip']:
    process.env.SORA_TRUST_PROXY==='1'&&loopback?req.headers['x-real-ip']:null;
  return typeof forwarded==='string'&&isIP(forwarded)?forwarded:remote||'local';
}
const cookieHeader=(value,ttl)=>'sora_session='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+ttl+(secure?'; Secure':'');
async function json(req,limit) {
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))problem(415,'invalid');
  if(Number(req.headers['content-length']||0)>limit)problem(413,'fileSize');
  let size=0;const chunks=[];
  for await(const part of req){size+=part.length;if(size>limit)problem(413,'fileSize');chunks.push(part);}
  try{const b=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(b&&typeof b==='object'&&!Array.isArray(b))return b;}catch{}
  problem(400,'invalid');
}
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'};
function staticFile(req,res,p){
  const file=path.resolve(publicDir,'.'+(p==='/'?'/index.html':decodeURIComponent(p)));
  if(!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())problem(404,'missing');
  res.setHeader('Cache-Control','no-cache');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
  if(req.method==='HEAD')return res.end();
  fs.createReadStream(file).on('error',()=>res.destroy()).pipe(res);
}
function mediaBytes(req,res,buffer,mimeType,name) {
  const safe=/^(image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|audio\/(ogg|webm|mp4|mpeg|wav))$/.test(mimeType);
  res.setHeader('Content-Type',mimeType);res.setHeader('Cache-Control','private, no-store');res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");
  if(name)res.setHeader('Content-Disposition',(safe?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(name).replace(/'/g,'%27'));
  let start=0,end=buffer.length-1;
  if(req.headers.range){
    const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if(!m||(!m[1]&&!m[2])){res.writeHead(416,{'Content-Range':'bytes */'+buffer.length});return res.end();}
    start=m[1]?Number(m[1]):Math.max(0,buffer.length-Number(m[2]));
    end=m[1]&&m[2]?Math.min(Number(m[2]),end):end;
    if(start>end||start>=buffer.length){res.writeHead(416,{'Content-Range':'bytes */'+buffer.length});return res.end();}
    res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${buffer.length}`);
  }
  res.setHeader('Content-Length',end-start+1);res.end(req.method==='HEAD'?undefined:buffer.subarray(start,end+1));
}
// Audio requests from mobile media elements frequently use small byte ranges.
// Decode only the requested aligned Base64 slice, rather than allocating a
// complete decoded recording on every seek or initial metadata request.
// Authorization is still checked by getFile on EVERY request.
function mediaEncodedAudio(req,res,encoded,size,mimeType,name){
  const length=Number(size);
  res.setHeader('Content-Type',mimeType);
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");
  if(name)res.setHeader('Content-Disposition',"inline; filename*=UTF-8''"+encodeURIComponent(name).replace(/'/g,'%27'));
  let start=0,end=length-1;
  if(req.headers.range){
    const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if(!m||(!m[1]&&!m[2])){res.writeHead(416,{'Content-Range':'bytes */'+length});return res.end();}
    start=m[1]?Number(m[1]):Math.max(0,length-Number(m[2]));
    end=m[1]&&m[2]?Math.min(Number(m[2]),end):end;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=length){res.writeHead(416,{'Content-Range':'bytes */'+length});return res.end();}
    res.statusCode=206;
    res.setHeader('Content-Range',`bytes ${start}-${end}/${length}`);
  }
  res.setHeader('Content-Length',end-start+1);
  if(req.method==='HEAD')return res.end();
  const alignedStart=Math.floor(start/3)*3;
  const alignedEnd=Math.min(length,Math.ceil((end+1)/3)*3);
  const b64Start=(alignedStart/3)*4;
  const b64End=Math.ceil(alignedEnd/3)*4;
  const raw=Buffer.from(encoded.slice(b64Start,b64End),'base64');
  res.end(raw.subarray(start-alignedStart,start-alignedStart+(end-start+1)));
}
function pictureResponse(req,res,value){
  if(!value)problem(404,'missing');
  const [head,data]=value.split(',');mediaBytes(req,res,Buffer.from(data,'base64'),head.slice(5,-7));
}
async function handler(req,res) {
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Permissions-Policy','camera=(self), microphone=(self), geolocation=(self)');
  try{
    const url=new URL(req.url,'http://localhost'), p=url.pathname, method=req.method;
    if(!p.startsWith('/api/')){if(!['GET','HEAD'].includes(method))problem(405,'invalid');return staticFile(req,res,p);}
    if(!validOrigin(req))problem(403,'origin');
    if(p==='/api/health'&&method==='GET')return result(res,{ok:true});
    const ip=clientAddress(req);
    if(p==='/api/login'&&method==='POST'){
      const b=await json(req,4096);const session=await login(b.username,b.password,ip,String(req.headers['user-agent']||''));
      await pushSecurity(session.person,session.token).catch(e=>console.warn('Security push:',e.message));
      res.setHeader('Set-Cookie',cookieHeader(session.raw,604800));return result(res,{ok:true});
    }
    const token=cookie(req), user=await identity(token);if(!user)problem(401,'signedOut');
    const id=user.id;
    if(p==='/api/logout'&&method==='POST'){
      await json(req,512);await write(db=>db.run('DELETE FROM sessions WHERE token=?',token));
      res.setHeader('Set-Cookie',cookieHeader('',0));return result(res,{ok:true});
    }
    if(method==='GET'||method==='HEAD'){
      if(p==='/api/bootstrap')return result(res,await snapshot(id,pushKey,token));
      if(p==='/api/messages')return result(res,await messages(id,url.searchParams.get('room'),Object.fromEntries(url.searchParams),token));
      if(p==='/api/search')return result(res,await searchWorkspace(id,url.searchParams.get('q'),url.searchParams.get('kind')||'all',url.searchParams.get('before'),token));
      if(p==='/api/starred')return result(res,await messages(id,null,{...Object.fromEntries(url.searchParams),starred:true},token));
      if(p==='/api/sessions')return result(res,await read(db=>db.all('SELECT token,agent,last_seen,CASE WHEN token=? THEN 1 ELSE 0 END AS current FROM sessions WHERE person=? AND expires>? ORDER BY last_seen DESC',token,id,Date.now())));
      if(p==='/api/security-alerts')return result(res,await read(db=>db.all('SELECT id,agent,created,seen FROM security_alerts WHERE person=? AND session_token=? ORDER BY created DESC LIMIT 50',id,token)));
      if(p.startsWith('/api/files/')){
        const f=await getFile(id,p.slice(11),token);return f.mime.startsWith('audio/')
          ?mediaEncodedAudio(req,res,f.encoded,f.size,f.mime,f.name)
          :mediaBytes(req,res,Buffer.from(f.encoded,'base64'),f.mime,f.name);
      }
      if(p.startsWith('/api/avatar/')){
        const a=await read(db=>db.one('SELECT avatar FROM people WHERE id=?',p.slice(12)));return pictureResponse(req,res,a?.avatar);
      }
      if(p.startsWith('/api/status-video/')){
        const v=await read(db=>db.one('SELECT f.* FROM stories s JOIN files f ON f.id=s.video_id JOIN people p ON p.id=s.author WHERE s.id=? AND s.expires>? AND p.enabled=1',p.slice(18),Date.now()));
        if(!v)problem(404,'missing');return mediaBytes(req,res,Buffer.from(v.encoded,'base64'),v.mime,v.name);
      }
      if(p.startsWith('/api/status-photo/')){
        const s=await read(db=>db.one('SELECT s.picture FROM stories s JOIN people p ON p.id=s.author WHERE s.id=? AND s.expires>? AND p.enabled=1',p.slice(18),Date.now()));return pictureResponse(req,res,s?.picture);
      }
      problem(404,'missing');
    }
    if(method!=='POST')problem(405,'invalid');
    const b=await json(req,(p==='/api/messages'||/\/api\/statuses\/[^/]+\/reply$/.test(p))?Math.ceil(attachmentLimit*4/3)+64000:p==='/api/statuses'?Math.ceil(Math.min(attachmentLimit,4*1024*1024)*4/3)+64000:p==='/api/profile'?520000:64000);
    if(p==='/api/rooms'){const room=await createRoom(id,b);if(b.kind==='group')await pushRoom(room.id,id,'member').catch(e=>console.warn('Group push:',e.message));return result(res,room,201);}
    if(p==='/api/messages'){
      await throttle('messages:'+id,150,60000);
      const msg=await sendMessage(id,b);
      if(msg.created)await pushRoom(b.room,id,'message',msg.id).catch(e=>console.warn('Message push:',e.message));
      return result(res,msg,201);
    }
    if(p==='/api/calls/read'){
      await write(async db=>{await db.run('INSERT INTO call_reads(person,through_time) VALUES(?,?) ON CONFLICT(person) DO UPDATE SET through_time=excluded.through_time',id,Date.now());await notify(db,[id]);});return result(res);
    }
    if(p==='/api/read-all'){
      await write(async db=>{
        const rooms=await db.all('SELECT room FROM members WHERE person=?',id);
        for(const row of rooms){
          const n=(await db.one('SELECT MAX(seq) AS n FROM messages WHERE room=?',row.room)).n||0;
          const moved=await db.one('UPDATE members SET last_read=? WHERE room=? AND person=? AND last_read<? RETURNING room',n,row.room,id,n);
          if(moved)await notify(db,await audience(db,row.room),{type:'sync',room:row.room});
        }
      }); return result(res);
    }
    if(p==='/api/delivered')return result(res,await delivered(id,b.rooms));
    if(p==='/api/read')return result(res,await markRead(id,b.room,b.through));
    if(p==='/api/typing'){
      await write(async db=>{await membership(db,b.room,id);await notify(db,(await audience(db,b.room)).filter(v=>v!==id),{type:'typing',room:b.room,user:id});});
      return result(res);
    }
    if(p==='/api/profile')return result(res,await updateProfile(id,b));
    if(p==='/api/password'){
      await throttle('change:'+id,8,600000);await changeOwn(id,b.old,b.password);
      res.setHeader('Set-Cookie',cookieHeader('',0));return result(res);
    }
    if(p==='/api/sessions/revoke'){await write(db=>db.run('DELETE FROM sessions WHERE person=? AND token=?',id,b.token));return result(res);}
    if(p==='/api/security-alerts/seen'){
      if(!Array.isArray(b.ids)||b.ids.length>50||b.ids.some(x=>typeof x!=='string'||x.length>64))problem(400,'invalid');
      await write(async db=>{for(const aid of b.ids)await db.run('UPDATE security_alerts SET seen=1 WHERE id=? AND person=? AND session_token=?',aid,id,token);});
      return result(res);
    }
    if(p==='/api/statuses')return result(res,await story(id,b),201);
    if(p==='/api/communities'||p==='/api/lists')return result(res,await collection(id,b,p.endsWith('communities')),201);
    if(p==='/api/push'){
      if(!pushKey)problem(409,'pushUnavailable');const endpoint=pushEndpoint(b.endpoint);
      if(b.test===true){await throttle('push-test:'+id,6,60000);await testPush(id,token,endpoint);return result(res);}
      if(b.keys){try{subscriptionKeys(b.keys);}catch{problem(400,'invalid');}}
      if(!b.check && b.enabled!==false && !b.keys)problem(400,'invalid');
      if(b.check===true)return result(res,{enabled:!!await read(db=>db.one('SELECT endpoint FROM subscriptions WHERE person=? AND session_token=? AND endpoint=?',id,token,endpoint))});
      await write(async db=>{
        if(b.enabled===false)await db.run('DELETE FROM subscriptions WHERE endpoint=? AND person=?',endpoint,id);
        else await db.run('INSERT INTO subscriptions(endpoint,person,session_token) VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET person=excluded.person,session_token=excluded.session_token',endpoint,id,token);
        if(b.enabled!==false&&b.keys)await db.run('INSERT INTO push_keys(endpoint,p256dh,auth) VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,auth=excluded.auth',endpoint,b.keys.p256dh,b.keys.auth);
      });return result(res);
    }
    if(p==='/api/calls'){
      const call=await startCall(id,b.conversationId,b.video);await pushRoom(b.conversationId,id,'call').catch(e=>console.warn('Call push:',e.message));return result(res,call);
    }
    const [,area,key,act]=p.slice(1).split('/');
    if(area==='calls'&&act)return result(res,await callAction(id,key,act,b));
    if(area==='messages'&&key)return result(res,await actMessage(id,key,b));
    if(area==='rooms'&&key){
      if(['lock','unlock'].includes(act)){
        await verifyOwnPassword(id,b.password);
        await write(async db=>{const member=await db.one('SELECT room FROM members WHERE room=? AND person=?',key,id);if(!member)problem(404,'missing');
          if(act==='lock'){await db.run('UPDATE members SET locked=? WHERE room=? AND person=?',Number(b.locked===true),key,id);await db.run('DELETE FROM room_unlocks WHERE room=? AND person=?',key,id);}
          else{const locked=await db.one('SELECT locked FROM members WHERE room=? AND person=?',key,id);if(!locked?.locked)problem(400,'invalid');
            await db.run('INSERT INTO room_unlocks(person,room,session_token,expires) VALUES(?,?,?,?) ON CONFLICT(person,room,session_token) DO UPDATE SET expires=excluded.expires',id,key,token,Date.now()+30*60000);}
          await notify(db,[id]);});return result(res);
      }
      if(act==='follow')return result(res,await follow(id,key,b.follow===true));
      const updated=await updateRoom(id,key,b);
      if(updated?.joined)await pushRoom(key,id,'member').catch(e=>console.warn('Member push:',e.message));
      return result(res,updated);
    }
    if(area==='statuses'&&key){
      if(act==='reply'){const reply=await storyReply(id,key,b);await pushRoom(reply.room,id).catch(e=>console.warn('Story reply push:',e.message));return result(res,reply);}
      return result(res,await storyAction(id,key,b.action,b.value));
    }
    if(area==='lists'&&key){await write(async db=>{await db.run('DELETE FROM lists WHERE id=? AND person=?',key,id);await notify(db,[id]);});return result(res);}
    if(area==='admin'){
      if(!user.admin)problem(403,'notAllowed');
      if(key==='accounts'&&!act){
        const pw=b.password||newPassword(), account=await addAccount(b.username,b.name,pw,b.admin===true);return result(res,{account,password:pw},201);
      }
      if(key==='accounts'&&act){
        if(b.action==='reset'){const pw=newPassword();await resetAccount(act,pw);return result(res,{password:pw});}
        if(b.action==='enabled'&&typeof b.value==='boolean'){
          if(act===id)problem(400,'selfDisable');
          await write(async db=>{
            if(!await db.one('UPDATE people SET enabled=? WHERE id=? RETURNING id',Number(b.value),act))problem(404,'missing');
            if(!b.value)await db.run('DELETE FROM sessions WHERE person=?',act);
            await notify(db,await everyone(db));
          });return result(res);
        }
      }
    }
    problem(404,'missing');
  }catch(e){if(!e.status)console.error('Request failed:',e.code||e.name,e.message);if(!res.headersSent)result(res,{error:e.status?e.code:'server'},e.status||500);else res.end();}
}
async function pump() {
  if(polling||!sockets.size)return;polling=true;
  try{
    const connected=[...sockets], keys=[...new Set(connected.map(s=>s.auth))];
    const valid=await read(db=>db.all('SELECT token FROM sessions WHERE token IN ('+keys.map(()=>'?').join(',')+') AND expires>?',...keys,Date.now()));
    const live=new Set(valid.map(x=>x.token));
    for(const s of connected)if(!live.has(s.auth))s.close(4001,'Session ended');
    const events=await read(db=>db.all('SELECT seq,target,payload FROM events WHERE seq>? ORDER BY seq LIMIT 1000',cursor));
    for(const event of events){
      for(const s of connected)if(s.uid===event.target && s.readyState===1 && live.has(s.auth) && event.seq>s.after){
        if(s.bufferedAmount>1024*1024)s.terminate();else s.send(event.payload);
      }
      cursor=event.seq;
    }
  }catch(e){console.error('Realtime:',e.code||e.name);}finally{polling=false;}
}
async function maintain(){
  if(maintenance)return;maintenance=true;
  try{await write(async db=>{
    const t=Date.now();
    await db.run('DELETE FROM events WHERE created<?',t-600000);await db.run('DELETE FROM throttles WHERE until_at<?',t);
    await db.run('DELETE FROM sessions WHERE expires<?',t);
    const expiredVideos=await db.all('SELECT video_id FROM stories WHERE expires<=? AND video_id IS NOT NULL',t);
    await db.run('DELETE FROM stories WHERE expires<=?',t);
    for(const video of expiredVideos)await db.run('DELETE FROM files WHERE id=?',video.video_id);
    const calls=await db.all('UPDATE calls SET ended=1 WHERE ended=0 AND (touched<? OR (had_peer=0 AND started<?)) RETURNING *',t-95000,t-90000);
    for(const row of calls){const call=callView(row);await notify(db,call.invited,{type:'call',call});}
    for(const s of sockets){
      if(s.lastPong<t-50000){s.terminate();continue;}
      if(s.readyState===1){s.ping();await db.run('UPDATE sessions SET last_seen=? WHERE token=?',t,s.auth);
        await db.run('UPDATE people SET last_seen=? WHERE id=?',t,s.uid);
        await db.run('UPDATE presence SET last_seen=? WHERE connection=?',t,s.connectionId);}
    }
    await db.run('DELETE FROM presence WHERE last_seen<?',t-90000);
  });}catch(e){console.error('Maintenance:',e.code||e.name);}finally{maintenance=false;}
}
export async function start() {
  await initialize();await bootstrapAdmin();pushKey=await initializePush();
  const host=process.env.HOST||(process.env.NETLIFY==='true'?'0.0.0.0':'127.0.0.1');
  if(!['127.0.0.1','localhost','::1'].includes(host)&&!origin.startsWith('https:')) throw Error('Set SORA_ORIGIN to the public HTTPS address.');
  const app=process.env.TLS_CERT?https.createServer({cert:fs.readFileSync(process.env.TLS_CERT),key:fs.readFileSync(process.env.TLS_KEY)},handler):http.createServer(handler);
  const hub=new WebSocketServer({noServer:true,maxPayload:2048,perMessageDeflate:false});
  cursor=await read(async db=>(await db.one('SELECT MAX(seq) AS n FROM events')).n||0);
  app.on('upgrade',async(req,socket,head)=>{
    socket.on('error',()=>{});
    try{
      if(req.url!=='/hubs/chat'||!req.headers.origin||!validOrigin(req))throw Error();
      const auth=cookie(req), user=await identity(auth);if(!user)throw Error();
      const after=await read(async db=>(await db.one('SELECT MAX(seq) AS n FROM events')).n||0);
      hub.handleUpgrade(req,socket,head,s=>{
        if(!sockets.size)cursor=Math.max(cursor,after);
        s.uid=user.id;s.auth=auth;s.after=after;s.lastPong=Date.now();s.connectionId=randomUUID();sockets.add(s);
        s.on('error',()=>{});s.on('pong',()=>s.lastPong=Date.now());s.on('message',()=>s.close(1003));
        s.on('close',()=>{sockets.delete(s);write(async db=>{await db.run('DELETE FROM presence WHERE connection=?',s.connectionId);const t=Date.now();await db.run('UPDATE sessions SET last_seen=? WHERE token=?',t,s.auth);await db.run('UPDATE people SET last_seen=? WHERE id=?',t,s.uid);}).catch(()=>{});});
        write(async db=>{await db.run('INSERT INTO presence(connection,session_token,person,last_seen) VALUES(?,?,?,?)',s.connectionId,auth,user.id,Date.now());}).then(()=>{if(s.readyState===1)s.send('{"type":"ready"}');}).catch(()=>s.close());
      });
    }catch{socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');}
  });
  setInterval(pump,240).unref();setInterval(maintain,20000).unref();await maintain();
  app.requestTimeout=45000;
  app.listen(Number(process.env.PORT||5080),host,()=>console.log('SoraChat listening on '+host+':'+app.address().port));
  return app;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))start().catch(e=>{console.error(e.message);process.exit(1);});
