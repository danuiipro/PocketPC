import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { AuthStore } from '../auth.ts';

test('private vault encryption, independent unlocks, rate limits, revocation and restart', {timeout:30000}, async () => {
 const dir=await fixtureDirectory('pocketpc-vault-');
 const database=join(dir,'state.sqlite'), authPath=join(dir,'auth.sqlite');
 const key='vault_fixture_workspace_key_123456789';
 const password='A unique vault passphrase for tests only!';
 const secret='vault_secret_bytes_293ae5';
 const filename='vault-private-name-293ae5.txt';
 const port=await fixturePort();
 Object.assign(process.env,{POCKETPC_DB:database,POCKETPC_AUTH_DB:authPath,POCKETPC_CONFIG:join(dir,'unused.json'),PORT:String(port),
  POCKETPC_HOST:'127.0.0.1',POCKETPC_WORKSPACE_KEY:key,POCKETPC_SYNC_DIR:'',POCKETPC_SYNC_DIRS:'',POCKETPC_READONLY_DIRS:'',
  POCKETPC_WRITEBACK:'0',POCKETPC_RECURSIVE:'0',POCKETPC_DEVICE_APPROVAL:'0',POCKETPC_LIVE_BROWSE:'0',
  POCKETPC_TLS_CERT:'',POCKETPC_TLS_KEY:'',POCKETPC_TLS_NAME:''});
 const recovery=AuthStore.provision(authPath,Buffer.from('12345678901234567890'),Math.floor(Date.now()/30000));
 let server,revision=0;
 const start=async()=>{({server}=await import('../server.ts?vault='+ ++revision));if(!server.listening)await once(server,'listening')};
 const stop=async()=>{if(server){await new Promise(r=>server.close(r));server=undefined}};
 const req=async(path,token,method='GET',body,code,expected=200)=>{
  const response=await fetch('http://127.0.0.1:'+port+'/api/'+path,{method,headers:{Connection:'close',...(token?{Authorization:'Bearer '+token}:{}),
   ...(code?{'X-PocketPC-Code':code}:{}),...(body && typeof body==='object' && !Buffer.isBuffer(body)?{'Content-Type':'application/json'}:{})},
   body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)});
  const content=response.headers.get('content-type')?.includes('json')?await response.json():Buffer.from(await response.arrayBuffer());
  assert.equal(response.status,expected,path+': '+JSON.stringify(content));return content;
 };
 try {
  await start();
  const first=(await req('owner',key,'POST',undefined,recovery[0],201)).token;
  const second=(await req('owner',key,'POST',undefined,recovery[1],201)).token;
  await req('vault',undefined,'GET',undefined,undefined,401);
  assert.deepEqual(await req('vault',first),{configured:false,unlocked:false,expires:null});
  await req('vault/setup',first,'POST',{passphrase:password},undefined,401);
  await req('vault/setup',first,'POST',{passphrase:password},recovery[2]);
  assert.equal((await req('vault',second)).unlocked,false);
  await req('vault/files',second,'GET',undefined,undefined,423);
  const added=await req('vault/files?name='+filename,first,'POST',Buffer.from(secret),undefined,201);
  assert.equal(added.name,filename);
  assert.equal((await req('vault/files',first))[0].name,filename);
  assert.equal((await req('vault/files/'+added.id,first)).toString(),secret);
  assert.equal((await req('files',first)).some(f=>f.id===added.id || f.name===filename),false);
  await req('files/'+added.id,first,'GET',undefined,undefined,404);
  await req('share/'+added.id,first,'POST',undefined,undefined,404);
  const publicFile=await req('files?name=public-copy.txt',first,'POST',Buffer.from('public original'),undefined,201);
  const copied=await req('vault/copy/'+publicFile.id,first,'POST',undefined,undefined,201);
  assert.equal((await req('vault/files/'+copied.id,first)).toString(),'public original');
  await req('vault/files/'+copied.id,first,'DELETE');
  assert.equal((await req('files/'+publicFile.id,first)).toString(),'public original');
  await req('vault/lock',first,'POST');
  await req('vault/files/'+added.id,first,'GET',undefined,undefined,423);
  await req('vault/unlock',second,'POST',{passphrase:password});
  assert.equal((await req('vault/files/'+added.id,second)).toString(),secret);
  await req('owner',second,'DELETE');
  await req('vault/files',second,'GET',undefined,undefined,401);
  await stop();
  // Neither the main DB nor any WAL file contains the fixture's filename, contents or passphrase.
  for(const path of [database,database+'-wal']){
   const raw=await readFile(path).catch(()=>null);
   if(raw)for(const value of [secret,filename,password])assert.equal(raw.includes(Buffer.from(value)),false,value);
  }
  await start();
  assert.equal((await req('vault',first)).unlocked,false);
  await req('vault/files',first,'GET',undefined,undefined,423);
  for(let i=0;i<5;i++)await req('vault/unlock',first,'POST',{passphrase:'wrong passphrase for fixture'},undefined,401);
  await req('vault/unlock',first,'POST',{passphrase:password},undefined,429);
  await stop(); await start();
  await req('vault/unlock',first,'POST',{passphrase:password},undefined,429);
  await stop();
  // Simulate passage of lockout time and verify authenticated encryption detects tampering.
  const db=new DatabaseSync(database);
  db.exec('UPDATE vault_config SET lockedUntil=1');
  const row=db.prepare('SELECT ciphertext FROM vault_files WHERE id=?').get(added.id);
  const altered=Buffer.from(row.ciphertext);altered[altered.length-1]^=1;
  db.prepare('UPDATE vault_files SET ciphertext=? WHERE id=?').run(altered,added.id);db.close();
  await start();await req('vault/unlock',first,'POST',{passphrase:password});
  await req('vault/files/'+added.id,first,'GET',undefined,undefined,400);
  await req('vault/files/'+added.id,first,'DELETE');
  assert.deepEqual(await req('vault/files',first),[]);
 } finally {await stop();const cleanup=relative(resolve(tmpdir()),resolve(dir));if(/^pocketpc-vault-[^\\/]+$/.test(cleanup))await rm(dir,{recursive:true,force:true});}
});
