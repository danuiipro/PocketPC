import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Storage } from './storage.ts';

const filename = process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url));
if (!existsSync(filename)) console.log('There is no PocketPC database to compact.');
else {
  const bytes = () => [filename, filename + '-wal', filename + '-shm'].filter(existsSync).reduce((sum, path) => sum + statSync(path).size, 0);
  const before = bytes();
  // Storage acquires the same exclusive process lease as the server.
  // No original Windows folders or files are accessed.
  const storage = new Storage(filename, new Map());
  try {
    storage.prune();
    storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { storage.close(); }
  console.log('Database storage before: ' + (before / 1024 / 1024).toFixed(1) + ' MB');
  console.log('Database storage after: ' + (bytes() / 1024 / 1024).toFixed(1) + ' MB');
  console.log('Compaction preserves remaining workspace files and settings.');
}
