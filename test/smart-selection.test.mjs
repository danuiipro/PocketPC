import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { fixtureDirectory } from './fixtures.mjs';
import { defaultPolicy, main, nameRejection, attributeRejection, parseSettings, recalculate, scan, select, windowsProvider } from '../smart-selection.ts';

const windows = { skip: process.platform !== 'win32' && 'Windows file attributes required' };
const moduleFile = fileURLToPath(new URL('../smart-selection.ts', import.meta.url));
const old = new Date('2030-01-01T00:00:00Z');
const asOf = Date.parse('2030-02-01T00:00:00Z');

// Only synthetic files: an approved folder and a sibling that must never be selected.
async function fixture(t) {
  const base = await fixtureDirectory('pocketpc-selection-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'approved'), outside = join(base, 'outside');
  await mkdir(root); await mkdir(outside);
  const put = async (path, text = 'synthetic', time = old) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    await utimes(path, time, time);
    return path;
  };
  const policy = { ...defaultPolicy(), trustedBase: base };
  const settings = (extra = {}) => parseSettings({ version: 1, roots: [root], budgetBytes: 1000, maxItems: 100, maxFileBytes: 1000, settleSeconds: 0, ...extra });
  return { base, root, outside, put, policy, settings };
}
const names = (scanned, root) => scanned.candidates.map(file => relative(root, file.path).replaceAll('\\', '/')).sort();
const powershell = command => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
};
const quote = path => "'" + path.replaceAll("'", "''") + "'";

test('names, attributes and settings are denied by default when unsafe', () => {
  for (const name of ['.env', '.ssh', '.git', 'id_rsa', 'id_ed25519.pub', 'server.pem', 'vault.kdbx', 'Passwords.xlsx', 'recovery codes.txt',
    'client_secret_1.json', 'api-token.txt', 'пароли.txt', '~$report.docx', 'movie.part', 'desktop.ini', 'data.sqlite', 'NUL.txt', 'trail.', 'a\u202ecod.exe'])
    assert(nameRejection(name, false), name);
  for (const name of ['AppData', 'node_modules', '$Recycle.Bin', 'Program Files', 'Temp', 'keys']) assert(nameRejection(name, true), name);
  assert.equal(nameRejection('Lecture 3 slides.pptx', false), null);
  for (const bits of [0x2, 0x4, 0x100, 0x400, 0x1000, 0x40000, 0x400000]) assert(attributeRejection(bits | 0x20), String(bits));
  assert.equal(attributeRejection(0x20), null);
});

test('settings reject ambiguous paths, streams, network forms, overlap and unknown keys', windows, () => {
  const good = { version: 1, roots: ['D:\\School'], budgetBytes: 1, maxItems: 1, maxFileBytes: 1 };
  parseSettings(good);
  for (const path of ['School', '\\\\server\\share', '\\\\?\\C:\\x', 'D:\\a\\..\\b', 'D:\\a\\file.txt:stream', 'D:\\a \\b', 'D:\\a.\\b', 'D:\\NUL'])
    assert.throws(() => parseSettings({ ...good, roots: [path] }), path);
  assert.throws(() => parseSettings({ ...good, pins: ['D:\\School\\a.txt::$DATA'] }));
  assert.throws(() => parseSettings({ ...good, roots: ['D:\\School', 'd:\\school\\sub'] }), /overlap/);
  assert.throws(() => parseSettings({ ...good, upload: true }));
  assert.throws(() => parseSettings({ ...good, budgetBytes: -1 }));
});

test('unsafe roots are refused, including by the real command line', windows, async t => {
  const f = await fixture(t);
  await f.put(join(f.outside, 'other.pdf'));
  await symlink(f.outside, join(f.base, 'junction-root'), 'junction');
  await mkdir(join(f.outside, 'child'));
  await mkdir(join(f.base, '.hidden'));
  const reasons = async (roots, policy = f.policy) => (await scan(f.settings({ roots }), { policy })).roots.map(item => item.reason);
  assert.deepEqual(await reasons([join(f.base, 'junction-root')]), ['link-or-not-a-folder']);
  assert.deepEqual(await reasons([join(f.base, 'junction-root', 'child')]), ['link-or-not-a-folder']);
  assert.deepEqual(await reasons([join(f.base, '.hidden')]), ['sensitive-path']);
  assert.deepEqual(await reasons([join(f.base, 'absent')]), ['unavailable']);
  const real = defaultPolicy();
  assert.deepEqual(await reasons([process.env.SystemRoot], real), ['system-or-private-location']);
  assert.deepEqual(await reasons([real.home], real), ['home-folder']);
  assert.deepEqual(await reasons([real.home.slice(0, 3)], real), ['drive-root']);
  const config = await f.put(join(f.base, 'settings.json'), JSON.stringify({ version: 1, roots: [f.outside], budgetBytes: 100, maxItems: 5, maxFileBytes: 100 }));
  const run = spawnSync(process.execPath, [moduleFile, '--settings', config], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /system-or-private-location/);
  assert.match(run.stdout, /Eligible files: 0\./);
  assert(!run.stdout.includes('other.pdf'));
});

test('only safe files inside the approved folder become candidates and sources stay unchanged', windows, async t => {
  const f = await fixture(t);
  const good = await f.put(join(f.root, 'notes.pdf'));
  await f.put(join(f.root, 'Курс', 'слайды.pptx'));
  await writeFile(good + ':extra', 'stream bytes are not counted');
  await utimes(good, old, old);
  for (const name of ['.env', 'id_rsa', 'passwords.txt', 'draft.tmp', '.git/config', 'node_modules/a.js', 'AppData/b.txt']) await f.put(join(f.root, name));
  for (const name of ['HEAD', 'objects/x', 'refs/y', 'notes.txt']) await f.put(join(f.root, 'bare', name));
  const hidden = await f.put(join(f.root, 'hidden.txt')), system = await f.put(join(f.root, 'system.txt'));
  const offline = await f.put(join(f.root, 'offline.txt')), temporary = await f.put(join(f.root, 'temporary.txt'));
  await f.put(join(f.root, 'hidden-folder', 'inside.txt'));
  powershell(`[IO.File]::SetAttributes(${quote(hidden)},'Hidden'); [IO.File]::SetAttributes(${quote(system)},'System'); ` +
    `[IO.File]::SetAttributes(${quote(offline)},'Offline'); [IO.File]::SetAttributes(${quote(temporary)},'Temporary'); ` +
    `[IO.File]::SetAttributes(${quote(join(f.root, 'hidden-folder'))},'Hidden,Directory')`);
  const secret = await f.put(join(f.outside, 'outside.pdf'));
  await symlink(f.outside, join(f.root, 'linked'), 'junction');
  await link(secret, join(f.root, 'alias.pdf'));
  try { await symlink(secret, join(f.root, 'file-link.pdf'), 'file'); } catch (error) { if (error.code !== 'EPERM') throw error; t.diagnostic('file symlinks need privilege'); }
  const snapshot = async () => Promise.all([good, secret].map(async path => [createHash('sha256').update(await readFile(path)).digest('hex'), (await stat(path)).mtimeMs]));
  const before = await snapshot(), listing = (await readdir(f.base, { recursive: true })).sort();
  const scanned = await scan(f.settings(), { policy: f.policy });
  assert.deepEqual(names(scanned, f.root), ['notes.pdf', 'Курс/слайды.pptx']);
  assert.equal(scanned.candidates[0].size, 'synthetic'.length);
  assert.equal(scanned.skipped['hard-link'], 1);
  assert(scanned.skipped['link-or-reparse'] >= 1);
  assert.equal(scanned.skipped['online-placeholder'], 1);
  assert.equal(scanned.skipped['git-history'], 1);
  assert(scanned.candidates.every(file => file.fileId));
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await readdir(f.base, { recursive: true })).sort(), listing);
});

test('placeholders are never touched and case-ambiguous names are refused', windows, async t => {
  const f = await fixture(t);
  await f.put(join(f.root, 'here.txt'));
  const provider = {
    attributes: paths => windowsProvider.attributes(paths),
    list: async directories => (await windowsProvider.list(directories)).map(listing => ({ entries: [...listing.entries,
      // Neither of these exists, so any attempt to open or stat one would be counted differently.
      { name: 'cloud.pdf', attributes: 0x400020, size: 5 }, { name: 'recall.pdf', attributes: 0x40020, size: 5 },
      { name: 'Case.txt', attributes: 0x20, size: 1 }, { name: 'case.txt', attributes: 0x20, size: 1 }] })),
  };
  const scanned = await scan(f.settings(), { policy: f.policy, provider });
  assert.deepEqual(names(scanned, f.root), ['here.txt']);
  assert.equal(scanned.skipped['online-placeholder'], 2);
  assert.equal(scanned.skipped['ambiguous-name'], 2);
  assert.equal(scanned.skipped['locked-or-inaccessible'], undefined);
});

test('locked, changing and recently written files are left out', windows, async t => {
  const f = await fixture(t);
  const locked = await f.put(join(f.root, 'locked.txt'));
  await f.put(join(f.root, 'steady.txt'));
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$s=[IO.File]::Open(${quote(locked)},'Open','ReadWrite','None'); [Console]::Out.WriteLine('ready'); [void][Console]::In.ReadLine(); $s.Close()`],
    { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')), windowsHide: true });
  try {
    await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('exit', reject); });
    const scanned = await scan(f.settings(), { policy: f.policy });
    assert.deepEqual(names(scanned, f.root), ['steady.txt']);
    assert.equal(scanned.skipped['locked-or-inaccessible'], 1);
  } finally {
    const closed = new Promise(resolve => holder.once('close', resolve));
    holder.stdin.end('\n'); await closed;
  }
  await f.put(join(f.root, 'fresh.txt'), 'x', new Date());
  const settled = await scan(f.settings({ settleSeconds: 3600 }), { policy: f.policy });
  assert(!names(settled, f.root).includes('fresh.txt'));
  assert.equal(settled.skipped.changing, 1);
});

test('races during a scan fail closed: change, rename, junction swap and disconnect', windows, async t => {
  const f = await fixture(t);
  const changed = await f.put(join(f.root, 'changed.txt')), renamed = await f.put(join(f.root, 'renamed.txt'));
  await f.put(join(f.root, 'sub', 'swapped.txt'));
  await f.put(join(f.outside, 'swapped.txt'));
  await f.put(join(f.root, 'steady.txt'));
  const scanned = await scan(f.settings(), { policy: f.policy, beforeRevalidate: async () => {
    await appendFile(changed, 'more');
    await rename(renamed, join(f.root, 'renamed-after.txt'));
    await rename(join(f.root, 'sub'), join(f.base, 'moved-sub'));
    await symlink(f.outside, join(f.root, 'sub'), 'junction');
  } });
  assert.deepEqual(names(scanned, f.root), ['steady.txt']);
  assert.equal(scanned.skipped.changing, 3);
  const gone = await scan(f.settings(), { policy: f.policy, beforeRevalidate: () => rename(f.root, join(f.base, 'disconnected')) });
  assert.deepEqual(gone.candidates, []);
  assert.equal(gone.roots[0].reason, 'changed-or-disconnected');
  await assert.rejects(scan(f.settings({ roots: [f.outside] }), { policy: f.policy, maxEntries: 0 }), /too many/);
});

const root = 'D:\\School';
const file = (name, size, day, fileId = name) => ({ path: `${root}\\${name}`, size, modified: Date.parse(`2030-01-${day}T00:00:00Z`), fileId });
const scannedOf = candidates => ({ candidates, skipped: {}, roots: [{ path: root, ok: true }] });
const config = extra => parseSettings({ version: 1, roots: [root], budgetBytes: 100, maxItems: 10, maxFileBytes: 80, ...extra });
const picked = set => set.selected.map(item => item.path.slice(root.length + 1));

test('recency and weighted sets share pins, exclusions, limits and budget deterministically', windows, () => {
  const candidates = [file('pin.zip', 40, '01'), file('new.zip', 40, '30'), file('used.pdf', 40, '10'), file('big.pdf', 90, '31'),
    file('excluded.pdf', 1, '31'), file('tie-b.bin', 10, '05'), file('tie-a.bin', 10, '05')];
  const events = ['open', 'send'].map(action => ({ path: `${root}\\used.pdf`, action, at: '2030-01-31T12:00:00Z' }));
  const settings = config({ pins: [`${root}\\pin.zip`], exclusions: [`${root}\\excluded.pdf`], events });
  const result = select(scannedOf(candidates), settings, asOf);
  assert.equal(result.status, 'ok');
  assert.deepEqual(picked(result.recency), ['pin.zip', 'new.zip', 'tie-a.bin', 'tie-b.bin']);
  assert.deepEqual(picked(result.weighted), ['pin.zip', 'used.pdf', 'tie-a.bin', 'tie-b.bin']);
  assert(result.weighted.selected.every(item => item.reasons.length));
  assert(result.recency.bytes <= 100 && result.weighted.bytes <= 100);
  assert.deepEqual(select(scannedOf([...candidates].reverse()), settings, asOf), result);
  assert.equal(select(scannedOf(candidates), config({ maxItems: 2 }), asOf).recency.selected.length, 2);
  const stray = select(scannedOf([{ path: 'D:\\Other\\x.pdf', size: 1, modified: 0, fileId: null }]), config({}), asOf);
  assert.deepEqual([...stray.recency.selected, ...stray.weighted.selected], []);
});

test('pins that cannot be honoured are reported and never silently dropped', windows, () => {
  const candidates = [file('a.pdf', 60, '01'), file('b.pdf', 60, '02'), file('huge.pdf', 90, '03')];
  for (const extra of [{ pins: [`${root}\\a.pdf`, `${root}\\b.pdf`] }, { pins: [`${root}\\a.pdf`], maxItems: 0 },
    { pins: [`${root}\\huge.pdf`] }, { pins: ['D:\\Else\\a.pdf'] }, { pins: [`${root}\\a.pdf`], exclusions: [`${root}\\a.pdf`] }]) {
    const result = select(scannedOf(candidates), config(extra), asOf);
    assert.equal(result.status, 'conflict', JSON.stringify(extra));
    assert(result.problems.length);
    assert.deepEqual([result.recency.selected, result.weighted.selected], [[], []]);
  }
  const missing = select(scannedOf(candidates), config({ pins: [`${root}\\gone.pdf`] }), asOf);
  assert.equal(missing.status, 'attention');
  assert.match(missing.problems[0].reason, /missing/);
});

test('file IDs follow renames and an unconfirmed or replaced identity starts as new', windows, () => {
  const event = (path, fileId) => ({ path: `${root}\\${path}`, action: 'send', at: '2030-01-31T00:00:00Z', fileId });
  const score = (candidate, item) => select(scannedOf([candidate]), config({ events: [item] }), asOf);
  assert.equal(score(file('renamed.bin', 1, '01', '1:2'), event('before.bin', '1:2')).ignoredEvents, 0);
  assert.equal(score(file('same.bin', 1, '01', '1:3'), event('same.bin', '1:2')).ignoredEvents, 1);
  assert.equal(score(file('same.bin', 1, '01', null), event('same.bin', '1:2')).ignoredEvents, 1);
});

test('the preview prints locally, reports conflicts and recalculates on changes', windows, async t => {
  const f = await fixture(t);
  const pinned = await f.put(join(f.root, 'a.pdf'), 'a'.repeat(20));
  const settingsFile = await f.put(join(f.base, 'settings.json'), JSON.stringify({ version: 1, roots: [f.root], pins: [pinned], budgetBytes: 100, maxItems: 5, maxFileBytes: 100, settleSeconds: 0 }));
  let out = '';
  assert.equal(await main(['--settings', settingsFile, '--as-of', '2030-02-01T00:00:00Z'], { policy: f.policy }, text => { out += text; }), 0);
  assert.match(out, /Nothing was uploaded/);
  assert.match(out, /recency: 1 files, 20 bytes/);
  assert.match(out, /weighted-v1: 1 files/);
  await writeFile(pinned, 'a'.repeat(200));
  assert.equal(await main(['--settings', settingsFile], { policy: f.policy }, () => {}), 3);
  assert.equal(await main([], {}, () => {}), 2);

  let runs = 0;
  const waitFor = async count => { for (let i = 0; i < 200 && runs < count; i++) await new Promise(done => setTimeout(done, 25)); assert(runs >= count, `runs ${runs}`); };
  const stop = recalculate([f.root], async () => { runs++; }, 100, 60_000, assert.fail);
  try {
    for (let i = 0; i < 5; i++) await writeFile(join(f.root, `burst-${i}.txt`), 'x');
    await waitFor(1);
    await new Promise(done => setTimeout(done, 300));
    assert.equal(runs, 1);
  } finally { stop(); }
  const stopPeriodic = recalculate([join(f.base, 'absent')], async () => { runs++; }, 10, 50, assert.fail);
  try { await waitFor(3); } finally { stopPeriodic(); }
});

test('the module has no network or content-reading imports beyond its settings file', async () => {
  const source = await readFile(moduleFile, 'utf8');
  assert.doesNotMatch(source, /node:(net|http|https|http2|dgram|tls)|fetch\(|createReadStream|handle\.read|writeFile|unlink\(|rename\(/);
  assert.equal(source.match(/readFile\(/g).length, 1);
});
