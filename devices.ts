import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readConfig } from './config.ts';
import { authPath } from './auth.ts';

// Local terminal only: this command is never exposed through the HTTP server.
const config = readConfig();
const key = process.env.POCKETPC_WORKSPACE_KEY ?? config?.workspaceKey;
const approval = process.env.POCKETPC_DEVICE_APPROVAL !== undefined ? process.env.POCKETPC_DEVICE_APPROVAL === '1' : Boolean(config?.deviceApproval);
const filename = process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url));
const [action = 'list', code] = process.argv.slice(2);
if (existsSync(authPath())) throw new Error('Authenticator sign-in is enabled. Local device approval is no longer required.');
if (!approval || !key || !existsSync(filename)) throw new Error('Start PocketPC with local device approval enabled first.');
if (!['list','approve','deny'].includes(action) || (action !== 'list' && !/^\d{6}$/.test(code ?? '')))
  throw new Error('Use npm run devices -- list | approve CODE | deny CODE');
const scope = createHash('sha256').update(key).digest('hex');
const db = new DatabaseSync(filename);
try {
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON');
  const now = Date.now();
  if (action === 'list') {
    const requests = db.prepare('SELECT approvalCode AS code, deviceName AS device, expires FROM sessions WHERE workspace = ? AND mode_key = ? AND approvalCode IS NOT NULL AND expires > ? ORDER BY createdAt').all('shared', scope, now);
    if (!requests.length) console.log('No pending requests.');
    else for (const row of requests) console.log(row.code + '  ' + row.device + '  expires ' + new Date(Number(row.expires)).toLocaleTimeString());
    console.log('Approve only a code visible on your own device.');
  } else {
    db.exec('BEGIN IMMEDIATE');
    try {
      let result;
      if (action === 'approve') {
        const active = Number(db.prepare('SELECT count(*) AS n FROM sessions WHERE workspace = ? AND mode_key = ? AND approvedAt > 0 AND expires > ?').get('shared', scope, now)!.n);
        if (active >= 64) throw new Error('Device limit reached. Disconnect an existing device first.');
        result = db.prepare('UPDATE sessions SET approvalCode = NULL, approvedAt = ?, lastSeen = ?, expires = ? WHERE workspace = ? AND mode_key = ? AND approvalCode = ? AND expires > ?')
          .run(now, now, now + 7 * 24 * 60 * 60_000, 'shared', scope, code!, now);
      } else result = db.prepare('DELETE FROM sessions WHERE workspace = ? AND mode_key = ? AND approvalCode = ? AND expires > ?').run('shared', scope, code!, now);
      if (result.changes === 1) {
        db.prepare('INSERT INTO audit_events (scope, kind, detail, created) VALUES (?, ?, ?, ?)').run(scope, 'device', action === 'approve' ? 'Local PC approved a device request.' : 'Local PC denied a device request.', now);
        db.exec('DELETE FROM audit_events WHERE id NOT IN (SELECT id FROM audit_events ORDER BY id DESC LIMIT 1000)');
      }
      db.exec('COMMIT');
      if (result.changes !== 1) { console.error('No matching unexpired request.'); process.exitCode = 1; }
      else console.log(action === 'approve' ? 'Device approved.' : 'Request denied.');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
} finally { db.close(); }
