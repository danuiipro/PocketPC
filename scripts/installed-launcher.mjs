// PocketPC managed installer v1
import { readFile,writeFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { ordinaryDirectory,optionalFile,readState,writeState,releaseDirectory,withInstallLock } from './install-state.mjs';
import { verifyPackage } from './package-integrity.mjs';
import { registerLaunch,launchStatus,assertNoRunningLaunches } from './launch-guard.mjs';

export async function rollbackRelease(root){
  return withInstallLock(root,async()=>{
    await assertNoRunningLaunches(root);
    const state=await readState(root);
    if(!state?.previous)throw Error('No previous verified release is available.');
    const current=await releaseDirectory(root,state.active);
    if(await optionalFile(join(current,'started.marker')))throw Error('Rollback refused: this release has already been launched. Restore a compatible data backup before manually restoring an older version.');
    const previous=await releaseDirectory(root,state.previous);
    await verifyPackage(previous);
    await writeState(root,state.previous,null);
    return previous;
  });
}
const tools=Object.freeze({
  '1':'setup.ts','2':'devices.ts','3':'auth-setup.ts','4':'network-setup.ts','5':'connection-check.ts','6':'maintenance.ts','8':'recovery.ts'
});
async function selectTool(){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
    console.log('PocketPC tools\n1. Configure workspace\n2. Manage devices\n3. Manage authentication\n4. Configure private network\n5. Check connection\n6. Compact database\n7. Live connection probe\n8. Encrypted PC recovery\n0. Exit');
    const choice=(await rl.question('Choose an option: ')).trim();
    if(choice==='0')return null;
    if(choice==='7')return ['connection-check.ts','--probe'];
    if(!Object.hasOwn(tools,choice))throw Error('Invalid selection.');
    return [tools[choice]];
  }finally{rl.close()}
}
async function verifiedRelease(root,name){
  const release=await releaseDirectory(root,name),manifest=await verifyPackage(release);
  const paths=new Set(manifest.files.map(file=>file.path));
  for(const file of ['server.ts','setup.ts','package.json'])if(!paths.has(file)||!await optionalFile(join(release,file)))throw Error('Installed release is incomplete.');
  const executable=manifest.kind==='portable'?join(release,'runtime','node.exe'):process.execPath;
  return {release,manifest,paths,executable};
}
export async function inspectInstallation(root){
  return withInstallLock(root,async()=>{
    const state=await readState(root);
    if(!state)throw Error('PocketPC installation is incomplete. Run Install PocketPC.cmd again.');
    const check=async(name)=>{
      if(!name)return null;
      let started;
      try{
        const directory=await releaseDirectory(root,name);
        started=Boolean(await optionalFile(join(directory,'started.marker')));
        const {manifest}=await verifiedRelease(root,name);
        return {release:name,integrity:'verified',kind:manifest.kind,started};
      }catch{return {release:name,integrity:'invalid',started};}
    };
    const active=await check(state.active),previous=await check(state.previous),launches=await launchStatus(root);
    return {active,previous,launches,rollbackAvailable:Boolean(active.started===false&&previous?.integrity==='verified'&&!launches.running&&!launches.unknown)};
  });
}
function runNode(executable,args,cwd,env){
  const result=spawnSync(executable,args,{cwd,env,stdio:'inherit'});
  if(result.error)throw result.error;
  return result.status??1;
}
export async function dispatch(root,action,run=runNode,choose=selectTool){
  if(action==='status'){
    const report=await inspectInstallation(root);
    console.log('Active: '+report.active.release+' - '+report.active.integrity);
    console.log('Previous: '+(report.previous?report.previous.release+' - '+report.previous.integrity:'none'));
    console.log('Running launch records: '+report.launches.running+'; stale: '+report.launches.stale+'; unknown: '+report.launches.unknown);
    console.log('Rollback before first launch: '+(report.rollbackAvailable?'available':'unavailable'));
    console.log('Package hashes are integrity checks, not publisher signatures.');
    const data=join(root,'data');
    console.log('Installed in: '+resolve(root));
    console.log('Data (kept by uninstall): '+data);
    console.log('Next: '+(report.active.integrity!=='verified'?'run the PocketPC installer again to repair this installation.':
      report.launches.running?'PocketPC or one of its tools is open. Close it before upgrading or uninstalling.':
      await optionalFile(join(data,'config.json'))?'open PocketPC to start the PC host (PocketPC.cmd).':
      'open Set up PocketPC to choose your approved folders (Setup PocketPC.cmd).'));
    return report.active.integrity==='verified'&&!report.launches.unknown?0:1;
  }
  if(action==='rollback'){
    const rl=createInterface({input:process.stdin,output:process.stdout});
    try{if((await rl.question('Rollback to the previous verified release before first launch? [y/N]: ')).trim().toLowerCase()!=='y')return 0}
    finally{rl.close()}
    console.log('Restored previous release: '+await rollbackRelease(root));return 0;
  }
  if(!['start','setup','tools','recovery'].includes(action))throw Error('Invalid PocketPC launcher action.');
  // Selecting/cancelling a menu must not mark an unstarted release as launched.
  const args=action==='tools'?await choose():action==='recovery'?['recovery.ts']:action==='setup'?['setup.ts']:['server.ts'];
  if(!args)return 0;
  const data=join(root,'data');
  await ordinaryDirectory(data);
  const selection=await withInstallLock(root,async()=>{
    const state=await readState(root);
    if(!state)throw Error('PocketPC installation is incomplete. Run Install PocketPC.cmd again.');
    const {release,executable,paths}=await verifiedRelease(root,state.active);
    if(!paths.has(args[0]))throw Error('This tool is not available in the selected release. Install the newer verified package.');
    const marker=join(release,'started.marker');
    // Mark before any potentially mutating tool starts. The connection checker
    // is read-only and does not prohibit an otherwise safe rollback.
    if(args[0]!=='connection-check.ts'&&!await optionalFile(marker))await writeFile(marker,new Date().toISOString()+'\n',{flag:'wx'});
    return {release,executable,releaseLaunch:await registerLaunch(root,state.active)};
  });
  // An installed instance must use its saved setup, not stale source-checkout
  // overrides for roots, workspace keys, transport, or bind address.
  // Cloud origin and a probe CA remain explicit optional preview settings.
  const env={};
  for(const [key,value] of Object.entries(process.env)){
    const name=key.toUpperCase();
    if(name==='POCKETPC_CLOUD_ORIGIN'||name==='POCKETPC_PROBE_CA')env[name]=value;
    else if(name!=='PORT'&&!name.startsWith('POCKETPC_'))env[key]=value;
  }
  Object.assign(env,{POCKETPC_CONFIG:join(data,'config.json'),POCKETPC_DB:join(data,'state.sqlite'),POCKETPC_AUTH_DB:join(data,'auth.sqlite')});
  const invoke=args=>run(selection.executable,args,selection.release,env);
  try{
    if(action==='start'&&!await optionalFile(env.POCKETPC_CONFIG)){
      const status=await invoke(['setup.ts']);
      if(status!==0||!await optionalFile(env.POCKETPC_CONFIG))return status||1;
    }
    return await invoke(args);
  }finally{await selection.releaseLaunch();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  dispatch(fileURLToPath(new URL('./',import.meta.url)),process.argv[2]).then(code=>{process.exitCode=code}).catch(error=>{console.error(error.message);process.exitCode=1});
