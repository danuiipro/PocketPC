const DB='pocketpc-offline-outbox-v1', ITERATIONS=600000, MAX=25*1024*1024, TOTAL=100*1024*1024;
const utf8=new TextEncoder(), decoder=new TextDecoder();
const random=length=>crypto.getRandomValues(new Uint8Array(length));
const idFor=()=>Array.from(random(16),v=>v.toString(16).padStart(2,'0')).join('');
const req=request=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
const done=tx=>new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??new Error('Local storage transaction failed.'));tx.onerror=()=>reject(tx.error)});
export const supported=()=>Boolean(globalThis.isSecureContext&&globalThis.crypto?.subtle&&globalThis.indexedDB);
export async function openOutbox(database=DB){
  if(!supported())throw new Error('Offline storage requires a secure browser context.');
  const request=indexedDB.open(database,1);
  request.onupgradeneeded=()=>{const db=request.result;db.createObjectStore('settings');db.createObjectStore('items',{keyPath:'id'})};
  return req(request);
}
async function derive(passphrase,salt){
  if(typeof passphrase!=='string'||passphrase.length<16||utf8.encode(passphrase).length>512)throw new Error('Use a separate passphrase of 16 or more characters (up to 512 bytes).');
  const raw=utf8.encode(passphrase);
  try{
    const material=await crypto.subtle.importKey('raw',raw,'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:ITERATIONS},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }finally{raw.fill(0)}
}
async function seal(key,id,buffer){
  const iv=random(12);
  return {iv,encrypted:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode('pocketpc-outbox-v1:'+id)},key,buffer)};
}
async function unseal(key,id,record){
  return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:utf8.encode('pocketpc-outbox-v1:'+id)},key,record.encrypted));
}
export async function settings(db){return req(db.transaction('settings').objectStore('settings').get('config'))}
export async function unlock(db,passphrase,setup){
  const existing=await settings(db);
  if(setup&&existing)throw new Error('An outbox already exists. Reopen the page.');
  if(!setup&&!existing)throw new Error('Create an outbox first.');
  const salt=setup?random(16):existing.salt;
  const key=await derive(passphrase,salt);
  if(setup){
    const verifier=await seal(key,'verifier',utf8.encode('pocketpc local outbox v1'));
    const tx=db.transaction('settings','readwrite'),complete=done(tx);
    tx.objectStore('settings').add({salt,...verifier},'config');
    await complete;
  }else{
    let plain;
    try{plain=await unseal(key,'verifier',existing);if(decoder.decode(plain)!=='pocketpc local outbox v1')throw Error();}
    catch{throw new Error('Incorrect outbox passphrase or damaged data.')}
    finally{plain?.fill(0)}
  }
  return key;
}
export async function addFile(db,key,file){
  return storeFile(db,key,file);
}
export async function keepFile(db,key,id,file,folder){
  return storeFile(db,key,file,{id,folder,mime:file.type});
}
async function storeFile(db,key,file,copy){
  const name=file.name;
  if(typeof name!=='string'||!name||name.length>128||/[\u0000-\u001f<>:"/\\|?*]/.test(name)||! /\.(pdf|txt|csv|md|png|jpg|jpeg|webp|gif|bmp|heic|docx|xlsx|pptx|zip|rar|7z|mp3|wav|mp4|mov)$/i.test(name))
    throw new Error('Choose a supported file with a valid name.');
  if(file.size>MAX||(!copy&&!file.size))throw new Error(copy?'Each offline copy can be up to 25 MiB.':'Each queued file must be between 1 byte and 25 MiB.');
  const id=copy?.id??idFor();
  const meta=utf8.encode(JSON.stringify({name,size:file.size,created:Date.now(),...(copy?{folder:copy.folder,mime:copy.mime}:{})}));
  const packed=new Uint8Array(4+meta.length+file.size);
  new DataView(packed.buffer).setUint32(0,meta.length);
  packed.set(meta,4);
  const bytes=new Uint8Array(await file.arrayBuffer());
  try{
    packed.set(bytes,4+meta.length);
    const sealed=await seal(key,id,packed);
    const tx=db.transaction('items','readwrite'),complete=done(tx),store=tx.objectStore('items');
    // Keep quota check and insertion in the same transaction.
    const records=await req(store.getAll());
    if(copy&&records.some(record=>record.id===id)){await complete;return id}
    if(records.length>=20||records.reduce((sum,r)=>sum+r.encrypted.byteLength,0)+sealed.encrypted.byteLength>TOTAL){
      tx.abort();await complete.catch(()=>{});throw new Error((copy?'Offline library':'Outbox')+' limit: 20 files or 100 MiB of encrypted storage.');
    }
    store.add({id,...sealed});
    await complete;
    return id;
  }finally{bytes.fill(0);packed.fill(0);meta.fill(0)}
}
async function unpack(key,record,includeBytes=false){
  const plain=await unseal(key,record.id,record);
  try{
    if(plain.length<4)throw Error('Damaged outbox record.');
    const length=new DataView(plain.buffer).getUint32(0);
    if(length>2048||length+4>plain.length)throw Error('Damaged outbox record.');
    const info=JSON.parse(decoder.decode(plain.subarray(4,4+length)));
    if(typeof info.name!=='string'||info.size!==plain.length-4-length||info.size>MAX)throw Error('Damaged outbox record.');
    return {...info,id:record.id,...(includeBytes?{bytes:plain.slice(4+length)}:{})};
  }finally{plain.fill(0)}
}
export async function listFiles(db,key){
  const records=await req(db.transaction('items').objectStore('items').getAll());
  const files=[];
  // Decrypt one item at a time to bound transient memory.
  for(const record of records)files.push(await unpack(key,record));
  return files.sort((a,b)=>a.created-b.created);
}
export async function readFile(db,key,id){
  const record=await req(db.transaction('items').objectStore('items').get(id));
  if(!record)throw new Error('Queued file not found.');
  return unpack(key,record,true);
}
export async function removeFile(db,id){
  const tx=db.transaction('items','readwrite'),complete=done(tx);
  tx.objectStore('items').delete(id);
  await complete;
}

/* Portable offline-library backup. Only encrypted records and an authenticated
   manifest leave the browser; no session tokens, private paths or plaintext. */
const LIBRARY='pocketpc-offline-files-v1', MAGIC=utf8.encode('PPCOFF01');
const HEADER=40, MANIFEST_MAX=8192, BACKUP_MAX=TOTAL+HEADER+MANIFEST_MAX;
const BACKUP_AAD=utf8.encode('pocketpc-offline-backup-v1');
const hex=bytes=>Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
const unhex=value=>Uint8Array.from(value.match(/../g),pair=>parseInt(pair,16));
const same=(a,b)=>hex(a)===hex(b);
const digest=async bytes=>hex(await crypto.subtle.digest('SHA-256',bytes));
const libraryOnly=db=>{if(db.name!==LIBRARY)throw Error('Backups are only supported for the offline file library.')};
const validId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{32}$/.test(id);
function validateLibraryInfo(info){
  if(!validId(info.id)||typeof info.folder!=='string'||info.folder.length>1024||
    typeof info.mime!=='string'||info.mime.length>128||typeof info.name!=='string'||!info.name||
    info.name.length>128||/[\u0000-\u001f<>:"/\\|?*]/.test(info.name)||
    !/\.(pdf|txt|csv|md|png|jpg|jpeg|webp|gif|bmp|heic|docx|xlsx|pptx|zip|rar|7z|mp3|wav|mp4|mov)$/i.test(info.name)||
    !Number.isSafeInteger(info.created)||info.created<0||!Number.isSafeInteger(info.size)||info.size<0||info.size>MAX)
    throw Error('Invalid offline library record.');
}
async function buildLibraryBackup(db,key,stillActive,remote){
  libraryOnly(db);
  const tx=db.transaction(['settings','items']), configRequest=req(tx.objectStore('settings').get('config')),
    itemsRequest=req(tx.objectStore('items').getAll());
  const [config,records]=await Promise.all([configRequest,itemsRequest]);
  if(!config||!key||!stillActive())throw Error('Unlock the offline library first.');
  const verifier=await unseal(key,'verifier',config);
  try{if(decoder.decode(verifier)!=='pocketpc local outbox v1')throw Error('Invalid library key.')}
  finally{verifier.fill(0)}
  if(records.length>20||records.reduce((sum,r)=>sum+r.encrypted.byteLength,0)>TOTAL)throw Error('Offline library quota exceeded.');
  const entries=[], output=[];
  const outputKey=remote?.key??key, salt=remote?.salt??config.salt;
  for(const record of records){
    if(!stillActive())throw Error('Library locked during export.');
    validateLibraryInfo(await unpack(key,record));
    let sealed=record;
    if(remote){
      const bytes=await unseal(key,record.id,record);
      try{sealed={id:record.id,...await seal(outputKey,record.id,bytes)}}finally{bytes.fill(0)}
    }
    entries.push({id:sealed.id,iv:hex(sealed.iv),length:sealed.encrypted.byteLength,hash:await digest(sealed.encrypted)});
    output.push(sealed.encrypted);
  }
  const iv=random(12), manifest=utf8.encode(JSON.stringify({format:1,entries}));
  let encrypted;
  try{encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:BACKUP_AAD},outputKey,manifest)}
  finally{manifest.fill(0)}
  if(!stillActive()||encrypted.byteLength>MANIFEST_MAX)throw Error('Library locked or backup manifest too large.');
  const header=new Uint8Array(HEADER);
  header.set(MAGIC,0);header.set(salt,8);header.set(iv,24);
  new DataView(header.buffer).setUint32(36,encrypted.byteLength);
  return {blob:new Blob([header,encrypted,...output],{type:'application/octet-stream'}),ids:entries.map(entry=>entry.id)};
}
export async function exportLibrary(db,key,stillActive=()=>true){
  return (await buildLibraryBackup(db,key,stillActive)).blob;
}
export async function exportCloudLibrary(db,key,credential,stillActive){
  return buildLibraryBackup(db,key,stillActive,credential);
}
export async function libraryIds(db){
  libraryOnly(db);return req(db.transaction('items').objectStore('items').getAllKeys());
}
export async function cloudBackupKey(passphrase,file){
  let salt;
  if(file){
    if(!(file instanceof Blob)||file.size<HEADER+16||file.size>BACKUP_MAX)throw Error('Invalid cloud snapshot.');
    const header=new Uint8Array(await file.slice(0,HEADER).arrayBuffer());
    if(!same(header.subarray(0,8),MAGIC))throw Error('Invalid cloud snapshot.');
    salt=header.slice(8,24);
  }else salt=random(16);
  return {salt,key:await derive(passphrase,salt)};
}
async function parseBackup(file,passphrase,stillActive){
  if(!(file instanceof Blob)||file.size<HEADER+16||file.size>BACKUP_MAX)throw Error('Choose a valid PocketPC backup within 100 MiB.');
  const header=new Uint8Array(await file.slice(0,HEADER).arrayBuffer());
  if(!same(header.subarray(0,8),MAGIC))throw Error('This is not a PocketPC offline library backup.');
  const salt=header.slice(8,24),iv=header.slice(24,36),length=new DataView(header.buffer).getUint32(36);
  if(length<16||length>MANIFEST_MAX||HEADER+length>file.size)throw Error('Invalid backup header.');
  const sourceKey=typeof passphrase==='string'?await derive(passphrase,salt):
    (passphrase?.key&&same(passphrase.salt,salt)?passphrase.key:null);
  if(!sourceKey)throw Error('Cloud encryption key changed. Reconnect with the cloud passphrase.');
  let plain,manifest;
  try{
    plain=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:BACKUP_AAD},sourceKey,await file.slice(HEADER,HEADER+length).arrayBuffer()));
    manifest=JSON.parse(decoder.decode(plain));
  }catch{throw Error('Incorrect backup passphrase or damaged backup.')}
  finally{plain?.fill(0)}
  if(manifest?.format!==1||!Array.isArray(manifest.entries)||manifest.entries.length>20)throw Error('Invalid backup manifest.');
  const seen=new Set();let position=HEADER+length, total=0;
  for(const entry of manifest.entries){
    if(!entry||!validId(entry.id)||seen.has(entry.id)||typeof entry.iv!=='string'||!/^[a-f0-9]{24}$/.test(entry.iv)||
      typeof entry.hash!=='string'||!/^[a-f0-9]{64}$/.test(entry.hash)||!Number.isSafeInteger(entry.length)||
      entry.length<20||entry.length>MAX+2048+20)throw Error('Invalid backup record.');
    seen.add(entry.id);total+=entry.length;position+=entry.length;
  }
  if(total>TOTAL||position!==file.size)throw Error('Backup size or record count is invalid.');
  if(!stillActive())throw Error('Library locked during import.');
  return {salt,sourceKey,entries:manifest.entries,position:HEADER+length};
}
export async function importLibrary(db,file,passphrase,targetKey,stillActive=()=>true){
  libraryOnly(db);
  const initial=await settings(db);
  if(Boolean(initial)!==Boolean(targetKey))throw Error('Unlock the existing library before importing.');
  if(initial){
    let verification;
    try{
      verification=await unseal(targetKey,'verifier',initial);
      if(decoder.decode(verification)!=='pocketpc local outbox v1')throw Error();
    }catch{throw Error('Destination library key changed. Lock and unlock before importing.')}
    finally{verification?.fill(0)}
  }
  const {salt,sourceKey,entries,position:start}=await parseBackup(file,passphrase,stillActive);
  let position=start;
  const prepared=[];
  for(const entry of entries){
    if(!stillActive())throw Error('Library locked during import.');
    const encrypted=await file.slice(position,position+entry.length).arrayBuffer();position+=entry.length;
    if(await digest(encrypted)!==entry.hash)throw Error('Backup data failed its integrity check.');
    const record={id:entry.id,iv:unhex(entry.iv),encrypted};
    validateLibraryInfo(await unpack(sourceKey,record));
    if(targetKey){
      const bytes=await unseal(sourceKey,record.id,record);
      try{prepared.push({id:record.id,...await seal(targetKey,record.id,bytes)})}
      finally{bytes.fill(0)}
    }else prepared.push(record);
  }
  const newConfig=initial?null:{salt,...await seal(sourceKey,'verifier',utf8.encode('pocketpc local outbox v1'))};
  if(!stillActive())throw Error('Library locked during import.');
  const tx=db.transaction(['settings','items'],'readwrite'),complete=done(tx),configs=tx.objectStore('settings'),items=tx.objectStore('items');
  try{
    const [current,existing]=await Promise.all([req(configs.get('config')),req(items.getAll())]);
    if(!stillActive()||Boolean(current)!==Boolean(initial)||(initial&&(!same(initial.salt,current.salt)||!same(initial.encrypted,current.encrypted)))||
      (!initial&&existing.length))throw Error('Library changed during import. Try again.');
    const ids=new Set(existing.map(record=>record.id)), additions=prepared.filter(record=>!ids.has(record.id));
    const total=[...existing,...additions].reduce((sum,record)=>sum+record.encrypted.byteLength,0);
    if(existing.length+additions.length>20||total>TOTAL)throw Error('Import exceeds the offline library quota. Remove unneeded copies first.');
    if(newConfig)configs.add(newConfig,'config');
    for(const record of additions)items.add(record);
    await complete;
    return {added:additions.length,skipped:prepared.length-additions.length,ids:entries.map(entry=>entry.id)};
  }catch(error){
    try{tx.abort()}catch{}
    await complete.catch(()=>{});throw error;
  }
}
