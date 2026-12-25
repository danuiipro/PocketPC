import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, link, unlink, mkdir, statfs } from 'node:fs/promises';
import { basename, dirname, join, resolve, extname, isAbsolute, relative, parse } from 'node:path';
import { homedir } from 'node:os';
import { moveWithoutReplacing } from './publish.ts';
import { unsafeTargetError, Storage, hash } from './storage.ts';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { WriteTarget, WriteJob } from './storage.ts';
import { validFileName, fileMime, declaredMime, maxBytes, maxFileLabel } from './file-types.ts';

const identity = (stat: Stats) => `${stat.dev}:${stat.ino}`;
const fingerprint = (stat: Stats) => `${identity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const pathEqual = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const pathKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
const excludedDirectory = (name: string) => name.startsWith('.') ||
  /^(node_modules|appdata|windows|programdata|program files(?: \(x86\))?|system volume information|\$recycle\.bin|credentials|\.ssh)$/i.test(name);
const within = (parent: string, child: string) => {
  const rel = relative(pathKey(parent), pathKey(child));
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../');
};
export const validWriteName = validFileName;
export function validFolderName(name: string) {
  return /^[^\x00-\x1f<>:"/\\|?*]{1,80}$/.test(name) && name === name.trim() && !name.endsWith('.') &&
    !excludedDirectory(name) && !/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i.test(name.split('.')[0].trim());
}
export const liveFileLimit = 4 * 1024 * 1024 * 1024;
const liveCatalogLimit = 20_000;
export type LiveFile = { id: string; name: string; folder: string; folderId: string; size: number; modified: number; mime: string; snapshotAllowed: boolean };
type CatalogEntry = LiveFile & { stamp: string };

export type SyncStatus = {
  configured: boolean;
  writeback: boolean;
  targetReady: boolean;
  state: 'not-configured' | 'scanning' | 'online' | 'unavailable' | 'paused';
  folder: string | null;
  synced: number;
  indexed?: number;
  skipped: number;
  lastScan: number | null;
  issues: { name: string; reason: string }[];
};

const noHardLinks = (error: unknown) =>
  ['EPERM','EACCES','EISDIR','ENOSYS','ENOTSUP','EOPNOTSUPP','EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '');

class UnsafeTarget extends Error {
  constructor() { super(unsafeTargetError); }
}

export class FolderSync {
  private readonly requested: string;
  private readonly db: Storage;
  private readonly parent?: FolderSync;
  private root?: string;
  private rootIdentity?: string;
  private source?: string;
  private known = new Map<string, string>();
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lastVerify = 0;
  private readonly liveBrowse: boolean;
  private catalog = new Map<string, CatalogEntry>();
  private copying = new Set<string>();
  private catalogBudget = 0;
  catalogLimited = false;
  readonly status: SyncStatus;

  constructor(db: Storage, directory: string, writable = false, parent?: FolderSync, label?: string, liveBrowse = false) {
    this.db = db;
    this.parent = parent;
    this.liveBrowse = liveBrowse;
    this.requested = resolve(directory);
    this.status = { configured: true, writeback: writable, targetReady: false, state: 'scanning', folder: label ?? 'PC / ' + (basename(this.requested) || 'Selected folder'), synced: 0, skipped: 0, lastScan: null, issues: [] };
  }

  get directory() { return this.requested; }
  get id() { return hash(pathKey(this.requested)); }
  blocked(): boolean { return this.db.isSyncPaused() || this.db.isExcluded(this.id) || Boolean(this.parent?.blocked()); }
  markPaused() { this.markUnavailable(); this.status.state = 'paused'; this.status.targetReady = false; }
  liveFiles() { return this.blocked() ? [] : [...this.catalog.values()].map(({ stamp, ...file }) => file); }
  hasLive(id: string) { return !this.blocked() && this.catalog.has(id); }
  liveInfo(id: string) {
    const entry = this.blocked() ? undefined : this.catalog.get(id);
    if (!entry) return undefined;
    const { stamp, ...file } = entry;
    return file;
  }
  get liveCount() { return this.catalog.size; }

  async children() {
    const root = await this.verifyRoot();
    const entries = await readdir(root, { withFileTypes: true });
    await this.verifyRoot();
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !excludedDirectory(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name)).map(entry => join(root, entry.name));
  }

  markUnavailable() {
    this.known.clear();
    this.catalog.clear();
    this.lastVerify = 0;
    if (this.source) for (const entry of this.db.syncEntries(this.source)) this.db.markSyncState(this.source, entry.relative_path, 'cached');
    Object.assign(this.status, { state: 'unavailable', synced: 0, indexed: 0, skipped: 0, issues: [] });
  }

  writeTarget(): WriteTarget | undefined {
    if (!this.blocked() && this.status.writeback && this.source && this.rootIdentity)
      return { source: this.source, identity: this.rootIdentity, folder: this.status.folder! };
  }

  start() {
    void this.scan();
    this.timer = setInterval(() => { void this.scan(); }, 4000);
  }

  async stop() {
    clearInterval(this.timer);
    await this.running;
  }

  scan(catalogBudget = liveCatalogLimit) {
    if (this.running) return this.running;
    this.catalogBudget = catalogBudget;
    this.running = this.reconcile().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async verifyRoot() {
    if (this.parent) {
      const parent = await this.parent.verifyRoot();
      if (!pathEqual(dirname(this.requested), parent)) throw new Error('Folder is outside its approved parent.');
    }
    const info = await lstat(this.requested);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Choose a regular directory.');
    const actual = await realpath(this.requested);
    const current = await lstat(actual);
    if (!current.isDirectory() || current.isSymbolicLink() || identity(info) !== identity(current)) throw new Error('Selected directory identity changed.');
    if (!pathEqual(actual, this.requested)) throw new Error('Selected directory path is not canonical or contains a linked ancestor.');
    if (this.root && (!pathEqual(actual, this.root) || identity(current) !== this.rootIdentity)) throw new Error('Selected directory changed.');
    if (!this.root) {
      this.root = actual;
      this.rootIdentity = identity(current);
      this.source = hash(pathKey(actual));
    }
    return actual;
  }

  private async readStable(root: string, name: string, before: Stats) {
    const pathname = join(root, name);
    // Reject files that are still changing before taking their bounded snapshot.
    await new Promise(resolve => setTimeout(resolve, 150));
    if (fingerprint(await lstat(pathname)) !== fingerprint(before)) throw new Error('File is still being written.');
    if (!pathEqual(await realpath(pathname), pathname)) throw new Error('Linked file skipped.');
    const handle = await open(pathname, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== before.nlink || fingerprint(opened) !== fingerprint(before)) throw new Error('File changed while opening.');
      const bytes = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      const after = await handle.stat();
      const visible = await lstat(pathname);
      if (offset !== before.size || fingerprint(after) !== fingerprint(before) ||
          fingerprint(visible) !== fingerprint(before) || visible.nlink !== before.nlink || after.nlink !== before.nlink || visible.isSymbolicLink() ||
          !pathEqual(await realpath(pathname), pathname)) throw new Error('File changed while reading.');
      await this.verifyRoot();
      return bytes.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }

  async openLive(id: string) {
    const entry = this.catalog.get(id);
    if (!entry || this.blocked()) throw new Error('Live file is no longer available.');
    const root = await this.verifyRoot();
    const pathname = join(root, entry.name);
    const before = await lstat(pathname);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || fingerprint(before) !== entry.stamp ||
        !pathEqual(await realpath(pathname), pathname)) throw new Error('File changed. Refresh live files.');
    const handle = await open(pathname, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.nlink !== 1 || fingerprint(current) !== entry.stamp) throw new Error('File changed. Refresh live files.');
      const header = Buffer.alloc(Math.min(16, entry.size));
      if (header.length && (await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) throw new Error('File changed.');
      const mime = fileMime(entry.name, header);
      await this.verifyRoot();
      const visible = await lstat(pathname);
      if (this.blocked() || visible.isSymbolicLink() || fingerprint(visible) !== entry.stamp ||
          !pathEqual(await realpath(pathname), pathname)) throw new Error('File changed. Refresh live files.');
      const { stamp, ...file } = entry;
      return { file: { ...file, mime }, handle };
    } catch (error) { await handle.close(); throw error; }
  }

  async cacheLive(id: string, stillAuthorized: () => boolean) {
    const entry = this.catalog.get(id);
    if (!entry || !entry.snapshotAllowed || this.blocked()) throw new Error('This file cannot be cached. Download it directly instead.');
    const root = await this.verifyRoot();
    const before = await lstat(join(root, entry.name));
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || fingerprint(before) !== entry.stamp) throw new Error('File changed. Refresh live files.');
    const bytes = await this.readStable(root, entry.name, before);
    if (this.blocked() || !stillAuthorized()) throw new Error('Folder is paused or session disconnected.');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const relative = pathKey(entry.name);
    if (!this.db.syncFile(this.source!, this.rootIdentity!, relative, digest, { name: entry.name, folder: entry.folder, mime: fileMime(entry.name, bytes), bytes }))
      throw new Error('Workspace quota reached.');
    const saved = this.db.db.prepare('SELECT fileId FROM sync_entries WHERE source = ? AND relative_path = ?').get(this.source!, relative);
    return this.db.fileInfo(saved!.fileId as string);
  }

  async diskCapacity() {
    try {
      if (this.blocked()) return undefined;
      const root=await this.verifyRoot();
      const stat=await statfs(root);
      await this.verifyRoot();
      return {folder:this.status.folder,bytesTotal:stat.blocks*stat.bsize,bytesAvailable:stat.bavail*stat.bsize};
    } catch {return undefined}
  }

  async copyOpened(source: FolderSync, liveId: string, name: string, expectedIdentity: string,
    check: ()=>boolean, progress: (bytes:number,phase:string)=>void) {
    if (!validWriteName(name) || !this.status.writeback) throw new Error('Invalid destination or filename.');
    const active=()=>{if(!check() || this.blocked() || source.blocked())throw new Error('Copy cancelled or access disconnected.')};
    active();
    const root=await this.verifyRoot();
    if(this.rootIdentity!==expectedIdentity)throw new Error('Destination changed.');
    const opened=await source.openLive(liveId);
    let sourceStamp: string;
    let stage: FileHandle|undefined, target: FileHandle|undefined;
    let stageInfo: Stats|undefined, targetInfo: Stats|undefined;
    const destination=join(root,name);
    const staging=join(root,'.pocketpc-copy-'+randomBytes(16).toString('hex')+'.part');
    let completed=false, reserved=false;
    const expectedName=pathKey(name);
    const checkRoot=async()=>{active();await this.verifyRoot();if(this.rootIdentity!==expectedIdentity)throw new Error('Destination changed.');active()};
    const verifySource=async()=>{
      active();
      if(fingerprint(await opened.handle.stat())!==sourceStamp)throw new Error('Source changed during copy.');
      const current=await source.openLive(liveId);
      try{if(fingerprint(await current.handle.stat())!==sourceStamp)throw new Error('Source changed during copy.')}
      finally{await current.handle.close()}
      active();
    };
    const verifyPath=async(pathname:string, info:Stats, size:number)=>{
      await checkRoot();
      const visible=await lstat(pathname);
      if(!visible.isFile()||visible.isSymbolicLink()||identity(visible)!==identity(info)||visible.size!==size||
         !pathEqual(await realpath(pathname),pathname))throw new Error('Copy destination changed.');
    };
    const removeOwned=async(pathname:string, info:Stats|undefined)=>{
      if(!info)return;
      try {
        await this.verifyRoot();
        const visible=await lstat(pathname);
        if(visible.isFile()&&!visible.isSymbolicLink()&&identity(visible)===identity(info)&&pathEqual(await realpath(pathname),pathname))
          await unlink(pathname);
      }catch{/* Leave any path that cannot be verified untouched. */}
    };
    // All data is streamed with bounded buffers; never stage a large file in SQLite or browser memory.
    const stream=async(input:FileHandle,output:FileHandle|undefined,phase:string)=>{
      const hash=createHash('sha256');
      const buffer=Buffer.alloc(1024*1024);
      let offset=0;
      try {
        progress(0,phase);
        while(offset<opened.file.size){
          active();
          if(offset%(16*1024*1024)===0)await checkRoot();
          const count=Math.min(buffer.length,opened.file.size-offset);
          const {bytesRead}=await input.read(buffer,0,count,offset);
          if(bytesRead!==count)throw new Error('Copy stopped: file changed or read was incomplete.');
          hash.update(buffer.subarray(0,count));
          if(output){
            let written=0;
            while(written<count){
              active();
              const result=await output.write(buffer,written,count-written,offset+written);
              if(!result.bytesWritten)throw new Error('Copy write was incomplete.');
              written+=result.bytesWritten;
            }
          }
          offset+=count;
          progress(offset,phase);
        }
        active();
        return hash.digest('hex');
      } finally {buffer.fill(0)}
    };
    try {
      sourceStamp=fingerprint(await opened.handle.stat());
      if(extname(name).toLowerCase()!==extname(opened.file.name).toLowerCase())throw new Error('Keep the original file extension.');
      if(this.copying.has(expectedName))throw new Error('A copy is already using this name.');
      this.copying.add(expectedName);reserved=true;
      // Reject conflicts before allocating disk space; publication is exclusive as well.
      try{await lstat(destination);throw new Error('A file or folder with that name already exists.')}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      await checkRoot();
      stage=await open(staging,'wx+');
      stageInfo=await stage.stat();
      const digest=await stream(opened.handle,stage,'copying');
      await stage.sync();
      await verifyPath(staging,stageInfo,opened.file.size);
      if(await stream(stage,undefined,'verifying')!==digest)throw new Error('Staged copy verification failed.');
      await verifySource();
      await verifyPath(staging,stageInfo,opened.file.size);
      await checkRoot();
      progress(opened.file.size,'publishing');
      try {
        await link(staging,destination);
        targetInfo=stageInfo;
      } catch(error) {
        if(!noHardLinks(error))throw error;
        await stage.close();
        stage=undefined;
        await verifySource();
        await checkRoot();
        // The rename completes the copy. These drives give no identity that
        // survives it, so the destination is never checked or removed afterwards:
        // another program's file there could not be told apart from ours.
        await moveWithoutReplacing(staging,destination);
        completed=true;
        return {name,folder:this.status.folder!,size:opened.file.size};
      }
      await verifyPath(destination,targetInfo!,opened.file.size);
      await verifySource();
      active();
      completed=true;
      return {name,folder:this.status.folder!,size:opened.file.size};
    } finally {
      try{await opened.handle.close()}catch{}
      try{await target?.close()}catch{}
      try{await stage?.close()}catch{}
      if(!completed)await removeOwned(destination,targetInfo);
      await removeOwned(staging,stageInfo);
      if(reserved)this.copying.delete(expectedName);
    }
  }

  async entries() {
    const root = await this.verifyRoot();
    const list = await readdir(root, { withFileTypes: true });
    await this.verifyRoot();
    return list;
  }

  // A new directory created by PocketPC, ready to receive published copies.
  async openNewChild(name: string, expectedIdentity: string, stillAuthorized: () => boolean) {
    await this.createChild(name, expectedIdentity, stillAuthorized);
    const child = new FolderSync(this.db, join(this.root!, name), true, this, this.status.folder + ' / ' + name);
    await child.verifyRoot();
    return { folder: child, identity: child.rootIdentity! };
  }

  async createChild(name: string, expectedIdentity: string, stillAuthorized: () => boolean) {
    if (!validFolderName(name) || !this.status.writeback || this.blocked()) throw new Error('Folder is not writable or name is invalid.');
    const root = await this.verifyRoot();
    if (this.rootIdentity !== expectedIdentity || this.blocked() || !stillAuthorized()) throw new Error('Destination changed or session disconnected.');
    const child = join(root, name);
    // Non-recursive creation is exclusive; an existing directory or file is never modified.
    await mkdir(child);
    const info = await lstat(child);
    if (!info.isDirectory() || info.isSymbolicLink() || !pathEqual(await realpath(child), child)) throw new Error('New directory could not be verified.');
    await this.verifyRoot();
    return { folder: this.status.folder + ' / ' + name };
  }

  private async existing(root: string, name: string, bytes: Buffer) {
    let info: Stats;
    try { info = await lstat(join(root, name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size !== bytes.length) return 'different';
    return (await this.readStable(root, name, info)).equals(bytes) ? 'same' : 'different';
  }

  // An interrupted save can leave this job's staging file, possibly still
  // hard-linked to the published copy.
  private async removeStaging(root: string, jobId: string) {
    const prefix = '.pocketpc-' + jobId + '-';
    for (const name of await readdir(root)) {
      if (!name.startsWith(prefix) || !/^[0-9a-f]{16}\.part$/.test(name.slice(prefix.length))) continue;
      await this.verifyRoot();
      if ((await lstat(join(root, name))).isFile()) await unlink(join(root, name));
    }
  }

  private async saveJob(root: string, job: WriteJob) {
    await this.removeStaging(root, job.id);
    const file = this.db.file(job.fileId);
    if (!file || !validWriteName(file.name)) throw new Error('Invalid file');
    const digest = createHash('sha256').update(file.bytes).digest('hex');
    const ext = extname(file.name);
    const stem = file.name.slice(0, -ext.length);
    const candidate = (i: number) => {
      if (!i) return file.name;
      const suffix = ' (PocketPC ' + job.id.slice(0, 8) + (i > 1 ? '-' + i : '') + ')';
      return stem.slice(0, 120 - suffix.length) + suffix + ext;
    };
    let name = job.finalName ?? file.name;
    if (!validWriteName(name)) throw new Error('Invalid destination');
    let status = await this.existing(root, name, file.bytes);
    if (status === 'different' || (!job.finalName && status === 'same')) {
      for (let i = 1; i <= 100; i++) {
        name = candidate(i);
        status = await this.existing(root, name, file.bytes);
        if (status === 'absent') break;
      }
      if (status !== 'absent') throw new Error('No free filename');
    }
    // The owner may have moved this job since it was listed.
    if (!this.db.planWrite(job, name)) return;
    if (status !== 'same') {
      const tmpName = '.pocketpc-' + job.id + '-' + randomBytes(8).toString('hex') + '.part';
      const tmp = join(root, tmpName);
      let created: Stats | undefined;
      await this.verifyRoot();
      try {
        const handle = await open(tmp, 'wx');
        try {
          created = await handle.stat();
          await handle.writeFile(file.bytes);
          await handle.sync();
        } finally { await handle.close(); }
        if (await this.existing(root, tmpName, file.bytes) !== 'same') throw new Error('Staging verification failed');
        await this.verifyRoot();
        // Atomic publication without replacing an existing path. Writing the final
        // name directly is not allowed: an interruption would leave a partial file.
        try { await link(tmp, join(root, name)); }
        catch (error) {
          if (!noHardLinks(error)) throw error;
          await this.verifyRoot();
          try { await moveWithoutReplacing(tmp, join(root, name)); }
          catch (moveError) {
            // Only a destination that stayed empty may be moved to another folder.
            if (await this.existing(root, name, file.bytes) === 'absent') throw new UnsafeTarget();
            throw moveError;
          }
        }
      } finally {
        if (created) {
          try {
            await this.verifyRoot();
            const current = await lstat(tmp);
            if (!current.isSymbolicLink() && identity(current) === identity(created)) await unlink(tmp);
          } catch { /* Leave an unverified staging path untouched. */ }
        }
      }
    }
    if (await this.existing(root, name, file.bytes) !== 'same') throw new Error('Destination verification failed');
    await this.verifyRoot();
    this.db.completeWrite(job, pathKey(name), name, digest, file);
  }

  private async flushWrites(root: string) {
    const target = this.writeTarget();
    if (!target) return;
    for (const job of this.db.pendingWrites(target)) {
      if (this.blocked()) break;
      try { await this.saveJob(root, job); }
      catch (error) {
        this.db.writeError(job, error instanceof UnsafeTarget ? error.message : 'Could not save safely. PocketPC will retry.');
      }
    }
  }

  private async reconcile() {
    if (this.blocked()) { this.markPaused(); return; }
    try {
      const root = await this.verifyRoot();
      const source = this.source!;
      this.status.targetReady = Boolean(this.writeTarget());
      await this.flushWrites(root);
      if (this.blocked()) { this.markPaused(); return; }
      const names = await readdir(root, { withFileTypes: true });
      const fullRead = Date.now() - this.lastVerify >= 60_000;
      const synced = new Set<string>();
      const seen = new Set<string>();
      const issues: SyncStatus['issues'] = [];
      const catalog = new Map<string, CatalogEntry>();
      this.catalogLimited = false;
      let skipped = 0;
      for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
        if (this.blocked()) { this.markPaused(); return; }
        if (!validFileName(entry.name)) continue;
        const relative = pathKey(entry.name);
        seen.add(relative);
        if(this.copying.has(relative))continue;
        let reason = 'File not ready to read';
        try {
          const filename = join(root, entry.name);
          if (!entry.isFile() || entry.isSymbolicLink() || !pathEqual(dirname(filename), root)) {
            reason = 'Linked or non-regular file';
            throw new Error(reason);
          }
          const before = await lstat(filename);
          if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
            reason = 'Linked or non-regular file';
            throw new Error(reason);
          }
          if (this.liveBrowse) {
            if (before.nlink !== 1 || before.size > liveFileLimit) { reason = 'Linked file or over 4 GiB'; throw new Error(reason); }
            if (catalog.size >= this.catalogBudget) { this.catalogLimited = true; continue; }
            const stamp = fingerprint(before);
            const id = hash(source + ':' + this.rootIdentity + ':' + relative + ':' + stamp);
            catalog.set(id, { id, name: entry.name, folder: this.status.folder!, folderId: this.id, size: before.size,
              modified: before.mtimeMs, mime: declaredMime(entry.name), snapshotAllowed: before.size > 0 && before.size <= maxBytes, stamp });
            this.db.markSyncState(source, relative, 'cached');
            continue;
          }
          if (before.size > maxBytes || before.size === 0) {
            reason = before.size === 0 ? 'Empty file' : 'Over ' + maxFileLabel;
            throw new Error(reason);
          }
          const stamp = fingerprint(before) + ':' + entry.name;
          if (!fullRead && this.known.get(relative) === stamp) {
            synced.add(relative);
            continue;
          }
          if (!this.db.canSyncFile(source, relative, before.size)) {
            reason = 'Workspace quota reached';
            throw new Error(reason);
          }
          const bytes = await this.readStable(root, entry.name, before);
          let mime: string;
          try { mime = fileMime(entry.name, bytes); }
          catch (error) { reason = (error as Error).message; throw error; }
          const digest = createHash('sha256').update(bytes).digest('hex');
          if (!this.db.syncFile(source, this.rootIdentity!, relative, digest, {
            name: entry.name, folder: this.status.folder!, mime, bytes,
          })) {
            reason = 'Workspace quota reached';
            throw new Error(reason);
          }
          this.known.set(relative, stamp);
          synced.add(relative);
          if (synced.size % 20 === 0) this.status.synced = synced.size;
        } catch {
          this.known.delete(relative);
          skipped++;
          if (issues.length < 10) issues.push({ name: entry.name, reason });
          this.db.markSyncState(source, relative, 'cached');
        }
      }
      await this.verifyRoot();
      if (this.blocked()) { this.markPaused(); return; }
      for (const entry of this.db.syncEntries(source)) {
        if (!seen.has(entry.relative_path)) {
          this.known.delete(entry.relative_path);
          this.db.markSyncState(source, entry.relative_path, 'missing');
        }
      }
      if (fullRead) this.lastVerify = Date.now();
      this.catalog = catalog;
      this.db.prune();
      Object.assign(this.status, { state: 'online', synced: synced.size, indexed: catalog.size, skipped, lastScan: Date.now(), issues });
    } catch (error) {
      this.markUnavailable();
      const safeReasons=['Folder is outside its approved parent.','Choose a regular directory.','Selected directory identity changed.',
        'Selected directory path is not canonical or contains a linked ancestor.','Selected directory changed.'];
      const code=(error as NodeJS.ErrnoException).code;
      const reason=error instanceof Error&&safeReasons.includes(error.message)?error.message:
        code==='ENOENT'?'Approved folder no longer exists.':
        code==='EACCES'||code==='EPERM'?'Access to approved folder was denied.':
        code==='EBUSY'?'Approved folder is busy.':'Approved folder is unavailable.';
      this.status.issues=[{name:'Folder',reason}];
    }
  }
}

// Each configured folder is an independent, explicitly approved root.
// No client-supplied path is ever resolved on the PC.
export function configuredFolders(legacy?: string, additional?: string) {
  const unique = new Map<string, string>();
  for (const raw of [legacy, ...(additional?.split(';') ?? [])]) {
    if (!raw?.trim()) continue;
    const path = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(path)) throw new Error('Use absolute paths for sync folders.');
    const absolute = resolve(path);
    unique.set(pathKey(absolute), absolute);
  }
  const paths = [...unique.values()];
  if (paths.length > 8) throw new Error('Choose at most eight sync folders.');
  const labels = paths.map(p => pathKey(basename(p) || 'Selected folder'));
  if (new Set(labels).size !== labels.length) throw new Error('Sync folders must have distinct names.');
  return paths;
}

export function validateRecursiveRoots(directories: string[]) {
  for (const dir of directories) {
    if (pathEqual(dir, parse(dir).root) || pathEqual(dir, resolve(homedir())) || within(dir, resolve(homedir())) || excludedDirectory(basename(dir)))
      throw new Error('Recursive sync requires a specific personal folder, not a drive, home directory or system folder.');
    if (directories.some(other => !pathEqual(dir, other) && within(other, dir)))
      throw new Error('Recursive sync roots must not overlap.');
  }
}

export class FolderWorkspace {
  private roots: FolderSync[];
  private readonly db: Storage;
  private readonly recursive: boolean;
  readonly liveBrowse: boolean;
  private nested = new Map<string, FolderSync>();
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private limited = false;
  private discovered: FolderSync[] = [];
  constructor(db: Storage, directories: string[], writable: boolean, recursive = false, readOnly: string[] = [], liveBrowse = false) {
    this.db = db;
    this.recursive = recursive;
    this.liveBrowse = liveBrowse;
    if (readOnly.some(dir => !directories.some(root => pathEqual(root, dir)))) throw new Error('Read-only folders must be selected sync roots.');
    if (recursive) validateRecursiveRoots(directories);
    this.roots = directories.map(directory => new FolderSync(db, directory, writable && !readOnly.some(dir => pathEqual(dir, directory)), undefined, undefined, liveBrowse));
  }
  start() { void this.scan(); this.timer = setInterval(() => { void this.scan(); }, 4000); }
  async stop() { clearInterval(this.timer); await this.running; }
  scan() {
    if (this.running) return this.running;
    if (this.db.isSyncPaused()) { for (const folder of this.all()) folder.markPaused(); return Promise.resolve(); }
    this.running = this.reconcile().finally(() => { this.running = undefined; });
    return this.running;
  }
  private async reconcile() {
    this.limited = false;
    const found = new Map<string, FolderSync>();
    const queue = this.roots.map(root => ({ root, depth: 0 }));
    let remaining = liveCatalogLimit;
    // Bounded breadth-first discovery. Never interpret a browser-provided filesystem path.
    for (let i = 0; i < queue.length; i++) {
      const { root, depth } = queue[i];
      await root.scan(Math.min(5000, remaining));
      remaining -= root.liveCount;
      if (root.catalogLimited) this.limited = true;
      if (!this.recursive || root.status.state !== 'online') continue;
      let children: string[];
      try { children = await root.children(); } catch { continue; }
      for (const dir of children) {
        if (depth >= 6 || queue.length >= 128) { this.limited = true; break; }
        const key = pathKey(dir);
        const child = this.nested.get(key) ?? new FolderSync(this.db, dir, root.status.writeback, root, root.status.folder + ' / ' + basename(dir), this.liveBrowse);
        found.set(key, child);
        queue.push({ root: child, depth: depth + 1 });
      }
    }
    for (const [key, root] of this.nested) if (!found.has(key)) root.markUnavailable();
    this.nested = found;
    this.discovered = [...found.values()];
  }
  private all() { return [...this.roots, ...this.discovered]; }
  liveFiles() { return this.liveBrowse ? this.all().flatMap(root => root.liveFiles()).slice(0, liveCatalogLimit) : []; }
  async openLive(id: string) {
    const folder = this.all().find(root => root.hasLive(id));
    if (!folder) throw new Error('Live file unavailable. Refresh live files.');
    return folder.openLive(id);
  }
  hasLive(id: string) { return this.all().some(folder => folder.hasLive(id)); }
  liveInfo(id: string) { return this.all().map(folder => folder.liveInfo(id)).find(Boolean); }
  async cacheLive(id: string, stillAuthorized: () => boolean) {
    const folder = this.all().find(root => root.hasLive(id));
    if (!folder) throw new Error('Live file unavailable. Refresh live files.');
    return folder.cacheLive(id, stillAuthorized);
  }
  async copyLive(id:string, targetId:string, name:string, stillAuthorized:()=>boolean, progress:(bytes:number,phase:string)=>void) {
    const source=this.all().find(folder=>folder.hasLive(id));
    const target=this.writeTarget(targetId);
    const destination=target&&this.all().find(folder=>folder.id===target.source);
    if(!source||!target||!destination)throw new Error('Source or writable destination is unavailable.');
    const result=await destination.copyOpened(source,id,name,target.identity,stillAuthorized,progress);
    void this.scan();
    return result;
  }
  // Everything PocketPC may read under one approved folder, with what it leaves out.
  async folderSnapshot(id: string) {
    await this.scan();
    const top = this.all().find(folder => folder.id === id);
    if (!this.liveBrowse || !top || top.blocked() || top.status.state !== 'online') throw new Error('PC folder is unavailable or paused.');
    const files: { path: string; size: number; liveId: string; name: string; parent: string; source: FolderSync }[] = [];
    const directories: string[] = [], omitted: { path: string; reason: string }[] = [];
    const queue = [{ folder: top, prefix: '' }];
    for (let i = 0; i < queue.length; i++) {
      const { folder, prefix } = queue[i];
      if (folder.catalogLimited) throw new Error('This folder has more files than PocketPC indexes. Choose a smaller folder.');
      const listed = new Map(folder.liveFiles().map(file => [file.name, file]));
      for (const entry of (await folder.entries()).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = prefix + entry.name;
        const omit = (reason: string) => omitted.push({ path, reason });
        if (entry.isSymbolicLink()) omit('Link or junction');
        else if (entry.isDirectory()) {
          const directory = join(folder.directory, entry.name);
          const child = this.all().find(item => pathEqual(item.directory, directory));
          if (excludedDirectory(entry.name)) omit('Hidden or system folder');
          else if (!this.recursive) omit('Nested folders are not enabled');
          else if (!child) omit('Not indexed: beyond the folder discovery limit or newly added');
          else if (child.blocked()) omit('Paused folder');
          else if (child.status.state !== 'online') omit('Folder unavailable');
          else { directories.push(path); queue.push({ folder: child, prefix: path + '/' }); }
        } else {
          const file = listed.get(entry.name);
          if (!file) { omit('Unsupported type, linked, over 4 GiB or not indexed'); continue; }
          try { await (await folder.openLive(file.id)).handle.close(); }
          catch { omit('Unreadable, or content does not match its type'); continue; }
          files.push({ path, size: file.size, liveId: file.id, name: file.name, parent: prefix.slice(0, -1), source: folder });
        }
      }
    }
    if (top.blocked()) throw new Error('PC folder is unavailable or paused.');
    return { name: basename(top.directory) || 'PC folder', directory: top.directory, files, directories, omitted };
  }

  // Creates a new folder and publishes every file into it with the single-file
  // safe copy. Nothing existing is opened for writing.
  async copyFolder(folderId: string, targetId: string, name: string, stillAuthorized: () => boolean,
    progress: (bytes: number, phase: string, size: number) => void) {
    const target = this.writeTarget(targetId);
    const destination = target && this.all().find(folder => folder.id === target.source);
    if (!target || !destination) throw new Error('Source or writable destination is unavailable.');
    if (!this.recursive) throw new Error('Enable nested folders first.');
    if (!validFolderName(name)) throw new Error('Invalid destination or filename.');
    const snapshot = await this.folderSnapshot(folderId);
    if (pathEqual(destination.directory, snapshot.directory) || within(snapshot.directory, destination.directory))
      throw new Error('Choose a destination outside the folder being copied.');
    const size = snapshot.files.reduce((n, file) => n + file.size, 0);
    let copied = 0, done = 0, created = false;
    progress(0, 'preparing', size);
    try {
      const nodes = new Map([['', await destination.openNewChild(name, target.identity, stillAuthorized)]]);
      created = true;
      // Parents precede children because the snapshot was walked breadth first.
      for (const path of snapshot.directories) {
        const cut = path.lastIndexOf('/');
        const parent = nodes.get(cut < 0 ? '' : path.slice(0, cut))!;
        nodes.set(path, await parent.folder.openNewChild(path.slice(cut + 1), parent.identity, stillAuthorized));
      }
      for (const file of snapshot.files) {
        const node = nodes.get(file.parent)!;
        await node.folder.copyOpened(file.source, file.liveId, file.name, node.identity, stillAuthorized,
          (bytes, phase) => progress(copied + bytes, phase, size));
        copied += file.size;
        done++;
      }
    } catch (error) {
      if (created) Object.assign(error as Error, { incomplete: { done, total: snapshot.files.length } });
      throw error;
    } finally { if (created) void this.scan(); }
    return { files: done, size, omitted: snapshot.omitted.length };
  }

  async diskCapacity() {
    const results=await Promise.all(this.roots.map(root=>root.diskCapacity()));
    return results.filter(Boolean);
  }
  async createFolder(id: string, name: string, stillAuthorized: () => boolean) {
    if (!this.recursive) throw new Error('Enable nested folders first.');
    const target = this.writeTarget(id);
    const root = target && this.all().find(folder => folder.id === target.source);
    if (!root || !target) throw new Error('Choose a writable PC folder.');
    const created = await root.createChild(name, target.identity, stillAuthorized);
    void this.scan();
    return created;
  }
  async setPaused(paused: boolean) {
    this.db.setSyncPaused(paused);
    if (paused) {
      await this.running;
      for (const folder of this.all()) folder.markPaused();
      this.db.markAllSourcesCached();
    } else void this.scan();
  }
  setExcluded(id: string, excluded: boolean) {
    if (excluded) {
      const folder = this.all().find(root => root.id === id);
      if (!folder) return false;
      this.db.exclude(folder.id, folder.status.folder!);
      folder.markPaused();
    } else if (!this.db.include(id)) return false;
    void this.scan();
    return true;
  }
  targets() {
    return this.all().flatMap(root => {
      const target = root.writeTarget();
      return target ? [{ ...target, id: hash(target.source + ':' + target.identity) }] : [];
    });
  }
  writeTarget(id?: string | null) {
    const targets = this.targets();
    return id ? targets.find(t => t.id === id) : targets.length === 1 ? targets[0] : undefined;
  }
  originalTarget(source: unknown, identity: unknown) {
    return this.targets().find(t => t.source === source && t.identity === identity);
  }
  get status() {
    const roots = this.roots.map(root => root.status);
    const folders = this.all().map(root => ({ ...root.status, id: root.id, excluded: this.db.isExcluded(root.id), state: root.blocked() ? 'paused' : root.status.state, targetReady: Boolean(root.writeTarget()) }));
    const primary = roots[0];
    return { ...primary,
      state: this.db.isSyncPaused() || folders.every(r => r.state === 'paused') ? 'paused' : folders.some(r => r.state === 'online') ? 'online' : folders.some(r => r.state === 'scanning') ? 'scanning' : 'unavailable',
      synced: folders.reduce((n, r) => n + r.synced, 0),
      indexed: folders.reduce((n, r) => n + (r.indexed ?? 0), 0),
      liveBrowse: this.liveBrowse,
      writeback: roots.some(r => r.writeback),
      skipped: folders.reduce((n, r) => n + r.skipped, 0),
      targetReady: this.targets().length > 0,
      folders,
      recursive: this.recursive,
      discoveryLimited: this.limited,
      paused: this.db.isSyncPaused(),
      exclusions: this.db.exclusions(),
      targets: this.targets().map(({ id, folder, source }) => ({ id, folder, state: folders.find(item => item.id === source)?.state ?? 'unavailable' })),
    };
  }
}
