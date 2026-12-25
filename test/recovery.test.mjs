import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { readFile, writeFile, readdir, rm, mkdir, access } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Storage } from '../storage.ts';
import { Vault } from '../vault.ts';
import { readConfig } from '../config.ts';
import { createRecoveryBackup, restoreRecoveryBackup, recoveryEnvironment } from '../workspace-recovery.ts';
import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import { once } from 'node:events';

test('encrypted PC recovery restores only data, verifies locked vault and refuses unsafe or damaged restores',{timeout:60000},async()=>{
  const dir=await fixtureDirectory('pocketpc-recovery-test-');
  const source=join(dir,'original.sqlite'),archive=join(dir,'backup.ppcrecovery'),destination=join(dir,'recovered');
  const pass='fixture backup passphrase only',vaultPass='fixture independent vault passphrase';
  const unreadable='original private data fixture content';
  let store,vault,server;
  try{
    store=new Storage(source,new Map());
    const credential=store.createSession('source-scope',true,'fixture device',true),session=store.createSession('local-scope',false);
    const local=store.owner(session,'local-scope');
    store.insertFile('original-file','shared',{name:'lesson.txt',folder:'PC / fixture',mime:'text/plain; charset=utf-8',bytes:Buffer.from(unreadable)});
    const large=Buffer.alloc(25*1024*1024,65);
    store.insertFile('large-file','shared',{name:'large.txt',folder:'PC / fixture',mime:'text/plain; charset=utf-8',bytes:large});
    store.insertFile('local-only',local,{name:'private-local.txt',folder:'Local',mime:'text/plain; charset=utf-8',bytes:Buffer.from('local-only fixture')});
    store.insertFile('return-file',null,{name:'corrected.txt',folder:'PC / fixture',mime:'text/plain; charset=utf-8',bytes:Buffer.from('corrected fixture')});
    store.db.prepare("INSERT INTO receivers(id,code,expires,owner,fileId,returnId,scope) VALUES(?,?,?,?,?,?,?)")
      .run('receiver','123456',Date.now()+60000,'shared','original-file','return-file','source-scope');
    store.db.prepare('INSERT INTO grants VALUES (?,?,?,?,?)').run('fixture-grant','shared','original-file',Date.now()+60000,'source-scope');
    store.db.prepare("INSERT INTO write_jobs(id,fileId,source,identity,folder,state) VALUES(?,?,?,?,?,'pending')").run('job','original-file','source','identity','folder');
    vault=new Vault(store.db);
    await vault.access('binding',vaultPass,true,()=>true);
    const secret=vault.add('binding',{name:'vault-note.txt',folder:'Private vault',mime:'text/plain',bytes:Buffer.from('vault fixture data')});
    await assert.rejects(createRecoveryBackup(source,archive,pass),/running/);
    await assert.rejects(access(archive));
    vault.close();vault=undefined;store.close();store=undefined;
    const before=await readFile(source);
    const c=await createRecoveryBackup(source,archive,pass);
    assert.deepEqual(c,{files:3,bytes:Buffer.byteLength(unreadable)+large.length+Buffer.byteLength('corrected fixture'),vaultFiles:1,vaultBytes:18,vaultConfigured:true});
    assert.deepEqual(await readFile(source),before);
    const bytes=await readFile(archive);
    for(const value of ['lesson.txt','corrected.txt',unreadable,'vault-note.txt','vault fixture data',credential])assert(!bytes.includes(Buffer.from(value)));
    await assert.rejects(createRecoveryBackup(source,archive,pass),/already exists/);
    await assert.rejects(restoreRecoveryBackup(archive,join(dir,'wrong'), 'wrong backup passphrase'),/passphrase|damaged/);
    await assert.rejects(access(join(dir,'wrong')));
    for(const [name,data] of [['tampered',Buffer.from(bytes)],['truncated',bytes.subarray(0,-8)],['appended',Buffer.concat([bytes,Buffer.from('x')])]]){
      if(name==='tampered')data[data.length-3]^=1;
      const file=join(dir,name+'.ppcrecovery'),target=join(dir,name+'-profile');await writeFile(file,data);
      await assert.rejects(restoreRecoveryBackup(file,target,pass));
      await assert.rejects(access(target));
    }
    assert(!(await readdir(dir)).some(name=>name.startsWith('.pocketpc-recovery-')));
    const existing=join(dir,'existing');await mkdir(existing);await writeFile(join(existing,'keep.txt'),'unchanged');
    await assert.rejects(restoreRecoveryBackup(archive,existing,pass),/already exists/);
    assert.equal(await readFile(join(existing,'keep.txt'),'utf8'),'unchanged');
    assert.deepEqual(await restoreRecoveryBackup(archive,destination,pass),c);
    assert.deepEqual((await readdir(destination)).sort(),['.gitignore','config.json','state.sqlite']);
    assert.equal(await readFile(join(destination,'.gitignore'),'utf8'),'*\n');
    const configPath=join(destination,'config.json'),config=readConfig(configPath);
    assert.equal(config.host,'127.0.0.1');assert.deepEqual(config.directories,[]);assert.equal(config.writeback,false);
    assert.equal(config.workspaceKey.length,32);
    const recovered=join(destination,'state.sqlite');
    store=new Storage(recovered,new Map());
    for(const table of ['sessions','receivers','grants','write_jobs','sync_entries','sync_versions','upload_receipts','resumable_uploads','upload_chunks','audit_events'])
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0,table);
    const files=store.files('shared');
    assert.equal(files.length,3);assert(!files.some(f=>f.id==='original-file'||f.name==='private-local.txt'));
    assert.equal(store.file(files.find(f=>f.name==='lesson.txt').id).bytes.toString(),unreadable);
    assert.deepEqual(store.file(files.find(f=>f.name==='large.txt').id).bytes,large);
    assert.equal(files.find(f=>f.name==='corrected.txt').folder,'Recovered returns');
    vault=new Vault(store.db);assert(!vault.status('new').unlocked);
    await assert.rejects(vault.access('new',pass,false,()=>true),/Incorrect vault passphrase/);
    await vault.access('new',vaultPass,false,()=>true);
    assert.equal(vault.file('new',secret.id).bytes.toString(),'vault fixture data');
    vault.close();vault=undefined;store.close();store=undefined;
    const env=await recoveryEnvironment(destination,{PORT:'123',POCKETPC_SYNC_DIR:'unsafe',pocketpc_cloud_origin:'unsafe',KEEP:'yes'});
    assert.deepEqual(env,{KEEP:'yes',POCKETPC_CONFIG:configPath,POCKETPC_DB:recovered,POCKETPC_AUTH_DB:join(destination,'auth.sqlite')});
    // Actually start the isolated recovered server and verify a new login and exact file download.
    const port=await fixturePort();
    await writeFile(configPath,JSON.stringify({...config,port}));
    Object.assign(process.env,env);
    delete process.env.PORT;
    ({server}=await import('../server.ts?recovery='+port));
    if(!server.listening)await once(server,'listening');
    const origin='http://127.0.0.1:'+port;
    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+credential}})).status,401);
    const login=await fetch(origin+'/api/owner',{method:'POST',headers:{Authorization:'Bearer '+config.workspaceKey}});
    assert.equal(login.status,201);
    const {token}=await login.json(),headers={Authorization:'Bearer '+token};
    const list=await fetch(origin+'/api/files',{headers}).then(r=>r.json());
    const saved=list.find(f=>f.name==='lesson.txt');
    assert(saved);assert.equal(await fetch(origin+'/api/files/'+saved.id,{headers}).then(r=>r.text()),unreadable);
    server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;
    assert.deepEqual(await readFile(source),before);
    await writeFile(configPath,JSON.stringify({...config,directories:[dir],writeback:true}));
    await assert.rejects(recoveryEnvironment(destination),/PC-only/);
  }finally{
    vault?.close();store?.close();
    if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
    if(/^pocketpc-recovery-test-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
  }
});

test('empty recovery archive and independent restoration keys; rejects reordered authenticated records',{timeout:30000},async()=>{
  const dir=await fixtureDirectory('pocketpc-recovery-test-');
  let storage;
  try{
    const source=join(dir,'state.sqlite'),archive=join(dir,'empty.ppcrecovery'),pass='another fixture backup passphrase';
    storage=new Storage(source,new Map());storage.close();storage=undefined;
    assert.deepEqual(await createRecoveryBackup(source,archive,pass),{files:0,bytes:0,vaultFiles:0,vaultBytes:0,vaultConfigured:false});
    const first=join(dir,'first'),second=join(dir,'second');
    await restoreRecoveryBackup(archive,first,pass);await restoreRecoveryBackup(archive,second,pass);
    assert.notEqual(readConfig(join(first,'config.json')).workspaceKey,readConfig(join(second,'config.json')).workspaceKey);
    storage=new Storage(source,new Map());storage.db.prepare('INSERT INTO workspaces VALUES (?,?)').run('shared','shared');
    storage.insertFile('a','shared',{name:'a.txt',folder:'Files',mime:'text/plain',bytes:Buffer.from('a')});
    storage.insertFile('b','shared',{name:'b.txt',folder:'Files',mime:'text/plain',bytes:Buffer.from('b')});
    storage.close();storage=undefined;
    const two=join(dir,'two.ppcrecovery');await createRecoveryBackup(source,two,pass);
    const bytes=await readFile(two),firstEnd=36+bytes.readUInt32BE(32),secondEnd=firstEnd+4+bytes.readUInt32BE(firstEnd);
    const reordered=join(dir,'reordered.ppcrecovery');
    await writeFile(reordered,Buffer.concat([bytes.subarray(0,32),bytes.subarray(firstEnd,secondEnd),bytes.subarray(32,firstEnd),bytes.subarray(secondEnd)]));
    await assert.rejects(restoreRecoveryBackup(reordered,join(dir,'bad-order'),pass),/damaged/);
    await assert.rejects(access(join(dir,'bad-order')));
  }finally{
    storage?.close();
    if(/^pocketpc-recovery-test-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
  }
});

test('recovery archive publication preserves a destination created during backup',{timeout:30000},async t=>{
  const dir=await fixtureDirectory('pocketpc-recovery-test-');
  const source=join(dir,'state.sqlite'),archive=join(dir,'backup.ppcrecovery');
  const storage=new Storage(source,new Map());storage.close();
  const original=Buffer.from('another process created this file');
  const realLink=fsp.link;
  let attempted=false;
  try{
    t.mock.method(fsp,'link',async(from,to)=>{
      if(to===archive){attempted=true;await writeFile(to,original,{flag:'wx'});}
      return realLink(from,to);
    });
    syncBuiltinESMExports();
    await assert.rejects(createRecoveryBackup(source,archive,'conflict fixture passphrase'),/already exists/);
    assert.equal(attempted,true);
    assert.deepEqual(await readFile(archive),original);
    assert.equal((await readdir(dir)).some(name=>name.endsWith('.tmp')),false);
  }finally{
    t.mock.restoreAll();syncBuiltinESMExports();
    if(/^pocketpc-recovery-test-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
  }
});

test('Windows recovery can publish an archive without hard links',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const dir=await fixtureDirectory('pocketpc-recovery-test-');
  const source=join(dir,'state.sqlite'),archive=join(dir,'backup.ppcrecovery'),pass='fallback fixture passphrase';
  const storage=new Storage(source,new Map());storage.close();
  const realLink=fsp.link;
  let attempted=false;
  try{
    t.mock.method(fsp,'link',async(from,to)=>{
      if(to===archive){attempted=true;throw Object.assign(Error('Hard links unavailable'),{code:'ENOTSUP'});}
      return realLink(from,to);
    });
    syncBuiltinESMExports();
    const counts=await createRecoveryBackup(source,archive,pass);
    assert.equal(attempted,true);
    assert.deepEqual(await restoreRecoveryBackup(archive,join(dir,'restored'),pass),counts);
    assert.equal((await readdir(dir)).some(name=>name.endsWith('.tmp')),false);
  }finally{
    t.mock.restoreAll();syncBuiltinESMExports();
    if(/^pocketpc-recovery-test-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
  }
});
