import { performance } from 'node:perf_hooks';
import { isIP } from 'node:net';
import { normalizePeer } from './network-policy.ts';

// Local/private development budgets, not a public ingress security service.
// Account identity and capability checks still happen after admission.
const limits=Object.freeze({
  receiver:{peerBurst:20,peerRate:1,peerConcurrent:4,globalBurst:40,globalRate:4,globalConcurrent:16},
  guest:{peerBurst:64,peerRate:16,peerConcurrent:16,globalBurst:192,globalRate:48,globalConcurrent:64},
  control:{peerBurst:128,peerRate:32,peerConcurrent:64,globalBurst:256,globalRate:96,globalConcurrent:128},
  recovery:{peerBurst:16,peerRate:2,peerConcurrent:4,globalBurst:48,globalRate:8,globalConcurrent:16},
});
type Category=keyof typeof limits;
type Bucket={tokens:number;at:number;active:number};
type Decision={allowed:true;release:()=>void}|{allowed:false;retryAfter:number};
const maxPeers=128, idleMs=5*60_000;

export function pcCategory(path:string,method:string):Category{
  const [, , section,id,action,extra]=path.split('/');
  if(section==='receivers'&&method==='POST'&&!id)return 'receiver';
  if(section==='receivers'||section==='guest'||section==='live-download'||(section==='requests'&&id))return 'guest';
  if(extra===undefined&&(
    (section==='devices'&&method==='POST'&&(id==='secure-workspace'?!action:Boolean(id)&&action==='remove'))||
    (method==='DELETE'&&((section==='owner'&&!id)||(section==='devices'&&id&&!action)||
      (section==='share'&&id&&!action)||(section==='activity'&&id&&action==='delivery')))
  ))return 'recovery';
  return 'control';
}

export class PcAdmission{
  private readonly global=new Map<Category,Bucket>();
  private readonly peers=new Map<Category,Map<string,Bucket>>();
  private readonly clock:()=>number;
  constructor(clock:()=>number=()=>performance.now()){this.clock=clock}
  private refill(bucket:Bucket,burst:number,rate:number,now:number){
    bucket.tokens=Math.min(burst,bucket.tokens+Math.max(0,now-bucket.at)*rate/1000);
    bucket.at=Math.max(bucket.at,now);
  }
  admit(address:string|undefined,path:string,method:string):Decision{
    const peer=address&&normalizePeer(address);
    if(!peer||!isIP(peer))return {allowed:false,retryAfter:1};
    const category=pcCategory(path,method),limit=limits[category],now=this.clock();
    let global=this.global.get(category);
    if(!global){global={tokens:limit.globalBurst,at:now,active:0};this.global.set(category,global)}
    this.refill(global,limit.globalBurst,limit.globalRate,now);
    if(global.active>=limit.globalConcurrent)return {allowed:false,retryAfter:1};
    if(global.tokens<1)return {allowed:false,retryAfter:Math.max(1,Math.ceil((1-global.tokens)/limit.globalRate))};
    let peers=this.peers.get(category);
    if(!peers){peers=new Map();this.peers.set(category,peers)}
    let bucket=peers.get(peer);
    if(!bucket){
      if(peers.size>=maxPeers){
        for(const [key,value] of peers)if(!value.active&&now-value.at>=idleMs)peers.delete(key);
        if(peers.size>=maxPeers)return {allowed:false,retryAfter:1};
      }
      bucket={tokens:limit.peerBurst,at:now,active:0};peers.set(peer,bucket);
    }
    this.refill(bucket,limit.peerBurst,limit.peerRate,now);
    if(bucket.active>=limit.peerConcurrent)return {allowed:false,retryAfter:1};
    if(bucket.tokens<1)return {allowed:false,retryAfter:Math.max(1,Math.ceil((1-bucket.tokens)/limit.peerRate))};
    bucket.tokens--;bucket.active++;global.tokens--;global.active++;
    let released=false;
    return {allowed:true,release:()=>{if(!released){released=true;bucket.active--;global.active--}}};
  }
}
