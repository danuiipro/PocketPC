import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rm, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { AuthStore } from '../auth.ts';
import { Passkeys, devicePasskeys } from '../passkeys.ts';

const secret = Buffer.from('12345678901234567890');
async function removeFixture(directory) {
  if (/^pocketpc-remove-[^\\/]+$/.test(relative(resolve(tmpdir()), resolve(directory))))
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
}

// A minimal software authenticator: enough CBOR for an unattested ES256 passkey.
const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
const cbor = value => Buffer.isBuffer(value) ? Buffer.concat([head(2, value.length), value]) :
  typeof value === 'string' ? Buffer.concat([head(3, value.length), Buffer.from(value)]) :
  typeof value === 'number' ? (value < 0 ? head(1, -1 - value) : head(0, value)) :
  Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
const sha = value => createHash('sha256').update(value).digest();
function softwarePasskey(origin) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rawId = randomBytes(32), id = rawId.toString('base64url'), rpHash = sha(new URL(origin).hostname);
  let userHandle;
  const client = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const envelope = response => ({ id, rawId: id, type: 'public-key', clientExtensionResults: {}, response });
  return {
    create(options, attachment) {
      userHandle = options.user.id;
      const jwk = publicKey.export({ format: 'jwk' });
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const authData = Buffer.concat([rpHash, Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, rawId.length]), rawId, cose]);
      return { ...envelope({ clientDataJSON: client('webauthn.create', options.challenge).toString('base64url'),
        attestationObject: cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])).toString('base64url') }), authenticatorAttachment: attachment };
    },
    get(options) {
      const clientData = client('webauthn.get', options.challenge);
      const authData = Buffer.concat([rpHash, Buffer.from([0x05, 0, 0, 0, 0])]);
      return envelope({ clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'),
        signature: sign('sha256', Buffer.concat([authData, sha(clientData)]), privateKey).toString('base64url'), userHandle });
    },
  };
}

test('removing a device ends its sessions, passkey and tickets and nothing else', async () => {
  const directory = await fixtureDirectory('pocketpc-remove-');
  const folder = join(directory, 'PC-files');
  await mkdir(folder);
  await writeFile(join(folder, 'from-home.txt'), 'fixture content');
  const port = await fixturePort(), origin = 'http://localhost:' + port, key = 'remove_device_workspace_key_123456';
  const previous = { ...process.env };
  for (const name of Object.keys(process.env)) if (name.startsWith('POCKETPC_') || name === 'PORT') delete process.env[name];
  Object.assign(process.env, { POCKETPC_DB: join(directory, 'state.sqlite'), POCKETPC_AUTH_DB: join(directory, 'auth.sqlite'),
    POCKETPC_CONFIG: join(directory, 'unused.json'), POCKETPC_HOST: '127.0.0.1', PORT: String(port), POCKETPC_WORKSPACE_KEY: key,
    POCKETPC_SYNC_DIR: folder, POCKETPC_LIVE_BROWSE: '1', POCKETPC_WRITEBACK: '0', POCKETPC_DEVICE_APPROVAL: '0' });
  AuthStore.provision(process.env.POCKETPC_AUTH_DB, secret, 0);
  const fixture = new AuthStore(process.env.POCKETPC_AUTH_DB);
  const codes = Array.from({ length: 24 }, () => randomBytes(16).toString('base64url'));
  for (const code of codes) fixture.db.prepare('INSERT INTO recovery VALUES (?)').run(createHash('sha256').update(code).digest('hex'));
  fixture.close();
  const code = () => ({ 'X-PocketPC-Code': codes.pop() });
  let server, scanner;
  try {
    ({ server, folderSync: scanner } = await import('../server.ts?remove-device'));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
    const raw = (path, token, method = 'GET', headers = {}, body) => fetch(origin + '/api/' + path, { method, redirect: 'manual',
      headers: { Connection: 'close', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, body: body && JSON.stringify(body) });
    const call = async (status, ...args) => { const response = await raw(...args); assert.equal(response.status, status, args[2] + ' ' + args[0]); return response.headers.get('content-type')?.includes('json') ? response.json() : response.text(); };
    const signIn = async agent => (await call(201, 'owner', key, 'POST', { ...code(), 'User-Agent': agent })).token;
    const enroll = async (token, label, attachment = 'platform', role = 'owner') => {
      const passkey = softwarePasskey(origin);
      const { options, requestId } = await call(200, 'passkeys/register-options', token, 'POST', code(), { label, role });
      await call(201, 'passkeys/register', token, 'POST', {}, { requestId, response: passkey.create(options, attachment) });
      return passkey;
    };
    const login = async (passkey, status = 201, agent = 'Android Chrome') => {
      const { options, requestId } = await call(200, 'passkeys/login-options', '', 'POST');
      return (await call(status, 'passkeys/login', '', 'POST', { 'User-Agent': agent }, { requestId, response: passkey.get(options) })).token;
    };
    const idOf = async token => (await call(200, 'devices', token)).find(device => device.current).id;
    const labels = async token => (await call(200, 'passkeys', token)).map(entry => entry.label).sort();

    const desk = await signIn('Windows Edge');
    const phone = await signIn('iPhone Safari');
    const phoneKey = await enroll(phone, 'Phone');
    const phoneLater = await login(phoneKey, 201, 'iPhone Safari');
    const tablet = await signIn('iPad Safari');
    const tabletKey = await enroll(tablet, 'Tablet');
    // Created from the desk browser on a separate phone or security key: never linked to the desk.
    const roamingKey = await enroll(desk, 'Security key', 'cross-platform');
    const viewerKey = await enroll(desk, 'Visitor', 'cross-platform', 'viewer');
    const viewer = await login(viewerKey, 201, 'Linux Firefox');
    const unlinked = await signIn('Mac Safari');

    const live = (await call(200, 'live', phone)).files[0];
    const ticket = (await call(201, 'live/' + live.id + '/ticket?preview=1', phone, 'POST')).url.slice(5);
    const liveShare = (await call(201, 'live/' + live.id + '/share', phone, 'POST')).token;
    const upload = await fetch(origin + '/api/files?name=cached.txt', { method: 'POST', headers: { Connection: 'close', Authorization: 'Bearer ' + phone }, body: 'cached fixture' });
    assert.equal(upload.status, 201);
    const cached = await upload.json();
    const guest = (await call(201, 'share/' + cached.id, phone, 'POST')).token;
    assert.equal((await raw(ticket)).status, 200);

    const phoneId = await idOf(phone);
    const deskId = await idOf(desk);
    const unlinkedId = await idOf(unlinked);
    const remove = 'devices/' + phoneId + '/remove';
    await call(403, 'devices/' + phoneId + '/removal', viewer);
    await call(403, remove, viewer, 'POST', code());
    await call(401, remove, '', 'POST', code());
    await call(401, remove, desk, 'POST');
    await call(401, remove, desk, 'POST', { 'X-PocketPC-Code': 'wrong' });
    await call(403, remove, desk, 'POST', { ...code(), Origin: 'http://elsewhere.invalid' });
    await call(400, 'devices/' + deskId + '/remove', desk, 'POST', code());
    await call(404, 'devices/unknown/remove', desk, 'POST', code());
    await call(200, 'files', phone);

    const plan = await call(200, 'devices/' + phoneId + '/removal', desk);
    assert.deepEqual(plan.passkeys, ['Phone']);
    assert.deepEqual(plan.others, [{ name: 'iPhone / Safari', current: false }]);
    const removed = await call(200, remove, desk, 'POST', code());
    assert.deepEqual(removed, { sessions: 2, passkeys: 1, currentSessionRevoked: false });
    await call(401, 'files', phone);
    await call(401, 'files', phoneLater);
    await login(phoneKey, 401);
    assert.equal((await raw(ticket)).status, 404, 'live ticket dies');
    assert.equal((await raw('guest/' + liveShare)).status, 404, 'live link dies');
    assert.equal((await raw('guest/' + guest)).status, 200, 'cached guest link stays');
    for (const token of [desk, tablet, viewer, unlinked]) await call(200, 'files', token);
    assert.deepEqual(await labels(desk), ['Security key', 'Tablet', 'Visitor']);

    // A session without a link is removed alone.
    assert.deepEqual(await call(200, 'devices/' + unlinkedId + '/remove', desk, 'POST', code()), { sessions: 1, passkeys: 0, currentSessionRevoked: false });
    await call(401, 'files', unlinked);
    assert.deepEqual(await labels(desk), ['Security key', 'Tablet', 'Visitor']);
    assert.deepEqual((await call(200, 'devices/' + deskId + '/removal', tablet)).passkeys, [], 'roaming passkeys are not linked to their requester');
    await login(tabletKey);
    await login(roamingKey);

    // A passkey shared with the acting browser signs it out too, and says so first.
    const roamingFirst = await login(roamingKey, 201, 'Windows Edge');
    const roamingSecond = await login(roamingKey, 201, 'iPhone Safari');
    const sharedId = await idOf(roamingSecond);
    assert((await call(200, 'devices/' + sharedId + '/removal', roamingFirst)).others.some(session => session.current));
    assert.equal((await call(200, 'devices/' + sharedId + '/remove', roamingFirst, 'POST', code())).currentSessionRevoked, true);
    await call(401, 'files', roamingFirst);
    await login(roamingKey, 401);
    await call(200, 'files', desk);
  } finally {
    await scanner?.stop();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await removeFixture(directory);
  }
});

test('passkeys from before device links migrate unlinked and remain revocable', async () => {
  const directory = await fixtureDirectory('pocketpc-remove-');
  const file = join(directory, 'auth.sqlite');
  let auth;
  try {
    AuthStore.provision(file, secret, 0);
    auth = new AuthStore(file);
    auth.db.exec(`CREATE TABLE passkeys (generation TEXT NOT NULL, rpID TEXT NOT NULL, id TEXT NOT NULL, publicKey BLOB NOT NULL, counter INTEGER NOT NULL,
      label TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(generation,rpID,id))`);
    auth.db.prepare('INSERT INTO passkeys VALUES (?,?,?,?,0,?,1,0)').run(auth.generation, 'localhost', 'old', Buffer.from([1]), 'Old passkey');
    assert.deepEqual(devicePasskeys(auth, 'any-device', null), []);
    assert.equal(devicePasskeys(auth, 'any-device', 'old').length, 1, 'the signed-in link works before migration');
    const passkeys = new Passkeys(auth, 'http://localhost:1');
    new Passkeys(auth, 'http://localhost:1');
    assert.equal(auth.db.prepare('SELECT deviceId FROM passkeys').get().deviceId, null);
    assert.deepEqual(devicePasskeys(auth, 'any-device', null), []);
    assert.equal(passkeys.revoke('old'), true);
  } finally {
    auth?.close();
    await removeFixture(directory);
  }
});
