import { DatabaseSync } from 'node:sqlite';
import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from './config.ts';
import { verifyPackage, manifestName } from './scripts/package-integrity.mjs';

type Status = 'healthy' | 'missing' | 'invalid' | 'unavailable';
type Lease = 'running' | 'stale' | 'none' | 'unknown';
type HealthPaths = { config: string; database: string; authDatabase: string; packageRoot: string };
type DatabaseHealth = { status: Status; lease?: Lease; files?: number; pendingWrites?: number; failedWrites?: number };

// No Storage/AuthStore constructors: those can migrate schemas, acquire leases
// and prune data. The health checker uses only read-only SQLite connections.
function fileStatus(path: string): Status {
  try {
    const info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink() ? 'healthy' : 'invalid';
  } catch (error) { return (error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unavailable'; }
}
function leaseStatus(db: DatabaseSync): Lease {
  const row=db.prepare('SELECT pid FROM runtime_lock WHERE id=1').get();
  if(!row)return 'none';
  const pid=Number(row.pid);
  if(!Number.isSafeInteger(pid)||pid<=0)return 'unknown';
  try { process.kill(pid,0); return 'running'; }
  catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH'?'stale':'unknown';}
}
function inspectDatabase(path: string, kind: 'workspace' | 'auth'): DatabaseHealth {
  const status=fileStatus(path);
  if(status!=='healthy')return {status};
  let db: DatabaseSync|undefined;
  try {
    db=new DatabaseSync(path,{readOnly:true});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
    const table=(name:string)=>Boolean(db!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const expected=kind==='workspace'?['runtime_lock','workspaces','files','write_jobs']:['authenticator','recovery'];
    if(expected.some(name=>!table(name)))return {status:'invalid'};
    if(db.prepare('PRAGMA quick_check(1)').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())
      return {status:'invalid'};
    if(kind==='auth'){
      // Only check shape and existence; never retrieve the secret or recovery codes.
      return {status:db.prepare('SELECT 1 FROM authenticator WHERE id=1 AND length(secret)>0').get()?'healthy':'invalid'};
    }
    const count=(statement:string)=>Number(db!.prepare(statement).get()!.n);
    return {status:'healthy',lease:leaseStatus(db),files:count('SELECT count(*) AS n FROM files'),
      pendingWrites:count("SELECT count(*) AS n FROM write_jobs WHERE state='pending'"),
      failedWrites:count("SELECT count(*) AS n FROM write_jobs WHERE state='pending' AND error IS NOT NULL")};
  } catch(error) {
    // Never echo SQLite errors: they can contain personal paths or other local details.
    const code=(error as NodeJS.ErrnoException).code;
    const primary=Number((error as {errcode?:number}).errcode)&255;
    return {status:code==='SQLITE_BUSY'||[5,6,8,10,14].includes(primary)?'unavailable':'invalid'};
  } finally {db?.close();}
}
export async function inspectWorkspaceHealth(paths:HealthPaths) {
  let configStatus:Status=fileStatus(paths.config), configuredFolders=0, unavailableFolders=0;
  if(configStatus==='healthy'){
    try {
      const config=readConfig(paths.config);
      if(!config)configStatus='missing';
      else{
        const roots=new Set([...config.directories,...(config.readOnlyDirectories??[])]);
        configuredFolders=roots.size;
        for(const root of roots){
          try {if(!statSync(root).isDirectory())unavailableFolders++;}
          catch {unavailableFolders++;}
        }
      }
    }catch{configStatus='invalid';}
  }
  let packageStatus:'source'|Status='source';
  const manifest=fileStatus(join(paths.packageRoot,manifestName));
  if(manifest==='missing'&&fileStatus(join(paths.packageRoot,'started.marker'))!=='missing')packageStatus='invalid';
  else if(manifest!=='missing'){
    if(manifest!=='healthy')packageStatus=manifest;
    else try{await verifyPackage(paths.packageRoot);packageStatus='healthy';}catch{packageStatus='invalid';}
  }
  const workspace=inspectDatabase(paths.database,'workspace');
  const authenticator=inspectDatabase(paths.authDatabase,'auth').status;
  const runtimeSupported=Number(process.versions.node.split('.')[0])>=24;
  const needsAttention=!runtimeSupported||unavailableFolders>0||workspace.lease==='unknown'||workspace.lease==='stale'||
    (workspace.failedWrites??0)>0||[configStatus,packageStatus,workspace.status,authenticator].some(v=>v==='invalid'||v==='unavailable');
  return {format:1,runtimeSupported,packageStatus,configStatus,configuredFolders,unavailableFolders,workspace,authenticator,needsAttention};
}
export function printWorkspaceHealth(report:Awaited<ReturnType<typeof inspectWorkspaceHealth>>){
  console.log('Runtime: '+(report.runtimeSupported?'supported':'Node.js 24+ required'));
  console.log('Package: '+report.packageStatus+(report.packageStatus==='healthy'?' (manifest checksums, not publisher signature)':''));
  console.log('Saved configuration: '+report.configStatus);
  console.log('Configured folder availability: '+(report.configuredFolders-report.unavailableFolders)+'/'+report.configuredFolders+' (saved setup only)');
  console.log('Workspace database: '+report.workspace.status);
  if(report.workspace.lease)console.log('Host lease: '+report.workspace.lease);
  if(report.workspace.files!==undefined)console.log('Stored file records: '+report.workspace.files+'; queued writes: '+report.workspace.pendingWrites+'; writes needing attention: '+report.workspace.failedWrites);
  console.log('Authenticator database: '+report.authenticator+' (optional; no secrets inspected in the report)');
  console.log('Result: '+(report.needsAttention?'Needs attention. Keep existing files and consult the recovery guide.':'No issue detected by these local checks.'));
  console.log('Read-only checks; no repairs, database migrations, folder scans or transfers performed.');
}
