import type {FileMeta,Message} from './model';

// The queue mirrors the VISIBLE chronological timeline, not a list filtered to
// audio attachments. An intervening text, image, deleted or system post must
// break the chain. Messages from another room can never enter this queue.
export type VoiceQueueEntry={messageId:string;roomId:string;voice:FileMeta|null};

export function makeVoiceQueue(messages:readonly Message[],roomId:string):VoiceQueueEntry[]{
  return messages.filter(m=>m.room===roomId).map(m=>({
    messageId:m.id,
    roomId:m.room,
    voice:!m.deleted&&!m.system&&m.file?.type.startsWith('audio/')&&/^voice-/i.test(m.file.name)?m.file:null
  }));
}

export function adjacentVoice(queue:readonly VoiceQueueEntry[],currentMessageId:string):VoiceQueueEntry|null{
  const index=queue.findIndex(m=>m.messageId===currentMessageId&&m.voice!==null);
  if(index<0||index+1>=queue.length)return null;
  const after=queue[index+1];
  return after.roomId===queue[index].roomId&&after.voice?after:null;
}
