import {lookup} from 'node:dns';
// The apex is also a Vercel alias. Keep TLS SNI/verification on the domain,
// while routing this known ECS origin independently of platform alias DNS.
export function backendLookup(hostname,options,callback){
 if(hostname!=='groupinterview.online')return lookup(hostname,options,callback);
 const pinned=process.env.BACKEND_IPV4||'47.116.3.23';
 lookup(hostname,{family:4},(error,address)=>{
  console.info('[backend-route]',{region:process.env.VERCEL_REGION,resolved:address??null,origin:pinned,dnsError:error?.code??null});
  if(options?.all)callback(null,[{address:pinned,family:4}]);else callback(null,pinned,4);
 });
}

