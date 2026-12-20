import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir,open,readFile,writeFile,readdir,rm,access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,relative } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { PcCopies } from '../pc-copies.ts';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(action,label){
 const deadline=Date.now()+15000;
 while(Date.now()<deadline){const result=await action();if(result)return result;await sleep(30)}
 throw new Error('Timed out: '+label);
}
test('direct PC copying streams large files, preserves originals, enforces permissions and cancels safely',{timeout:45000},async()=>{
 const dir=await fixtureDirectory('pocketpc-direct-copy-');
 const source=join(dir,'Source'),destination=join(dir,'Destination');
 await mkdir(source);await mkdir(destination);
 const original=join(source,'large.txt');
 const file=await open(original,'w');
 await file.truncate(32*1024*1024);
 await file.write(Buffer.from('large copy fixture'),0,18,0);
 await file.close();
 await writeFile(join(destination,'occupied.txt'),'do not overwrite');
 const originalDigest=sha(await readFile(original));
 const port=await fixturePort();
 const key='direct_copy_fixture_workspace_key_123456789';
 Object.assign(process.env,{POCKETPC_DB:join(dir,'state.sqlite'),POCKETPC_AUTH_DB:join(dir,'unused-auth.sqlite'),POCKETPC_CONFIG:join(dir,'unused.json'),
  PORT:String(port),POCKETPC_HOST:'127.0.0.1',POCKETPC_WORKSPACE_KEY:key,POCKETPC_SYNC_DIR:source,POCKETPC_SYNC_DIRS:destination,
  POCKETPC_READONLY_DIRS:source,POCKETPC_WRITEBACK:'1',POCKETPC_RECURSIVE:'1',POCKETPC_LIVE_BROWSE:'1',POCKETPC_DEVICE_APPROVAL:'0'});
 let server,scanner,manager;
 const origin='http://127.0.0.1:'+port;
 const req=async(route,token,method='GET',body,expected=200)=>{
  const response=await fetch(origin+'/api/'+route,{method,headers:{Connection:'close',...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const result=await response.json();
  assert.equal(response.status,expected,route+': '+JSON.stringify(result));return result;
 };
 try{
  ({server,folderSync:scanner}=await import('../server.ts?copy='+port));
  if(!server.listening)await once(server,'listening');
  await scanner.scan();
  const owner=(await req('owner',key,'POST',undefined,201)).token;
  await req('pc-copies',null,'GET',undefined,401);
  await req('disk-capacity',null,'GET',undefined,401);
  const disks=await req('disk-capacity',owner);
  assert(Array.isArray(disks));
  for(const disk of disks){assert(disk.bytesTotal>0);assert(disk.bytesAvailable>=0&&disk.bytesAvailable<=disk.bytesTotal);assert(!JSON.stringify(disk).includes(dir));}
  const sync=await req('sync',owner);
  const target=sync.targets.find(item=>item.folder.endsWith('Destination'));
  assert(target,JSON.stringify(sync));assert(!sync.targets.some(item=>item.folder.endsWith('Source')));
  const listed=(await req('live',owner)).files.find(item=>item.name==='large.txt');
  assert(listed);assert.equal(listed.snapshotAllowed,false);
  const base={fileId:listed.id,target:target.id,name:'copy.txt',requestId:'0123456789abcdef0123456789abcdef'};
  await req('pc-copies',owner,'POST',{...base,name:'../outside.txt'},400);
  await req('pc-copies',owner,'POST',{...base,target:sync.folders.find(f=>f.folder.endsWith('Source')).id},404);
  const job=await req('pc-copies',owner,'POST',base,202);
  assert.equal((await req('pc-copies',owner,'POST',base,202)).id,job.id);
  const finished=await until(async()=>{const j=(await req('pc-copies',owner)).find(j=>j.id===job.id);return j?.state!=='running'&&j?.state!=='cancelling'?j:null},'large copy');
  assert.equal(finished.state,'completed',finished.error);
  assert.equal(finished.bytes,32*1024*1024);
  assert.equal(sha(await readFile(join(destination,'copy.txt'))),originalDigest);
  assert.equal(sha(await readFile(original)),originalDigest);
  assert.equal((await req('storage',owner)).bytes,0);
  await req('pc-copies',owner,'POST',{...base,name:'second.txt'},409);
  const conflict=await req('pc-copies',owner,'POST',{...base,name:'occupied.txt',requestId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},202);
  const failed=await until(async()=>{const j=(await req('pc-copies',owner)).find(j=>j.id===conflict.id);return j?.state==='failed'?j:null},'duplicate filename rejected');
  assert.match(failed.error,/already exists/);
  assert.equal(await readFile(join(destination,'occupied.txt'),'utf8'),'do not overwrite');

  // Deterministic cancellation inside the real streaming worker after some bytes are written.
  let allowed=true;
  await assert.rejects(scanner.copyLive(listed.id,target.id,'cancelled.txt',()=>allowed,(bytes,phase)=>{if(phase==='copying'&&bytes>0)allowed=false}),/cancelled/);
  await assert.rejects(access(join(destination,'cancelled.txt')));
  assert.equal((await readdir(destination)).some(name=>name.startsWith('.pocketpc-copy-')),false);

  // Exercise the manager's cancel state while the job is starting.
  manager=new PcCopies(scanner);
  const pending=manager.start(listed.id,target.id,'cancel-manager.txt','fixture-binding','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',()=>true);
  assert.equal(manager.cancel(pending.id),true);
  const cancelled=await until(()=>{const j=manager.list().find(j=>j.id===pending.id);return j?.state==='cancelled'?j:null},'cancelled manager job');
  assert.equal(cancelled.state,'cancelled');
  await assert.rejects(access(join(destination,'cancel-manager.txt')));
  assert.equal((await readdir(destination)).some(name=>name.startsWith('.pocketpc-copy-')),false);
  assert.equal(sha(await readFile(original)),originalDigest);
  await req('pc-copies',owner,'POST',{...base,fileId:'stale-catalog-id',requestId:'cccccccccccccccccccccccccccccccc'},404);
  await req('owner',owner,'DELETE');
  await req('pc-copies',owner,'POST',{...base,requestId:'dddddddddddddddddddddddddddddddd'},401);
 }finally{
  const stopping=manager?.stop();if(stopping)await stopping;
  await scanner?.stop();
  if(server)await new Promise(r=>server.close(r));
  const cleanup=relative(resolve(tmpdir()),resolve(dir));
  if(/^pocketpc-direct-copy-[^\\/]+$/.test(cleanup))await rm(dir,{recursive:true,force:true});
 }
});
