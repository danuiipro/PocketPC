import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { validateCertificate, approvedPeers, peerAllowed, connectionProfile } from './network-policy.ts';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import { createTransferApi, RequestInputError } from './transfers.ts';
import { PcAdmission } from './pc-admission.ts';
import { listenWithRetry,bindFailure } from './listen-policy.ts';
import { Storage } from './storage.ts';
import { FolderWorkspace, configuredFolders } from './folder-sync.ts';
import { readConfig, privateIpv4, overlayIpv4 } from './config.ts';
import { AuthStore, authPath } from './auth.ts';
import { Passkeys } from './passkeys.ts';
import { Vault } from './vault.ts';
import { PcCopies } from './pc-copies.ts';
import { cloudOrigin, cloudPage } from './cloud-policy.ts';
import { configuredRelayBridge } from './relay-bridge.ts';
import { relayEnvironmentPresent,relayProfilePath } from './relay-profile.ts';

const config = readConfig();
const syncOrigin=process.env.POCKETPC_CLOUD_ORIGIN?cloudOrigin(process.env.POCKETPC_CLOUD_ORIGIN):'';
const port = Number(process.env.PORT || config?.port || 4173);
const host = (process.env.POCKETPC_HOST ?? config?.host) || '127.0.0.1';
const workspaceKey = (process.env.POCKETPC_WORKSPACE_KEY ?? config?.workspaceKey) || undefined;
const authConfigured = existsSync(authPath());
let relay:Awaited<ReturnType<typeof configuredRelayBridge>>;
try{relay=await configuredRelayBridge(process.env,authConfigured,relayProfilePath());}
catch(error){if(relayEnvironmentPresent(process.env))throw error;console.error('Saved relay configuration unavailable; relay disabled. Use the local relay setup tool.');}
const tlsCert = process.env.POCKETPC_TLS_CERT ?? config?.tlsCert;
const tlsKey = process.env.POCKETPC_TLS_KEY ?? config?.tlsKey;
const tlsName = (process.env.POCKETPC_TLS_NAME ?? config?.tlsName)?.toLowerCase();
const privateNetwork = process.env.POCKETPC_PRIVATE_NETWORK !== undefined ? process.env.POCKETPC_PRIVATE_NETWORK === '1' : Boolean(config?.privateNetwork);
if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error('Set both POCKETPC_TLS_CERT and POCKETPC_TLS_KEY.');
const tls = tlsCert && tlsKey ? { cert: await readFile(tlsCert), key: await readFile(tlsKey), minVersion: 'TLSv1.2' as const } : undefined;
const certificate=tls?validateCertificate(tls.cert,tls.key,tlsName||host):undefined;
const scheme = tls ? 'https' : 'http';
if (authConfigured && (!workspaceKey || (host !== '127.0.0.1' && !tls))) throw new Error('Authenticator mode requires a workspace key and trusted HTTPS for network access. Use localhost for local testing.');
if (tlsName && (!tls || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(tlsName))) throw new Error('TLS name must be a DNS hostname used by your trusted certificate.');
const deviceApproval = process.env.POCKETPC_DEVICE_APPROVAL !== undefined ? process.env.POCKETPC_DEVICE_APPROVAL === '1' : Boolean(config?.deviceApproval);
const envFolders = process.env.POCKETPC_SYNC_DIR !== undefined || process.env.POCKETPC_SYNC_DIRS !== undefined;
const syncDirectories = envFolders ? configuredFolders(process.env.POCKETPC_SYNC_DIR, process.env.POCKETPC_SYNC_DIRS) : configuredFolders(undefined, config?.directories.join(';'));
const writeback = process.env.POCKETPC_WRITEBACK !== undefined ? process.env.POCKETPC_WRITEBACK === '1' : Boolean(config?.writeback);
const recursive = process.env.POCKETPC_RECURSIVE !== undefined ? process.env.POCKETPC_RECURSIVE === '1' : Boolean(config?.recursive);
const liveBrowse = process.env.POCKETPC_LIVE_BROWSE !== undefined ? process.env.POCKETPC_LIVE_BROWSE === '1' : Boolean(config?.liveBrowse);
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const storedReadOnly = configuredFolders(undefined, config?.readOnlyDirectories?.join(';')).filter(dir => syncDirectories.some(root => samePath(dir, root)));
const readOnlyDirectories = process.env.POCKETPC_READONLY_DIRS !== undefined ? configuredFolders(undefined, process.env.POCKETPC_READONLY_DIRS) : storedReadOnly;
const remoteMode=overlayIpv4(host);
const peers=approvedPeers(process.env.POCKETPC_APPROVED_PEERS!==undefined?process.env.POCKETPC_APPROVED_PEERS.split(',').map(v=>v.trim()).filter(Boolean):config?.approvedPeers??[]);
if(remoteMode && (!privateNetwork || !authConfigured || !tls || !peers.length))throw new Error('Private remote access requires authenticator mode, trusted HTTPS and approved private-network peers. Run npm run network.');
const privateAddress = privateIpv4(host) || (privateNetwork && Boolean(authConfigured && tls) && remoteMode);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set PORT to a valid port number.');
if (host !== '127.0.0.1' && (isIP(host) !== 4 || !privateAddress || !workspaceKey)) {
  throw new Error('Network testing requires a private IPv4 address and POCKETPC_WORKSPACE_KEY.');
}
if (workspaceKey && !/^[A-Za-z0-9_-]{24,128}$/.test(workspaceKey)) {
  throw new Error('Use a random workspace key of at least 24 URL-safe characters.');
}
if (syncDirectories.length && !workspaceKey) throw new Error('Folder sync requires a shared workspace key.');
if (deviceApproval && !workspaceKey) throw new Error('Device approval requires a shared workspace key.');
if (writeback && (!syncDirectories.length || !workspaceKey)) throw new Error('Writeback requires folder sync and a shared workspace key.');
const allowedHosts = new Set([host + ':' + port]);
if (tlsName) allowedHosts.add(tlsName + ':' + port);
if (host === '127.0.0.1') allowedHosts.add('localhost:' + port);
if (port === (tls ? 443 : 80)) {
  allowedHosts.add(host);
  if (host === '127.0.0.1') allowedHosts.add('localhost');
  if (tlsName) allowedHosts.add(tlsName);
}
const routes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/receive', ['index.html', 'text/html; charset=utf-8']],
  ['/guest', ['index.html', 'text/html; charset=utf-8']],
  ['/request', ['index.html', 'text/html; charset=utf-8']],
  ['/connect', ['connect.html', 'text/html; charset=utf-8']],
  ['/connect.js', ['connect.js', 'text/javascript; charset=utf-8']],
  ['/reachability.js', ['reachability.js', 'text/javascript; charset=utf-8']],
  ['/offline', ['offline.html', 'text/html; charset=utf-8']],
  ['/offline.js', ['offline.js', 'text/javascript; charset=utf-8']],
  ['/offline-store.js', ['offline-store.js', 'text/javascript; charset=utf-8']],
  ['/offline-files', ['offline-files.html', 'text/html; charset=utf-8']],
  ['/offline-files.js', ['offline-files.js', 'text/javascript; charset=utf-8']],
  ['/cloud-sync.js', ['cloud-sync.js', 'text/javascript; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/install.js', ['install.js', 'text/javascript; charset=utf-8']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/folder-drop.js', ['folder-drop.js', 'text/javascript; charset=utf-8']],
  ['/qr-pairing.js', ['qr-pairing.js', 'text/javascript; charset=utf-8']],
  ['/qrcode-generator.js', ['qrcode-generator.js', 'text/javascript; charset=utf-8']],
  ['/qrcode-generator.LICENSE.txt', ['qrcode-generator.LICENSE.txt', 'text/plain; charset=utf-8']],
  ['/session-policy.js', ['session-policy.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const sampleTitles = new Map([
  ['wing', 'RC Plane - Wing Layout'],
  ['checklist', 'Workshop Checklist'],
]);

function samplePdf(title: string): Buffer {
  const stream = [
    '0.10 0.19 0.25 rg BT /F1 14 Tf 48 744 Td (PocketPC / Sample document) Tj ET',
    'BT /F1 28 Tf 48 692 Td (' + title + ') Tj ET',
    'BT /F1 11 Tf 48 650 Td (Stage 1 demonstration file) Tj ET',
    '0.15 0.38 0.30 RG 2 w 70 440 m 220 540 l 392 540 l 542 440 l 392 483 l 220 483 l h S',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let body = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(Buffer.byteLength(body)).padStart(10, '0') + ' 00000 n ');
    body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const xref = Buffer.byteLength(body);
  body += 'xref\n0 6\n' + offsets.join('\n') + '\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(body);
}

const samples = new Map([
  ['wing', { name: 'Wing Layout.pdf', folder: 'RC Plane', mime: 'application/pdf', bytes: samplePdf(sampleTitles.get('wing')!) }],
  ['checklist', { name: 'Workshop Checklist.pdf', folder: 'Workshop', mime: 'application/pdf', bytes: samplePdf(sampleTitles.get('checklist')!) }],
]);
const auth = AuthStore.open();
if (authConfigured && !auth) throw new Error('Authenticator configuration disappeared during startup.');
if (auth && (!workspaceKey || (host !== '127.0.0.1' && !tls))) {
  auth.close();
  throw new Error('Authenticator mode requires a workspace key and trusted HTTPS for network access.');
}
let storage: Storage;
try { storage = new Storage(process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url)), samples); }
catch (error) { auth?.close(); throw error; }
if (!auth && storage.db.prepare("SELECT value FROM sync_preferences WHERE key='auth-required'").get()?.value === '1') {
  storage.close();
  throw new Error('Authenticator database is missing. Restore it or recover locally before starting PocketPC.');
}
if (auth) storage.db.exec("INSERT INTO sync_preferences VALUES ('auth-required', '1') ON CONFLICT(key) DO UPDATE SET value='1'");
storage.markAllSourcesCached();
if (deviceApproval) storage.db.prepare("DELETE FROM sessions WHERE workspace = 'shared' AND approvedAt = 0 AND approvalCode IS NULL").run();
let folderSync: FolderWorkspace | undefined;
try { folderSync = syncDirectories.length ? new FolderWorkspace(storage, syncDirectories, writeback, recursive, readOnlyDirectories, liveBrowse) : undefined; }
catch (error) { storage.close(); auth?.close(); throw error; }
export { folderSync };
const passkeys = Passkeys.create(auth, Boolean(tls), tlsName, host, port);
const vault = auth ? new Vault(storage.db) : undefined;
const pcCopies=folderSync ? new PcCopies(folderSync) : undefined;
const connection=connectionProfile(host,port,Boolean(tls),tlsName,Boolean(auth),remoteMode,peers,certificate?.expires??null);
const transferApi = createTransferApi(storage, workspaceKey, folderSync, deviceApproval, auth, passkeys, vault, pcCopies,connection,remoteMode?{host,peers}:undefined,relay);

const admission = new PcAdmission();

const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
  let url: URL;
  try { url = new URL(request.url ?? '/', 'http://localhost'); }
  catch { response.writeHead(400).end('Invalid request URL.'); return; }
  const pathname = url.pathname;
  const route = routes.get(pathname);
  const sample = /^\/samples\/(wing|checklist)\.pdf$/.exec(pathname);
  const title = sample ? sampleTitles.get(sample[1]) : undefined;
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  response.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if(!peerAllowed(request.socket.remoteAddress,host,remoteMode,peers)){
    response.writeHead(403).end('Device is not approved for this private network.');
    return;
  }
  const address = request.headers.host?.toLowerCase();
  if (!address || !allowedHosts.has(address)) {
    response.writeHead(403).end('Use the configured PocketPC address.');
    return;
  }
  if (pathname.startsWith('/api/')) {
    if ((request.headers.origin && request.headers.origin !== new URL(scheme + '://' + address).origin) ||
       (request.headers['sec-fetch-site'] === 'cross-site' && !['GET','HEAD'].includes(request.method ?? ''))) {
      response.writeHead(403).end('This request must come from PocketPC.');
      return;
    }
    // Admit before database pruning, session checks or file work. The direct socket
    // address is authoritative; forwarded headers and bearer strings do not create buckets.
    const admitted=admission.admit(request.socket.remoteAddress,pathname,request.method??'');
    if(!admitted.allowed){
      response.writeHead(429,{'Content-Type':'application/json','Retry-After':admitted.retryAfter}).end(JSON.stringify({error:'Too many requests. Try again shortly.'}));
      return;
    }
    const release=()=>{admitted.release();response.removeListener('finish',release);response.removeListener('close',release)};
    response.once('finish',release);response.once('close',release);
    if(response.destroyed){release();return;}
    try { await transferApi(request, response, url); }
    catch (error) {
      if(response.destroyed||response.writableEnded)return;
      if(response.headersSent){response.destroy();return;}
      const safe=error instanceof RequestInputError;
      if(safe&&error.status===429)response.setHeader('Retry-After','2');
      response.writeHead(safe?error.status:500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: safe?error.message:'PocketPC could not complete the request. Try again or run the local health check.' }));
    }
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed.');
    return;
  }
  if (title) {
    response.writeHead(200, { 'Content-Type': 'application/pdf' }).end(samplePdf(title));
    return;
  }
  if (pathname === '/samples/notes.txt') {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('PocketPC demo notes\nCheck the wing fit before the next workshop.\n');
    return;
  }
  if (!route) {
    response.writeHead(404).end('Page not found');
    return;
  }
  try {
    let body = await readFile(fileURLToPath(new URL('./public/' + route[0], import.meta.url)));
    if(route[0]==='offline-files.html')body=cloudPage(body,syncOrigin,false);
    if (route[1].startsWith('text/html')) response.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'"+(route[0]==='offline-files.html'&&syncOrigin?' '+syncOrigin:'')+"; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'");
    response.writeHead(200, { 'Content-Type': route[1], 'Cache-Control': 'no-store' }).end(body);
  } catch {
    response.writeHead(500).end('Could not load the PocketPC prototype.');
  }
};
export const server = tls ? createHttpsServer(tls, handleRequest) : createServer(handleRequest);
server.headersTimeout = 15000;
server.requestTimeout = 120000;
server.keepAliveTimeout = 5000;
let shutdown:Promise<void>|undefined;
function closeStores(){
  if(!shutdown&&!folderSync&&!pcCopies&&!relay){
    vault?.close();storage.close();auth?.close();shutdown=Promise.resolve();
  }else if(!shutdown)shutdown=(async()=>{
    try{await relay?.stop();await pcCopies?.stop();await folderSync?.stop();}
    finally{vault?.close();storage.close();auth?.close();}
  })();
  return shutdown;
}
server.once('close',()=>{void closeStores().catch(()=>{console.error('PocketPC shutdown did not complete.');process.exitCode=1;});});
// A caller awaiting close must also wait for the background workers and DB
// lease to finish. Node's HTTP close event alone does not await async cleanup.
const closeHttp=server.close.bind(server);
server.close=function(callback?:(error?:Error)=>void){
  return closeHttp(error=>{
    if(error){callback?.(error);return;}
    void closeStores().then(()=>callback?.(),failure=>callback?.(failure instanceof Error?failure:Error('PocketPC shutdown failed.')));
  });
};
try{
  await listenWithRetry(server,host,port,{onRetry:delay=>console.log('Configured network interface is not ready. Retrying the same address in '+delay/1000+' seconds.')});
  server.on('error',()=>{console.error('PocketPC listener failed.');process.exitCode=1;server.close();});
  console.log('PocketPC at ' + connection.endpoint);
  if(remoteMode) console.log('Private remote access: '+peers.length+' approved peer(s); HTTPS and authentication required.');
  folderSync?.start();
  relay?.start();
}catch(error){
  await closeStores();
  const explanation=bindFailure(error,host,port);
  if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
    console.error(explanation);process.exitCode=1;
  }else throw Error(explanation);
}
