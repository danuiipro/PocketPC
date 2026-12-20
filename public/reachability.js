export const probeBodyLimit=8192;
export function validateReachability(data,protocol,service='pc'){
  const encrypted=protocol==='https:';
  if(!data||typeof data!=='object'||Array.isArray(data)||data.reachable!==true||
    typeof data.encrypted!=='boolean'||data.encrypted!==encrypted||!Number.isFinite(data.serverTime))
    throw Error('This address did not return a valid PocketPC reachability response.');
  if(service==='cloud'){
    if(data.service!=='cloud'||data.version!==1)throw Error('This address is not a compatible PocketPC cloud endpoint.');
    return {reachable:true,service:'cloud',version:1,encrypted,serverTime:data.serverTime};
  }
  if(!['local','lan','private-remote'].includes(data.mode)||typeof data.authRequired!=='boolean'||
    typeof data.passkeys!=='boolean'||(data.passkeys&&!data.authRequired)||
    (data.mode==='private-remote'&&(!encrypted||!data.authRequired)))
    throw Error('This address did not return a valid PocketPC reachability response.');
  return {reachable:true,mode:data.mode,encrypted,authRequired:data.authRequired,passkeys:data.passkeys,serverTime:data.serverTime};
}
export function probeStatusMessage(status){
  if(status===403)return 'This endpoint rejected the address or device. Check the configured hostname and approved private-network peers.';
  if(status>=300&&status<400)return 'This address redirects instead of answering the PocketPC connection check.';
  if(status===404)return 'Connection check unavailable. Verify that this is the correct PocketPC endpoint.';
  return 'Endpoint rejected the connection check (HTTP '+status+').';
}
export async function readProbeJson(response){
  if(!response.ok)throw Error(probeStatusMessage(response.status));
  if(!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')||
    Number(response.headers.get('content-length'))>probeBodyLimit||!response.body)
    throw Error('Unexpected connection-check response.');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let bytes=0,text='';
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;
      if(bytes>probeBodyLimit){await reader.cancel().catch(()=>{});throw Error('Connection-check response exceeds the size limit.');}
      text+=decoder.decode(value,{stream:true});
    }
    text+=decoder.decode();
    try{return JSON.parse(text);}catch{throw Error('Unexpected connection-check response.');}
  }finally{reader.releaseLock();}
}
