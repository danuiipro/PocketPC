import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

test('local device enrollment, selective sync and safe cache clearing survive restarts', async () => {
  const directory = await fixtureDirectory('pocketpc-management-');
  const folder = join(directory, 'School');
  const child = join(folder, 'Chemistry');
  await mkdir(child, { recursive: true });
  await writeFile(join(folder, 'main.txt'), 'main');
  await writeFile(join(child, 'child.txt'), 'child');
  const port=await fixturePort();
  const key = 'management_test_workspace_key_123456';
  const database = join(directory, 'state.sqlite');
  Object.assign(process.env, {
    POCKETPC_DB: database, POCKETPC_CONFIG: join(directory, 'unused.json'), POCKETPC_HOST: '127.0.0.1',
    PORT: String(port), POCKETPC_WORKSPACE_KEY: key, POCKETPC_SYNC_DIR: folder,
    POCKETPC_SYNC_DIRS: '', POCKETPC_READONLY_DIRS: '', POCKETPC_WRITEBACK: '1', POCKETPC_RECURSIVE: '1',
    POCKETPC_DEVICE_APPROVAL: '0',
  });
  let server, scanner, version = 0;
  const origin = 'http://127.0.0.1:' + port;
  async function start() {
    ({ server, folderSync: scanner } = await import('../server.ts?manage=' + ++version));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
  }
  async function stop() {
    if (!server) return;
    await scanner.stop();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }
  const request = async (path, credential, method = 'GET', status = 200, body) => {
    const response = await fetch(origin + '/api/' + path, { method, body, headers: {
      Connection: 'close', ...(credential ? { Authorization: 'Bearer ' + credential } : {}),
    } });
    assert.equal(response.status, status, path);
    return response.json();
  };
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../devices.ts', import.meta.url)), ...args], { env: process.env, encoding: 'utf8' });
  try {
    await start();
    const legacy = (await request('owner', key, 'POST', 201)).token;
    await stop();
    process.env.POCKETPC_DEVICE_APPROVAL = '1';
    await start();
    await request('files', legacy, 'GET', 401);
    assert.equal((await request('config')).deviceApproval, true);
    const enrollment = await request('owner', key, 'POST', 202);
    assert.match(enrollment.code, /^\d{6}$/);
    assert.equal((await request('enrollment', enrollment.token)).pending, true);
    await request('files', enrollment.token, 'GET', 401);
    await request('storage', enrollment.token, 'GET', 401);
    await request('devices', enrollment.token, 'GET', 401);
    const listed = cli('list');
    assert.equal(listed.status, 0, listed.stderr);
    assert(listed.stdout.includes(enrollment.code));
    const approved = cli('approve', enrollment.code);
    assert.equal(approved.status, 0, approved.stderr);
    assert.equal((await request('enrollment', enrollment.token)).pending, false);
    const owner = enrollment.token;
    assert.equal((await request('files', owner)).length, 2);
    const denied = await request('owner', key, 'POST', 202);
    assert.equal(cli('deny', denied.code).status, 0);
    await request('enrollment', denied.token, 'GET', 404);
    await request('files', denied.token, 'GET', 401);
    const canceled = await request('owner', key, 'POST', 202);
    await request('enrollment', canceled.token, 'DELETE');
    await request('enrollment', canceled.token, 'GET', 404);
    const expired = await request('owner', key, 'POST', 202);
    const db = new DatabaseSync(database);
    db.prepare('UPDATE sessions SET expires = 0 WHERE approvalCode = ?').run(expired.code);
    db.close();
    assert.notEqual(cli('approve', expired.code).status, 0);
    await request('files', expired.token, 'GET', 401);

    const sync = await request('sync', owner);
    const nested = sync.folders.find(f => f.folder.endsWith('Chemistry'));
    assert(nested);
    await request('sync-folders/' + nested.id, owner, 'POST');
    await scanner.scan();
    assert(!(await request('sync', owner)).targets.some(t => t.folder.endsWith('Chemistry')));
    await writeFile(join(child, 'new.txt'), 'new');
    await scanner.scan();
    assert(!(await request('files', owner)).some(f => f.name === 'new.txt'));
    await stop();
    await start();
    assert((await request('sync', owner)).exclusions.some(f => f.id === nested.id));
    assert(!(await request('files', owner)).some(f => f.name === 'new.txt'));
    await request('sync-folders/' + nested.id, owner, 'DELETE');
    await scanner.scan();
    assert((await request('files', owner)).some(f => f.name === 'new.txt'));
    await request('storage/cache', owner, 'DELETE', 409);
    const main = (await request('files', owner)).find(f => f.name === 'main.txt');
    const grant = await request('share/' + main.id, owner, 'POST', 201);
    assert((await request('shares', owner)).some(s => s.token === grant.token));
    await request('shares', denied.token, 'GET', 401);
    const receiver = await request('receivers', null, 'POST', 201);
    await request('pair/' + receiver.code + '?file=' + main.id, owner, 'POST');
    await request('activity/' + receiver.id + '/delivery', owner, 'DELETE');
    await request('receivers/' + receiver.id, null, 'GET', 404);
    assert((await request('activity', owner)).some(item => item.id === receiver.id && item.closed));
    const upload = await request('files?name=phone.txt', owner, 'POST', 201, Buffer.from('phone'));
    await request('storage/pause', owner, 'POST');
    assert.equal((await request('sync', owner)).state, 'paused');
    assert.equal((await request('sync', owner)).targets.length, 0);
    const result = await request('storage/cache', owner, 'DELETE');
    assert.equal(result.removed, 2);
    assert.equal(result.retained, 1);
    assert.equal(await readFile(join(child, 'child.txt'), 'utf8'), 'child');
    assert.equal(await readFile(join(child, 'new.txt'), 'utf8'), 'new');
    assert((await request('files', owner)).some(f => f.id === upload.id));
    assert((await request('files', owner)).some(f => f.id === main.id));
    assert.equal((await request('guest/' + grant.token)).name, 'main.txt');
    await stop();
    await start();
    assert.equal((await request('storage', owner)).paused, true);
    assert.equal((await request('storage', owner)).files, 1);
    await request('storage/resume', owner, 'POST');
    await scanner.scan();
    assert.equal((await request('storage', owner)).files, 3);
    const audit = await request('audit', owner);
    assert(audit.some(event => event.detail.includes('approved a device')));
    assert(audit.some(event => event.detail.includes('unused cached PC copies')));
    assert(!JSON.stringify(audit).includes(key));
    await request('audit', denied.token, 'GET', 401);
    const compact = () => spawnSync(process.execPath, [fileURLToPath(new URL('../maintenance.ts', import.meta.url))], { env: process.env, encoding: 'utf8' });
    assert.notEqual(compact().status, 0, 'must reject compaction while scanner running');
    await stop();
    assert.equal(compact().status, 0);
    await start();
    assert((await request('files', owner)).some(f => f.id === upload.id));
  } finally {
    await stop();
    const cleanup = relative(resolve(tmpdir()), resolve(directory));
    if (/^pocketpc-management-[^\\/]+$/.test(cleanup)) await rm(directory, { recursive: true, force: true });
  }
});
