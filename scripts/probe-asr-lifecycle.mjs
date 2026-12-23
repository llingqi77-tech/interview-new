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
  // Exercise the same primary route as the production browser. Explicit PROBE_WS_BASE
  // remains available for an independently requested override.
  const url=process.env.PROBE_WS_DIRECT
    ?new URL(process.env.PROBE_WS_DIRECT)
    :new URL(process.env.PROBE_WS_BASE?'/api/realtime':credential.ws_url||'/api/realtime',process.env.PROBE_WS_BASE||base);
  url.protocol='wss:';url.searchParams.set('token',credential.token);
 console.log('[ASR-ROUTE]',url.origin+url.pathname);
  const wsOptions={handshakeTimeout:15000};
  if(process.env.PROBE_BACKEND_IPV4){wsOptions.lookup=(hostname,options,callback)=>callback(null,process.env.PROBE_BACKEND_IPV4,4)}
  const socket=new WebSocket(url,wsOptions);let ready=false,frames=[],closed=false,lastFinal=0,turnStarted=0,firstDeltaAt=0,openedAt=0;
 const log=(type,data={})=>{events.push({at:Date.now(),type,...data});console.log(mode,type,JSON.stringify(data))};
  socket.on('open',()=>{openedAt=Date.now();log('open');socket.send(JSON.stringify({type:'session.update',session:{modalities:['text','audio'],instructions:'你只负责识别用户语音，不要回答，不要生成语音。',input_audio_format:'pcm16',output_audio_format:'pcm16',turn_detection:{type:'server_vad',prefix_padding_ms:500,silence_duration_ms:1500,energy_awakeness_threshold:1200}}}))});
 socket.on('message',raw=>{const m=JSON.parse(raw);
   if(m.type==='session.updated'){ready=true;log(m.type,{sinceOpenMs:Date.now()-openedAt})}
  if(m.type==='response.created'){log(m.type);if(cancel)socket.send(JSON.stringify({type:'response.cancel'}))}
  if(m.type==='response.done')log(m.type,{status:m.response?.status});
   if(m.type==='error')log(m.type,{error:m.error});
   if(m.type.startsWith('input_audio_buffer.speech'))log(m.type);
   if(m.type==='conversation.item.input_audio_transcription.delta'&&!firstDeltaAt){firstDeltaAt=Date.now();log('first-delta',{sinceFeedMs:firstDeltaAt-turnStarted,delta:m.delta??m.transcript??''})}
   if(m.type==='conversation.item.input_audio_transcription.completed'){transcripts.push(m.transcript);lastFinal=Date.now();log('final',{text:m.transcript,sinceFeedMs:lastFinal-turnStarted,sinceFirstDeltaMs:firstDeltaAt?lastFinal-firstDeltaAt:null})}
  });
 socket.on('close',(code,reason)=>{closed=true;log('close',{code,reason:reason.toString()})});
 socket.on('error',()=>log('socket-error'));
  const timer=setInterval(()=>{if(ready&&socket.readyState===1&&frames.length)socket.send(JSON.stringify({type:'input_audio_buffer.append',audio:frames.shift().toString('base64')}))},100);
  const probeStartedAt=Date.now();
  try{
   const turns=Number(process.env.PROBE_TURNS??2);
   const readyDeadline=Date.now()+65000;
   while(!ready&&!closed&&Date.now()<readyDeadline)await sleep(50);
   for(let turn=1;turn<=turns&&!closed;turn++){
    const count=transcripts.length;frames=[];turnStarted=Date.now();firstDeltaAt=0;
    for(let i=0;i<clip.length;i+=4800){const b=Buffer.alloc(4800);clip.copy(b,0,i,i+4800);frames.push(b)}
    // Send a finite VAD tail only. Do not synthesize silence indefinitely while
    // waiting for the final transcript; that made the old probe create backlog.
    for(let i=0;i<18;i++)frames.push(Buffer.alloc(4800));
    log('feed',{turn,seconds:clip.length/48000});
    const turnDeadline=Date.now()+Number(process.env.PROBE_TURN_TIMEOUT_MS??45000);
    while(transcripts.length===count&&!closed&&Date.now()<turnDeadline)await sleep(50);
    if(transcripts.length===count){log('turn-timeout',{turn,timeoutMs:Number(process.env.PROBE_TURN_TIMEOUT_MS??45000),framesRemaining:frames.length});closed=true;socket.terminate();break}
    else log('turn-complete',{turn,finals:transcripts.length-count});
    await sleep(2000);
  }
 }finally{clearInterval(timer);socket.close()}
  return{mode,route:url.origin+url.pathname,transcripts,events,elapsedMs:Date.now()-probeStartedAt};
}
const results=await Promise.all((process.env.PROBE_MODE==='cancel'?[run(true)]:process.env.PROBE_MODE==='ignore'?[run(false)]:[run(true),run(false)]));
writeFileSync('artifacts/live-natural-voice/asr-lifecycle-'+(process.env.PROBE_LABEL||'local')+'.json',JSON.stringify(results,null,2));
console.log('[LIFECYCLE]',JSON.stringify(results.map(r=>({mode:r.mode,route:r.route,transcripts:r.transcripts,elapsedMs:r.elapsedMs,close:r.events.find(e=>e.type==='close')}))));



const expectedTurns=Number(process.env.PROBE_TURNS??2);
if(results.some(r=>r.transcripts.length!==expectedTurns))throw new Error(`Expected ${expectedTurns} final transcripts per route`);
