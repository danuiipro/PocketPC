import { isIP } from 'node:net';
import { X509Certificate, createHash } from 'node:crypto';
import { createSecureContext } from 'node:tls';

export function isPrivateIpv4(address: string) {
  return isIP(address)===4 && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address);
}
export function isOverlayIpv4(address: string) {
  return isIP(address)===4 && /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(address);
}
export function normalizePeer(address: string) {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}
export function approvedPeers(values: unknown) {
  if(!Array.isArray(values) || values.length>16 || values.some(value=>typeof value!=='string'||!isOverlayIpv4(value)))
    throw new Error('Choose up to 16 IPv4 peer addresses from your authorized private network.');
  return [...new Set(values)] as string[];
}
export function endpointName(name: string) {
  return isIP(name)===4 || (name.length<=253 && name.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
}
export function validateCertificate(cert:Buffer,key:Buffer,name:string,now=Date.now()) {
  if(!endpointName(name))throw new Error('Invalid TLS endpoint name.');
  const x509=new X509Certificate(cert);
  const expires=Date.parse(x509.validTo);
  if(now<Date.parse(x509.validFrom)||now>=expires)throw new Error('The TLS certificate is not currently valid.');
  if(!(isIP(name)===4?x509.checkIP(name):x509.checkHost(name,{subject:'never'})))
    throw new Error('The TLS certificate does not match the configured hostname or IP.');
  createSecureContext({cert,key,minVersion:'TLSv1.2'});
  return {expires,fingerprint:x509.fingerprint256};
}
export type ConnectionProfile={
 mode:'local'|'lan'|'private-remote'; endpoint:string; encrypted:boolean; authRequired:boolean;
 certificateExpires:number|null; allowedPeerCount:number|null;
};
export function connectionProfile(host:string,port:number,secure:boolean,name:string|undefined,auth:boolean,remote:boolean,peers:string[],expires:number|null):ConnectionProfile {
  return {mode:remote?'private-remote':host==='127.0.0.1'?'local':'lan',
    endpoint:new URL((secure?'https://':'http://')+(name||host)+':'+port).origin,
    encrypted:secure,authRequired:auth,certificateExpires:expires,allowedPeerCount:remote?peers.length:null};
}
export function peerAllowed(remoteAddress:string|undefined,host:string,remote:boolean,peers:string[]) {
  if(!remote)return true;
  if(!remoteAddress)return false;
  const address=normalizePeer(remoteAddress);
  return address===host || (isOverlayIpv4(address)&&peers.includes(address));
}

export const remoteIdleMinutes=30;
export const remoteLifetimeMinutes=24*60;
export type RemotePolicy={host:string;peers:string[]};
export function remoteSessionScope(base:string,endpoint:string,policy:RemotePolicy){
  return createHash('sha256').update(JSON.stringify(['private-remote-v1',base,endpoint,policy.host,[...approvedPeers(policy.peers)].sort()])).digest('hex');
}
export function remotePeer(address:string|undefined,policy:RemotePolicy){
  if(!peerAllowed(address,policy.host,true,policy.peers))return null;
  return normalizePeer(address!);
}
