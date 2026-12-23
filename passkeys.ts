import { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { AuthStore } from './auth.ts';

type Challenge = { challenge: string; expires: number; binding: string; kind: 'register' | 'login'; label: string; role: 'owner' | 'viewer' };
// The passkeys that belong to one device: the one its session signed in with, and
// any that its own browser reported creating on itself. Nothing else is inferred.
// Reads the database directly, so it also works when this address has no passkeys.
export function devicePasskeys(auth: AuthStore, deviceId: string, passkeyId: string | null) {
  const columns = auth.db.prepare('PRAGMA table_info(passkeys)').all().map(c=>c.name);
  if (!columns.length) return [];
  const linked = columns.includes('deviceId');
  return auth.db.prepare('SELECT id,label,'+(linked?'deviceId':'NULL AS deviceId')+' FROM passkeys WHERE generation=? AND (id=?'+(linked?' OR deviceId=?':'')+') ORDER BY created')
    .all(auth.generation,passkeyId,...(linked?[deviceId]:[])) as { id: string; label: string; deviceId: string | null }[];
}
export function deletePasskeys(auth: AuthStore, ids: string[]) {
  for (const id of ids) auth.db.prepare('DELETE FROM passkeys WHERE generation=? AND id=?').run(auth.generation,id);
}
export class Passkeys {
  private pending = new Map<string, Challenge>();
  readonly origin: string;
  readonly rpID: string;
  readonly userID: Buffer;
  readonly auth: AuthStore;
  constructor(auth: AuthStore, origin: string) {
    this.auth = auth;
    this.origin = new URL(origin).origin;
    this.rpID = new URL(origin).hostname;
    this.userID = createHash('sha256').update('PocketPC:' + auth.generation + ':' + this.rpID).digest();
    auth.db.exec(`CREATE TABLE IF NOT EXISTS passkeys (
      generation TEXT NOT NULL, rpID TEXT NOT NULL, id TEXT NOT NULL,
      publicKey BLOB NOT NULL, counter INTEGER NOT NULL, label TEXT NOT NULL,
      created INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(generation,rpID,id)
    );
    DELETE FROM passkeys WHERE generation NOT IN (SELECT generation FROM authenticator)`);
    if (!auth.db.prepare('PRAGMA table_info(passkeys)').all().some(c=>c.name==='role')) auth.db.exec("ALTER TABLE passkeys ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
    // Older passkeys stay NULL: which device created them is unknown.
    if (!auth.db.prepare('PRAGMA table_info(passkeys)').all().some(c=>c.name==='deviceId')) auth.db.exec('ALTER TABLE passkeys ADD COLUMN deviceId TEXT');
  }
  static create(auth: AuthStore | undefined, tls: boolean, name: string | undefined, host: string, port: number) {
    if (!auth) return undefined;
    const hostname = tls ? name : host === '127.0.0.1' ? 'localhost' : undefined;
    if (!hostname || isIP(hostname)) return undefined;
    return new Passkeys(auth, (tls ? 'https://' : 'http://') + hostname + ':' + port);
  }
  available(host: string | undefined) { return Boolean(host && host.toLowerCase() === new URL(this.origin).host); }
  current() {
    return this.auth.db.prepare('SELECT generation FROM authenticator WHERE id=1').get()?.generation === this.auth.generation;
  }
  list() {
    return this.auth.db.prepare('SELECT id,label,created,used,role FROM passkeys WHERE generation=? AND rpID=? ORDER BY created DESC').all(this.auth.generation,this.rpID);
  }
  has(id: string) {
    return Boolean(this.role(id));
  }
  role(id: string) {
    if(!this.current())return undefined;
    const row=this.auth.db.prepare('SELECT role FROM passkeys WHERE generation=? AND rpID=? AND id=?').get(this.auth.generation,this.rpID,id);
    return row?.role==='owner'?'owner' as const:row?.role==='viewer'?'viewer' as const:undefined;
  }
  setRole(id:string,role:'owner'|'viewer') {
    if(!this.current()||!['owner','viewer'].includes(role))return false;
    return Boolean(this.auth.db.prepare('UPDATE passkeys SET role=? WHERE generation=? AND rpID=? AND id=?').run(role,this.auth.generation,this.rpID,id).changes);
  }
  revoke(id: string) {
    return Boolean(this.auth.db.prepare('DELETE FROM passkeys WHERE generation=? AND rpID=? AND id=?').run(this.auth.generation,this.rpID,id).changes);
  }
  private reserve(kind: Challenge['kind'], binding: string, challenge: string, label = '', role: 'owner' | 'viewer' = 'owner') {
    const now = Date.now();
    for (const [id, value] of this.pending) if (value.expires <= now) this.pending.delete(id);
    if ([...this.pending.values()].filter(value=>value.kind===kind).length >= (kind==='login'?64:16)) throw new Error('Too many pending passkey requests. Try again shortly.');
    if(kind==='login'&&binding&&[...this.pending.values()].filter(value=>value.kind==='login'&&value.binding===binding).length>=8)throw Error('Too many pending passkey requests from this peer.');
    const requestId = randomBytes(32).toString('base64url');
    this.pending.set(requestId, { challenge, expires: now + 120000, kind, binding, label, role });
    return requestId;
  }
  private take(id: unknown, kind: Challenge['kind'], binding: string) {
    if (typeof id !== 'string') throw new Error('Invalid passkey request.');
    const value = this.pending.get(id);
    if (!value || value.kind !== kind || value.binding !== binding) throw new Error('Invalid passkey request.');
    this.pending.delete(id);
    if (value.expires <= Date.now() || !this.current()) throw new Error('Passkey request expired.');
    return value;
  }
  async registerOptions(binding: string, label: string, role: 'owner' | 'viewer' = 'owner') {
    if (!this.current() || this.list().length >= 16) throw new Error('Passkey limit reached or authenticator changed.');
    const options = await generateRegistrationOptions({
      rpName: 'PocketPC', rpID: this.rpID, userID: this.userID, userName: 'PocketPC owner',
      attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: this.list().map(row => ({ id: String(row.id) })),
      timeout: 120000,
    });
    return { options, requestId: this.reserve('register', binding, options.challenge, label, role) };
  }
  async register(binding: string, body: any, authorized: () => boolean, deviceId: string | null = null) {
    const request = this.take(body.requestId,'register',binding);
    const verified = await verifyRegistrationResponse({ response: body.response, expectedChallenge: request.challenge,
      expectedOrigin: this.origin, expectedRPID: this.rpID, requireUserVerification: true, requireUserPresence: true });
    if (!verified.verified || !verified.registrationInfo.userVerified || !authorized() || !this.current() || this.list().length >= 16)
      throw new Error('Passkey registration could not be verified.');
    const credential = verified.registrationInfo.credential;
    // A phone or security key used from another browser reports cross-platform
    // and must not be linked to the session that asked for it.
    const creator = body.response?.authenticatorAttachment === 'platform' ? deviceId : null;
    this.auth.db.prepare('INSERT INTO passkeys (generation,rpID,id,publicKey,counter,label,created,used,role,deviceId) VALUES (?,?,?,?,?,?,?,?,?,?)').run(this.auth.generation,this.rpID,credential.id,credential.publicKey,credential.counter,request.label,Date.now(),0,request.role,creator);
  }
  async loginOptions(binding = '') {
    const options = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: 'required', timeout: 120000 });
    return { options, requestId: this.reserve('login',binding,options.challenge) };
  }
  async login(body: any, binding = '') {
    const request = this.take(body.requestId,'login',binding);
    const id = body.response?.id;
    if (typeof id !== 'string' || body.response?.response?.userHandle !== this.userID.toString('base64url')) throw new Error('Passkey not recognized.');
    const row = this.auth.db.prepare('SELECT publicKey,counter,role FROM passkeys WHERE generation=? AND rpID=? AND id=?').get(this.auth.generation,this.rpID,id);
    if (!row || !(row.publicKey instanceof Uint8Array)) throw new Error('Passkey not recognized.');
    const verified = await verifyAuthenticationResponse({ response: body.response, expectedChallenge: request.challenge,
      expectedOrigin: this.origin, expectedRPID: this.rpID, requireUserVerification: true,
      credential: { id, publicKey: row.publicKey, counter: Number(row.counter) } });
    if (!verified.verified || !verified.authenticationInfo.userVerified || !this.current()) throw new Error('Passkey verification failed.');
    // A permission change while the asynchronous assertion is being verified
    // invalidates the old authorization decision.
    const update = this.auth.db.prepare('UPDATE passkeys SET counter=?,used=? WHERE generation=? AND rpID=? AND id=? AND counter=? AND role=?')
      .run(verified.authenticationInfo.newCounter,Date.now(),this.auth.generation,this.rpID,id,Number(row.counter),row.role);
    if (!update.changes) throw new Error('Passkey changed. Try again.');
    return { id, role: row.role === 'owner' ? 'owner' as const : 'viewer' as const };
  }
}
