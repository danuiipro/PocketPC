import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstat, open, copyFile, unlink, mkdir, mkdtemp, rmdir, writeFile, link } from 'node:fs/promises';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Storage, token } from './storage.ts';
import { Vault } from './vault.ts';
import { fileMime, maxBytes, fileCountLimit, workspaceBytesLimit } from './file-types.ts';
import { readConfig } from './config.ts';
import { moveWithoutReplacing } from './publish.ts';

const magic=Buffer.from('PPCREC01'), headerBytes=32, metaLimit=8192, frameLimit=maxBytes+metaLimit+8192;
const vaultLimit=100*1024*1024, archiveLimit=workspaceBytesLimit+vaultLimit+32*1024*1024;
type Counts={files:number;bytes:number;vaultFiles:number;vaultBytes:number;vaultConfigured:boolean};
const counts=():Counts=>({files:0,bytes:0,vaultFiles:0,vaultBytes:0,vaultConfigured:false});
async function derive(passphrase:string,salt:Buffer):Promise<Buffer>{
  if(typeof passphrase!=='string'||passphrase.length<16||Buffer.byteLength(passphrase)>512)
    throw Error('Choose a unique backup passphrase of at least 16 characters (up to 512 bytes).');
  return new Promise((ok,fail)=>scrypt(passphrase,salt,32,{N:131072,r:8,p:1,maxmem:192*1024*1024},(e,k)=>e?fail(e):ok(k)));
}
async function regular(path:string){
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink())throw Error('Choose an ordinary file.');
  return info;
}
async function absent(path:string){
  try{await lstat(path);throw Error('Destination already exists. Choose a new destination.');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
}
async function publishFile(from:string,to:string){
  // Exclusive copy works on filesystems without hard-link support. A crash can
  // leave a partial file; the archive footer or profile config gate rejects it.
  await copyFile(from,to,constants.COPYFILE_EXCL);
  try{
    const handle=await open(to,'r+');
    try{if((await handle.stat()).size!==(await regular(from)).size)throw Error('Recovery publication incomplete.');await handle.sync();}
    finally{await handle.close();}
  }catch(e){await unlink(to).catch(()=>{});throw e;}
}
async function publishArchive(from:string,to:string){
  try{await link(from,to);return false;}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='EEXIST')throw Error('Destination already exists. Choose a new destination.');
    if(process.platform!=='win32'||!['EPERM','EACCES','EISDIR','ENOSYS','ENOTSUP','EOPNOTSUPP','EXDEV'].includes(code??''))throw error;
    await absent(to);
    await moveWithoutReplacing(from,to);
    return true;
  }
}
async function exact(file:FileHandle,length:number,position:number){
  const out=Buffer.alloc(length);let n=0;
  while(n<length){const {bytesRead}=await file.read(out,n,length-n,position+n);if(!bytesRead)throw Error('Backup is incomplete.');n+=bytesRead;}
  return out;
}
function frameContext(header:Buffer,index:number,size:number){
  const counter=Buffer.alloc(4);counter.writeUInt32BE(index);
  const length=Buffer.alloc(4);length.writeUInt32BE(size);
  return {nonce:Buffer.concat([header.subarray(24,32),counter]),aad:Buffer.concat([header,counter,length]),length};
}
class Writer{
  private index=0;
  constructor(readonlyFile:FileHandle,archiveHeader:Buffer,encryptionKey:Buffer){this.file=readonlyFile;this.header=archiveHeader;this.key=encryptionKey;}
  private file:FileHandle;private header:Buffer;private key:Buffer;
  async record(meta:object,data:Buffer=Buffer.alloc(0)){
    const metadata=Buffer.from(JSON.stringify(meta));if(metadata.length>metaLimit)throw Error('Backup metadata exceeds the supported limit.');
    const prefix=Buffer.alloc(4);prefix.writeUInt32BE(metadata.length);
    const size=4+metadata.length+data.length+16;if(size>frameLimit)throw Error('Backup record exceeds the supported limit.');
    const {nonce,aad,length}=frameContext(this.header,this.index++,size);
    const cipher=createCipheriv('aes-256-gcm',this.key,nonce);cipher.setAAD(aad);
    await this.file.writeFile(length);
    await this.file.writeFile(cipher.update(prefix));await this.file.writeFile(cipher.update(metadata));
    await this.file.writeFile(cipher.update(data));await this.file.writeFile(cipher.final());await this.file.writeFile(cipher.getAuthTag());
  }
}
class Reader{
  position=headerBytes;private index=0;
  private file:FileHandle;private header:Buffer;private key:Buffer;private limit:number;
  constructor(file:FileHandle,header:Buffer,key:Buffer,limit:number){this.file=file;this.header=header;this.key=key;this.limit=limit;}
  async record(){
    if(this.index>fileCountLimit+104)throw Error('Too many backup records.');
    const length=await exact(this.file,4,this.position);this.position+=4;
    const size=length.readUInt32BE();if(size<22||size>frameLimit||this.position+size>this.limit)throw Error('Invalid or incomplete backup record.');
    const bytes=await exact(this.file,size,this.position);this.position+=size;
    const {nonce,aad}=frameContext(this.header,this.index++,size);
    const decipher=createDecipheriv('aes-256-gcm',this.key,nonce);decipher.setAAD(aad);decipher.setAuthTag(bytes.subarray(-16));
    let plain:Buffer;
    const partial=decipher.update(bytes.subarray(0,-16));
    try{plain=Buffer.concat([partial,decipher.final()]);}
    catch{throw Error('Incorrect backup passphrase or damaged archive.');}
    finally{partial.fill(0);}
    try{
      const m=plain.readUInt32BE();if(m<2||m>metaLimit||m>plain.length-4)throw Error('Invalid backup metadata.');
      const meta=JSON.parse(plain.subarray(4,4+m).toString('utf8'));
      if(!meta||typeof meta!=='object'||Array.isArray(meta))throw Error('Invalid backup metadata.');
      return {meta,data:plain.subarray(4+m),clear:()=>plain.fill(0)};
    }catch(e){plain.fill(0);throw e;}
  }
}
function validFolderLabel(value:unknown):value is string{
  return typeof value==='string'&&Buffer.byteLength(value)<=4096&&!/[\x00-\x1f]/.test(value);
}
function addFile(c:Counts,name:unknown,folder:unknown,data:Buffer){
  if(typeof name!=='string'||!validFolderLabel(folder)||data.length>maxBytes)throw Error('Invalid workspace file in recovery archive.');
  const mime=fileMime(name,data);
  if(++c.files>fileCountLimit||(c.bytes+=data.length)>workspaceBytesLimit)throw Error('Recovery archive exceeds workspace limits.');
  return {name,folder,mime,bytes:data};
}
function checkVaultConfig(c:Counts,data:Buffer){
  if(c.vaultConfigured||data.length!==16+28+Buffer.byteLength('PocketPC private vault v1'))throw Error('Invalid vault configuration in recovery archive.');
  c.vaultConfigured=true;
}
function checkVaultFile(c:Counts,meta:any,data:Buffer){
  if(!c.vaultConfigured||typeof meta.id!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(meta.id)||
     !Number.isSafeInteger(meta.metadataBytes)||meta.metadataBytes<28||meta.metadataBytes>4096||
     !Number.isSafeInteger(meta.size)||meta.size<0||meta.size>maxBytes||data.length!==meta.metadataBytes+meta.size+28)
    throw Error('Invalid encrypted vault record.');
  if(++c.vaultFiles>100||(c.vaultBytes+=meta.size)>vaultLimit)throw Error('Recovery archive exceeds vault limits.');
}
function ensureStopped(db:DatabaseSync){
  const lock=db.prepare('SELECT pid FROM runtime_lock WHERE id=1').get();
  if(!lock)return;
  const pid=Number(lock.pid);if(!Number.isSafeInteger(pid)||pid<=0)throw Error('Cannot verify host status.');
  try{process.kill(pid,0);}
  catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')return;throw Error('Cannot verify host status. Stop PocketPC first.');}
  throw Error('PocketPC is running. Stop the host before making a recovery backup.');
}
function sameCounts(a:Counts,b:any){return Object.keys(a).every(k=>b?.[k]===(a as any)[k]);}
export async function createRecoveryBackup(source:string,destination:string,passphrase:string){
  source=resolve(source);destination=resolve(destination);
  if(!destination.toLowerCase().endsWith('.ppcrecovery'))throw Error('Choose an archive filename ending in .ppcrecovery.');
  await regular(source);await absent(destination);
  const header=Buffer.concat([magic,randomBytes(16),randomBytes(8)]);
  const key=await derive(passphrase,header.subarray(8,24)),c=counts();
  const temp=destination+'.'+randomBytes(8).toString('hex')+'.tmp';
  let db:DatabaseSync|undefined,file:FileHandle|undefined,created=false;
  try{
    db=new DatabaseSync(source,{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
    ensureStopped(db);
    if(db.prepare('PRAGMA quick_check(1)').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw Error('Workspace database is damaged. Keep the original intact.');
    file=await open(temp,'wx',0o600);created=true;await file.writeFile(header);const writer=new Writer(file,header,key);
    // Recover shared cached files and unapproved returns without their original path or transfer capability.
    const load=db.prepare('SELECT bytes FROM files WHERE id=?');
    for(const row of db.prepare("SELECT id,name,folder,length(bytes) AS size,workspace FROM files WHERE workspace='shared' OR (workspace IS NULL AND id IN (SELECT returnId FROM receivers WHERE owner='shared' AND returnId IS NOT NULL)) ORDER BY rowid").iterate()){
      if(Number(row.size)>maxBytes)throw Error('Workspace file exceeds the supported backup limit.');
      const data=Buffer.from(load.get(row.id)!.bytes as Uint8Array);
      try{const item=addFile(c,row.name,row.workspace===null?'Recovered returns':row.folder,data);await writer.record({kind:'file',name:item.name,folder:item.folder},data);}
      finally{data.fill(0);}
    }
    const table=(name:string)=>Boolean(db!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if(table('vault_config')!==table('vault_files'))throw Error('Vault database is incomplete.');
    if(table('vault_config')){
      const v=db.prepare('SELECT salt,verifier FROM vault_config WHERE id=1').get();
      if(v){
        const data=Buffer.concat([Buffer.from(v.salt as Uint8Array),Buffer.from(v.verifier as Uint8Array)]);
        try{checkVaultConfig(c,data);await writer.record({kind:'vault-config'},data);}finally{data.fill(0);}
      }
      const loadVault=db.prepare('SELECT metadata,ciphertext FROM vault_files WHERE id=?');
      for(const row of db.prepare('SELECT id,length(metadata) AS metadataBytes,length(ciphertext) AS ciphertextBytes,size FROM vault_files ORDER BY rowid').iterate()){
        const meta={kind:'vault-file',id:row.id,metadataBytes:Number(row.metadataBytes),size:Number(row.size)};
        if(meta.metadataBytes>4096||meta.size>maxBytes||Number(row.ciphertextBytes)!==meta.size+28)throw Error('Invalid vault record size.');
        const record=loadVault.get(row.id)!;
        const data=Buffer.concat([Buffer.from(record.metadata as Uint8Array),Buffer.from(record.ciphertext as Uint8Array)]);
        try{checkVaultFile(c,meta,data);await writer.record(meta,data);}finally{data.fill(0);}
      }
    }
    await writer.record({kind:'end',counts:c});await file.sync();await file.close();file=undefined;
    const moved=await publishArchive(temp,destination);
    if(moved)created=false;
    return c;
  }finally{
    key.fill(0);db?.close();if(file)await file.close().catch(()=>{});
    if(created)await unlink(temp).catch(()=>{});
  }
}
export async function restoreRecoveryBackup(archive:string,destination:string,passphrase:string){
  archive=resolve(archive);destination=resolve(destination);
  const info=await regular(archive);if(info.size<headerBytes+4+22||info.size>archiveLimit)throw Error('Invalid recovery archive size.');
  await absent(destination);
  let file:FileHandle|undefined,key:Buffer|undefined,stage:string|undefined,storage:Storage|undefined,vault:Vault|undefined;
  const c=counts();
  try{
    file=await open(archive,'r');const header=await exact(file,headerBytes,0);
    if(!header.subarray(0,8).equals(magic))throw Error('Unsupported recovery archive.');
    key=await derive(passphrase,header.subarray(8,24));
    const reader=new Reader(file,header,key,info.size);
    // Authenticate the first record before creating any plaintext staging database.
    let record=await reader.record();
    try{
      stage=await mkdtemp(join(dirname(destination),'.pocketpc-recovery-'));
      storage=new Storage(join(stage,'state.sqlite'),new Map());vault=new Vault(storage.db);
      storage.db.prepare('INSERT INTO workspaces VALUES (?,?)').run('shared','shared');
      for(;;){
        const {meta,data}=record;
        try{
          if(meta.kind==='end'){
            if(data.length||!sameCounts(c,meta.counts)||reader.position!==info.size||(await file.stat()).size!==info.size)throw Error('Backup is incomplete or contains extra data.');
            break;
          }else if(meta.kind==='file'){
            const item=addFile(c,meta.name,meta.folder,data);storage.insertFile(token(),'shared',item);
          }else if(meta.kind==='vault-config'){
            checkVaultConfig(c,data);storage.db.prepare('INSERT INTO vault_config(id,salt,verifier) VALUES(1,?,?)').run(data.subarray(0,16),data.subarray(16));
          }else if(meta.kind==='vault-file'){
            checkVaultFile(c,meta,data);storage.db.prepare('INSERT INTO vault_files VALUES(?,?,?,?)').run(meta.id,data.subarray(0,meta.metadataBytes),data.subarray(meta.metadataBytes),meta.size);
          }else throw Error('Unsupported backup record.');
        }finally{record.clear();}
        record=await reader.record();
      }
    }finally{record.clear();}
    if(storage.db.prepare('PRAGMA quick_check(1)').get()?.quick_check!=='ok'||storage.db.prepare('PRAGMA foreign_key_check').get())throw Error('Recovered database failed integrity checks.');
    vault.close();vault=undefined;storage.close();storage=undefined;
    // Finalize the standalone database; no sidecar or active lease reaches the destination.
    const finalDb=new DatabaseSync(join(stage,'state.sqlite'));
    try{finalDb.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE');if(finalDb.prepare('SELECT 1 FROM runtime_lock').get())throw Error('Unexpected restored lease.');}
    finally{finalDb.close();}
    const config={port:4190,host:'127.0.0.1',workspaceKey:token(),directories:[],writeback:false,recursive:false,liveBrowse:false,deviceApproval:false};
    await writeFile(join(stage,'config.json'),JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
    // Never merge into or replace a profile. Reserve an empty directory and publish only our files.
    await mkdir(destination,{mode:0o700});
    let publishedDb=false,publishedConfig=false,publishedIgnore=false;
    try{
      await writeFile(join(destination,'.gitignore'),'*\n',{flag:'wx',mode:0o600});publishedIgnore=true;
      await publishFile(join(stage,'state.sqlite'),join(destination,'state.sqlite'));publishedDb=true;
      await publishFile(join(stage,'config.json'),join(destination,'config.json'));publishedConfig=true;
    }catch(e){
      if(publishedConfig)await unlink(join(destination,'config.json')).catch(()=>{});
      if(publishedDb)await unlink(join(destination,'state.sqlite')).catch(()=>{});
      if(publishedIgnore)await unlink(join(destination,'.gitignore')).catch(()=>{});
      await rmdir(destination).catch(()=>{});throw e;
    }
    return c;
  }finally{
    vault?.close();storage?.close();key?.fill(0);if(file)await file.close().catch(()=>{});
    if(stage){for(const name of ['state.sqlite','state.sqlite-wal','state.sqlite-shm','state.sqlite-journal','config.json'])await unlink(join(stage,name)).catch(()=>{});await rmdir(stage).catch(()=>{});}
  }
}
export async function recoveryEnvironment(directory:string,base:NodeJS.ProcessEnv=process.env){
  const root=resolve(directory),info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink())throw Error('Choose a recovered profile directory.');
  const configPath=join(root,'config.json'),database=join(root,'state.sqlite'),auth=join(root,'auth.sqlite');
  await regular(configPath);await regular(database);
  const config=readConfig(configPath);
  if(!config||config.host!=='127.0.0.1'||config.directories.length||config.readOnlyDirectories?.length||config.writeback||config.liveBrowse||config.privateNetwork||config.tlsCert||config.tlsKey||config.approvedPeers?.length)
    throw Error('Recovery profiles must remain PC-only without original-folder access.');
  try{await regular(auth);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const env=Object.fromEntries(Object.entries(base).filter(([k])=>!k.toUpperCase().startsWith('POCKETPC_')&&k.toUpperCase()!=='PORT'));
  return {...env,POCKETPC_CONFIG:configPath,POCKETPC_DB:database,POCKETPC_AUTH_DB:auth};
}
