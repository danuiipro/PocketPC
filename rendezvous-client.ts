import { presenceLimits,validHostId,validRelaySecret } from './rendezvous.ts';
import { readProbeJson,probeBodyLimit } from './public/reachability.js';
import { maxRelayEnvelopeBytes,validateRelayEnvelope,chunkPlan,chunkEnvelopeLength,validateChunkFrame,validSeries,chunkRelayLimits,sealChunkedRelayFile,openChunkedRelayChunk,openChunkedRelayManifest,openChunkedRelayFile } from './relay-transfer.ts';
import { X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseDevicePublicKey,trustedDeviceLimits,signRelayDeviceChallenge } from './relay-devices.ts';
import type { KeyObject } from 'node:crypto';
import { relayEndpoint } from './relay-network.ts';

class RelayHttpError extends Error {
  constructor(readonlyStatus:number){super('Rendezvous request rejected (HTTP '+readonlyStatus+').');this.status=readonlyStatus;}
  readonly status:number;
}

// Use a fresh direct TLS connection for every request and verify the exact
// explicitly trusted leaf certificate in addition to its name and validity.
function pinnedExchange(url:string,method:string,headers:Record<string,string>,body:Buffer|undefined,cert:Buffer,fingerprint:string,limit:number){
  return new Promise<Response>((resolve,reject)=>{
    const req=httpsRequest(url,{method,headers:{...headers,Connection:'close',...(body?{'Content-Length':String(body.length)}:{})},ca:cert,agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',signal:AbortSignal.timeout(5000),
      checkServerIdentity:(host,peer)=>checkServerIdentity(host,peer)||(peer.fingerprint256===fingerprint?undefined:Error('Relay TLS certificate fingerprint mismatch.'))},res=>{
      const chunks:Buffer[]=[];let received=0;
      res.on('error',reject);
      if(Number(res.headers['content-length'])>limit){res.destroy();reject(Error('Relay response exceeds size limit.'));return;}
      res.on('data',chunk=>{received+=chunk.length;if(received>limit){reject(Error('Relay response exceeds size limit.'));res.destroy();return;}chunks.push(chunk);});
      res.on('end',()=>{
        if(!res.complete){reject(Error('Incomplete relay response.'));return;}
        try{
          const responseHeaders=new Headers();for(const [name,value] of Object.entries(res.headers))if(value!==undefined)responseHeaders.set(name,Array.isArray(value)?value.join(', '):value);
          const status=res.statusCode??500;
          resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks),{status,headers:responseHeaders}));
        }catch(error){reject(error);}
      });
    });req.on('error',reject);req.end(body);
  });
}

// Private-network access is a separate opt-in and still pins the expected leaf.
export function rendezvousClient(endpoint:string,trust?:{certificate:Buffer;privateNetwork?:boolean}){
  const privateNetwork=trust?.privateNetwork===true,url=relayEndpoint(endpoint,privateNetwork);
  if(Boolean(trust)!==(url.protocol==='https:'))throw Error('HTTPS relay requires an explicitly trusted certificate; HTTP cannot use TLS trust.');
  const cert=trust&&Buffer.from(trust.certificate),fingerprint=cert&&new X509Certificate(cert).fingerprint256;
  async function exchange(path:string,method:string,secret?:string,body?:Buffer){
    if(secret!==undefined&&!validRelaySecret(secret))throw Error('Invalid rendezvous credential.');
    const binary=method==='GET'&&(path==='/v1/file-offer'||path.startsWith('/v1/chunk-offer/chunks/'));
    const headers={Accept:binary?'application/octet-stream':'application/json',...(secret?{Authorization:'Bearer '+secret}:{}),...(body?{'Content-Type':'application/octet-stream'}:{})};
    const response=cert&&fingerprint?await pinnedExchange(endpoint+path,method,headers,body,cert,fingerprint,binary?maxRelayEnvelopeBytes:probeBodyLimit):
      await fetch(endpoint+path,{method,headers,body,signal:AbortSignal.timeout(5000),redirect:'error',cache:'no-store',credentials:'omit'});
    if(!response.ok){await response.body?.cancel();throw new RelayHttpError(response.status);}
    return response;
  }
  async function request(path:string,method:string,secret?:string,body?:Buffer){
    return readProbeJson(await exchange(path,method,secret,body));
  }
  async function downloadBinary(path:string,ticket:string,min:number,max:number){
    const response=await exchange(path,'GET',ticket);
    const length=response.headers.get('content-length');
    if(response.headers.get('content-type')!=='application/octet-stream'||response.headers.has('content-encoding')||!length||!/^[1-9]\d{0,6}$/.test(length)||Number(length)>max||Number(length)<min||!response.body){
      await response.body?.cancel();throw Error('Invalid relay envelope response.');
    }
    const bytes=Buffer.alloc(Number(length)),reader=response.body.getReader();let offset=0;
    try{
      for(;;){const {done,value}=await reader.read();if(done)break;
        if(offset+value.byteLength>bytes.length)throw Error('Invalid relay envelope length.');
        bytes.set(value,offset);offset+=value.byteLength;
      }
      if(offset!==bytes.length)throw Error('Incomplete relay envelope.');
      return bytes;
    }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }
  async function downloadFileOffer(ticket:string){const bytes=await downloadBinary('/v1/file-offer',ticket,32,maxRelayEnvelopeBytes);validateRelayEnvelope(bytes);return bytes;}
  function hostPath(id:string,action:string){
    if(!validHostId(id))throw Error('Invalid host ID.');
    return '/v1/hosts/'+id+'/'+action;
  }
  function chunkPath(id:string,series:string){if(!validSeries(series))throw Error('Invalid relay series ID.');return hostPath(id,'chunk-offers/'+series);}
  function requireDeviceTls(){if(!cert||!fingerprint)throw Error('Trusted devices require explicitly trusted HTTPS.');}
  return {
    health:()=>request('/v1/health','GET'),
    readiness:async()=>{
      if(!cert)throw Error('Relay readiness requires explicitly trusted HTTPS.');
      const result=await request('/v1/readiness','GET');
      if(result?.service!=='pocketpc-rendezvous'||result.version!==1||result.encrypted!==true||result.localOnly!==!privateNetwork||typeof result.sender!=='boolean'||typeof result.recipient!=='boolean'||(!result.sender&&!result.recipient))throw Error('Unexpected relay readiness response.');
      return {localOnly:result.localOnly,sender:result.sender,recipient:result.recipient};
    },
    heartbeat:(id:string,secret:string)=>request(hostPath(id,'heartbeat'),'POST',secret),
    invite:(id:string,secret:string)=>request(hostPath(id,'invitations'),'POST',secret),
    redeem:(secret:string)=>request('/v1/invitations/redeem','POST',secret),
    presence:(receipt:string)=>request('/v1/presence','GET',receipt),
    listConnections:(id:string,secret:string)=>request(hostPath(id,'connections'),'GET',secret),
    revokeConnection:(id:string,secret:string,connectionId:string)=>{
      if(!validHostId(connectionId))throw Error('Invalid relay connection ID.');
      return request(hostPath(id,'connections/'+connectionId),'DELETE',secret);
    },
    enrollDevice:async(id:string,secret:string,publicKey:Buffer)=>{
      requireDeviceTls();parseDevicePublicKey(publicKey);
      const result=await request(hostPath(id,'devices'),'POST',secret,publicKey);
      if(result?.hostId!==id||!validHostId(result?.deviceId)||!validRelaySecret(result?.token)||!Number.isSafeInteger(result?.expiresAt)||result.expiresAt<=0)throw Error('Invalid trusted device registration.');
      return result as {hostId:string;deviceId:string;token:string;expiresAt:number};
    },
    listDevices:(id:string,secret:string)=>{requireDeviceTls();return request(hostPath(id,'devices'),'GET',secret);},
    revokeDevice:(id:string,secret:string,deviceId:string)=>{
      requireDeviceTls();if(!validHostId(deviceId))throw Error('Invalid trusted device ID.');
      return request(hostPath(id,'devices/'+deviceId),'DELETE',secret);
    },
    deviceChallenge:(token:string)=>{requireDeviceTls();return request('/v1/device/challenge','POST',token);},
    reconnectDevice:(token:string,nonce:string,signature:Buffer)=>{
      requireDeviceTls();const encoded=Buffer.from(nonce,'base64url');
      if(!validRelaySecret(nonce)||encoded.length!==32||encoded.toString('base64url')!==nonce||!Buffer.isBuffer(signature)||signature.length!==trustedDeviceLimits.signatureBytes)throw Error('Invalid trusted device proof.');
      return request('/v1/device/reconnect','POST',token,Buffer.concat([encoded,signature]));
    },
    requestProbe:(receipt:string)=>request('/v1/probe','POST',receipt),
    probeStatus:(receipt:string)=>request('/v1/probe','GET',receipt),
    pendingProbes:(id:string,secret:string)=>request(hostPath(id,'probes'),'GET',secret),
    acknowledgeProbe:(id:string,secret:string,probeId:string)=>{
      if(!validHostId(probeId))throw Error('Invalid relay probe ID.');
      return request(hostPath(id,'probes/'+probeId+'/ack'),'POST',secret);
    },
    offerFile:async(id:string,secret:string,envelope:Buffer)=>{
      validateRelayEnvelope(envelope);
      const result=await request(hostPath(id,'file-offers'),'POST',secret,envelope);
      if(!validHostId(result?.id)||!validRelaySecret(result?.ticket))throw Error('Invalid relay file offer response.');
      return result;
    },
    downloadFileOffer,
    consumeFileOffer:(ticket:string)=>request('/v1/file-offer','DELETE',ticket),
    revokeFileOffer:(id:string,secret:string,offerId:string)=>{
      if(!validHostId(offerId))throw Error('Invalid relay file offer ID.');
      return request(hostPath(id,'file-offers/'+offerId),'DELETE',secret);
    },
    createChunkOffer:async(id:string,secret:string,series:string,size:number,manifest:Buffer)=>{
      chunkPlan(size);validateChunkFrame(manifest);
      const result=await request(chunkPath(id,series)+'/size/'+size,'POST',secret,manifest);
      if(result?.id!==series||!validRelaySecret(result?.ticket))throw Error('Invalid chunked offer response.');return result;
    },
    getChunkStatus:(id:string,secret:string,series:string)=>request(chunkPath(id,series),'GET',secret),
    uploadChunk:(id:string,secret:string,series:string,size:number,index:number,frame:Buffer)=>{
      validateChunkFrame(frame,chunkEnvelopeLength(size,index));return request(chunkPath(id,series)+'/chunks/'+index,'PUT',secret,frame);
    },
    publishChunkOffer:(id:string,secret:string,series:string)=>request(chunkPath(id,series)+'/publish','POST',secret),
    revokeChunkOffer:(id:string,secret:string,series:string)=>request(chunkPath(id,series),'DELETE',secret),
    getChunkManifest:async(ticket:string)=>{
      const result=await request('/v1/chunk-offer','GET',ticket);
      if(!validSeries(result?.series)||result?.count!==chunkPlan(result?.size).count||typeof result.manifest!=='string'||result.manifest.length>Math.ceil(chunkRelayLimits.manifestBytes*4/3)||!/^[A-Za-z0-9_-]+$/.test(result.manifest))throw Error('Invalid relay manifest response.');
      const manifest=Buffer.from(result.manifest,'base64url');validateChunkFrame(manifest);
      if(manifest.toString('base64url')!==result.manifest)throw Error('Invalid relay manifest encoding.');
      return {series:result.series,size:result.size,count:result.count,manifest};
    },
    downloadChunk:async(ticket:string,size:number,index:number)=>{
      const length=chunkEnvelopeLength(size,index),frame=await downloadBinary('/v1/chunk-offer/chunks/'+index,ticket,length,length);validateChunkFrame(frame,length);return frame;
    },
    consumeChunkOffer:(ticket:string)=>request('/v1/chunk-offer','DELETE',ticket),
    disconnect:(id:string,secret:string)=>request(hostPath(id,'presence'),'DELETE',secret)
  };
}

type RelayClient=ReturnType<typeof rendezvousClient>;
type DeviceRegistration={hostId:string;deviceId:string;token:string;expiresAt:number};
// Reconnection proves possession of a previously owner-approved private key.
// The returned receipt is presence-only and cannot open a PC session.
export async function reconnectTrustedDevice(client:Pick<RelayClient,'deviceChallenge'|'reconnectDevice'>,registration:DeviceRegistration,privateKey:KeyObject){
  const {hostId,deviceId,token}=registration;
  if(!validHostId(hostId)||!validHostId(deviceId)||!validRelaySecret(token))throw Error('Invalid trusted device registration.');
  const challenge=await client.deviceChallenge(token);
  if(challenge?.hostId!==hostId||challenge.deviceId!==deviceId||!validRelaySecret(challenge.nonce)||!Number.isFinite(challenge.expiresInMs)||challenge.expiresInMs<=0||challenge.expiresInMs>trustedDeviceLimits.challengeMs)throw Error('Invalid trusted device challenge.');
  const proof=signRelayDeviceChallenge(privateKey,hostId,deviceId,challenge.nonce);
  const session=await client.reconnectDevice(token,challenge.nonce,proof);
  if(session?.connectionId!==deviceId||!validRelaySecret(session.receipt)||!Number.isFinite(session.expiresInMs)||session.expiresInMs<=0||session.expiresInMs>presenceLimits.receiptMs)throw Error('Invalid trusted device presence receipt.');
  return session;
}
const reconnectDelays=[250,750,1500];
function transientRelayFailure(error:unknown){
  const e=error as {code?:string;name?:string;cause?:{code?:string}};
  if(error instanceof RelayHttpError)return [502,503,504].includes(error.status);
  return e?.name==='TimeoutError'||['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH','UND_ERR_SOCKET','ABORT_ERR'].includes(e?.code??e?.cause?.code??'');
}
// Only the idempotent host heartbeat is retried. Never retry enrollment,
// revocation, authorization failures, TLS failures or new file offers implicitly.
export async function reconnectRelayHost(client:Pick<RelayClient,'heartbeat'>,id:string,secret:string,signal?:AbortSignal){
  for(let attempt=0;;attempt++){
    signal?.throwIfAborted();
    try{
      const result=await client.heartbeat(id,secret);signal?.throwIfAborted();
      if(result?.online!==true||!Number.isFinite(result.expiresInMs)||result.expiresInMs<=0||result.expiresInMs>presenceLimits.heartbeatMs)throw Error('Invalid relay heartbeat response.');
      return result;
    }catch(error){
      if(attempt>=reconnectDelays.length||signal?.aborted||!transientRelayFailure(error))throw error;
      await sleep(reconnectDelays[attempt],undefined,{signal});
    }
  }
}
type SealedChunkedFile=ReturnType<typeof sealChunkedRelayFile>;
function checkedChunkStatus(status:any,series:string,size:number){
  const {count}=chunkPlan(size);
  if(status?.id!==series||status.size!==size||status.count!==count||typeof status.published!=='boolean'||!Array.isArray(status.uploaded)||status.uploaded.length>count||
    status.uploaded.some((index:unknown)=>!Number.isInteger(index)||Number(index)<0||Number(index)>=count)||new Set(status.uploaded).size!==status.uploaded.length||
    (status.published&&status.uploaded.length!==count))throw Error('Invalid relay chunk status.');
  return status;
}
// If a request fails, retain the same sealed file and call again. The host
// status is authoritative for which exact frames were already committed.
export async function resumeChunkUpload(client:RelayClient,id:string,secret:string,sealed:SealedChunkedFile,authorized:()=>boolean=()=>true){
  const {series,size,chunks}=sealed,{count}=chunkPlan(size);
  if(!Array.isArray(chunks)||chunks.length!==count)throw Error('Incomplete sealed relay file.');
  if(!authorized())throw Error('Relay upload authorization ended.');
  await reconnectRelayHost(client,id,secret);
  const status=checkedChunkStatus(await client.getChunkStatus(id,secret,series),series,size);
  if(status.published)return status;
  const uploaded=new Set(status.uploaded);
  for(let index=0;index<count;index++){
    if(uploaded.has(index))continue;
    if(!authorized())throw Error('Relay upload authorization ended.');
    await reconnectRelayHost(client,id,secret);
    if(!authorized())throw Error('Relay upload authorization ended.');
    const next=checkedChunkStatus(await client.uploadChunk(id,secret,series,size,index,chunks[index]),series,size);
    if(!next.uploaded.includes(index))throw Error('Relay did not acknowledge chunk.');
  }
  if(!authorized())throw Error('Relay upload authorization ended.');
  const result=checkedChunkStatus(await client.publishChunkOffer(id,secret,series),series,size);
  if(!result.published)throw Error('Relay did not publish file.');return result;
}
// A recipient may retain authenticated encrypted chunks in its own in-memory
// map on interruption. Do not automatically consume the offer or write a file.
export async function resumeChunkDownload(client:RelayClient,ticket:string,key:string,retained=new Map<number,Buffer>()){
  const {series,size,count,manifest}=await client.getChunkManifest(ticket);
  openChunkedRelayManifest(series,size,manifest,key);
  for(const [index,frame] of retained)openChunkedRelayChunk(series,size,index,frame,key);
  for(let index=0;index<count;index++)if(!retained.has(index)){
    const frame=await client.downloadChunk(ticket,size,index);openChunkedRelayChunk(series,size,index,frame,key);retained.set(index,frame);
  }
  return openChunkedRelayFile(series,size,manifest,Array.from({length:count},(_,index)=>retained.get(index)!),key);
}

// A host initiates every request; the relay never opens an inbound PC socket.
// One cycle only: no background daemon, arbitrary commands or filesystem access.
export async function respondToRelayProbes(client:ReturnType<typeof rendezvousClient>,id:string,secret:string){
  await client.heartbeat(id,secret);
  const result=await client.pendingProbes(id,secret);
  if(!Array.isArray(result?.probes)||result.probes.length>presenceLimits.receiptsPerHost||
    result.probes.some((probe:unknown)=>!probe||typeof probe!=='object'||!validHostId((probe as {id?:unknown}).id))||
    new Set(result.probes.map((probe:{id:string})=>probe.id)).size!==result.probes.length)
    throw Error('Invalid relay probe response.');
  let acknowledged=0;
  for(const probe of result.probes){
    const response=await client.acknowledgeProbe(id,secret,probe.id);
    if(response?.acknowledged!==true)throw Error('Invalid relay acknowledgement.');
    acknowledged++;
  }
  return acknowledged;
}
