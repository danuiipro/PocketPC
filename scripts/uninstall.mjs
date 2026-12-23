// PocketPC managed installer v1
import { lstat,readFile,readdir,realpath,rmdir,unlink } from 'node:fs/promises';
import { isAbsolute,join,relative,resolve,sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { managedMarker,stateFile,releaseName,optionalFile,withInstallLock } from './install-state.mjs';
import { manifestName,readManifest,fileRecord } from './package-integrity.mjs';
import { assertNoRunningLaunches } from './launch-guard.mjs';
import { removeStartMenu } from './start-menu.mjs';

export async function assertHostStopped(data){
  const filename=join(data,'state.sqlite');
  if(!await optionalFile(filename))return;
  const db=new DatabaseSync(filename,{readOnly:true});
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_lock'").get())return;
    const lease=db.prepare('SELECT pid FROM runtime_lock WHERE id=1').get();
    if(!lease)return;
    try{process.kill(Number(lease.pid),0)}
    catch(error){if(error.code==='ESRCH')return;throw Error('Cannot confirm the PC host is stopped. Close it before upgrading or uninstalling.')}
    throw Error('PocketPC is running. Close it before upgrading or uninstalling.');
  }finally{db.close()}
}
const launcherMarker='@echo off\r\nrem PocketPC generated launcher\r\n';
const uninstaller='Uninstall PocketPC.cmd';
const launcherNames=['PocketPC.cmd','Setup PocketPC.cmd','PocketPC tools.cmd','Rollback PocketPC.cmd','Recovery PocketPC.cmd','PocketPC status.cmd'];
const moduleNames=['installed-launcher.mjs','uninstall.mjs','start-menu.mjs','launch-guard.mjs','package-integrity.mjs','install-state.mjs'];
const dataFile=/^(config\.json|relay-profile\.json|(state|auth)\.sqlite(-wal|-shm|-journal)?)$/;

async function entryInfo(path){
  try{return await lstat(path)}catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))return null;throw error}
}
const ordinary=info=>Boolean(info?.isDirectory()&&!info.isSymbolicLink());
const within=(parent,path)=>{const rel=relative(parent.toLowerCase(),path.toLowerCase());return rel===''||(rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel))};
// Approved user folders inside the installation are never touched. Returns null
// when the saved setup cannot be read, because then they are unknown.
async function approvedFolders(root){
  const path=join(root,'data','config.json');
  if(!ordinary(await entryInfo(join(root,'data')))||!await entryInfo(path))return [];
  try{
    const config=JSON.parse(await readFile(path,'utf8'));
    const folders=[...config.directories,...(config.readOnlyDirectories??[])],inside=[];
    for(const folder of folders){
      const full=await realpath(folder).catch(()=>resolve(folder));
      if(within(root,full))inside.push(full);
    }
    return inside;
  }catch{return null}
}
export async function uninstall(root,{deleteData=false,remove=unlink}={}){
  root=await realpath(resolve(root));
  const owned=async(name,marker)=>Boolean(await optionalFile(join(root,name)))&&(await readFile(join(root,name),'utf8')).startsWith(marker);
  if(!await owned('uninstall.mjs',managedMarker)&&!await owned(uninstaller,launcherMarker))
    throw Error('This folder is not a PocketPC installation; nothing was removed.');
  const data=join(root,'data'),releases=join(root,'releases'),kept=[];
  await withInstallLock(root,async()=>{
    await assertNoRunningLaunches(root);
    await assertHostStopped(data);
    const approved=await approvedFolders(root);
    if(deleteData&&approved===null)throw Error('The saved setup could not be read, so approved folders are unknown. Uninstall and keep the data, then review '+data+' yourself.');
    const protectedPath=path=>(approved??[]).some(folder=>within(folder,path));
    const drop=async path=>{
      if(protectedPath(path)){kept.push(path);return;}
      try{await remove(path)}catch(error){if(error.code!=='ENOENT')throw error}
    };
    const prune=async path=>{
      if(protectedPath(path))return;
      try{await rmdir(path)}catch(error){if(!['ENOENT','ENOTEMPTY','EEXIST','EBUSY','EPERM'].includes(error.code))throw error}
    };
    // Deletes a tree the installer itself generated, never following links.
    const dropTree=async path=>{
      const info=await entryInfo(path);
      if(!info)return;
      if(info.isSymbolicLink()){kept.push(path);return;}
      if(!info.isDirectory())return drop(path);
      for(const name of await readdir(path))await dropTree(join(path,name));
      await prune(path);
    };
    const pruneEmpty=async path=>{
      if(!ordinary(await entryInfo(path)))return;
      for(const entry of await readdir(path,{withFileTypes:true}))if(entry.isDirectory())await pruneEmpty(join(path,entry.name));
      await prune(path);
    };
    kept.push(...await removeStartMenu(root));
    // Removed early so that an interrupted uninstall can still be reinstalled.
    await drop(join(root,stateFile));
    const releaseInfo=await entryInfo(releases);
    if(releaseInfo&&!ordinary(releaseInfo))kept.push(releases);
    else if(releaseInfo){
      for(const name of await readdir(releases)){
        const release=join(releases,name);
        if(!releaseName(name)||!ordinary(await entryInfo(release))){kept.push(release);continue;}
        let manifest;
        try{manifest=await readManifest(release)}catch{await pruneEmpty(release);if(await entryInfo(release))kept.push(release);continue;}
        // Only files that still match what was installed are removed.
        for(const expected of manifest.files){
          if(expected.path.startsWith('node_modules/'))continue;
          let found;
          try{found=await fileRecord(release,expected.path)}catch{continue;}
          if(found.sha256===expected.sha256)await drop(join(release,...expected.path.split('/')));
        }
        await dropTree(join(release,'node_modules'));
        await drop(join(release,'started.marker'));
        await drop(join(release,manifestName));
        await pruneEmpty(release);
        if(await entryInfo(release))kept.push(release);
      }
      await prune(releases);
    }
    if(ordinary(await entryInfo(join(root,'launches')))){
      for(const name of await readdir(join(root,'launches')))if(/^[a-f0-9]{32}\.json$/.test(name))await drop(join(root,'launches',name));
      await prune(join(root,'launches'));
    }
    const runtime=join(root,'runtime');
    if(ordinary(await entryInfo(runtime))){
      const stamp=join(runtime,'node.sha256'),node=join(runtime,'node.exe');
      if(await optionalFile(stamp)){
        const expected=(await readFile(stamp,'utf8')).trim();
        if(!await optionalFile(node)||(await fileRecord(root,'runtime/node.exe')).sha256===expected){await drop(node);await drop(stamp);}
      }
      await prune(runtime);
      if(await entryInfo(runtime))kept.push(runtime);
    }
    if(deleteData){
      if(ordinary(await entryInfo(data))){
        for(const name of await readdir(data)){
          const path=join(data,name);
          if(dataFile.test(name.replace(/\.[a-f0-9]{16}\.tmp$/,''))&&(await entryInfo(path))?.isFile())await drop(path);
          else kept.push(path);
        }
      }else if(await entryInfo(data))kept.push(data);
    }
    if(ordinary(await entryInfo(data)))await prune(data);
    // The uninstaller goes last so that a failed run can simply be repeated.
    for(const name of launcherNames)if(await owned(name,launcherMarker))await drop(join(root,name));
    for(const name of moduleNames)if(await owned(name,managedMarker))await drop(join(root,name));
    if(await owned(uninstaller,launcherMarker))await drop(join(root,uninstaller));
  });
  await rmdir(root).catch(()=>{});
  return {kept,data:await entryInfo(data)?data:null};
}
export async function run(args,{input=process.stdin,output=console.log}={}){
  const [root,...flags]=args;
  if(!root||flags.some(flag=>!['--yes','--delete-data'].includes(flag)))throw Error('Usage: uninstall.mjs <installation> [--yes] [--delete-data]');
  let deleteData=flags.includes('--delete-data');
  if(!flags.includes('--yes')){
    const lines=createInterface({input,terminal:false}),answers=lines[Symbol.asyncIterator]();
    const ask=async question=>{output(question);return String((await answers.next()).value??'').trim()};
    try{
      output('This removes PocketPC and its Start menu entries from '+resolve(root)+'.\nFiles in your approved folders are never deleted.');
      if((await ask('Uninstall PocketPC? [y/N]')).toLowerCase()!=='y'){output('Nothing was removed.');return 0;}
      if(!deleteData)deleteData=await ask('Your PocketPC data (setup, devices, sign-in, files saved in PocketPC) is KEPT.\nTo permanently delete it too, type DELETE DATA. Otherwise press Enter.')==='DELETE DATA';
    }finally{lines.close()}
  }
  const result=await uninstall(root,{deleteData});
  output('PocketPC was uninstalled.');
  if(result.data)output((deleteData?'Some items remain in ':'Your data was kept in ')+result.data);
  if(result.kept.length)output('Left in place because PocketPC cannot safely remove them:\n  '+result.kept.join('\n  '));
  return 0;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  run(process.argv.slice(2)).then(code=>{process.exitCode=code}).catch(error=>{console.error('Uninstall stopped: '+error.message+'\nClose PocketPC, then run Uninstall PocketPC.cmd in the installation folder again.');process.exitCode=1});
