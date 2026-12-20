// PocketPC managed installer v1
import { randomBytes } from 'node:crypto';
import { lstat, readdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ordinaryDirectory, optionalFile, releaseName } from './install-state.mjs';

const markerPattern=/^[a-f0-9]{32}\.json$/;
function processState(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)return 'unknown';
  try{process.kill(pid,0);return 'running';}
  catch(error){return error.code==='ESRCH'?'stale':'unknown';}
}
export async function launchStatus(root){
  const directory=join(root,'launches');
  let info;
  try{info=await lstat(directory);}catch(error){if(error.code==='ENOENT')return {running:0,stale:0,unknown:0};throw error;}
  if(!info.isDirectory()||info.isSymbolicLink())throw Error('Invalid PocketPC launch guard directory.');
  const entries=await readdir(directory);
  if(entries.length>1024)throw Error('Too many launch records; check that PocketPC is stopped before recovery.');
  const result={running:0,stale:0,unknown:0};
  for(const name of entries){
    if(!markerPattern.test(name)){result.unknown++;continue;}
    try{
      const path=join(directory,name),file=await optionalFile(path);
      if(!file)continue;
      if(file.size>1024){result.unknown++;continue;}
      const record=JSON.parse(await readFile(path,'utf8'));
      if(record.format!==1||!releaseName(record.release)){result.unknown++;continue;}
      result[processState(record.pid)]++;
    }catch{result.unknown++;}
  }
  return result;
}
export async function assertNoRunningLaunches(root){
  const status=await launchStatus(root);
  if(status.running||status.unknown)throw Error('PocketPC is running, starting, or holds an unrecognized launch record. Close the host and tools before upgrading or rolling back.');
}
// Call while holding the install lock. The marker persists across the gap
// between choosing a release and opening its SQLite host lease.
export async function registerLaunch(root,release){
  if(!releaseName(release))throw Error('Invalid release selection.');
  const directory=join(root,'launches');await ordinaryDirectory(directory);
  const path=join(directory,randomBytes(16).toString('hex')+'.json');
  const handle=await open(path,'wx');const identity=await handle.stat();
  let ok=false;
  try{await handle.writeFile(JSON.stringify({format:1,pid:process.pid,release,created:Date.now()}));await handle.sync();ok=true;}
  finally{await handle.close();if(!ok)await unlink(path).catch(()=>{});}
  return async()=>{
    const current=await lstat(path).catch(()=>null);
    if(current?.isFile()&&!current.isSymbolicLink()&&current.dev===identity.dev&&current.ino===identity.ino)await unlink(path).catch(()=>{});
  };
}
