import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,createHash } from 'node:crypto';
import { request as rawRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { rm,readFile,access } from 'node:fs/promises';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fixtureDirectory,fixturePort } from './fixtures.mjs';
import { createCloudService } from '../cloud-server.ts';
import { cloudOrigin,snapshotLimit } from '../cloud-policy.ts';
import { probeConnection } from '../connection-probe.ts';

// An opaque envelope fixture; only a browser with the encryption key authenticates its contents.
const envelope=marker=>{
  const bytes=Buffer.concat([Buffer.alloc(40),Buffer.alloc(24,marker),Buffer.alloc(33,marker)]);
  bytes.write('PPCOFF01');bytes.writeUInt32BE(24,36);return bytes;
};
test('cloud snapshot API: isolation, revision races, limits, restart and key rotation',{timeout:60000},async()=>{
  const fixture=await fixtureDirectory('pocketpc-cloud-'),database=join(fixture,'cloud.sqlite'),port=await fixturePort();
  const origin='http://127.0.0.1:'+port,client='http://localhost:31855',token=randomBytes(32).toString('base64url');
  const readerKey=randomBytes(32).toString('base64url'),deviceKey=randomBytes(32).toString('base64url');
  let instance,access=token,devices=[{token:readerKey,role:'read'},{token:deviceKey,role:'sync'}];
  const start=async()=>{
    instance=createCloudService({origin,host:'127.0.0.1',database,token:access,devices,clients:[client]});
    instance.server.listen(port,'127.0.0.1');await once(instance.server,'listening');
  };
  const close=async()=>{
    if(instance){await new Promise((resolve,reject)=>instance.server.close(error=>error?reject(error):resolve()));instance=undefined}
  };
  const req=(method='GET',headers={},body,credential=access)=>fetch(origin+'/v1/snapshot',{method,body,
    headers:{Connection:'close',...(credential?{Authorization:'Bearer '+credential}:{}),...headers}});
  const push=(bytes,headers)=>req('PUT',{'Content-Type':'application/octet-stream',...headers},bytes);
  try{
    assert.throws(()=>cloudOrigin('http://example.com'),/HTTPS/);
    assert.throws(()=>cloudOrigin('https://example.com/path'),/HTTPS/);
    assert.throws(()=>createCloudService({origin,host:'0.0.0.0',database,token,clients:[]}),/overlay/);
    const unrelated=join(fixture,'unrelated.sqlite'),foreign=new DatabaseSync(unrelated);
    foreign.exec('CREATE TABLE personal_data(id INTEGER PRIMARY KEY)');foreign.close();
    assert.throws(()=>createCloudService({origin,host:'127.0.0.1',database:unrelated,token,clients:[]}),/separate cloud database/);
    const check=new DatabaseSync(unrelated);try{
      assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name),['personal_data']);
    }finally{check.close()}
    await start();
    const reach=await fetch(origin+'/v1/reachability');
    assert.equal(reach.status,200);assert.equal(reach.headers.get('cache-control'),'no-store');
    assert.deepEqual(Object.keys(await reach.json()).sort(),['encrypted','reachable','serverTime','service','version']);
    assert.equal((await fetch(origin+'/v1/reachability',{headers:{Origin:'https://unapproved.example'}})).status,403);
    assert.equal((await fetch(origin+'/v1/reachability',{method:'POST'})).status,405);
    assert.equal((await probeConnection(origin,undefined,1000,'cloud')).service,'cloud');
    assert.equal((await req('GET',{},undefined,'')).status,401);
    assert.equal((await req('GET',{},undefined,randomBytes(32).toString('base64url'))).status,401);
    assert.equal((await req('GET',{Origin:'https://unapproved.example'})).status,403);
    const preflight=await req('OPTIONS',{Origin:client,'Access-Control-Request-Method':'PUT'},undefined,'');
    assert.equal(preflight.status,204);
    assert.equal(preflight.headers.get('access-control-allow-origin'),client);
    assert.match(preflight.headers.get('access-control-allow-headers'),/If-Match/);
    assert.equal((await req()).status,404);
    const emptyReader=await req('GET',{},undefined,readerKey);assert.equal(emptyReader.status,404);assert.equal(emptyReader.headers.get('x-pocketpc-cloud-role'),'read');
    assert.equal((await push(envelope(1),{})).status,428);
    assert.equal((await push(Buffer.alloc(60),{'If-None-Match':'*'})).status,400);
    const first=await push(envelope(1),{'If-None-Match':'*'});
    assert.equal(first.status,201);const rev=first.headers.get('etag');assert.match(rev,/^"[a-f0-9]{64}"$/);
    const read=await req('GET',{},undefined,readerKey);assert.equal(read.status,200);assert.equal(read.headers.get('x-pocketpc-cloud-role'),'read');
    assert.deepEqual(Buffer.from(await read.arrayBuffer()),envelope(1));
    assert.equal((await req('PUT',{'Content-Type':'application/octet-stream','If-Match':rev},envelope(2),readerKey)).status,403);
    assert.equal((await req('HEAD',{},undefined,deviceKey)).headers.get('x-pocketpc-cloud-role'),'sync');
    assert.equal((await req('HEAD')).headers.get('etag'),rev);
    assert.equal((await req('GET',{'If-None-Match':rev})).status,304);
    const downloaded=await req('GET',{Origin:client});
    assert.equal(downloaded.headers.get('access-control-allow-origin'),client);
    assert.match(downloaded.headers.get('access-control-expose-headers'),/ETag/);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),envelope(1));
    assert.equal((await push(envelope(2),{'If-None-Match':'*'})).status,412);
    const broken=await new Promise(resolve=>{
      const request=rawRequest(origin+'/v1/snapshot',{method:'PUT',agent:false,headers:{
        Authorization:'Bearer '+token,'Content-Type':'application/octet-stream','If-Match':rev,'Content-Length':snapshotLimit+1}},res=>{res.resume();resolve(res.statusCode)});
      request.on('error',()=>resolve(400));request.end();
    });
    assert.equal(broken,400);
    assert.equal((await req('HEAD')).headers.get('etag'),rev);
    // An incomplete transfer reserves the slot until the client disconnects or idles out.
    for(const idle of [false,true]){
      const incoming=once(instance.server,'request');
      const partial=rawRequest(origin+'/v1/snapshot',{method:'PUT',agent:false,signal:AbortSignal.timeout(5000),headers:{
        Authorization:'Bearer '+token,'Content-Type':'application/octet-stream','If-Match':rev,'Content-Length':200}});
      const clientError=new Promise(resolve=>{
        partial.once('error',resolve);
        partial.once('response',response=>{response.resume();resolve(new Error('Unexpected response '+response.statusCode))});
      });
      try{
        partial.write(envelope(3));
        const [upload]=await incoming;
        const closed=new Promise(resolve=>upload.once('close',resolve));
        const busy=await push(envelope(2),{'If-Match':rev});
        assert.equal(busy.status,429);
        await busy.json();
        if(idle){
          assert(upload.socket.timeout>0,'An incomplete upload must have an idle timeout.');
          upload.socket.setTimeout(20);
        }else partial.destroy();
        assert.equal((await clientError).code,'ECONNRESET');
        await closed;
        const retained=await req();
        assert.equal(retained.headers.get('etag'),rev);
        assert.deepEqual(Buffer.from(await retained.arrayBuffer()),envelope(1));
      }finally{partial.destroy()}
    }
    const results=await Promise.all([push(envelope(2),{'If-Match':rev}),push(envelope(3),{'If-Match':rev})]);
    assert.equal(results.filter(r=>r.status===201).length,1);
    assert(results.every(r=>[201,412,429].includes(r.status)));
    const newest=await req(),bytes=Buffer.from(await newest.arrayBuffer()),updated=newest.headers.get('etag');
    assert.notEqual(updated,rev);assert(bytes.equals(envelope(2))||bytes.equals(envelope(3)));
    assert.equal((await push(envelope(1),{'If-Match':rev})).status,412);
    assert.equal((await req('DELETE')).status,405);
    const hostRejected=await new Promise((resolve,reject)=>{
      const request=rawRequest(origin+'/v1/snapshot',{headers:{Host:'unapproved.example',Authorization:'Bearer '+token}},res=>{res.resume();resolve(res.statusCode)});
      request.on('error',reject);request.end();
    });
    assert.equal(hostRejected,403);
    const page=await fetch(origin+'/offline-files',{headers:{Connection:'close'}});assert.equal(page.status,200);
    assert.match(await page.text(),/name="pocketpc-cloud-mode" content="cloud"/);
    assert.equal((await fetch(origin+'/api/files',{headers:{Connection:'close'}})).status,404);
    await close();
    const db=new DatabaseSync(database);try{
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(Buffer.from(db.prepare('SELECT bytes FROM cloud_snapshot').get().bytes),bytes);
    }finally{db.close()}
    access=randomBytes(32).toString('base64url');devices=[{token:readerKey,role:'read'}];await start();
    assert.equal((await req('GET',{},undefined,token)).status,401);
    assert.equal((await req('GET',{},undefined,deviceKey)).status,401);
    assert.equal((await req('HEAD',{},undefined,readerKey)).status,200);
    assert.equal((await req('HEAD')).headers.get('etag'),updated);
    assert.deepEqual(Buffer.from(await (await req()).arrayBuffer()),bytes);
    // Real-sized envelope round-trip, outside of the small race fixtures.
    const large=Buffer.alloc(25*1024*1024+64,119);large.write('PPCOFF01');large.writeUInt32BE(24,36);
    const uploaded=await push(large,{'If-Match':updated});assert.equal(uploaded.status,201);
    const downloadedLarge=Buffer.from(await (await req()).arrayBuffer());
    assert.equal(downloadedLarge.length,large.length);
    assert.equal(createHash('sha256').update(downloadedLarge).digest('hex'),createHash('sha256').update(large).digest('hex'));
  }finally{await close();await rm(fixture,{recursive:true,force:true})}
});


test('cloud HTTPS uses a validated endpoint certificate and rejects protocol mismatch',async t=>{
  const openssl=process.env.POCKETPC_OPENSSL||(process.platform==='win32'?'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe':'openssl');
  if(process.platform==='win32'){try{await access(openssl)}catch{return t.skip('OpenSSL unavailable')}}
  const fixture=await fixtureDirectory('pocketpc-cloud-tls-'),port=await fixturePort(),origin='https://127.0.0.1:'+port;
  const certPath=join(fixture,'cert.pem'),keyPath=join(fixture,'key.pem'),database=join(fixture,'cloud.sqlite'),token=randomBytes(32).toString('base64url');
  let instance;
  try{
    const generated=spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',keyPath,'-out',certPath],{encoding:'utf8',windowsHide:true});
    if(generated.error?.code==='ENOENT')return t.skip('OpenSSL unavailable');
    assert.equal(generated.status,0,generated.stderr);
    const tls={cert:await readFile(certPath),key:await readFile(keyPath)};
    assert.throws(()=>createCloudService({origin:origin.replace('https:','http:'),host:'127.0.0.1',token,database,clients:[],tls}),/protocol/);
    assert.throws(()=>createCloudService({origin:'https://localhost:'+port,host:'127.0.0.1',token,database,clients:[]}),/protocol/);
    instance=createCloudService({origin,host:'127.0.0.1',token,database,clients:[],tls});
    instance.server.listen(port,'127.0.0.1');await once(instance.server,'listening');
    assert.equal((await probeConnection(origin,tls.cert,1000,'cloud')).encrypted,true);
    await assert.rejects(probeConnection(origin,undefined,1000,'cloud'),/certificate/);
    const request=async(method,body,headers={})=>new Promise((resolve,reject)=>{
      const req=httpsRequest(origin+'/v1/snapshot',{method,ca:tls.cert,headers:{Authorization:'Bearer '+token,Connection:'close',...headers}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}))
      });req.on('error',reject);req.end(body);
    });
    const bytes=envelope(8);
    const stored=await request('PUT',bytes,{'Content-Type':'application/octet-stream','Content-Length':bytes.length,'If-None-Match':'*'});
    assert.equal(stored.status,201);
    const result=await request('GET');assert.equal(result.status,200);assert.deepEqual(result.bytes,bytes);
  }finally{
    if(instance)await new Promise(resolve=>instance.server.close(resolve));
    await rm(fixture,{recursive:true,force:true});
  }
});
