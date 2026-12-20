import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fixtureDirectory } from './fixtures.mjs';
import { copyPackage, installPackage, sourceRoot, packageFiles } from '../scripts/distribution.mjs';
import { readState, stateFile } from '../scripts/install-state.mjs';
import { rollbackRelease, dispatch, inspectInstallation } from '../scripts/installed-launcher.mjs';
import { launchStatus } from '../scripts/launch-guard.mjs';
import { manifestName, makeManifest, verifyPackage } from '../scripts/package-integrity.mjs';
import { createReleaseReceipt,verifyReleaseReceipt } from '../scripts/release-receipt.mjs';

async function cleanup(fixture){
  const rel=relative(resolve(tmpdir()),resolve(fixture));
  if(/^pocketpc-package-[^\\/]+$/.test(rel))await rm(fixture,{recursive:true,force:true});
}
test('distribution verifies packages, atomically upgrades, protects data and rolls back before launch',async()=>{
  const fixture=await fixtureDirectory('pocketpc-package-');
  try{
    const packageDir=join(fixture,'package'),destination=join(fixture,'installed');
    const manifest=await copyPackage(sourceRoot,packageDir);
    assert.equal(manifest.kind,'source');
    const files=await readdir(packageDir,{recursive:true});
    assert(!files.some(name=>name.includes('.pocketpc')||name.includes('node_modules')||name.endsWith('.sqlite')));
    assert(packageFiles.includes('public/manifest.webmanifest'));
    assert(packageFiles.includes('docs/alpha-testing.md'));
    for (const legal of ['LICENSE','NOTICE']) {
      assert(packageFiles.includes(legal));
      assert(manifest.files.some(entry=>entry.path===legal));
      assert.equal(await readFile(join(packageDir,legal),'utf8'),await readFile(join(sourceRoot,legal),'utf8'));
    }
    for(const internal of ['AGENTS.md','docs/project-state.md','docs/product-requirements.md','docs/alpha-readiness.md','docs/development.md','docs/security.md','SECURITY-ROADMAP.md']){
      assert(!packageFiles.includes(internal),'internal file excluded: '+internal);
      assert(!manifest.files.some(entry=>entry.path===internal),'internal file not manifested: '+internal);
      assert(!files.some(name=>name.replaceAll('\\','/')===internal),'internal file not copied: '+internal);
    }
    await verifyPackage(packageDir,packageFiles);
    await assert.rejects(copyPackage(sourceRoot,packageDir));
    const readme=join(packageDir,'README.md'),before=await readFile(readme);
    await writeFile(readme,'modified');await assert.rejects(verifyPackage(packageDir,packageFiles),/integrity/);
    await assert.rejects(installPackage(packageDir,destination,async()=>{}),/integrity/);
    assert.equal(await readState(destination),null);
    await writeFile(readme,before);
    const first=await installPackage(packageDir,destination,async (release,options)=>{
      assert.equal(options.portable,false);
      assert.equal(JSON.parse(await readFile(join(release,'package.json'),'utf8')).name,'pocketpc');
    });
    const data=join(destination,'data','config.json');await writeFile(data,'fixture-private-data');
    const launch=join(destination,'PocketPC.cmd'),stable=await readFile(launch,'utf8'),initial=await readState(destination);
    assert.equal(join(destination,'releases',initial.active),first);
    assert.match(stable,/installed-launcher\.mjs/);
    await assert.rejects(installPackage(packageDir,destination,async()=>{throw Error('dependency failure')}));
    assert.deepEqual(await readState(destination),initial);
    assert.equal(await readFile(launch,'utf8'),stable);
    const second=await installPackage(packageDir,destination,async()=>{});
    assert.notEqual(first,second);assert.equal(await readFile(data,'utf8'),'fixture-private-data');
    const upgraded=await readState(destination);
    assert.equal(upgraded.previous,initial.active);assert.equal(await readFile(launch,'utf8'),stable);
    assert.equal(await rollbackRelease(destination),first);
    assert.deepEqual(await readState(destination),initial);
    const third=await installPackage(packageDir,destination,async()=>{});
    const calls=[];
    assert.equal(await dispatch(destination,'start',(...args)=>{calls.push(args);return 0}),0);
    assert.equal(calls[0][1][0],'server.ts');assert.equal(calls[0][2],third);
    assert.equal(calls[0][3].POCKETPC_CONFIG,data);
    assert.equal(calls[0][3].POCKETPC_DB,join(destination,'data','state.sqlite'));
    await assert.rejects(rollbackRelease(destination),/already been launched/);
    assert.equal(await readFile(data,'utf8'),'fixture-private-data');
    const active=await readState(destination);
    const database=join(destination,'data','state.sqlite'),db=new DatabaseSync(database);
    db.exec('CREATE TABLE runtime_lock(id INTEGER PRIMARY KEY,pid INTEGER,nonce TEXT)');db.prepare('INSERT INTO runtime_lock VALUES(1,?,?)').run(process.pid,'fixture');db.close();
    await assert.rejects(installPackage(packageDir,destination,async()=>{}),/PocketPC is running/);
    assert.deepEqual(await readState(destination),active);
    await rm(database);
    const foreign=join(fixture,'foreign');await mkdir(foreign);await writeFile(join(foreign,'PocketPC.cmd'),'unrelated');
    await assert.rejects(installPackage(packageDir,foreign,async()=>{}),/unrelated launcher/);
    assert.equal(await readFile(join(foreign,'PocketPC.cmd'),'utf8'),'unrelated');
    const foreignScript=join(fixture,'foreign-script');await mkdir(foreignScript);await writeFile(join(foreignScript,'installed-launcher.mjs'),'unrelated');
    await assert.rejects(installPackage(packageDir,foreignScript,async()=>{}),/incompatible/);
  }finally{await cleanup(fixture)}
});
test('installer serializes concurrent upgrades and safely migrates a legacy launcher',async()=>{
  const fixture=await fixtureDirectory('pocketpc-package-');
  try{
    const source=join(fixture,'package'),destination=join(fixture,'legacy');await copyPackage(sourceRoot,source);
    await mkdir(destination);await mkdir(join(destination,'releases'));await mkdir(join(destination,'data'));
    const old='pocketpc-0.1.0-0123456789ab';
    await copyPackage(source,join(destination,'releases',old));await writeFile(join(destination,'data','config.json'),'old private data');
    for(const name of ['PocketPC.cmd','Setup PocketPC.cmd','PocketPC tools.cmd'])await writeFile(join(destination,name),'@echo off\r\nrem PocketPC generated launcher\r\ncall "%~dp0releases\\'+old+'\\'+name+'"\r\n');
    let entered,release;const ready=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
    const pending=installPackage(source,destination,async()=>{entered();await gate});
    await ready;
    await assert.rejects(installPackage(source,destination,async()=>{}),/holds the lock/);
    release();await pending;
    const state=await readState(destination);assert.equal(state.previous,old);
    assert.equal(await readFile(join(destination,'data','config.json'),'utf8'),'old private data');
    await rollbackRelease(destination);
    assert.equal((await readState(destination)).active,old);
    assert.match(await readFile(join(destination,'PocketPC.cmd'),'utf8'),/installed-launcher/);
  }finally{await cleanup(fixture)}
});
test('portable manifest includes only declared runtime/dependencies and dispatcher prefers bundled runtime',async()=>{
  const fixture=await fixtureDirectory('pocketpc-package-');
  try{
    const source=join(fixture,'package'),destination=join(fixture,'installed');await copyPackage(sourceRoot,source);
    await mkdir(join(source,'runtime'));await writeFile(join(source,'runtime','node.exe'),'fixture runtime, never executed');
    await writeFile(join(source,'runtime','LICENSE'),'fixture license');
    await mkdir(join(source,'node_modules','@test','fixture'),{recursive:true});
    await writeFile(join(source,'node_modules','@test','fixture','index.js'),'fixture module');
    const manifest=await makeManifest(source,[...packageFiles,'runtime/node.exe','runtime/LICENSE','node_modules/@test/fixture/index.js'],'portable');
    await writeFile(join(source,manifestName),JSON.stringify(manifest,null,2)+'\n');
    await verifyPackage(source,packageFiles);
    const release=await installPackage(source,destination,async (dir,options)=>{
      assert.equal(options.portable,true);
      assert.equal(await readFile(join(dir,'node_modules','@test','fixture','index.js'),'utf8'),'fixture module');
    });
    assert.equal(await readFile(join(destination,'runtime','node.exe'),'utf8'),'fixture runtime, never executed');
    await writeFile(join(destination,'data','config.json'),'fixture');
    await dispatch(destination,'start',(executable,args)=>{
      assert.equal(executable,join(release,'runtime','node.exe'));assert.deepEqual(args,['server.ts']);return 0;
    });
    const malicious={...manifest,files:[...manifest.files,{path:'../private.txt',size:1,sha256:'a'.repeat(64)}]};
    await writeFile(join(source,manifestName),JSON.stringify(malicious));
    await assert.rejects(verifyPackage(source,packageFiles),/invalid package manifest entry/i);
  }finally{await cleanup(fixture)}
});
test('recognized v1 launcher upgrade, launch guard, read-only status and verified rollback',{timeout:30000},async()=>{
  const fixture=await fixtureDirectory('pocketpc-package-');
  try{
    const source=join(fixture,'package'),destination=join(fixture,'installed');
    await copyPackage(sourceRoot,source);
    const first=await installPackage(source,destination,async()=>{});
    const initial=await readState(destination),config=join(destination,'data','config.json');
    await writeFile(config,'fixture private configuration');
    // Reproduce the exact previous shipped launcher at the stable install root.
    const v1=await readFile(join(source,'test','legacy-installed-launcher-v1.txt'),'utf8');
    await writeFile(join(destination,'installed-launcher.mjs'),v1);
    await rm(join(destination,'launch-guard.mjs'));
    await rm(join(destination,'Recovery PocketPC.cmd'));
    await rm(join(destination,'PocketPC status.cmd'));
    // A same-marker modified script must not be treated as a recognized upgrade.
    await writeFile(join(destination,'installed-launcher.mjs'),v1+'\n// fixture unexpected modification\n');
    await assert.rejects(installPackage(source,destination,async()=>{}),/incompatible/);
    assert.deepEqual(await readState(destination),initial);
    await writeFile(join(destination,'installed-launcher.mjs'),v1);
    await assert.rejects(installPackage(source,destination,async()=>{throw Error('staging failed')}),/staging failed/);
    assert.equal(await readFile(join(destination,'installed-launcher.mjs'),'utf8'),v1);
    const second=await installPackage(source,destination,async()=>{});
    assert.equal(await readFile(config,'utf8'),'fixture private configuration');
    assert.notEqual(await readFile(join(destination,'installed-launcher.mjs'),'utf8'),v1);
    assert.match(await readFile(join(destination,'Recovery PocketPC.cmd'),'utf8'),/installed-launcher\.mjs" recovery/);
    assert.match(await readFile(join(destination,'PocketPC status.cmd'),'utf8'),/installed-launcher\.mjs" status/);
    assert.equal((await inspectInstallation(destination)).rollbackAvailable,true);
    assert.equal(await dispatch(destination,'status'),0);
    assert.equal(await dispatch(destination,'tools',()=>{throw Error('cancel must not invoke a script')},async()=>null),0);
    assert.equal((await inspectInstallation(destination)).rollbackAvailable,true);
    let entered,release;
    const ready=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
    const running=dispatch(destination,'tools',async(exe,args,cwd,env)=>{
      assert.equal(args[0],'connection-check.ts');assert.equal(cwd,second);
      assert.equal(env.POCKETPC_DB,join(destination,'data','state.sqlite'));
      entered();await gate;return 0;
    },async()=>['connection-check.ts']);
    await ready;
    assert.equal((await launchStatus(destination)).running,1);
    await assert.rejects(installPackage(source,destination,async()=>{}),/running, starting/);
    await assert.rejects(rollbackRelease(destination),/running, starting/);
    release();assert.equal(await running,0);
    assert.equal((await launchStatus(destination)).running,0);
    assert.equal((await inspectInstallation(destination)).rollbackAvailable,true);
    const unknown=join(destination,'launches','f'.repeat(32)+'.json');
    await writeFile(unknown,JSON.stringify({format:1,pid:0,release:(await readState(destination)).active}));
    assert.equal((await launchStatus(destination)).unknown,1);
    await assert.rejects(installPackage(source,destination,async()=>{}),/unrecognized launch record/);
    await rm(unknown);
    // Refuse a corrupt release at launch; do not mark it started and prevent rollback.
    const app=join(second,'public','app.js'),appBefore=await readFile(app);
    await writeFile(app,'unexpected file');
    await assert.rejects(dispatch(destination,'start',()=>0),/integrity/);
    assert.equal((await inspectInstallation(destination)).active.integrity,'invalid');
    assert.equal((await inspectInstallation(destination)).rollbackAvailable,true);
    assert.equal(await rollbackRelease(destination),first);
    await writeFile(app,appBefore);
    const third=await installPackage(source,destination,async()=>{});
    const previousEnv={...process.env};
    try{
      Object.assign(process.env,{PORT:'1234',POCKETPC_WORKSPACE_KEY:'unwanted',POCKETPC_SYNC_DIR:'unwanted',POCKETPC_HOST:'unwanted',POCKETPC_CLOUD_ORIGIN:'https://fixture.example'});
      assert.equal(await dispatch(destination,'recovery',(exe,args,cwd,env)=>{
        assert.deepEqual(args,['recovery.ts']);assert.equal(cwd,third);
        assert.equal(env.POCKETPC_DB,join(destination,'data','state.sqlite'));
        for(const name of ['PORT','POCKETPC_WORKSPACE_KEY','POCKETPC_SYNC_DIR','POCKETPC_HOST'])assert.equal(env[name],undefined,name);
        assert.equal(env.POCKETPC_CLOUD_ORIGIN,'https://fixture.example');
        return 0;
      }),0);
    }finally{
      for(const name of ['PORT','POCKETPC_WORKSPACE_KEY','POCKETPC_SYNC_DIR','POCKETPC_HOST','POCKETPC_CLOUD_ORIGIN']){
        if(previousEnv[name]===undefined)delete process.env[name];else process.env[name]=previousEnv[name];
      }
    }
    assert.equal((await inspectInstallation(destination)).rollbackAvailable,false);
    assert.equal(await readFile(config,'utf8'),'fixture private configuration');
  }finally{await cleanup(fixture);}
});
test('build receipts bind artifact names, bytes and CI build identity without including local paths',async()=>{
  const fixture=await fixtureDirectory('pocketpc-package-');
  try{
    const windows=join(fixture,'windows'),android=join(fixture,'android');
    await mkdir(windows);await mkdir(android);
    const standard=join(windows,'PocketPC-Windows-0.1.0-a1b2c3.zip'),portable=join(windows,'PocketPC-Windows-Portable-0.1.0-123abc.zip');
    const installer=join(windows,'PocketPC-Setup-0.1.0.exe');
    await writeFile(standard,'standard fixture');await writeFile(portable,'portable fixture');await writeFile(installer,'installer fixture');
    const identity={packageVersion:'0.1.0',sourceCommit:'a'.repeat(40),workflowRun:'1234',workflowAttempt:'1'};
    await assert.rejects(createReleaseReceipt('windows',windows,[portable,standard],identity),/require the installer/);
    const receipt=await createReleaseReceipt('windows',windows,[portable,standard,installer],identity);
    assert.equal(receipt.artifacts.length,3);
    assert.deepEqual(await verifyReleaseReceipt(windows,identity),receipt);
    for(const [field,value] of [['sourceCommit','b'.repeat(40)],['workflowRun','1235'],['workflowAttempt','2'],['packageVersion','0.2.0']])
      await assert.rejects(verifyReleaseReceipt(windows,{...identity,[field]:value}),new RegExp('expected '+field));
    assert.deepEqual(await verifyReleaseReceipt(windows),receipt);
    const command=[join(sourceRoot,'scripts','release-receipt.mjs'),'verify',windows,'--version',identity.packageVersion,'--commit',identity.sourceCommit,'--run',identity.workflowRun,'--attempt',identity.workflowAttempt];
    const cli=spawnSync(process.execPath,command,{encoding:'utf8',windowsHide:true});
    assert.equal(cli.status,0,cli.stderr);
    assert.match(cli.stdout,/Expected CI identity matched/);
    const wrong=spawnSync(process.execPath,[...command.slice(0,-1),'2'],{encoding:'utf8',windowsHide:true});
    assert.notEqual(wrong.status,0);
    assert.match(wrong.stderr,/expected workflowAttempt/);
    assert.equal(receipt.sourceCommit,identity.sourceCommit);
    assert(!JSON.stringify(receipt).includes(fixture));
    await assert.rejects(createReleaseReceipt('windows',windows,[standard,portable,installer],identity),/exist/i);
    await writeFile(standard,'different bytes');await assert.rejects(verifyReleaseReceipt(windows),/checksum mismatch/);
    await writeFile(standard,'standard fixture');
    await writeFile(join(windows,'SHA256SUMS.txt'),'modified');
    await assert.rejects(verifyReleaseReceipt(windows),/checksum list/i);
    const apk=join(android,'PocketPC-Android-debug.apk');await writeFile(apk,'fixture APK');
    await assert.rejects(createReleaseReceipt('android',android,[standard],identity),/receipt directory/);
    await assert.rejects(createReleaseReceipt('android',android,[apk,apk],identity),/duplicate/i);
    const a=await createReleaseReceipt('android',android,[apk],identity);
    assert.deepEqual(await verifyReleaseReceipt(android),a);
    a.artifacts[0].path='../private.apk';await writeFile(join(android,'BUILD-INFO.json'),JSON.stringify(a));
    await assert.rejects(verifyReleaseReceipt(android),/expected/i);
  }finally{await cleanup(fixture);}
});
