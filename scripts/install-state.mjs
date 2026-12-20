// PocketPC managed installer v1
import { lstat, mkdir, readFile, writeFile, rename, unlink, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export const managedMarker='// PocketPC managed installer v1';
export const stateFile='active-release.json';
export const releaseName=name=>typeof name==='string'&&/^pocketpc-\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(name);
export async function ordinaryDirectory(path){
  await mkdir(path,{recursive:true});
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error('Expected an ordinary directory: '+path);
}
export async function optionalFile(path){
  let info;try{info=await lstat(path)}catch(error){if(error.code==='ENOENT')return null;throw error}
  if(!info.isFile()||info.isSymbolicLink())throw Error('Expected an ordinary file: '+path);
  return info;
}
export async function atomicWrite(path,content){
  const temp=path+'.'+randomBytes(8).toString('hex')+'.tmp';
  let created=false;
  try{await writeFile(temp,content,{flag:'wx'});created=true;await rename(temp,path);created=false}
  finally{if(created)await unlink(temp).catch(()=>{})}
}
export async function readState(root){
  const path=join(root,stateFile);
  if(!await optionalFile(path))return null;
  const info=await lstat(path);if(info.size>4096)throw Error('Invalid release pointer.');
  const state=JSON.parse(await readFile(path,'utf8'));
  if(state?.format!==1||!releaseName(state.active)||(state.previous!==null&&!releaseName(state.previous))||state.active===state.previous)
    throw Error('Invalid PocketPC release pointer.');
  return state;
}
export async function writeState(root,active,previous){
  if(!releaseName(active)||(previous!==null&&!releaseName(previous))||active===previous)throw Error('Invalid release selection.');
  await atomicWrite(join(root,stateFile),JSON.stringify({format:1,active,previous},null,2)+'\n');
}
export async function releaseDirectory(root,name){
  if(!releaseName(name))throw Error('Invalid release selection.');
  const releases=join(root,'releases'),release=join(releases,name);
  for(const path of [root,releases,release]){
    const info=await lstat(path);
    if(!info.isDirectory()||info.isSymbolicLink())throw Error('Invalid release directory.');
  }
  return release;
}
export async function withInstallLock(root,work){
  const path=join(root,'install.lock');let handle;
  try{handle=await open(path,'wx')}catch(error){if(error.code==='EEXIST')throw Error('Another installation or an interrupted install holds the lock. Check that the installer is stopped before recovering.');throw error}
  const identity=await handle.stat();
  try{await handle.writeFile(JSON.stringify({pid:process.pid,created:Date.now()}));return await work()}
  finally{
    await handle.close();
    const current=await lstat(path).catch(()=>null);
    if(current?.isFile()&&!current.isSymbolicLink()&&current.dev===identity.dev&&current.ino===identity.ino)
      await unlink(path).catch(()=>{});
  }
}
