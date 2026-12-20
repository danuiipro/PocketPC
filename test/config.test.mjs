import { fixtureDirectory } from './fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Storage } from '../storage.ts';
import { configuredFolders } from '../folder-sync.ts';
import { saveConfig, readConfig } from '../config.ts';

test('setup persists chosen folders and only one instance uses the database', async () => {
  const directory = await fixtureDirectory('pocketpc-config-test-');
  const config = join(directory, 'config.json');
  const db = join(directory, 'state.sqlite');
  process.env.POCKETPC_CONFIG = config;
  let storage;
  try {
    assert.equal(readConfig(), undefined);
    const first = join(directory, 'School');
    const second = join(directory, 'Pictures');
    assert.deepEqual(configuredFolders(first, first + ';' + second), [first, second]);
    assert.deepEqual(configuredFolders(undefined, '"' + first + '"; "' + second + '"'), [first, second]);
    assert.throws(() => configuredFolders('relative'), /absolute/);
    assert.throws(() => configuredFolders(first, join(second, 'School')), /distinct/);
    const settings = { directories: [first, second], writeback: true, host: '127.0.0.1', port: 4190, workspaceKey: 'test_key_only_123456789012345678' };
    saveConfig(settings);
    assert.deepEqual(readConfig(), settings);
    saveConfig({ ...settings, writeback: false });
    assert.equal(readConfig().writeback, false);
    storage = new Storage(db, new Map());
    assert.throws(() => new Storage(db, new Map()), /already using this database/);
    storage.close(); storage = undefined;
    storage = new Storage(db, new Map());
    assert.ok(storage);
    storage.close(); storage = undefined;
    const url = new URL('../storage.ts', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import { Storage } from ' + JSON.stringify(url) + ';new Storage(' + JSON.stringify(db) + ', new Map());process.exit(0);'], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    // Simulate process termination without releasing the lease.
    storage = new Storage(db, new Map());
    assert.ok(storage);
  } finally {
    storage?.close();
    for (const path of [config, db, db + '-wal', db + '-shm']) await rm(path, { force: true });
    await rmdir(directory);
  }
});

test('guided setup saves a usable localhost configuration after explicit confirmation', { timeout: 15000 }, async () => {
  const directory = await fixtureDirectory('pocketpc-setup-test-');
  const folder = join(directory, 'Documents');
  const config = join(directory, 'config.json');
  await mkdir(folder);
  const env = { ...process.env, POCKETPC_CONFIG: config, POCKETPC_SYNC_DIR: '', POCKETPC_SYNC_DIRS: '',
    POCKETPC_WORKSPACE_KEY: 'setup_test_key_123456789012', PORT: '4190' };
  let child;
  try {
    child = spawn(process.execPath, [fileURLToPath(new URL('../setup.ts', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const prompts = [
      ['Enter absolute folder paths', '"' + folder + '"'],
      ['Allow approved phone uploads', 'y'],
      ['Include nested subfolders', 'y'],
      ['Browse PC files on demand', 'n'],
      ['Keep any folders read-only?', ''],
      ['Choose connection', '0'],
      ['Port [', '4190'],
      ['Require local PC approval', 'n'],
      ['Save these settings?', 'y'],
    ];
    let output = '', index = 0, stderr = '';
    child.stdout.on('data', bytes => {
      output += bytes.toString();
      if (index < prompts.length && output.includes(prompts[index][0])) {
        child.stdin.write(prompts[index][1] + '\n'); index++;
      }
    });
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      const timeout = setTimeout(() => { child.kill(); reject(new Error('Setup wizard timed out')); }, 10000);
      child.on('exit', code => { clearTimeout(timeout); resolve(code); });
    });
    assert.equal(code, 0, stderr);
    assert.equal(index, prompts.length);
    process.env.POCKETPC_CONFIG = config;
    assert.deepEqual(readConfig(), { directories: [folder], writeback: true, recursive: true, liveBrowse: false, readOnlyDirectories: [], host: '127.0.0.1', port: 4190, workspaceKey: env.POCKETPC_WORKSPACE_KEY, deviceApproval: false });
  } finally {
    if (child?.exitCode === null) child.kill();
    await rm(config, { force: true });
    await rmdir(folder);
    await rmdir(directory);
  }
});
