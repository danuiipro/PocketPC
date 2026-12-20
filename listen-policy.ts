import type { Server } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const privateInterfaceRetryDelays=[1000,2000,4000,8000,10000,10000,10000,10000] as const;
type RetryOptions={delays?:readonly number[];wait?:(ms:number)=>Promise<unknown>;onRetry?:(delay:number,attempt:number)=>void};
function listenOnce(server:Server,host:string,port:number){
  return new Promise<void>((resolve,reject)=>{
    const cleanup=()=>{server.removeListener('listening',ready);server.removeListener('error',failed);};
    const ready=()=>{cleanup();resolve();};
    const failed=(error:Error)=>{cleanup();reject(error);};
    server.once('listening',ready);server.once('error',failed);
    try{server.listen(port,host);}catch(error){cleanup();reject(error);}
  });
}
// A temporarily missing configured interface is the only retryable bind error.
// Never substitute a wildcard, loopback or a different address.
export async function listenWithRetry(server:Server,host:string,port:number,options:RetryOptions={}){
  const delays=host==='127.0.0.1'?[]:options.delays??privateInterfaceRetryDelays;
  for(let attempt=0;;attempt++){
    try{await listenOnce(server,host,port);return;}
    catch(error){
      if((error as NodeJS.ErrnoException).code!=='EADDRNOTAVAIL'||attempt>=delays.length)throw error;
      const delay=delays[attempt];options.onRetry?.(delay,attempt+1);
      await (options.wait??sleep)(delay);
    }
  }
}
export function bindFailure(error:unknown,host:string,port:number){
  const code=(error as NodeJS.ErrnoException)?.code;
  if(code==='EADDRINUSE')return 'Port '+port+' is already in use. Open the existing host or choose a different port before restarting.';
  if(code==='EADDRNOTAVAIL')return 'Configured interface '+host+' is not available. Connect the authorized private network and restart PocketPC; no other interface was opened.';
  if(code==='EACCES')return 'Cannot listen on the configured port. Check local permissions or choose another port.';
  return 'PocketPC could not start its configured listener.';
}
