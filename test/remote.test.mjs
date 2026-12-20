import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir,writeFile,readFile,rm } from 'node:fs/promises';
import { join,relative,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { AuthStore } from '../auth.ts';
import { Passkeys } from '../passkeys.ts';
import { Storage,hash } from '../storage.ts';
import { FolderWorkspace } from '../folder-sync.ts';
import { createTransferApi } from '../transfers.ts';
import { connectionProfile,remoteSessionScope,remoteIdleMinutes,remoteLifetimeMinutes } from '../network-policy.ts';
import { fixtureDirectory,fixturePort } from './fixtures.mjs';
import { remoteSessionAction,remoteIdleMs } from '../public/session-policy.js';

test('private remote session policy: peer-bound credentials and tickets, workspace lockdown, expiry and restart', {timeout:60000},async()=>{
  const dir=await fixtureDirectory('pocketpc-remote-'),folder=join(dir,'approved'),dbPath=join(dir,'state.sqlite'),authPath=join(dir,'auth.sqlite');
  await mkdir(folder);await writeFile(join(folder,'lesson.txt'),'remote fixture content');
  const key='remote_fixture_workspace_key_123456789',codes=AuthStore.provision(authPath,Buffer.from('12345678901234567890'),Math.floor(Date.now()/30000));
  const auth=new AuthStore(authPath),host='100.64.0.1',a='100.64.0.2',b='100.64.0.3',c='100.64.0.4',port=await fixturePort();
  const origin='http://127.0.0.1:'+port,httpsEndpoint='https://pc.example.test';
  let storage,scanner,server,api,passkeys;
  const base=hash(hash(key)+':'+auth.generation);
  let peers=[a,b],scope;
  const configure=()=>{
    const profile=connectionProfile(host,443,true,'pc.example.test',true,true,peers,Date.now()+86400000);
    scope=remoteSessionScope(base,profile.endpoint,{host,peers});
    passkeys=new Passkeys(auth,httpsEndpoint);
    api=createTransferApi(storage,key,scanner,false,auth,passkeys,undefined,undefined,profile,{host,peers});
  };
  async function open(){
    storage=new Storage(dbPath,new Map());
    scanner=new FolderWorkspace(storage,[folder],false,false,[],true);
    await scanner.scan();configure();
  }
  const req=(path,peer=a,credential,method='GET',body,headers={})=>fetch(origin+'/api/'+path,{
    method,body,headers:{Connection:'close','X-Fixture-Peer':peer,...headers,...(credential?{Authorization:'Bearer '+credential}:{})}
  });
  const json=async(path,peer=a,credential,method='GET',body,status=200,headers={})=>{
    const response=await req(path,peer,credential,method,body,headers);
    assert.equal(response.status,status,path);
    return response.json();
  };
  const signIn=async(peer,code)=>(await json('owner',peer,key,'POST',undefined,201,{'X-PocketPC-Code':code})).token;
  try{
    await open();
    assert.equal(remoteSessionScope(base,httpsEndpoint,{host,peers:[b,a]}),scope);
    assert.notEqual(remoteSessionScope(base,httpsEndpoint,{host,peers:[a]}),scope);
    // Test-only transport adapter: model two approved overlay peers on loopback.
    // Production obtains the peer from the real socket and never reads this header.
    server=createServer((request,response)=>{
      Object.defineProperty(request.socket,'remoteAddress',{value:request.headers['x-fixture-peer'],configurable:true});
      request.headers.host='pc.example.test';
      void api(request,response,new URL(request.url,origin)).catch(error=>{
        if(!response.headersSent&&!response.destroyed)response.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:error.message}));
      });
    });
    server.listen(port,'127.0.0.1');await once(server,'listening');
    await json('reachability',c,undefined,'GET',undefined,403,{'X-Forwarded-For':a});
    const reach=await json('reachability',a);
    assert.deepEqual(Object.keys(reach).sort(),['authRequired','encrypted','mode','passkeys','reachable','remoteIdleMinutes','remoteLifetimeMinutes','serverTime'].sort());
    assert.equal(reach.mode,'private-remote');assert.equal(reach.authRequired,true);
    assert.equal((await json('config',a)).privateRemote,true);
    const owner=await signIn(a,codes[0]),other=await signIn(b,codes[1]);
    await json('files',a,owner);await json('files',b,other);
    await json('files',b,owner,'GET',undefined,401,{'X-Forwarded-For':a});
    await json('files?name=denied.txt',b,owner,'POST','denied',401);
    const profile=await json('connection',a,owner);
    assert.equal(profile.peer,a);assert.equal(profile.remoteIdleMinutes,remoteIdleMinutes);
    const device=(await json('devices',a,owner)).find(row=>row.current);
    assert.equal(device.peer,a);
    assert(device.expires-Date.now()<=remoteLifetimeMinutes*60_000);
    assert(device.expires-Date.now()>remoteLifetimeMinutes*60_000-10000);

    const challenge=await passkeys.loginOptions(a);
    await assert.rejects(passkeys.login({requestId:challenge.requestId,response:{}},b),/Invalid passkey request/);
    await assert.rejects(passkeys.login({requestId:challenge.requestId,response:{}},a),/Passkey not recognized/);
    await assert.rejects(passkeys.login({requestId:challenge.requestId,response:{}},a),/Invalid passkey request/);
    const login=await json('passkeys/login-options',a,undefined,'POST');
    await json('passkeys/login',b,undefined,'POST',JSON.stringify({requestId:login.requestId,response:{}}),401);
    // An approved peer cannot consume all other peers' pending challenge slots.
    for(let i=0;i<7;i++)await json('passkeys/login-options',a,undefined,'POST');
    await json('passkeys/login-options',a,undefined,'POST',undefined,429);
    await json('passkeys/login-options',b,undefined,'POST');


    const live=(await json('live',a,owner)).files.find(file=>file.name==='lesson.txt');
    const ticket=await json('live/'+live.id+'/ticket',a,owner,'POST',undefined,201);
    await json(ticket.url.slice(5),b,undefined,'GET',undefined,404);
    assert.equal(await (await req(ticket.url.slice(5),a)).text(),'remote fixture content');
    const liveShare=await json('live/'+live.id+'/share',a,owner,'POST',undefined,201);
    const redirect=await fetch(origin+'/api/guest/'+liveShare.token+'/file',{redirect:'manual',headers:{Connection:'close','X-Fixture-Peer':b}});
    assert.equal(redirect.status,302);
    const guestTicket=redirect.headers.get('location').slice(5);
    await json(guestTicket,a,undefined,'GET',undefined,404);
    assert.equal(await (await req(guestTicket,b)).text(),'remote fixture content');

    const saved=await json('files?name=original.txt',a,owner,'POST','original bytes',201);
    const grant=await json('share/'+saved.id,a,owner,'POST',undefined,201);
    assert.equal(await (await req('guest/'+grant.token+'/file',b)).text(),'original bytes');
    const receiver=await json('receivers',b,undefined,'POST',undefined,201);
    await json('pair/'+receiver.code+'?file='+saved.id,a,owner,'POST');
    await json('receivers/'+receiver.id+'/return?name=corrected.txt',b,undefined,'POST','corrected bytes',201);
    const upload=randomBytes(16).toString('hex');
    await json('uploads/'+upload,b,other,'POST',JSON.stringify({name:'pending.txt',size:4}));
    await json('uploads/'+upload+'/chunk?offset=0',b,other,'PUT','data');
    await json('uploads/'+upload,a,other,'GET',undefined,401);
    const viewer=storage.createSession(scope,true,'Read-only fixture',true,'fixture-passkey','viewer',b);
    const viewerState=await json('workspace-state?system=1&copies=1',b,viewer);
    assert.equal(viewerState.role,'viewer');
    assert(viewerState.files.some(file=>file.id===saved.id));
    for(const field of ['jobs','activity','system','copies'])assert(!(field in viewerState),field);
    await json('workspace-state',a,viewer,'GET',undefined,401);
    await json('devices/secure-workspace',b,viewer,'POST',undefined,403);
    await json('devices/secure-workspace',a,owner,'POST',undefined,401,{'X-PocketPC-Code':'wrong'});
    assert.equal((await req('guest/'+grant.token+'/file',b)).status,200);
    const recovery=await json('devices/secure-workspace',a,owner,'POST',undefined,200,{'X-PocketPC-Code':codes[2]});
    assert(recovery.sessions>=2&&recovery.shares>=2&&recovery.drops>=1);
    assert.equal(recovery.relayRevocation,'not-configured');
    await json('files',b,other,'GET',undefined,401);await json('files',b,viewer,'GET',undefined,401);
    await json('files',a,owner);
    assert.equal((await req('guest/'+grant.token+'/file',b)).status,404);
    assert.equal((await req('guest/'+liveShare.token+'/file',b)).status,404);
    assert.equal((await req('receivers/'+receiver.id,b)).status,404);
    assert.equal(await (await req('activity/'+receiver.id+'/review',a,owner)).text(),'corrected bytes');
    assert.equal(await (await req('files/'+saved.id,a,owner)).text(),'original bytes');
    assert.equal(await readFile(join(folder,'lesson.txt'),'utf8'),'remote fixture content');
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM upload_chunks WHERE id=?').get(upload).n,0);

    const idle=await signIn(b,codes[3]);
    storage.db.prepare('UPDATE sessions SET lastSeen=? WHERE token_hash=?').run(Date.now()-(remoteIdleMinutes+1)*60_000,hash(idle));
    await json('files',b,idle,'GET',undefined,401);
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM sessions WHERE token_hash=?').get(hash(idle)).n,0);
    const expired=await signIn(b,codes[4]);storage.db.prepare('UPDATE sessions SET expires=0 WHERE token_hash=?').run(hash(expired));
    await json('files',b,expired,'GET',undefined,401);

    await scanner.stop();scanner=undefined;storage.close();storage=undefined;await open();
    await json('files',a,owner);
    await json('files',b,owner,'GET',undefined,401);
    peers=[a];configure();
    await json('files',a,owner,'GET',undefined,401);
    await json('reachability',b,undefined,'GET',undefined,403);
    const reconnected=await signIn(a,codes[5]);await json('files',a,reconnected);
    peers=[a,b];configure();
    await json('files',a,owner,'GET',undefined,401);
    await json('files',a,reconnected,'GET',undefined,401);
    const fresh=await signIn(a,codes[6]);await json('files',a,fresh);
    const audit=await json('audit',a,fresh);
    assert(audit.some(event=>event.detail.includes('Secured workspace')));
    assert(!JSON.stringify(audit).includes(owner));
    // Fixture credential and two sessions represent an already enrolled passkey.
    // The Chromium suite exercises a real virtual-authenticator role transition.
    const passkeyId='permission-fixture';
    auth.db.prepare('INSERT INTO passkeys(generation,rpID,id,publicKey,counter,label,created,used,role) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(auth.generation,passkeys.rpID,passkeyId,Buffer.from('fixture'),0,'Permission fixture',Date.now(),0,'owner');
    const passOwner=storage.createSession(scope,true,'First passkey device',true,passkeyId,'owner',b);
    const passOwner2=storage.createSession(scope,true,'Second passkey device',true,passkeyId,'owner',a);
    const liveAfter=(await json('live',b,passOwner)).files.find(file=>file.name==='lesson.txt');
    const queued=randomBytes(16).toString('hex');
    await json('uploads/'+queued,b,passOwner,'POST',JSON.stringify({name:'queued.txt',size:4}));
    await json('uploads/'+queued+'/chunk?offset=0',b,passOwner,'PUT','data');
    const liveGrant=await json('live/'+liveAfter.id+'/share',b,passOwner,'POST',undefined,201);
    const cachedGrant=await json('share/'+saved.id,b,passOwner,'POST',undefined,201);
    // Fill the pending-ticket pool with the fixture credential. Revocation must
    // free its reservations, not strand other authorized devices until expiry.
    const pending=[];
    for(let i=0;i<64;i++)pending.push(await json('live/'+liveAfter.id+'/ticket',b,passOwner,'POST',undefined,201));
    await json('live/'+liveAfter.id+'/ticket',a,fresh,'POST',undefined,429);
    await json('passkeys/'+passkeyId+'/role',a,fresh,'POST',JSON.stringify({role:'invalid'}),400);
    const malformed=await json('passkeys/'+passkeyId+'/role',a,fresh,'POST','{"private-fixture-secret":',400);
    assert.equal(malformed.error,'Invalid JSON request.');
    await json('passkeys/'+passkeyId+'/role',a,fresh,'POST',JSON.stringify({role:'viewer'}),401,{'X-PocketPC-Code':'wrong'});
    assert.equal(passkeys.role(passkeyId),'owner');
    const changed=await json('passkeys/'+passkeyId+'/role',a,fresh,'POST',JSON.stringify({role:'viewer'}),200,{'X-PocketPC-Code':codes[7]});
    assert.deepEqual(changed,{role:'viewer',disconnected:2,currentSessionRevoked:false});
    assert.equal(passkeys.role(passkeyId),'viewer');
    await json('files',b,passOwner,'GET',undefined,401);
    await json('files',a,passOwner2,'GET',undefined,401);
    await json('uploads/'+queued,b,passOwner,'GET',undefined,401);
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM upload_chunks WHERE id=?').get(queued).n,0);
    await json(pending[0].url.slice(5),b,undefined,'GET',undefined,404);
    await json('guest/'+liveGrant.token,b,undefined,'GET',undefined,404);
    assert.equal(await (await req('guest/'+cachedGrant.token+'/file',b)).text(),'original bytes');
    await json('live/'+liveAfter.id+'/ticket',a,fresh,'POST',undefined,201);
    const passViewer=storage.createSession(scope,true,'Restricted device',true,passkeyId,'viewer',b);
    await json('files',b,passViewer);
    await json('passkeys/'+passkeyId+'/role',b,passViewer,'POST',JSON.stringify({role:'owner'}),403);
    const extraCode=randomBytes(16).toString('base64url');
    auth.db.prepare('INSERT INTO recovery VALUES (?)').run(hash(extraCode));
    const promoted=await json('passkeys/'+passkeyId+'/role',a,fresh,'POST',JSON.stringify({role:'owner'}),200,{'X-PocketPC-Code':extraCode});
    assert.equal(promoted.disconnected,1);assert.equal(passkeys.role(passkeyId),'owner');
    await json('files',b,passViewer,'GET',undefined,401);
    // One approved peer exhausting its workspace-key failure window must not
    // block a different approved peer from using a fresh authenticator code.
    for(let i=0;i<8;i++)await json('owner',b,'wrong-key','POST',undefined,401);
    const limited=await req('owner',b,key,'POST');
    assert.equal(limited.status,429);assert(Number(limited.headers.get('retry-after'))>0);
    const isolatedCode=randomBytes(16).toString('base64url');
    auth.db.prepare('INSERT INTO recovery VALUES (?)').run(hash(isolatedCode));
    const unaffected=await signIn(a,isolatedCode);
    await json('files',a,unaffected);
    assert.equal(storage.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
    await scanner?.stop();storage?.close();auth.close();
    const rel=relative(resolve(tmpdir()),resolve(dir));
    if(/^pocketpc-remote-[^\\/]+$/.test(rel))await rm(dir,{recursive:true,force:true});
  }
});

test('remote browser session policy pauses background polling and locks idle tabs',()=>{
  assert.equal(remoteIdleMs,remoteIdleMinutes*60_000);
  const now=Date.now();
  assert.equal(remoteSessionAction(now,now,false),'poll');
  assert.equal(remoteSessionAction(now,now,true),'pause');
  assert.equal(remoteSessionAction(now,now-remoteIdleMs+1,false),'poll');
  assert.equal(remoteSessionAction(now,now-remoteIdleMs,true),'lock');
  assert.equal(remoteSessionAction(now,now-remoteIdleMs,false),'lock');
  assert.equal(remoteSessionAction(now-1,now,false),'lock');
});
