import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, createECDH } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from '../server/vendor/ws/wrapper.mjs';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('SoraChat using real HTTP, WebSocket and temporary SQLite', {timeout:60000}, async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'sora-workspace-test-'));
  const env={...process.env,PORT:'0',HOST:'127.0.0.1',NETLIFY:'',DATABASE_URL:'',NETLIFY_DATABASE_URL:'',
    SORA_ORIGIN:'',SORA_REQUIRE_POSTGRES:'',TLS_CERT:'',TLS_KEY:'',SORA_DATA_DIR:temp,SORA_ADMIN_USER:'',
    SORA_ADMIN_PASSWORD:'',SORA_PUSH_SUBJECT:'mailto:pilot@example.org',SORA_UPLOAD_MB:'1',ICE_SERVERS:'[]',
    TURN_URLS:'turn:relay.example.test:3478',TURN_SECRET:randomBytes(24).toString('hex')};
  const sockets=[], pass=randomBytes(20).toString('base64url');
  let child, url, admin, alice, bob, cara, room, group, channel, msg, file, chat, wsAlice, wsBob, pushKey;
  async function stop(){
    for(const ws of sockets.splice(0))ws.terminate();
    if(child&&child.exitCode===null){
      const ended=once(child,'exit');child.kill('SIGTERM');await ended;
    }
  }
  t.after(async()=>{await stop();await fs.rm(temp,{recursive:true,force:true});});
  async function start(){
    child=spawn(process.execPath,['--import','./tests/push-provider-fixture.mjs','server/main.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
    let logs='';
    url=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Server startup timed out: '+logs)),8000);
      child.on('error',e=>{clearTimeout(timer);reject(e);});
      child.stderr.on('data',x=>{logs+=x;});
      child.on('exit',()=>{clearTimeout(timer);reject(Error('Server stopped before startup: '+logs));});
      child.stdout.on('data',x=>{
        logs+=x;const match=logs.match(/listening on 127\.0\.0\.1:(\d+)/);
        if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);}
      });
    });
  }
  async function api(actor, route, body, status=200, headers={}){
    const res=await fetch(url+'/api'+route,{method:body===undefined?'GET':'POST',
      headers:{...(actor?.cookie?{Cookie:actor.cookie}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
      body:body===undefined?undefined:JSON.stringify(body)});
    const result=await res.json();
    assert.equal(res.status,status,route+' '+JSON.stringify(result.error||''));
    return result;
  }
  async function login(username,password){
    const res=await fetch(url+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password})});
    assert.equal(res.status,200);const header=res.headers.get('set-cookie');
    assert.match(header,/HttpOnly/);assert.match(header,/SameSite=Lax/);
    const actor={username,password,cookie:header.split(';')[0]};actor.id=(await api(actor,'/bootstrap')).me.id;return actor;
  }
  const register=async username=>{const out=await api(admin,'/admin/accounts',{username,name:'Test '+username},201);return login(username,out.password);};
  const history=async(actor,id,opts='')=>(await api(actor,'/messages?room='+id+opts)).items;
  const post=async(actor,id,body,more={})=>api(actor,'/messages',{room:id,client:randomUUID(),body,...more},201);
  async function socket(actor){
    const ws=new WebSocket(url.replace('http:','ws:')+'/hubs/chat',{origin:url,headers:{Cookie:actor.cookie}});
    sockets.push(ws);const events=[];
    ws.on('message',buffer=>events.push(JSON.parse(buffer.toString())));ws.on('error',()=>{});
    const wait=async predicate=>{
      for(let i=0;i<100;i++){const j=events.findIndex(predicate);if(j>=0)return events.splice(j,1)[0];await delay(35);}
      assert.fail('Timed out waiting for real-time event');
    };
    await wait(e=>e.type==='ready');return {ws,wait,events};
  }

  await start();
  await t.test('fresh installation, CLI provisioning, authentication and private sessions',async()=>{
    await api(null,'/bootstrap',undefined,401);
    await api(null,'/login',{username:'not-issued',password:pass},401);
    const created=execFileSync(process.execPath,['scripts/account.mjs','create','pilotadmin','Pilot administrator','--admin'],
      {cwd:root,env,stdio:['ignore','pipe','pipe'],encoding:'utf8'});
    admin=await login('pilotadmin',created.match(/Password: (\S+)/)[1]);
    const fresh=await api(admin,'/bootstrap');assert.equal(fresh.people.length,1);assert.equal(fresh.rooms.length,1);
    assert.deepEqual(await history(admin,fresh.rooms[0].id),[]);assert.equal(fresh.rooms[0].kind,'saved');
    assert.ok(!JSON.stringify(fresh).includes(admin.password));
    alice=await register('alice.qa');bob=await register('bob.qa');cara=await register('cara.qa');
    assert.notEqual(alice.password,bob.password);
    await api(alice,'/admin/accounts',{username:'other.qa',name:'Other'},403);
    await api(admin,'/admin/accounts',{username:'alice.qa',name:'Duplicate'},409);
    await api(admin,'/rooms',{kind:'direct',members:[alice.id]},403,{Origin:'https://other.example.test'});
  });
  await t.test('direct rooms, simultaneous retry, scoped membership and live delivery',async()=>{
    room=(await api(alice,'/rooms',{kind:'direct',members:[bob.id]},201)).id;
    assert.equal((await api(bob,'/rooms',{kind:'direct',members:[alice.id]},201)).id,room);
    wsAlice=await socket(alice);wsBob=await socket(bob);
    const retry=randomUUID();
    const [first,again]=await Promise.all([post(alice,room,'سلام سازمان',{client:retry}),post(alice,room,'سلام سازمان',{client:retry})]);
    assert.equal(first.id,again.id);assert.notEqual(first.created,again.created);msg=first.id;
    const liveMessage=await wsBob.wait(e=>e.type==='message'&&e.id===msg);
    assert.equal(liveMessage.room,room);assert.equal(liveMessage.sender,alice.id);assert.equal(liveMessage.kind,'text');assert.equal(liveMessage.preview,'سلام سازمان');
    assert.equal((await history(bob,room)).length,1);await api(cara,'/messages?room='+room,undefined,404);
    await api(cara,'/messages',{room,client:randomUUID(),body:'test'},404);
    await api(bob,'/typing',{room});await wsAlice.wait(e=>e.type==='typing'&&e.user===bob.id);
  });
  await t.test('separate sent, delivered and read receipts and unread badges',async()=>{
    const row=(await history(bob,room))[0];const getRoom=async a=>(await api(a,'/bootstrap')).rooms.find(r=>r.id===room);
    assert.equal((await getRoom(alice)).receipt,'sent');assert.equal((await getRoom(bob)).unread,1);
    await api(bob,'/delivered',{rooms:[{room,through:row.seq}]});
    assert.equal((await getRoom(alice)).receipt,'delivered');assert.ok((await history(alice,room))[0].deliveredTo.includes(bob.id));
    await api(bob,'/read',{room,through:row.seq});
    assert.equal((await getRoom(alice)).receipt,'read');assert.equal((await getRoom(bob)).unread,0);
    assert.ok((await history(alice,room))[0].readBy.includes(bob.id));
  });
  await t.test('replies, reactions, edits, search, personal stars and message deletion',async()=>{
    await post(bob,room,'پاسخ آزمایشی',{reply:msg});
    const edit='/messages/'+msg;
    await api(bob,edit,{action:'edit',value:'only author'},403);
    await api(alice,edit,{action:'edit',value:'Updated سلام'});
    await api(bob,edit,{action:'react',value:'❤️'});await api(bob,edit,{action:'star',value:true});
    const rows=await history(bob,room);assert.equal(rows[1].quote.body,'Updated سلام');
    assert.deepEqual(rows[0].reactions,[{person:bob.id,emoji:'❤️'}]);assert.equal(rows[0].edited,true);
    assert.equal((await history(bob,room,'&search=Updated')).length,1);
    assert.equal((await api(bob,'/starred')).items.length,1);assert.equal((await api(alice,'/starred')).items.length,0);
    await api(bob,edit,{action:'hide'});assert.equal((await history(bob,room)).length,1);assert.equal((await history(alice,room)).length,2);
    assert.equal((await api(bob,'/starred')).items.length,0);
    await api(alice,edit,{action:'delete'});assert.equal((await history(alice,room))[0].deleted,true);
    assert.equal((await history(bob,room))[0].quote.deleted,true);
  });
  await t.test('private attachments, byte ranges, gallery, forwarding and deletion',async()=>{
    const bytes=Buffer.from('binary-attachment\0سلام\n');
    const sent=await post(alice,room,'attachment',{file:{name:'notes.txt',type:'text/plain',data:bytes.toString('base64')}});
    const messages=await history(bob,room,'&gallery=docs');file=messages.at(-1).file.id;
    const raw=async(a,head={})=>fetch(url+'/api/files/'+file,{headers:{Cookie:a.cookie,...head}});
    assert.deepEqual(Buffer.from(await (await raw(bob)).arrayBuffer()),bytes);
    const part=await raw(bob,{Range:'bytes=1-4'});assert.equal(part.status,206);assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(1,5));
    assert.equal((await raw(cara)).status,404);
    const saved=(await api(bob,'/bootstrap')).rooms.find(r=>r.kind==='saved').id;
    await post(bob,saved,'',{forward:sent.id});assert.ok((await history(bob,saved))[0].forwarded);
    await api(alice,'/messages/'+sent.id,{action:'delete'});
    assert.equal((await raw(alice)).status,404);assert.equal((await raw(bob)).status,200);
    await api(bob,'/messages/'+(await history(bob,saved))[0].id,{action:'hide'});assert.equal((await raw(bob)).status,404);
  });
  await t.test('audio seeking streams exact authorized byte ranges without full decoding',async()=>{
    const bytes=Buffer.from(Array.from({length:8197},(_,i)=>(i*31+17)%256));
    const sent=await post(alice,room,'',{file:{name:'voice-1765319999000-2600ms.webm',type:'audio/webm',data:bytes.toString('base64')}});
    const voice=(await history(alice,room)).find(m=>m.id===sent.id).file.id;
    const request=(actor,range,method='GET')=>fetch(url+'/api/files/'+voice,{method,headers:{Cookie:actor.cookie,...(range?{Range:range}:{})}});
    for(const [range,start,end] of [['bytes=0-0',0,0],['bytes=1-3',1,3],['bytes=3-106',3,106],['bytes=1000-1999',1000,1999],['bytes=8190-',8190,8196],['bytes=-17',8180,8196]]){
      const response=await request(bob,range);
      assert.equal(response.status,206,range);
      assert.equal(response.headers.get('content-range'),`bytes ${start}-${end}/${bytes.length}`);
      assert.equal(Number(response.headers.get('content-length')),end-start+1);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes.subarray(start,end+1),range);
    }
    const whole=await request(bob);
    assert.equal(whole.status,200);
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()),bytes);
    const head=await request(bob,'bytes=45-58','HEAD');
    assert.equal(head.status,206);
    assert.equal(Number(head.headers.get('content-length')),14);
    assert.equal((await head.arrayBuffer()).byteLength,0);
    assert.equal((await request(bob,'bytes=999999-')).status,416);
    assert.equal((await request(bob,'bytes=not-a-range')).status,416);
    assert.equal((await request(cara,'bytes=0-3')).status,404);
    assert.equal((await request(alice,'bytes=0-3')).headers.get('cache-control'),'private, no-store');
  });
  await t.test('group membership, private lists, communities and per-user filters',async()=>{
    group=(await api(alice,'/rooms',{kind:'group',title:'Pilot group',members:[bob.id,cara.id]},201)).id;
    const sent=await post(cara,group,'Group hello');assert.equal((await history(bob,group))[0].id,sent.id);
    await api(bob,'/rooms/'+group,{key:'title',value:'only owner'},403);
    await api(alice,'/rooms/'+group,{key:'title',value:'Pilot team'});
    await api(bob,'/rooms/'+group,{key:'archived',value:true});await api(bob,'/rooms/'+group,{key:'favorite',value:true});
    const list=await api(bob,'/lists',{title:'Work',rooms:[group]},201);
    const community=await api(alice,'/communities',{title:'Pilot org',rooms:[group]},201);
    const b=await api(bob,'/bootstrap'),a=await api(alice,'/bootstrap'),outside=await api(admin,'/bootstrap');
    assert.equal(b.rooms.find(r=>r.id===group).archived,1);assert.equal(a.rooms.find(r=>r.id===group).archived,0);
    assert.ok(b.lists.some(l=>l.id===list.id));assert.equal(a.lists.length,0);assert.ok(b.communities.some(c=>c.id===community.id));
    assert.equal(outside.communities.length,0);
    await api(bob,'/read-all',{});assert.equal((await api(bob,'/bootstrap')).rooms.find(r=>r.id===group).unread,0);
  });
  await t.test('channel discovery, following, owner-only posting and unfollow',async()=>{
    channel=(await api(alice,'/rooms',{kind:'channel',title:'Announcements',members:[]},201)).id;
    assert.ok((await api(bob,'/bootstrap')).channels.some(c=>c.id===channel));
    await post(alice,channel,'Announcement');await api(bob,'/messages?room='+channel,undefined,404);
    await api(bob,'/rooms/'+channel+'/follow',{follow:true});assert.equal((await history(bob,channel))[0].body,'Announcement');
    await api(bob,'/messages',{room:channel,client:randomUUID(),body:'test'},403);
    await api(bob,'/rooms/'+channel+'/follow',{follow:false});await api(bob,'/messages?room='+channel,undefined,404);
  });
  await t.test('status views and expiry',async()=>{
    const story=await api(alice,'/statuses',{body:'حاضر',color:'forest'},201);
    await api(bob,'/statuses/'+story.id,{action:'view'});await api(bob,'/statuses/'+story.id,{action:'view'});
    assert.equal((await api(alice,'/bootstrap')).statuses[0].views,1);
    await api(cara,'/statuses/'+story.id,{action:'delete'},403);
    const conn=new DatabaseSync(path.join(temp,'workspace.sqlite'));
    try{const row=conn.prepare('SELECT created,expires FROM stories WHERE id=?').get(story.id);assert.equal(row.expires-row.created,86400000);
      const expiredAt=Date.now()-60_000;
      const changed=conn.prepare('UPDATE stories SET expires=? WHERE id=?').run(expiredAt,story.id);
      assert.equal(changed.changes,1,'The test status should be expired in SQLite');
    }finally{conn.close();}
    assert.equal((await api(bob,'/bootstrap')).statuses.length,0);
  });
  await t.test('profile privacy and persistence',async()=>{
    await api(alice,'/profile',{visible:false,name:'Pilot Alice',about:'Team'});
    assert.equal((await api(bob,'/bootstrap')).people.find(p=>p.id===alice.id).online,0);
  });
  await t.test('two-person and three-person call signaling, history and access',async()=>{
    for(const [id,members,video] of [[room,[alice,bob],false],[group,[alice,bob,cara],true]]){
      const invitation=await api(alice,'/calls',{conversationId:id,video});
      await wsBob.wait(e=>e.type==='call'&&e.call.id===invitation.id);
      const route='/calls/'+invitation.id;
      let joined;for(const m of members)joined=(await api(m,route+'/join',{})).call;
      assert.deepEqual(new Set(joined.joined),new Set(members.map(m=>m.id)));assert.ok(joined.answered);assert.equal(joined.video,video);
      await api(admin,route+'/join',{},403);
      for(const type of ['offer','ice','answer']){
        const sender=type==='answer'?bob:alice, receiver=type==='answer'?alice:bob, inbox=receiver===bob?wsBob:wsAlice;
        // The API relays real WebSocket frames. Browser media negotiation is a separate device test.
        await api(sender,route+'/signal',{to:receiver.id,signal:{type}});
        const actual=await inbox.wait(e=>e.type==='signal'&&e.callId===invitation.id&&e.signal.type===type);
        assert.equal(actual.from,sender.id);
      }
      for(const m of [...members].reverse())await api(m,route+'/leave',{});
      assert.ok((await api(bob,'/bootstrap')).calls.find(c=>c.id===invitation.id).ended);
    }
    const config=(await api(alice,'/bootstrap')).config;assert.ok(config.iceServers[0].username.endsWith(alice.id));assert.equal(config.maxCall,8);
  });
  await t.test('remove / leave a group, revoke membership and hand over ownership',async()=>{
    const call=await api(alice,'/calls',{conversationId:group,video:false});
    await api(alice,'/calls/'+call.id+'/join',{});await api(cara,'/calls/'+call.id+'/join',{});
    await api(alice,'/rooms/'+group,{key:'remove',value:cara.id});
    await api(cara,'/messages?room='+group,undefined,404);await api(cara,'/calls/'+call.id+'/ping',{},404);
    assert.equal((await api(bob,'/bootstrap')).calls.find(c=>c.id===call.id).ended,true);
    await api(alice,'/rooms/'+group,{key:'add',value:cara.id});
    const joined=(await history(bob,group)).find(m=>m.system===true&&m.sender===cara.id);
    assert.ok(joined,'new member has a durable system message');
    await api(bob,'/messages/'+joined.id,{action:'delete'},403);
    const before=(await history(bob,group)).filter(m=>m.system).length;
    await api(alice,'/rooms/'+group,{key:'add',value:cara.id});
    assert.equal((await history(bob,group)).filter(m=>m.system).length,before,'duplicate addition creates no notification');
    await api(alice,'/rooms/'+group,{key:'leave'});
    assert.notEqual((await api(bob,'/bootstrap')).rooms.find(r=>r.id===group).owner,alice.id);
    await api(alice,'/messages?room='+group,undefined,404);
  });
  await t.test('device login alerts target pre-existing sessions only and are durable',async()=>{
    const original=alice;
    const active=await socket(original);
    const fresh=await login(original.username,original.password);
    const pushEvent=await active.wait(e=>e.type==='security');
    assert.equal(pushEvent.type,'security');
    const warnings=await api(original,'/security-alerts');
    assert.ok(warnings.length>=1);
    assert.match(warnings[0].agent,/^.{0,250}$/);
    assert.equal(warnings[0].seen,0);
    assert.deepEqual(await api(fresh,'/security-alerts'),[]);
    await api(fresh,'/security-alerts/seen',{ids:[warnings[0].id]});
    assert.equal((await api(original,'/security-alerts'))[0].seen,0,'other session cannot acknowledge');
    await api(original,'/security-alerts/seen',{ids:[warnings[0].id]});
    assert.equal((await api(original,'/security-alerts'))[0].seen,1);
    await api(original,'/profile',{visible:true});
    const view=await api(bob,'/bootstrap');
    assert.equal(view.people.find(p=>p.id===original.id).online,1);
    assert.ok(view.people.find(p=>p.id===original.id).last_seen);
    await api(original,'/profile',{visible:false});
    const hidden=await api(bob,'/bootstrap');
    assert.equal(hidden.people.find(p=>p.id===original.id).last_seen,null);
    await api(original,'/profile',{visible:true});
  });
  await t.test('cursor pagination returns complete non-overlapping history',async()=>{
    chat=(await api(admin,'/bootstrap')).rooms[0].id;
    for(let i=0;i<65;i++)await post(admin,chat,'History item '+i);
    const first=await api(admin,'/messages?room='+chat);
    assert.equal(first.items.length,60);assert.ok(first.more);
    const rest=await api(admin,'/messages?room='+chat+'&before='+first.items[0].seq);
    assert.equal(rest.more,false);assert.equal(rest.items.length,5);assert.equal(new Set([...rest.items,...first.items].map(x=>x.id)).size,65);
  });
  await t.test('messages and calls send device push, mute and retries suppress duplicates',async()=>{
    const endpoint='https://fcm.googleapis.com/fcm/send/route-'+randomUUID();
    const curve=createECDH('prime256v1'),keys={p256dh:curve.generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url')};
    await api(bob,'/push',{endpoint,keys});
    const count=async()=>((await fs.readFile(path.join(temp,'push-attempts.log'),'utf8').catch(()=>'' )).split('\n').filter(line=>line===endpoint)).length;
    async function until(n){for(let i=0;i<80&&await count()<n;i++)await delay(15);assert.equal(await count(),n);}
    const client=randomUUID();
    await post(alice,room,'Push delivery',{client});await until(1);
    await post(alice,room,'Push delivery',{client});await post(bob,room,'Own message');
    await api(bob,'/rooms/'+room,{key:'muted',value:true});await post(alice,room,'Muted');
    await delay(120);assert.equal(await count(),1);
    await api(bob,'/rooms/'+room,{key:'muted',value:false});
    const call=await api(alice,'/calls',{conversationId:room,video:false});await until(2);
    await api(alice,'/calls/'+call.id+'/leave',{});await api(bob,'/push',{endpoint,enabled:false});
  });
  await t.test('push subscription lifecycle, revoked sessions and disabled users',async()=>{
    const endpoint='https://fcm.googleapis.com/fcm/send/sorachat-test-'+randomUUID();
    pushKey=(await api(alice,'/bootstrap')).config.pushKey;assert.equal(Buffer.from(pushKey,'base64url').length,65);
    const curve=createECDH('prime256v1');const keys={p256dh:curve.generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url')};
    await api(cara,'/push',{endpoint,keys:{auth:'invalid'}},400);
    await api(cara,'/push',{endpoint,keys});
    await api(cara,'/push',{endpoint,test:true});await api(alice,'/push',{endpoint,test:true},404);
    const expired=endpoint+'/expired';await api(cara,'/push',{endpoint:expired,keys});
    await api(cara,'/push',{endpoint:expired,test:true},502);
    assert.equal((await api(cara,'/push',{endpoint:expired,check:true})).enabled,false);
    assert.ok((await api(cara,'/push',{endpoint,check:true})).enabled);
    await api(cara,'/push',{endpoint,enabled:false});assert.equal((await api(cara,'/push',{endpoint,check:true})).enabled,false);
    const wc=await socket(cara);const closed=once(wc.ws,'close');
    const reset=await api(admin,'/admin/accounts/'+cara.id,{action:'reset'});
    await api(cara,'/bootstrap',undefined,401);await api(null,'/login',{username:cara.username,password:cara.password},401);
    assert.equal((await closed)[0],4001);cara=await login(cara.username,reset.password);
    await api(admin,'/admin/accounts/'+cara.id,{action:'enabled',value:false});await api(cara,'/bootstrap',undefined,401);
    await api(null,'/login',{username:cara.username,password:reset.password},401);
    await api(admin,'/admin/accounts/'+admin.id,{action:'enabled',value:false},400);
  });
  await t.test('restart preserves user sessions, conversations, files and server keys',async()=>{
    await post(alice,room,'Keep across restart',{file:{name:'restart.bin',type:'application/octet-stream',data:'AAECAw=='}});
    await stop();await start();
    const s=await api(alice,'/bootstrap');assert.equal(s.config.pushKey,pushKey);assert.equal(s.me.name,'Pilot Alice');
    const row=(await history(bob,room)).at(-1);assert.equal(row.body,'Keep across restart');
    const f=await fetch(url+'/api/files/'+row.file.id,{headers:{Cookie:bob.cookie}});assert.deepEqual(Buffer.from(await f.arrayBuffer()),Buffer.from([0,1,2,3]));
    const sql=new DatabaseSync(path.join(temp,'workspace.sqlite'));
    try{const row=sql.prepare('SELECT hash FROM people WHERE id=?').get(bob.id);assert.match(row.hash,/^[a-f0-9]{32}:[a-f0-9]{128}$/);
      assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token=?').get(bob.cookie.split('=')[1]).n,0);
    }finally{sql.close();}
    await api(bob,'/logout',{});await api(bob,'/bootstrap',undefined,401);
  });
  await t.test('global search is membership scoped and read-only previews never mark read',async()=>{
    const testRoom=(await api(alice,'/rooms',{kind:'direct',members:[admin.id]},201)).id;
    await post(alice,testRoom,'uniquesearchtoken 2026');
    const initial=(await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom);
    assert.equal(initial.unread,1);
    const peek=await history(admin,testRoom);
    assert.equal(peek.length,1);
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom).unread,1,'Peek must not mark read');
    const matches=await api(admin,'/search?q=uniquesearchtoken');
    assert.equal(matches.items.length,1);
    assert.equal(matches.items[0].room,testRoom);
    assert.equal((await api(alice,'/search?q=uniquesearchtoken')).items.length,1);
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom).unread,1);
    await api(admin,'/read',{room:testRoom,through:peek[0].seq});
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom).unread,0);
    await api(admin,'/rooms/'+testRoom,{key:'unread',value:true});
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom).unread,1);
    await api(admin,'/rooms/'+testRoom,{key:'unread',value:true});
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===testRoom).unread,1);
    const noAccess=await fetch(url+'/api/search?q=Keep%20across%20restart',{headers:{Cookie:admin.cookie}});
    assert.equal((await noAccess.json()).items.length,0,'Global search may not leak another room');
  });
  await t.test('chat locking, clearing, deletion and blocking enforce server permissions',async()=>{
    const secure=(await api(alice,'/rooms',{kind:'direct',members:[admin.id]},201)).id;
    await post(alice,secure,'Sensitive message',{file:{name:'secret.txt',type:'text/plain',data:Buffer.from('content').toString('base64')}});
    const record=(await history(admin,secure)).at(-1);
    await api(admin,'/rooms/'+secure+'/lock',{locked:true,password:'bad password'},403);
    await api(admin,'/rooms/'+secure+'/lock',{locked:true,password:admin.password});
    const locked=(await api(admin,'/bootstrap')).rooms.find(r=>r.id===secure);
    assert.equal(locked.locked,1);assert.equal(locked.unlocked,false);assert.equal(locked.last_body,'');
    await api(admin,'/messages?room='+secure,undefined,423);
    assert.equal((await api(admin,'/search?q=Sensitive%20message')).items.length,0);
    assert.equal((await fetch(url+'/api/files/'+record.file.id,{headers:{Cookie:admin.cookie}})).status,404);
    await api(admin,'/rooms/'+secure+'/unlock',{password:'incorrect'},403);
    await api(admin,'/rooms/'+secure+'/unlock',{password:admin.password});
    assert.equal((await history(admin,secure)).at(-1).body,'Sensitive message');
    assert.equal((await api(admin,'/bootstrap')).rooms.find(r=>r.id===secure).unlocked,true);
    await api(admin,'/rooms/'+secure+'/lock',{locked:false,password:admin.password});
    await api(admin,'/rooms/'+secure,{key:'block',value:true});
    await api(alice,'/messages',{room:secure,body:'blocked',client:randomUUID()},403);
    await api(admin,'/rooms/'+secure,{key:'block',value:false});
    await api(admin,'/rooms/'+secure,{key:'clear'});
    assert.equal((await history(admin,secure)).length,0);
    assert.equal((await history(alice,secure)).length>0,true,'Clear is per user');
    await api(admin,'/rooms/'+secure,{key:'delete-chat'});
    assert.equal((await api(admin,'/bootstrap')).rooms.some(r=>r.id===secure),false);
    assert.equal((await api(admin,'/rooms',{kind:'direct',members:[alice.id]},201)).id,secure);
    assert.equal((await api(admin,'/bootstrap')).rooms.some(r=>r.id===secure),true);
  });
  await t.test('status reactions, private replies, sticker payload and video delivery',async()=>{
    const bytes=Buffer.from('000000186674797069736f6d0000000069736f6d6d703432','hex');
    const story=await api(alice,'/statuses',{body:'Story video',video:{name:'story.mp4',type:'video/mp4',data:bytes.toString('base64')}},201);
    const snap=await api(admin,'/bootstrap');
    const item=snap.statuses.find(s=>s.id===story.id);
    assert.ok(item.video);assert.equal(item.myReaction,null);assert.equal(item.reactions,0);
    const unauth=await fetch(url+'/api/status-video/'+story.id);
    assert.equal(unauth.status,401,'Story video must require login');
    const video=await fetch(url+'/api/status-video/'+story.id,{headers:{Cookie:admin.cookie}});
    assert.equal(video.status,200);assert.deepEqual(Buffer.from(await video.arrayBuffer()),bytes);
    await api(admin,'/statuses/'+story.id,{action:'react',value:'😍'});
    assert.equal((await api(alice,'/bootstrap')).statuses.find(s=>s.id===story.id).reactions,1);
    assert.equal((await api(admin,'/bootstrap')).statuses.find(s=>s.id===story.id).myReaction,'😍');
    await api(admin,'/statuses/'+story.id,{action:'react',value:'invalid'},400);
    const response=await api(admin,'/statuses/'+story.id+'/reply',{text:'Nice status'});
    const rows=await history(alice,response.room);
    assert.ok(rows.some(x=>x.body.includes('Nice status')),'Status reply is a private message');
    const image=Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001','hex').toString('base64');
    const sticker=await api(admin,'/statuses/'+story.id+'/reply',{file:{name:'sticker.png',type:'image/png',data:image}});
    assert.equal(sticker.room,response.room);
    assert.ok((await history(alice,response.room)).some(x=>x.file?.type==='image/png'));
    await api(alice,'/statuses/'+story.id,{action:'delete'});
    assert.equal((await fetch(url+'/api/status-video/'+story.id,{headers:{Cookie:admin.cookie}})).status,404);
  });
  await t.test('missed-call badges are durable and clear when calls tab is opened',async()=>{
    const testRoom=(await api(alice,'/rooms',{kind:'direct',members:[admin.id]},201)).id;
    await api(admin,'/calls/read',{});
    const call=await api(alice,'/calls',{conversationId:testRoom,video:false});
    await api(alice,'/calls/'+call.id+'/leave',{});
    assert.ok((await api(admin,'/bootstrap')).callsUnread>=1);
    await api(admin,'/calls/read',{});
    assert.equal((await api(admin,'/bootstrap')).callsUnread,0);
  });
  await t.test('installable front end, local assets, correct fonts and no private response caching',async()=>{
    const get=route=>fetch(url+route);
    assert.equal((await get('/')).status,200);
    const manifest=await (await get('/manifest.webmanifest')).json();assert.equal(manifest.display,'standalone');assert.equal(manifest.name,'SoraChat');
    const sw=await (await get('/sw.js')).text();assert.ok(!sw.includes('__BUILD__'));
    const assets=JSON.parse(sw.match(/const assets=(\[[^\n]+?\]);/)[1].replaceAll("'",'"'));
    assert.ok(assets.every(asset=>!asset.startsWith('/api/')),'private API responses must not be precached');
    assert.match(sw,/!assets\.includes\(u\.pathname\)/,'service worker must bypass all non-asset fetches');
    for(const asset of assets){const r=await get(asset);assert.equal(r.status,200,asset);}
    const font=Buffer.from(await (await get('/assets/fonts/Vazir.woff2')).arrayBuffer());assert.equal(font.toString('ascii',0,4),'wOF2');
    const image=Buffer.from(await (await get('/icon-512.png')).arrayBuffer());assert.equal(image.readUInt32BE(16),512);
    const view=await fetch(url+'/api/bootstrap',{headers:{Cookie:admin.cookie}});assert.equal(view.headers.get('cache-control'),'no-store');
    assert.match((await get('/')).headers.get('content-security-policy'),/script-src 'self'/);
  });
});
