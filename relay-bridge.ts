import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { rendezvousClient,reconnectRelayHost,resumeChunkUpload } from './rendezvous-client.ts';
import { validHostId,validRelaySecret } from './rendezvous.ts';
import { chunkRelayLimits,sealChunkedRelayFile } from './relay-transfer.ts';
import { readRelayProfile,relayEnvironmentPresent,validateRelayProfile } from './relay-profile.ts';

type RelayClient=ReturnType<typeof rendezvousClient>;
export class RelayBridgeError extends Error {
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}

// A dedicated, explicitly provisioned host credential is never returned to the
// workspace UI. The only data plane operation is a deliberately selected file.
export class RelayBridge {
  private client:RelayClient;
  private id:string;
  private secret:string;
  private endpoint:string;
  private timer?:ReturnType<typeof setTimeout>;
  private heartbeat?:Promise<void>;
  private active?:Promise<unknown>;
  private stopped=false;
  private securityBlocked=false;
  private lockdownTask?:Promise<'closed'|'unconfirmed'>;
  private started=false;
  private online=false;
  private lastCheckAt:number|null=null;
  private lastSuccessAt:number|null=null;
  private readonly privateNetwork:boolean;
  private current?:{series:string;expiresAt:number};
  constructor(endpoint:string,certificate:Buffer,id:string,secret:string,privateNetwork=false){
    if(!validHostId(id)||!validRelaySecret(secret)||!endpoint.startsWith('https:'))throw Error('Relay integration requires a provisioned host and explicitly trusted HTTPS.');
    this.client=rendezvousClient(endpoint,{certificate,privateNetwork});this.endpoint=endpoint;this.id=id;this.secret=secret;this.privateNetwork=privateNetwork;
  }
  start(){if(this.stopped||this.started)return;this.started=true;if(!this.securityBlocked)this.tick();}
  private tick(){
    this.heartbeat=(async()=>{try{await this.renewPresence();}catch{}})();
    void this.heartbeat.finally(()=>{this.heartbeat=undefined;if(!this.stopped&&!this.securityBlocked){this.timer=setTimeout(()=>{this.timer=undefined;this.tick();},15_000);this.timer.unref();}});
  }
  private async renewPresence(){
    try{await reconnectRelayHost(this.client,this.id,this.secret);this.online=true;this.lastSuccessAt=Date.now();}
    catch(error){this.online=false;throw error;}
    finally{this.lastCheckAt=Date.now();}
  }
  status(){
    if(this.current&&this.current.expiresAt<=Date.now())this.current=undefined;
    return {enabled:!this.stopped,online:this.online&&!this.stopped&&!this.securityBlocked,securityBlocked:this.securityBlocked,mode:this.privateNetwork?'private-network':'local-https',checking:Boolean(this.heartbeat),lastCheckAt:this.lastCheckAt,lastSuccessAt:this.lastSuccessAt,maxBytes:chunkRelayLimits.fileBytes,busy:Boolean(this.active),offer:this.current??null};
  }
  async offer(name:string,bytes:Buffer,authorized:()=>boolean){
    if(this.stopped||!authorized())throw new RelayBridgeError(403,'Owner access is required.');
    if(this.securityBlocked)throw new RelayBridgeError(409,'Relay sharing paused for workspace security. Secure the workspace again to confirm revocation.');
    if(this.active)throw new RelayBridgeError(429,'A relay offer is already being prepared.');
    let sealed:ReturnType<typeof sealChunkedRelayFile>;
    try{sealed=sealChunkedRelayFile(name,bytes);}catch{throw new RelayBridgeError(400,'Choose a valid cached file up to 4 MiB.');}
    const allowed=()=>!this.stopped&&!this.securityBlocked&&authorized();
    const operation=(async()=>{
      try{
        await this.renewPresence();
        if(!allowed())throw new RelayBridgeError(403,'Owner access ended.');
        const offer=await this.client.createChunkOffer(this.id,this.secret,sealed.series,sealed.size,sealed.manifest);
        const result=await resumeChunkUpload(this.client,this.id,this.secret,sealed,allowed);
        if(!allowed())throw new RelayBridgeError(403,'Owner access ended.');
        this.online=true;
        this.current={series:sealed.series,expiresAt:Date.now()+result.expiresInMs};
        return {series:sealed.series,endpoint:this.endpoint,ticket:offer.ticket,key:sealed.key,expiresInMs:result.expiresInMs};
      }catch(error){
        // An offer whose result cannot be delivered must not remain published.
        // If the relay is unavailable, its existing lease/lifetime still bounds it.
        await this.client.revokeChunkOffer(this.id,this.secret,sealed.series).catch(()=>{});
        if(error instanceof RelayBridgeError)throw error;
        if(!allowed())throw new RelayBridgeError(403,'Owner access ended.');
        throw new RelayBridgeError(409,'Could not create a relay offer. Check connectivity or revoke the previous offer and try again.');
      }
    })();this.active=operation;
    try{return await operation;}finally{this.active=undefined;}
  }
  async revoke(series:string){
    if(this.stopped||!validHostId(series))throw new RelayBridgeError(400,'Invalid relay offer.');
    try{await this.client.revokeChunkOffer(this.id,this.secret,series);}
    catch(error){if((error as {status?:number})?.status!==404)throw new RelayBridgeError(409,'Could not revoke the relay offer. It will expire automatically.');}
    if(this.current?.series===series)this.current=undefined;
    return {revoked:true};
  }
  // A dedicated workspace relay identity owns these temporary capabilities.
  // Pause all renewal and new offers before awaiting active work; a confirmed
  // disconnect invalidates even offers whose creation response was lost.
  secureWorkspace(){
    if(this.lockdownTask)return this.lockdownTask;
    if(this.stopped)return Promise.resolve('unconfirmed' as const);
    this.securityBlocked=true;
    if(this.timer)clearTimeout(this.timer);this.timer=undefined;
    const operation=(async()=>{
      await Promise.allSettled([this.active,this.heartbeat]);
      this.online=false;
      try{
        const result=await this.client.disconnect(this.id,this.secret);
        if(result?.online!==false)return 'unconfirmed' as const;
        this.current=undefined;
        this.securityBlocked=false;
        return 'closed' as const;
      }catch{return 'unconfirmed' as const;}
    })();
    this.lockdownTask=operation.finally(()=>{
      this.lockdownTask=undefined;
      // A failed confirmation deliberately leaves heartbeat and new offers
      // paused. The owner may retry the authenticated recovery action.
      if(!this.stopped&&!this.securityBlocked&&this.started)this.tick();
    });
    return this.lockdownTask;
  }
  async stop(){
    this.stopped=true;this.online=false;if(this.timer)clearTimeout(this.timer);this.timer=undefined;
    await Promise.allSettled([this.active,this.heartbeat,this.lockdownTask]);
    if(this.started)await this.client.disconnect(this.id,this.secret).catch(()=>{});
  }
}

export async function configuredRelayBridge(env:NodeJS.ProcessEnv,authEnabled:boolean,savedPath?:string){
  const endpoint=env.POCKETPC_RELAY_ENDPOINT,id=env.POCKETPC_RELAY_HOST_ID,secret=env.POCKETPC_RELAY_HOST_KEY,cert=env.POCKETPC_RELAY_CERT;
  const privateNetwork=env.POCKETPC_RELAY_PRIVATE_NETWORK;
  if(!relayEnvironmentPresent(env)){
    if(!savedPath)return undefined;
    const saved=await readRelayProfile(savedPath);if(!saved?.enabled)return undefined;
    if(!authEnabled)throw Error('Saved relay profile requires authenticator mode.');
    validateRelayProfile(saved);
    return new RelayBridge(saved.endpoint,Buffer.from(saved.certificatePem),saved.hostId,saved.hostKey,saved.privateNetwork);
  }
  if(privateNetwork!==undefined&&privateNetwork!=='1'&&privateNetwork!=='0')throw Error('Invalid private relay network setting.');
  if(!authEnabled||!endpoint||!id||!secret||!cert||!isAbsolute(cert))throw Error('Relay integration requires authenticator mode and all four explicit relay settings.');
  return new RelayBridge(endpoint,await readFile(cert),id,secret,privateNetwork==='1');
}
