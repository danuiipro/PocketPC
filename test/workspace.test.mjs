import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, readFile, readdir, rm, rmdir, rename, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { once } from 'node:events';
import { validateRecursiveRoots } from '../folder-sync.ts';
import { fileMime, canPreview } from '../file-types.ts';

test('nested sync, permissions, copies, bookmarks, session revocation and media', async () => {
  const directory = await fixtureDirectory('pocketpc-wide-test-');
  const root = join(directory, 'School');
  const sub = join(root, 'Physics');
  const deep = join(sub, 'Notes');
  const locked = join(directory, 'Reference');
  const lockedSub = join(locked, 'Books');
  const outside = join(directory, 'Outside');
  for (const path of [deep, lockedSub, outside, join(root, '.hidden'), join(root, 'node_modules')]) await mkdir(path, { recursive: true });
  await writeFile(join(deep, 'lesson.txt'), 'original');
  await writeFile(join(lockedSub, 'book.txt'), 'read only');
  await writeFile(join(outside, 'outside.txt'), 'not shared');
  await writeFile(join(root, '.hidden', 'hidden.txt'), 'not shared');
  await writeFile(join(root, 'node_modules', 'package.txt'), 'not shared');
  try { await symlink(outside, join(root, 'linked'), 'junction'); } catch {}
  // A hard link must not expose an out-of-root file through automatic caching.
  try { await link(join(outside,'outside.txt'),join(root,'hardlinked.txt')); } catch {}
  const port=await fixturePort();
  const origin = 'http://127.0.0.1:' + port;
  const key = 'wide_test_workspace_key_123456789';
  const env = {
    POCKETPC_DB: join(directory, 'state.sqlite'), POCKETPC_CONFIG: join(directory, 'unused.json'),
    POCKETPC_HOST: '127.0.0.1', PORT: String(port), POCKETPC_WORKSPACE_KEY: key,
    POCKETPC_SYNC_DIR: root, POCKETPC_SYNC_DIRS: locked, POCKETPC_WRITEBACK: '1',
    POCKETPC_RECURSIVE: '1', POCKETPC_READONLY_DIRS: locked, POCKETPC_DEVICE_APPROVAL: '0',
  };
  Object.assign(process.env, env);
  let server, scanner, version = 0;
  async function start() {
    ({ server, folderSync: scanner } = await import('../server.ts?wide=' + ++version));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
  }
  async function stop() {
    if (!server) return;
    await scanner.stop();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }
  async function request(path, credential, method = 'GET', body, status = 200, headers = {}) {
    const result = await fetch(origin + '/api/' + path, { method, body, headers: {
      Connection: 'close', ...headers, ...(credential ? { Authorization: 'Bearer ' + credential } : {}),
    } });
    assert.equal(result.status, status, path);
    return result;
  }
  const json = async (...args) => (await request(...args)).json();
  try {
    assert.throws(() => validateRecursiveRoots([root, sub]), /overlap/);
    await start();
    const { token: owner } = await json('owner', key, 'POST', undefined, 201, { 'User-Agent': 'Android Chrome' });
    const { token: other } = await json('owner', key, 'POST', undefined, 201, { 'User-Agent': 'iPhone Safari' });
    const { token: third } = await json('owner', key, 'POST', undefined, 201);
    await request('devices', null, 'GET', undefined, 401);
    await request('system', null, 'GET', undefined, 401);
    const overview = await json('system', owner);
    assert.equal(overview.workspace.fileLimit, 1000);
    assert(overview.pc.memoryTotal > 0);
    const devices = await json('devices', owner);
    assert.equal(devices.length, 3);
    assert.equal(devices.filter(device => device.current).length, 1);
    assert.equal(devices.find(device => device.current).name, 'Android / Chrome');
    assert(!JSON.stringify(devices).includes(owner));
    await json('devices/' + devices.find(d => d.name === 'iPhone / Safari').id, owner, 'DELETE');
    await request('files', other, 'GET', undefined, 401);
    await request('files', third);

    const sync = await json('sync', owner);
    assert.equal(sync.recursive, true);
    assert(sync.folders.some(f => f.folder === 'PC / School / Physics / Notes'),JSON.stringify(sync));
    assert(sync.folders.some(f => f.folder === 'PC / Reference / Books' && !f.writeback));
    assert(!sync.targets.some(t => t.folder.includes('Reference')));
    assert(!sync.folders.some(f => /hidden|node_modules|linked/.test(f.folder)));
    const files = await json('files', owner);
    assert.deepEqual(files.map(f => f.name).sort(), ['book.txt','lesson.txt']);
    const lesson = files.find(f => f.name === 'lesson.txt');
    await json('files/' + lesson.id + '/favorite', owner, 'POST');
    assert((await json('files', third)).find(f => f.id === lesson.id).favorite);
    await writeFile(join(deep, 'lesson.txt'), 'updated original');
    await scanner.scan();
    const updated = (await json('files', owner)).find(f => f.name === 'lesson.txt');
    assert.notEqual(updated.id, lesson.id);
    assert(updated.favorite);
    const destination = sync.targets.find(t => t.folder === 'PC / School / Physics');
    assert(destination);
    const copyKey = '1234567890abcdef1234567890abcdef';
    const copyPath = 'files/' + updated.id + '/copy?target=' + destination.id + '&name=copy.txt&uploadId=' + copyKey;
    const copied = await json(copyPath, owner, 'POST', undefined, 201);
    assert.equal((await json(copyPath, owner, 'POST', undefined, 201)).id, copied.id);
    await request('files/' + updated.id + '/copy?target=' + destination.id + '&name=wrong.pdf&uploadId=' + copyKey, owner, 'POST', undefined, 400);
    await request('files/' + updated.id + '/copy?target=invalid&uploadId=' + copyKey, owner, 'POST', undefined, 409);
    await scanner.scan();
    assert.equal(await readFile(join(sub, 'copy.txt'), 'utf8'), 'updated original');
    assert.equal(await readFile(join(deep, 'lesson.txt'), 'utf8'), 'updated original');
    assert.equal((await readdir(sub)).filter(n => n.startsWith('copy')).length, 1);
    const deepTarget = sync.targets.find(t => t.folder.endsWith(' / Notes'));
    await scanner.stop();
    await json('files?name=queued.txt&saveToPc=1&target=' + deepTarget.id, owner, 'POST', Buffer.from('waiting'), 201);
    await stop();
    await rename(deep, join(sub, 'Notes-old'));
    await mkdir(deep);
    await start();
    assert(!(await readdir(deep)).includes('queued.txt'));
    assert((await json('write-jobs', owner)).some(job => job.name === 'queued.txt' && job.state === 'pending'));
    await request('files?name=blocked.txt&saveToPc=1&target=' + deepTarget.id, owner, 'POST', Buffer.from('no'), 409);
    const gif = Buffer.from('47494638396101000100', 'hex');
    const media = await json('files?name=sample.gif', owner, 'POST', gif, 201);
    assert.equal(media.mime, 'image/gif');
    assert(canPreview(media.mime));
    assert.throws(() => fileMime('fake.mp4', Buffer.from('not a video')), /container/);
    assert.throws(() => fileMime('fake.wav', Buffer.from('not audio')), /WAV/);
    assert.equal(fileMime('video.mp4', Buffer.from('00000018667479706d703432','hex')), 'video/mp4');
    const grant = await json('share/' + media.id, owner, 'POST', undefined, 201);
    assert.match((await request('guest/' + grant.token + '/file?preview')).headers.get('content-disposition'), /^inline/);
  } finally {
    await stop();
    const cleanup = relative(resolve(tmpdir()), resolve(directory));
    if (/^pocketpc-wide-test-[^\\/]+$/.test(cleanup)) await rm(directory, { recursive: true, force: true });
  }
});
