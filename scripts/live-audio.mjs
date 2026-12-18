import {spawnSync} from 'node:child_process';
export function wav(pcm){
 const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(pcm.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(24000,24);h.writeUInt32LE(48000,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);return Buffer.concat([h,pcm]);
}
export function sseAudio(body,{partial=false}={}){
 const chunks=[];let transcript='';
 for(const block of body.split('\n\n')){
  const event=block.match(/^event: (.+)$/m)?.[1];const line=block.split('\n').find(l=>l.startsWith('data: '));if(!line)continue;
  let d;try{d=JSON.parse(line.slice(6))}catch{continue}
  if(event==='error'&&!partial)throw new Error('TTS provider: '+d.message);
  if(d.transcript)transcript=d.transcript;
  if(d.audio){const data=Buffer.from(d.audio,'base64');
   if(d.encoding==='encoded'){const r=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-f','s16le','-ac','1','-ar','24000','pipe:1'],{input:data,maxBuffer:20*1024*1024});if(r.status!==0)throw new Error('invalid provider audio');chunks.push(r.stdout)}
   else chunks.push(data);
  }
 }return{pcm:Buffer.concat(chunks),transcript};
}

