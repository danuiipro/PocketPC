import { fixtureDirectory } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import fsp, { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { moveWithoutReplacing } from '../publish.ts';
import { join } from 'node:path';
import { FolderSync } from '../folder-sync.ts';
import { Storage } from '../storage.ts';

const real = { link: fsp.link, open: fsp.open, unlink: fsp.unlink };
const body = Buffer.from('returned revision '.repeat(64));
const fail = code => Object.assign(new Error(code), { code });

async function setup(t) {
  const directory = await fixtureDirectory('pocketpc-writeback-test-');
  const root = join(directory, 'approved');
  await mkdir(root);
  await writeFile(join(root, 'report.txt'), 'original');
  const db = new Storage(join(directory, 'db.sqlite'), new Map());
  const sync = new FolderSync(db, root, true);
  await sync.scan();
  db.insertFile('returned', 'shared', { name: 'report.txt', folder: 'Returns', mime: 'text/plain', bytes: body });
  const target = sync.writeTarget();
  db.db.prepare("INSERT INTO write_jobs (id, fileId, source, identity, folder) VALUES ('job0000001', 'returned', ?, ?, ?)")
    .run(target.source, target.identity, target.folder);
  t.after(() => { restore(); db.db.close(); });
  return { root, db, sync };
}
function replace(name, implementation) { mock.method(fsp, name, implementation); syncBuiltinESMExports(); }
// Makes both publication methods fail, as on a drive PocketPC cannot write safely.
function refusePublication() {
  replace('link', async () => { throw fail('EPERM'); });
  mock.method(childProcess, 'execFile', (...args) => args.at(-1)(fail('ENOTSUP')));
  syncBuiltinESMExports();
}
function restore() { mock.restoreAll(); syncBuiltinESMExports(); }
const job = db => db.db.prepare("SELECT state, finalName, error FROM write_jobs WHERE id = 'job0000001'").get();
const listing = async root => (await readdir(root)).sort();

async function assertSavedOnce(root, db) {
  const names = await listing(root);
  assert.equal(job(db).state, 'saved');
  assert.deepEqual(names, [job(db).finalName, 'report.txt'].sort());
  assert.deepEqual(await readFile(join(root, job(db).finalName)), body);
  assert.equal(await readFile(join(root, 'report.txt'), 'utf8'), 'original');
}

test('a folder without safe publication never exposes a partial copy', async t => {
  const { root, db, sync } = await setup(t);
  refusePublication();
  // Interrupts any direct write to a final filename halfway through.
  replace('open', async (path, ...rest) => {
    const handle = await real.open(path, ...rest);
    if (rest[0] === 'wx' && !path.endsWith('.part'))
      handle.writeFile = async bytes => { await handle.write(bytes.subarray(0, bytes.length >> 1)); throw fail('EIO'); };
    return handle;
  });
  await sync.scan();
  await sync.scan();
  t.diagnostic('folder after two attempts: ' + JSON.stringify(await listing(root)));
  assert.deepEqual(await listing(root), ['report.txt']);
  assert.equal(job(db).state, 'pending');
  assert.match(job(db).error, /cannot save safely/);
  restore();
  await sync.scan();
  await assertSavedOnce(root, db);
});

test('a retry removes only this job\'s leftover staging files', async t => {
  const { root, db, sync } = await setup(t);
  const own = '.pocketpc-job0000001-0123456789abcdef.part';
  const foreign = '.pocketpc-job0000002-0123456789abcdef.part';
  await writeFile(join(root, own), body.subarray(0, 10));
  await writeFile(join(root, foreign), 'another job');
  await sync.scan();
  assert.equal((await listing(root)).includes(own), false);
  assert.equal(await readFile(join(root, foreign), 'utf8'), 'another job');
  await real.unlink(join(root, foreign));
  await assertSavedOnce(root, db);
});

test('a lost receipt after publication does not create a second copy', async t => {
  const { root, db, sync } = await setup(t);
  replace('unlink', async path => { if (path.endsWith('.part')) throw fail('EBUSY'); return real.unlink(path); });
  const receipt = mock.method(db, 'completeWrite', () => { throw new Error('interrupted'); });
  await sync.scan();
  t.diagnostic('folder after interruption: ' + JSON.stringify(await listing(root)));
  assert.equal(job(db).state, 'pending');
  receipt.mock.restore();
  restore();
  await sync.scan();
  await assertSavedOnce(root, db);
});

test('a blocked return moves to another folder and the first one never saves it', async t => {
  const { root, db, sync } = await setup(t);
  const other = join(root, '..', 'other');
  await mkdir(other);
  const second = new FolderSync(db, await fsp.realpath(other), true);
  await second.scan();
  assert.equal(db.retargetWrite('job0000001', second.writeTarget()), false);
  refusePublication();
  await sync.scan();
  assert.equal(db.writeJobs()[0].blocked, 1);
  assert.equal(db.retargetWrite('job0000001', sync.writeTarget()), false);
  assert.equal(db.retargetWrite('job0000001', second.writeTarget()), true);
  restore();
  await sync.scan();
  await second.scan();
  await sync.scan();
  assert.deepEqual(await listing(root), ['report.txt']);
  assert.deepEqual(await listing(other), ['report.txt']);
  assert.deepEqual(await readFile(join(other, 'report.txt')), body);
  assert.equal(job(db).state, 'saved');
});

const windows = { skip: process.platform !== 'win32' && 'Windows only' };

test('the move used without hard links never replaces a file', windows, async () => {
  const directory = await fixtureDirectory('pocketpc-move-test-');
  const from = join(directory, "from it's $(x).part"), to = join(directory, 'to [1] & more.txt');
  await writeFile(from, body);
  await writeFile(to, 'keep');
  await assert.rejects(moveWithoutReplacing(from, to));
  assert.equal(await readFile(to, 'utf8'), 'keep');
  await real.unlink(to);
  await moveWithoutReplacing(from, to);
  assert.deepEqual(await readFile(to), body);
  assert.deepEqual(await listing(directory), ['to [1] & more.txt']);
});

test('returns and PC copies work without hard links and leave no partial file', windows, async t => {
  const { root, db, sync } = await setup(t);
  const source = join(root, '..', 'source');
  await mkdir(source);
  await writeFile(join(source, 'slides.txt'), body);
  const from = new FolderSync(db, await fsp.realpath(source), false, undefined, undefined, true);
  await from.scan(100);
  replace('link', async () => { throw fail('EPERM'); });
  await sync.scan();
  assert.equal(job(db).state, 'saved');
  const copy = name => sync.copyOpened(from, from.liveFiles()[0].id, name, sync.writeTarget().identity, () => true, () => {});
  await copy('slides.txt');
  assert.deepEqual(await readFile(join(root, 'slides.txt')), body);
  await assert.rejects(copy('slides.txt'), /already exists/);
  mock.method(childProcess, 'execFile', (...args) => args.at(-1)(fail('EIO')));
  syncBuiltinESMExports();
  await assert.rejects(copy('second.txt'));
  assert.deepEqual(await listing(root), [job(db).finalName, 'report.txt', 'slides.txt'].sort());
});

test('cleanup after a copy removes only a proven copy', windows, async t => {
  const { root, db, sync } = await setup(t);
  const source = join(root, '..', 'source');
  await mkdir(source);
  await writeFile(join(source, 'slides.txt'), body);
  const from = new FolderSync(db, await fsp.realpath(source), false, undefined, undefined, true);
  await from.scan(100);
  const destination = join(root, 'slides.txt'), other = Buffer.alloc(body.length, 66);
  let allowed = true, afterMove;
  const copy = () => sync.copyOpened(from, from.liveFiles()[0].id, 'slides.txt', sync.writeTarget().identity, () => allowed, () => {});
  replace('link', async () => { throw fail('EPERM'); });
  const execFile = childProcess.execFile;
  mock.method(childProcess, 'execFile', (...args) => {
    const done = args.pop();
    return execFile(...args, async (...result) => { await afterMove(); done(...result); });
  });
  syncBuiltinESMExports();
  // Cancelled right after the rename, while another file has taken the name:
  // with different bytes and with the very same bytes.
  for (const bytes of [other, body]) {
    allowed = true;
    afterMove = async () => { allowed = false; await real.unlink(destination); await writeFile(destination, bytes); };
    await copy();
    assert.deepEqual(await readFile(destination), bytes);
    await real.unlink(destination);
  }
  // Cancelling before the rename leaves nothing behind.
  allowed = true;
  replace('link', async () => { allowed = false; throw fail('EPERM'); });
  await assert.rejects(copy(), /cancelled/);
  assert.deepEqual((await listing(root)).filter(name => name === 'slides.txt' || name.startsWith('.pocketpc-copy-')), []);
});
