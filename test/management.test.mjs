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
import { AuthStore } from '../auth.ts';
import { Storage } from '../storage.ts';
import { accessScope } from '../network-policy.ts';
import { copyPackage, installPackage, sourceRoot } from '../scripts/distribution.mjs';
import { dispatch } from '../scripts/installed-launcher.mjs';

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

const deviceTool = fileURLToPath(new URL('../devices.ts', import.meta.url));
const toolKey = 'device_tool_workspace_key_1234567890';
// Every child and server below uses only paths inside its own fixture directory.
function toolEnv(directory, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('POCKETPC_') && name !== 'PORT'));
  return { ...env, POCKETPC_CONFIG: join(directory, 'config.json'), POCKETPC_DB: join(directory, 'state.sqlite'),
    POCKETPC_AUTH_DB: join(directory, 'auth.sqlite'), ...extra };
}
const runTool = (env, args = [], input = '') => spawnSync(process.execPath, [deviceTool, ...args], { env, input, encoding: 'utf8', timeout: 20000 });
const sessionIds = output => [...output.matchAll(/^ +ID (\S+)/gm)].map(match => match[1]);
async function removeFixture(directory) {
  const rel = relative(resolve(tmpdir()), resolve(directory));
  if (/^pocketpc-devices-[^\\/]+$/.test(rel)) await rm(directory, { recursive: true, force: true });
}

test('device tool lists and revokes in every sign-in mode without changing when approval applies', async () => {
  const directory = await fixtureDirectory('pocketpc-devices-');
  const port = await fixturePort();
  const origin = 'http://127.0.0.1:' + port;
  const secret = Buffer.from('12345678901234567890');
  const env = toolEnv(directory, { PORT: String(port), POCKETPC_HOST: '127.0.0.1', POCKETPC_WORKSPACE_KEY: toolKey,
    POCKETPC_SYNC_DIR: '', POCKETPC_SYNC_DIRS: '', POCKETPC_DEVICE_APPROVAL: '0' });
  const previous = { ...process.env };
  let server, version = 0;
  async function start() {
    for (const name of Object.keys(process.env)) if (name.startsWith('POCKETPC_') || name === 'PORT') delete process.env[name];
    Object.assign(process.env, env);
    ({ server } = await import('../server.ts?devices=' + ++version));
    if (!server.listening) await once(server, 'listening');
  }
  async function stop() {
    if (!server) return;
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }
  async function call(path, credential, status, method = 'GET', headers = {}) {
    const response = await fetch(origin + '/api/' + path, { method, headers: { Connection: 'close', Authorization: 'Bearer ' + credential, ...headers } });
    assert.equal(response.status, status, path);
    return response.json();
  }
  function listedSession() {
    const listed = runTool(env, ['list']);
    assert.equal(listed.status, 0, listed.stderr);
    const ids = sessionIds(listed.stdout);
    assert.equal(ids.length, 1, listed.stdout);
    return ids[0];
  }
  function revokeListed() {
    const id = listedSession();
    const revoked = runTool(env, ['revoke', id]);
    assert.equal(revoked.status, 0, revoked.stderr);
    assert.notEqual(runTool(env, ['revoke', id]).status, 0, 'a second revoke reports the missing session');
    return revoked.stdout;
  }
  try {
    // Workspace key only.
    await start();
    const keyToken = (await call('owner', toolKey, 201, 'POST')).token;
    await call('files', keyToken, 200);
    const refused = runTool(env, ['approve', '123456']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /approval is off/);
    // Closing the input or answering anything but y changes nothing.
    assert.equal(runTool(env, [], '4\n1\n').status, 0);
    assert.match(runTool(env, [], '4\n1\nn\n0\n').stdout, /Nothing changed/);
    await call('files', keyToken, 200);
    assert.match(runTool(env, [], '4\n1\ny\n0\n').stdout, /Session revoked/);
    await call('files', keyToken, 401);
    await stop();

    // Local approval.
    env.POCKETPC_DEVICE_APPROVAL = '1';
    await start();
    const pending = await call('owner', toolKey, 202, 'POST');
    assert(runTool(env, ['list']).stdout.includes(pending.code));
    assert.match(runTool(env, [], '2\n' + pending.code + '\n\n0\n').stdout, /Nothing changed/);
    await call('files', pending.token, 401);
    assert.match(runTool(env, [], '2\n' + pending.code + '\ny\n0\n').stdout, /Device approved/);
    await call('files', pending.token, 200);
    const denied = await call('owner', toolKey, 202, 'POST');
    assert.match(runTool(env, [], '3\n' + denied.code + '\ny\n0\n').stdout, /Request denied/);
    await call('enrollment', denied.token, 404);
    const expired = await call('owner', toolKey, 202, 'POST');
    const database = new DatabaseSync(env.POCKETPC_DB);
    database.prepare('UPDATE sessions SET expires = 1 WHERE approvalCode = ?').run(expired.code);
    database.close();
    assert(!runTool(env, ['list']).stdout.includes(expired.code));
    for (const action of ['approve', 'deny']) {
      const result = runTool(env, [action, expired.code]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /No matching unexpired request/);
    }
    await call('files', expired.token, 401);
    assert.match(revokeListed(), /new local approval/);
    await call('files', pending.token, 401);
    await call('enrollment', pending.token, 404);
    await stop();

    // Authenticator.
    const codes = AuthStore.provision(env.POCKETPC_AUTH_DB, secret, 0);
    await start();
    const authToken = (await call('owner', toolKey, 201, 'POST', { 'X-PocketPC-Code': codes[0] })).token;
    await call('files', authToken, 200);
    const unused = runTool(env, ['approve', '123456']);
    assert.notEqual(unused.status, 0);
    assert.match(unused.stderr, /Authenticator sign-in is enabled/);
    assert.match(revokeListed(), /passkey/);
    await call('files', authToken, 401);
    const oldToken = (await call('owner', toolKey, 201, 'POST', { 'X-PocketPC-Code': codes[1] })).token;
    const oldId = listedSession();
    await stop();

    // A rotated authenticator changes the scope; sessions of the old generation are not selected.
    AuthStore.provision(env.POCKETPC_AUTH_DB, secret, 0);
    assert.deepEqual(sessionIds(runTool(env, ['list']).stdout), []);
    assert.notEqual(runTool(env, ['revoke', oldId]).status, 0);
    await start();
    await call('files', oldToken, 401);
    await stop();

    // A lost authenticator database must not fall back to another mode.
    await rm(env.POCKETPC_AUTH_DB);
    const missing = runTool(env, ['list']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Authenticator database is missing/);
  } finally {
    await stop();
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await removeFixture(directory);
  }
});

test('device tool follows the private remote policy and hides idle or retired sessions', async () => {
  const directory = await fixtureDirectory('pocketpc-devices-');
  const env = toolEnv(directory);
  const host = '100.64.0.1', peer = '100.64.0.2';
  const config = { port: 4190, host, workspaceKey: toolKey, directories: [], writeback: false, privateNetwork: true,
    approvedPeers: [peer], tlsCert: 'unused.pem', tlsKey: 'unused.key', tlsName: 'PC.example' };
  try {
    await writeFile(env.POCKETPC_CONFIG, JSON.stringify(config));
    AuthStore.provision(env.POCKETPC_AUTH_DB, Buffer.from('12345678901234567890'), 0);
    const auth = new AuthStore(env.POCKETPC_AUTH_DB);
    const { scope } = accessScope(toolKey, auth.generation, { endpoint: 'https://pc.example:4190', policy: { host, peers: [peer] } });
    auth.close();
    const storage = new Storage(env.POCKETPC_DB, new Map());
    const token = storage.createSession(scope, true, 'Remote phone', true, null, 'owner', peer);
    assert.match(runTool(env, ['list']).stdout, /Remote phone/);
    await writeFile(env.POCKETPC_CONFIG, JSON.stringify({ ...config, approvedPeers: [peer, '100.64.0.3'] }));
    assert.deepEqual(sessionIds(runTool(env, ['list']).stdout), []);
    await writeFile(env.POCKETPC_CONFIG, JSON.stringify(config));
    storage.db.prepare('UPDATE sessions SET lastSeen = 1').run();
    assert.deepEqual(sessionIds(runTool(env, ['list']).stdout), []);
    assert.equal(storage.owner(token, scope, true, peer), undefined);
    storage.close();
  } finally { await removeFixture(directory); }
});

test('installed tools menu manages devices in the installed data directory', { timeout: 60000 }, async () => {
  const directory = await fixtureDirectory('pocketpc-devices-');
  const source = join(directory, 'package'), destination = join(directory, 'installed');
  const previous = process.env.POCKETPC_DB;
  try {
    await copyPackage(sourceRoot, source);
    await installPackage(source, destination, async () => {});
    const data = join(destination, 'data');
    await writeFile(join(data, 'config.json'), JSON.stringify({ port: 4190, host: '127.0.0.1', workspaceKey: toolKey,
      directories: [], writeback: false, deviceApproval: true }));
    const storage = new Storage(join(data, 'state.sqlite'), new Map());
    const { scope } = accessScope(toolKey, undefined);
    const enrollment = storage.requestEnrollment(scope, 'Installed phone');
    storage.close();
    // Stale source-checkout overrides must not redirect the installed tool.
    process.env.POCKETPC_DB = join(directory, 'elsewhere.sqlite');
    let output;
    const menu = input => dispatch(destination, 'tools', (executable, args, cwd, env) => {
      assert.deepEqual(args, ['devices.ts']);
      assert.equal(env.POCKETPC_DB, join(data, 'state.sqlite'));
      const result = spawnSync(executable, args, { cwd, env, input, encoding: 'utf8', timeout: 20000 });
      output = result.stdout + result.stderr;
      return result.status;
    }, async () => ['devices.ts']);
    assert.equal(await menu('1\n2\n' + enrollment.code + '\ny\n1\n0\n'), 0, output);
    assert.match(output, /Installed phone/);
    assert.match(output, /Device approved/);
    assert.equal(sessionIds(output).length, 1);
    assert.equal(await menu('4\n1\ny\n0\n'), 0, output);
    assert.match(output, /Session revoked/);
    const after = new Storage(join(data, 'state.sqlite'), new Map());
    assert.equal(after.enrollment(enrollment.token, scope), null);
    after.close();
  } finally {
    if (previous === undefined) delete process.env.POCKETPC_DB; else process.env.POCKETPC_DB = previous;
    await removeFixture(directory);
  }
});
