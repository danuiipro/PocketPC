import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { chmod,copyFile,mkdir,readFile,readdir,rm,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureDirectory,fixturePort } from './fixtures.mjs';
import { newHostId,newRelaySecret } from '../rendezvous.ts';
import { maxRelayEnvelopeBytes,chunkRelayLimits } from '../relay-transfer.ts';
import { relayAdmissionLimits } from '../relay-admission.ts';

const root=fileURLToPath(new URL('../',import.meta.url));
const kit=join(root,'deploy','relay');
const text=name=>readFile(join(kit,name),'utf8');
const directives=unit=>unit.split('\n').filter(line=>/^[A-Za-z]+=/.test(line)).map(line=>[line.slice(0,line.indexOf('=')),line.slice(line.indexOf('=')+1)]);
const values=(unit,key)=>directives(unit).filter(([name])=>name===key).map(([,value])=>value);
const installedFiles=async()=>/^files=\(([^)]+)\)$/m.exec(await text('install.sh'))[1].split(' ');
// Windows may resolve "bash" to WSL; use the Git for Windows shell only.
const bash=process.platform==='win32'?join(process.env.ProgramFiles??'C:\\Program Files','Git','bin','bash.exe'):'bash';
const slashes=path=>path.replaceAll('\\','/');
const noBash=spawnSync(bash,['--version'],{windowsHide:true}).status!==0&&'bash unavailable';
const scripts=['install.sh','relayctl.sh','common.sh'];

test('relay kit files use LF endings and pin them in git',async()=>{
  for(const name of await readdir(kit))assert(!(await text(name)).includes('\r'),name+' has CR');
  assert.match(await text('.gitattributes'),/^\* text eol=lf$/m);
});

test('relay unit runs unprivileged, sandboxed and loopback only',async()=>{
  const unit=await text('pocketpc-relay.service');
  const expected={User:'pocketpc-relay',NoNewPrivileges:'true',ProtectSystem:'strict',ProtectHome:'true',PrivateTmp:'true',PrivateDevices:'true',
    CapabilityBoundingSet:'',IPAddressDeny:'any',IPAddressAllow:'localhost',SocketBindDeny:'any',SocketBindAllow:'ipv4:tcp:4197',EnvironmentFile:'/etc/pocketpc-relay/relay.env'};
  for(const [key,value] of Object.entries(expected))assert.deepEqual(values(unit,key),[value],key);
  const unset=values(unit,'UnsetEnvironment').join(' ').split(' ');
  for(const name of ['BIND','HOST_PEERS','RECIPIENT_PEERS','TLS_CERT','TLS_KEY','DEVICES_DB'])assert(unset.includes('POCKETPC_RENDEZVOUS_'+name),name);
  assert.deepEqual(values(unit,'MemoryDenyWriteExecute'),[]);
});

test('relay proxy denies by default and stays within the server limits',async()=>{
  const conf=await text('nginx.conf.template');
  const locations=[...conf.matchAll(/^    location (.+) \{\n([\s\S]*?)^    \}/gm)];
  assert.deepEqual(locations.map(match=>match[1]),['/v1/hosts/','= /v1/health','/']);
  for(const [,name,body] of locations){
    assert.match(body,/\.allow;\n        deny all;\n/,name);
    assert(!/\ballow /.test(body),name+' has an inline allow');
  }
  assert(!locations[0][2].includes('recipients.allow'));assert(!locations[2][2].includes('senders.allow'));
  for(const directive of ['client_max_body_size','client_body_buffer_size']){
    const size=Number(new RegExp(directive+' (\\d+)k;').exec(conf)[1])*1024;
    assert(size>=Math.max(maxRelayEnvelopeBytes,chunkRelayLimits.chunkBytes+chunkRelayLimits.overhead),directive);
  }
  for(const role of ['sender','recipient']){
    assert(conf.includes('zone=pocketpc_'+role+':1m rate='+relayAdmissionLimits[role].perSecond+'r/s;'),role);
    assert(conf.includes('zone=pocketpc_'+role+' burst='+relayAdmissionLimits[role].burst+' nodelay;'),role);
  }
  assert(!/proxy_set_header\s+(Origin|Sec-Fetch)/i.test(conf));
  assert.deepEqual([...new Set([...conf.matchAll(/proxy_pass (\S+);/g)].map(match=>match[1]))],['http://127.0.0.1:4197']);
  assert.match(conf,/server_name relay\.example\.com;/);
});

test('installer ships exactly the modules the relay imports',async()=>{
  const seen=new Set(),visit=async name=>{
    if(seen.has(name))return;seen.add(name);
    for(const [,next] of (await readFile(join(root,name),'utf8')).matchAll(/from '\.\/([^']+)'/g))await visit(next);
  };
  await visit('rendezvous-server.ts');
  assert.deepEqual((await installedFiles()).sort(),['package.json',...seen].sort());
});

test('installed relay starts on loopback with the unit settings and keeps its proxy checks',async t=>{
  const unit=await text('pocketpc-relay.service'),fixture=await fixtureDirectory('pocketpc-deploy-run-');
  let child;
  t.after(async()=>{if(child&&child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}await rm(fixture,{recursive:true,force:true});});
  for(const name of await installedFiles())await copyFile(join(root,name),join(fixture,name));
  const host={id:newHostId(),secret:newRelaySecret()},port=await fixturePort();
  // Hostile environment-file values must be removed by UnsetEnvironment.
  const env={...Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('POCKETPC_'))),
    ...Object.fromEntries(values(unit,'Environment').map(entry=>entry.split('='))),
    POCKETPC_RENDEZVOUS_BIND:'0.0.0.0',POCKETPC_RENDEZVOUS_DEVICES_DB:'relative',POCKETPC_RENDEZVOUS_HOSTS:JSON.stringify([host])};
  assert.equal(env.POCKETPC_RENDEZVOUS_PORT,'4197');
  for(const name of values(unit,'UnsetEnvironment').join(' ').split(' '))delete env[name];
  env.POCKETPC_RENDEZVOUS_PORT=String(port); // fixture port only
  const [,script]=values(unit,'ExecStart')[0].split(' ');
  child=spawn(process.execPath,[join(fixture,script.split('/').pop())],{cwd:fixture,env,windowsHide:true});
  let output='';
  await new Promise((resolve,reject)=>{
    const read=chunk=>{output+=chunk;if(output.includes('Rendezvous at '))resolve();};
    child.stdout.on('data',read);child.stderr.on('data',read);child.once('exit',()=>reject(Error(output)));
  });
  assert(output.includes('Rendezvous at http://127.0.0.1:'+port));
  const send=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method,agent:false,headers:{Host:'127.0.0.1:'+port,...headers}},res=>{let body='';res.on('data',part=>body+=part);res.on('end',()=>resolve({status:res.statusCode,body}));});
    req.on('error',reject);req.end();
  });
  assert.equal(JSON.parse((await send('/v1/health')).body).localOnly,true);
  assert.equal((await send('/v1/health',{Host:'relay.example.com'})).status,403);
  assert.equal((await send('/v1/health',{Origin:'https://relay.example.com'})).status,403);
  assert.equal((await send('/receive')).status,403);
  assert.equal((await send('/v1/hosts/'+host.id+'/heartbeat',{Authorization:'Bearer '+host.secret,'Content-Length':'0'},'POST')).status,200);
});

test('relay scripts parse',{skip:noBash},()=>{
  for(const name of scripts){
    const result=spawnSync(bash,['-n',slashes(join(kit,name))],{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
  }
});

test('relay scripts pass shellcheck',{skip:spawnSync('shellcheck',['--version'],{windowsHide:true}).status!==0&&'shellcheck unavailable'},()=>{
  const result=spawnSync('shellcheck',['-x','-P','SCRIPTDIR',...scripts],{cwd:kit,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stdout+result.stderr);
});

test('install, repeat, rollback and stop in an isolated root with stubbed system commands',{skip:noBash},async t=>{
  const fixture=await fixtureDirectory('pocketpc-deploy-install-');
  t.after(()=>rm(fixture,{recursive:true,force:true}));
  const source=join(fixture,'source'),target=join(fixture,'root'),bin=join(fixture,'bin'),log=join(fixture,'commands.log');
  await mkdir(join(source,'deploy','relay'),{recursive:true});await mkdir(join(target,'usr','bin'),{recursive:true});await mkdir(bin);
  for(const name of await installedFiles())await copyFile(join(root,name),join(source,name));
  for(const name of await readdir(kit))await copyFile(join(kit,name),join(source,'deploy','relay',name));
  const stub=async(path,body)=>{await writeFile(path,'#!/bin/sh\n'+body+'\n');await chmod(path,0o755);};
  const record=name=>'echo "'+name+' $*" >>"$STUB_LOG"';
  await stub(join(bin,'systemctl'),record('systemctl'));
  await stub(join(bin,'useradd'),record('useradd'));
  await stub(join(bin,'id'),'exit 1');
  await stub(join(bin,'nginx'),record('nginx')+'\n[ ! -e "$STUB_LOG.reject" ]');
  await stub(join(target,'usr','bin','node'),'echo v24.0.0');
  const run=(script,...args)=>spawnSync(bash,['-c','PATH="$(cd "$1" && pwd):$PATH"; shift; exec bash "$@"','run',slashes(bin),slashes(join(source,'deploy','relay',script)),...args],
    {encoding:'utf8',windowsHide:true,env:{...process.env,POCKETPC_DEPLOY_ROOT:slashes(target),STUB_LOG:slashes(log)}});
  const ok=result=>assert.equal(result.status,0,result.stdout+result.stderr);
  const refused=(result,pattern)=>{assert.notEqual(result.status,0);assert.match(result.stderr,pattern);};
  const commands=async()=>{const value=existsSync(log)?await readFile(log,'utf8'):'';await rm(log,{force:true});return value;};
  const at=(...parts)=>join(target,...parts),config=name=>at('etc','pocketpc-relay',name),live=at('etc','nginx','conf.d','pocketpc-relay.conf');
  const code=release=>readFile(at('opt','pocketpc-relay',release,'rendezvous.ts'),'utf8');
  const install=(...args)=>run('install.sh','--domain','relay.test.invalid',...args);

  refused(run('install.sh','--domain','relay.example.com'),/placeholder/);
  refused(run('install.sh','--domain','a.test/;x'),/DNS name/);

  ok(install());
  let seen=await commands();
  assert.match(seen,/useradd --system .* pocketpc-relay/);assert.doesNotMatch(seen,/systemctl (enable|restart)|reload nginx/);
  assert(!existsSync(live));assert(!existsSync(at('opt','pocketpc-relay','previous')));
  assert.match(await readFile(config('nginx.conf'),'utf8'),/server_name relay\.test\.invalid;/);
  assert.doesNotMatch(await readFile(config('nginx.conf'),'utf8'),/relay\.example\.com;|live\/relay\.example/);

  refused(install('--start'),/POCKETPC_RENDEZVOUS_HOSTS/);
  const secrets="POCKETPC_RENDEZVOUS_HOSTS='[]'\n";
  await writeFile(config('relay.env'),secrets+'POCKETPC_RENDEZVOUS_BIND=0.0.0.0\n');
  refused(install('--start'),/only set/);
  await writeFile(config('relay.env'),secrets);
  for(const bad of ['allow all;','allow 0.0.0.0/0;','allow ::/0;','allow 192.0.2.1; allow all;']){
    await writeFile(config('senders.allow'),bad+'\n');refused(install('--start'),/senders\.allow/);
  }
  await writeFile(config('senders.allow'),'# documentation address\nallow 192.0.2.1;\n');
  refused(install('--start'),/TLS file/);
  const certs=at('etc','letsencrypt','live','relay.test.invalid');await mkdir(certs,{recursive:true});
  for(const name of ['fullchain.pem','privkey.pem'])await writeFile(join(certs,name),'fixture');
  await writeFile(log+'.reject','');
  refused(install('--start'),/nginx rejected/);assert(!existsSync(live));
  await rm(log+'.reject');await commands();

  ok(install('--start'));
  assert.match(await commands(),/systemctl restart pocketpc-relay\.service[\s\S]*systemctl reload nginx/);
  assert(existsSync(live));
  ok(install());
  assert.doesNotMatch(await commands(),/try-restart/);
  assert.equal(await readFile(config('relay.env'),'utf8'),secrets);
  assert.match(await readFile(config('senders.allow'),'utf8'),/allow 192\.0\.2\.1;/);
  assert(!existsSync(at('opt','pocketpc-relay','previous')));

  refused(run('relayctl.sh','rollback'),/no previous/);
  const original=await code('current');
  await writeFile(join(source,'rendezvous.ts'),original+'// next\n');
  ok(install());
  assert.match(await commands(),/try-restart pocketpc-relay/);
  assert.equal(await code('previous'),original);assert.equal(await code('current'),original+'// next\n');
  ok(run('relayctl.sh','rollback'));
  assert.equal(await code('current'),original);assert.equal(await code('previous'),original+'// next\n');
  await commands();

  ok(run('relayctl.sh','stop'));
  assert.match(await commands(),/disable --now pocketpc-relay\.service[\s\S]*reload nginx/);
  assert(!existsSync(live));assert(existsSync(config('relay.env')));
  ok(run('relayctl.sh','stop'));
});
