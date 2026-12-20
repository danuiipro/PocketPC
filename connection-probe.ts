import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { performance } from 'node:perf_hooks';
import { validateReachability,probeStatusMessage,probeBodyLimit } from './public/reachability.js';

export type Reachability={reachable:true;mode:'local'|'lan'|'private-remote';encrypted:boolean;authRequired:boolean;passkeys:boolean;serverTime:number};
export function probeFailure(error:unknown){
  const code=(error as NodeJS.ErrnoException)?.code??'';
  if(code==='ENOTFOUND'||code==='EAI_AGAIN')return 'Endpoint hostname could not be resolved. Check its DNS name on the authorized network.';
  if(code==='ECONNREFUSED')return 'Connection refused. Check that PocketPC is running at this address and port.';
  if(code==='ETIMEDOUT'||code==='ESOCKETTIMEDOUT')return 'Endpoint check timed out. Check the authorized network route.';
  if(code==='ENETUNREACH'||code==='EHOSTUNREACH')return 'Network route unavailable. Connect the authorized private network.';
  if(/CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code))return 'TLS certificate verification failed. Check certificate trust and hostname; do not ignore certificate warnings.';
  return 'Connection interrupted. Check the configured endpoint and network.';
}
export async function probeConnection(endpoint:string,ca?:Buffer,timeout=8000,service:'pc'|'cloud'='pc'){
  const origin=new URL(endpoint);
  if(origin.origin!==endpoint||!['http:','https:'].includes(origin.protocol))throw Error('Invalid configured endpoint.');
  const started=performance.now();
  const result=await new Promise<any>((resolve,reject)=>{
    const url=new URL(service==='cloud'?'/v1/reachability':'/api/reachability',origin);
    const connect=origin.protocol==='https:'?httpsRequest:httpRequest;
    const req=connect(url,{method:'GET',headers:{Connection:'close',Accept:'application/json'},...(ca&&origin.protocol==='https:'?{ca}:{})},res=>{
      if(res.statusCode!==200){res.destroy();reject(Error(probeStatusMessage(res.statusCode??0)));return}
      if(!/^application\/json(?:;|$)/i.test(String(res.headers['content-type']??''))||Number(res.headers['content-length'])>probeBodyLimit){
        res.destroy();reject(Error('Unexpected connection-check response.'));return;
      }
      const chunks:Buffer[]=[];let received=0;
      res.on('data',chunk=>{
        received+=chunk.length;
        if(received>probeBodyLimit){reject(Error('Connection-check response exceeds the size limit.'));res.destroy();return}
        chunks.push(chunk);
      });
      res.on('error',error=>reject(Error(probeFailure(error))));
      res.on('end',()=>{
        try{
          const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(validateReachability(data,origin.protocol,service));
        }catch{reject(Error('This address did not return a valid PocketPC reachability response.'))}
      });
    });
    const timer=setTimeout(()=>{reject(Error('Endpoint check timed out.'));req.destroy();},timeout);
    req.once('error',error=>{clearTimeout(timer);reject(Error(probeFailure(error)))});
    req.once('close',()=>clearTimeout(timer));
    req.end();
  });
  return {...result,roundTripMs:Math.round(performance.now()-started)};
}
