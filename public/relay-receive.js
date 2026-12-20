const form=document.querySelector('#receive-form'),ticketInput=document.querySelector('#ticket'),keyInput=document.querySelector('#key'),result=document.querySelector('#result'),link=document.querySelector('#download'),verifyButton=document.querySelector('#verify');
const maxSize=4*1024*1024,chunkSize=256*1024,encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
let controller=null,objectUrl=null,retained=null;
function decode64(value){
  if(typeof value!=='string'||!/^[A-Za-z0-9_-]+$/.test(value))throw Error('Invalid encoded value.');
  const bytes=Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
  if(btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')!==value)throw Error('Invalid encoding.');return bytes;
}
function clearDownload(){if(objectUrl)URL.revokeObjectURL(objectUrl);objectUrl=null;link.hidden=true;link.removeAttribute('href');link.removeAttribute('download');}
function clear(){controller?.abort();controller=null;retained=null;clearDownload();form.reset();verifyButton.disabled=false;result.textContent='';}
document.querySelector('#clear').addEventListener('click',clear);window.addEventListener('pagehide',clear);
async function read(path,ticket,limit,signal){
  const response=await fetch(path,{headers:{Authorization:'Bearer '+ticket},cache:'no-store',redirect:'error',credentials:'omit',signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
  if(!response.ok){await response.body?.cancel();throw Error('Offer unavailable or retry limit reached (HTTP '+response.status+').');}
  const reader=response.body.getReader(),parts=[];let length=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>limit)throw Error('Response too large.');parts.push(value);}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  const bytes=new Uint8Array(length);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}return bytes;
}
function validName(name){return typeof name==='string'&&name.length>0&&encoder.encode(name).length<=180&&name!=='.'&&name!=='..'&&!/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)&&!/[. ]$/.test(name)&&! /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)&&decoder.decode(encoder.encode(name))===name;}
async function decrypt(frame,key,meta,index){
  if(frame.length<29||frame[0]!==2)throw Error('Invalid encrypted frame.');
  const aad=encoder.encode(JSON.stringify(['PocketPC encrypted chunk v2',meta.series,meta.size,meta.count,index]));
  return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:frame.subarray(1,13),additionalData:aad,tagLength:128},key,frame.subarray(13)));
}
form.addEventListener('submit',async event=>{
  event.preventDefault();if(controller)return;clearDownload();const current=new AbortController();controller=current;verifyButton.disabled=true;
  const ticket=ticketInput.value.trim(),secret=keyInput.value.trim();
  try{
    if(location.protocol!=='https:'||!crypto.subtle||ticket.length!==43||secret.length!==43||decode64(ticket).length!==32||decode64(secret).length!==32)throw Error('Use trusted HTTPS and enter both complete codes.');
    const key=await crypto.subtle.importKey('raw',decode64(secret),'AES-GCM',false,['decrypt']);
    result.textContent='Checking encrypted offer...';
    const meta=JSON.parse(decoder.decode(await read('/v1/chunk-offer',ticket,8192,current.signal)));
    if(!/^[A-Za-z0-9_-]{22}$/.test(meta.series)||!Number.isSafeInteger(meta.size)||meta.size<0||meta.size>maxSize||meta.count!==Math.max(1,Math.ceil(meta.size/chunkSize))||typeof meta.manifest!=='string'||meta.manifest.length>1366)throw Error('Invalid offer manifest.');
    const manifest=JSON.parse(decoder.decode(await decrypt(decode64(meta.manifest),key,meta,-1)));
    if(!validName(manifest.name)||typeof manifest.sha256!=='string'||!/^[a-f0-9]{64}$/.test(manifest.sha256))throw Error('Invalid file details.');
    const identity=JSON.stringify([ticket,secret,meta.series,meta.size,meta.manifest]);
    if(retained?.identity!==identity)retained={identity,chunks:new Map()};
    const cache=retained.chunks,bytes=new Uint8Array(meta.size);
    for(let i=0;i<meta.count;i++){
      current.signal.throwIfAborted();const length=Math.min(chunkSize,meta.size-i*chunkSize);result.textContent=`Verifying chunk ${i+1} of ${meta.count}...`;
      const frame=cache.get(i)??await read('/v1/chunk-offer/chunks/'+i,ticket,length+29,current.signal);
      if(frame.length!==length+29)throw Error('Incorrect chunk length.');
      const plain=await decrypt(frame,key,meta,i);bytes.set(plain,i*chunkSize);cache.set(i,frame);
    }
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
    if(digest!==manifest.sha256)throw Error('File integrity check failed.');current.signal.throwIfAborted();
    objectUrl=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));link.href=objectUrl;link.download=manifest.name;link.hidden=false;
    retained=null;form.reset();result.textContent=`Verified: ${manifest.name} (${meta.size} bytes). Choose Download to save.`;
  }catch(error){if(controller===current)result.textContent=error.name==='OperationError'?'Authentication failed. Check the separate encryption key.':error.message;}
  finally{if(controller===current){controller=null;verifyButton.disabled=false;}}
});
form.dataset.ready='true';
