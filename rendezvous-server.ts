import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage,ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RendezvousRegistry,RendezvousError,validHostId,validRelaySecret } from './rendezvous.ts';
import { maxRelayEnvelopeBytes,chunkRelayLimits } from './relay-transfer.ts';
import { validateCertificate } from './network-policy.ts';
import { trustedDeviceLimits } from './relay-devices.ts';
import { configuredRelayNetwork,relayNetwork,relayRequestAllowed,relayPeerRoles } from './relay-network.ts';
import type { RelayNetwork } from './relay-network.ts';
import { RelayAdmission } from './relay-admission.ts';

const json=(res:ServerResponse,status:number,value:unknown)=>res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(value));
async function readEnvelope(req:IncomingMessage,min=32,max=maxRelayEnvelopeBytes,expected?:number){
  const header=req.headers['content-length'];
  if(req.headers['transfer-encoding']!==undefined||req.headers['content-encoding']!==undefined||typeof header!=='string'||!/^[1-9]\d{0,6}$/.test(header)||req.headers['content-type']!=='application/octet-stream')
    throw new RendezvousError(400,'A fixed-length relay file envelope is required.');
  const length=Number(header);
  if(length>max)throw new RendezvousError(413,'Relay file envelope is too large.');
  if(length<min||(expected!==undefined&&length!==expected))throw new RendezvousError(400,'Invalid relay file envelope length.');
  const bytes=Buffer.alloc(length);let offset=0;
  const timer=setTimeout(()=>req.destroy(),5000);timer.unref();
  try{
    for await(const chunk of req){
      if(offset+chunk.length>length)throw new RendezvousError(400,'Invalid relay envelope length.');
      chunk.copy(bytes,offset);offset+=chunk.length;
    }
    if(offset!==length||!req.complete)throw new RendezvousError(400,'Incomplete relay envelope.');
    return bytes;
  }finally{clearTimeout(timer);}
}
export function createRendezvousService(provisions:{id:string;secret:string}[],port:number,tls?:{cert:Buffer;key:Buffer},deviceDatabase?:string,network?:RelayNetwork){
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Choose a rendezvous port from 1024 to 65535.');
  const policy=relayNetwork(network,Boolean(tls));
  if(tls)validateCertificate(tls.cert,tls.key,policy.host);
  if(deviceDatabase&&!tls)throw Error('Persistent trusted devices require HTTPS.');
  const registry=new RendezvousRegistry(provisions,undefined,deviceDatabase),origin=(tls?'https:':'http:')+'//'+policy.host+':'+port;
  const admission=policy.privateNetwork?new RelayAdmission([...policy.hostPeers,...policy.recipientPeers]):undefined;
  const handle=async(req:IncomingMessage,res:ServerResponse)=>{
    res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');res.setHeader('X-Frame-Options','DENY');
    // Only the actual socket peer is authoritative, not forwarded headers.
    if(!relayRequestAllowed(policy,req.socket.remoteAddress,req.url??'')||req.headers.host!==policy.host+':'+port||
      (req.headers.origin!==undefined&&req.headers.origin!==origin)||req.headers['sec-fetch-site']==='cross-site')
      return json(res,403,{error:'Use the configured rendezvous endpoint from an approved peer.'});
    const path=req.url??'',method=req.method;
    if(admission){
      const decision=admission.admit(req.socket.remoteAddress,path,method??'');
      if(!decision.allowed){res.setHeader('Retry-After',String(decision.retryAfter));res.setHeader('Connection','close');return json(res,429,{error:'Relay peer is busy. Retry shortly.'});}
      res.once('finish',decision.release);res.once('close',decision.release);
    }
    const recipientAssets:Record<string,[string,string]>={'/receive':['relay-receive.html','text/html; charset=utf-8'],'/relay-receive.js':['relay-receive.js','text/javascript; charset=utf-8'],'/relay-receive.css':['relay-receive.css','text/css; charset=utf-8']};
    if(Object.hasOwn(recipientAssets,path)){
      if(!tls||method!=='GET'||req.headers['transfer-encoding']!==undefined||(req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))return json(res,403,{error:'Recipient preview requires trusted HTTPS.'});
      try{
        const [file,type]=recipientAssets[path];const bytes=await readFile(new URL('./public/'+file,import.meta.url));
        res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        return res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store','Content-Length':bytes.length}).end(bytes);
      }catch{return json(res,500,{error:'Recipient preview unavailable.'});}
    }
    const offer=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/file-offers$/.exec(path);
    const chunkCreate=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/chunk-offers\/([A-Za-z0-9_-]{22})\/size\/(0|[1-9]\d{0,6})$/.exec(path);
    const chunkPut=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/chunk-offers\/([A-Za-z0-9_-]{22})\/chunks\/(0|[1-9]\d?)$/.exec(path);
    const deviceHost=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/devices(?:\/([A-Za-z0-9_-]{22}))?$/.exec(path);
    const deviceRoute=deviceHost||path==='/v1/device/challenge'||path==='/v1/device/reconnect';
    if(deviceRoute&&!tls){res.setHeader('Connection','close');return json(res,403,{error:'Trusted devices require HTTPS.'});}
    const deviceEnroll=method==='POST'&&deviceHost&&!deviceHost[2],deviceProof=method==='POST'&&path==='/v1/device/reconnect';
    const upload=(method==='POST'&&(offer||chunkCreate))||(method==='PUT'&&chunkPut)||deviceEnroll||deviceProof;
    if(!upload&&(req.headers['transfer-encoding']!==undefined||(req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))){
      res.setHeader('Connection','close');return json(res,400,{error:'Rendezvous requests do not accept bodies.'});
    }
    if(path==='/v1/health'&&method==='GET')return json(res,200,{service:'pocketpc-rendezvous',version:1,localOnly:!policy.privateNetwork});
    if(path==='/v1/readiness'&&method==='GET'){
      if(!tls)return json(res,403,{error:'Trusted relay readiness requires HTTPS.'});
      return json(res,200,{service:'pocketpc-rendezvous',version:1,localOnly:!policy.privateNetwork,encrypted:true,...relayPeerRoles(policy,req.socket.remoteAddress)});
    }
    const secret=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization??'')?.[1]??'';
    if(!validRelaySecret(secret)){if(upload)res.setHeader('Connection','close');return json(res,401,{error:'Invalid or expired rendezvous credential.'});}
    try{
      if(deviceEnroll){
        const id=deviceHost[1],{generation}=registry.checkDeviceEnroll(id,secret);
        const length=trustedDeviceLimits.publicKeyBytes,publicKey=await readEnvelope(req,length,length,length);
        return json(res,201,registry.enrollDevice(id,secret,publicKey,generation));
      }
      if(deviceHost&&method==='GET'&&!deviceHost[2])return json(res,200,registry.listDevices(deviceHost[1],secret));
      if(deviceHost&&method==='DELETE'&&deviceHost[2])return json(res,200,registry.revokeDevice(deviceHost[1],secret,deviceHost[2]));
      if(method==='POST'&&path==='/v1/device/challenge')return json(res,200,registry.deviceChallenge(secret));
      if(deviceProof){
        const length=trustedDeviceLimits.proofBytes,proof=await readEnvelope(req,length,length,length);
        return json(res,201,registry.reconnectDevice(secret,proof.subarray(0,32).toString('base64url'),proof.subarray(32)));
      }
      if(method==='POST'&&offer){
        const {generation}=registry.checkOfferCapacity(offer[1],secret);
        const envelope=await readEnvelope(req);
        return json(res,201,registry.offerFile(offer[1],secret,envelope,generation));
      }
      if(method==='POST'&&chunkCreate){
        const [,id,series,sizeText]=chunkCreate,size=Number(sizeText);
        const {generation}=registry.checkChunkCreate(id,secret,series,size);
        const manifest=await readEnvelope(req,chunkRelayLimits.overhead,chunkRelayLimits.manifestBytes);
        return json(res,201,registry.createChunkOffer(id,secret,series,size,manifest,generation));
      }
      if(method==='PUT'&&chunkPut){
        const [,id,series,indexText]=chunkPut,index=Number(indexText);
        const {length,instance}=registry.checkChunkUpload(id,secret,series,index);
        const frame=await readEnvelope(req,length,length,length);
        return json(res,200,registry.uploadChunk(id,secret,series,index,frame,instance));
      }
      const chunkHost=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/chunk-offers\/([A-Za-z0-9_-]{22})(\/publish)?$/.exec(path);
      if(chunkHost){
        const [,id,series,publish]=chunkHost;
        if(method==='GET'&&!publish)return json(res,200,registry.getChunkStatus(id,secret,series));
        if(method==='DELETE'&&!publish)return json(res,200,registry.revokeChunkOffer(id,secret,series));
        if(method==='POST'&&publish)return json(res,200,registry.publishChunkOffer(id,secret,series));
      }
      if(method==='GET'&&path==='/v1/chunk-offer')return json(res,200,registry.guestChunkManifest(secret));
      if(method==='DELETE'&&path==='/v1/chunk-offer')return json(res,200,registry.consumeChunkOffer(secret));
      const chunkGet=/^\/v1\/chunk-offer\/chunks\/(0|[1-9]\d?)$/.exec(path);
      if(method==='GET'&&chunkGet){
        const frame=registry.downloadChunk(secret,Number(chunkGet[1]));
        return res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':frame.length,'Cache-Control':'no-store'}).end(frame);
      }
      const revoke=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/file-offers\/([A-Za-z0-9_-]{22})$/.exec(path);
      if(method==='DELETE'&&revoke)return json(res,200,registry.revokeOffer(revoke[1],secret,revoke[2]));
      if(method==='GET'&&path==='/v1/file-offer'){
        const envelope=registry.downloadOffer(secret);
        return res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':envelope.length,'Cache-Control':'no-store'}).end(envelope);
      }
      if(method==='DELETE'&&path==='/v1/file-offer')return json(res,200,registry.consumeOffer(secret));
      const host=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/(heartbeat|invitations|presence|probes|connections)$/.exec(path);
      if(host&&validHostId(host[1])){
        if(method==='POST'&&host[2]==='heartbeat')return json(res,200,registry.heartbeat(host[1],secret));
        if(method==='POST'&&host[2]==='invitations')return json(res,201,registry.invite(host[1],secret));
        if(method==='DELETE'&&host[2]==='presence')return json(res,200,registry.disconnect(host[1],secret));
        if(method==='GET'&&host[2]==='probes')return json(res,200,registry.pendingProbes(host[1],secret));
        if(method==='GET'&&host[2]==='connections')return json(res,200,registry.listConnections(host[1],secret));
      }
      const connection=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/connections\/([A-Za-z0-9_-]{22})$/.exec(path);
      if(method==='DELETE'&&connection)return json(res,200,registry.revokeConnection(connection[1],secret,connection[2]));
      const ack=/^\/v1\/hosts\/([A-Za-z0-9_-]{22})\/probes\/([A-Za-z0-9_-]{22})\/ack$/.exec(path);
      if(method==='POST'&&ack)return json(res,200,registry.acknowledgeProbe(ack[1],secret,ack[2]));
      if(method==='POST'&&path==='/v1/invitations/redeem')return json(res,201,registry.redeem(secret));
      if(method==='GET'&&path==='/v1/presence')return json(res,200,registry.presence(secret));
      if(method==='POST'&&path==='/v1/probe')return json(res,201,registry.requestProbe(secret));
      if(method==='GET'&&path==='/v1/probe')return json(res,200,registry.probeStatus(secret));
      return json(res,404,{error:'Rendezvous request unavailable.'});
    }catch(error){
      if(res.destroyed||res.writableEnded)return;
      if(upload)res.setHeader('Connection','close');
      if(error instanceof RendezvousError)return json(res,error.status,{error:error.message});
      return json(res,500,{error:'Rendezvous operation failed.'});
    }
  };
  const server=tls?createHttpsServer({...tls,minVersion:'TLSv1.2'},handle):createServer(handle);
  server.maxConnections=32;server.requestTimeout=10_000;server.headersTimeout=5_000;server.keepAliveTimeout=3_000;server.maxRequestsPerSocket=100;
  server.setTimeout(10_000,socket=>socket.destroy());
  // Bound retention even when no clients call the service.
  let sweeper:ReturnType<typeof setInterval>|undefined;
  let sweepFailed=false;
  server.on('listening',()=>{sweeper=setInterval(()=>{
    try{registry.sweep();sweepFailed=false;}
    catch{if(!sweepFailed)console.error('Relay cleanup failed; authenticated operations will recheck device storage.');sweepFailed=true;}
  },5000);sweeper.unref();});
  server.once('close',()=>{if(sweeper)clearInterval(sweeper);registry.close();});
  return {server,origin,listen:()=>server.listen(port,policy.host)};
}
async function main(){
  const port=Number(process.env.POCKETPC_RENDEZVOUS_PORT??4197);
  let provisions;
  try{provisions=JSON.parse(process.env.POCKETPC_RENDEZVOUS_HOSTS??'[]');}catch{throw Error('Invalid rendezvous host provisioning.');}
  const cert=process.env.POCKETPC_RENDEZVOUS_TLS_CERT,key=process.env.POCKETPC_RENDEZVOUS_TLS_KEY;
  if(Boolean(cert)!==Boolean(key))throw Error('Set both rendezvous TLS paths.');
  const instance=createRendezvousService(provisions,port,cert&&key?{cert:await readFile(cert),key:await readFile(key)}:undefined,process.env.POCKETPC_RENDEZVOUS_DEVICES_DB,configuredRelayNetwork(process.env));
  instance.server.on('error',()=>{console.error('Could not start rendezvous on the configured interface. No fallback interface was opened.');process.exitCode=1;});
  instance.server.on('listening',()=>console.log('Rendezvous at '+instance.origin));
  instance.listen();
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(error=>{console.error(error instanceof Error?error.message:'Rendezvous startup failed.');process.exitCode=1;});
}
