import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from '../frontend/node_modules/typescript/lib/typescript.js';

// Exercise the exact TypeScript helper used by the React player without adding
// a test-only duplicate implementation or requiring a network installation.
const source=await fs.readFile(new URL('../frontend/src/voiceQueue.ts',import.meta.url),'utf8');
const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
const {makeVoiceQueue,adjacentVoice}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
const voice=(id)=>({id,name:`voice-${id}-8000ms.webm`,type:'audio/webm',size:1200});
const msg=(id,file=null,extra={})=>({id,room:'r1',file,deleted:false,system:false,...extra});

test('voice playback advances only to the immediately adjacent voice in this room',()=>{
  const queue=makeVoiceQueue([msg('v1',voice('v1')),msg('v2',voice('v2')),msg('text'),msg('v3',voice('v3'))],'r1');
  assert.equal(adjacentVoice(queue,'v1')?.messageId,'v2');
  assert.equal(adjacentVoice(queue,'v2'),null);
  assert.equal(adjacentVoice(queue,'text'),null);
  assert.equal(adjacentVoice(queue,'v3'),null);
});
test('photo, document, video, deleted voice, system post and uploaded audio each stop auto-play',()=>{
  const blocked=[
    msg('photo',{id:'p',name:'p.jpg',type:'image/jpeg',size:5}),
    msg('document',{id:'d',name:'d.pdf',type:'application/pdf',size:5}),
    msg('video',{id:'x',name:'x.mp4',type:'video/mp4',size:5}),
    msg('deleted',voice('del'),{deleted:true}),
    msg('system',null,{system:true}),
    msg('music',{id:'music',name:'song.mp3',type:'audio/mpeg',size:5})
  ];
  for(const barrier of blocked){
    const queue=makeVoiceQueue([msg('v1',voice('v1')),barrier,msg('v2',voice('v2'))],'r1');
    assert.equal(adjacentVoice(queue,'v1'),null,barrier.id);
  }
});
test('voice playback never crosses rooms or jumps beyond missing history',()=>{
  const q=makeVoiceQueue([msg('a',voice('a')),msg('b',voice('b'),{room:'r2'}),msg('c',voice('c'))],'r1');
  assert.equal(adjacentVoice(q,'a')?.messageId,'c'); // unrelated rooms are excluded from r1 timeline
  assert.equal(adjacentVoice(q,'b'),null);
  assert.equal(adjacentVoice(makeVoiceQueue([msg('a',voice('a'))],'r1'),'a'),null);
});
test('forwarded voice keeps voice identity, a non-voice immediately after stops',()=>{
  const q=makeVoiceQueue([msg('a',voice('same')),msg('b',voice('same')),msg('c',{id:'p',type:'image/png',name:'p.png',size:10})],'r1');
  assert.equal(adjacentVoice(q,'a')?.messageId,'b');
  assert.equal(adjacentVoice(q,'b'),null);
});
