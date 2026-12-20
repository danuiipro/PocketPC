import { validateCertificate } from '../network-policy.ts';
import { probeConnection } from '../connection-probe.ts';
import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rm, readFile, access, rename, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { request as httpsRequest } from 'node:https';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AuthStore, otp, base32, matchingStep } from '../auth.ts';

const secret = Buffer.from('12345678901234567890');
async function interactive(script, prompts, args = []) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../'+script, import.meta.url)), ...args], { env: process.env, stdio:['pipe','pipe','pipe'], windowsHide:true });
  let output='', errors='', index=0;
  child.stdout.on('data', chunk => {
    output += chunk.toString();
    if (index < prompts.length && output.includes(prompts[index][0])) {
      const value = prompts[index++][1];
      child.stdin.write((typeof value === 'function' ? value(output) : value)+'\n');
    }
  });
  child.stderr.on('data',chunk=>{errors+=chunk.toString()});
  const status=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(new Error('Interactive setup timed out'));},10000);
    child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);resolve(code)});
  });
  assert.equal(status,0,errors);assert.equal(index,prompts.length);
  return output;
}
test('RFC 6238 SHA-1 vectors and persistent replay/lockout protection', async () => {
  for (const [seconds, expected] of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']])
    assert.equal(otp(secret, Math.floor(seconds / 30), 8), expected);
  assert.equal(base32(Buffer.from('foobar')), 'MZXW6YTBOI');
  const directory = await fixtureDirectory('pocketpc-auth-unit-');
  const file = join(directory, 'auth.sqlite');
  let auth;
  try {
    const now = 1234567890000;
    const step = Math.floor(now / 30000);
    const codes = AuthStore.provision(file, secret, step - 1);
    assert.equal(codes.length, 8);
    auth = new AuthStore(file);
    const code = otp(secret, step);
    assert.equal(matchingStep(secret, code, now), step);
    assert.equal(auth.verify(code, now), 'ok');
    auth.close(); auth = new AuthStore(file);
    assert.equal(auth.verify(code, now), 'invalid');
    assert.equal(auth.verify(codes[0], now), 'ok');
    auth.close(); auth = new AuthStore(file);
    assert.equal(auth.verify(codes[0], now), 'invalid');
    for (let i=0;i<4;i++) assert.equal(auth.verify('invalid', now), 'invalid');
    auth.close(); auth = new AuthStore(file);
    assert.equal(auth.verify(codes[1], now), 'locked');
    assert.equal(auth.verify(codes[1], now + 60001), 'ok');
    assert.equal(auth.verify(codes[1], now + 60001), 'invalid');
  } finally {
    auth?.close();
    const cleanup = relative(resolve(tmpdir()), resolve(directory));
    if (/^pocketpc-auth-unit-[^\\/]+$/.test(cleanup)) await rm(directory, { recursive: true, force: true });
  }
});

test('authenticator re-login over validated HTTPS, legacy scope invalidation and restart recovery', async t => {
  const openssl = process.env.POCKETPC_OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe' : 'openssl');
  if (process.platform === 'win32') { try { await access(openssl); } catch { return t.skip('OpenSSL executable unavailable'); } }
  const directory = await fixtureDirectory('pocketpc-auth-api-');
  const cert = join(directory, 'certificate.pem'), privateKey = join(directory, 'key.pem');
  const database = join(directory, 'state.sqlite'), authfile = join(directory, 'auth.sqlite');
  const key = 'auth_test_workspace_key_123456789';
  const port=await fixturePort();
  Object.assign(process.env, {
    POCKETPC_DB: database, POCKETPC_AUTH_DB: authfile, POCKETPC_CONFIG: join(directory,'unused.json'),
    PORT: String(port), POCKETPC_HOST: '127.0.0.1', POCKETPC_WORKSPACE_KEY: key,
    POCKETPC_SYNC_DIR: '', POCKETPC_SYNC_DIRS: '', POCKETPC_READONLY_DIRS: '', POCKETPC_WRITEBACK: '0', POCKETPC_RECURSIVE: '0', POCKETPC_DEVICE_APPROVAL:'0',
    POCKETPC_LIVE_BROWSE:'0',
  });
  for (const name of ['POCKETPC_TLS_CERT','POCKETPC_TLS_KEY','POCKETPC_TLS_NAME']) delete process.env[name];
  let server, version = 0;
  async function start() {
    ({ server } = await import('../server.ts?auth=' + ++version));
    if (!server.listening) await once(server,'listening');
  }
  async function stop() {
    if (!server) return;
    await new Promise(resolve => server.close(resolve)); server = undefined;
  }
  try {
    const generated = spawnSync(openssl, ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',privateKey,'-out',cert], { encoding:'utf8', windowsHide:true });
    if (generated.error?.code === 'ENOENT') return t.skip('OpenSSL executable unavailable');
    assert.equal(generated.status, 0, generated.stderr);
    const certBytes=await readFile(cert),keyBytes=await readFile(privateKey);
    assert(validateCertificate(certBytes,keyBytes,'localhost').expires>Date.now());
    assert.throws(()=>validateCertificate(certBytes,keyBytes,'wrong.example'),/does not match/);
    assert.throws(()=>validateCertificate(certBytes,keyBytes,'localhost',Date.now()+3*86400000),/not currently valid/);

    await start();
    const legacy = await (await fetch('http://127.0.0.1:' + port + '/api/owner', { method:'POST', headers:{ Authorization:'Bearer '+key, Connection:'close' } })).json();
    await stop();
    const step = Math.floor(Date.now()/30000);
    const recovery = AuthStore.provision(authfile, secret, step - 1);
    await writeFile(process.env.POCKETPC_CONFIG, JSON.stringify({ host:'127.0.0.1',port,workspaceKey:key,directories:[],writeback:false }));
    await interactive('network-setup.ts',[
      ['Choose local interface number', output => output.match(/(\d+)\. 127\.0\.0\.1/)[1]],
      ['Hostname or IPv4 address', '127.0.0.1'],
      ['Certificate PEM path',cert],['Private key PEM path',privateKey],['HTTPS port',String(port)],['Save this HTTPS configuration','y'],
    ]);
    const networkConfig=JSON.parse(await readFile(process.env.POCKETPC_CONFIG,'utf8'));
    assert.equal(networkConfig.tlsCert,cert);
    assert.equal(networkConfig.tlsName,'127.0.0.1');
    await start();
    const ca = await readFile(cert);
    const probe=await probeConnection('https://127.0.0.1:'+port,ca);
    assert.equal(probe.reachable,true);assert.equal(probe.encrypted,true);assert.equal(probe.authRequired,true);
    await assert.rejects(probeConnection('https://127.0.0.1:'+port),/certificate|self.signed/i);
    const probeCli=await new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[fileURLToPath(new URL('../connection-check.ts',import.meta.url)),'--probe'],{
        env:{...process.env,POCKETPC_PROBE_CA:cert},windowsHide:true,stdio:['ignore','pipe','pipe']});
      let output='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>output+=chunk);
      child.on('error',reject);child.on('close',code=>resolve({code,output}));
    });
    assert.equal(probeCli.code,0,probeCli.output);assert.match(probeCli.output,/Live endpoint check: reachable/);

    const request = (path, credential, method='GET', code, expected=200, origin) => new Promise((resolve,reject) => {
      const req = httpsRequest({ hostname:'127.0.0.1', port, path:'/api/'+path, method, ca, headers:{
        Connection:'close', ...(credential ? { Authorization:'Bearer '+credential } : {}), ...(code ? {'X-PocketPC-Code':code} : {}), ...(origin?{Origin:origin}:{}),
      }}, res => {
        const chunks=[]; res.on('data', chunk=>chunks.push(chunk)); res.on('end',()=>{
          try { assert.equal(res.statusCode,expected,path); const raw=Buffer.concat(chunks).toString(); resolve(JSON.parse(raw)); } catch(e){reject(e);}
        });
      });
      req.on('error',reject); req.end();
    });
    assert.equal((await request('config')).authenticator,true);
    await request('files', legacy.token, 'GET', undefined, 401);
    await request('owner', key, 'POST', undefined, 401);
    const current = otp(secret, Math.floor(Date.now()/30000));
    const auth = await request('owner',key,'POST',current,201,'https://127.0.0.1:'+port);
    await request('files',auth.token);
    await request('owner',key,'POST',current,401);
    await request('owner',auth.token,'DELETE');
    await request('files',auth.token,'GET',undefined,401);
    const again = await request('owner',key,'POST',recovery[0],201);
    await request('files',again.token);
    await stop();
    await start();
    await request('files',again.token);
    await request('owner',key,'POST',recovery[0],401);
    const afterRestart = await request('owner',key,'POST',recovery[1],201);
    await request('files',afterRestart.token);
    await stop();
    // Enabling or rotating authentication must invalidate previous sessions.
    AuthStore.provision(authfile,secret,Math.floor(Date.now()/30000));
    await start();
    await request('files',afterRestart.token,'GET',undefined,401);
    await stop();
    await rename(authfile, authfile+'.backup');
    await assert.rejects(start(), /Authenticator database is missing/);
    await rename(authfile+'.backup', authfile);
    process.env.POCKETPC_TLS_CERT=''; process.env.POCKETPC_TLS_KEY=''; process.env.POCKETPC_TLS_NAME='';
    process.env.POCKETPC_HOST = '192.168.1.55';
    await assert.rejects(start(), /trusted HTTPS/);
  } finally {
    await stop();
    const cleanup=relative(resolve(tmpdir()),resolve(directory));
    if(/^pocketpc-auth-api-[^\\/]+$/.test(cleanup)) await rm(directory,{recursive:true,force:true});
  }
});

test('local authenticator enrollment confirms the phone code and produces recovery codes', async () => {
  const directory=await fixtureDirectory('pocketpc-auth-setup-');
  Object.assign(process.env,{POCKETPC_DB:join(directory,'state.sqlite'),POCKETPC_AUTH_DB:join(directory,'auth.sqlite'),POCKETPC_CONFIG:join(directory,'unused.json'),
    POCKETPC_WORKSPACE_KEY:'auth_setup_fixture_workspace_key_123456'});
  let auth;
  try {
    const output=await interactive('auth-setup.ts', [['Enter the current six-digit code', output=>{
      const encoded=output.match(/\r?\n([A-Z2-7]{32})\r?\n/)[1];
      const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      let bits=0,value=0;const bytes=[];
      for(const char of encoded){value=(value<<5)|alphabet.indexOf(char);bits+=5;if(bits>=8)bytes.push((value>>>(bits-=8))&255)}
      return otp(Buffer.from(bytes),Math.floor(Date.now()/30000));
    }]], ['enroll']);
    const codes=output.split(/\r?\n/).filter(line=>/^[A-Za-z0-9_-]{22}$/.test(line));
    assert.equal(codes.length,8);
    auth=new AuthStore(process.env.POCKETPC_AUTH_DB);
    assert.equal(auth.verify(codes[0]),'ok');
    assert.equal(auth.verify(codes[0]),'invalid');
  } finally {
    auth?.close();
    const cleanup=relative(resolve(tmpdir()),resolve(directory));
    if(/^pocketpc-auth-setup-[^\\/]+$/.test(cleanup))await rm(directory,{recursive:true,force:true});
  }
});
