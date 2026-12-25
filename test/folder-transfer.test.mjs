import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathProblem, assertNoCollisions } from '../folder-shares.ts';
import { Sha256, freshFolder } from '../public/folder-drop.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const id = () => randomBytes(16).toString('hex');
async function until(action, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) { const result = await action(); if (result) return result; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('Timed out: ' + label);
}

test('folder paths reject traversal, absolute, device, stream and colliding names', () => {
  for (const bad of ['', '..', 'a/../b', './a', '/etc/a.txt', 'C:/a.txt', 'a\\b.txt', 'a//b.txt', 'a.txt:stream', 'CON', 'a/nul.txt',
    'com1.txt', 'LPT¹.txt', 'a./b.txt', 'b.txt ', 'b.txt.', 'a\u0000.txt', 'a?.txt', 'x'.repeat(1100), 5, null])
    assert.throws(() => pathProblem(bad, false), /unsafe path/, String(bad));
  assert.equal(pathProblem('Notes/lesson.txt', false), undefined);
  assert.match(pathProblem('run.exe', false), /Unsupported/);
  assert.match(pathProblem('.git/a.txt', false), /Hidden/);
  assert.match(pathProblem('node_modules', true), /Hidden/);
  assert.match(pathProblem('a/b/c/d/e/f/g/h.txt', false), /deeply/);
  assert.match(pathProblem(['a'.repeat(79), 'b'.repeat(79), 'c'.repeat(79), 'd.txt'].join('/'), false), /too long/);
  assert.throws(() => assertNoCollisions(['A.txt', 'a.TXT'], []), /letter case/);
  assert.throws(() => assertNoCollisions(['Dir/a.txt', 'dir/b.txt'], []), /letter case/);
  assert.throws(() => assertNoCollisions(['a.txt', 'a.txt'], []), /letter case/);
  assert.throws(() => assertNoCollisions(['x.txt/a.txt', 'x.txt'], []), /letter case/);
  assert.throws(() => assertNoCollisions(['\u00e9.txt', 'e\u0301.txt'], []), /letter case/);
  assertNoCollisions(['d/a.txt', 'd/b.txt'], ['d', 'd/empty']);
});

test('incremental SHA-256 matches Node across chunk boundaries', () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 127, 128, 1000, 100003]) {
    const bytes = randomBytes(length), hash = new Sha256();
    for (let at = 0, step = 1; at < length; at += step, step = step * 3 % 191 + 1) hash.update(bytes.subarray(at, at + step));
    assert.equal(hash.hex(), sha(bytes), String(length));
  }
});

test('a fresh destination name never reuses a file or folder', async () => {
  const names = new Map([['Trip', 'directory'], ['Trip (2)', 'file']]);
  const missing = () => Object.assign(Error('no'), { name: 'NotFoundError' });
  const lookup = kind => async (name, options) => {
    if (options?.create) { names.set(name, kind); return { async *keys() {} }; }
    if (!names.has(name)) throw missing();
    if (names.get(name) !== kind) throw Object.assign(Error('type'), { name: 'TypeMismatchError' });
    return {};
  };
  const result = await freshFolder({ getDirectoryHandle: lookup('directory'), getFileHandle: lookup('file') }, 'Trip');
  assert.equal(result.name, 'Trip (3)');
});

test('folder links and PC folder copies keep structure, access rules, limits, expiry and existing files', { timeout: 90000 }, async () => {
  const directory = await fixtureDirectory('pocketpc-folder-');
  const root = join(directory, 'School'), other = join(directory, 'Backup'), outside = join(directory, 'Outside');
  const trip = join(root, 'Trip');
  await mkdir(join(trip, 'Photos', 'Day 1'), { recursive: true });
  await mkdir(join(trip, 'Empty'));
  await mkdir(join(trip, '.hidden'));
  await mkdir(other); await mkdir(outside);
  const large = randomBytes(3 * 1024 * 1024 + 7);
  await writeFile(join(trip, 'plan.txt'), 'the plan');
  await writeFile(join(trip, 'Photos', 'Day 1', 'big.txt'), large);
  await writeFile(join(trip, '.hidden', 'secret.txt'), 'secret');
  await writeFile(join(trip, 'program.exe'), 'MZ');
  await writeFile(join(trip, 'fake.pdf'), 'not a pdf');
  await writeFile(join(root, 'sibling.txt'), 'not part of the share');
  await writeFile(join(outside, 'private.txt'), 'private');
  await symlink(outside, join(trip, 'linked'), 'junction').catch(() => {});
  const port = await fixturePort(), origin = 'http://127.0.0.1:' + port, key = 'folder_test_workspace_key_123456789';
  Object.assign(process.env, { POCKETPC_DB: join(directory, 'state.sqlite'), POCKETPC_AUTH_DB: join(directory, 'unused-auth.sqlite'),
    POCKETPC_CONFIG: join(directory, 'unused.json'), PORT: String(port), POCKETPC_HOST: '127.0.0.1', POCKETPC_WORKSPACE_KEY: key,
    POCKETPC_SYNC_DIR: root, POCKETPC_SYNC_DIRS: other, POCKETPC_READONLY_DIRS: '', POCKETPC_WRITEBACK: '1', POCKETPC_RECURSIVE: '1',
    POCKETPC_LIVE_BROWSE: '1', POCKETPC_DEVICE_APPROVAL: '0' });
  for (const name of ['POCKETPC_TLS_CERT', 'POCKETPC_TLS_KEY', 'POCKETPC_TLS_NAME']) delete process.env[name];
  let server, scanner, database;
  const call = async (path, owner, { method = 'GET', body, status = 200, headers = {} } = {}) => {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(origin + '/api/' + path, { method, body: raw ? body : body && JSON.stringify(body),
      headers: { Connection: 'close', ...(owner ? { Authorization: 'Bearer ' + owner } : {}), ...(body && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers } });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, path + ': ' + bytes.toString().slice(0, 300));
    return response.headers.get('Content-Type')?.includes('json') ? JSON.parse(bytes) : bytes;
  };
  try {
    ({ server, folderSync: scanner } = await import('../server.ts'));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
    database = new DatabaseSync(process.env.POCKETPC_DB);
    database.exec('PRAGMA busy_timeout=3000');
    const owner = (await call('owner', key, { method: 'POST', status: 201 })).token;
    const sync = await call('sync', owner);
    const folder = sync.folders.find(f => f.folder === 'PC / School / Trip');
    const target = sync.targets.find(t => t.folder === 'PC / Backup');

    // ---- live folder link ----
    await call('folder-shares', null, { method: 'POST', body: { source: 'live', folderId: folder.id }, status: 401 });
    await call('folder-shares', owner, { method: 'POST', body: { source: 'live', folderId: '../Outside' }, status: 409 });
    const link = await call('folder-shares', owner, { method: 'POST', body: { source: 'live', folderId: folder.id }, status: 201 });
    assert.equal(link.name, 'Trip');
    assert.equal(link.files, 2);
    const omitted = link.omitted.map(item => item.path);
    for (const path of ['.hidden', 'program.exe', 'fake.pdf']) assert(omitted.includes(path), path + ' ' + omitted);
    const manifest = await call('folder-guest/' + link.token);
    assert.deepEqual(manifest.files.map(f => f.path).sort(), ['Photos/Day 1/big.txt', 'plan.txt']);
    assert.deepEqual(manifest.directories, ['Empty', 'Photos', 'Photos/Day 1']);
    assert.equal(manifest.omitted, link.omittedCount);
    const text = JSON.stringify(manifest);
    for (const secret of [directory, 'School', 'sibling', 'secret', 'private', 'program']) assert(!text.includes(secret), secret);
    const big = manifest.files.findIndex(f => f.path.endsWith('big.txt'));
    const base = 'folder-guest/' + link.token;
    assert.equal(sha(await call(base + '/file?index=' + big)), sha(large));
    assert.equal((await call(base + '/digest?index=' + big)).sha256, sha(large));
    assert.deepEqual(await call(base + '/file?index=' + big, null, { status: 206, headers: { Range: 'bytes=1000000-' } }), large.subarray(1000000));
    for (const index of ['99', '-1', '../0', '1e0', '']) await call(base + '/file?index=' + encodeURIComponent(index), null, { status: 404 });
    await call('folder-guest/dir.unknown', null, { status: 404 });
    await call('guest/' + link.token, null, { status: 404 });
    const listed = (await call('shares', owner)).find(s => s.token === link.token);
    assert.equal(listed.file.name, 'Folder: Trip');
    // A changed file is refused instead of sending a different version.
    await writeFile(join(trip, 'plan.txt'), 'the plan, changed');
    await call(base + '/file?index=' + (1 - big), null, { status: 409 });
    // Pausing the folder stops delivery.
    const photos = sync.folders.find(f => f.folder === 'PC / School / Trip / Photos');
    await call('sync-folders/' + photos.id, owner, { method: 'POST' });
    await call(base + '/file?index=' + big, null, { status: 409 });
    await call('sync-folders/' + photos.id, owner, { method: 'DELETE' });
    await scanner.scan();
    await call('share/' + link.token, owner, { method: 'DELETE' });
    await call(base, null, { status: 404 });
    await call(base + '/file?index=' + big, null, { status: 404 });

    const expiring = await call('folder-shares', owner, { method: 'POST', body: { source: 'live', folderId: folder.id }, status: 201 });
    const later = Date.now() + 11 * 60_000, clock = mock.method(Date, 'now', () => later);
    try { await call('folder-guest/' + expiring.token, null, { status: 404 }); } finally { clock.mock.restore(); }
    // Signing out ends the live link.
    const second = (await call('owner', key, { method: 'POST', status: 201 })).token;
    const temporary = await call('folder-shares', second, { method: 'POST', body: { source: 'live', folderId: folder.id }, status: 201 });
    await call('owner', second, { method: 'DELETE' });
    await call('folder-guest/' + temporary.token, null, { status: 404 });

    // ---- browser folder ----
    const declare = (body, status = 201) => call('folder-shares', owner, { method: 'POST', status, body: { source: 'upload', name: 'Sent', ...body } });
    for (const path of ['../a.txt', '/a.txt', 'a.txt:ads', 'CON.txt', 'x/../../a.txt'])
      await declare({ files: [{ path, size: 1 }] }, 400);
    await declare({ files: [{ path: 'a.txt', size: 1 }, { path: 'A.TXT', size: 1 }] }, 400);
    await declare({ directories: ['..'], files: [] }, 400);
    for (const name of ['..', '.ssh', 'a/b', 'NUL']) await declare({ name, files: [{ path: 'a.txt', size: 1 }] }, 400);
    await declare({ files: Array.from({ length: 1001 }, (_, i) => ({ path: i + '.txt', size: 1 })) }, 413);
    await declare({ files: Array.from({ length: 42 }, (_, i) => ({ path: i + '.txt', size: 25 * 1024 * 1024 })) }, 413);
    await declare({ directories: Array.from({ length: 129 }, (_, i) => 'd' + i), files: [] }, 413);
    const draft = await declare({ directories: ['Sub', 'Sub/None'], files: [{ path: 'one.txt', size: 3 }, { path: 'virus.exe', size: 3 },
      { path: 'huge.txt', size: 26 * 1024 * 1024 }, { path: 'Sub/two.pdf', size: 3 }, { path: 'Sub/three.txt', size: 3 }] });
    assert.deepEqual(draft.files.map(f => f.index), [0, 3, 4]);
    assert.equal(draft.skippedCount, 2);
    await call('folder-guest/' + draft.token, null, { status: 404 });
    const put = (position, body, status = 200, who = owner) => call('folder-shares/' + draft.token + '/file?index=' + position, who, { method: 'PUT', body, status });
    await put(0, Buffer.from('toolong'), 409);
    await put(9, Buffer.from('one'), 404);
    const stranger = (await call('owner', key, { method: 'POST', status: 201 })).token;
    await put(0, Buffer.from('one'), 404, stranger);
    assert.equal((await put(0, Buffer.from('one'))).sha256, sha('one'));
    await put(0, Buffer.from('one'));
    await put(1, Buffer.from('bad'), 400);
    await put(2, Buffer.from('tri'));
    await call('folder-shares/' + draft.token + '/finish', owner, { method: 'POST', body: { omit: [] }, status: 409 });
    const ready = await call('folder-shares/' + draft.token + '/finish', owner, { method: 'POST', body: { omit: [1] }, status: 201 });
    assert.equal(ready.files, 2);
    const sent = await call('folder-guest/' + ready.token);
    assert.deepEqual(sent.files.map(f => f.path), ['one.txt', 'Sub/three.txt']);
    assert.deepEqual(sent.directories, ['Sub', 'Sub/None']);
    assert.equal(sent.omitted, 3);
    assert.equal((await call('folder-guest/' + ready.token + '/file?index=1')).toString(), 'tri');
    assert.equal((await call('folder-guest/' + ready.token + '/digest?index=1')).sha256, sha('tri'));
    assert(!(await call('files', owner)).some(f => f.folder === 'Shared folder'), 'staged files stay out of the workspace list');
    const staged = () => Number(database.prepare("SELECT count(*) n FROM files WHERE folder='Shared folder'").get().n);
    assert.equal(staged(), 2);

    // A read-only session can neither create folder links nor copy.
    database.prepare("UPDATE sessions SET role='viewer' WHERE token_hash=?").run(sha(stranger));
    await call('folder-shares', stranger, { method: 'POST', body: { source: 'live', folderId: folder.id }, status: 403 });
    await call('pc-folder-copies', stranger, { method: 'POST', body: {}, status: 403 });

    await call('share/' + ready.token, owner, { method: 'DELETE' });
    await call('folder-guest/' + ready.token, null, { status: 404 });
    assert.equal(staged(), 0, 'revoked staged files are removed');
    const abandoned = await declare({ files: [{ path: 'a.txt', size: 3 }] });
    await call('folder-shares/' + abandoned.token + '/file?index=0', owner, { method: 'PUT', body: Buffer.from('abc') });
    database.prepare('UPDATE folder_shares SET expires=1 WHERE id=?').run(abandoned.token);
    await call('config');
    assert.equal(staged(), 0, 'expired staged files are removed');
    for (let i = 0; i < 20; i++) await declare({ files: [{ path: 'a.txt', size: 1 }] });
    await declare({ files: [{ path: 'a.txt', size: 1 }] }, 429);
    database.exec('DELETE FROM folder_shares');

    // ---- copy on PC ----
    const copy = async (name, extra = {}) => {
      const job = await call('pc-folder-copies', owner, { method: 'POST', status: 202, body: { folderId: folder.id, target: target.id, name, requestId: id(), ...extra } });
      return until(async () => (await call('pc-copies', owner)).find(j => j.id === job.id && !['running', 'cancelling'].includes(j.state)), 'copy ' + name);
    };
    await scanner.scan();
    for (const name of ['../up', 'CON', '.hidden', 'a/b'])
      await call('pc-folder-copies', owner, { method: 'POST', status: 400, body: { folderId: folder.id, target: target.id, name, requestId: id() } });
    const finished = await copy('Trip copy');
    assert.equal(finished.state, 'completed', finished.error);
    assert.match(finished.error, /not copied/);
    const copied = join(other, 'Trip copy');
    assert.deepEqual((await readdir(copied)).sort(), ['Empty', 'Photos', 'plan.txt']);
    assert.equal(sha(await readFile(join(copied, 'Photos', 'Day 1', 'big.txt'))), sha(large));
    await writeFile(join(copied, 'plan.txt'), 'edited by owner');
    const again = await copy('Trip copy');
    assert.equal(again.state, 'failed');
    assert.equal(await readFile(join(copied, 'plan.txt'), 'utf8'), 'edited by owner');
    const inside = await copy('Inside', { target: sync.targets.find(t => t.folder === 'PC / School / Trip / Empty').id });
    assert.match(inside.error, /outside the folder/);
    assert.deepEqual(await readdir(join(trip, 'Empty')), []);
    // Cancelling after the first file leaves only whole files.
    await scanner.scan();
    let allowed = true;
    await assert.rejects(scanner.copyFolder(folder.id, target.id, 'Stopped', () => allowed, (bytes, phase) => { if (phase === 'publishing') allowed = false; }),
      error => error.incomplete?.total === 2);
    const left = await readdir(join(other, 'Stopped'), { recursive: true });
    assert(!left.some(name => name.endsWith('.part')), String(left));
    for (const name of left.filter(n => n.endsWith('.txt')))
      assert.equal(sha(await readFile(join(other, 'Stopped', name))), sha(await readFile(join(trip, name))));
  } finally {
    database?.close();
    server?.closeAllConnections?.();
    if (server?.listening) await new Promise(r => server.close(r));
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});
