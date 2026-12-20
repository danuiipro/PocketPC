import { createHash,randomBytes,timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { relayTransferLimits,validateRelayEnvelope,chunkRelayLimits,chunkPlan,chunkEnvelopeLength,validateChunkFrame,validSeries } from './relay-transfer.ts';
import { RelayDeviceStore,deviceTokenHash,parseDevicePublicKey,trustedDeviceLimits,verifyRelayDeviceChallenge } from './relay-devices.ts';
import type { TrustedRelayDevice } from './relay-devices.ts';

export const presenceLimits=Object.freeze({hosts:16,heartbeatMs:45_000,inviteMs:120_000,receiptMs:300_000,invitesPerHost:4,receiptsPerHost:8,probeMs:30_000});
export const validHostId=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_-]{22}$/.test(value);
export const validRelaySecret=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
const digest=(value:string)=>createHash('sha256').update(value).digest();
const key=(value:string)=>digest(value).toString('hex');
export const newHostId=()=>randomBytes(16).toString('base64url');
export const newRelaySecret=()=>randomBytes(32).toString('base64url');
type Provision={id:string;secret:string};
type Host={secret:Buffer;onlineUntil:number;generation:number};
type Capability={host:string;generation:number;expires:number;connectionId:string;deviceId?:string};
type DeviceChallenge={host:string;generation:number;nonce:string;expires:number};
type Probe={id:string;expires:number;acknowledged:boolean};
type Offer={id:string;host:string;generation:number;expires:number;envelope:Buffer;downloads:number};
type ChunkOffer={id:string;instance:string;host:string;generation:number;expires:number;size:number;reserved:number;manifest:Buffer;chunks:Map<number,Buffer>;downloads:Map<number,number>;published:boolean};

export class RendezvousError extends Error {
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
const denied=()=>new RendezvousError(401,'Invalid or expired rendezvous credential.');
// Presence and explicitly offered opaque envelopes only. There is no filesystem,
// PC session, arbitrary destination, or forwarding interface in this module.
export class RendezvousRegistry {
  private hosts=new Map<string,Host>();
  private invites=new Map<string,Capability>();
  private receipts=new Map<string,Capability>();
  // One bounded, fixed-operation message per receipt. No user payload or address.
  private probes=new Map<string,Probe>();
  private offers=new Map<string,Offer>();
  private chunkOffers=new Map<string,ChunkOffer>();
  private deviceChallenges=new Map<string,DeviceChallenge>();
  private devices:RelayDeviceStore;
  private wallClock:()=>number;
  private clock:()=>number;
  constructor(provisions:Provision[],clock:()=>number=()=>performance.now(),deviceDatabase?:string,wallClock:()=>number=()=>Date.now()){
    if(!Array.isArray(provisions)||provisions.length<1||provisions.length>presenceLimits.hosts||
      provisions.some(p=>!p||!validHostId(p.id)||!validRelaySecret(p.secret))||
      new Set(provisions.map(p=>p.id)).size!==provisions.length||
      new Set(provisions.map(p=>p.secret)).size!==provisions.length)
      throw Error('Provision 1-16 unique host IDs and independent generated rendezvous keys.');
    this.clock=clock;
    for(const p of provisions)this.hosts.set(p.id,{secret:digest(p.secret),onlineUntil:0,generation:0});
    this.wallClock=wallClock;this.devices=new RelayDeviceStore(deviceDatabase);
    try{this.devices.retainHosts(new Map([...this.hosts].map(([id,host])=>[id,host.secret.toString('hex')])),this.wallClock());}
    catch(error){this.devices.close();throw error;}
  }
  private prune(now:number){
    for(const [id,host] of this.hosts)if(host.onlineUntil!==0&&host.onlineUntil<=now){
      host.onlineUntil=0;host.generation++;
      this.removeCapabilities(id);
    }
    for(const records of [this.invites,this.receipts])for(const [id,record] of records)
      if(record.expires<=now)records.delete(id);
    for(const [id,probe] of this.probes)if(!this.receipts.has(id)||probe.expires<=now)this.probes.delete(id);
    for(const [id,offer] of this.offers)if(offer.expires<=now)this.offers.delete(id);
    for(const [id,offer] of this.chunkOffers)if(offer.expires<=now)this.chunkOffers.delete(id);
    for(const id of this.devices.expire(this.wallClock()))this.removeDeviceCapabilities(id);
    for(const [id,challenge] of this.deviceChallenges)if(challenge.expires<=now||!this.devices.getById(id))this.deviceChallenges.delete(id);
    for(const [token,record] of this.receipts)if(record.deviceId&&!this.deviceCurrent(this.devices.getById(record.deviceId))){this.receipts.delete(token);this.probes.delete(token);}
  }
  sweep(){this.prune(this.clock());}
  close(){this.devices.close();}
  private removeDeviceCapabilities(id:string){
    this.deviceChallenges.delete(id);
    for(const [token,record] of this.receipts)if(record.deviceId===id){this.receipts.delete(token);this.probes.delete(token);}
  }
  private removeCapabilities(host:string){
    for(const records of [this.invites,this.receipts])for(const [id,record] of records)if(record.host===host){records.delete(id);this.probes.delete(id);}
    for(const [id,offer] of this.offers)if(offer.host===host)this.offers.delete(id);
    for(const [id,offer] of this.chunkOffers)if(offer.host===host)this.chunkOffers.delete(id);
    for(const [id,challenge] of this.deviceChallenges)if(challenge.host===host)this.deviceChallenges.delete(id);
  }
  private authenticate(id:string,secret:string){
    const host=this.hosts.get(id);
    if(!host||!validRelaySecret(secret)||!timingSafeEqual(host.secret,digest(secret)))throw denied();
    return host;
  }
  heartbeat(id:string,secret:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    host.onlineUntil=now+presenceLimits.heartbeatMs;
    return {online:true,expiresInMs:presenceLimits.heartbeatMs};
  }
  invite(id:string,secret:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host must be online before creating an invitation.');
    if([...this.invites.values()].filter(record=>record.host===id).length>=presenceLimits.invitesPerHost)
      throw new RendezvousError(429,'Pending invitation limit reached.');
    const token=newRelaySecret(),connectionId=newHostId();this.invites.set(key(token),{host:id,generation:host.generation,expires:now+presenceLimits.inviteMs,connectionId});
    return {invitation:token,connectionId,expiresInMs:presenceLimits.inviteMs};
  }
  redeem(secret:string){
    const now=this.clock();this.prune(now);
    if(!validRelaySecret(secret))throw denied();
    const hashed=key(secret),invite=this.invites.get(hashed);
    if(!invite)throw denied();
    const host=this.hosts.get(invite.host);
    if(!host||host.onlineUntil<=now||host.generation!==invite.generation)throw denied();
    if([...this.receipts.values()].filter(record=>record.host===invite.host).length>=presenceLimits.receiptsPerHost)
      throw new RendezvousError(429,'Active presence receipt limit reached.');
    // Synchronous consumption prevents two requests redeeming the same invite.
    this.invites.delete(hashed);
    const receipt=newRelaySecret();
    this.receipts.set(key(receipt),{host:invite.host,generation:invite.generation,expires:now+presenceLimits.receiptMs,connectionId:invite.connectionId});
    return {receipt,connectionId:invite.connectionId,expiresInMs:presenceLimits.receiptMs};
  }
  private receipt(secret:string,now:number){
    this.prune(now);
    if(!validRelaySecret(secret))throw denied();
    const id=key(secret),record=this.receipts.get(id);
    const host=record&&this.hosts.get(record.host);
    if(!record||!host||host.onlineUntil<=now||host.generation!==record.generation)throw denied();
    return {id,record,host};
  }
  presence(secret:string){
    const now=this.clock(),{record}=this.receipt(secret,now);
    return {online:true,expiresInMs:Math.max(0,Math.floor(record.expires-now))};
  }
  listConnections(id:string,secret:string){
    this.authenticate(id,secret);const now=this.clock();this.prune(now);
    const connections=[];
    for(const [state,records] of [['invited',this.invites],['connected',this.receipts]] as const)
      for(const record of records.values())if(record.host===id)connections.push({id:record.connectionId,state,expiresInMs:Math.max(0,Math.floor(record.expires-now))});
    return {connections};
  }
  revokeConnection(id:string,secret:string,connectionId:string){
    this.authenticate(id,secret);this.prune(this.clock());
    for(const records of [this.invites,this.receipts])for(const [token,record] of records)if(record.host===id&&record.connectionId===connectionId){
      records.delete(token);this.probes.delete(token);return {revoked:true};
    }
    throw new RendezvousError(404,'Relay connection unavailable.');
  }
  checkDeviceEnroll(id:string,secret:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    if(this.devices.list(id).length>=trustedDeviceLimits.perHost)throw new RendezvousError(429,'Trusted device limit reached.');
    return {generation:host.generation};
  }
  enrollDevice(id:string,secret:string,publicKey:Buffer,generation:number){
    const current=this.checkDeviceEnroll(id,secret);
    if(current.generation!==generation)throw new RendezvousError(409,'Host connection changed during enrollment.');
    try{parseDevicePublicKey(publicKey);}catch{throw new RendezvousError(400,'Invalid trusted device public key.');}
    const host=this.authenticate(id,secret),deviceId=newHostId(),token=newRelaySecret(),expires=this.wallClock()+trustedDeviceLimits.lifetimeMs;
    if(!this.devices.enroll({id:deviceId,host:id,binding:host.secret.toString('hex'),tokenHash:deviceTokenHash(token),publicKey,expires}))throw new RendezvousError(409,'Trusted device already enrolled or limit reached.');
    return {hostId:id,deviceId,token,expiresAt:expires};
  }
  listDevices(id:string,secret:string){
    this.authenticate(id,secret);this.prune(this.clock());
    return {devices:this.devices.list(id).map(device=>({id:device.id,expiresAt:device.expires,connected:[...this.receipts.values()].some(receipt=>receipt.deviceId===device.id)}))};
  }
  revokeDevice(id:string,secret:string,deviceId:string){
    this.authenticate(id,secret);this.prune(this.clock());const device=this.devices.getById(deviceId);
    if(!device||device.host!==id)throw new RendezvousError(404,'Trusted device unavailable.');
    this.devices.remove(deviceId);this.removeDeviceCapabilities(deviceId);return {revoked:true};
  }
  private deviceCurrent(device:TrustedRelayDevice|undefined){
    return Boolean(device&&device.expires>this.wallClock()&&this.hosts.get(device.host)?.secret.toString('hex')===device.binding);
  }
  private trustedDevice(token:string){
    const now=this.clock();this.prune(now);
    if(!validRelaySecret(token))throw denied();
    const device=this.devices.get(deviceTokenHash(token));
    if(!device||!this.deviceCurrent(device))throw denied();
    const host=this.hosts.get(device.host)!;
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    return {device,host,now};
  }
  deviceChallenge(token:string){
    const {device,host,now}=this.trustedDevice(token);
    let challenge=this.deviceChallenges.get(device.id);
    if(!challenge||challenge.generation!==host.generation){
      challenge={host:device.host,generation:host.generation,nonce:newRelaySecret(),expires:now+Math.min(trustedDeviceLimits.challengeMs,device.expires-this.wallClock())};
      this.deviceChallenges.set(device.id,challenge);
    }
    return {hostId:device.host,deviceId:device.id,nonce:challenge.nonce,expiresInMs:Math.max(0,Math.floor(challenge.expires-now))};
  }
  reconnectDevice(token:string,nonce:string,signature:Buffer){
    const {device,host,now}=this.trustedDevice(token),challenge=this.deviceChallenges.get(device.id);
    if(!challenge||challenge.generation!==host.generation||nonce!==challenge.nonce)throw denied();
    this.deviceChallenges.delete(device.id); // consume before checking the proof, including failures
    let valid=false;
    try{valid=verifyRelayDeviceChallenge(device.publicKey,device.host,device.id,challenge.nonce,signature);}catch{}
    if(!valid)throw denied();
    const count=[...this.receipts.values()].filter(record=>record.host===device.host&&record.deviceId!==device.id).length;
    if(count>=presenceLimits.receiptsPerHost)throw new RendezvousError(429,'Active presence receipt limit reached.');
    this.removeDeviceCapabilities(device.id);
    const receipt=newRelaySecret(),lifetime=Math.min(presenceLimits.receiptMs,device.expires-this.wallClock());
    if(lifetime<=0)throw denied();
    this.receipts.set(key(receipt),{host:device.host,generation:host.generation,expires:now+lifetime,connectionId:device.id,deviceId:device.id});
    return {receipt,connectionId:device.id,expiresInMs:lifetime};
  }
  requestProbe(secret:string){
    const now=this.clock(),{id,record}=this.receipt(secret,now);
    if(this.probes.has(id))throw new RendezvousError(409,'A relay probe is already active.');
    const probe={id:newHostId(),expires:Math.min(now+presenceLimits.probeMs,record.expires),acknowledged:false};
    this.probes.set(id,probe);
    return {status:'pending',expiresInMs:Math.floor(probe.expires-now)};
  }
  probeStatus(secret:string){
    const now=this.clock(),{id}=this.receipt(secret,now),probe=this.probes.get(id);
    if(!probe)return {status:'none'};
    return {status:probe.acknowledged?'acknowledged':'pending',expiresInMs:Math.floor(probe.expires-now)};
  }
  pendingProbes(id:string,secret:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    const probes=[];
    for(const [receipt,probe] of this.probes)if(this.receipts.get(receipt)?.host===id&&!probe.acknowledged)
      probes.push({id:probe.id,expiresInMs:Math.floor(probe.expires-now)});
    return {probes};
  }
  acknowledgeProbe(id:string,secret:string,probeId:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    for(const [receipt,probe] of this.probes)if(probe.id===probeId&&this.receipts.get(receipt)?.host===id){
      probe.acknowledged=true;return {acknowledged:true};
    }
    throw new RendezvousError(404,'Relay probe unavailable.');
  }
  checkOfferCapacity(id:string,secret:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    if([...this.offers.values()].filter(offer=>offer.host===id).length>=relayTransferLimits.perHost)
      throw new RendezvousError(429,'Active relay file offer limit reached.');
    return {generation:host.generation};
  }
  offerFile(id:string,secret:string,envelope:Buffer,generation:number){
    const current=this.checkOfferCapacity(id,secret);
    if(current.generation!==generation)throw new RendezvousError(409,'Host connection changed during upload.');
    try{validateRelayEnvelope(envelope);}catch{throw new RendezvousError(400,'Invalid relay file envelope.');}
    const ticket=newRelaySecret(),offerId=newHostId(),now=this.clock();
    this.offers.set(key(ticket),{id:offerId,host:id,generation,expires:now+relayTransferLimits.lifetimeMs,envelope:Buffer.from(envelope),downloads:0});
    return {id:offerId,ticket,expiresInMs:relayTransferLimits.lifetimeMs};
  }
  private findOffer(ticket:string){
    const now=this.clock();this.prune(now);
    if(!validRelaySecret(ticket))throw denied();
    const id=key(ticket),offer=this.offers.get(id),host=offer&&this.hosts.get(offer.host);
    if(!offer||!host||host.onlineUntil<=now||host.generation!==offer.generation)throw denied();
    return {id,offer};
  }
  downloadOffer(ticket:string){
    const {offer}=this.findOffer(ticket);
    if(offer.downloads>=relayTransferLimits.maxDownloads)throw new RendezvousError(429,'Relay file download limit reached.');
    offer.downloads++;
    return Buffer.from(offer.envelope);
  }
  consumeOffer(ticket:string){
    const {id}=this.findOffer(ticket);this.offers.delete(id);return {consumed:true};
  }
  revokeOffer(id:string,secret:string,offerId:string){
    this.authenticate(id,secret);this.prune(this.clock());
    for(const [ticket,offer] of this.offers)if(offer.id===offerId&&offer.host===id){this.offers.delete(ticket);return {revoked:true};}
    throw new RendezvousError(404,'Relay file offer unavailable.');
  }
  checkChunkCreate(id:string,secret:string,series:string,size:number){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    if(!validSeries(series))throw new RendezvousError(400,'Invalid relay series ID.');
    let reserved:number;
    try{reserved=chunkPlan(size).reserved;}catch{throw new RendezvousError(400,'Invalid chunked file size.');}
    if([...this.chunkOffers.values()].some(offer=>offer.host===id))throw new RendezvousError(429,'One chunked offer per host.');
    if([...this.chunkOffers.values()].reduce((sum,offer)=>sum+offer.reserved,0)+reserved>chunkRelayLimits.totalBytes)
      throw new RendezvousError(429,'Relay chunk reservation limit reached.');
    return {generation:host.generation,reserved};
  }
  createChunkOffer(id:string,secret:string,series:string,size:number,manifest:Buffer,generation:number){
    const current=this.checkChunkCreate(id,secret,series,size);
    if(current.generation!==generation)throw new RendezvousError(409,'Host connection changed during upload.');
    try{validateChunkFrame(manifest);}catch{throw new RendezvousError(400,'Invalid encrypted relay manifest.');}
    const ticket=newRelaySecret();this.chunkOffers.set(key(ticket),{id:series,instance:newHostId(),host:id,generation,expires:this.clock()+chunkRelayLimits.lifetimeMs,size,reserved:current.reserved,manifest:Buffer.from(manifest),chunks:new Map(),downloads:new Map(),published:false});
    return {id:series,ticket,expiresInMs:chunkRelayLimits.lifetimeMs};
  }
  private hostChunkOffer(id:string,secret:string,series:string){
    const host=this.authenticate(id,secret),now=this.clock();this.prune(now);
    if(host.onlineUntil<=now)throw new RendezvousError(409,'Host is not online.');
    for(const [ticket,offer] of this.chunkOffers)if(offer.id===series&&offer.host===id&&offer.generation===host.generation)return {ticket,offer};
    throw new RendezvousError(404,'Chunked relay offer unavailable.');
  }
  private chunkStatus(offer:ChunkOffer){return {id:offer.id,size:offer.size,count:chunkPlan(offer.size).count,uploaded:[...offer.chunks.keys()].sort((a,b)=>a-b),published:offer.published,expiresInMs:Math.max(0,Math.floor(offer.expires-this.clock()))};}
  getChunkStatus(id:string,secret:string,series:string){return this.chunkStatus(this.hostChunkOffer(id,secret,series).offer);}
  checkChunkUpload(id:string,secret:string,series:string,index:number){
    const {offer}=this.hostChunkOffer(id,secret,series);
    if(offer.published)throw new RendezvousError(409,'Chunked offer already published.');
    let length:number;
    try{length=chunkEnvelopeLength(offer.size,index);}catch{throw new RendezvousError(400,'Invalid relay chunk index.');}
    return {length,instance:offer.instance};
  }
  uploadChunk(id:string,secret:string,series:string,index:number,frame:Buffer,instance:string){
    const current=this.checkChunkUpload(id,secret,series,index);
    if(current.instance!==instance)throw new RendezvousError(409,'Chunked offer changed during upload.');
    try{validateChunkFrame(frame,current.length);}catch{throw new RendezvousError(400,'Invalid encrypted relay chunk.');}
    const {offer}=this.hostChunkOffer(id,secret,series),existing=offer.chunks.get(index);
    if(existing&&!existing.equals(frame))throw new RendezvousError(409,'Relay chunk already stored with different bytes.');
    if(!existing)offer.chunks.set(index,Buffer.from(frame));
    return this.chunkStatus(offer);
  }
  publishChunkOffer(id:string,secret:string,series:string){
    const {offer}=this.hostChunkOffer(id,secret,series);
    if(offer.chunks.size!==chunkPlan(offer.size).count)throw new RendezvousError(409,'Chunked offer is incomplete.');
    offer.published=true;return this.chunkStatus(offer);
  }
  revokeChunkOffer(id:string,secret:string,series:string){
    const {ticket}=this.hostChunkOffer(id,secret,series);this.chunkOffers.delete(ticket);return {revoked:true};
  }
  private guestChunkOffer(ticket:string){
    const now=this.clock();this.prune(now);
    if(!validRelaySecret(ticket))throw denied();
    const token=key(ticket),offer=this.chunkOffers.get(token),host=offer&&this.hosts.get(offer.host);
    if(!offer||!host||!offer.published||host.onlineUntil<=now||host.generation!==offer.generation)throw denied();
    return {token,offer};
  }
  guestChunkManifest(ticket:string){
    const {offer}=this.guestChunkOffer(ticket);return {series:offer.id,size:offer.size,count:chunkPlan(offer.size).count,manifest:offer.manifest.toString('base64url')};
  }
  downloadChunk(ticket:string,index:number){
    const {offer}=this.guestChunkOffer(ticket),chunk=offer.chunks.get(index);
    if(!chunk)throw new RendezvousError(404,'Relay chunk unavailable.');
    const downloads=offer.downloads.get(index)??0;
    if(downloads>=chunkRelayLimits.maxDownloads)throw new RendezvousError(429,'Relay chunk download limit reached.');
    offer.downloads.set(index,downloads+1);return Buffer.from(chunk);
  }
  consumeChunkOffer(ticket:string){const {token}=this.guestChunkOffer(ticket);this.chunkOffers.delete(token);return {consumed:true};}
  disconnect(id:string,secret:string){
    const host=this.authenticate(id,secret);host.onlineUntil=0;host.generation++;this.removeCapabilities(id);
    return {online:false};
  }
}
