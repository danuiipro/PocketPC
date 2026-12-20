import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// RFC 6238, interoperable with authenticator apps: SHA-1, six digits, 30 seconds.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(bytes: Buffer) {
  let bits = 0, value = 0, result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { result += alphabet[(value >>> (bits -= 5)) & 31]; }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}
export function otp(secret: Buffer, step: number, digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}
export function matchingStep(secret: Buffer, code: string, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 30_000);
  for (const candidate of [current, current - 1, current + 1]) {
    if (candidate >= 0 && timingSafeEqual(Buffer.from(code), Buffer.from(otp(secret, candidate)))) return candidate;
  }
  return null;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const authPath = () => process.env.POCKETPC_AUTH_DB ??
  (process.env.POCKETPC_DB ? resolve(process.env.POCKETPC_DB) + '.auth.sqlite' : fileURLToPath(new URL('./.pocketpc/auth.sqlite', import.meta.url)));

export class AuthStore {
  readonly db: DatabaseSync;
  readonly generation: string;
  private readonly secret: Buffer;
  constructor(filename: string) {
    if (!existsSync(filename)) throw new Error('Authenticator database missing.');
    const db = new DatabaseSync(filename);
    this.db = db;
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON');
      const row = db.prepare('SELECT generation, secret FROM authenticator WHERE id = 1').get();
      if (!row || typeof row.generation !== 'string' || !/^[a-f0-9]{32}$/.test(row.generation) || !(row.secret instanceof Uint8Array) || row.secret.length !== 20)
        throw new Error('Invalid authenticator configuration.');
      this.generation = row.generation;
      this.secret = Buffer.from(row.secret);
    } catch (error) { db.close(); throw error; }
  }
  static open() { return existsSync(authPath()) ? new AuthStore(authPath()) : undefined; }
  static provision(filename: string, secret: Buffer, confirmedStep: number) {
    if (secret.length !== 20 || !Number.isInteger(confirmedStep) || confirmedStep < 0) throw new Error('Invalid authenticator enrollment.');
    mkdirSync(dirname(resolve(filename)), { recursive: true });
    const db = new DatabaseSync(filename);
    const codes = Array.from({ length: 8 }, () => randomBytes(16).toString('base64url'));
    try {
      db.exec(`PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS authenticator (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL, secret BLOB NOT NULL, lastStep INTEGER NOT NULL, failures INTEGER NOT NULL, lockedUntil INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery (digest TEXT PRIMARY KEY);
        DELETE FROM recovery; DELETE FROM authenticator;`);
      db.prepare('INSERT INTO authenticator VALUES (1, ?, ?, ?, 0, 0)').run(randomBytes(16).toString('hex'), secret, confirmedStep);
      for (const code of codes) db.prepare('INSERT INTO recovery VALUES (?)').run(digest(code));
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    finally { db.close(); }
    return codes;
  }
  verify(code: string, now = Date.now()): 'ok' | 'invalid' | 'locked' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT generation, lastStep, failures, lockedUntil FROM authenticator WHERE id = 1').get()!;
      if (row.generation !== this.generation) throw new Error('Authenticator changed. Restart PocketPC.');
      if (Number(row.lockedUntil) > now) { this.db.exec('COMMIT'); return 'locked'; }
      const step = matchingStep(this.secret, code, now);
      let accepted = step !== null && step > Number(row.lastStep);
      if (accepted) this.db.prepare('UPDATE authenticator SET lastStep = ? WHERE id = 1').run(step!);
      else if (/^[A-Za-z0-9_-]{22}$/.test(code)) accepted = Boolean(this.db.prepare('DELETE FROM recovery WHERE digest = ?').run(digest(code)).changes);
      if (accepted) this.db.exec('UPDATE authenticator SET failures=0, lockedUntil=0 WHERE id=1');
      else {
        const failures = Number(row.lockedUntil) ? 1 : Number(row.failures) + 1;
        this.db.prepare('UPDATE authenticator SET failures=?, lockedUntil=? WHERE id=1').run(failures, failures >= 5 ? now + 60_000 : 0);
      }
      this.db.exec('COMMIT');
      return accepted ? 'ok' : 'invalid';
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); this.secret.fill(0); }
}
