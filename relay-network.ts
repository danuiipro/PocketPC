import { approvedPeers,isOverlayIpv4,normalizePeer } from './network-policy.ts';

export type RelayNetwork={host:string;hostPeers:string[];recipientPeers:string[]};
export function relayNetwork(settings:RelayNetwork|undefined,secure:boolean){
  if(settings===undefined)return {host:'127.0.0.1',privateNetwork:false,hostPeers:[] as string[],recipientPeers:[] as string[]};
  if(!settings||!secure||!isOverlayIpv4(settings.host))throw Error('Private relay requires trusted HTTPS and an authorized private-network IPv4 interface.');
  const hostPeers=approvedPeers(settings.hostPeers),recipientPeers=approvedPeers(settings.recipientPeers);
  if(!hostPeers.length||!recipientPeers.length)throw Error('Private relay requires explicit sender and recipient peer allowlists.');
  return {host:settings.host,privateNetwork:true,hostPeers,recipientPeers};
}
export function configuredRelayNetwork(env:NodeJS.ProcessEnv):RelayNetwork|undefined{
  const host=env.POCKETPC_RENDEZVOUS_BIND,senders=env.POCKETPC_RENDEZVOUS_HOST_PEERS,recipients=env.POCKETPC_RENDEZVOUS_RECIPIENT_PEERS;
  if(host===undefined&&senders===undefined&&recipients===undefined)return undefined;
  if(!host||!senders||!recipients)throw Error('Set all three private relay network settings.');
  return {host,hostPeers:senders.split(',').map(value=>value.trim()),recipientPeers:recipients.split(',').map(value=>value.trim())};
}
export function relayRequestAllowed(policy:ReturnType<typeof relayNetwork>,address:string|undefined,path:string){
  if(!address)return false;
  const peer=normalizePeer(address);
  if(!policy.privateNetwork)return peer==='127.0.0.1';
  if(!isOverlayIpv4(peer))return false;
  const sender=policy.hostPeers.includes(peer),recipient=policy.recipientPeers.includes(peer);
  if(path==='/v1/health'||path==='/v1/readiness')return sender||recipient;
  // All host management routes require the sender allowlist as well as the
  // independent host bearer key. Recipients never gain management authority.
  return path.startsWith('/v1/hosts/')?sender:recipient;
}
export function relayPeerRoles(policy:ReturnType<typeof relayNetwork>,address:string|undefined){
  const peer=address&&normalizePeer(address);
  if(!policy.privateNetwork){const local=peer==='127.0.0.1';return {sender:local,recipient:local};}
  return {sender:Boolean(peer&&policy.hostPeers.includes(peer)),recipient:Boolean(peer&&policy.recipientPeers.includes(peer))};
}
export function relayEndpoint(endpoint:string,privateNetwork=false){
  const url=new URL(endpoint);
  const allowed=privateNetwork?url.protocol==='https:'&&isOverlayIpv4(url.hostname):['http:','https:'].includes(url.protocol)&&url.hostname==='127.0.0.1';
  if(!allowed||url.origin!==endpoint||!url.port||Number(url.port)<1024)throw Error('Rendezvous requires an explicit loopback origin or opted-in private-network HTTPS IPv4 origin and port.');
  return url;
}
