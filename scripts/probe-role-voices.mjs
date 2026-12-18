import {setDefaultResultOrder} from 'node:dns';setDefaultResultOrder('ipv4first');
import {mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {wav,sseAudio} from './live-audio.mjs';
const base=process.env.LIVE_BASE_URL||'https://www.groupinterview.online';
const out='artifacts/live-natural-voice';mkdirSync(out,{recursive:true});
const text='我们先明确目标用户，再讨论如何验证方案。';
const normalize=s=>s.replace(/[^\p{L}\p{N}]/gu,'');
async function probeVoice(voice){
 const start=performance.now();const res=await fetch(base+'/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,voice_id:voice,rate:1}),signal:AbortSignal.timeout(60000)});
 const body=await res.text();if(!res.ok)return{voice,status:res.status,error:body.slice(0,500).replace(/sk-[\w-]+/g,'***')};
 const {pcm,transcript}=sseAudio(body);const audio=wav(pcm);writeFileSync(out+'/role-'+voice+'.wav',audio);
 const decoded=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-f','null','-'],{input:audio});
 return{voice,status:res.status,bytes:pcm.length,seconds:pcm.length/48000,decode:decoded.status===0,transcript,verbatim:normalize(transcript)===normalize(text),sha256:createHash('sha256').update(pcm).digest('hex'),ms:Math.round(performance.now()-start)};
}
const results=[];
for(const voice of process.env.LIVE_VOICES?.split(',')??['elegantgentle-female','wenrounansheng','livelybreezy-female','qingchunshaonv'])results.push(await probeVoice(voice));
writeFileSync(out+'/role-voices.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));
if(results.some(r=>r.status!==200||!r.decode||!r.verbatim))process.exitCode=1;

