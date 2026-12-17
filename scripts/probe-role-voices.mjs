import {setDefaultResultOrder} from 'node:dns';setDefaultResultOrder('ipv4first');
import {mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const base=process.env.LIVE_BASE_URL||'https://www.groupinterview.online';
const out='artifacts/live-natural-voice';mkdirSync(out,{recursive:true});
const results=await Promise.all(['Serena','Ethan','Cherry','Chelsie'].map(async voice=>{
 const start=performance.now();const res=await fetch(base+'/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'我们先明确目标用户，再讨论如何验证方案。',voice_id:voice,rate:1}),signal:AbortSignal.timeout(45000)});
 const body=await res.text();
 if(!res.ok)return{voice,status:res.status,error:body.slice(0,500).replace(/sk-[\w-]+/g,'***')};
 const chunks=[];
 for(const block of body.split('\n\n')){const line=block.split('\n').find(l=>l.startsWith('data: '));if(!line)continue;const d=JSON.parse(line.slice(6));if(d.audio)chunks.push(Buffer.from(d.audio,'base64'))}
 const audio=Buffer.concat(chunks);writeFileSync(out+'/role-'+voice+'.mp3',audio);
 const decoded=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-f','null','-'],{input:audio});
 return{voice,status:res.status,bytes:audio.length,decode:decoded.status===0,sha256:createHash('sha256').update(audio).digest('hex'),ms:Math.round(performance.now()-start)};
}));
writeFileSync(out+'/role-voices.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));
if(results.some(r=>r.status!==200||!r.decode))process.exitCode=1;

