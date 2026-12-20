import { performance } from 'node:perf_hooks';
import { normalizePeer } from './network-policy.ts';

export const relayAdmissionLimits=Object.freeze({
  sender:{burst:64,perSecond:4,concurrent:4},
  recipient:{burst:48,perSecond:3,concurrent:4},
  diagnostic:{burst:12,perSecond:1,concurrent:2},
  revoke:{burst:12,perSecond:1,concurrent:2}
});
type Category=keyof typeof relayAdmissionLimits;
type Bucket={tokens:number;at:number;active:number};
type Decision={allowed:true;release:()=>void}|{allowed:false;retryAfter:number};
export function relayCategory(path:string,method:string):Category{
  if(path==='/v1/health'||path==='/v1/readiness')return 'diagnostic';
  if(path.startsWith('/v1/hosts/')){
    // A separate small budget for owner cancellation and disconnect. Actual
    // route matching and credential checks still happen in the registry.
    if(method==='DELETE')return 'revoke';
    return 'sender';
  }
  return 'recipient';
}
// Fixed, configured peer keys, not caller-controlled tokens or arbitrary IPs.
// Every admitted request counts, including malformed or denied credentials.
export class RelayAdmission {
  private peers:Set<string>;
  private buckets=new Map<string,Bucket>();
  private clock:()=>number;
  constructor(peers:readonly string[],clock:()=>number=()=>performance.now()){
    this.peers=new Set(peers.map(normalizePeer));this.clock=clock;
  }
  admit(address:string|undefined,path:string,method:string):Decision{
    const peer=address&&normalizePeer(address);
    if(!peer||!this.peers.has(peer))return {allowed:false,retryAfter:1};
    const role=relayCategory(path,method),limit=relayAdmissionLimits[role],id=peer+':'+role,now=this.clock();
    let bucket=this.buckets.get(id);
    if(!bucket){bucket={tokens:limit.burst,at:now,active:0};this.buckets.set(id,bucket);}
    const elapsed=Math.max(0,now-bucket.at);bucket.tokens=Math.min(limit.burst,bucket.tokens+elapsed*limit.perSecond/1000);bucket.at=Math.max(bucket.at,now);
    if(bucket.active>=limit.concurrent)return {allowed:false,retryAfter:1};
    if(bucket.tokens<1)return {allowed:false,retryAfter:Math.max(1,Math.ceil((1-bucket.tokens)/limit.perSecond))};
    bucket.tokens--;bucket.active++;
    let released=false;
    return {allowed:true,release:()=>{if(!released){released=true;bucket.active--;}}};
  }
}
