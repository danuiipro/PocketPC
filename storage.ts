import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { fileCountLimit, workspaceBytesLimit } from './file-types.ts';
import { remoteIdleMinutes, remoteLifetimeMinutes, isOverlayIpv4 } from './network-policy.ts';

export type StoredFile = { name: string; folder: string; mime: string; bytes: Buffer };
export type FileInfo = { id: string; name: string; folder: string; mime: string; size: number; syncState?: string | null; favorite?: boolean };
export type Receiver = {
  id: string; code: string; expires: number; owner: string | null;
  fileId: string | null; returnId: string | null; approved: number; closed: number; scope: string; returnedAt: number | null;
  returnOriginalId: string | null; uploadOnly: number
};
export type WriteTarget = { source: string; identity: string; folder: string };
export type WriteJob = {
  id: string; fileId: string; source: string; identity: string; folder: string;
  finalName: string | null; state: string; error: string | null; savedAt: number | null;
};

export const unsafeTargetError = 'This drive cannot save safely. The return stays in PocketPC.';
export const token = () => randomBytes(24).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const deadline = (minutes: number) => Date.now() + minutes * 60_000;

export class Storage {
  readonly db: DatabaseSync;
  private readonly lockId = token();

  constructor(filename: string, samples: Map<string, StoredFile>) {
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.db = new DatabaseSync(filename);
    // A transactional process lease keeps two scanners from writing the same queue.
    // A stale lease is recoverable after a crash, without deleting any file.
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS runtime_lock (id INTEGER PRIMARY KEY CHECK(id = 1), pid INTEGER NOT NULL, nonce TEXT NOT NULL)');
      this.transaction(() => {
        const old = this.db.prepare('SELECT pid FROM runtime_lock WHERE id = 1').get();
        if (old) {
          let alive = true;
          try { process.kill(Number(old.pid), 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
          if (alive) throw new Error('PocketPC is already using this database. Stop the old server before starting another.');
          this.db.exec('DELETE FROM runtime_lock WHERE id = 1');
        }
        this.db.prepare('INSERT INTO runtime_lock VALUES (1, ?, ?)').run(process.pid, this.lockId);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
    try {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id),
        mode_key TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, workspace TEXT REFERENCES workspaces(id),
        name TEXT NOT NULL, folder TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receivers (
        id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
        owner TEXT REFERENCES workspaces(id), fileId TEXT REFERENCES files(id),
        returnId TEXT REFERENCES files(id), approved INTEGER NOT NULL DEFAULT 0,
        closed INTEGER NOT NULL DEFAULT 0, scope TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES workspaces(id),
        fileId TEXT NOT NULL REFERENCES files(id), expires INTEGER NOT NULL, scope TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receiver_items (
        receiverId TEXT NOT NULL REFERENCES receivers(id) ON DELETE CASCADE,
        fileId TEXT NOT NULL REFERENCES files(id), position INTEGER NOT NULL,
        PRIMARY KEY(receiverId, fileId)
      );
      CREATE TABLE IF NOT EXISTS folder_shares (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, binding TEXT NOT NULL,
        name TEXT NOT NULL, directories TEXT NOT NULL, omitted INTEGER NOT NULL, ready INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS folder_share_files (
        shareId TEXT NOT NULL REFERENCES folder_shares(id) ON DELETE CASCADE, position INTEGER NOT NULL,
        path TEXT NOT NULL, size INTEGER NOT NULL, fileId TEXT REFERENCES files(id), sha256 TEXT,
        PRIMARY KEY(shareId, position)
      );
      CREATE INDEX IF NOT EXISTS folder_share_files_by_file ON folder_share_files(fileId);
      CREATE TABLE IF NOT EXISTS sync_entries (
        source TEXT NOT NULL, relative_path TEXT NOT NULL,
        fileId TEXT NOT NULL UNIQUE REFERENCES files(id), digest TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'synced',
        PRIMARY KEY (source, relative_path)
      );
      CREATE TABLE IF NOT EXISTS sync_versions (
        fileId TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
        source TEXT NOT NULL, identity TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS write_jobs (
        id TEXT PRIMARY KEY, fileId TEXT NOT NULL UNIQUE REFERENCES files(id),
        source TEXT NOT NULL, identity TEXT NOT NULL, folder TEXT NOT NULL,
        finalName TEXT, state TEXT NOT NULL DEFAULT 'pending', error TEXT, savedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS upload_receipts (
        owner TEXT NOT NULL REFERENCES workspaces(id), uploadKey TEXT NOT NULL,
        fileId TEXT NOT NULL REFERENCES files(id), requestHash TEXT NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY(owner, uploadKey)
      );
      CREATE TABLE IF NOT EXISTS resumable_uploads (
        owner TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL,
        binding TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE, scope TEXT NOT NULL,
        name TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT, target TEXT,
        received INTEGER NOT NULL DEFAULT 0, fileId TEXT, expires INTEGER NOT NULL,
        PRIMARY KEY(owner,id)
      );
      CREATE TABLE IF NOT EXISTS upload_chunks (
        owner TEXT NOT NULL, id TEXT NOT NULL, offset INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(owner,id,offset),
        FOREIGN KEY(owner,id) REFERENCES resumable_uploads(owner,id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS resumable_expiry ON resumable_uploads(expires);
      CREATE TABLE IF NOT EXISTS favorites (
        owner TEXT NOT NULL REFERENCES workspaces(id), fileKey TEXT NOT NULL,
        PRIMARY KEY(owner, fileKey)
      );
      CREATE TABLE IF NOT EXISTS sync_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_exclusions (source TEXT PRIMARY KEY, folder TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS files_by_workspace ON files(workspace);
      CREATE INDEX IF NOT EXISTS receivers_by_owner ON receivers(owner);
    `);
    this.db.exec("INSERT OR IGNORE INTO sync_versions SELECT fileId, source, '' FROM sync_entries");
    const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all();
    if (!sessionColumns.some(c => c.name === 'deviceId')) this.db.exec('ALTER TABLE sessions ADD COLUMN deviceId TEXT');
    if (!sessionColumns.some(c => c.name === 'deviceName')) this.db.exec("ALTER TABLE sessions ADD COLUMN deviceName TEXT NOT NULL DEFAULT 'Existing device'");
    if (!sessionColumns.some(c => c.name === 'createdAt')) this.db.exec('ALTER TABLE sessions ADD COLUMN createdAt INTEGER NOT NULL DEFAULT 0');
    if (!sessionColumns.some(c => c.name === 'lastSeen')) this.db.exec('ALTER TABLE sessions ADD COLUMN lastSeen INTEGER NOT NULL DEFAULT 0');
    if (!sessionColumns.some(c => c.name === 'approvalCode')) this.db.exec('ALTER TABLE sessions ADD COLUMN approvalCode TEXT');
    if (!sessionColumns.some(c => c.name === 'approvedAt')) this.db.exec('ALTER TABLE sessions ADD COLUMN approvedAt INTEGER NOT NULL DEFAULT 0');
    if (!sessionColumns.some(c => c.name === 'passkeyId')) this.db.exec('ALTER TABLE sessions ADD COLUMN passkeyId TEXT');
    if (!sessionColumns.some(c => c.name === 'peer')) this.db.exec('ALTER TABLE sessions ADD COLUMN peer TEXT');
    if (!sessionColumns.some(c => c.name === 'role')) this.db.exec("ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
    for (const row of this.db.prepare('SELECT token_hash FROM sessions WHERE deviceId IS NULL').all())
      this.db.prepare('UPDATE sessions SET deviceId = ? WHERE token_hash = ?').run(token(), row.token_hash!);
    if (!this.db.prepare('PRAGMA table_info(receivers)').all().some(c => c.name === 'returnedAt')) {
      this.db.exec('ALTER TABLE receivers ADD COLUMN returnedAt INTEGER');
      this.db.prepare('UPDATE receivers SET returnedAt = ? WHERE returnId IS NOT NULL').run(Date.now());
    }
    if (!this.db.prepare('PRAGMA table_info(receivers)').all().some(c => c.name === 'returnOriginalId')) {
      this.db.exec('ALTER TABLE receivers ADD COLUMN returnOriginalId TEXT');
      this.db.exec('UPDATE receivers SET returnOriginalId = fileId WHERE returnId IS NOT NULL');
    }
    if (!this.db.prepare('PRAGMA table_info(receivers)').all().some(c => c.name === 'uploadOnly')) {
      this.db.exec('ALTER TABLE receivers ADD COLUMN uploadOnly INTEGER NOT NULL DEFAULT 0');
    }
    this.db.prepare('INSERT OR IGNORE INTO workspaces VALUES (?, ?)').run('samples', 'samples');
    for (const [id, file] of samples) {
      this.db.prepare('INSERT OR IGNORE INTO files VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'samples', file.name, file.folder, file.mime, file.bytes);
    }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  prune() {
    this.transaction(() => {
      const now = Date.now();
      this.db.prepare('DELETE FROM sessions WHERE expires <= ? OR (peer IS NOT NULL AND lastSeen <= ?)').run(now,now-remoteIdleMinutes*60_000);
      this.db.prepare('DELETE FROM grants WHERE expires <= ?').run(now);
      // Receiver access expires normally, but the owner's review inbox persists.
      this.db.prepare('DELETE FROM receivers WHERE expires <= ? AND returnId IS NULL').run(now);
      this.db.prepare('DELETE FROM receivers WHERE expires <= ? AND approved = 1 AND returnedAt <= ?').run(now, now - 7 * 24 * 60 * 60_000);
      this.db.prepare("DELETE FROM write_jobs WHERE state = 'saved' AND savedAt <= ?").run(now - 7 * 24 * 60 * 60_000);
      this.db.prepare('DELETE FROM resumable_uploads WHERE expires <= ?').run(now);
      this.db.prepare('DELETE FROM folder_shares WHERE expires <= ?').run(now);
      // A direct workspace upload can outlive an offline phone's acknowledgment.
      // Keep its receipt while the added copy remains owned by this workspace;
      // receipts for temporary/PC writeback copies still age out normally.
      this.db.prepare(`DELETE FROM upload_receipts WHERE created <= ? AND NOT EXISTS
        (SELECT 1 FROM files WHERE files.id=upload_receipts.fileId
         AND files.workspace=upload_receipts.owner AND files.folder='Added files')`).run(now - 24 * 60 * 60_000);
      this.db.exec(`DELETE FROM files WHERE workspace IS NULL
        AND NOT EXISTS (SELECT 1 FROM receivers WHERE returnId = files.id OR fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM receiver_items WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM grants WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM folder_share_files WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM write_jobs WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM upload_receipts WHERE fileId = files.id)`);
    });
  }

  createSession(modeKey: string, shared: boolean, deviceName = 'Browser', verified = false, passkeyId: string | null = null, role: 'owner' | 'viewer' = 'owner', peer: string | null = null) {
    if(peer!==null&&(!shared||!verified||!isOverlayIpv4(peer)))throw Error('A remote session requires an authenticated private peer.');
    const credential = token();
    return this.transaction(() => {
      const workspace = shared ? 'shared' : token();
      if (shared) {
        const count = Number(this.db.prepare('SELECT count(*) AS count FROM sessions WHERE workspace = ? AND mode_key = ? AND expires > ?').get(workspace, modeKey, Date.now())!.count);
        if (count >= 64) return null;
      } else {
        const count = this.db.prepare("SELECT count(*) AS count FROM workspaces WHERE mode = 'local'").get()!.count as number;
        if (count >= 32) return null;
      }
      this.db.prepare('INSERT OR IGNORE INTO workspaces VALUES (?, ?)').run(workspace, shared ? 'shared' : 'local');
      const now = Date.now();
      this.db.prepare('INSERT INTO sessions (token_hash, workspace, mode_key, expires, deviceId, deviceName, createdAt, lastSeen, approvedAt, passkeyId, role, peer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(hash(credential), workspace, modeKey, shared ? deadline(peer?remoteLifetimeMinutes:7 * 24 * 60) : Number.MAX_SAFE_INTEGER, token(), deviceName, now, now, verified ? now : 0, passkeyId, role,peer);
      return credential;
    });
  }

  requestEnrollment(modeKey: string, deviceName: string) {
    return this.transaction(() => {
      const now = Date.now();
      const pending = Number(this.db.prepare('SELECT count(*) AS n FROM sessions WHERE mode_key = ? AND expires > ? AND approvalCode IS NOT NULL').get(modeKey, now)!.n);
      const approved = Number(this.db.prepare('SELECT count(*) AS n FROM sessions WHERE mode_key = ? AND expires > ? AND approvedAt > 0').get(modeKey, now)!.n);
      if (pending >= 16 || approved >= 64) return null;
      const credential = token();
      let code: string;
      do { code = String(randomInt(1_000_000)).padStart(6, '0'); }
      while (this.db.prepare('SELECT 1 FROM sessions WHERE mode_key = ? AND approvalCode = ?').get(modeKey, code));
      this.db.prepare("INSERT OR IGNORE INTO workspaces VALUES ('shared', 'shared')").run();
      this.db.prepare('INSERT INTO sessions (token_hash, workspace, mode_key, expires, deviceId, deviceName, createdAt, lastSeen, approvalCode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(hash(credential), 'shared', modeKey, deadline(10), token(), deviceName, now, now, code);
      return { token: credential, code, expires: deadline(10) };
    });
  }

  enrollment(credential: string, modeKey: string) {
    const row = this.db.prepare('SELECT approvalCode, approvedAt, expires FROM sessions WHERE token_hash = ? AND mode_key = ? AND expires > ?')
      .get(hash(credential), modeKey, Date.now());
    if (!row || (!row.approvalCode && !row.approvedAt)) return null;
    return { pending: Boolean(row.approvalCode), code: row.approvalCode, expires: row.expires };
  }

  owner(credential: string, modeKey: string, approvalRequired = false, peer?: string, touch = true) {
    const now=Date.now();
    const row = this.db.prepare('SELECT workspace, lastSeen FROM sessions WHERE token_hash = ? AND mode_key = ? AND expires > ? AND approvalCode IS NULL AND (? = 0 OR approvedAt > 0) AND (? IS NULL OR peer=?) AND (peer IS NULL OR lastSeen>?)')
      .get(hash(credential), modeKey, now, approvalRequired ? 1 : 0,peer??null,peer??null,now-remoteIdleMinutes*60_000);
    if (touch && row && now - Number(row.lastSeen) > 60_000)
      this.db.prepare('UPDATE sessions SET lastSeen = ? WHERE token_hash = ?').run(now, hash(credential));
    return row?.workspace as string | undefined;
  }

  sessionRole(binding: string, scope: string, peer?: string) {
    const now=Date.now();
    const row = this.db.prepare('SELECT role FROM sessions WHERE token_hash=? AND mode_key=? AND expires>? AND approvalCode IS NULL AND (? IS NULL OR peer=?) AND (peer IS NULL OR lastSeen>?)').get(binding,scope,now,peer??null,peer??null,now-remoteIdleMinutes*60_000);
    return row?.role === 'owner' ? 'owner' : row?.role === 'viewer' ? 'viewer' : undefined;
  }

  devices(owner: string, scope: string, credential: string, approvalRequired = false) {
    return this.db.prepare('SELECT deviceId AS id, deviceName AS name, createdAt, lastSeen, expires, role, peer, token_hash FROM sessions WHERE workspace = ? AND mode_key = ? AND expires > ? AND approvalCode IS NULL AND (? = 0 OR approvedAt > 0) ORDER BY lastSeen DESC')
      .all(owner, scope, Date.now(), approvalRequired ? 1 : 0).map(({ token_hash, ...device }) => ({ ...device, current: token_hash === hash(credential) }));
  }

  revokeDevice(owner: string, scope: string, id: string) {
    return Boolean(this.db.prepare('DELETE FROM sessions WHERE workspace = ? AND mode_key = ? AND deviceId = ?').run(owner, scope, id).changes);
  }

  activateRemoteScope(scope?:string){
    this.transaction(()=>{
      const previous=this.db.prepare("SELECT value FROM sync_preferences WHERE key='active-remote-scope'").get()?.value as string|undefined;
      if(scope){
        // Retired policy credentials must not become usable if an old peer list is restored.
        this.db.prepare("DELETE FROM sessions WHERE workspace='shared' AND (mode_key<>? OR peer IS NULL)").run(scope);
        this.db.prepare("DELETE FROM grants WHERE owner='shared' AND scope<>?").run(scope);
        this.db.prepare("DELETE FROM folder_shares WHERE owner='shared' AND scope<>?").run(scope);
        this.db.prepare("UPDATE receivers SET closed=1 WHERE owner='shared' AND scope<>? AND closed=0").run(scope);
        this.db.prepare("INSERT INTO sync_preferences VALUES ('active-remote-scope',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(scope);
      }else{
        this.db.prepare('DELETE FROM sessions WHERE peer IS NOT NULL').run();
        if(previous){
          this.db.prepare("DELETE FROM grants WHERE owner='shared' AND scope=?").run(previous);
          this.db.prepare("DELETE FROM folder_shares WHERE owner='shared' AND scope=?").run(previous);
          this.db.prepare("UPDATE receivers SET closed=1 WHERE owner='shared' AND scope=? AND closed=0").run(previous);
          this.db.prepare("DELETE FROM sync_preferences WHERE key='active-remote-scope'").run();
        }
      }
    });
  }

  secureWorkspace(owner:string,keepBinding:string){
    return this.transaction(()=>{
      const sessions=this.db.prepare('DELETE FROM sessions WHERE workspace=? AND token_hash<>?').run(owner,keepBinding).changes;
      const shares=this.db.prepare('DELETE FROM grants WHERE owner=?').run(owner).changes;
      const drops=this.db.prepare('UPDATE receivers SET closed=1 WHERE owner=? AND closed=0').run(owner).changes;
      return {sessions:Number(sessions),shares:Number(shares),drops:Number(drops)};
    });
  }

  audit(scope: string, kind: string, detail: string) {
    this.db.prepare('INSERT INTO audit_events (scope, kind, detail, created) VALUES (?, ?, ?, ?)').run(scope, kind, detail, Date.now());
    this.db.exec('DELETE FROM audit_events WHERE id NOT IN (SELECT id FROM audit_events ORDER BY id DESC LIMIT 1000)');
  }
  auditEvents(scope: string) {
    return this.db.prepare('SELECT kind, detail, created FROM audit_events WHERE scope = ? ORDER BY id DESC LIMIT 100').all(scope);
  }

  isSyncPaused() { return this.db.prepare("SELECT value FROM sync_preferences WHERE key = 'paused'").get()?.value === '1'; }
  setSyncPaused(paused: boolean) {
    this.db.prepare("INSERT INTO sync_preferences VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(paused ? '1' : '0');
  }
  exclusions() { return this.db.prepare('SELECT source AS id, folder FROM sync_exclusions ORDER BY folder').all() as { id: string; folder: string }[]; }
  isExcluded(id: string) { return Boolean(this.db.prepare('SELECT 1 FROM sync_exclusions WHERE source = ?').get(id)); }
  exclude(id: string, folder: string) { this.db.prepare('INSERT OR IGNORE INTO sync_exclusions VALUES (?, ?)').run(id, folder); }
  include(id: string) { return Boolean(this.db.prepare('DELETE FROM sync_exclusions WHERE source = ?').run(id).changes); }

  cacheSummary() {
    const row = this.db.prepare('SELECT count(*) AS files, coalesce(sum(length(files.bytes)), 0) AS bytes FROM sync_entries JOIN files ON files.id = sync_entries.fileId WHERE files.workspace = ?').get('shared')!;
    return { files: Number(row.files), bytes: Number(row.bytes), paused: this.isSyncPaused() };
  }

  clearSyncCache() {
    return this.transaction(() => {
      if (!this.isSyncPaused()) throw new Error('Pause synchronization before clearing the cached copies.');
      const rows = this.db.prepare(`SELECT files.id, length(bytes) AS bytes FROM sync_entries JOIN files ON files.id = sync_entries.fileId
        WHERE files.workspace = 'shared'
        AND NOT EXISTS (SELECT 1 FROM receivers WHERE returnId = files.id OR fileId = files.id OR returnOriginalId = files.id)
        AND NOT EXISTS (SELECT 1 FROM receiver_items WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM grants WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM write_jobs WHERE fileId = files.id)
        AND NOT EXISTS (SELECT 1 FROM upload_receipts WHERE fileId = files.id)`).all();
      for (const row of rows) {
        this.db.prepare('DELETE FROM sync_entries WHERE fileId = ?').run(row.id!);
        this.db.prepare('DELETE FROM files WHERE id = ?').run(row.id!);
      }
      return { removed: rows.length, bytes: rows.reduce((n, row) => n + Number(row.bytes), 0), retained: this.cacheSummary().files };
    });
  }

  favoriteKey(id: string) {
    const entry = this.db.prepare('SELECT source, relative_path FROM sync_entries WHERE fileId = ?').get(id);
    return entry ? 'path:' + entry.source + ':' + entry.relative_path : 'file:' + id;
  }

  setFavorite(owner: string, id: string, enabled: boolean) {
    const key = this.favoriteKey(id);
    if (enabled) this.db.prepare('INSERT OR IGNORE INTO favorites VALUES (?, ?)').run(owner, key);
    else this.db.prepare('DELETE FROM favorites WHERE owner = ? AND fileKey = ?').run(owner, key);
  }

  fileInfo(id: string | null) {
    if (!id) return null;
    return (this.db.prepare('SELECT id, name, folder, mime, length(bytes) AS size FROM files WHERE id = ?').get(id) as FileInfo | undefined) ?? null;
  }

  file(id: string) {
    const row = this.db.prepare('SELECT name, folder, mime, bytes FROM files WHERE id = ?').get(id);
    if (!row) return null;
    return { name: row.name as string, folder: row.folder as string, mime: row.mime as string, bytes: Buffer.from(row.bytes as Uint8Array) };
  }

  ownFile(owner: string, id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM files WHERE id = ? AND (workspace = ? OR workspace = ?)').get(id, owner, 'samples'));
  }

  files(owner: string) {
    const rows = this.db.prepare(`SELECT files.id, name, files.folder, mime, length(bytes) AS size, sync_entries.source, sync_entries.relative_path,
      CASE WHEN write_jobs.state = 'pending' THEN 'queued' ELSE sync_entries.state END AS syncState
      FROM files LEFT JOIN sync_entries ON files.id = sync_entries.fileId
      LEFT JOIN write_jobs ON files.id = write_jobs.fileId WHERE workspace = ? ORDER BY files.rowid`).all(owner) as (FileInfo & { source: string | null; relative_path: string | null })[];
    const favorites = new Set(this.db.prepare('SELECT fileKey FROM favorites WHERE owner = ?').all(owner).map(row => row.fileKey));
    return rows.map(({ syncState, source, relative_path, ...file }) => ({ ...file,
      ...(syncState ? { syncState } : {}), ...(favorites.has(source ? 'path:' + source + ':' + relative_path : 'file:' + file.id) ? { favorite: true } : {}) }));
  }

  // Files staged for a folder link use the same quota as workspace files.
  usage(owner: string, replacingId = '') {
    const row = this.db.prepare(`SELECT count(*) AS count, coalesce(sum(length(bytes)), 0) AS bytes FROM files WHERE (workspace = ?
      OR id IN (SELECT fileId FROM folder_share_files JOIN folder_shares ON folder_shares.id = shareId WHERE owner = ? AND fileId IS NOT NULL)) AND id <> ?`)
      .get(owner, owner, replacingId)!;
    return { files: Number(row.count), bytes: Number(row.bytes) };
  }

  hasSpace(owner: string, size: number, replacingId = '') {
    const usage = this.usage(owner, replacingId);
    return usage.files < fileCountLimit && usage.bytes + size <= workspaceBytesLimit;
  }

  insertFile(id: string, workspace: string | null, file: StoredFile) {
    this.db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)').run(id, workspace, file.name, file.folder, file.mime, file.bytes);
    return this.fileInfo(id)!;
  }

  uploadReceipt(owner: string, uploadKey: string) {
    return this.db.prepare('SELECT fileId, requestHash FROM upload_receipts WHERE owner = ? AND uploadKey = ?').get(owner, uploadKey);
  }

  recordUpload(owner: string, uploadKey: string, fileId: string, requestHash: string) {
    this.db.prepare('INSERT INTO upload_receipts VALUES (?, ?, ?, ?, ?)').run(owner, uploadKey, fileId, requestHash, Date.now());
  }

  syncFile(source: string, rootIdentity: string, relativePath: string, digest: string, file: StoredFile) {
    return this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO workspaces VALUES (?, ?)').run('shared', 'shared');
      const previous = this.db.prepare(`SELECT sync_entries.fileId, digest, name, sync_versions.identity FROM sync_entries
        JOIN files ON files.id = sync_entries.fileId JOIN sync_versions ON sync_versions.fileId = files.id
        WHERE sync_entries.source = ? AND relative_path = ?`).get(source, relativePath);
      if (previous?.digest === digest && previous.name === file.name && (!previous.identity || previous.identity === rootIdentity)) {
        this.db.prepare('UPDATE files SET folder = ? WHERE id = ? AND folder <> ?').run(file.folder, previous.fileId!, file.folder);
        this.db.prepare("UPDATE sync_versions SET identity = ? WHERE fileId = ? AND identity = ''").run(rootIdentity, previous.fileId!);
        this.db.prepare("UPDATE sync_entries SET state = 'synced' WHERE source = ? AND relative_path = ? AND state <> 'synced'").run(source, relativePath);
        return true;
      }
      const oldId = previous?.fileId as string | undefined;
      if (!this.hasSpace('shared', file.bytes.length, oldId)) return false;
      const id = token();
      this.insertFile(id, 'shared', file);
      this.db.prepare('INSERT INTO sync_versions VALUES (?, ?, ?)').run(id, source, rootIdentity);
      this.db.prepare(`INSERT INTO sync_entries (source, relative_path, fileId, digest, state)
        VALUES (?, ?, ?, ?, 'synced') ON CONFLICT(source, relative_path)
        DO UPDATE SET fileId = excluded.fileId, digest = excluded.digest, state = 'synced'`).run(source, relativePath, id, digest);
      // Keep old versions only while a receiver or guest link refers to them.
      if (oldId) this.db.prepare('UPDATE files SET workspace = NULL WHERE id = ?').run(oldId);
      return true;
    });
  }

  canSyncFile(source: string, relativePath: string, size: number) {
    const old = this.db.prepare('SELECT fileId FROM sync_entries WHERE source = ? AND relative_path = ?').get(source, relativePath);
    return this.hasSpace('shared', size, old?.fileId as string | undefined);
  }

  syncEntries(source: string) {
    return this.db.prepare('SELECT relative_path, state FROM sync_entries WHERE source = ?').all(source) as { relative_path: string; state: string }[];
  }

  markSyncState(source: string, relativePath: string, state: string) {
    this.db.prepare('UPDATE sync_entries SET state = ? WHERE source = ? AND relative_path = ? AND state <> ?').run(state, source, relativePath, state);
  }

  markAllSourcesCached() {
    this.db.prepare("UPDATE sync_entries SET state = 'cached' WHERE state = 'synced'").run();
  }

  sourceOf(fileId: string | null) {
    if (!fileId) return undefined;
    return this.db.prepare('SELECT source, identity FROM sync_versions WHERE fileId = ?').get(fileId);
  }

  queueWrite(fileId: string, target: WriteTarget) {
    this.db.prepare('INSERT OR IGNORE INTO write_jobs (id, fileId, source, identity, folder) VALUES (?, ?, ?, ?, ?)')
      .run(token(), fileId, target.source, target.identity, target.folder);
    return this.writeStatus(fileId)!;
  }

  writeStatus(fileId: string | null) {
    if (!fileId) return null;
    return this.db.prepare('SELECT state, finalName, error FROM write_jobs WHERE fileId = ?').get(fileId) ?? null;
  }

  writeJobs() {
    return this.db.prepare(`SELECT write_jobs.id, files.name, write_jobs.folder, state, finalName, error, savedAt,
      (state = 'pending' AND error IS ?) AS blocked
      FROM write_jobs JOIN files ON write_jobs.fileId = files.id ORDER BY write_jobs.rowid DESC`).all(unsafeTargetError);
  }

  // Only a job refused before publication may move, so no copy can exist in the
  // old folder. The single row means the old folder can never save it later.
  retargetWrite(id: string, target: WriteTarget) {
    return this.db.prepare(`UPDATE write_jobs SET source = ?, identity = ?, folder = ?, finalName = NULL, error = NULL
      WHERE id = ? AND state = 'pending' AND error = ? AND NOT (source = ? AND identity = ?)`)
      .run(target.source, target.identity, target.folder, id, unsafeTargetError, target.source, target.identity).changes === 1;
  }

  pendingWrites(target: WriteTarget) {
    return this.db.prepare("SELECT * FROM write_jobs WHERE source = ? AND identity = ? AND state = 'pending' ORDER BY rowid")
      .all(target.source, target.identity) as WriteJob[];
  }

  planWrite(job: WriteJob, name: string) {
    return this.db.prepare("UPDATE write_jobs SET finalName = ?, error = NULL WHERE id = ? AND source = ? AND identity = ? AND state = 'pending'")
      .run(name, job.id, job.source, job.identity).changes === 1;
  }

  writeError(job: WriteJob, error: string) {
    this.db.prepare("UPDATE write_jobs SET error = ? WHERE id = ? AND source = ? AND identity = ? AND state = 'pending'")
      .run(error, job.id, job.source, job.identity);
  }

  completeWrite(job: WriteJob, relativePath: string, finalName: string, digest: string, file: StoredFile) {
    this.transaction(() => {
      const current = this.db.prepare('SELECT fileId, digest FROM sync_entries WHERE source = ? AND relative_path = ?')
        .get(job.source, relativePath);
      let finalId: string;
      if (current?.digest === digest && this.fileInfo(current.fileId as string)?.name === finalName &&
          this.sourceOf(current.fileId as string)?.identity === job.identity) {
        finalId = current.fileId as string;
      } else if (file.name === finalName && file.folder === job.folder) {
        finalId = job.fileId;
      } else {
        finalId = token();
        this.insertFile(finalId, 'shared', { ...file, name: finalName, folder: job.folder });
      }
      this.db.prepare('INSERT OR IGNORE INTO sync_versions VALUES (?, ?, ?)').run(finalId, job.source, job.identity);
      this.db.prepare(`INSERT INTO sync_entries (source, relative_path, fileId, digest, state)
        VALUES (?, ?, ?, ?, 'synced') ON CONFLICT(source, relative_path)
        DO UPDATE SET fileId = excluded.fileId, digest = excluded.digest, state = 'synced'`)
        .run(job.source, relativePath, finalId, digest);
      for (const oldId of new Set([job.fileId, current?.fileId])) {
        if (oldId && oldId !== finalId) this.db.prepare('UPDATE files SET workspace = NULL WHERE id = ?').run(oldId);
      }
      this.db.prepare("UPDATE write_jobs SET state = 'saved', finalName = ?, error = NULL, savedAt = ? WHERE id = ?")
        .run(finalName, Date.now(), job.id);
    });
  }

  receiver(id: string) {
    return (this.db.prepare('SELECT * FROM receivers WHERE id = ?').get(id) as Receiver | undefined) ?? null;
  }

  deliveryFiles(receiver: Receiver) {
    const rows = this.db.prepare('SELECT fileId FROM receiver_items WHERE receiverId = ? ORDER BY position').all(receiver.id);
    return rows.length ? rows.map(row => this.fileInfo(row.fileId as string)!) : receiver.fileId ? [this.fileInfo(receiver.fileId)!] : [];
  }

  describe(receiver: Receiver) {
    return { id: receiver.id, ...(receiver.uploadOnly ? { request: true } : { code: receiver.code }), expires: receiver.expires, closed: Boolean(receiver.closed),
      file: this.fileInfo(receiver.fileId), files: this.deliveryFiles(receiver),
      returned: this.fileInfo(receiver.returnId), returnOriginal: this.fileInfo(receiver.returnOriginalId), approved: Boolean(receiver.approved),
      pcWrite: this.writeStatus(receiver.returnId) };
  }

  close() {
    try { this.db.prepare('DELETE FROM runtime_lock WHERE id = 1 AND nonce = ?').run(this.lockId); }
    finally { this.db.close(); }
  }
}
