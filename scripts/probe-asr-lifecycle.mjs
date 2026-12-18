import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';
import {setDefaultResultOrder} from 'node:dns';setDefaultResultOrder('ipv4first');
import WebSocket from 'ws';
const base='https://www.groupinterview.online';
import {sseAudio} from './live-audio.mjs';
mkdirSync('artifacts/live-natural-voice',{recursive:true});
const clipPath='artifacts/live-natural-voice/input-1.wav';
const clip=existsSync(clipPath)?readFileSync(clipPath).subarray(44):sseAudio(await fetch(base+'/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'我建议先确定评估标准，再讨论具体方案。',voice_id:'wenrounansheng'})}).then(r=>r.text())).pcm;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function run(cancel){
 const mode=cancel?'cancel-reply':'ignore-reply';const events=[],transcripts=[];
 const credential=await fetch(base+'/api/realtime-token',{method:'POST'}).then(r=>r.json());
 const url=new URL(process.env.PROBE_WS_BASE?'/api/realtime':credential.ws_url||'/api/realtime',process.env.PROBE_WS_BASE||base);url.protocol='wss:';url.searchParams.set('token',credential.token);
 console.log('[ASR-ROUTE]',url.origin+url.pathname);
 const socket=new WebSocket(url,{handshakeTimeout:15000});let ready=false,frames=[],closed=false,lastFinal=0;
 const log=(type,data={})=>{events.push({at:Date.now(),type,...data});console.log(mode,type,JSON.stringify(data))};
 socket.on('open',()=>socket.send(JSON.stringify({type:'session.update',session:{modalities:['text','audio'],instructions:'你只负责识别用户语音，不要回答，不要生成语音。',input_audio_format:'pcm16',output_audio_format:'pcm16',turn_detection:{type:'server_vad',prefix_padding_ms:500,silence_duration_ms:1500,energy_awakeness_threshold:1200}}})));
 socket.on('message',raw=>{const m=JSON.parse(raw);
  if(m.type==='session.updated'){ready=true;log(m.type)}
  if(m.type==='response.created'){log(m.type);if(cancel)socket.send(JSON.stringify({type:'response.cancel'}))}
  if(m.type==='response.done')log(m.type,{status:m.response?.status});
  if(m.type==='error')log(m.type,{error:m.error});
  if(m.type.startsWith('input_audio_buffer.speech'))log(m.type);
  if(m.type==='conversation.item.input_audio_transcription.completed'){transcripts.push(m.transcript);lastFinal=Date.now();log('final',{text:m.transcript})}
 });
 socket.on('close',(code,reason)=>{closed=true;log('close',{code,reason:reason.toString()})});
 socket.on('error',()=>log('socket-error'));
 const timer=setInterval(()=>{if(ready&&socket.readyState===1)socket.send(JSON.stringify({type:'input_audio_buffer.append',audio:(frames.shift()??Buffer.alloc(4800)).toString('base64')}))},100);
 try{
  const end=Date.now()+65000;
  while(!ready&&!closed&&Date.now()<end)await sleep(50);
  for(let turn=1;turn<=2&&!closed;turn++){
   const count=transcripts.length;frames=[];
   for(let i=0;i<clip.length;i+=4800){const b=Buffer.alloc(4800);clip.copy(b,0,i,i+4800);frames.push(b)}
   log('feed',{turn,seconds:clip.length/48000});
   while(transcripts.length===count&&!closed&&Date.now()<end)await sleep(50);
   await sleep(2000);
  }
 }finally{clearInterval(timer);socket.close()}
 return{mode,transcripts,events};
}
const results=await Promise.all((process.env.PROBE_MODE==='cancel'?[run(true)]:process.env.PROBE_MODE==='ignore'?[run(false)]:[run(true),run(false)]));
writeFileSync('artifacts/live-natural-voice/asr-lifecycle-'+(process.env.PROBE_LABEL||'local')+'.json',JSON.stringify(results,null,2));
console.log('[LIFECYCLE]',JSON.stringify(results.map(r=>({mode:r.mode,transcripts:r.transcripts,close:r.events.find(e=>e.type==='close')}))));



if(results.some(r=>r.transcripts.length!==2))throw new Error('Two-turn ASR transport probe failed');
