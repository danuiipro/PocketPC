import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { token, type StoredFile } from './storage.ts';
import { maxBytes } from './file-types.ts';

const quota = 100 * 1024 * 1024;
const lifetime = 5 * 60 * 1000;
const verifier = 'PocketPC private vault v1';
type Unlock = { key: Buffer; expires: number; timer: ReturnType<typeof setTimeout> };
export class VaultError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function seal(key: Buffer, aad: string, plain: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  cipher.setAAD(Buffer.from(aad));
  const bytes = Buffer.concat([cipher.update(plain),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),bytes]);
}
function open(key: Buffer, aad: string, sealed: Uint8Array) {
  if (sealed.length < 28) throw new Error('Invalid encrypted record.');
  const decipher = createDecipheriv('aes-256-gcm',key,sealed.subarray(0,12),{authTagLength:16});
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(sealed.subarray(12,28));
  const partial = decipher.update(sealed.subarray(28));
  try { return Buffer.concat([partial,decipher.final()]); }
  finally { partial.fill(0); }
}
function derive(passphrase: unknown, salt: Uint8Array): Promise<Buffer> {
  if (typeof passphrase !== 'string' || passphrase.length < 16 || Buffer.byteLength(passphrase) > 512)
    throw new VaultError(400,'Use a separate passphrase of at least 16 characters (up to 512 bytes).');
  return new Promise((resolve,reject) => scrypt(passphrase,salt,32,{N:131072,r:8,p:1,maxmem:192*1024*1024},(err,key) => err ? reject(err) : resolve(key)));
}
export class Vault {
  private db: DatabaseSync;
  private unlocked = new Map<string,Unlock>();
  private pending: { binding: string; cancelled: boolean } | undefined;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS vault_config (
      id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL, verifier BLOB NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, lockedUntil INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS vault_files (
      id TEXT PRIMARY KEY, metadata BLOB NOT NULL, ciphertext BLOB NOT NULL, size INTEGER NOT NULL
    );`);
  }
  status(binding: string) {
    const configured = Boolean(this.db.prepare('SELECT 1 FROM vault_config WHERE id=1').get());
    const session = this.unlocked.get(binding);
    if (session && session.expires <= Date.now()) this.lock(binding);
    return { configured, unlocked: this.unlocked.has(binding), expires: this.unlocked.get(binding)?.expires ?? null };
  }
  lock(binding: string) {
    if (this.pending?.binding === binding) this.pending.cancelled = true;
    const session = this.unlocked.get(binding);
    if (session) { clearTimeout(session.timer); session.key.fill(0); this.unlocked.delete(binding); }
  }
  close() {
    if (this.pending) this.pending.cancelled = true;
    for (const binding of this.unlocked.keys()) this.lock(binding);
  }
  prune(valid: (binding: string)=>boolean) {
    for (const binding of this.unlocked.keys()) if (!valid(binding)) this.lock(binding);
    if (this.pending && !valid(this.pending.binding)) this.pending.cancelled = true;
  }
  private key(binding: string) {
    if (!this.status(binding).unlocked) throw new VaultError(423,'Private vault is locked.');
    return this.unlocked.get(binding)!.key;
  }
  async access(binding: string, passphrase: unknown, setup: boolean, authorized: ()=>boolean) {
    if (this.pending) throw new VaultError(429,'Another vault request is in progress. Try again shortly.');
    const config = this.db.prepare('SELECT * FROM vault_config WHERE id=1').get();
    if (setup && config) throw new VaultError(409,'A private vault already exists.');
    if (!setup && !config) throw new VaultError(409,'Create your private vault first.');
    if (config && Number(config.lockedUntil) > Date.now()) throw new VaultError(429,'Too many attempts. Wait one minute.');
    if (typeof passphrase !== 'string' || passphrase.length < 16 || Buffer.byteLength(passphrase)>512)
      throw new VaultError(400,'Use a separate passphrase of at least 16 characters (up to 512 bytes).');
    this.lock(binding);
    const pending = {binding,cancelled:false}; this.pending = pending;
    let key: Buffer | undefined;
    try {
      const salt = setup ? randomBytes(16) : Buffer.from(config!.salt as Uint8Array);
      if (config) {
        const failures = Number(config.lockedUntil) ? 1 : Number(config.failures) + 1;
        this.db.prepare('UPDATE vault_config SET failures=?,lockedUntil=? WHERE id=1').run(failures,failures>=5 ? Date.now()+60000 : 0);
      }
      key = await derive(passphrase,salt);
      if (pending.cancelled || !authorized()) throw new VaultError(401,'Session disconnected or vault locked.');
      if (setup) {
        this.db.prepare('INSERT INTO vault_config (id,salt,verifier) VALUES (1,?,?)')
          .run(salt,seal(key,'vault-verifier-v1',Buffer.from(verifier)));
      } else {
        let verified = false;
        try {
          const plain = open(key,'vault-verifier-v1',config!.verifier as Uint8Array);
          verified = plain.toString() === verifier;
          plain.fill(0);
        } catch {}
        if (!verified) throw new VaultError(401,'Incorrect vault passphrase or damaged vault.');
        this.db.exec('UPDATE vault_config SET failures=0,lockedUntil=0 WHERE id=1');
      }
      const expires = Date.now()+lifetime;
      const timer = setTimeout(()=>this.lock(binding),lifetime); timer.unref();
      this.unlocked.set(binding,{key,expires,timer}); key=undefined;
      return this.status(binding);
    } finally { key?.fill(0); this.pending=undefined; }
  }
  list(binding: string) {
    const key = this.key(binding);
    return this.db.prepare('SELECT id,metadata FROM vault_files ORDER BY rowid DESC').all().map(row=>{
      const plain = open(key,'vault-meta-v1:'+row.id,row.metadata as Uint8Array);
      try { return { id:row.id,...JSON.parse(plain.toString('utf8')) }; }
      finally { plain.fill(0); }
    });
  }
  add(binding: string,file: StoredFile) {
    const key = this.key(binding);
    const usage = this.db.prepare('SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM vault_files').get()!;
    if (Number(usage.n)>=100 || file.bytes.length>maxBytes || Number(usage.bytes)+file.bytes.length>quota)
      throw new VaultError(409,'Vault limit: 100 files and 100 MiB total.');
    const id=token();
    const metadata={name:file.name,mime:file.mime,size:file.bytes.length,created:Date.now()};
    this.db.prepare('INSERT INTO vault_files VALUES (?,?,?,?)').run(id,
      seal(key,'vault-meta-v1:'+id,Buffer.from(JSON.stringify(metadata))),
      seal(key,'vault-bytes-v1:'+id,file.bytes),file.bytes.length);
    return {id,...metadata};
  }
  fileSize(binding:string,id:string): number | undefined {
    this.key(binding);
    const row=this.db.prepare('SELECT size FROM vault_files WHERE id=?').get(id);
    return row ? Number(row.size) : undefined;
  }
  file(binding: string,id:string): StoredFile | undefined {
    const key=this.key(binding);
    const row=this.db.prepare('SELECT metadata,ciphertext FROM vault_files WHERE id=?').get(id);
    if (!row) return;
    const plain=open(key,'vault-meta-v1:'+id,row.metadata as Uint8Array);
    try {
      const meta=JSON.parse(plain.toString());
      const bytes=open(key,'vault-bytes-v1:'+id,row.ciphertext as Uint8Array);
      if(bytes.length!==meta.size){bytes.fill(0);throw new Error('Invalid vault file.')}
      return {name:meta.name,mime:'application/octet-stream',folder:'Private vault',bytes};
    } finally {plain.fill(0)}
  }
  remove(binding:string,id:string) {
    this.key(binding);
    return Boolean(this.db.prepare('DELETE FROM vault_files WHERE id=?').run(id).changes);
  }
}
