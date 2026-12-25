import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import { chunkBytes } from '../resumable.ts';
import { hash } from '../storage.ts';

const id=()=>randomBytes(16).toString('hex');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
test('resumable upload HTTP: interrupted chunks, restart, isolation, integrity, quota, destination and Drop ranges', {timeout:60000},async()=>{
  const fixture=await fixtureDirectory('pocketpc-resume-'), folder=join(fixture,'files'), dbPath=join(fixture,'state.sqlite');
  await mkdir(folder);
  const port=await fixturePort();
  const origin='http://127.0.0.1:'+port,key='resumable_fixture_workspace_key_123';
  Object.assign(process.env,{PORT:String(port),POCKETPC_HOST:'127.0.0.1',POCKETPC_WORKSPACE_KEY:key,POCKETPC_CONFIG:join(fixture,'config.json'),
    POCKETPC_DB:dbPath,POCKETPC_AUTH_DB:join(fixture,'auth.sqlite'),POCKETPC_SYNC_DIR:folder,POCKETPC_WRITEBACK:'1'});
  let server,scanner,version=0;
  const start=async()=>{
    ({server,folderSync:scanner}=await import('../server.ts?resumable='+ ++version));
    if(!server.listening)await once(server,'listening');await scanner.scan();
  };
  const close=async()=>{
    if(!server)return;await scanner.stop();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));server=undefined;
  };
  const req=(path,method='GET',token,body,headers={})=>fetch(origin+'/api/'+path,{method,body,headers:{Connection:'close',...headers,...(token?{Authorization:'Bearer '+token}:{})}});
  const json=async(path,method,token,body,status=200,headers={})=>{
    const response=await req(path,method,token,body,headers);
    assert.equal(response.status,status,path);return response.json();
  };
  const begin=(upload,token,meta,status=200)=>json('uploads/'+upload,'POST',token,JSON.stringify(meta),status);
  const put=(upload,token,offset,bytes,status=200)=>json('uploads/'+upload+'/chunk?offset='+offset,'PUT',token,bytes,status);
  const finish=(upload,token,status=201)=>json('uploads/'+upload+'/finish','POST',token,undefined,status);
  const status=(upload,token,code=200)=>json('uploads/'+upload,'GET',token,undefined,code);
  const inspect=fn=>{const db=new DatabaseSync(dbPath);try{return fn(db)}finally{db.close()}};
  try{
    await start();
    const owner=(await json('owner','POST',key,undefined,201)).token;
    const other=(await json('owner','POST',key,undefined,201)).token;
    const viewer=(await json('owner','POST',key,undefined,201)).token;
    inspect(db=>db.prepare("UPDATE sessions SET role='viewer' WHERE token_hash=?").run(hash(viewer)));
    const bytes=Buffer.concat([Buffer.alloc(chunkBytes,65),Buffer.alloc(chunkBytes,66),Buffer.from('tail')]);
    const upload=id(),meta={name:'resume.txt',size:bytes.length,digest:digest(bytes)};
    await begin(upload,undefined,meta,401);await begin(upload,viewer,meta,403);
    await begin(id(),owner,{...meta,name:'../bad.txt'},400);
    await begin(id(),owner,{...meta,size:26*chunkBytes},400);
    assert.equal((await begin(upload,owner,meta)).received,0);
    await begin(upload,other,meta,404);await status(upload,other,404);await status(upload,viewer,403);
    await begin(upload,owner,{...meta,name:'changed.txt'},409);
    await put(upload,owner,chunkBytes,Buffer.from("gap"),409);
    await put(upload,owner,0,Buffer.from('short'),400);
    await finish(upload,owner,409);
    // A genuinely interrupted HTTP body never advances the checkpoint.
    await new Promise(resolve=>{
      const broken=httpRequest(origin+'/api/uploads/'+upload+'/chunk?offset=0',{method:'PUT',headers:{Authorization:'Bearer '+owner,'Content-Length':chunkBytes}},()=>resolve());
      broken.on('error',()=>resolve());broken.write(Buffer.alloc(4096));setTimeout(()=>broken.destroy(),40);
    });
    assert.equal((await status(upload,owner)).received,0);
    const first=bytes.subarray(0,chunkBytes);
    const duplicates=await Promise.all([put(upload,owner,0,first),put(upload,owner,0,first)]);
    assert(duplicates.every(item=>item.received===chunkBytes));
    await put(upload,owner,0,Buffer.alloc(chunkBytes,90),409);
    await close();await start();
    assert.equal((await begin(upload,owner,meta)).received,chunkBytes);
    await put(upload,owner,chunkBytes,bytes.subarray(chunkBytes,2*chunkBytes));
    const lastChunk = bytes.subarray(2 * chunkBytes);
    await put(upload, owner, 2 * chunkBytes, lastChunk);
    const setLastChunk = value => inspect(db => db.prepare('UPDATE upload_chunks SET bytes=? WHERE id=? AND offset=?').run(value, upload, 2 * chunkBytes));
    setLastChunk(lastChunk.subarray(1));
    await finish(upload, owner, 409);
    assert.equal((await status(upload, owner)).complete, false);
    assert.equal((await json('files', 'GET', owner)).some(item => item.name === meta.name), false);
    setLastChunk(lastChunk);
    const results=await Promise.all([finish(upload,owner),finish(upload,owner)]);
    assert.equal(results[0].file.id,results[1].file.id);
    const file=results[0].file;
    assert.equal((await status(upload,owner)).complete,true);
    assert.equal((await begin(upload,owner,meta)).file.id,file.id);
    assert.equal((await json('files','GET',owner)).filter(item=>item.id===file.id).length,1);
    assert.deepEqual(Buffer.from(await (await req('files/'+file.id,'GET',owner)).arrayBuffer()),bytes);
    await json('uploads/'+upload,'DELETE',owner,undefined,409);

    const receiver=await json('receivers','POST',undefined,undefined,201);
    await json('pair/'+receiver.code+'?file='+file.id,'POST',owner);
    const path='receivers/'+receiver.id+'/file';
    const firstRange=await req(path,'GET',undefined,undefined,{Range:'bytes=0-1023'});
    assert.equal(firstRange.status,206);assert.equal(firstRange.headers.get('content-range'),'bytes 0-1023/'+bytes.length);
    assert.deepEqual(Buffer.from(await firstRange.arrayBuffer()),bytes.subarray(0,1024));
    const tail=await req(path,'GET',undefined,undefined,{Range:'bytes=-4','If-Range':firstRange.headers.get('etag')});
    assert.equal(tail.status,206);assert.equal(await tail.text(),'tail');
    const mismatch=await req(path,'GET',undefined,undefined,{Range:'bytes=0-1','If-Range':'"other"'});
    assert.equal(mismatch.status,200);assert.deepEqual(Buffer.from(await mismatch.arrayBuffer()),bytes);
    const invalid=await req(path,'GET',undefined,undefined,{Range:'bytes=99999999-'});
    assert.equal(invalid.status,416);assert.equal(invalid.headers.get('content-range'),'bytes */'+bytes.length);
    await json('receivers/'+receiver.id,'DELETE');
    assert.equal((await req(path,'GET',undefined,undefined,{Range:'bytes=0-1'})).status,404);
    const grant=await json('share/'+file.id,'POST',owner,undefined,201);
    assert.equal((await req('guest/'+grant.token+'/file','GET',undefined,undefined,{Range:'bytes=1-2'})).status,206);
    await json('share/'+grant.token,'DELETE',owner);
    assert.equal((await req('guest/'+grant.token+'/file','GET',undefined,undefined,{Range:'bytes=1-2'})).status,404);

    const bad=id();
    await begin(bad,owner,{name:'bad.txt',size:4,digest:digest(Buffer.from('good'))});
    await put(bad,owner,0,Buffer.from('bad!'));await finish(bad,owner,409);
    await json('uploads/'+bad,'DELETE',owner);await status(bad,owner,404);
    const invalidFile=id();
    await begin(invalidFile,owner,{name:'fake.png',size:4});
    await put(invalidFile,owner,0,Buffer.from('fake'));await finish(invalidFile,owner,400);
    await json('uploads/'+invalidFile,'DELETE',owner);

    const target=(await json('sync','GET',owner)).targets[0].id,write=id(),data=Buffer.from('phone copy');
    await begin(write,owner,{name:'to-pc.txt',size:data.length,target,digest:digest(data)});
    await put(write,owner,0,data);
    await scanner.setPaused(true);await finish(write,owner,409);
    await scanner.setPaused(false);await scanner.scan();
    const saved=await finish(write,owner);assert.equal(saved.complete,true);
    await scanner.scan();assert.equal(await readFile(join(folder,'to-pc.txt'),'utf8'),'phone copy');
    await finish(write,owner);await scanner.scan();

    const expiry=id();await begin(expiry,owner,{name:'expire.txt',size:3});await put(expiry,owner,0,Buffer.from('abc'));
    inspect(db=>db.prepare('UPDATE resumable_uploads SET expires=0 WHERE id=?').run(expiry));
    await status(expiry,owner,404);
    assert.equal(inspect(db=>db.prepare('SELECT count(*) AS n FROM upload_chunks WHERE id=?').get(expiry).n),0);
    const revoked=id();await begin(revoked,other,{name:'revoked.txt',size:3});await put(revoked,other,0,Buffer.from('abc'));
    await json('owner','DELETE',other);await status(revoked,other,401);await status(revoked,owner,404);
    assert.equal(inspect(db=>db.prepare('SELECT count(*) AS n FROM upload_chunks WHERE id=?').get(revoked).n),0);

    const reserved=[];
    for(let i=0;i<8;i++){const item=id();reserved.push(item);await begin(item,owner,{name:'reserved.txt',size:25*chunkBytes})}
    await begin(id(),owner,{name:'overflow.txt',size:1},429);
    for(const item of reserved)await json('uploads/'+item,'DELETE',owner);
    assert.equal(inspect(db=>db.prepare('PRAGMA integrity_check').get().integrity_check),'ok');
    assert.deepEqual(inspect(db=>db.prepare('PRAGMA foreign_key_check').all()),[]);
  }finally{await close();await rm(fixture,{recursive:true,force:true})}
});
