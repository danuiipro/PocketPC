import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validFileName, declaredMime, fileMime, canPreview } from '../file-types.ts';
import { validFolderName } from '../folder-sync.ts';
import { Storage, hash } from '../storage.ts';
import { AuthStore } from '../auth.ts';
import { Passkeys } from '../passkeys.ts';
import { Vault } from '../vault.ts';
import { DatabaseSync } from 'node:sqlite';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { once, EventEmitter } from 'node:events';
import { DownloadBudget } from '../transfers.ts';
import { PcAdmission, pcCategory } from '../pc-admission.ts';
import { request as httpRequest } from 'node:http';

test('file and folder validation, supported format signatures and preview boundaries', () => {
  for (const name of ['lesson.txt','Ačiū.docx','image.JPG','numbers 2026.csv','report.final.pdf']) assert(validFileName(name),name);
  for (const name of ['', '.secret.txt','../private.txt','a/b.txt','a\\b.txt','C:secret.txt','CON.txt','LPT¹.pdf','COM9.txt','NUL.txt','file.exe','file.html','a\u0000.txt','a'.repeat(121)+'.txt']) assert(!validFileName(name),name);
  for (const name of ['Project 1','Physics','2026.12']) assert(validFolderName(name),name);
  for (const name of ['.','..','\u0000','a/b','a\\b',' C','C ','name.','CON','AppData','node_modules','.private']) assert(!validFolderName(name),name);
  const signatures = {
    'a.pdf':Buffer.from('%PDF-1.4'),'a.png':Buffer.from('89504e470d0a1a0a','hex'),
    'a.jpg':Buffer.from('ffd8ff','hex'),'a.gif':Buffer.from('GIF89a'),'a.bmp':Buffer.from('BM'),
    'a.webp':Buffer.from('RIFF0000WEBP'),'a.wav':Buffer.from('RIFF0000WAVE'),'a.mp3':Buffer.from('ID3'),
    'a.mp4':Buffer.from('00000018667479706d703432','hex'),'a.mov':Buffer.from('00000018667479706d703432','hex'),
    'a.heic':Buffer.from('00000018667479706d703432','hex'),'a.zip':Buffer.from('504b0304','hex'),
    'a.docx':Buffer.from('504b0304','hex'),'a.xlsx':Buffer.from('504b0304','hex'),'a.pptx':Buffer.from('504b0304','hex'),
    'a.7z':Buffer.from('377abcaf271c','hex'),'a.rar':Buffer.from('526172211a0700','hex'),
  };
  for(const [name,bytes] of Object.entries(signatures)){
    assert.equal(fileMime(name,bytes),declaredMime(name),name);
    assert.throws(()=>fileMime(name, Buffer.from('not a valid header')),name);
  }
  for(const mime of ['text/plain; charset=utf-8','image/png','application/pdf','video/mp4']) assert(canPreview(mime));
  for(const mime of ['text/html','image/svg+xml','application/zip','application/octet-stream']) assert(!canPreview(mime));
});

test('legacy session and passkey schemas migrate without losing existing owner state',async()=>{
 const dir=await fixtureDirectory('pocketpc-rc-migration-');
 const state=join(dir,'state.sqlite'),authFile=join(dir,'auth.sqlite');
 let storage,auth;
 try{
  const old=new DatabaseSync(state);
  old.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY,mode TEXT NOT NULL);
   CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id), mode_key TEXT NOT NULL, expires INTEGER NOT NULL);
   INSERT INTO workspaces VALUES('shared','shared');`);
  old.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(hash('legacy-session'),'shared','old-scope',Date.now()+60000);
  old.close();
  storage=new Storage(state,new Map());
  assert.equal(storage.owner('legacy-session','old-scope'),'shared');
  assert.equal(storage.sessionRole(hash('legacy-session'),'old-scope'),'owner');
  assert.equal(storage.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(storage.db.prepare('PRAGMA foreign_key_check').all().length,0);
  storage.close();storage=undefined;
  AuthStore.provision(authFile,Buffer.from('12345678901234567890'),Math.floor(Date.now()/30000));
  auth=new AuthStore(authFile);
  auth.db.exec(`CREATE TABLE passkeys(generation TEXT NOT NULL,rpID TEXT NOT NULL,id TEXT NOT NULL,publicKey BLOB NOT NULL,counter INTEGER NOT NULL,label TEXT NOT NULL,created INTEGER NOT NULL,used INTEGER NOT NULL,PRIMARY KEY(generation,rpID,id))`);
  auth.db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?,?,?)').run(auth.generation,'localhost','fixture-credential',Buffer.from('fixture'),0,'Old credential',Date.now(),0);
  const passkeys=new Passkeys(auth,'http://localhost:4190');
  assert.equal(passkeys.list()[0].role,'owner');
  assert.equal(passkeys.list()[0].id,'fixture-credential');
  // Public login challenges must not exhaust the distinct authenticated enrollment pool.
  for(let i=0;i<64;i++)await passkeys.loginOptions();
  await assert.rejects(passkeys.loginOptions(),/Too many pending/);
  assert.ok((await passkeys.registerOptions('fixture-binding','New key')).requestId);
 }finally{
  storage?.close();auth?.close();
  const cleanup=relative(resolve(tmpdir()),resolve(dir));
  if(/^pocketpc-rc-migration-[^\\/]+$/.test(cleanup))await rm(dir,{recursive:true,force:true});
 }
});

test('vault timeout enforces lock even without a browser timer',async()=>{
 const db=new DatabaseSync(':memory:');
 const vault=new Vault(db);
 const realNow=Date.now;
 try{
  const status=await vault.access('fixture-session','Unique long phrase for a fixture',true,()=>true);
  assert(status.unlocked);
  assert.equal(vault.status('different-session').unlocked,false);
  Date.now=()=>status.expires+1;
  assert.equal(vault.status('fixture-session').unlocked,false);
  assert.throws(()=>vault.list('fixture-session'),/locked/);
 }finally{Date.now=realNow;vault.close();db.close();}
});

test('buffered downloads reserve bytes and slots until finish or disconnect',()=>{
 const mib=1024*1024;
 const budget=new DownloadBudget(100*mib,64);
 const responses=Array.from({length:5},()=>new EventEmitter());
 const releases=responses.slice(0,4).map(r=>budget.reserve(25*mib,r));
 assert(releases.every(Boolean));
 assert.equal(budget.reserve(1,responses[4]),null);
 responses[0].emit('close');
 assert(budget.reserve(25*mib,responses[4]));
 releases[0]();
 assert.equal(budget.reserve(1,new EventEmitter()),null);
 responses[1].emit('finish');
 assert.equal(responses[1].listenerCount('close'),0);
 assert(budget.reserve(25*mib,new EventEmitter()));
 const small=new DownloadBudget(100*mib,2);
 const a=new EventEmitter(),b=new EventEmitter();
 assert(small.reserve(0,a));assert(small.reserve(1,b));
 assert.equal(small.reserve(1,new EventEmitter()),null);
 a.emit('finish');assert(small.reserve(1,new EventEmitter()));
 assert.equal(small.reserve(-1,new EventEmitter()),null);
});

test('PC admission bounds peer and global bursts, concurrency, and independent recovery',()=>{
  let now=0;
  const admission=new PcAdmission(()=>now);
  const admit=(peer='127.0.0.1',path='/api/receivers',method='POST')=>admission.admit(peer,path,method);
  assert.equal(pcCategory('/api/receivers/','POST'),'receiver');
  assert.equal(pcCategory('/api/requests/token','POST'),'guest');
  assert.equal(pcCategory('/api/requests','POST'),'control');
  assert.equal(pcCategory('/api/devices/secure-workspace','POST'),'recovery');
  assert.equal(pcCategory('/api/devices/fixture-device/remove','POST'),'recovery');
  assert.equal(pcCategory('/api/activity/id/delivery','DELETE'),'recovery');
  assert.equal(admission.admit(undefined,'/api/config','GET').allowed,false);
  assert.equal(admit('unvalidated-address').allowed,false);
  const held=Array.from({length:4},()=>admit());
  assert(held.every(x=>x.allowed));
  assert.equal(admit('::ffff:127.0.0.1').allowed,false,'mapped address cannot escape concurrency limit');
  held.forEach(x=>{x.release();x.release()});
  for(let i=4;i<20;i++){const decision=admit();assert(decision.allowed);decision.release()}
  assert.deepEqual(admit(),{allowed:false,retryAfter:1});
  assert(admit('127.0.0.1','/api/requests','POST').allowed,'owner request uses independent control budget');
  assert(admit('127.0.0.1','/api/devices/secure-workspace','POST').allowed,'recovery unaffected by receiver burst');
  // Another peer has its own budget, but a global burst caps all peers together.
  for(let i=0;i<20;i++){const decision=admit('127.0.0.2');assert(decision.allowed);decision.release()}
  assert.equal(admit('127.0.0.3').allowed,false);
  now=1000;
  const recovered=admit();assert(recovered.allowed);recovered.release();
  // Bounded peer table cannot grow without limit or recycle a busy peer.
  const bounded=new PcAdmission(()=>now);
  for(let i=1;i<=128;i++){
    now+=1000;
    const decision=bounded.admit('192.168.1.'+i,'/api/config','GET');assert(decision.allowed);decision.release();
  }
  assert.equal(bounded.admit('192.168.2.1','/api/config','GET').allowed,false);
  now+=5*60_000;
  const cleaned=bounded.admit('192.168.2.1','/api/config','GET');assert(cleaned.allowed);cleaned.release();
});

test('malformed input, unauthorized routes, concurrent uploads and database integrity',{timeout:30000},async()=>{
 const directory=await fixtureDirectory('pocketpc-rc-http-');
 const path=join(directory,'state.sqlite');
 const port=await fixturePort();
 const key='rc_test_workspace_key_123456789';
 Object.assign(process.env,{POCKETPC_DB:path,POCKETPC_AUTH_DB:join(directory,'unused-auth.sqlite'),POCKETPC_CONFIG:join(directory,'unused.json'),
  PORT:String(port),POCKETPC_HOST:'127.0.0.1',POCKETPC_WORKSPACE_KEY:key,POCKETPC_SYNC_DIR:'',POCKETPC_SYNC_DIRS:'',POCKETPC_READONLY_DIRS:'',
  POCKETPC_WRITEBACK:'0',POCKETPC_RECURSIVE:'0',POCKETPC_DEVICE_APPROVAL:'0',POCKETPC_LIVE_BROWSE:'0'});
 for(const name of ['POCKETPC_TLS_CERT','POCKETPC_TLS_KEY','POCKETPC_TLS_NAME'])delete process.env[name];
 let server;
 const origin='http://127.0.0.1:'+port;
 const req=(route,token,method='GET',body,headers={})=>fetch(origin+'/api/'+route,{method,body,headers:{Connection:'close',...(token?{Authorization:'Bearer '+token}:{}),...headers}});
 try{
  ({server}=await import('../server.ts?rc='+port));
  if(!server.listening)await once(server,'listening');
  for(const route of ['files','files/unknown','sync','system','devices','audit','activity','shares','storage','write-jobs','session','workspace-state'])
   assert.equal((await req(route,null)).status,401,route);
  assert.equal((await req('owner','wrong','POST')).status,401);
  assert.equal((await req('config',null,'GET',undefined,{Origin:'https://unrelated.invalid'})).status,403);
  // Fetch normalizes Host, so test the raw HTTP boundary using node:http.
  const hostStatus=await new Promise((resolve,reject)=>{const request=httpRequest(origin+'/api/config',{headers:{Host:'unrelated.invalid'}},response=>{response.resume();resolve(response.statusCode)});request.on('error',reject);request.end()});
  assert.equal(hostStatus,403);
  assert.equal((await fetch(origin+'/.pocketpc/state.sqlite')).status,404);
  const session=await req('owner',key,'POST').then(r=>r.json());
  assert(session.token);
  const token=session.token;
  assert.equal((await req('workspace-state',null,'GET',undefined,{Authorization:token})).status,401);
  assert.equal((await req('files?name=cross-site.txt',token,'POST','blocked',{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await fetch(origin+'/',{method:'POST',body:'unexpected'})).status,405);
  const page=await fetch(origin+'/');
  assert.equal(page.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.equal(page.headers.get('cache-control'),'no-store');
  assert.match(page.headers.get('permissions-policy'),/camera=\(\)/);

  assert.equal((await req('files?name=..%2Foutside.txt',token,'POST','no')).status,400);
  assert.equal((await req('files?name=file.html',token,'POST','<script>')).status,400);
  assert.equal((await req('files?name=spoof.pdf',token,'POST','not a PDF')).status,400);
  assert.equal((await req('files?name=empty.txt',token,'POST','')).status,400);
  assert.equal((await req('files/unknown',token)).status,404);
  const batch=await Promise.all(Array.from({length:4},()=>req('files?name=retry.txt&uploadId=1234567890abcdef1234567890abcdef',token,'POST','repeat')));
  const copies=await Promise.all(batch.map(async r=>{assert.equal(r.status,201);return r.json()}));
  assert.equal(new Set(copies.map(x=>x.id)).size,1);
  const originalFile=Storage.prototype.file;
  try{
    Storage.prototype.file=function(){throw new Error('private fixture internal path and secret');};
    const response=await req('files/'+copies[0].id,token);
    assert.equal(response.status,500);
    const body=await response.json();
    assert.match(body.error,/could not complete/);
    assert(!JSON.stringify(body).includes('private fixture'));
  }finally{Storage.prototype.file=originalFile;}
  const reads=await Promise.all(Array.from({length:32},()=>req('files/'+copies[0].id,token)));
  for(const response of reads){assert.equal(response.status,200);assert.equal(await response.text(),'repeat')}
  assert.equal((await req('files',token).then(r=>r.json())).length,1);
  const snapshot=await req('workspace-state?system=1',token).then(r=>r.json());
  assert.equal(snapshot.role,'owner');
  for(const [key,route] of [['files','files'],['sync','sync'],['activity','activity'],['jobs','write-jobs']])
    assert.deepEqual(snapshot[key],await req(route,token).then(r=>r.json()));
  assert.equal(snapshot.system.workspace.files,1);
  assert.equal((await req('workspace-state',token).then(r=>r.json())).system,undefined);

  for(let i=0;i<20;i++){
    const response=await req('receivers',null,'POST');
    assert.equal(response.status,201,'receiver capacity '+i);
  }
  const saturated=await req('receivers',null,'POST');
  assert.equal(saturated.status,429);
  // An authenticated owner can still request an upload with anonymous receiver slots exhausted.
  const requestLink=await req('requests',token,'POST');
  assert.equal(requestLink.status,201);
  const requestId=(await requestLink.json()).id;
  assert.equal((await req('requests/'+requestId,null)).status,200);
  assert.equal((await req('activity/'+requestId+'/delivery',token,'DELETE')).status,200);
  // A burst of invalid guest tokens is bounded before any file lookup. Forwarded
  // addresses are ignored; at least one request must be rate-limited with a retry hint.
  const burst=await Promise.all(Array.from({length:96},(_,i)=>req('guest/invalid-fixture-'+i,null,'GET',undefined,{'X-Forwarded-For':'192.168.2.'+(i+1)})));
  assert(burst.every(response=>[404,429].includes(response.status)));
  assert(burst.some(response=>response.status===429&&Number(response.headers.get('retry-after'))>=1));
  assert.equal((await req('workspace-state',token)).status,200);
  assert.equal((await req('owner',token,'DELETE')).status,200);
  assert.equal((await req('files',token)).status,401);
  await new Promise(r=>server.close(r));server=undefined;
  const db=new DatabaseSync(path);
  try{assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)}finally{db.close();}
 }finally{
  if(server)await new Promise(r=>server.close(r));
  const cleanup=relative(resolve(tmpdir()),resolve(directory));
  if(/^pocketpc-rc-http-[^\\/]+$/.test(cleanup))await rm(directory,{recursive:true,force:true});
 }
});
