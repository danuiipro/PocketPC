import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { readConfig } from './config.ts';
import { AuthStore, authPath } from './auth.ts';
import { accessSettings, accessScope, connectionProfile, remoteIdleMinutes } from './network-policy.ts';

// Local terminal only: this command is never exposed through the HTTP server.
const usage = 'Use npm run devices -- list | approve CODE | deny CODE | revoke ID';
const noRequest = 'No matching unexpired request.';
type Session = { id: string; code: string | null; device: string; role: string; created: number; lastSeen: number; expires: number };

// Read settings for every operation so that a menu left open cannot act on an old scope.
function openWorkspace() {
  const settings = accessSettings(readConfig(), process.env);
  if (!settings.workspaceKey) throw new Error('No workspace key is saved. Run PocketPC setup first.');
  const filename = process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url));
  if (!existsSync(filename)) throw new Error('No workspace data yet. Start PocketPC once, then try again.');
  const auth = existsSync(authPath()) ? new AuthStore(authPath()) : undefined;
  const generation = auth?.generation;
  auth?.close();
  const endpoint = connectionProfile(settings.host, settings.port, Boolean(settings.tlsCert && settings.tlsKey), settings.tlsName,
    generation !== undefined, settings.remoteMode, settings.peers, null).endpoint;
  const { baseScope, scope } = accessScope(settings.workspaceKey, generation,
    settings.remoteMode ? { endpoint, policy: { host: settings.host, peers: settings.peers } } : undefined);
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON');
    if (generation === undefined && db.prepare("SELECT value FROM sync_preferences WHERE key='auth-required'").get()?.value === '1')
      throw new Error('Authenticator database is missing. Restore it or recover locally before managing devices.');
  } catch (error) { db.close(); throw error; }
  const mode = generation !== undefined ? 'authenticator' : settings.deviceApproval ? 'approval' : 'key';
  return { db, scope, baseScope, mode };
}
type Workspace = ReturnType<typeof openWorkspace>;

function withWorkspace<T>(work: (workspace: Workspace) => T): T {
  const workspace = openWorkspace();
  try { return work(workspace); }
  finally { workspace.db.close(); }
}

const columns = 'SELECT deviceId AS id, approvalCode AS code, deviceName AS device, role, createdAt AS created, lastSeen, expires FROM sessions WHERE workspace = ? AND mode_key = ? AND expires > ?';
function pendingRequests({ db, scope, mode }: Workspace) {
  if (mode !== 'approval') return [];
  return db.prepare(columns + ' AND approvalCode IS NOT NULL ORDER BY createdAt').all('shared', scope, Date.now()) as unknown as Session[];
}
function activeSessions({ db, scope, mode }: Workspace) {
  const now = Date.now();
  return db.prepare(columns + ' AND approvalCode IS NULL AND (? = 0 OR approvedAt > 0) AND (peer IS NULL OR lastSeen > ?) ORDER BY lastSeen DESC')
    .all('shared', scope, now, mode === 'key' ? 0 : 1, now - remoteIdleMinutes * 60_000) as unknown as Session[];
}

function change({ db, baseScope }: Workspace, detail: string, missing: string, operation: (now: number) => number | bigint) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    if (Number(operation(now)) !== 1) throw new Error(missing);
    db.prepare('INSERT INTO audit_events (scope, kind, detail, created) VALUES (?, ?, ?, ?)').run(baseScope, 'device', detail, now);
    db.exec('DELETE FROM audit_events WHERE id NOT IN (SELECT id FROM audit_events ORDER BY id DESC LIMIT 1000)');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function requireApprovalMode({ mode }: Workspace) {
  if (mode === 'authenticator') throw new Error('Authenticator sign-in is enabled. Local device approval is not used.');
  if (mode !== 'approval') throw new Error('Local device approval is off, so there are no requests to approve or deny.');
}

function decide(action: 'approve' | 'deny', code: string) {
  withWorkspace(workspace => {
    requireApprovalMode(workspace);
    const { db, scope } = workspace;
    change(workspace, action === 'approve' ? 'Local PC approved a device request.' : 'Local PC denied a device request.', noRequest, now => {
      if (action === 'deny')
        return db.prepare('DELETE FROM sessions WHERE workspace = ? AND mode_key = ? AND approvalCode = ? AND expires > ?').run('shared', scope, code, now).changes;
      const active = Number(db.prepare('SELECT count(*) AS n FROM sessions WHERE workspace = ? AND mode_key = ? AND approvedAt > 0 AND expires > ?').get('shared', scope, now)!.n);
      if (active >= 64) throw new Error('Device limit reached. Revoke an existing device first.');
      return db.prepare('UPDATE sessions SET approvalCode = NULL, approvedAt = ?, lastSeen = ?, expires = ? WHERE workspace = ? AND mode_key = ? AND approvalCode = ? AND expires > ?')
        .run(now, now, now + 7 * 24 * 60 * 60_000, 'shared', scope, code, now).changes;
    });
  });
  console.log(action === 'approve' ? 'Device approved.' : 'Request denied.');
}

function revoke(id: string) {
  const mode = withWorkspace(workspace => {
    const { db, scope, mode } = workspace;
    change(workspace, 'Local PC revoked a device session.', 'No matching active session.', () =>
      db.prepare('DELETE FROM sessions WHERE workspace = ? AND mode_key = ? AND deviceId = ? AND approvalCode IS NULL').run('shared', scope, id).changes);
    return mode;
  });
  console.log('Session revoked. That browser is disconnected.');
  console.log(mode === 'authenticator' ? 'It can sign in again with a registered passkey, or the workspace key plus an authenticator or recovery code.' :
    mode === 'approval' ? 'It needs a new local approval to sign in again.' : 'A device that has the workspace key can sign in again.');
  console.log('Guest links and Drops stay active; manage them in PocketPC.');
}

const time = (value: number) => new Date(Number(value)).toLocaleString();
const describe = (session: Session) => session.device + (session.role === 'viewer' ? ' (read-only)' : '') +
  '  signed in ' + time(session.created) + ', last seen ' + time(session.lastSeen);

function printPending() {
  return withWorkspace(workspace => {
    const requests = pendingRequests(workspace);
    console.log('Pending requests:');
    if (workspace.mode === 'authenticator') console.log('  Not used: authenticator sign-in is enabled.');
    else if (workspace.mode === 'key') console.log('  Not used: local device approval is off.');
    else if (!requests.length) console.log('  No pending requests.');
    else {
      for (const row of requests) console.log('  ' + row.code + '  ' + row.device + '  expires ' + time(row.expires));
      console.log('Approve only a code visible on your own device.');
    }
    return requests;
  });
}
function printSessions() {
  return withWorkspace(workspace => {
    const sessions = activeSessions(workspace);
    console.log('Active sessions:');
    if (!sessions.length) console.log('  No active sessions for the saved settings. If you changed them, restart PocketPC.');
    sessions.forEach((session, index) => console.log('  ' + (index + 1) + '. ' + describe(session) + '\n     ID ' + session.id));
    return sessions;
  });
}

async function menu() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const lines = rl[Symbol.asyncIterator]();
  // A closed input counts as "exit" or "no", never as confirmation.
  const ask = async (prompt: string) => {
    rl.setPrompt(prompt);
    if (process.stdin.isTTY) rl.prompt(); else process.stdout.write(prompt);
    const next = await lines.next();
    return next.done ? null : next.value.trim();
  };
  const confirmed = async (prompt: string) => (await ask(prompt + ' [y/N]: '))?.toLowerCase() === 'y';
  try {
    for (;;) {
      console.log('\nManage devices\n1. List requests and sessions\n2. Approve a request\n3. Deny a request\n4. Revoke a session\n0. Exit');
      const choice = await ask('Choose an option: ');
      if (choice === null || choice === '0') return;
      try {
        if (choice === '1') { printPending(); printSessions(); }
        else if (choice === '2' || choice === '3') {
          const action = choice === '2' ? 'approve' : 'deny';
          withWorkspace(requireApprovalMode);
          const requests = printPending();
          if (!requests.length) continue;
          const code = await ask('Six-digit code shown on the device (blank to cancel): ');
          if (!code) { console.log('Cancelled. Nothing changed.'); continue; }
          const request = requests.find(row => row.code === code);
          if (!request) throw new Error(noRequest);
          if (await confirmed((action === 'approve' ? 'Approve ' : 'Deny ') + request.device + ' with code ' + code + '?')) decide(action, code);
          else console.log('Cancelled. Nothing changed.');
        } else if (choice === '4') {
          const sessions = printSessions();
          if (!sessions.length) continue;
          const number = await ask('Session number to revoke (blank to cancel): ');
          if (!number) { console.log('Cancelled. Nothing changed.'); continue; }
          const session = /^\d+$/.test(number) ? sessions[Number(number) - 1] : undefined;
          if (!session) throw new Error('Choose a session number from the list.');
          if (await confirmed('Revoke ' + describe(session) + '?')) revoke(session.id);
          else console.log('Cancelled. Nothing changed.');
        } else console.log('Invalid selection.');
      } catch (error) { console.log('Error: ' + (error as Error).message); }
    }
  } finally { rl.close(); }
}

const [action, value = '', ...extra] = process.argv.slice(2);
try {
  if (action === undefined) { withWorkspace(() => {}); await menu(); }
  else if (!extra.length && action === 'list' && !value) { printPending(); printSessions(); }
  else if (!extra.length && (action === 'approve' || action === 'deny') && /^\d{6}$/.test(value)) decide(action, value);
  else if (!extra.length && action === 'revoke' && /^[A-Za-z0-9_-]{8,64}$/.test(value)) revoke(value);
  else throw new Error(usage);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
