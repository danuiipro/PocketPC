import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { TextDecoder } from 'node:util';

export const relayTransferLimits=Object.freeze({fileBytes:256*1024,filenameBytes:180,perHost:2,lifetimeMs:120_000,overhead:1+12+16+2+180,maxDownloads:4});
export const maxRelayEnvelopeBytes=relayTransferLimits.fileBytes+relayTransferLimits.overhead;
const context=Buffer.from('PocketPC relay file envelope v1','utf8');
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const validName=(name:string)=>typeof name==='string'&&name.length>0&&Buffer.byteLength(name,'utf8')<=relayTransferLimits.filenameBytes&&
  name!=='.'&&name!=='..'&&!/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)&&!/[. ]$/.test(name)&&
  !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)&&decoder.decode(Buffer.from(name))===name;
const keyBytes=(key:string)=>{
  if(typeof key!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(key))throw Error('Invalid relay encryption key.');
  const bytes=Buffer.from(key,'base64url');
  if(bytes.length!==32||bytes.toString('base64url')!==key)throw Error('Invalid relay encryption key.');
  return bytes;
};
export function validateRelayEnvelope(bytes:Buffer){
  if(!Buffer.isBuffer(bytes)||bytes.length<32||bytes.length>maxRelayEnvelopeBytes||bytes[0]!==1)throw Error('Invalid relay file envelope.');
}
// Each independently generated key protects one explicitly selected file. The
// relay receives only the envelope; the owner shares the key separately.
export function sealRelayFile(name:string,bytes:Uint8Array){
  if(!validName(name)||!(bytes instanceof Uint8Array)||bytes.byteLength>relayTransferLimits.fileBytes)throw Error('Invalid relay file name or size.');
  const encoded=Buffer.from(name),header=Buffer.alloc(2);header.writeUInt16BE(encoded.length);
  const key=randomBytes(32),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(context);
  const ciphertext=Buffer.concat([cipher.update(header),cipher.update(encoded),cipher.update(bytes),cipher.final()]);
  return {key:key.toString('base64url'),envelope:Buffer.concat([Buffer.from([1]),nonce,ciphertext,cipher.getAuthTag()])};
}
export function openRelayFile(envelope:Buffer,key:string){
  validateRelayEnvelope(envelope);
  const decipher=createDecipheriv('aes-256-gcm',keyBytes(key),envelope.subarray(1,13));
  decipher.setAAD(context);decipher.setAuthTag(envelope.subarray(-16));
  let plaintext:Buffer;
  try{plaintext=Buffer.concat([decipher.update(envelope.subarray(13,-16)),decipher.final()]);}
  catch{throw Error('Relay file authentication failed.');}
  if(plaintext.length<3)throw Error('Invalid relay file contents.');
  const n=plaintext.readUInt16BE(0);
  if(n<1||n>relayTransferLimits.filenameBytes||2+n>plaintext.length||plaintext.length-2-n>relayTransferLimits.fileBytes)throw Error('Invalid relay file contents.');
  const name=decoder.decode(plaintext.subarray(2,2+n));
  if(!validName(name))throw Error('Invalid relay filename.');
  return {name,bytes:Buffer.from(plaintext.subarray(2+n))};
}

export const chunkRelayLimits=Object.freeze({fileBytes:4*1024*1024,chunkBytes:256*1024,manifestBytes:1024,overhead:29,totalBytes:32*1024*1024,lifetimeMs:300_000,maxDownloads:4});
export const validSeries=(id:unknown):id is string=>typeof id==='string'&&/^[A-Za-z0-9_-]{22}$/.test(id);
export function chunkPlan(size:number){
  if(!Number.isSafeInteger(size)||size<0||size>chunkRelayLimits.fileBytes)throw Error('Invalid chunked relay file size.');
  const count=Math.max(1,Math.ceil(size/chunkRelayLimits.chunkBytes));
  return {count,reserved:size+count*chunkRelayLimits.overhead+chunkRelayLimits.manifestBytes};
}
export function chunkEnvelopeLength(size:number,index:number){
  const {count}=chunkPlan(size);
  if(!Number.isSafeInteger(index)||index<0||index>=count)throw Error('Invalid relay chunk index.');
  return Math.min(chunkRelayLimits.chunkBytes,size-index*chunkRelayLimits.chunkBytes)+chunkRelayLimits.overhead;
}
function frameContext(series:string,size:number,index:number){
  if(!validSeries(series))throw Error('Invalid relay series ID.');
  return Buffer.from(JSON.stringify(['PocketPC encrypted chunk v2',series,size,chunkPlan(size).count,index]));
}
function sealFrame(value:Uint8Array,key:Buffer,aad:Buffer){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(aad);
  return Buffer.concat([Buffer.from([2]),nonce,cipher.update(value),cipher.final(),cipher.getAuthTag()]);
}
export function validateChunkFrame(value:Buffer,expected?:number){
  if(!Buffer.isBuffer(value)||value.length<chunkRelayLimits.overhead||value[0]!==2||
    (expected!==undefined?value.length!==expected:value.length>chunkRelayLimits.manifestBytes))throw Error('Invalid encrypted relay frame.');
}
function openFrame(value:Buffer,key:Buffer,aad:Buffer){
  const decipher=createDecipheriv('aes-256-gcm',key,value.subarray(1,13));decipher.setAAD(aad);decipher.setAuthTag(value.subarray(-16));
  try{return Buffer.concat([decipher.update(value.subarray(13,-16)),decipher.final()]);}
  catch{throw Error('Relay frame authentication failed.');}
}
// The caller retains these exact frames for retry; never reseal a retry with a
// different nonce. Keys are independently generated per file, not per host.
export function sealChunkedRelayFile(name:string,bytes:Uint8Array){
  if(!validName(name)||!(bytes instanceof Uint8Array))throw Error('Invalid relay file name or bytes.');
  const size=bytes.byteLength,{count}=chunkPlan(size),series=randomBytes(16).toString('base64url'),key=randomBytes(32);
  const manifest=sealFrame(Buffer.from(JSON.stringify({name,sha256:createHash('sha256').update(bytes).digest('hex')})),key,frameContext(series,size,-1));
  validateChunkFrame(manifest);
  const chunks=Array.from({length:count},(_,index)=>sealFrame(bytes.subarray(index*chunkRelayLimits.chunkBytes,(index+1)*chunkRelayLimits.chunkBytes),key,frameContext(series,size,index)));
  return {series,size,key:key.toString('base64url'),manifest,chunks};
}
export function openChunkedRelayManifest(series:string,size:number,manifest:Buffer,key:string){
  validateChunkFrame(manifest);
  const metadata=JSON.parse(decoder.decode(openFrame(manifest,keyBytes(key),frameContext(series,size,-1))));
  if(!metadata||!validName(metadata.name)||typeof metadata.sha256!=='string'||!/^[a-f0-9]{64}$/.test(metadata.sha256))throw Error('Invalid relay file manifest.');
  return {name:metadata.name,sha256:metadata.sha256};
}
export function openChunkedRelayChunk(series:string,size:number,index:number,chunk:Buffer,key:string){
  validateChunkFrame(chunk,chunkEnvelopeLength(size,index));
  return openFrame(chunk,keyBytes(key),frameContext(series,size,index));
}
export function openChunkedRelayFile(series:string,size:number,manifest:Buffer,chunks:Buffer[],key:string){
  const metadata=openChunkedRelayManifest(series,size,manifest,key);
  if(!Array.isArray(chunks)||chunks.length!==chunkPlan(size).count)throw Error('Incomplete relay file.');
  const bytes=Buffer.concat(Array.from({length:chunks.length},(_,index)=>openChunkedRelayChunk(series,size,index,chunks[index],key)));
  if(bytes.length!==size||createHash('sha256').update(bytes).digest('hex')!==metadata.sha256)throw Error('Relay file integrity mismatch.');
  return {name:metadata.name,bytes};
}
