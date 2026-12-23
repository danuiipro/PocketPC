import assert from 'node:assert/strict';
import { test } from 'node:test';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FolderSync } from '../folder-sync.ts';
import { Storage } from '../storage.ts';
import { moveWithoutReplacing } from '../publish.ts';

// Runs only against a real drive without hard links; CI mounts an exFAT volume.
const drive = process.env.POCKETPC_EXFAT_DIR;

test('returns and PC copies on a real exFAT volume', { skip: !drive && 'Set POCKETPC_EXFAT_DIR' }, async t => {
  const root = await realpath(await mkdtemp(join(drive, 'pocketpc-')));
  const local = await realpath(await mkdtemp(join(tmpdir(), 'pocketpc-exfat-')));
  const db = new Storage(join(local, 'db.sqlite'), new Map());
  t.after(async () => { db.db.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(join(root, 'report.txt'), 'original');
  await assert.rejects(link(join(root, 'report.txt'), join(root, 'linked.txt')), 'this volume must not support hard links');

  await writeFile(join(root, 'from.txt'), 'new');
  await assert.rejects(moveWithoutReplacing(join(root, 'from.txt'), join(root, 'report.txt')));
  assert.equal(await readFile(join(root, 'report.txt'), 'utf8'), 'original');
  await rm(join(root, 'from.txt'));

  const body = Buffer.alloc(3 * 1024 * 1024 + 7, 65);
  const sync = new FolderSync(db, root, true);
  await sync.scan();
  db.insertFile('returned', 'shared', { name: 'report.txt', folder: 'Returns', mime: 'text/plain', bytes: body });
  db.queueWrite('returned', sync.writeTarget());
  await sync.scan();
  const job = db.writeJobs()[0];
  assert.equal(job.state, 'saved', job.error);
  assert.deepEqual(await readFile(join(root, job.finalName)), body);
  assert.equal(await readFile(join(root, 'report.txt'), 'utf8'), 'original');

  const source = join(local, 'source');
  await mkdir(source);
  await writeFile(join(source, 'slides.txt'), body);
  const from = new FolderSync(db, source, false, undefined, undefined, true);
  await from.scan(100);
  await sync.copyOpened(from, from.liveFiles()[0].id, 'slides.txt', sync.writeTarget().identity, () => true, () => {});
  assert.deepEqual(await readFile(join(root, 'slides.txt')), body);
  assert.deepEqual((await readdir(root)).sort(), [job.finalName, 'report.txt', 'slides.txt'].sort());
});
