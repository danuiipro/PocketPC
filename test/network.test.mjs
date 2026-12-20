import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvedPeers,isOverlayIpv4,isPrivateIpv4,peerAllowed,connectionProfile,endpointName } from '../network-policy.ts';
import { EventEmitter,once } from 'node:events';
import { createServer } from 'node:http';
import { listenWithRetry,bindFailure } from '../listen-policy.ts';
import { probeConnection,probeFailure } from '../connection-probe.ts';
import { validateReachability,readProbeJson } from '../public/reachability.js';
import { fixtureDirectory,fixturePort } from './fixtures.mjs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join,resolve,relative } from 'node:path';
import { tmpdir } from 'node:os';
import { rm } from 'node:fs/promises';
test('private remote connection policy uses direct approved peers only',()=>{
 assert(isOverlayIpv4('100.64.0.1'));
 assert(isOverlayIpv4('100.127.255.254'));
 for(const bad of ['100.63.0.1','100.128.0.1','100.64.999.1','100.64.0.1.example','8.8.8.8'])assert(!isOverlayIpv4(bad),bad);
 assert(isPrivateIpv4('192.168.1.5'));assert(!isPrivateIpv4('192.168.500.1'));
 assert.deepEqual(approvedPeers(['100.64.0.2','100.64.0.2']),['100.64.0.2']);
 assert.throws(()=>approvedPeers(['192.168.1.1']));
 assert.throws(()=>approvedPeers(Array(17).fill('100.64.0.2')));
 assert(peerAllowed('100.64.0.2','100.64.0.1',true,['100.64.0.2']));
 assert(peerAllowed('::ffff:100.64.0.2','100.64.0.1',true,['100.64.0.2']));
 assert(peerAllowed('100.64.0.1','100.64.0.1',true,[]));
 assert(!peerAllowed('100.64.0.3','100.64.0.1',true,['100.64.0.2']));
 assert(!peerAllowed('192.168.1.2','100.64.0.1',true,['100.64.0.2']));
 assert(!peerAllowed(undefined,'100.64.0.1',true,['100.64.0.2']));
 assert(endpointName('pc.example.test'));assert(!endpointName('a..test'));assert(!endpointName('a-.test'));
 assert.deepEqual(connectionProfile('100.64.0.1',443,true,'pc.example.test',true,true,['100.64.0.2'],1234),
 {mode:'private-remote',endpoint:'https://pc.example.test',encrypted:true,authRequired:true,certificateExpires:1234,allowedPeerCount:1});
});
test('configured-interface startup retries only missing private interfaces and never switches addresses',async()=>{
 class Listener extends EventEmitter{
  constructor(codes){super();this.codes=codes;this.calls=[];}
  listen(port,host){this.calls.push([port,host]);const code=this.codes.shift();queueMicrotask(()=>code?this.emit('error',Object.assign(Error(code),{code})):this.emit('listening'));}
 }
 const listener=new Listener(['EADDRNOTAVAIL','EADDRNOTAVAIL',null]),waits=[];
 await listenWithRetry(listener,'100.64.0.1',4190,{delays:[1,2,3],wait:async delay=>waits.push(delay)});
 assert.deepEqual(waits,[1,2]);assert.deepEqual(listener.calls,Array(3).fill([4190,'100.64.0.1']));
 assert.equal(listener.listenerCount('error'),0);assert.equal(listener.listenerCount('listening'),0);
 for(const [code,host] of [['EADDRINUSE','100.64.0.1'],['EACCES','100.64.0.1'],['EADDRNOTAVAIL','127.0.0.1']]){
   const failed=new Listener([code,null]);
   await assert.rejects(listenWithRetry(failed,host,4190,{delays:[1],wait:async()=>assert.fail('unexpected retry')}),error=>error.code===code);
   assert.equal(failed.calls.length,1);
 }
 const exhausted=new Listener(['EADDRNOTAVAIL','EADDRNOTAVAIL']);
 await assert.rejects(listenWithRetry(exhausted,'100.64.0.1',4190,{delays:[1],wait:async()=>{}}),/EADDRNOTAVAIL/);
 assert.match(bindFailure({code:'EADDRNOTAVAIL'},'100.64.0.1',4190),/no other interface/);
});
test('bounded reachability probes distinguish wrong endpoint, blocked peer, response size and timeout',async()=>{
 const port=await fixturePort(),origin='http://127.0.0.1:'+port;
 let kind='valid';
 const server=createServer((req,res)=>{
   assert.equal(req.headers.authorization,undefined);
   if(kind==='403')return res.writeHead(403).end();
   if(kind==='redirect')return res.writeHead(302,{Location:'/other'}).end();
   if(kind==='large')return res.writeHead(200,{'Content-Type':'application/json'}).end('x'.repeat(9000));
   if(kind==='hang')return;
   if(kind==='html')return res.writeHead(200,{'Content-Type':'text/html'}).end('<h1>wrong endpoint</h1>');
   const data={reachable:true,encrypted:false,serverTime:Date.now(),mode:'local',authRequired:false,passkeys:false};
   res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));
 });
 try{
   await listenWithRetry(server,'127.0.0.1',port);
   assert.equal((await probeConnection(origin)).mode,'local');
   await assert.rejects(probeConnection(origin,undefined,1000,'cloud'),/valid PocketPC/);
   for(const [mode,error] of [['403',/approved/],['redirect',/redirect/],['large',/size limit/],['html',/Unexpected/],['hang',/timed out/]]){
     kind=mode;await assert.rejects(probeConnection(origin,undefined,150),error);
   }
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
 assert.match(probeFailure({code:'ENOTFOUND'}),/hostname/);
 assert.match(probeFailure({code:'ECONNREFUSED'}),/refused/);
 assert.match(probeFailure({code:'CERT_HAS_EXPIRED'}),/certificate/);
 const remote={reachable:true,encrypted:true,serverTime:Date.now(),mode:'private-remote',authRequired:true,passkeys:true};
 assert.equal(validateReachability(remote,'https:').mode,'private-remote');
 assert.throws(()=>validateReachability({...remote,authRequired:false},'https:'),/valid/);
 assert.throws(()=>validateReachability({...remote,encrypted:false},'http:'),/valid/);
 assert.throws(()=>validateReachability({...remote,passkeys:'true'},'https:'),/valid/);
 const cloud={reachable:true,encrypted:true,serverTime:Date.now(),service:'cloud',version:1};
 assert.equal(validateReachability(cloud,'https:','cloud').service,'cloud');
 assert.throws(()=>validateReachability(cloud,'https:'),/valid/);
 assert.deepEqual(await readProbeJson(new Response(JSON.stringify(cloud),{headers:{'Content-Type':'application/json'}})),cloud);
 await assert.rejects(readProbeJson(new Response('x'.repeat(9000),{headers:{'Content-Type':'application/json'}})),/size limit/);
});
test('occupied host port fails cleanly and releases the isolated workspace database lease',async()=>{
 const dir=await fixtureDirectory('pocketpc-bind-'),database=join(dir,'state.sqlite'),port=await fixturePort();
 const blocker=createServer();
 try{
   await listenWithRetry(blocker,'127.0.0.1',port);
   const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.toUpperCase().startsWith('POCKETPC_')&&name.toUpperCase()!=='PORT'));
   Object.assign(env,{PORT:String(port),POCKETPC_HOST:'127.0.0.1',POCKETPC_CONFIG:join(dir,'missing-config.json'),
     POCKETPC_DB:database,POCKETPC_AUTH_DB:join(dir,'missing-auth.sqlite')});
   const child=spawnSync(process.execPath,['server.ts'],{cwd:resolve('.'),env,encoding:'utf8',windowsHide:true,timeout:10000});
   assert.equal(child.status,1,child.stderr);
   assert.match(child.stderr,/Port .* already in use/);
   assert(!child.stderr.includes('Unhandled'));
   const db=new DatabaseSync(database,{readOnly:true});
   try{assert.equal(db.prepare('SELECT count(*) AS n FROM runtime_lock').get().n,0);}
   finally{db.close();}
 }finally{
   await new Promise(r=>blocker.close(r));
   if(/^pocketpc-bind-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
 }
});
