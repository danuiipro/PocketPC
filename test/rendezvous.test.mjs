import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as rawRequest } from 'node:http';
import { request as tlsRequest } from 'node:https';
import { fixturePort,fixtureDirectory } from './fixtures.mjs';
import { RendezvousRegistry,newHostId,newRelaySecret,presenceLimits } from '../rendezvous.ts';
import { createRendezvousService } from '../rendezvous-server.ts';
import { rendezvousClient,respondToRelayProbes,resumeChunkUpload,resumeChunkDownload,reconnectRelayHost,reconnectTrustedDevice } from '../rendezvous-client.ts';
import { maxRelayEnvelopeBytes,relayTransferLimits,sealRelayFile,openRelayFile,chunkRelayLimits,chunkPlan,sealChunkedRelayFile,openChunkedRelayFile,openChunkedRelayChunk,openChunkedRelayManifest } from '../relay-transfer.ts';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile,rm,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RelayDeviceStore,generateRelayDeviceKey,signRelayDeviceChallenge,trustedDeviceLimits } from '../relay-devices.ts';
import { DatabaseSync } from 'node:sqlite';
import { RelayBridge,configuredRelayBridge } from '../relay-bridge.ts';
import { configuredRelayNetwork,relayNetwork,relayRequestAllowed,relayEndpoint } from '../relay-network.ts';
import { RelayAdmission,relayAdmissionLimits } from '../relay-admission.ts';
import { inspectRelayReadiness } from '../relay-check.ts';
import { relayProfilePath,readRelayProfile,saveRelayProfile,parseRelayProfile,validateRelayProfile,relayProfileFromEnvironment } from '../relay-profile.ts';
import { relayProfileMenu } from '../relay-setup.ts';

test('private relay admission bounds bursts and concurrency independently per peer and route class',()=>{
  const a='100.64.10.8',b='100.64.10.9',path='/v1/hosts/test/heartbeat';let now=0;
  const limiter=new RelayAdmission([a,b],()=>now),limit=relayAdmissionLimits.sender;
  assert.equal(limiter.admit('100.64.10.10',path,'POST').allowed,false);
  const live=Array.from({length:limit.concurrent},()=>limiter.admit(a,path,'POST'));
  assert(live.every(decision=>decision.allowed));assert.equal(limiter.admit(a,path,'POST').allowed,false);
  live[0].release();live[0].release();
  const extra=limiter.admit(a,path,'POST');assert(extra.allowed);
  assert.equal(limiter.admit(a,path,'POST').allowed,false);
  extra.release();for(const decision of live)decision.release();
  for(let i=limit.concurrent+1;i<limit.burst;i++){const decision=limiter.admit(a,path,'POST');assert(decision.allowed);decision.release();}
  assert.deepEqual(limiter.admit(a,path,'POST'),{allowed:false,retryAfter:1});
  for(const [peer,route,method] of [[b,path,'POST'],[a,'/v1/hosts/test/presence','DELETE'],[a,'/v1/readiness','GET'],[a,'/v1/chunk-offer','GET']]){
    const decision=limiter.admit(peer,route,method);assert(decision.allowed);decision.release();
  }
  now+=250;const replenished=limiter.admit('::ffff:'+a,path,'POST');assert(replenished.allowed);replenished.release();
  assert.equal(limiter.admit(a,path,'POST').allowed,false);
  now-=100;assert.equal(limiter.admit(a,path,'POST').allowed,false);
});

test('private relay policy is explicit, role-specific, and never falls back to other interfaces',()=>{
  const settings={host:'100.64.10.7',hostPeers:['100.64.10.8'],recipientPeers:['100.64.10.9']};
  assert.equal(configuredRelayNetwork({}),undefined);
  assert.throws(()=>configuredRelayNetwork({POCKETPC_RENDEZVOUS_BIND:settings.host}),/all three/);
  assert.throws(()=>relayNetwork(settings,false),/HTTPS/);
  for(const host of ['0.0.0.0','127.0.0.1','192.168.1.1','8.8.8.8','localhost','::'])assert.throws(()=>relayNetwork({...settings,host},true),/IPv4/);
  assert.throws(()=>relayNetwork({...settings,hostPeers:[]},true),/allowlists/);
  assert.throws(()=>relayNetwork({...settings,recipientPeers:['8.8.8.8']},true),/private network/);
  const policy=relayNetwork(settings,true);settings.hostPeers.push('100.64.10.10');
  assert.equal(relayRequestAllowed(policy,'100.64.10.8','/v1/hosts/a/heartbeat'),true);
  assert.equal(relayRequestAllowed(policy,'100.64.10.9','/v1/hosts/a/heartbeat'),false);
  assert.equal(relayRequestAllowed(policy,'::ffff:100.64.10.9','/receive'),true);
  assert.equal(relayRequestAllowed(policy,'100.64.10.8','/receive'),false);
  for(const peer of [undefined,'127.0.0.1','100.64.10.7','100.64.10.10','8.8.8.8'])assert.equal(relayRequestAllowed(policy,peer,'/v1/health'),false);
  assert.throws(()=>relayEndpoint('https://100.64.10.7:4197'),/loopback/);
  assert.throws(()=>relayEndpoint('http://100.64.10.7:4197',true),/HTTPS/);
  for(const endpoint of ['https://example.com:4197','https://100.64.10.7:4197/receive','https://user@100.64.10.7:4197','https://100.64.10.7:4197?x=1','https://192.168.1.1:4197'])assert.throws(()=>relayEndpoint(endpoint,true));
  assert.equal(relayEndpoint('https://100.64.10.7:4197',true).hostname,'100.64.10.7');
});

test('private relay model: real TLS requests enforce sender and recipient peers before credential checks',async t=>{
  const openssl=process.env.POCKETPC_OPENSSL||(process.platform==='win32'?'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe':'openssl');
  if(spawnSync(openssl,['version'],{windowsHide:true,stdio:'ignore'}).error?.code==='ENOENT')return t.skip('OpenSSL unavailable');
  const fixture=await fixtureDirectory('pocketpc-relay-private-'),port=await fixturePort(),a={id:newHostId(),secret:newRelaySecret()};
  const network={host:'100.64.10.7',hostPeers:['100.64.10.8'],recipientPeers:['100.64.10.9']};let instance;
  try{
    const generated=spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=relay','-addext','subjectAltName=IP:127.0.0.1,IP:'+network.host,'-keyout','key.pem','-out','cert.pem'],{cwd:fixture,encoding:'utf8',windowsHide:true});
    assert.equal(generated.status,0,generated.stderr);
    const tls={cert:await readFile(join(fixture,'cert.pem')),key:await readFile(join(fixture,'key.pem'))};
    assert.throws(()=>createRendezvousService([a],port,undefined,undefined,network),/HTTPS/);
    assert.throws(()=>createRendezvousService([a],port,tls,undefined,{...network,host:'100.64.11.7'}),/hostname or IP/);
    instance=createRendezvousService([a],port,tls,undefined,network);
    assert.equal(instance.origin,'https://'+network.host+':'+port);
    assert.doesNotThrow(()=>rendezvousClient(instance.origin,{certificate:tls.cert,privateNetwork:true}));
    assert.throws(()=>rendezvousClient(instance.origin,{certificate:tls.cert}),/loopback/);
    const bridgeEnv={POCKETPC_RELAY_ENDPOINT:instance.origin,POCKETPC_RELAY_HOST_ID:a.id,POCKETPC_RELAY_HOST_KEY:a.secret,POCKETPC_RELAY_CERT:join(fixture,'cert.pem')};
    await assert.rejects(configuredRelayBridge(bridgeEnv,true),/loopback/);
    await assert.rejects(configuredRelayBridge({...bridgeEnv,POCKETPC_RELAY_PRIVATE_NETWORK:'1'},false),/authenticator/);
    assert(await configuredRelayBridge({...bridgeEnv,POCKETPC_RELAY_PRIVATE_NETWORK:'1'},true));
    // Test-only substitution of the socket address and bind. Production never
    // reads a peer header and always binds the configured interface directly.
    instance.server.prependListener('request',req=>Object.defineProperty(req.socket,'remoteAddress',{value:req.headers['x-fixture-peer'],configurable:true}));
    const listen=instance.server.listen.bind(instance.server);instance.server.listen=(p,h)=>{assert.equal(h,network.host);assert.equal(p,port);return listen(p,'127.0.0.1');};
    instance.listen();await once(instance.server,'listening');
    const send=(path,peer,method='GET',token,body,extra={})=>new Promise((resolve,reject)=>{
      const req=tlsRequest('https://127.0.0.1:'+port+path,{ca:tls.cert,agent:false,method,headers:{Host:network.host+':'+port,'X-Fixture-Peer':peer,...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/octet-stream','Content-Length':body.length}:{}),...extra}},res=>{const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve({status:res.statusCode,bytes:Buffer.concat(parts),headers:res.headers}));});req.on('error',reject);req.end(body);
    });
    const sender=network.hostPeers[0],guest=network.recipientPeers[0],base='/v1/hosts/'+a.id;
    assert.equal((await send(base+'/heartbeat',guest,'POST',a.secret)).status,403);
    assert.equal((await send(base+'/heartbeat','100.64.10.10','POST',a.secret,undefined,{'X-Forwarded-For':sender})).status,403);
    assert.equal((await send(base+'/heartbeat',sender,'POST',a.secret,undefined,{Host:'127.0.0.1:'+port})).status,403);
    assert.equal((await send(base+'/heartbeat',sender,'POST',a.secret,undefined,{Origin:'https://unrelated.invalid'})).status,403);
    assert.equal((await send(base+'/heartbeat',sender,'POST',newRelaySecret())).status,401);
    assert.equal((await send(base+'/heartbeat',sender,'POST',a.secret)).status,200);
    assert.equal(JSON.parse((await send('/v1/health',guest)).bytes).localOnly,false);
    assert.deepEqual(JSON.parse((await send('/v1/readiness',sender)).bytes),{service:'pocketpc-rendezvous',version:1,localOnly:false,encrypted:true,sender:true,recipient:false});
    assert.deepEqual(JSON.parse((await send('/v1/readiness',guest)).bytes),{service:'pocketpc-rendezvous',version:1,localOnly:false,encrypted:true,sender:false,recipient:true});
    assert.equal((await send('/v1/readiness','100.64.10.10')).status,403);
    assert.equal((await send('/receive',sender)).status,403);assert.equal((await send('/receive',guest)).status,200);
    const bytes=Buffer.from('private relay fixture'),sealed=sealChunkedRelayFile('fixture.txt',bytes),route=base+'/chunk-offers/'+sealed.series;
    const created=await send(route+'/size/'+sealed.size,sender,'POST',a.secret,sealed.manifest);assert.equal(created.status,201);
    const {ticket}=JSON.parse(created.bytes);
    assert.equal((await send(route+'/chunks/0',sender,'PUT',a.secret,sealed.chunks[0])).status,200);
    assert.equal((await send(route+'/publish',sender,'POST',a.secret)).status,200);
    assert.equal((await send('/v1/chunk-offer',sender,'GET',ticket)).status,403);
    assert.equal((await send('/v1/chunk-offer','100.64.10.10','GET',ticket)).status,403);
    const manifest=await send('/v1/chunk-offer',guest,'GET',ticket);assert.equal(manifest.status,200);
    const frame=await send('/v1/chunk-offer/chunks/0',guest,'GET',ticket);assert.equal(frame.status,200);
    assert.deepEqual(openChunkedRelayFile(sealed.series,sealed.size,Buffer.from(JSON.parse(manifest.bytes).manifest,'base64url'),[frame.bytes],sealed.key),{name:'fixture.txt',bytes});
    // Even repeated invalid sender credentials count against that sender's
    // budget; revocation and the other peer's diagnostics remain available.
    let throttled;
    for(let i=0;i<150;i++){const response=await send(base+'/heartbeat',sender,'POST',newRelaySecret());if(response.status===429){throttled=response;break;}assert.equal(response.status,401);}
    assert(throttled);assert(Number(throttled.headers['retry-after'])>=1);assert.equal((await send('/v1/readiness',guest)).status,200);
    assert.equal((await send(route,sender,'DELETE',a.secret)).status,200);
    assert.equal((await send('/v1/chunk-offer',guest,'GET',ticket)).status,401);
  }finally{if(instance){instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}await rm(fixture,{recursive:true,force:true});}
});

test('trusted relay TLS pins the expected certificate and never downgrades or sends credentials to a wrong endpoint',async t=>{
  const openssl=process.env.POCKETPC_OPENSSL||(process.platform==='win32'?'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe':'openssl');
  if(spawnSync(openssl,['version'],{windowsHide:true,stdio:'ignore'}).error?.code==='ENOENT')return t.skip('OpenSSL unavailable');
  const fixture=await fixtureDirectory('pocketpc-relay-tls-'),port=await fixturePort();
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()};let instance;
  const run=(...args)=>{const result=spawnSync(openssl,args,{cwd:fixture,encoding:'utf8',windowsHide:true});assert.equal(result.status,0,result.stderr);};
  try{
    run('req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=relay-test-ca','-addext','basicConstraints=critical,CA:TRUE','-keyout','ca.key','-out','ca.pem');
    run('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=localhost','-keyout','key.pem','-out','leaf.csr');
    await writeFile(join(fixture,'ext.cnf'),'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
    run('x509','-req','-in','leaf.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-extfile','ext.cnf','-out','leaf.pem');
    const ca=await readFile(join(fixture,'ca.pem')),leaf=await readFile(join(fixture,'leaf.pem')),key=await readFile(join(fixture,'key.pem')),trust=Buffer.concat([leaf,ca]);
    assert.throws(()=>createRendezvousService([a],port,{cert:ca,key}),/hostname|IP/);
    const database=join(fixture,'relay-devices.sqlite');
    assert.throws(()=>createRendezvousService([a],port,undefined,database),/require HTTPS/);
    instance=createRendezvousService([a,b],port,{cert:trust,key},database);let requests=0;instance.server.on('request',()=>requests++);
    instance.listen();await once(instance.server,'listening');
    assert.throws(()=>rendezvousClient(instance.origin),/trusted certificate/);
    assert.throws(()=>rendezvousClient(instance.origin.replace('https:','http:'),{certificate:trust}),/HTTP cannot/);
    const wrongPin=rendezvousClient(instance.origin,{certificate:ca});
    await assert.rejects(wrongPin.heartbeat(a.id,a.secret),/fingerprint mismatch/);
    assert.equal(requests,0);
    await assert.rejects(rendezvousClient(instance.origin.replace('https:','http:')).heartbeat(a.id,a.secret));
    assert.equal(requests,0);
    const host=rendezvousClient(instance.origin,{certificate:trust}),guest=rendezvousClient(instance.origin,{certificate:trust});
    const trustPath=join(fixture,'trusted.pem');await writeFile(trustPath,trust);
    const check=await inspectRelayReadiness({POCKETPC_RELAY_ENDPOINT:instance.origin,POCKETPC_RELAY_CERT:trustPath},'recipient');
    assert.equal(check.approved,true);assert.equal(check.sender,true);assert.equal(check.privateNetwork,false);
    assert.deepEqual(await host.readiness(),{localOnly:true,sender:true,recipient:true});
    await assert.rejects(wrongPin.readiness(),/fingerprint mismatch/);
    const profilePath=relayProfilePath({POCKETPC_CONFIG:join(fixture,'config.json')}),importPath=join(fixture,'approved-profile.json');
    const profile={version:1,enabled:true,endpoint:instance.origin,hostId:a.id,hostKey:a.secret,privateNetwork:false,certificatePem:trust.toString('utf8')};
    assert.deepEqual(await relayProfileFromEnvironment({POCKETPC_RELAY_ENDPOINT:instance.origin,POCKETPC_RELAY_HOST_ID:a.id,POCKETPC_RELAY_HOST_KEY:a.secret,POCKETPC_RELAY_CERT:trustPath}),profile);
    assert.equal(await readRelayProfile(profilePath),undefined);
    assert.throws(()=>parseRelayProfile({...profile,certificatePem:profile.certificatePem+key.toString('utf8')}),/public certificate/);
    assert.throws(()=>parseRelayProfile({...profile,endpoint:'https://100.64.1.1:'+port,privateNetwork:true}),/configured IP/);
    assert.throws(()=>validateRelayProfile(profile,Date.now()+3*86400000),/currently valid/);
    assert.throws(()=>parseRelayProfile({...profile,extra:true}),/Invalid/);
    await saveRelayProfile(importPath,profile,true);
    await assert.rejects(saveRelayProfile(importPath,profile,true),/already exists/);
    const ask=answers=>async()=>answers.shift()??'';
    await relayProfileMenu(ask(['1',importPath,'CANCEL']),profilePath,true);assert.equal(await readRelayProfile(profilePath),undefined);
    await assert.rejects(relayProfileMenu(ask(['1']),profilePath,false),/authenticator/);
    await relayProfileMenu(ask(['1',importPath,'SAVE']),profilePath,true);
    assert.deepEqual(await readRelayProfile(profilePath),profile);
    const savedCheck=await inspectRelayReadiness({},'sender',profilePath);assert.equal(savedCheck.approved,true);assert(!JSON.stringify(savedCheck).includes(a.secret));
    assert(await configuredRelayBridge({},true,profilePath));
    await assert.rejects(configuredRelayBridge({},false,profilePath),/authenticator/);
    await assert.rejects(configuredRelayBridge({POCKETPC_RELAY_ENDPOINT:instance.origin},true,profilePath),/four explicit/);
    await relayProfileMenu(ask(['2','CANCEL']),profilePath,true);assert.deepEqual(await readRelayProfile(profilePath),profile);
    await relayProfileMenu(ask(['2','DISABLE']),profilePath,true);assert.deepEqual(await readRelayProfile(profilePath),{version:1,enabled:false});
    assert(!(await readFile(profilePath,'utf8')).includes(a.secret));assert.equal(await configuredRelayBridge({},true,profilePath),undefined);
    const foreign=join(fixture,'unrelated-profile.json');await writeFile(foreign,'{"unrelated":true}');
    await assert.rejects(saveRelayProfile(foreign,profile),/profile version/);assert.equal(await readFile(foreign,'utf8'),'{"unrelated":true}');
    assert.equal((await reconnectRelayHost(host,a.id,a.secret)).online,true);
    const sealed=sealChunkedRelayFile('tls.bin',randomBytes(300_000));
    const offer=await host.createChunkOffer(a.id,a.secret,sealed.series,sealed.size,sealed.manifest);
    assert.equal((await resumeChunkUpload(host,a.id,a.secret,sealed)).published,true);
    assert.deepEqual(await resumeChunkDownload(guest,offer.ticket,sealed.key),openChunkedRelayFile(sealed.series,sealed.size,sealed.manifest,sealed.chunks,sealed.key));
    assert.equal(await configuredRelayBridge({},true),undefined);
    await assert.rejects(configuredRelayBridge({POCKETPC_RELAY_ENDPOINT:instance.origin},true),/four explicit/);
    const bridge=new RelayBridge(instance.origin,trust,b.id,b.secret);
    assert.equal(bridge.status().lastCheckAt,null);assert.equal(bridge.status().mode,'local-https');bridge.start();
    let authorized=true,series;
    const revokeDuringPublish=request=>{const m=/\/chunk-offers\/([A-Za-z0-9_-]{22})\/publish$/.exec(request.url??'');if(m&&request.url.includes(b.id)){series=m[1];authorized=false;}};
    instance.server.on('request',revokeDuringPublish);
    try{
      await assert.rejects(bridge.offer('cancelled.txt',Buffer.from('do not publish'),()=>authorized),/Owner access ended/);
      assert(series);await assert.rejects(host.getChunkStatus(b.id,b.secret,series),/404/);
      assert.equal(bridge.status().offer,null);
      const status=bridge.status();assert.equal(status.online,true);assert.equal(typeof status.lastCheckAt,'number');assert.equal(typeof status.lastSuccessAt,'number');assert(!JSON.stringify(status).includes(b.secret));
      await assert.rejects(bridge.offer('big',Buffer.alloc(chunkRelayLimits.fileBytes+1),()=>true),/4 MiB/);
      const active=await bridge.offer('recovery.txt',Buffer.from('test recovery'),()=>true);
      assert.equal((await guest.getChunkManifest(active.ticket)).series,active.series);
      assert.equal(await bridge.secureWorkspace(),'closed');
      await assert.rejects(guest.getChunkManifest(active.ticket),/401/);
      assert.equal(bridge.status().securityBlocked,false);
      assert.equal(bridge.status().offer,null);
      let lockdown;
      const duringPublish=request=>{if(request.url?.includes(b.id)&&request.url.endsWith('/publish'))lockdown=bridge.secureWorkspace();};
      instance.server.on('request',duringPublish);
      try{
        await assert.rejects(bridge.offer('race.txt',Buffer.from('not published after recovery'),()=>true),/Owner access ended/);
        assert(lockdown);assert.equal(await lockdown,'closed');
        assert.equal(bridge.status().offer,null);
      }finally{instance.server.removeListener('request',duringPublish);}
      const unavailable=new RelayBridge(instance.origin,trust,b.id,newRelaySecret());
      assert.equal(await unavailable.secureWorkspace(),'unconfirmed');
      assert.equal(unavailable.status().securityBlocked,true);
      await assert.rejects(unavailable.offer('blocked.txt',Buffer.from('blocked'),()=>true),/paused/);
      await unavailable.stop();

    }finally{instance.server.removeListener('request',revokeDuringPublish);await bridge.stop();}
    const device=generateRelayDeviceKey(),wrong=generateRelayDeviceKey();
    await assert.rejects(guest.enrollDevice(a.id,newRelaySecret(),device.publicKey),/401/);
    const registration=await host.enrollDevice(a.id,a.secret,device.publicKey);
    await assert.rejects(host.enrollDevice(a.id,a.secret,device.publicKey),/409/);
    await assert.rejects(reconnectTrustedDevice(guest,registration,wrong.privateKey),/401/);
    const challenge=await guest.deviceChallenge(registration.token);
    const proof=signRelayDeviceChallenge(device.privateKey,a.id,registration.deviceId,challenge.nonce);
    const race=await Promise.allSettled([guest.reconnectDevice(registration.token,challenge.nonce,proof),guest.reconnectDevice(registration.token,challenge.nonce,proof)]);
    assert.equal(race.filter(result=>result.status==='fulfilled').length,1);
    const first=race.find(result=>result.status==='fulfilled').value;
    assert.equal((await guest.presence(first.receipt)).online,true);
    const second=await reconnectTrustedDevice(guest,registration,device.privateKey);
    await assert.rejects(guest.presence(first.receipt),/401/);
    await assert.rejects(guest.downloadFileOffer(second.receipt),/401/);
    await assert.rejects(guest.offerFile(a.id,registration.token,sealRelayFile('x',Buffer.from('x')).envelope),/401/);
    await assert.rejects(host.revokeDevice(b.id,b.secret,registration.deviceId),/404/);
    const list=(await host.listDevices(a.id,a.secret)).devices;assert.equal(list[0].id,registration.deviceId);assert.equal(list[0].connected,true);
    assert(!JSON.stringify(list).includes(registration.token));
    await host.disconnect(a.id,a.secret);await assert.rejects(guest.getChunkManifest(offer.ticket),/401/);
    await assert.rejects(reconnectTrustedDevice(guest,registration,device.privateKey),/409/);
    await host.heartbeat(a.id,a.secret);
    assert.equal((await guest.presence((await reconnectTrustedDevice(guest,registration,device.privateKey)).receipt)).online,true);
    instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));instance=undefined;
    const stored=await readFile(database);assert(!stored.includes(Buffer.from(registration.token)));assert(!stored.includes(device.privateKey.export({format:'der',type:'pkcs8'})));
    instance=createRendezvousService([a,b],port,{cert:trust,key},database);instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);
    await assert.rejects(guest.presence(second.receipt),/401/);
    const afterRestart=await reconnectTrustedDevice(guest,registration,device.privateKey);
    await host.revokeDevice(a.id,a.secret,registration.deviceId);await assert.rejects(guest.presence(afterRestart.receipt),/401/);
    await assert.rejects(reconnectTrustedDevice(guest,registration,device.privateKey),/401/);
    instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));instance=undefined;
    instance=createRendezvousService([a,b],port,{cert:trust,key},database);instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);
    await assert.rejects(reconnectTrustedDevice(guest,registration,device.privateKey),/401/);
  }finally{if(instance){instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}await rm(fixture,{recursive:true,force:true});}
});

test('trusted device challenges are one-time, bound to their host and device, limited, and expire',()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()};let now=0,wall=1_800_000_000_000;
  const registry=new RendezvousRegistry([a,b],()=>now,undefined,()=>wall);
  try{
    registry.heartbeat(a.id,a.secret);registry.heartbeat(b.id,b.secret);
    const device=generateRelayDeviceKey(),other=generateRelayDeviceKey();
    const enroll=(host,key)=>registry.enrollDevice(host.id,host.secret,key.publicKey,registry.checkDeviceEnroll(host.id,host.secret).generation);
    const x=enroll(a,device),y=enroll(b,other);
    const challenge=registry.deviceChallenge(x.token),otherChallenge=registry.deviceChallenge(y.token);
    assert.equal(registry.deviceChallenge(x.token).nonce,challenge.nonce);
    const sign=(registration,challenge,key)=>signRelayDeviceChallenge(key.privateKey,registration.hostId,registration.deviceId,challenge.nonce);
    assert.throws(()=>registry.reconnectDevice(y.token,otherChallenge.nonce,sign(x,challenge,device)),/Invalid/);
    assert.throws(()=>registry.reconnectDevice(x.token,challenge.nonce,sign(x,challenge,other)),/Invalid/);
    const fresh=registry.deviceChallenge(x.token);
    assert.notEqual(fresh.nonce,challenge.nonce);
    assert.throws(()=>registry.reconnectDevice(x.token,challenge.nonce,sign(x,challenge,device)),/Invalid/);
    const session=registry.reconnectDevice(x.token,fresh.nonce,sign(x,fresh,device));
    assert.equal(registry.presence(session.receipt).online,true);
    assert.throws(()=>registry.reconnectDevice(x.token,fresh.nonce,sign(x,fresh,device)),/Invalid/);
    const pending=registry.deviceChallenge(x.token);now+=trustedDeviceLimits.challengeMs;wall+=trustedDeviceLimits.challengeMs;
    assert.throws(()=>registry.reconnectDevice(x.token,pending.nonce,sign(x,pending,device)),/Invalid/);
    for(let i=1;i<trustedDeviceLimits.perHost;i++)enroll(a,generateRelayDeviceKey());
    assert.throws(()=>enroll(a,generateRelayDeviceKey()),/limit/);
    registry.disconnect(a.id,a.secret);assert.throws(()=>registry.deviceChallenge(x.token),/online/);
    registry.heartbeat(a.id,a.secret);
    const re=registry.deviceChallenge(x.token),reconnected=registry.reconnectDevice(x.token,re.nonce,sign(x,re,device));
    assert.throws(()=>registry.presence(session.receipt),/Invalid/);
    wall+=trustedDeviceLimits.lifetimeMs;assert.throws(()=>registry.presence(reconnected.receipt),/Invalid/);
    assert.throws(()=>registry.deviceChallenge(x.token),/Invalid/);
    assert.deepEqual(registry.listDevices(a.id,a.secret).devices,[]);
  }finally{registry.close();}
});

test('dedicated trusted device store refuses unrelated databases and invalidates enrollment when owner key changes',async()=>{
  const fixture=await fixtureDirectory('pocketpc-relay-device-db-'),path=join(fixture,'devices.sqlite'),unrelated=join(fixture,'other.sqlite');
  const a={id:newHostId(),secret:newRelaySecret()},changed={id:a.id,secret:newRelaySecret()};let registry;
  try{
    const foreign=new DatabaseSync(unrelated);foreign.exec('CREATE TABLE personal_files(name TEXT); INSERT INTO personal_files VALUES (\'keep\')');foreign.close();
    const prior=await readFile(unrelated);assert.throws(()=>new RelayDeviceStore(unrelated),/dedicated/);assert.deepEqual(await readFile(unrelated),prior);
    registry=new RendezvousRegistry([a],undefined,path);registry.heartbeat(a.id,a.secret);
    const device=generateRelayDeviceKey(),registration=registry.enrollDevice(a.id,a.secret,device.publicKey,registry.checkDeviceEnroll(a.id,a.secret).generation);
    registry.close();registry=undefined;
    registry=new RendezvousRegistry([changed],undefined,path);registry.heartbeat(changed.id,changed.secret);
    assert.throws(()=>registry.deviceChallenge(registration.token),/Invalid/);assert.deepEqual(registry.listDevices(changed.id,changed.secret).devices,[]);
    registry.close();registry=undefined;
    registry=new RendezvousRegistry([a],undefined,path);registry.heartbeat(a.id,a.secret);
    assert.throws(()=>registry.deviceChallenge(registration.token),/Invalid/);
  }finally{registry?.close();await rm(fixture,{recursive:true,force:true});}
});

test('trusted device endpoints refuse plaintext and client refuses mismatched challenge identity',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},port=await fixturePort(),device=generateRelayDeviceKey();
  const instance=createRendezvousService([a],port),client=rendezvousClient(instance.origin);
  try{
    instance.listen();await once(instance.server,'listening');await client.heartbeat(a.id,a.secret);
    await assert.rejects(client.enrollDevice(a.id,a.secret,device.publicKey),/HTTPS/);
    const response=await fetch(instance.origin+'/v1/hosts/'+a.id+'/devices',{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'},body:device.publicKey});
    assert.equal(response.status,403);
    assert.equal((await fetch(instance.origin+'/v1/device/challenge',{method:'POST',headers:{Authorization:'Bearer '+a.secret}})).status,403);
    const registration={hostId:a.id,deviceId:newHostId(),token:newRelaySecret(),expiresAt:Date.now()+1000};let proofs=0;
    const wrong={deviceChallenge:async()=>({hostId:newHostId(),deviceId:registration.deviceId,nonce:newRelaySecret(),expiresInMs:1000}),reconnectDevice:async()=>{proofs++;}};
    await assert.rejects(reconnectTrustedDevice(wrong,registration,device.privateKey),/Invalid trusted device challenge/);assert.equal(proofs,0);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('host reconnect retries only transient heartbeat failures and stops on denial, bad TLS and cancellation',async()=>{
  const id=newHostId(),secret=newRelaySecret();let calls=0;
  const client={heartbeat:async()=>{calls++;if(calls<3)throw Object.assign(Error('temporary connection error'),{code:'ECONNRESET'});return {online:true,expiresInMs:presenceLimits.heartbeatMs};}};
  assert.equal((await reconnectRelayHost(client,id,secret)).online,true);assert.equal(calls,3);
  for(const error of [Object.assign(Error('certificate rejected'),{code:'CERT_HAS_EXPIRED'}),Error('Rendezvous request rejected (HTTP 401).')]){
    calls=0;await assert.rejects(reconnectRelayHost({heartbeat:async()=>{calls++;throw error;}},id,secret));assert.equal(calls,1);
  }
  calls=0;await assert.rejects(reconnectRelayHost({heartbeat:async()=>{calls++;return {online:true,expiresInMs:999999};}},id,secret),/Invalid relay heartbeat/);assert.equal(calls,1);
  const controller=new AbortController();calls=0;
  await assert.rejects(reconnectRelayHost({heartbeat:async()=>{calls++;controller.abort();throw Object.assign(Error('network'),{code:'ECONNREFUSED'});}},id,secret,controller.signal));assert.equal(calls,1);
  calls=0;await assert.rejects(reconnectRelayHost({heartbeat:async()=>{calls++;throw Object.assign(Error('still offline'),{code:'ECONNREFUSED'});}},id,secret),/still offline/);assert.equal(calls,4);
});

test('real host reconnect recovers a refused connection when the same relay endpoint becomes available',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a],port),client=rendezvousClient(instance.origin);let calls=0;
  const wrapper={heartbeat:async(...args)=>{calls++;try{return await client.heartbeat(...args);}catch(error){if(calls===1){instance.listen();await once(instance.server,'listening');}throw error;}}};
  try{
    assert.equal((await reconnectRelayHost(wrapper,a.id,a.secret)).online,true);assert.equal(calls,2);
    await assert.rejects(reconnectRelayHost({heartbeat:()=>client.heartbeat(a.id,newRelaySecret())},a.id,a.secret),/401/);
  }finally{if(instance.server.listening){instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}}
});

test('selective connection revocation is scoped to the owning host and invalidates associated probes only',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a,b],port),host=rendezvousClient(instance.origin),guest=rendezvousClient(instance.origin);
  try{
    instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);await host.heartbeat(b.id,b.secret);
    const pending=await host.invite(a.id,a.secret),invite=await host.invite(a.id,a.secret),other=await host.invite(b.id,b.secret);
    const connected=await guest.redeem(invite.invitation),sibling=await guest.redeem(other.invitation);
    assert.equal(connected.connectionId,invite.connectionId);
    await guest.requestProbe(connected.receipt);await guest.requestProbe(sibling.receipt);
    const list=(await host.listConnections(a.id,a.secret)).connections;
    assert.deepEqual(list.map(x=>({id:x.id,state:x.state})),[{id:pending.connectionId,state:'invited'},{id:connected.connectionId,state:'connected'}]);
    assert.equal(JSON.stringify(list).includes(connected.receipt),false);assert.equal(JSON.stringify(list).includes(pending.invitation),false);
    await assert.rejects(host.revokeConnection(b.id,b.secret,connected.connectionId),/404/);
    await assert.rejects(guest.listConnections(a.id,connected.receipt),/401/);
    const probe=(await host.pendingProbes(a.id,a.secret)).probes[0];
    await host.revokeConnection(a.id,a.secret,pending.connectionId);await assert.rejects(guest.redeem(pending.invitation),/401/);
    await host.revokeConnection(a.id,a.secret,connected.connectionId);await assert.rejects(guest.presence(connected.receipt),/401/);
    await assert.rejects(host.acknowledgeProbe(a.id,a.secret,probe.id),/404/);
    assert.equal((await guest.presence(sibling.receipt)).online,true);
    assert.equal((await host.pendingProbes(b.id,b.secret)).probes.length,1);
    assert.deepEqual((await host.listConnections(a.id,a.secret)).connections,[]);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('chunked relay encryption binds manifest, series, length, index and final digest',()=>{
  const bytes=randomBytes(chunkRelayLimits.chunkBytes*2+13),sealed=sealChunkedRelayFile('document.bin',bytes);
  const {series,size,manifest,chunks,key}=sealed;
  assert.equal(chunks.length,3);
  assert.deepEqual(openChunkedRelayFile(series,size,manifest,chunks,key),{name:'document.bin',bytes});
  assert.throws(()=>openChunkedRelayFile(series,size,manifest,[chunks[1],chunks[0],chunks[2]],key),/authentication/);
  assert.throws(()=>openChunkedRelayFile(series,size,manifest,chunks.slice(0,2),key),/Incomplete/);
  assert.throws(()=>openChunkedRelayChunk(newHostId(),size,0,chunks[0],key),/authentication/);
  assert.throws(()=>openChunkedRelayManifest(series,size+1,manifest,key),/authentication/);
  assert.throws(()=>openChunkedRelayManifest(series,size,manifest,newRelaySecret()),/authentication/);
  const corrupt=Buffer.from(chunks[2]);corrupt[14]^=1;
  assert.throws(()=>openChunkedRelayChunk(series,size,2,corrupt,key),/authentication/);
  const empty=sealChunkedRelayFile('empty.txt',Buffer.alloc(0));
  assert.deepEqual(openChunkedRelayFile(empty.series,empty.size,empty.manifest,empty.chunks,empty.key),{name:'empty.txt',bytes:Buffer.alloc(0)});
  assert.throws(()=>sealChunkedRelayFile('big',Buffer.alloc(chunkRelayLimits.fileBytes+1)),/size/);
});

test('chunked relay reservations, generations, publication and per-chunk retries are bounded',()=>{
  const hosts=Array.from({length:9},()=>({id:newHostId(),secret:newRelaySecret()}));let now=0;
  const registry=new RendezvousRegistry(hosts,()=>now);
  for(const host of hosts)registry.heartbeat(host.id,host.secret);
  const max=chunkRelayLimits.fileBytes,frame=sealChunkedRelayFile('tiny',Buffer.from('x')).manifest;
  const create=(host,series,size,manifest=frame)=>registry.createChunkOffer(host.id,host.secret,series,size,manifest,registry.checkChunkCreate(host.id,host.secret,series,size).generation);
  const capacity=Math.floor(chunkRelayLimits.totalBytes/chunkPlan(max).reserved),reserved=hosts.slice(0,capacity).map(host=>create(host,newHostId(),max));
  assert.throws(()=>create(hosts[capacity],newHostId(),max),/reservation limit/);
  assert.throws(()=>create(hosts[0],newHostId(),1),/one chunked offer/i);
  registry.revokeChunkOffer(hosts[0].id,hosts[0].secret,reserved[0].id);
  const a=hosts[0],b=hosts[1],sealed=sealChunkedRelayFile('actual',Buffer.from('test')),offer=create(a,sealed.series,sealed.size,sealed.manifest);
  assert.throws(()=>registry.guestChunkManifest(offer.ticket),/Invalid/);
  assert.throws(()=>registry.publishChunkOffer(a.id,a.secret,sealed.series),/incomplete/);
  assert.throws(()=>registry.checkChunkUpload(b.id,b.secret,sealed.series,0),/unavailable/);
  const old=registry.checkChunkUpload(a.id,a.secret,sealed.series,0);
  registry.revokeChunkOffer(a.id,a.secret,sealed.series);
  const next=create(a,sealed.series,sealed.size,sealed.manifest);
  assert.throws(()=>registry.uploadChunk(a.id,a.secret,sealed.series,0,sealed.chunks[0],old.instance),/changed/);
  const current=registry.checkChunkUpload(a.id,a.secret,sealed.series,0);
  registry.uploadChunk(a.id,a.secret,sealed.series,0,sealed.chunks[0],current.instance);
  assert.deepEqual(registry.uploadChunk(a.id,a.secret,sealed.series,0,sealed.chunks[0],current.instance).uploaded,[0]);
  const bad=Buffer.from(sealed.chunks[0]);bad[1]^=1;
  assert.throws(()=>registry.uploadChunk(a.id,a.secret,sealed.series,0,bad,current.instance),/different bytes/);
  assert.equal(registry.publishChunkOffer(a.id,a.secret,sealed.series).published,true);
  assert.equal(registry.publishChunkOffer(a.id,a.secret,sealed.series).published,true);
  for(let i=0;i<chunkRelayLimits.maxDownloads;i++)assert.deepEqual(registry.downloadChunk(next.ticket,0),sealed.chunks[0]);
  assert.throws(()=>registry.downloadChunk(next.ticket,0),/limit/);
  assert.throws(()=>registry.downloadChunk(a.secret,0),/Invalid/);
  registry.consumeChunkOffer(next.ticket);assert.throws(()=>registry.guestChunkManifest(next.ticket),/Invalid/);
  const expiry=create(a,sealed.series,sealed.size,sealed.manifest);
  for(let i=0;i<10;i++){now+=30_000;registry.heartbeat(a.id,a.secret);}
  assert.throws(()=>registry.getChunkStatus(a.id,a.secret,expiry.id),/unavailable/);
  const disconnect=create(a,sealed.series,sealed.size,sealed.manifest);registry.disconnect(a.id,a.secret);registry.heartbeat(a.id,a.secret);
  assert.throws(()=>registry.getChunkStatus(a.id,a.secret,disconnect.id),/unavailable/);
});

test('real HTTP chunk uploads and downloads resume after lost responses and retain exact 4 MiB content',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a,b],port),host=rendezvousClient(instance.origin),guest=rendezvousClient(instance.origin);
  const bytes=randomBytes(chunkRelayLimits.fileBytes),sealed=sealChunkedRelayFile('large.bin',bytes),{series,size,manifest}=sealed;
  try{
    instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);await host.heartbeat(b.id,b.secret);
    const offer=await host.createChunkOffer(a.id,a.secret,series,size,manifest);
    await assert.rejects(guest.getChunkManifest(offer.ticket),/401/);
    await assert.rejects(host.publishChunkOffer(a.id,a.secret,series),/409/);
    await assert.rejects(host.getChunkStatus(b.id,b.secret,series),/404/);
    const sent=[];
    const flaky={...host,uploadChunk:async(...args)=>{sent.push(args[4]);const status=await host.uploadChunk(...args);if(args[4]===1)throw Error('lost response');return status;}};
    await assert.rejects(resumeChunkUpload(flaky,a.id,a.secret,sealed),/lost response/);
    assert.deepEqual((await host.getChunkStatus(a.id,a.secret,series)).uploaded,[0,1]);
    const resumed={...host,uploadChunk:async(...args)=>{sent.push(args[4]);return host.uploadChunk(...args);}};
    assert.equal((await resumeChunkUpload(resumed,a.id,a.secret,sealed)).published,true);
    assert.deepEqual(sent,Array.from({length:16},(_,i)=>i));
    assert.equal((await resumeChunkUpload(resumed,a.id,a.secret,sealed)).published,true);
    const retained=new Map(),fetched=[];
    const flakyGuest={...guest,downloadChunk:async(...args)=>{fetched.push(args[2]);if(args[2]===2)throw Error('connection lost');return guest.downloadChunk(...args);}};
    await assert.rejects(resumeChunkDownload(flakyGuest,offer.ticket,sealed.key,retained),/connection lost/);
    assert.deepEqual([...retained.keys()],[0,1]);
    const resumedGuest={...guest,downloadChunk:async(...args)=>{fetched.push(args[2]);return guest.downloadChunk(...args);}};
    const result=await resumeChunkDownload(resumedGuest,offer.ticket,sealed.key,retained);
    assert.deepEqual(result,{name:'large.bin',bytes});
    assert.deepEqual(fetched,[0,1,2,...Array.from({length:14},(_,i)=>i+2)]);
    await assert.rejects(resumeChunkDownload(guest,offer.ticket,newRelaySecret()),/authentication/);
    assert.equal((await guest.consumeChunkOffer(offer.ticket)).consumed,true);
    await assert.rejects(guest.getChunkManifest(offer.ticket),/401/);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('partial chunk requests cannot cross revocation, replacement or publication boundaries',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a],port),host=rendezvousClient(instance.origin);
  const sealed=sealChunkedRelayFile('x.bin',randomBytes(8192)),{series,size,manifest,chunks}=sealed;
  const url=instance.origin+'/v1/hosts/'+a.id+'/chunk-offers/'+series+'/chunks/0';
  const headers={Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream','Content-Length':String(chunks[0].length)};
  try{
    instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);
    const old=await host.createChunkOffer(a.id,a.secret,series,size,manifest);
    const started=once(instance.server,'request');let req;
    const reply=new Promise((resolve,reject)=>{req=rawRequest(url,{method:'PUT',headers},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.write(chunks[0].subarray(0,50));});
    await started;await host.revokeChunkOffer(a.id,a.secret,series);
    const replacement=await host.createChunkOffer(a.id,a.secret,series,size,manifest);
    req.end(chunks[0].subarray(50));assert.equal(await reply,409);
    assert.deepEqual((await host.getChunkStatus(a.id,a.secret,series)).uploaded,[]);
    await assert.rejects(host.getChunkManifest(old.ticket),/401/);
    const startedAbort=once(instance.server,'request');const aborted=rawRequest(url,{method:'PUT',headers});aborted.on('error',()=>{});
    aborted.write(chunks[0].subarray(0,50));const [incoming]=await startedAbort;
    const closed=new Promise(resolve=>incoming.once('close',resolve));aborted.destroy();await closed;
    assert.deepEqual((await host.getChunkStatus(a.id,a.secret,series)).uploaded,[]);
    const wrongLength=await fetch(url,{method:'PUT',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'},body:chunks[0].subarray(0,-1)});
    assert.equal(wrongLength.status,400);
    await resumeChunkUpload(host,a.id,a.secret,sealed);
    await assert.rejects(host.uploadChunk(a.id,a.secret,series,size,0,chunks[0]),/409/);
    assert.deepEqual(await resumeChunkDownload(host,replacement.ticket,sealed.key),{name:'x.bin',bytes:openChunkedRelayChunk(series,size,0,chunks[0],sealed.key)});
    await host.disconnect(a.id,a.secret);await assert.rejects(host.getChunkManifest(replacement.ticket),/401/);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('chunk resume rejects malformed progress and corrupted retained data before transferring further chunks',async()=>{
  const sealed=sealChunkedRelayFile('x',Buffer.from('data')),id=newHostId(),secret=newRelaySecret();let calls=0;
  const {series,size,manifest}=sealed;
  for(const uploaded of [[-1],[1],[0,0],['0'],null]){
    const client={heartbeat:async()=>({online:true,expiresInMs:presenceLimits.heartbeatMs}),getChunkStatus:async()=>({id:series,size,count:1,uploaded,published:false}),uploadChunk:async()=>{calls++;},publishChunkOffer:async()=>{calls++;}};
    await assert.rejects(resumeChunkUpload(client,id,secret,sealed),/Invalid relay chunk status/);
  }
  const corrupt=Buffer.from(sealed.chunks[0]);corrupt[1]^=1;
  const guest={getChunkManifest:async()=>({series,size,count:1,manifest}),downloadChunk:async()=>{calls++;}};
  await assert.rejects(resumeChunkDownload(guest,secret,sealed.key,new Map([[0,corrupt]])),/authentication/);
  assert.equal(calls,0);
});

test('relay envelopes authenticate exact bytes and filenames with independent keys',()=>{
  const bytes=randomBytes(relayTransferLimits.fileBytes),name='Projektas – ąžuolas.bin';
  const first=sealRelayFile(name,bytes),second=sealRelayFile(name,bytes);
  assert.notEqual(first.key,second.key);assert.notDeepEqual(first.envelope,second.envelope);
  assert.equal(first.envelope.includes(Buffer.from(name)),false);
  assert.deepEqual(openRelayFile(first.envelope,first.key),{name,bytes});
  const empty=sealRelayFile('empty',Buffer.alloc(0));
  assert.deepEqual(openRelayFile(empty.envelope,empty.key),{name:'empty',bytes:Buffer.alloc(0)});
  assert.throws(()=>openRelayFile(first.envelope,second.key),/authentication/);
  for(const index of [1,13,first.envelope.length-1]){
    const tampered=Buffer.from(first.envelope);tampered[index]^=1;
    assert.throws(()=>openRelayFile(tampered,first.key),/authentication/);
  }
  assert.throws(()=>openRelayFile(first.envelope.subarray(0,-1),first.key),/authentication/);
  assert.throws(()=>openRelayFile(first.envelope,'bad'),/key/);
  for(const unsafe of ['../a','a\\b','CON.txt','file.','a\u202eexe','a\n.txt','x'.repeat(181),'\ud800'])assert.throws(()=>sealRelayFile(unsafe,bytes),/name or size/);
  assert.throws(()=>sealRelayFile('big',Buffer.alloc(relayTransferLimits.fileBytes+1)),/name or size/);
});

test('relay offer registry isolates authority, limits retries, expires and revokes offers',()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()};
  let now=0;const registry=new RendezvousRegistry([a,b],()=>now),sealed=sealRelayFile('x',Buffer.from('test'));
  registry.heartbeat(a.id,a.secret);registry.heartbeat(b.id,b.secret);
  const offer=host=>registry.offerFile(host.id,host.secret,sealed.envelope,registry.checkOfferCapacity(host.id,host.secret).generation);
  const x=offer(a),y=offer(a),z=offer(b);
  assert.throws(()=>offer(a),/limit/);
  assert.throws(()=>registry.revokeOffer(b.id,b.secret,x.id),/unavailable/);
  for(const token of [a.secret,registry.redeem(registry.invite(a.id,a.secret).invitation).receipt])assert.throws(()=>registry.downloadOffer(token),/Invalid/);
  for(let i=0;i<relayTransferLimits.maxDownloads;i++)assert.deepEqual(registry.downloadOffer(x.ticket),sealed.envelope);
  assert.throws(()=>registry.downloadOffer(x.ticket),/limit/);
  registry.consumeOffer(x.ticket);assert.throws(()=>registry.downloadOffer(x.ticket),/Invalid/);
  const f=offer(a);registry.revokeOffer(a.id,a.secret,y.id);assert.throws(()=>registry.downloadOffer(y.ticket),/Invalid/);
  const generation=registry.checkOfferCapacity(a.id,a.secret).generation;
  registry.disconnect(a.id,a.secret);assert.throws(()=>registry.downloadOffer(f.ticket),/Invalid/);
  registry.heartbeat(a.id,a.secret);
  assert.throws(()=>registry.offerFile(a.id,a.secret,sealed.envelope,generation),/changed/);
  assert.deepEqual(registry.downloadOffer(z.ticket),sealed.envelope);
  const expiring=offer(a);
  for(let i=0;i<4;i++){now+=30_000;registry.heartbeat(a.id,a.secret);registry.heartbeat(b.id,b.secret);}
  assert.throws(()=>registry.downloadOffer(expiring.ticket),/Invalid/);
  const lease=offer(a);now+=presenceLimits.heartbeatMs;registry.heartbeat(a.id,a.secret);
  assert.throws(()=>registry.downloadOffer(lease.ticket),/Invalid/);
  const restart=offer(a),newRegistry=new RendezvousRegistry([a,b],()=>now);
  assert.throws(()=>newRegistry.downloadOffer(restart.ticket),/Invalid/);
});

test('real relay transfers exact encrypted bytes with no workspace or file path authority',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a,b],port),host=rendezvousClient(instance.origin),guest=rendezvousClient(instance.origin);
  const file=randomBytes(relayTransferLimits.fileBytes),sealed=sealRelayFile('test.bin',file);
  try{
    instance.listen();await once(instance.server,'listening');
    await host.heartbeat(a.id,a.secret);await host.heartbeat(b.id,b.secret);
    const receipt=(await guest.redeem((await host.invite(a.id,a.secret)).invitation)).receipt;
    await assert.rejects(guest.offerFile(a.id,receipt,sealed.envelope),/401/);
    await assert.rejects(host.offerFile(a.id,b.secret,sealed.envelope),/401/);
    const uploadPath=instance.origin+'/v1/hosts/'+a.id+'/file-offers';
    const oversized=await fetch(uploadPath,{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'},body:Buffer.alloc(maxRelayEnvelopeBytes+1)});
    assert.equal(oversized.status,413);
    const malformed=await fetch(uploadPath,{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'},body:Buffer.alloc(40)});
    assert.equal(malformed.status,400);
    const otherType=await fetch(uploadPath,{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'text/plain'},body:sealed.envelope});
    assert.equal(otherType.status,400);
    const results=await Promise.allSettled(Array.from({length:3},()=>host.offerFile(a.id,a.secret,sealed.envelope)));
    const offers=results.filter(r=>r.status==='fulfilled').map(r=>r.value);
    assert.equal(offers.length,2);assert.equal(results.filter(r=>r.status==='rejected'&&/429/.test(r.reason.message)).length,1);
    const [offer,other]=offers;
    assert.deepEqual(Object.keys(offer).sort(),['expiresInMs','id','ticket']);
    const received=await guest.downloadFileOffer(offer.ticket);
    assert.deepEqual(received,sealed.envelope);
    assert.deepEqual(openRelayFile(received,sealed.key),{name:'test.bin',bytes:file});
    assert.deepEqual(await guest.downloadFileOffer(offer.ticket),received);
    await assert.rejects(guest.downloadFileOffer(receipt),/401/);
    await assert.rejects(guest.downloadFileOffer(a.secret),/401/);
    await assert.rejects(host.revokeFileOffer(b.id,b.secret,offer.id),/404/);
    const route=await fetch(instance.origin+'/v1/file-offer?path=Desktop',{headers:{Authorization:'Bearer '+offer.ticket}});
    assert.equal(route.status,404);
    assert.equal((await guest.consumeFileOffer(offer.ticket)).consumed,true);
    await assert.rejects(guest.downloadFileOffer(offer.ticket),/401/);
    await host.revokeFileOffer(a.id,a.secret,other.id);
    await assert.rejects(guest.downloadFileOffer(other.ticket),/401/);
    const last=await host.offerFile(a.id,a.secret,sealed.envelope);
    await host.disconnect(a.id,a.secret);await assert.rejects(guest.downloadFileOffer(last.ticket),/401/);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('interrupted relay uploads cannot publish offers across host disconnect and reconnect',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a],port),host=rendezvousClient(instance.origin);
  const envelope=sealRelayFile('x.bin',randomBytes(8192)).envelope;
  const url=instance.origin+'/v1/hosts/'+a.id+'/file-offers';
  const headers={Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream','Content-Length':String(envelope.length)};
  try{
    instance.listen();await once(instance.server,'listening');await host.heartbeat(a.id,a.secret);
    const started=once(instance.server,'request');
    let req;
    const response=new Promise((resolve,reject)=>{
      req=rawRequest(url,{method:'POST',headers},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
      req.on('error',reject);req.write(envelope.subarray(0,50));
    });
    await started;await host.disconnect(a.id,a.secret);await host.heartbeat(a.id,a.secret);
    req.end(envelope.subarray(50));assert.equal(await response,409);
    const startedAbort=once(instance.server,'request');
    const aborted=rawRequest(url,{method:'POST',headers});aborted.on('error',()=>{});
    aborted.write(envelope.subarray(0,50));const [incoming]=await startedAbort;
    const closed=new Promise(resolve=>incoming.once('close',resolve));aborted.destroy();await closed;
    // Neither interrupted request may leave a stored offer or consume a slot.
    const offers=await Promise.all([host.offerFile(a.id,a.secret,envelope),host.offerFile(a.id,a.secret,envelope)]);
    assert.equal(offers.length,relayTransferLimits.perHost);
    const chunked=await new Promise((resolve,reject)=>{
      const chunk=rawRequest(url,{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
      chunk.on('error',reject);chunk.write(envelope);chunk.end();
    });
    assert.equal(chunked,429); // capacity checked before buffering any bytes
    await host.revokeFileOffer(a.id,a.secret,offers[0].id);
    const missingLength=await new Promise((resolve,reject)=>{
      const chunk=rawRequest(url,{method:'POST',headers:{Authorization:'Bearer '+a.secret,'Content-Type':'application/octet-stream'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
      chunk.on('error',reject);chunk.write(envelope);chunk.end();
    });
    assert.equal(missingLength,400);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('presence registry isolates hosts, enforces one-time invitations, expiry, limits and revocation',()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()};
  let now=0;const registry=new RendezvousRegistry([a,b],()=>now);
  assert.throws(()=>new RendezvousRegistry([a,{...b,secret:a.secret}]),/unique/);
  assert.throws(()=>registry.heartbeat(a.id,b.secret),/Invalid/);
  assert.throws(()=>registry.invite(a.id,a.secret),/online/);
  registry.heartbeat(a.id,a.secret);registry.heartbeat(b.id,b.secret);
  const pending=Array.from({length:presenceLimits.invitesPerHost},()=>registry.invite(a.id,a.secret).invitation);
  assert.throws(()=>registry.invite(a.id,a.secret),/limit/);
  const other=registry.redeem(registry.invite(b.id,b.secret).invitation).receipt;
  const first=registry.redeem(pending[0]).receipt;
  assert.throws(()=>registry.redeem(pending[0]),/Invalid/);
  assert.throws(()=>registry.presence(a.secret),/Invalid/);
  assert.throws(()=>registry.heartbeat(a.id,first),/Invalid/);
  assert.equal(registry.presence(first).online,true);
  registry.disconnect(a.id,a.secret);
  for(const token of pending.slice(1))assert.throws(()=>registry.redeem(token),/Invalid/);
  assert.throws(()=>registry.presence(first),/Invalid/);
  assert.equal(registry.presence(other).online,true);
  registry.heartbeat(a.id,a.secret);
  const expired=registry.invite(a.id,a.secret).invitation;
  now+=presenceLimits.heartbeatMs;
  registry.heartbeat(a.id,a.secret);
  assert.throws(()=>registry.redeem(expired),/Invalid/);
  assert.throws(()=>registry.presence(other),/Invalid/);
  const invite=registry.invite(a.id,a.secret).invitation;
  // Keep the host present while invitation expiry is independently enforced.
  for(let i=0;i<4;i++){now+=30_000;registry.heartbeat(a.id,a.secret);}
  assert.throws(()=>registry.redeem(invite),/Invalid/);
  const receipts=Array.from({length:presenceLimits.receiptsPerHost},()=>registry.redeem(registry.invite(a.id,a.secret).invitation).receipt);
  const limitInvite=registry.invite(a.id,a.secret).invitation;
  assert.throws(()=>registry.redeem(limitInvite),/limit/);
  for(let i=0;i<10;i++){now+=30_000;registry.heartbeat(a.id,a.secret);}
  for(const receipt of receipts)assert.throws(()=>registry.presence(receipt),/Invalid/);
  assert.equal(registry.presence(registry.redeem(registry.invite(a.id,a.secret).invitation).receipt).online,true);
  const restarted=new RendezvousRegistry([a,b],()=>now);
  assert.throws(()=>restarted.presence(receipts[0]),/Invalid/);
  assert.throws(()=>restarted.invite(a.id,a.secret),/online/);
});

test('fixed relay probes are bounded, receipt-scoped, host-acknowledged and revoked',()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()};
  let now=0;const registry=new RendezvousRegistry([a,b],()=>now);
  registry.heartbeat(a.id,a.secret);registry.heartbeat(b.id,b.secret);
  const receipt=host=>registry.redeem(registry.invite(host.id,host.secret).invitation).receipt;
  const x=receipt(a),y=receipt(a),z=receipt(b);
  assert.deepEqual(registry.probeStatus(x),{status:'none'});
  assert.throws(()=>registry.requestProbe(a.secret),/Invalid/);
  assert.equal(registry.requestProbe(x).status,'pending');
  assert.throws(()=>registry.requestProbe(x),/active/);
  registry.requestProbe(y);registry.requestProbe(z);
  const [first,second]=registry.pendingProbes(a.id,a.secret).probes;
  assert.equal(registry.pendingProbes(b.id,b.secret).probes.length,1);
  assert.throws(()=>registry.acknowledgeProbe(b.id,b.secret,first.id),/unavailable/);
  assert.throws(()=>registry.acknowledgeProbe(a.id,x,first.id),/Invalid/);
  assert.throws(()=>registry.acknowledgeProbe(a.id,a.secret,newHostId()),/unavailable/);
  assert.deepEqual(registry.acknowledgeProbe(a.id,a.secret,first.id),{acknowledged:true});
  assert.deepEqual(registry.acknowledgeProbe(a.id,a.secret,first.id),{acknowledged:true});
  assert.equal(registry.probeStatus(x).status,'acknowledged');
  assert.equal(registry.probeStatus(y).status,'pending');
  assert.equal(registry.probeStatus(z).status,'pending');
  assert.deepEqual(registry.pendingProbes(a.id,a.secret).probes,[second]);
  now+=presenceLimits.probeMs;
  assert.deepEqual(registry.probeStatus(x),{status:'none'});
  assert.throws(()=>registry.acknowledgeProbe(a.id,a.secret,second.id),/unavailable/);
  registry.requestProbe(x);
  const fresh=registry.pendingProbes(a.id,a.secret).probes[0];
  registry.disconnect(a.id,a.secret);
  assert.throws(()=>registry.probeStatus(x),/Invalid/);
  registry.heartbeat(a.id,a.secret);
  assert.throws(()=>registry.acknowledgeProbe(a.id,a.secret,fresh.id),/unavailable/);
  registry.heartbeat(b.id,b.secret);registry.requestProbe(z);
  const restarted=new RendezvousRegistry([a,b],()=>now);
  restarted.heartbeat(b.id,b.secret);
  assert.deepEqual(restarted.pendingProbes(b.id,b.secret).probes,[]);
  assert.throws(()=>restarted.probeStatus(z),/Invalid/);
  now+=presenceLimits.heartbeatMs;
  registry.heartbeat(b.id,b.secret);
  assert.throws(()=>registry.probeStatus(z),/Invalid/);
});

test('outbound relay round trip over real HTTP does not accept arbitrary payloads or routing',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a,b],port),host=rendezvousClient(instance.origin),phone=rendezvousClient(instance.origin);
  try{
    instance.listen();await once(instance.server,'listening');
    await host.heartbeat(a.id,a.secret);await host.heartbeat(b.id,b.secret);
    const receipt=(await phone.redeem((await host.invite(a.id,a.secret)).invitation)).receipt;
    const results=await Promise.allSettled([phone.requestProbe(receipt),phone.requestProbe(receipt)]);
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
    assert.equal((await phone.probeStatus(receipt)).status,'pending');
    const probe=(await host.pendingProbes(a.id,a.secret)).probes[0];
    assert.deepEqual(Object.keys(probe).sort(),['expiresInMs','id']);
    await assert.rejects(host.acknowledgeProbe(b.id,b.secret,probe.id),/404/);
    await assert.rejects(phone.pendingProbes(a.id,receipt),/401/);
    await assert.rejects(phone.requestProbe(a.secret),/401/);
    assert.equal(await respondToRelayProbes(host,b.id,b.secret),0);
    assert.equal(await respondToRelayProbes(host,a.id,a.secret),1);
    assert.equal((await phone.probeStatus(receipt)).status,'acknowledged');
    assert.equal(await respondToRelayProbes(host,a.id,a.secret),0);
    const body=await fetch(instance.origin+'/v1/probe',{method:'POST',headers:{Authorization:'Bearer '+receipt},body:'file bytes'});
    assert.equal(body.status,400);
    const route=await fetch(instance.origin+'/v1/probe?target=another-host',{method:'POST',headers:{Authorization:'Bearer '+receipt}});
    assert.equal(route.status,404);
    await host.disconnect(a.id,a.secret);
    await assert.rejects(phone.probeStatus(receipt),/401/);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});

test('relay responder rejects malformed or oversized work lists before acknowledgements',async()=>{
  const id=newHostId(),secret=newRelaySecret(),probe={id:newHostId()};
  for(const probes of [null,[null],[{id:'../api/files'}],[probe,probe],Array.from({length:presenceLimits.receiptsPerHost+1},()=>({id:newHostId()}))]){
    let calls=0;
    const client={heartbeat:async()=>{},pendingProbes:async()=>({probes}),acknowledgeProbe:async()=>{calls++;return {acknowledged:true};}};
    await assert.rejects(respondToRelayProbes(client,id,secret),/Invalid relay probe response/);
    assert.equal(calls,0);
  }
  const malformedAck={heartbeat:async()=>{},pendingProbes:async()=>({probes:[probe]}),acknowledgeProbe:async()=>({acknowledged:false})};
  await assert.rejects(respondToRelayProbes(malformedAck,id,secret),/Invalid relay acknowledgement/);
});

test('real loopback rendezvous HTTP boundary rejects arbitrary routes, cross-origin requests and replay',async()=>{
  const a={id:newHostId(),secret:newRelaySecret()},b={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  const instance=createRendezvousService([a,b],port),client=rendezvousClient(instance.origin);
  assert.throws(()=>createRendezvousService([a,b],80),/port/);
  try{
    instance.listen();await once(instance.server,'listening');
    assert.deepEqual(await client.health(),{service:'pocketpc-rendezvous',version:1,localOnly:true});
    assert.throws(()=>rendezvousClient('https://example.invalid'),/loopback/);
    assert.throws(()=>rendezvousClient(instance.origin+'/other'),/loopback/);
    assert.throws(()=>rendezvousClient('http://localhost:'+port),/loopback/);
    await assert.rejects(client.heartbeat(a.id,b.secret),/401/);
    await client.heartbeat(a.id,a.secret);
    const invite=(await client.invite(a.id,a.secret)).invitation;
    const results=await Promise.allSettled([client.redeem(invite),client.redeem(invite)]);
    assert.equal(results.filter(row=>row.status==='fulfilled').length,1);
    const receipt=results.find(row=>row.status==='fulfilled').value.receipt;
    assert.equal((await client.presence(receipt)).online,true);
    await assert.rejects(client.invite(a.id,receipt),/401/);
    for(const [path,method] of [['/api/files','GET'],['/v1/hosts/'+a.id+'/proxy','POST'],['/v1/hosts/'+a.id+'/heartbeat?target=other','POST']]){
      const r=await fetch(instance.origin+path,{method,headers:{Authorization:'Bearer '+a.secret}});
      assert.equal(r.status,404);
    }
    const cross=await fetch(instance.origin+'/v1/health',{headers:{Origin:'https://unrelated.invalid'}});
    assert.equal(cross.status,403);
    const hostStatus=await new Promise((resolve,reject)=>{
      const req=rawRequest(instance.origin+'/v1/health',{headers:{Host:'unrelated.invalid','X-Forwarded-For':'127.0.0.1'}},res=>{res.resume();resolve(res.statusCode)});
      req.on('error',reject);req.end();
    });
    assert.equal(hostStatus,403);
    const body=await fetch(instance.origin+'/v1/hosts/'+a.id+'/heartbeat',{method:'POST',headers:{Authorization:'Bearer '+a.secret},body:'unexpected'});
    assert.equal(body.status,400);
    const health=await fetch(instance.origin+'/v1/health');
    assert.equal(health.headers.get('cache-control'),'no-store');
    assert(!JSON.stringify(await health.json()).includes(a.id));
    await client.disconnect(a.id,a.secret);
    await assert.rejects(client.presence(receipt),/401/);
    await client.heartbeat(b.id,b.secret);
    assert.equal((await client.presence((await client.redeem((await client.invite(b.id,b.secret)).invitation)).receipt)).online,true);
  }finally{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));}
});
