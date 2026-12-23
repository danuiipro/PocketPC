// Every install, shortcut and uninstall here is redirected into a temporary
// directory. The real Start menu is never passed to the code under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile,mkdir,readFile,readdir,rm,unlink,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname,join,relative,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fixtureDirectory } from './fixtures.mjs';
import { copyPackage,installPackage,installOptions,sourceRoot,packageFiles } from '../scripts/distribution.mjs';
import { readState } from '../scripts/install-state.mjs';
import { manifestName,makeManifest } from '../scripts/package-integrity.mjs';
import { dispatch,rollbackRelease } from '../scripts/installed-launcher.mjs';
import { registerLaunch } from '../scripts/launch-guard.mjs';
import { startMenuEntries,shortcuts } from '../scripts/start-menu.mjs';
import { uninstall,run } from '../scripts/uninstall.mjs';

const options={skip:process.platform!=='win32'?'Windows only':false,timeout:240000};
const none=async()=>{};
async function cleanup(fixture){
  const rel=relative(resolve(tmpdir()),resolve(fixture));
  if(/^pocketpc-uninstall-test-[^\\/]+$/.test(rel))await rm(fixture,{recursive:true,force:true});
}
async function prepare(){
  const fixture=await fixtureDirectory('pocketpc-uninstall-test-');
  const source=join(fixture,'package');await copyPackage(sourceRoot,source);
  return {fixture,source};
}
async function sample(path,text='sample data'){await mkdir(dirname(path),{recursive:true});await writeFile(path,text);return path;}
async function setup(root,directories){
  await sample(join(root,'data','config.json'),JSON.stringify({directories}));
  const db=new DatabaseSync(join(root,'data','state.sqlite'));db.exec('CREATE TABLE sample(value TEXT)');db.close();
  await sample(join(root,'data','auth.sqlite'),'sample auth');
}
const installed=['releases','runtime','launches','active-release.json','start-menu.json','installed-launcher.mjs','uninstall.mjs','PocketPC.cmd','Uninstall PocketPC.cmd'];
const assertRemoved=root=>{for(const name of installed)assert(!existsSync(join(root,name)),'left behind: '+name)};

test('the real Start menu is chosen only for the default installation',()=>{
  const env={LOCALAPPDATA:'C:\\fixture\\local',APPDATA:'C:\\fixture\\roaming'};
  assert.deepEqual(installOptions([],env),{destination:join(env.LOCALAPPDATA,'PocketPC'),startMenu:join(env.APPDATA,'Microsoft','Windows','Start Menu','Programs')});
  assert.deepEqual(installOptions(['--destination','D:\\x'],env),{destination:'D:\\x'});
  assert.deepEqual(installOptions(['--destination','D:\\x','--start-menu','D:\\menu'],env),{destination:'D:\\x',startMenu:'D:\\menu'});
  for(const bad of [['--destination'],['--other','x'],['--destination','a','--destination','b']])assert.throws(()=>installOptions(bad,env),/Usage/);
});

test('Start menu entries, upgrade, rollback, uninstall keeping data and reinstall',options,async()=>{
  const {fixture,source}=await prepare();
  try{
    // Names outside the ANSI code page must work.
    const home=join(fixture,'user \u30e6\u30fc\u30b6\u30fc & (test)'),root=join(home,'PocketPC'),programs=join(home,'Programs'),folder=join(programs,'PocketPC');
    const approved=join(fixture,'approved'),document=await sample(join(approved,'document.txt'));
    await sample(join(programs,'Other app.lnk'),'unrelated');
    await installPackage(source,root,none,{startMenu:programs});
    const links=startMenuEntries.map(([name])=>join(folder,name+'.lnk'));
    assert.deepEqual((await readdir(folder)).sort(),links.map(link=>link.slice(folder.length+1)).sort());
    assert.deepEqual(shortcuts({read:links}).map(path=>path.toLowerCase()),startMenuEntries.map(([,file])=>join(root,file).toLowerCase()));
    // LinkFlags: shortcuts must not request administrator elevation.
    for(const link of links)assert.equal((await readFile(link)).readUInt32LE(20)&0x2000,0);
    await setup(root,[approved]);
    const config=await readFile(join(root,'data','config.json'),'utf8');
    await installPackage(source,root,none,{startMenu:programs});
    await rollbackRelease(root);
    assert.equal((await readdir(folder)).length,startMenuEntries.length);
    const added=await sample(join(root,'releases',(await readState(root)).active,'my notes.txt'));
    const loose=await sample(join(root,'my file.txt'));
    const result=await uninstall(root);
    assert.equal(result.data,join(root,'data'));
    assert(result.kept.length>0);
    assert(!existsSync(folder));assert.equal(await readFile(join(programs,'Other app.lnk'),'utf8'),'unrelated');
    for(const path of [added,loose,document])assert.equal(await readFile(path,'utf8'),'sample data');
    assert.equal(await readFile(join(root,'data','config.json'),'utf8'),config);
    assert(existsSync(join(root,'data','state.sqlite'))&&existsSync(join(root,'data','auth.sqlite')));
    for(const name of installed.filter(name=>name!=='releases'))assert(!existsSync(join(root,name)),name);
    await installPackage(source,root,none,{startMenu:programs});
    assert.equal(await readFile(join(root,'data','config.json'),'utf8'),config);
  }finally{await cleanup(fixture)}
});

test('unrelated shortcuts are neither replaced nor removed',options,async()=>{
  const {fixture,source}=await prepare();
  try{
    const programs=join(fixture,'Programs'),first=join(fixture,'first'),second=join(fixture,'second');
    await installPackage(source,first,none,{startMenu:programs});
    const link=join(programs,'PocketPC','PocketPC.lnk'),before=await readFile(link);
    const warnings=[],warn=console.warn;console.warn=text=>warnings.push(text);
    try{await installPackage(source,second,none,{startMenu:programs})}finally{console.warn=warn}
    assert.match(warnings.join(),/installed, but Start menu entries were not created.*unrelated shortcut/);
    assert.deepEqual(await readFile(link),before);
    await uninstall(second);
    assert.deepEqual(await readFile(link),before);
    await installPackage(source,join(fixture,'quiet'),none);
    assert(!existsSync(join(fixture,'quiet','start-menu.json')));
  }finally{await cleanup(fixture)}
});

test('uninstall refuses unsafe states and can be repeated after a failure',options,async()=>{
  const {fixture,source}=await prepare();
  try{
    const stranger=join(fixture,'stranger'),note=await sample(join(stranger,'releases','note.txt'));
    await assert.rejects(uninstall(stranger,{deleteData:true}),/not a PocketPC installation/);
    assert.equal(await readFile(note,'utf8'),'sample data');
    const root=join(fixture,'installed');
    await installPackage(source,root,none);await setup(root,[]);
    const state=await readState(root);
    const release=await registerLaunch(root,state.active);
    await assert.rejects(uninstall(root),/running, starting/);await release();
    let db=new DatabaseSync(join(root,'data','state.sqlite'));
    db.exec('CREATE TABLE runtime_lock(id INTEGER PRIMARY KEY,pid INTEGER)');db.prepare('INSERT INTO runtime_lock VALUES(1,?)').run(process.pid);db.close();
    await assert.rejects(uninstall(root),/PocketPC is running/);
    db=new DatabaseSync(join(root,'data','state.sqlite'));db.exec('DELETE FROM runtime_lock');db.close();
    const config=join(root,'data','config.json');await writeFile(config,'damaged');
    await assert.rejects(uninstall(root,{deleteData:true}),/could not be read/);
    assert.deepEqual(await readState(root),state);
    const locked=async path=>{if(path.endsWith('server.ts'))throw Object.assign(Error('file is locked'),{code:'EPERM'});await unlink(path)};
    await assert.rejects(uninstall(root,{remove:locked}),/file is locked/);
    assert(existsSync(join(root,'Uninstall PocketPC.cmd'))&&existsSync(join(root,'uninstall.mjs')));
    assert(!existsSync(join(root,'install.lock')));
    await installPackage(source,root,none);
    await uninstall(root);
    assert.equal(await readFile(config,'utf8'),'damaged');
    for(const name of ['PocketPC.cmd','uninstall.mjs','active-release.json'])assert(!existsSync(join(root,name)),name);
  }finally{await cleanup(fixture)}
});

test('data is deleted only on request and approved folders survive it',options,async()=>{
  const {fixture,source}=await prepare();
  try{
    const root=join(fixture,'installed'),inside=join(root,'data','shared'),outside=join(fixture,'approved');
    await installPackage(source,root,none);
    const files=[await sample(join(inside,'config.json')),await sample(join(root,'my share','state.sqlite')),await sample(join(outside,'config.json'))];
    await setup(root,[inside,join(root,'my share'),outside]);
    const answer=async(lines)=>{
      const input=new PassThrough(),output=[];input.end(lines.join('\n')+'\n');
      assert.equal(await run([root],{input,output:text=>output.push(text)}),0);
      return output.join('\n');
    };
    assert.match(await answer(['n']),/Nothing was removed/);
    assert(existsSync(join(root,'PocketPC.cmd')));
    assert.match(await answer(['y','DELETE DATA']),/Some items remain/);
    for(const name of ['config.json','state.sqlite','auth.sqlite'])assert(!existsSync(join(root,'data',name)),name);
    for(const path of files)assert.equal(await readFile(path,'utf8'),'sample data');
    const second=join(fixture,'second');
    await installPackage(source,second,none);await setup(second,[outside]);
    await uninstall(second,{deleteData:true});
    assert(!existsSync(second));
  }finally{await cleanup(fixture)}
});

test('the installed Uninstall command removes itself and its bundled runtime',options,async()=>{
  const {fixture,source}=await prepare();
  try{
    await mkdir(join(source,'runtime'));await copyFile(process.execPath,join(source,'runtime','node.exe'));
    await sample(join(source,'runtime','LICENSE'));
    await sample(join(source,'node_modules','fixture','index.js'));
    const manifest=await makeManifest(source,[...packageFiles,'runtime/node.exe','runtime/LICENSE','node_modules/fixture/index.js'],'portable');
    await writeFile(join(source,manifestName),JSON.stringify(manifest,null,2)+'\n');
    const root=join(fixture,'install & (folder)'),programs=join(fixture,'Programs'),temp=join(fixture,'temp');
    await mkdir(temp);
    await installPackage(source,root,none,{startMenu:programs});
    await setup(root,[]);
    const env={...process.env,TEMP:temp,TMP:temp};
    const command=(input)=>spawnSync('cmd.exe',['/d','/s','/c','""'+join(root,'Uninstall PocketPC.cmd')+'""'],{cwd:root,windowsVerbatimArguments:true,env,input,encoding:'utf8',windowsHide:true,timeout:120000});
    const cancelled=command('n\n');
    assert.equal(cancelled.status,0,cancelled.stdout+cancelled.stderr);
    assert(existsSync(join(root,'PocketPC.cmd')));
    const done=command('y\n\n');
    assert.equal(done.status,0,done.stdout+done.stderr);
    assert.match(done.stdout,/uninstalled[\s\S]*data was kept/);
    assert.equal(done.stderr.trim(),'');
    assertRemoved(root);
    assert(!existsSync(join(programs,'PocketPC')));
    assert(existsSync(join(root,'data','config.json')));
    assert.deepEqual(await readdir(temp).then(names=>names.filter(name=>name.startsWith('pocketpc-uninstall-'))),[]);
  }finally{await cleanup(fixture)}
});

test('status says what to run next and the released alpha launcher upgrades',options,async()=>{
  const {fixture,source}=await prepare();
  const log=console.log;
  try{
    const root=join(fixture,'installed');
    await installPackage(source,root,none);
    const alpha=await readFile(join(source,'test','legacy-installed-launcher-alpha.txt'),'utf8');
    await writeFile(join(root,'installed-launcher.mjs'),alpha);
    await installPackage(source,root,none);
    assert.notEqual(await readFile(join(root,'installed-launcher.mjs'),'utf8'),alpha);
    const lines=[];console.log=text=>lines.push(text);
    await dispatch(root,'status');
    assert.match(lines.join('\n'),/Next: open Set up PocketPC/);
    await setup(root,[]);lines.length=0;
    await dispatch(root,'status');
    assert.match(lines.join('\n'),/Next: open PocketPC to start/);
  }finally{console.log=log;await cleanup(fixture)}
});
