// Whole-folder sharing. One link carries one folder with its relative paths; no
// archive is ever built. Live PC folders are streamed from disk, folders sent
// from a browser are staged in PocketPC until the link expires.
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Storage, token, deadline } from './storage.ts';
import type { StoredFile } from './storage.ts';
import { validFolderName } from './folder-sync.ts';
import type { FolderWorkspace } from './folder-sync.ts';
import { validFileName, maxBytes, fileCountLimit, workspaceBytesLimit } from './file-types.ts';

export const folderLimits = Object.freeze({
  files: fileCountLimit, bytes: workspaceBytesLimit, fileBytes: maxBytes,
  directories: 128, depth: 6, path: 240, entries: 5000, links: 20,
});
export const folderTokenPrefix = 'dir.';

export class FolderShareError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// A name no honest file system listing produces: traversal, absolute or drive
// paths, alternate data streams, device names, trailing dots or spaces.
function unsafeSegment(segment: string) {
  return !segment || segment === '.' || segment === '..' || /[\x00-\x1f<>:"\\|?*]/.test(segment) ||
    /[. ]$/.test(segment) || /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i.test(segment.split('.')[0].trim());
}
const unsafe = () => new FolderShareError(400, 'The folder contains an unsafe path. Nothing was shared.');

// Returns why a safe path is left out, or undefined when it can be shared.
export function pathProblem(path: unknown, directory: boolean): string | undefined {
  if (typeof path !== 'string' || !path || path.length > 1024) throw unsafe();
  const parts = path.split('/');
  if (parts.some(unsafeSegment)) throw unsafe();
  const folders = directory ? parts : parts.slice(0, -1);
  if (folders.some(part => !validFolderName(part))) return 'Hidden, system or too long folder name';
  if (folders.length > folderLimits.depth) return 'Nested too deeply';
  if (path.length > folderLimits.path) return 'Path is too long';
  if (!directory && !validFileName(parts.at(-1)!)) return 'Unsupported file type or name';
}

// Names that differ only by case or Unicode form would overwrite each other on
// the recipient's disk, including a file that has the name of a folder.
export function assertNoCollisions(files: string[], directories: string[]) {
  const seen = new Map<string, { path: string; directory: boolean }>();
  const add = (path: string, directory: boolean) => {
    const key = path.normalize('NFC').toUpperCase().toLowerCase(), old = seen.get(key);
    if (old && (old.path !== path || !directory || !old.directory))
      throw new FolderShareError(400, 'Two items in this folder have names that differ only by letter case. Rename one first.');
    seen.set(key, { path, directory });
  };
  const addParents = (path: string) => { const parts = path.split('/'); for (let i = 1; i < parts.length; i++) add(parts.slice(0, i).join('/'), true); };
  for (const path of directories) { addParents(path); add(path, true); }
  for (const path of files) { addParents(path); add(path, false); }
}
function parents(files: string[], directories: string[]) {
  const all = new Set(directories);
  for (const path of [...files, ...directories]) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) all.add(parts.slice(0, i).join('/'));
  }
  return [...all].sort();
}

type LiveEntry = { path: string; size: number; liveId: string; sha256?: string };
type LiveShare = { credential: string; name: string; expires: number; files: LiveEntry[]; directories: string[]; omitted: number };
type Row = { id: string; owner: string; scope: string; binding: string; name: string; directories: string; omitted: number; ready: number; expires: number };
type Item = { position: number; path: string; size: number; fileId: string | null; sha256: string | null };

type Context = {
  db: Storage; folderSync?: FolderWorkspace; scope: string;
  // True while the session that created a live link is still a signed-in owner.
  ownerSession: (credential: string) => boolean;
  otherLinks: () => number;
  download: () => (() => void) | null;
};

export class FolderShares {
  private live = new Map<string, LiveShare>();
  private readonly context: Context;
  constructor(context: Context) { this.context = context; }

  private prune() {
    for (const [id, share] of this.live) if (share.expires <= Date.now() || !this.context.ownerSession(share.credential)) this.live.delete(id);
  }
  private row(id: string) {
    const row = this.context.db.db.prepare('SELECT * FROM folder_shares WHERE id=? AND scope=? AND expires>?').get(id, this.context.scope, Date.now());
    return row as Row | undefined;
  }
  private items(id: string) {
    return this.context.db.db.prepare('SELECT position, path, size, fileId, sha256 FROM folder_share_files WHERE shareId=? ORDER BY position').all(id) as Item[];
  }
  private assertLinkSpace() {
    this.prune();
    const stored = Number(this.context.db.db.prepare('SELECT count(*) AS n FROM folder_shares WHERE expires>?').get(Date.now())!.n);
    if (stored + this.live.size + this.context.otherLinks() >= folderLimits.links)
      throw new FolderShareError(429, 'Too many active links. Revoke one or wait for it to expire.');
  }

  list(owner: string) {
    this.prune();
    const live = owner === 'shared' ? [...this.live].map(([id, share]) => ({ token: id, expires: share.expires, live: true, folder: true,
      file: { name: 'Folder: ' + share.name, size: share.files.reduce((n, f) => n + f.size, 0) } })) : [];
    const stored = this.context.db.db.prepare('SELECT * FROM folder_shares WHERE owner=? AND scope=? AND ready=1 AND expires>? ORDER BY rowid DESC')
      .all(owner, this.context.scope, Date.now()) as Row[];
    return [...live, ...stored.map(row => ({ token: row.id, expires: row.expires, folder: true,
      file: { name: 'Folder: ' + row.name, size: this.items(row.id).reduce((n, f) => n + f.size, 0) } }))];
  }
  revoke(owner: string, id: string) {
    const stored = this.context.db.db.prepare('DELETE FROM folder_shares WHERE id=? AND owner=? AND scope=?').run(id, owner, this.context.scope).changes;
    const live = owner === 'shared' && this.live.delete(id);
    if (stored) this.context.db.prune();
    return Boolean(stored || live);
  }
  revokeAll(owner: string) {
    const live = owner === 'shared' ? this.live.size : 0;
    if (owner === 'shared') this.live.clear();
    return live + Number(this.context.db.db.prepare('DELETE FROM folder_shares WHERE owner=?').run(owner).changes);
  }

  async createLive(credential: string, folderId: string) {
    const workspace = this.context.folderSync;
    if (!workspace?.liveBrowse) throw new FolderShareError(409, 'Turn on on-demand PC browsing to share a PC folder.');
    this.assertLinkSpace();
    let snapshot;
    try { snapshot = await workspace.folderSnapshot(folderId); }
    catch (error) { throw new FolderShareError(409, (error as Error).message); }
    const omitted = [...snapshot.omitted];
    const files: LiveEntry[] = [], directories: string[] = [];
    for (const path of snapshot.directories) {
      const reason = pathProblem(path, true);
      if (reason) omitted.push({ path, reason }); else directories.push(path);
    }
    for (const file of snapshot.files) {
      const reason = pathProblem(file.path, false);
      if (reason) omitted.push({ path: file.path, reason });
      else files.push({ path: file.path, size: file.size, liveId: file.liveId });
    }
    assertNoCollisions(files.map(f => f.path), directories);
    if (!this.context.ownerSession(credential)) throw new FolderShareError(401, 'Session disconnected.');
    this.assertLinkSpace();
    const id = folderTokenPrefix + token(), expires = deadline(10);
    this.live.set(id, { credential, name: snapshot.name, expires, files, directories: parents(files.map(f => f.path), directories), omitted: omitted.length });
    return { token: id, name: snapshot.name, expires, files: files.length, bytes: files.reduce((n, f) => n + f.size, 0),
      omittedCount: omitted.length, omitted: omitted.slice(0, 50) };
  }

  // The browser declares the whole folder first, so limits and unsafe paths are
  // decided before any byte is accepted.
  begin(owner: string, binding: string, body: { name?: unknown; files?: unknown; directories?: unknown }) {
    const { name, files, directories = [] } = body;
    if (typeof name !== 'string' || unsafeSegment(name) || name.includes('/') || !validFolderName(name))
      throw new FolderShareError(400, 'Rename the folder: hidden, system, reserved or over 80 character names cannot be shared.');
    if (!Array.isArray(files) || !Array.isArray(directories) || files.length > folderLimits.entries || directories.length > folderLimits.entries)
      throw new FolderShareError(413, 'This folder is too large to share.');
    const skipped: { path: string; reason: string }[] = [], accepted: { index: number; path: string; size: number }[] = [];
    const paths: string[] = [], folders: string[] = [];
    for (const path of directories) {
      const reason = pathProblem(path, true);
      paths.push(path);
      if (reason) skipped.push({ path, reason }); else folders.push(path);
    }
    const declared: string[] = [];
    files.forEach((file: { path?: unknown; size?: unknown }, index: number) => {
      const reason = pathProblem(file?.path, false), size = file?.size;
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new FolderShareError(400, 'Invalid file size.');
      declared.push(file.path as string);
      const problem = reason ?? (size === 0 ? 'Empty file' : size > folderLimits.fileBytes ? 'Over 25 MB' : undefined);
      if (problem) skipped.push({ path: file.path as string, reason: problem });
      else accepted.push({ index, path: file.path as string, size });
    });
    assertNoCollisions(declared, paths);
    const all = parents(accepted.map(f => f.path), folders);
    const bytes = accepted.reduce((n, f) => n + f.size, 0);
    if (all.length > folderLimits.directories) throw new FolderShareError(413, 'A shared folder can contain at most ' + folderLimits.directories + ' subfolders.');
    if (accepted.length > folderLimits.files || bytes > folderLimits.bytes)
      throw new FolderShareError(413, 'A shared folder is limited to ' + folderLimits.files + ' files and 1 GB.');
    if (!accepted.length && !all.length) throw new FolderShareError(400, 'Nothing in this folder can be shared.');
    const id = folderTokenPrefix + token();
    this.context.db.transaction(() => {
      this.assertLinkSpace();
      const usage = this.context.db.usage(owner);
      if (usage.files + accepted.length > fileCountLimit || usage.bytes + bytes > workspaceBytesLimit)
        throw new FolderShareError(429, 'Not enough workspace space. Limit: ' + fileCountLimit + ' files and 1 GB, including folders being shared.');
      this.context.db.db.prepare('INSERT INTO folder_shares (id, owner, scope, binding, name, directories, omitted, ready, expires) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
        .run(id, owner, this.context.scope, binding, name, JSON.stringify(all), skipped.length, deadline(60));
      const insert = this.context.db.db.prepare('INSERT INTO folder_share_files (shareId, position, path, size) VALUES (?, ?, ?, ?)');
      accepted.forEach((file, position) => insert.run(id, position, file.path, file.size));
    });
    return { token: id, files: accepted.map((file, position) => ({ position, index: file.index })), skipped: skipped.slice(0, 100), skippedCount: skipped.length, bytes };
  }
  private draft(owner: string, binding: string, id: string) {
    const row = this.row(id);
    if (!row || row.owner !== owner || row.binding !== binding || row.ready) throw new FolderShareError(404, 'This folder upload is no longer available.');
    return row;
  }
  item(owner: string, binding: string, id: string, position: number) {
    this.draft(owner, binding, id);
    const item = this.items(id).find(item => item.position === position);
    if (!item) throw new FolderShareError(404, 'This file is not part of the folder.');
    return item;
  }
  store(owner: string, binding: string, id: string, position: number, file: StoredFile) {
    const sha256 = createHash('sha256').update(file.bytes).digest('hex');
    return this.context.db.transaction(() => {
      const item = this.item(owner, binding, id, position);
      if (file.bytes.length !== item.size) throw new FolderShareError(409, 'The file changed while it was being sent.');
      if (item.fileId) {
        if (item.sha256 !== sha256) throw new FolderShareError(409, 'The file changed while it was being sent.');
        return { sha256 };
      }
      if (!this.context.db.hasSpace(owner, file.bytes.length)) throw new FolderShareError(429, 'Workspace storage is full.');
      const fileId = token();
      this.context.db.insertFile(fileId, null, { ...file, folder: 'Shared folder' });
      this.context.db.db.prepare('UPDATE folder_share_files SET fileId=?, sha256=? WHERE shareId=? AND position=?').run(fileId, sha256, id, position);
      return { sha256 };
    });
  }
  finish(owner: string, binding: string, id: string, omit: unknown) {
    const skip = new Set(Array.isArray(omit) ? omit : []);
    return this.context.db.transaction(() => {
      const row = this.draft(owner, binding, id), items = this.items(id);
      if (items.some(item => !item.fileId && !skip.has(item.position))) throw new FolderShareError(409, 'Some files have not arrived yet.');
      const removed = this.context.db.db.prepare('DELETE FROM folder_share_files WHERE shareId=? AND fileId IS NULL').run(id).changes;
      const expires = deadline(10);
      this.context.db.db.prepare('UPDATE folder_shares SET ready=1, expires=?, omitted=? WHERE id=?').run(expires, row.omitted + Number(removed), id);
      return { token: id, name: row.name, expires, files: items.length - Number(removed) };
    });
  }

  private find(id: string) {
    this.prune();
    const live = this.live.get(id);
    if (live) return { live, name: live.name, expires: live.expires, directories: live.directories, omitted: live.omitted,
      files: live.files.map(f => ({ path: f.path, size: f.size })) };
    const row = this.row(id);
    if (!row?.ready) return;
    const items = this.items(id);
    return { items, name: row.name, expires: row.expires, directories: JSON.parse(row.directories) as string[], omitted: row.omitted,
      files: items.map(f => ({ path: f.path, size: f.size })) };
  }

  // The recipient's only view: names and sizes inside this one folder.
  async guest(req: IncomingMessage, res: ServerResponse, url: URL, id: string, action: string | undefined,
    send: (status: number, data: unknown) => void, buffered: (fileId: string) => unknown) {
    const gone = () => send(404, { error: 'Folder link expired, was revoked, or the PC files changed.' });
    const share = this.find(id);
    if (!share) return gone();
    if (!action) return send(200, { name: share.name, expires: share.expires, files: share.files, directories: share.directories, omitted: share.omitted });
    const raw = url.searchParams.get('index') ?? '';
    const index = /^\d{1,5}$/.test(raw) ? Number(raw) : -1;
    if (!share.files[index] || !['file', 'digest'].includes(action)) return gone();
    if (!share.live) {
      const item = share.items![index];
      return action === 'digest' ? send(200, { sha256: item.sha256 }) : buffered(item.fileId!);
    }
    const entry = share.live.files[index], workspace = this.context.folderSync!;
    if (action === 'digest' && entry.sha256) return send(200, { sha256: entry.sha256 });
    const release = this.context.download();
    if (!release) { res.setHeader('Retry-After', '2'); return send(429, { error: 'Too many live downloads. Try again shortly.' }); }
    let opened;
    try {
      try { opened = await workspace.openLive(entry.liveId); }
      catch { return send(409, { error: 'This file changed or became unavailable on the PC. Ask for a new link.' }); }
      this.prune();
      if (this.live.get(id) !== share.live) return gone();
      const size = opened.file.size;
      if (action === 'digest') {
        const hash = createHash('sha256');
        if (size) for await (const chunk of opened.handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) hash.update(chunk);
        // Reopening validates that the hashed version is still the listed one.
        try { await (await workspace.openLive(entry.liveId)).handle.close(); }
        catch { return send(409, { error: 'This file changed or became unavailable on the PC. Ask for a new link.' }); }
        entry.sha256 = hash.digest('hex');
        return send(200, { sha256: entry.sha256 });
      }
      let start = 0;
      const range = /^bytes=(\d{1,15})-$/.exec(req.headers.range ?? '');
      if (range) start = Number(range[1]);
      if (range && start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end(); return; }
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': size - start, 'Accept-Ranges': 'bytes',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(opened.file.name),
        ...(range ? { 'Content-Range': 'bytes ' + start + '-' + (size - 1) + '/' + size } : {}),
      });
      if (!size) res.end();
      else await pipeline(opened.handle.createReadStream({ start, end: size - 1, autoClose: false }), res);
    } finally {
      await opened?.handle.close().catch(() => {});
      release();
    }
  }
}
