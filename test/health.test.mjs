import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fixtureDirectory } from './fixtures.mjs';
import { Storage } from '../storage.ts';
import { AuthStore } from '../auth.ts';
import { inspectWorkspaceHealth } from '../workspace-health.ts';
import { makeManifest, manifestName } from '../scripts/package-integrity.mjs';
import { reconnectDelay } from '../public/session-policy.js';

test('workspace health is read-only, detects damage, missing roots and live leases without exposing secrets',async()=>{
 const dir=await fixtureDirectory('pocketpc-health-');
 let storage;
 const paths={config:join(dir,'config.json'),database:join(dir,'state.sqlite'),authDatabase:join(dir,'auth.sqlite'),packageRoot:dir};
 try{
  const empty=await inspectWorkspaceHealth(paths);
  assert.equal(empty.workspace.status,'missing');assert.equal(empty.configStatus,'missing');assert.equal(empty.authenticator,'missing');
  const root=join(dir,'originals');await mkdir(root);
  const key='fixture_secret_key_that_must_not_be_disclosed';
  await writeFile(paths.config,JSON.stringify({port:4190,host:'127.0.0.1',workspaceKey:key,directories:[root,join(dir,'missing')],writeback:true}));
  storage=new Storage(paths.database,new Map());
  storage.db.prepare('INSERT INTO workspaces VALUES (?,?)').run('shared','shared');
  storage.insertFile('fixture-file','shared',{name:'private-fixture.txt',folder:'Private fixture',mime:'text/plain',bytes:Buffer.from('private file contents')});
  AuthStore.provision(paths.authDatabase,Buffer.from('12345678901234567890'),Math.floor(Date.now()/30000));
  const live=await inspectWorkspaceHealth(paths);
  assert.equal(live.configStatus,'healthy');assert.equal(live.workspace.status,'healthy');
  assert.equal(live.workspace.lease,'running');assert.equal(live.workspace.files,1);
  assert.equal(live.authenticator,'healthy');assert.equal(live.unavailableFolders,1);assert(live.needsAttention);
  for(const value of [key,root,'private-fixture.txt','Private fixture','private file contents','12345678901234567890'])
    assert(!JSON.stringify(live).includes(value));
  storage.close();storage=undefined;
  const before=await readFile(paths.database),authBefore=await readFile(paths.authDatabase),configBefore=await readFile(paths.config);
  const idle=await inspectWorkspaceHealth(paths);
  assert.equal(idle.workspace.lease,'none');
  assert.deepEqual(await readFile(paths.database),before);assert.deepEqual(await readFile(paths.authDatabase),authBefore);assert.deepEqual(await readFile(paths.config),configBefore);
  const db=new DatabaseSync(paths.database);
  db.prepare("INSERT INTO write_jobs(id,fileId,source,identity,folder,state,error) VALUES(?,?,?,?,?,'pending',?)").run('job','fixture-file','fixture','folder','private folder','fixture error');
  db.close();
  const queued=await inspectWorkspaceHealth(paths);assert.equal(queued.workspace.pendingWrites,1);assert.equal(queued.workspace.failedWrites,1);
  await writeFile(join(dir,'release.txt'),'verified');
  await writeFile(join(dir,manifestName),JSON.stringify(await makeManifest(dir,['release.txt'])));
  assert.equal((await inspectWorkspaceHealth(paths)).packageStatus,'healthy');
  await writeFile(join(dir,'release.txt'),'changed');assert.equal((await inspectWorkspaceHealth(paths)).packageStatus,'invalid');
  const invalidDatabase=join(dir,'invalid.sqlite');await writeFile(invalidDatabase,'not a database');
  assert.equal((await inspectWorkspaceHealth({...paths,database:invalidDatabase})).workspace.status,'invalid');
  await writeFile(paths.config,'invalid');assert.equal((await inspectWorkspaceHealth(paths)).configStatus,'invalid');
 }finally{
  storage?.close();
  if(/^pocketpc-health-[^\\/]+$/.test(relative(resolve(tmpdir()),resolve(dir))))await rm(dir,{recursive:true,force:true});
 }
});

test('reconnect backoff grows, stays bounded and resets after recovery',()=>{
 assert.equal(reconnectDelay(0),0);assert.equal(reconnectDelay(1),1800);assert.equal(reconnectDelay(2),3600);
 assert.equal(reconnectDelay(4),14400);assert.equal(reconnectDelay(5),28800);
 assert.equal(reconnectDelay(6),30000);assert.equal(reconnectDelay(1000),30000);
 assert.equal(reconnectDelay(0),0);
});
