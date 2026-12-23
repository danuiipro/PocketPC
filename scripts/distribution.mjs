import { mkdir, copyFile, lstat, readFile, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { randomBytes,createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manifestName,makeManifest,verifyPackage,regularFile,dependencyFiles,fileRecord } from './package-integrity.mjs';
import { managedMarker,ordinaryDirectory,optionalFile,atomicWrite,readState,writeState,releaseDirectory,releaseName,withInstallLock } from './install-state.mjs';
import { assertNoRunningLaunches } from './launch-guard.mjs';
import { assertHostStopped } from './uninstall.mjs';
import { createStartMenu,recordedStartMenu } from './start-menu.mjs';

export const sourceRoot=fileURLToPath(new URL('../',import.meta.url));
export const packageFiles=Object.freeze([
  'package.json','package-lock.json','README.md','SECURITY.md','LICENSE','NOTICE',
  'PocketPC.cmd','Setup PocketPC.cmd','PocketPC tools.cmd','Install PocketPC.cmd','Recovery PocketPC.cmd',
  'auth-setup.ts','auth.ts','config.ts','connection-check.ts','connection-probe.ts','cloud-policy.ts','cloud-server.ts','devices.ts','file-types.ts','folder-sync.ts','listen-policy.ts','publish.ts',
  'maintenance.ts','network-policy.ts','network-setup.ts','passkeys.ts','pc-copies.ts','pc-admission.ts','server.ts','setup.ts','storage.ts','transfers.ts','resumable.ts','vault.ts','workspace-health.ts','workspace-recovery.ts','recovery.ts','rendezvous.ts','rendezvous-server.ts','rendezvous-client.ts','relay-transfer.ts','relay-devices.ts','relay-bridge.ts','relay-network.ts','relay-admission.ts','relay-check.ts','relay-profile.ts','relay-setup.ts',
  'public/app.js','public/qr-pairing.js','public/qrcode-generator.js','public/qrcode-generator.LICENSE.txt','public/index.html','public/connect.html','public/connect.js','public/reachability.js','public/session-policy.js','public/offline-store.js','public/offline.html','public/offline.js','public/styles.css','public/sw.js','public/relay-receive.html','public/relay-receive.js','public/relay-receive.css',
  'public/offline-files.html','public/offline-files.js','public/cloud-sync.js',
  'public/install.js','public/manifest.webmanifest','public/icon-192.png','public/icon-512.png',
  'docs/guide.md','docs/alpha-testing.md','scripts/distribution.mjs','scripts/package-integrity.mjs','scripts/install-state.mjs','scripts/installed-launcher.mjs','scripts/launch-guard.mjs','scripts/release-receipt.mjs','scripts/start-menu.mjs','scripts/uninstall.mjs',
  'test/auth.test.mjs','test/qr.test.mjs','test/browser.test.mjs','test/config.test.mjs','test/distribution.test.mjs','test/fixtures.mjs','test/live.test.mjs',
  'test/installer.test.mjs','test/management.test.mjs','test/network.test.mjs','test/pc-copies.test.mjs','test/robustness.test.mjs',
  'test/cloud.test.mjs','test/remote.test.mjs','test/resumable.test.mjs','test/transfer.test.mjs','test/vault.test.mjs','test/verify.mjs','test/workspace.test.mjs','test/health.test.mjs','test/recovery.test.mjs','test/legacy-installed-launcher-v1.txt','test/legacy-installed-launcher-alpha.txt','test/rendezvous.test.mjs','test/writeback.test.mjs','test/exfat.test.mjs','test/uninstall.test.mjs'
]);
export async function copyPackage(source,target){
  const existing=await optionalFile(join(source,manifestName));
  const sourceManifest=existing?await verifyPackage(source,packageFiles):null;
  const files=sourceManifest?sourceManifest.files.map(entry=>entry.path):packageFiles;
  await mkdir(target); // never merge with an existing directory
  for(const name of files){
    const from=await regularFile(source,name),to=join(target,name);
    await mkdir(dirname(to),{recursive:true});await copyFile(from,to);
  }
  const manifest=await makeManifest(target,files,sourceManifest?.kind??'source');
  if(sourceManifest&&JSON.stringify(manifest)!==JSON.stringify(sourceManifest))throw Error('Package changed during copying.');
  await writeFile(join(target,manifestName),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  return manifest;
}
const marker='@echo off\r\nrem PocketPC generated launcher\r\n';
const launchers={'PocketPC.cmd':'start','Setup PocketPC.cmd':'setup','PocketPC tools.cmd':'tools','Rollback PocketPC.cmd':'rollback','Recovery PocketPC.cmd':'recovery','PocketPC status.cmd':'status','Uninstall PocketPC.cmd':'uninstall'};
// Dependency modules must be installed before the new launcher that imports them.
const modules=['install-state.mjs','package-integrity.mjs','launch-guard.mjs','start-menu.mjs','uninstall.mjs','installed-launcher.mjs'];
const normalize=text=>text.replace(/\r\n/g,'\n');
const digest=text=>createHash('sha256').update(normalize(text)).digest('hex');
// Exact normalized bytes of the previously shipped Stage 22 launcher.
// A marker comment alone is not evidence that an arbitrary script is ours.
const legacyModules={'installed-launcher.mjs':new Set([
  'e145983817cf974117d6a9955f691aed8c5de3408ffc20a669cf2fc837ff2f50',
  // v0.1.0-alpha
  'b5facee456f32b6a62767dcbab7ee7fd5f15c76358483a0efa7f15673f3c7faf'
])};
function compatibleModule(name,current,wanted){
  return current.startsWith(managedMarker)&&(normalize(current)===normalize(wanted)||legacyModules[name]?.has(digest(current)));
}
// The uninstaller runs from a temporary copy so that it can remove its own folder.
// Its last block is read in full before this file is deleted, and (goto) then
// leaves the batch context so that cmd does not look for the file again.
function uninstallerContent(){
  return marker+[
    'setlocal DisableDelayedExpansion',
    'set "PP_ROOT=%~dp0."',
    'set "PP_TEMP=%TEMP%\\pocketpc-uninstall-%RANDOM%%RANDOM%"',
    'mkdir "%PP_TEMP%" || goto failed',
    'for %%F in ('+modules.filter(name=>name!=='installed-launcher.mjs').join(' ')+') do copy /y "%~dp0%%F" "%PP_TEMP%\\%%F" >nul || goto failed',
    'set "PP_NODE=node"',
    'if exist "%~dp0runtime\\node.exe" (',
    '  copy /y "%~dp0runtime\\node.exe" "%PP_TEMP%\\node.exe" >nul || goto failed',
    '  set "PP_NODE=%PP_TEMP%\\node.exe"',
    ')',
    'cd /d "%PP_TEMP%"',
    '(',
    '  "%PP_NODE%" "%PP_TEMP%\\uninstall.mjs" "%PP_ROOT%" %* && (',
    '    cd /d "%TEMP%" & rmdir /s /q "%PP_TEMP%" & pause & (goto) 2>nul & cmd /d /c exit 0',
    '  ) || (',
    '    cd /d "%TEMP%" & rmdir /s /q "%PP_TEMP%" & pause & (goto) 2>nul & cmd /d /c exit 1',
    '  )',
    ')',
    ':failed',
    'echo Could not prepare the uninstaller. Nothing was removed.',
    'pause',
    'exit /b 1',''
  ].join('\r\n');
}
function launcherContent(action){
  if(action==='uninstall')return uninstallerContent();
  return marker+[
    'setlocal DisableDelayedExpansion',
    'cd /d "%~dp0"',
    'if exist "%~dp0runtime\\node.exe" (',
    '  "%~dp0runtime\\node.exe" "%~dp0installed-launcher.mjs" '+action,
    ') else (',
    '  node "%~dp0installed-launcher.mjs" '+action,
    ')',
    'set "POCKETPC_EXIT=%errorlevel%"',
    'pause',
    'exit /b %POCKETPC_EXIT%',''
  ].join('\r\n');
}
async function inspectLaunchers(root){
  const old=new Set();
  for(const [name,action] of Object.entries(launchers)){
    const path=join(root,name);
    if(!await optionalFile(path))continue;
    const text=await readFile(path,'utf8');
    if(!text.startsWith(marker))throw Error('Refusing to replace an unrelated launcher: '+path);
    if(text===launcherContent(action))continue;
    const legacy=/call "%~dp0releases\\(pocketpc-\d+\.\d+\.\d+-[a-f0-9]{12})\\[^"\r\n]+"/.exec(text);
    if(!legacy)throw Error('Unknown managed launcher format: '+path);
    old.add(legacy[1]);
  }
  if(old.size>1)throw Error('Previous launchers disagree on the active release; repair the old installation first.');
  return [...old][0]??null;
}
async function inspectModules(root,source){
  for(const name of modules){
    const from=await regularFile(source,'scripts/'+name),path=join(root,name);
    if(!await optionalFile(path))continue;
    const current=await readFile(path,'utf8'),wanted=await readFile(from,'utf8');
    if(!compatibleModule(name,current,wanted))
      throw Error('Unrecognized or incompatible installed launcher module: '+path);
  }
}
async function installModules(root,release){
  for(const name of modules){
    const path=join(root,name);
    const wanted=await readFile(join(release,'scripts',name),'utf8');
    if(await optionalFile(path)){
      const current=await readFile(path,'utf8');
      if(!compatibleModule(name,current,wanted))throw Error('Unrecognized or incompatible installed launcher module: '+path);
      if(normalize(current)===normalize(wanted))continue;
    }
    await atomicWrite(path,wanted);
  }
}
async function attachRuntime(root,release,manifest){
  const folder=join(root,'runtime'),path=join(folder,'node.exe'),stamp=join(folder,'node.sha256');
  if(await optionalFile(path)){
    const current=await fileRecord(root,'runtime/node.exe');
    if(!await optionalFile(stamp)||(await readFile(stamp,'utf8')).trim()!==current.sha256)
      throw Error('Installed bootstrap runtime was not recognized; keep the existing installation unchanged.');
    return;
  }
  if(manifest.kind!=='portable')return;
  await ordinaryDirectory(folder);
  const expected=manifest.files.find(entry=>entry.path==='runtime/node.exe');
  if(await optionalFile(stamp)&&(await readFile(stamp,'utf8')).trim()!==expected.sha256)
    throw Error('Interrupted bootstrap runtime installation differs from this package.');
  if(!await optionalFile(stamp))await atomicWrite(stamp,expected.sha256+'\n');
  const bytes=await readFile(await regularFile(release,'runtime/node.exe'));
  await atomicWrite(path,bytes);
  if((await fileRecord(root,'runtime/node.exe')).sha256!==expected.sha256)throw Error('Bootstrap runtime verification failed.');
}
function npmInstall(release,{portable}){
  if(!portable){
    const result=spawnSync('cmd.exe',['/d','/c','npm.cmd ci --ignore-scripts --omit=dev'],{cwd:release,stdio:'inherit',windowsHide:true});
    if(result.error||result.status!==0)throw Error('Dependency installation failed. Existing release and data were not changed.');
  }
  const executable=portable?join(release,'runtime','node.exe'):process.execPath;
  const result=spawnSync(executable,['--input-type=module','-e',"await import('@simplewebauthn/server')"],{cwd:release,stdio:'inherit',windowsHide:true});
  if(result.error||result.status!==0)throw Error('Installed runtime check failed. Existing release and data were not changed.');
}
export async function installPackage(source,destination,installDependencies=npmInstall,{startMenu}={}){
  destination=resolve(destination);await ordinaryDirectory(destination);
  return withInstallLock(destination,async()=>{
    await assertNoRunningLaunches(destination);
    const legacy=await inspectLaunchers(destination),state=await readState(destination);
    await inspectModules(destination,source);
    const releases=join(destination,'releases'),data=join(destination,'data');
    await ordinaryDirectory(releases);await ordinaryDirectory(data);await assertHostStopped(data);
    if(state)await releaseDirectory(destination,state.active);
    if(legacy)await releaseDirectory(destination,legacy);
    if(state&&legacy&&state.active!==legacy)throw Error('Legacy launchers disagree with the active release.');
    const version=JSON.parse(await readFile(await regularFile(source,'package.json'),'utf8')).version;
    if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('Invalid package version.');
    const name='pocketpc-'+version+'-'+randomBytes(6).toString('hex'),release=join(releases,name);
    const manifest=await copyPackage(source,release);
    await installDependencies(release,{portable:manifest.kind==='portable'});
    await verifyPackage(release,packageFiles);
    await assertNoRunningLaunches(destination);
    await assertHostStopped(data);
    await attachRuntime(destination,release,manifest);
    await installModules(destination,release);
    // A legacy migration writes the old pointer before switching its launchers.
    // Any interruption before the final pointer leaves the old release selected.
    if(!state&&legacy)await writeState(destination,legacy,null);
    for(const [file,action] of Object.entries(launchers)){
      const path=join(destination,file),content=launcherContent(action);
      if(await optionalFile(path)){
        const existing=await readFile(path,'utf8');
        if(existing===content)continue;
        if(!existing.startsWith(marker))throw Error('Refusing to replace an unrelated launcher: '+path);
      }
      await atomicWrite(path,content);
    }
    await writeState(destination,name,state?.active??legacy);
    // Shortcuts are a convenience: the release above is already installed.
    if(startMenu){
      try{await createStartMenu(destination,startMenu)}
      catch(error){console.warn('PocketPC is installed, but Start menu entries were not created. '+error.message)}
    }
    return release;
  });
}
async function buildPortable(folder){
  // Only a fresh locked dependency install in staging is included, never the development node_modules.
  const result=spawnSync('cmd.exe',['/d','/c','npm.cmd ci --ignore-scripts --omit=dev'],{cwd:folder,stdio:'inherit',windowsHide:true});
  if(result.error||result.status!==0)throw Error('Portable dependency installation failed.');
  const runtime=join(folder,'runtime');await mkdir(runtime);
  const license=process.env.POCKETPC_NODE_LICENSE??join(dirname(process.execPath),'LICENSE');
  if(!await optionalFile(license))throw Error('Node distribution LICENSE is required for a portable package.');
  await copyFile(process.execPath,join(runtime,'node.exe'));await copyFile(license,join(runtime,'LICENSE'));
  const dependencies=await dependencyFiles(folder);
  const manifest=await makeManifest(folder,[...packageFiles,'runtime/node.exe','runtime/LICENSE',...dependencies],'portable');
  await atomicWrite(join(folder,manifestName),JSON.stringify(manifest,null,2)+'\n');
  await verifyPackage(folder,packageFiles);
}
// The real Start menu is used only for the default installation. A chosen
// destination gets no shortcuts unless a Start menu folder is also chosen.
export function installOptions(args,env=process.env){
  const options={};
  for(let i=0;i<args.length;i+=2){
    const key={'--destination':'destination','--start-menu':'startMenu'}[args[i]];
    if(!key||!args[i+1]||key in options)throw Error('Usage: distribution.mjs install [--destination PATH] [--start-menu PATH]');
    options[key]=args[i+1];
  }
  if(!options.destination){
    if(!env.LOCALAPPDATA)throw Error('LOCALAPPDATA is unavailable.');
    options.destination=join(env.LOCALAPPDATA,'PocketPC');
    if(!options.startMenu&&env.APPDATA)options.startMenu=join(env.APPDATA,'Microsoft','Windows','Start Menu','Programs');
  }
  return options;
}
async function main(){
  if(process.platform!=='win32')throw Error('Windows distribution requires Windows.');
  const [action,...rest]=process.argv.slice(2),[option]=rest;
  if(action==='package'&&(!option||option==='--portable')){
    const version=JSON.parse(await readFile(join(sourceRoot,'package.json'),'utf8')).version;
    const dist=join(sourceRoot,'dist');await ordinaryDirectory(dist);
    const name='PocketPC-Windows-'+(option==='--portable'?'Portable-':'')+version+'-'+randomBytes(3).toString('hex');
    const folder=join(dist,name),zip=folder+'.zip';
    await copyPackage(sourceRoot,folder);
    if(option==='--portable')await buildPortable(folder);
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','$ErrorActionPreference=\'Stop\'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:POCKETPC_PACKAGE_SOURCE,$env:POCKETPC_PACKAGE_ZIP,[IO.Compression.CompressionLevel]::Optimal,$true)'],{env:{...process.env,POCKETPC_PACKAGE_SOURCE:folder,POCKETPC_PACKAGE_ZIP:zip},stdio:'inherit',windowsHide:true});
    if(result.error||result.status!==0)throw Error('ZIP creation failed. The package folder is available: '+folder);
    console.log('Package created: '+zip);
  }else if(action==='install'){
    const {destination,startMenu}=installOptions(rest);
    await installPackage(sourceRoot,destination,npmInstall,{startMenu});
    const listed=await recordedStartMenu(destination);
    console.log('Installed in '+destination);
    console.log('Next: open '+(listed?'"Set up PocketPC" and then "PocketPC" from the Start menu (PocketPC folder).':'Setup PocketPC.cmd and then PocketPC.cmd in that folder.'));
    console.log('To check or remove it: PocketPC status.cmd, Uninstall PocketPC.cmd.');
    console.log('Data stays in '+join(destination,'data')+'. Existing source checkout data is not migrated.');
  }else throw Error('Usage: distribution.mjs package [--portable] | install [--destination PATH] [--start-menu PATH]');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{console.error(error.message);process.exitCode=1});
