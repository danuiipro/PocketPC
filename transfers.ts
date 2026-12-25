import { randomInt, timingSafeEqual, createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Storage, token, hash, deadline } from './storage.ts';
import type { Receiver, StoredFile } from './storage.ts';
import { validWriteName, validFolderName } from './folder-sync.ts';
import type { FolderWorkspace } from './folder-sync.ts';
import { validFileName, fileMime, canPreview, maxBytes, maxFileLabel, fileCountLimit, workspaceBytesLimit } from './file-types.ts';
import { platform, arch, totalmem, freemem, cpus, uptime } from 'node:os';
import type { AuthStore } from './auth.ts';
import type { Passkeys } from './passkeys.ts';
import { Vault, VaultError } from './vault.ts';
import { ResumableUploads, UploadError, readChunk } from './resumable.ts';
import { PcCopies, CopyError } from './pc-copies.ts';
import { remoteSessionScope, remotePeer, remoteIdleMinutes, remoteLifetimeMinutes } from './network-policy.ts';
import type { ConnectionProfile,RemotePolicy } from './network-policy.ts';
import { RelayBridgeError } from './relay-bridge.ts';
import { FolderShares, FolderShareError } from './folder-shares.ts';
import type { RelayBridge } from './relay-bridge.ts';

export class RequestInputError extends Error {
  readonly status:number;
  constructor(message:string,status=400){super(message);this.status=status;}
}
async function readJson(req: IncomingMessage, limit = 65536) {
  const declared=req.headers['content-length'];
  if(declared!==undefined&&Number(declared)>limit)throw new RequestInputError('Request too large.',413);
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of req) { total += chunk.length; if (total > limit) throw new RequestInputError('Request too large.',413); chunks.push(chunk); }
  let body;
  try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new RequestInputError('Invalid JSON request.');}
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestInputError('Invalid request.');
  return body;
}
import { pipeline } from 'node:stream/promises';

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
}

// Reserve before loading a SQLite BLOB or decrypting a vault file. Slow clients
// retain their reservation until the response finishes or the socket closes.
export class DownloadBudget {
  private bytes = 0;
  private count = 0;
  private readonly limit: number;
  private readonly concurrent: number;
  constructor(limit = 100 * 1024 * 1024, concurrent = 64) { this.limit=limit; this.concurrent=concurrent; }
  reserve(size: number, response: Pick<ServerResponse, 'once' | 'removeListener'>) {
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const weight = Math.max(65536, size);
    if (this.count >= this.concurrent || this.bytes + weight > this.limit) return null;
    this.count++; this.bytes += weight;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.count--; this.bytes -= weight;
      response.removeListener('finish', release);
      response.removeListener('close', release);
    };
    response.once('finish', release);
    response.once('close', release);
    return release;
  }
}

function sendFile(res: ServerResponse, file: StoredFile, inline: boolean, req?: IncomingMessage) {
  const size=file.bytes.length;
  const headers:Record<string,string|number>={
    'Content-Type': file.mime,
    'Content-Disposition': (inline && canPreview(file.mime) ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(file.name),
  };
  let start=0,end=size-1,partial=false;
  if(req){
    const etag='"'+createHash('sha256').update(file.bytes).digest('hex')+'"';
    headers.ETag=etag;headers['Accept-Ranges']='bytes';
    const range=req.headers.range;
    if(range&&(!req.headers['if-range']||req.headers['if-range']===etag)){
      const invalid=()=>res.writeHead(416,{...headers,'Content-Range':'bytes */'+size,'Content-Length':0}).end();
      const match=/^bytes=(\d*)-(\d*)$/.exec(range);
      if(!match||(!match[1]&&!match[2])||!size)return invalid();
      if(!match[1]){
        const suffix=Number(match[2]);
        if(!Number.isSafeInteger(suffix)||suffix<=0)return invalid();
        start=Math.max(0,size-suffix);
      }else{
        start=Number(match[1]);
        if(match[2]){
          const requestedEnd=Number(match[2]);
          if(!Number.isSafeInteger(requestedEnd))return invalid();
          end=Math.min(end,requestedEnd);
        }
      }
      if(!Number.isSafeInteger(start)||start>=size||end<start)return invalid();
      partial=true;headers['Content-Range']='bytes '+start+'-'+end+'/'+size;
    }
  }
  headers['Content-Length']=size?end-start+1:0;
  res.writeHead(partial?206:200,headers).end(file.bytes.subarray(start,end+1));
}

function browserLabel(agent: string) {
  const platform = /Android/i.test(agent) ? 'Android' : /iPad/i.test(agent) ? 'iPad' : /iPhone/i.test(agent) ? 'iPhone' :
    /Windows/i.test(agent) ? 'Windows' : /Macintosh/i.test(agent) ? 'Mac' : /Linux/i.test(agent) ? 'Linux' : 'Device';
  const browser = /Edg/i.test(agent) ? 'Edge' : /Firefox/i.test(agent) ? 'Firefox' : /Chrome|CriOS/i.test(agent) ? 'Chrome' : /Safari/i.test(agent) ? 'Safari' : 'Browser';
  return platform + ' / ' + browser;
}

async function readUpload(req: IncomingMessage, url: URL, folder: string): Promise<StoredFile> {
  const name = url.searchParams.get('name') ?? '';
  if (!validFileName(name)) throw new RequestInputError('Choose a supported file with a valid filename.');
  const length = Number(req.headers['content-length']);
  if (!Number.isInteger(length) || length < 1 || length > maxBytes) throw new RequestInputError('Choose a file up to ' + maxFileLabel + '.');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new RequestInputError('Choose a file up to ' + maxFileLabel + '.');
    chunks.push(chunk);
  }
  if (total !== length) throw new RequestInputError('Upload interrupted. Try again.');
  const bytes = Buffer.concat(chunks);
  let mime;
  try{mime=fileMime(name,bytes);}catch{throw new RequestInputError('File content does not match its supported file type.');}
  return { name, folder, mime, bytes };
}

export function createTransferApi(db: Storage, workspaceKey: string | undefined, folderSync?: FolderWorkspace, deviceApproval = false, auth?: AuthStore, passkeys?: Passkeys, vault?: Vault, pcCopies?: PcCopies, connection?: ConnectionProfile,remotePolicy?:RemotePolicy,relay?:RelayBridge) {
  const keyHash = workspaceKey ? hash(workspaceKey) : 'local';
  const baseScope = auth ? hash(keyHash + ':' + auth.generation) : keyHash;
  if(connection?.mode==='private-remote'&&(!remotePolicy||!auth))throw Error('Private remote session policy is required.');
  const scope=remotePolicy?remoteSessionScope(baseScope,connection!.endpoint,remotePolicy):baseScope;
  db.activateRemoteScope(remotePolicy?scope:undefined);
  const approvalRequired = deviceApproval || Boolean(auth);
  let pairAttempts = 0;
  let pairWindow = 0;
  // Only private-network peers are individually bucketed. The approved peer
  // list is bounded by configuration; LAN/local retain the existing global cap.
  const loginWindows=new Map<string,{until:number;failures:number}>();
  let activeUploads = 0;
  const resumable=new ResumableUploads(db);
  let activeDownloads = 0;
  const bufferedDownloads = new DownloadBudget();
  const downloadTickets = new Map<string, { fileId: string; credential: string; expires: number; preview: boolean; parentShare?: string; peer?: string }>();
  const liveShares = new Map<string, { fileId: string; credential: string; expires: number }>();
  const pruneTickets = () => {
    for (const [id, share] of liveShares) if (share.expires <= Date.now() || db.owner(share.credential, scope, approvalRequired,undefined,false) !== 'shared' || db.sessionRole(hash(share.credential),scope)!=='owner') liveShares.delete(id);
    for (const [id, ticket] of downloadTickets) if (ticket.expires <= Date.now() || db.owner(ticket.credential,scope,approvalRequired,undefined,false)!=='shared' || (ticket.parentShare&&!liveShares.has(ticket.parentShare))) downloadTickets.delete(id);
  };
  const folderShares = new FolderShares({ db, folderSync, scope,
    ownerSession: credential => db.owner(credential, scope, approvalRequired, undefined, false) === 'shared' && db.sessionRole(hash(credential), scope) === 'owner',
    otherLinks: () => { pruneTickets(); return liveShares.size + Number(db.db.prepare('SELECT count(*) AS count FROM grants').get()!.count); },
    download: () => {
      if (activeDownloads >= 4) return null;
      activeDownloads++;
      return () => { activeDownloads--; };
    },
  });
  const upload = async (req: IncomingMessage, url: URL, folder: string) => {
    if (activeUploads >= 4) throw new RequestInputError('Too many concurrent uploads. Try again shortly.',429);
    activeUploads++;
    try { return await readUpload(req, url, folder); }
    finally { activeUploads--; }
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    db.prune();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const [, , section, id, action, extra] = url.pathname.split('/');
    const method = req.method;
    const credential = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const peer=remotePolicy?remotePeer(req.socket.remoteAddress,remotePolicy):null;
    if(remotePolicy&&!peer)return sendJson(res,403,{error:'Device is not approved for this private network.'});
    const currentPeer=peer??undefined;
    const authenticatedOwner=(touch=true)=>db.owner(credential,scope,approvalRequired,currentPeer,touch);
    const owner=authenticatedOwner();
    const binding = hash(credential);
    const role = owner ? db.sessionRole(binding, scope,currentPeer) : undefined;
    const administrator = () => authenticatedOwner(false)==='shared' && db.sessionRole(binding,scope,currentPeer)==='owner';
    vault?.prune(value=>db.sessionRole(value,scope)==='owner');
    const fail = (status: number, error: string) => sendJson(res, status, { error });
    const bufferedFile = (fileId: string | null, inline: boolean) => {
      const info = db.fileInfo(fileId);
      if (!info) return fail(404, 'File unavailable.');
      const release = bufferedDownloads.reserve(info.size, res);
      if (!release) { res.setHeader('Retry-After', '2'); return fail(429, 'Too many downloads. Try again shortly.'); }
      try {
        const file = db.file(info.id);
        if (!file) { release(); return fail(404, 'File unavailable.'); }
        return sendFile(res, file, inline, req);
      } catch (error) { release(); throw error; }
    };
    if (extra !== undefined) return fail(404, 'This item is unavailable.');

    if(section==='reachability'&&method==='GET'&&!id&&connection){
      return sendJson(res,200,{reachable:true,mode:connection.mode,encrypted:connection.encrypted,authRequired:connection.authRequired,
        passkeys:Boolean(passkeys?.available(req.headers.host)),serverTime:Date.now(),...(remotePolicy?{remoteIdleMinutes,remoteLifetimeMinutes}: {})});
    }
    if (section === 'config' && method === 'GET' && !id) {
      return sendJson(res, 200, { shared: Boolean(workspaceKey), ...(remotePolicy?{privateRemote:true}:{}), ...(auth ? { authenticator: true } : deviceApproval ? { deviceApproval: true } : {}), ...(passkeys?.available(req.headers.host) ? { passkeys: true } : {}), ...(vault ? { vault: true } : {}), ...(relay&&auth?{relay:true}:{}) });
    }
    if(section==='relay'){
      if(!relay||!auth)return fail(404,'Relay integration is not enabled.');
      if(!owner)return fail(401,'Sign in to open this workspace.');
      if(!administrator())return fail(403,'Owner access is required.');
      if(method==='GET'&&!id)return sendJson(res,200,relay.status());
      try{
        if(method==='POST'&&id&&!action){
          if(url.search||req.headers['transfer-encoding']!==undefined||(req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))return fail(400,'Choose a cached workspace file only.');
          const available=()=>administrator()&&Boolean(db.db.prepare("SELECT 1 FROM files WHERE id=? AND workspace='shared'").get(id));
          if(!available())return fail(404,'Cached workspace file unavailable.');
          const info=db.fileInfo(id),status=relay.status();
          if(!info||info.size>status.maxBytes)return fail(413,'Relay preview supports cached files up to 4 MiB.');
          if(status.busy)return fail(429,'A relay offer is already being prepared.');
          const file=db.file(id);if(!file)return fail(404,'Cached workspace file unavailable.');
          try{
            const offer=await relay.offer(file.name,file.bytes,()=>!res.destroyed&&available());
            db.audit(baseScope,'transfer','Created an encrypted relay file offer.');
            return sendJson(res,201,offer);
          }finally{file.bytes.fill(0);}
        }
        if(method==='DELETE'&&id&&!action){const result=await relay.revoke(id);db.audit(baseScope,'transfer','Revoked an encrypted relay file offer.');return sendJson(res,200,result);}
      }catch(error){if(error instanceof RelayBridgeError)return fail(error.status,error.message);throw error;}
      return fail(404,'Relay operation unavailable.');
    }
    if (section === 'session' && method === 'GET' && !id) return owner && role ? sendJson(res,200,{role}) : fail(401,'Sign in to open this workspace.');
    if (section === 'vault') {
      if (!vault || !auth) return fail(404,'Enable authenticator mode to use the private vault.');
      if (!owner) return fail(401,'Sign in to open the vault.');
      if (!administrator()) return fail(403,'Owner access is required.');
      try {
        if (method==='GET' && !id) return sendJson(res,200,vault.status(binding));
        if (method==='POST' && !action && (id==='setup' || id==='unlock')) {
          const body=await readJson(req);
          if (!administrator()) return fail(401,'Session disconnected.');
          if (id==='setup') {
            const code=req.headers['x-pocketpc-code'];
            const result=auth.verify(typeof code==='string'?code.trim():'');
            if(result!=='ok') return fail(result==='locked'?429:401,'Enter a fresh authenticator or recovery code.');
          }
          const status=await vault.access(binding,body.passphrase,id==='setup',administrator);
          db.audit(baseScope,'security',id==='setup'?'Private vault created.':'Private vault unlocked.');
          return sendJson(res,200,status);
        }
        if (method==='POST' && id==='lock' && !action) { vault.lock(binding); return sendJson(res,200,vault.status(binding)); }
        if (method==='GET' && id==='files' && !action) return sendJson(res,200,vault.list(binding));
        if (method==='POST' && id==='files' && !action) {
          if (!vault.status(binding).unlocked) return fail(423,'Private vault is locked.');
          const file=await upload(req,url,'Private vault');
          try {
            if(!administrator()) return fail(401,'Session disconnected.');
            const info=vault.add(binding,file);
            db.audit(baseScope,'security','A file was added to the private vault.');
            return sendJson(res,201,info);
          } finally {file.bytes.fill(0)}
        }
        if (method==='POST' && id==='copy' && action) {
          if (!vault.status(binding).unlocked) return fail(423,'Private vault is locked.');
          if (!db.ownFile('shared',action)) return fail(404,'Workspace file unavailable.');
          const file=db.file(action);
          if(!file) return fail(404,'Workspace file unavailable.');
          try {
            const info=vault.add(binding,file);
            db.audit(baseScope,'security','A workspace file was copied to the private vault.');
            return sendJson(res,201,info);
          } finally {file.bytes.fill(0)}
        }
        if (method==='GET' && id==='files' && action) {
          const size=vault.fileSize(binding,action);
          if(size===undefined) return fail(404,'Vault file unavailable.');
          const release=bufferedDownloads.reserve(size,res);
          if(!release){res.setHeader('Retry-After','2');return fail(429,'Too many downloads. Try again shortly.');}
          try {
            const file=vault.file(binding,action);
            if (!file) {release();return fail(404,'Vault file unavailable.');}
            res.once('finish',()=>file.bytes.fill(0)); res.once('close',()=>file.bytes.fill(0));
            return sendFile(res,file,false);
          } catch(error){release();throw error;}
        }
        if (method==='DELETE' && id==='files' && action) {
          if(!vault.remove(binding,action)) return fail(404,'Vault file unavailable.');
          db.audit(baseScope,'security','A vault copy was removed.');
          return sendJson(res,200,{});
        }
        return fail(404,'Vault request unavailable.');
      } catch (error) {
        return error instanceof VaultError ? fail(error.status,error.message) : fail(400,'Vault operation failed. Check your request and vault integrity.');
      }
    }
    if (section === 'passkeys') {
      if (!passkeys || !auth || !passkeys.available(req.headers.host) || !passkeys.current()) return fail(404, 'Passkeys are unavailable at this address.');
      if (method === 'POST' && id === 'login-options' && !action) {
        try { return sendJson(res, 200, await passkeys.loginOptions(currentPeer??'')); }
        catch { return fail(429, 'Too many pending passkey requests. Try again shortly.'); }
      }
      if (method === 'POST' && id === 'login' && !action) {
        try {
          const {id: passkeyId, role: passkeyRole} = await passkeys.login(await readJson(req),currentPeer??'');
          if (passkeys.role(passkeyId)!==passkeyRole) return fail(401, 'Passkey permissions changed. Sign in again.');
          const session = db.createSession(scope, true, browserLabel(req.headers['user-agent'] ?? ''), true, passkeyId, passkeyRole,peer);
          if (!session) return fail(429, 'Active device limit reached.');
          db.audit(baseScope, 'device', 'A browser signed in with a passkey.');
          return sendJson(res, 201, { token: session });
        } catch { return fail(401, 'Passkey sign-in failed. Try again or use your authenticator.'); }
      }
      if (owner !== 'shared') return fail(401, 'Sign in to manage passkeys.');
      if (role !== 'owner') return fail(403,'Owner access is required.');
      if (method === 'GET' && !id) return sendJson(res, 200, passkeys.list());
      if(method==='POST'&&id&&action==='role'){
        const body=await readJson(req);
        if(!['owner','viewer'].includes(body.role))return fail(400,'Choose owner or read-only access.');
        if(!administrator())return fail(401,'Session disconnected.');
        const before=passkeys.role(id);
        if(!before)return fail(404,'Passkey unavailable.');
        if(before===body.role)return sendJson(res,200,{role:before,disconnected:0,currentSessionRevoked:false});
        const code=req.headers['x-pocketpc-code'];
        const result=auth.verify(typeof code==='string'?code.trim():'');
        if(result!=='ok')return fail(result==='locked'?429:401,'Enter a fresh authenticator or recovery code.');
        // Revoke first, then change the persistent credential role. If the second
        // database operation fails, old sessions are still disconnected.
        const disconnected=Number(db.db.prepare('DELETE FROM sessions WHERE passkeyId=?').run(id).changes);
        vault?.prune(value=>db.sessionRole(value,scope)==='owner');
        pruneTickets();
        if(!passkeys.setRole(id,body.role))return fail(409,'Passkey changed. Refresh the list.');
        db.audit(baseScope,'security','Changed a passkey permission and disconnected its sessions.');
        return sendJson(res,200,{role:body.role,disconnected,currentSessionRevoked:!authenticatedOwner(false)});
      }
      if ((method === 'POST' && id === 'register-options' && !action) || (method === 'DELETE' && id && !action)) {
        const code = req.headers['x-pocketpc-code'];
        const result = auth.verify(typeof code === 'string' ? code.trim() : '');
        if (result !== 'ok') return fail(result === 'locked' ? 429 : 401, 'Enter a fresh authenticator or recovery code.');
        if (method === 'DELETE') {
          if (!passkeys.has(id!)) return fail(404, 'Passkey unavailable.');
          db.db.prepare('DELETE FROM sessions WHERE passkeyId=?').run(id!);
          if (!passkeys.revoke(id!)) return fail(404, 'Passkey unavailable.');
          vault?.prune(value=>db.sessionRole(value,scope)==='owner');
          db.audit(baseScope, 'device', 'A passkey and its sessions were revoked.');
          return sendJson(res, 200, {});
        }
        const body = await readJson(req);
        const label = typeof body.label === 'string' ? body.label.trim().slice(0,60) : '';
        if (!label) return fail(400, 'Name this passkey.');
        if (!administrator()) return fail(401, 'Session disconnected.');
        if (body.role !== undefined && !['owner','viewer'].includes(body.role)) return fail(400,'Invalid passkey permission.');
        return sendJson(res, 200, await passkeys.registerOptions(hash(credential), label, body.role ?? 'owner'));
      }
      if (method === 'POST' && id === 'register' && !action) {
        try {
          await passkeys.register(hash(credential), await readJson(req), administrator);
          db.audit(baseScope, 'device', 'A passkey was registered.');
          return sendJson(res, 201, {});
        } catch { return fail(400, 'Passkey registration failed or expired. Start again with a fresh code.'); }
      }
      return fail(404,'Passkey request unavailable.');
    }
    if (method === 'POST' && section === 'owner' && !id) {
      if (workspaceKey) {
        const windowKey=currentPeer??'local',now=Date.now();
        for(const [peerKey,window] of loginWindows)if(window.until<=now)loginWindows.delete(peerKey);
        const window=loginWindows.get(windowKey)??{until:deadline(1),failures:0};
        if (window.failures>=8) {res.setHeader('Retry-After',String(Math.max(1,Math.ceil((window.until-now)/1000))));return fail(429, 'Too many sign-in attempts. Try again in a minute.');}
        if (!timingSafeEqual(Buffer.from(hash(credential)), Buffer.from(keyHash))) {
          window.failures++;loginWindows.set(windowKey,window);
          return fail(401, 'The workspace key is incorrect.');
        }
      }
      if (auth) {
        const code = req.headers['x-pocketpc-code'];
        const result = auth.verify(typeof code === 'string' ? code.trim() : '');
        if (result === 'locked') return fail(429, 'Too many verification attempts. Wait one minute.');
        if (result !== 'ok') { db.audit(baseScope, 'device', 'Authenticator verification failed.'); return fail(401, 'Invalid, expired or already used authenticator code.'); }
      }
      if (deviceApproval && !auth) {
        const enrollment = db.requestEnrollment(scope, browserLabel(req.headers['user-agent'] ?? ''));
        if (enrollment) db.audit(baseScope, 'device', 'New device requested PC approval.');
        return enrollment ? sendJson(res, 202, { ...enrollment, pending: true }) : fail(429, 'The pending device limit has been reached.');
      }
      const session = db.createSession(scope, Boolean(workspaceKey), browserLabel(req.headers['user-agent'] ?? ''), Boolean(auth),null,'owner',peer);
      if (session && workspaceKey) db.audit(baseScope, 'device', auth ? 'A browser signed in with the authenticator.' : 'A browser signed in using the workspace key.');
      if (!session) return fail(429, 'The active workspace or device-session limit has been reached.');
      return sendJson(res, 201, { token: session });
    }
    if (section === 'enrollment' && method === 'GET' && !id && deviceApproval && !auth) {
      const enrollment = db.enrollment(credential, scope);
      return enrollment ? sendJson(res, 200, enrollment) : fail(404, 'Device request expired or was denied.');
    }
    if (section === 'enrollment' && method === 'DELETE' && !id && deviceApproval && !auth) {
      db.db.prepare('DELETE FROM sessions WHERE token_hash = ? AND mode_key = ? AND approvalCode IS NOT NULL').run(hash(credential), scope);
      return sendJson(res, 200, {});
    }
    if (section === 'receivers' && method === 'POST' && !id) {
      const result = db.transaction(() => {
        const count = db.db.prepare('SELECT count(*) AS count FROM receivers WHERE uploadOnly=0 AND expires > ? AND closed = 0').get(Date.now())!.count as number;
        if (count >= 20) return null;
        let code: string;
        do { code = String(randomInt(1_000_000)).padStart(6, '0'); }
        while (db.db.prepare('SELECT 1 FROM receivers WHERE code = ?').get(code));
        const receiverId = token();
        db.db.prepare('INSERT INTO receivers (id, code, expires, scope) VALUES (?, ?, ?, ?)')
          .run(receiverId, code, deadline(10), scope);
        return db.describe(db.receiver(receiverId)!);
      });
      return result ? sendJson(res, 201, result) : fail(429, 'Too many open receivers. Try again once a code expires.');
    }
    if (section === 'receivers' && id) {
      const receiver = db.receiver(id);
      if (!receiver || receiver.uploadOnly || receiver.closed || receiver.scope !== scope || receiver.expires <= Date.now()) return fail(404, 'Receiver expired. Get a new code.');
      if (method === 'GET' && !action) return sendJson(res, 200, db.describe(receiver));
      if (method === 'GET' && action === 'file' && receiver.fileId) {
        const requested = url.searchParams.get('file') ?? receiver.fileId;
        if (!db.deliveryFiles(receiver).some(file => file.id === requested)) return fail(404, 'This file is not part of the delivery.');
        return bufferedFile(requested, url.searchParams.has('preview'));
      }
      if (method === 'DELETE' && !action) {
        if (receiver.returnId) db.db.prepare('UPDATE receivers SET closed = 1 WHERE id = ?').run(id);
        else db.db.prepare('DELETE FROM receivers WHERE id = ?').run(id);
        return sendJson(res, 200, {});
      }
      if (method === 'POST' && action === 'return' && receiver.fileId) {
        if (receiver.returnId) return fail(409, 'A file is already awaiting review.');
        const originalId = url.searchParams.get('original') ?? receiver.fileId;
        const original = db.deliveryFiles(receiver).find(file => file.id === originalId);
        if (!original) return fail(404, 'Choose a file from this delivery.');
        const file = await upload(req, url, original.folder);
        const result = db.transaction(() => {
          const fresh = db.receiver(id);
          if (!fresh || fresh.closed || fresh.returnId || fresh.expires <= Date.now()) return null;
          const waiting = Number(db.db.prepare('SELECT count(*) AS count FROM receivers WHERE returnId IS NOT NULL AND approved = 0').get()!.count);
          if (waiting >= 20) return null;
          const fileId = token();
          db.insertFile(fileId, null, file);
          db.db.prepare('UPDATE receivers SET returnId = ?, returnedAt = ?, returnOriginalId = ? WHERE id = ?').run(fileId, Date.now(), originalId, id);
          return db.describe(db.receiver(id)!);
        });
        return result ? sendJson(res, 201, result) : fail(409, 'The receiver can no longer accept this return, or the review inbox is full.');
      }
    }
    // Request links are independent upload-only capabilities. No owner metadata,
    // file identifiers, source folders, downloads or review actions are exposed.
    if (section === 'requests' && id) {
      const current = () => {
        const row = db.receiver(id);
        return row?.uploadOnly && !row.closed && row.scope === scope && row.expires > Date.now() ? row : null;
      };
      const request = current();
      if (!request || action || extra) return fail(404, 'File request expired or closed.');
      const status = (row: Receiver) => ({ expires: row.expires, submitted: Boolean(row.returnId) });
      if (method === 'GET') return sendJson(res, 200, status(request));
      if (method === 'POST') {
        if (request.returnId) return fail(409, 'This request has already received a file.');
        const file = await upload(req, url, 'Received files');
        const result = db.transaction(() => {
          const fresh = current();
          if (!fresh || fresh.returnId) return null;
          const waiting = Number(db.db.prepare('SELECT count(*) AS count FROM receivers WHERE returnId IS NOT NULL AND approved = 0').get()!.count);
          if (waiting >= 20) return null;
          const fileId = token();
          db.insertFile(fileId, null, file);
          db.db.prepare('UPDATE receivers SET returnId = ?, returnedAt = ? WHERE id = ?').run(fileId, Date.now(), id);
          return status(db.receiver(id)!);
        });
        return result ? sendJson(res, 201, result) : fail(409, 'This request is no longer available, or the review inbox is full.');
      }
      return fail(404, 'This request supports uploads only.');
    }
    if (section === 'folder-guest' && method === 'GET' && id) {
      return folderShares.guest(req, res, url, id, action, (status, data) => sendJson(res, status, data),
        fileId => bufferedFile(fileId, false));
    }
    if (section === 'guest' && method === 'GET') {
      pruneTickets();
      const live = liveShares.get(id ?? '');
      if (live) {
        const file = folderSync?.liveInfo(live.fileId);
        if (!file) return fail(404, 'Shared PC file changed or became unavailable.');
        if (!action) return sendJson(res, 200, { id: file.id, name: file.name, size: file.size, mime: file.mime, downloadOnly: true });
        if (action === 'file') {
          if (downloadTickets.size >= 64) return fail(429, 'Too many pending downloads. Try again shortly.');
          const ticket = token();
          downloadTickets.set(ticket, { ...live, expires: Math.min(live.expires, deadline(1)), preview: false, parentShare: id,peer:currentPeer });
          res.writeHead(302, { Location: '/api/live-download/' + ticket }).end();
          return;
        }
        return fail(404, 'Guest link unavailable.');
      }
      const grant = db.db.prepare('SELECT fileId FROM grants WHERE id = ? AND scope = ?').get(id ?? '', scope);
      if (!grant) return fail(404, 'Guest link expired or revoked.');
      const fileId = grant.fileId as string;
      if (action === 'file') return bufferedFile(fileId, url.searchParams.has('preview'));
      if (!action) return sendJson(res, 200, db.fileInfo(fileId));
    }
    if (section === 'live-download' && method === 'GET' && id && !action) {
      pruneTickets();
      const ticket = downloadTickets.get(id);
      if (!ticket || ticket.peer!==currentPeer || !folderSync || (ticket.parentShare && !liveShares.has(ticket.parentShare)) || db.owner(ticket.credential, scope, approvalRequired,undefined,false) !== 'shared') return fail(404, 'Download expired or disconnected.');
      if (activeDownloads >= 4) return fail(429, 'Too many live downloads. Try again shortly.');
      if (!ticket.preview) downloadTickets.delete(id);
      activeDownloads++;
      let opened;
      try {
        try { opened = await folderSync.openLive(ticket.fileId); }
        catch { return fail(400, 'Live file changed, is unsupported, or became unavailable. Refresh the live list.'); }
        if ((ticket.parentShare && !liveShares.has(ticket.parentShare)) || db.owner(ticket.credential, scope, approvalRequired,undefined,false) !== 'shared') return fail(401, 'Device disconnected or share revoked.');
        if (ticket.preview && !canPreview(opened.file.mime)) return fail(400, 'Preview is unavailable for this file type.');
        const size = opened.file.size;
        let start = 0, end = size - 1, partial = false;
        const range = ticket.preview ? req.headers.range : undefined;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          const invalid = () => { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); };
          if (!match || (!match[1] && !match[2]) || !size) return invalid();
          if (!match[1]) {
            const suffix = Number(match[2]);
            if (!Number.isSafeInteger(suffix) || suffix <= 0) return invalid();
            start = Math.max(0, size - suffix);
          } else {
            start = Number(match[1]);
            if (match[2]) end = Math.min(end, Number(match[2]));
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return invalid();
          partial = true;
        }
        res.writeHead(partial ? 206 : 200, {
          'Content-Type': ticket.preview ? opened.file.mime : 'application/octet-stream',
          'Content-Length': size ? end - start + 1 : 0,
          'Content-Disposition': (ticket.preview ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(opened.file.name),
          ...(ticket.preview ? { 'Accept-Ranges': 'bytes' } : {}),
          ...(partial ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
        });
        if (!size) res.end();
        else await pipeline(opened.handle.createReadStream({ start, end, autoClose: false }), res);
      } finally {
        if (opened) await opened.handle.close().catch(() => {});
        activeDownloads--;
      }
      return;
    }
    if (!owner || !role) return fail(401, 'Sign in to open this workspace.');
    if (role==='viewer' && !(
      (method==='GET' && section==='files' && !action) ||
      (method==='GET' && ['sync','live','workspace-state'].includes(section) && !id) ||
      (method==='POST' && section==='live' && id && action==='ticket') ||
      (method==='DELETE' && section==='owner' && !id)
    )) return fail(403,'This passkey has read-only workspace access.');
    if (section === 'requests' && !id && method === 'POST') {
      const request = db.transaction(() => {
        const count = Number(db.db.prepare('SELECT count(*) AS count FROM receivers WHERE uploadOnly=1 AND expires > ? AND closed = 0').get(Date.now())!.count);
        if (count >= 10) return null;
        let code: string;
        do { code = String(randomInt(1_000_000)).padStart(6, '0'); }
        while (db.db.prepare('SELECT 1 FROM receivers WHERE code = ?').get(code));
        const id = token(), expires = deadline(10);
        db.db.prepare('INSERT INTO receivers (id, code, expires, scope, owner, uploadOnly) VALUES (?, ?, ?, ?, ?, 1)')
          .run(id, code, expires, scope, owner);
        return { id, expires };
      });
      if (request && owner === 'shared') db.audit(baseScope, 'transfer', 'Created an upload-only file request.');
      return request ? sendJson(res, 201, request) : fail(429, 'Too many active file requests. Close or wait for a request to expire.');
    }
    if(section==='pc-copies' && owner==='shared' && pcCopies) {
      if(method==='GET'&&!id)return sendJson(res,200,pcCopies.list());
      if(method==='POST'&&!id){
        const body=await readJson(req);
        if(!administrator())return fail(401,'Session disconnected.');
        if(typeof body.fileId!=='string'||typeof body.target!=='string'||typeof body.name!=='string'||
           typeof body.requestId!=='string'||!validWriteName(body.name)||!/^[a-f0-9]{32}$/.test(body.requestId))
          return fail(400,'Choose a valid file, writable folder and copy name.');
        try{
          const job=pcCopies.start(body.fileId,body.target,body.name,binding,body.requestId,administrator);
          db.audit(baseScope,'storage','Requested a direct PC file copy.');
          return sendJson(res,202,job);
        }catch(error){if(error instanceof CopyError)return fail(error.status,error.message);throw error}
      }
      if(method==='POST'&&id&&action==='cancel'){
        if(!pcCopies.cancel(id))return fail(404,'Copy job unavailable.');
        db.audit(baseScope,'storage','Requested cancellation of a direct PC copy.');
        return sendJson(res,200,{});
      }
      return fail(404,'Copy request unavailable.');
    }
    if (section === 'folder-shares') {
      try {
        if (method === 'POST' && !id) {
          const body = await readJson(req, 1024 * 1024);
          if (authenticatedOwner(false) !== owner) return fail(401, 'Session disconnected.');
          if (body.source === 'live') {
            if (owner !== 'shared' || typeof body.folderId !== 'string') return fail(404, 'PC folder unavailable.');
            const result = await folderShares.createLive(credential, body.folderId);
            db.audit(baseScope, 'transfer', 'Created a PC folder link.');
            return sendJson(res, 201, result);
          }
          return sendJson(res, 201, folderShares.begin(owner, binding, body));
        }
        if (method === 'PUT' && id && action === 'file') {
          const raw = url.searchParams.get('index') ?? '';
          if (!/^\d{1,5}$/.test(raw)) return fail(400, 'Invalid file.');
          const item = folderShares.item(owner, binding, id, Number(raw));
          const named = new URL(url);
          named.searchParams.set('name', item.path.split('/').at(-1)!);
          const file = await upload(req, named, 'Shared folder');
          if (authenticatedOwner(false) !== owner) return fail(401, 'Session disconnected.');
          return sendJson(res, 200, folderShares.store(owner, binding, id, Number(raw), file));
        }
        if (method === 'POST' && id && action === 'finish') {
          const body = await readJson(req);
          if (authenticatedOwner(false) !== owner) return fail(401, 'Session disconnected.');
          const result = folderShares.finish(owner, binding, id, body.omit);
          if (owner === 'shared') db.audit(baseScope, 'transfer', 'Created a folder link with ' + result.files + ' file(s).');
          return sendJson(res, 201, result);
        }
        return fail(404, 'Folder sharing request unavailable.');
      } catch (error) {
        if (error instanceof FolderShareError) return fail(error.status, error.message);
        throw error;
      }
    }
    if(section==='pc-folder-copies' && owner==='shared' && pcCopies && method==='POST' && !id) {
      const body=await readJson(req);
      if(!administrator())return fail(401,'Session disconnected.');
      if(typeof body.folderId!=='string'||typeof body.target!=='string'||typeof body.name!=='string'||
         typeof body.requestId!=='string'||!validFolderName(body.name)||!/^[a-f0-9]{32}$/.test(body.requestId))
        return fail(400,'Choose a PC folder, a writable destination and a valid new folder name.');
      try{
        const job=pcCopies.startFolder(body.folderId,body.target,body.name,binding,body.requestId,administrator);
        db.audit(baseScope,'storage','Requested a PC folder copy.');
        return sendJson(res,202,job);
      }catch(error){if(error instanceof CopyError)return fail(error.status,error.message);throw error}
    }
    if(section==='connection'&&owner==='shared'&&method==='GET'&&!id&&connection){
      return sendJson(res,200,{...connection,serverTime:Date.now(),...(remotePolicy?{peer:currentPeer,remoteIdleMinutes,remoteLifetimeMinutes}: {})});
    }
    if(section==='disk-capacity'&&owner==='shared'&&folderSync&&method==='GET'&&!id){
      const capacity=await folderSync.diskCapacity();
      if(!administrator())return fail(401,'Session disconnected.');
      return sendJson(res,200,capacity);
    }
    if (section === 'live' && owner === 'shared' && folderSync?.liveBrowse) {
      if (method === 'GET' && !id) {
        const search = (url.searchParams.get('q') ?? '').slice(0, 200).toLowerCase();
        const folder = url.searchParams.get('folder');
        const requestedOffset = Math.max(0, Math.min(20_000, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0));
        const category=url.searchParams.get('category')??'all';
        const sort=url.searchParams.get('sort')??'name';
        if(!['all','documents','images','media','archives'].includes(category)||!['name','recent','size'].includes(sort))
          return fail(400,'Invalid live file filter.');
        const group=(file: {mime:string;name:string})=>file.mime.startsWith('image/')?'images':/^(audio|video)\//.test(file.mime)?'media':
          /\.(zip|rar|7z)$/i.test(file.name)?'archives':'documents';
        const files = folderSync.liveFiles().filter(file => (!folder || file.folderId === folder) &&
          (category==='all'||group(file)===category) && (!search || (file.name + ' ' + file.folder).toLowerCase().includes(search)));
        const byName=(a:typeof files[number],b:typeof files[number])=>a.name.localeCompare(b.name,undefined,{numeric:true})||
          a.folder.localeCompare(b.folder)||a.id.localeCompare(b.id);
        files.sort((a,b)=>sort==='recent'?b.modified-a.modified||byName(a,b):sort==='size'?b.size-a.size||byName(a,b):byName(a,b));
        const offset = Math.min(requestedOffset, Math.floor(Math.max(0, files.length - 1) / 100) * 100);
        return sendJson(res, 200, { total: files.length, offset, files: files.slice(offset, offset + 100) });
      }
      if (id && method === 'POST' && action === 'ticket') {
        const file = folderSync.liveInfo(id);
        if (!file) return fail(404, 'Live file unavailable. Refresh the list.');
        const preview = url.searchParams.get('preview') === '1';
        if (preview && (!canPreview(file.mime) || (file.mime.startsWith('text/plain') && file.size > 2 * 1024 * 1024)))
          return fail(400, 'Download this file instead of previewing it.');
        pruneTickets();
        if (downloadTickets.size >= 64) return fail(429, 'Too many pending downloads. Try again in a minute.');
        const ticket = token();
        downloadTickets.set(ticket, { fileId: id, credential, expires: deadline(preview ? 5 : 1), preview,peer:currentPeer });
        return sendJson(res, 201, { url: '/api/live-download/' + ticket });
      }
      if (id && method === 'POST' && action === 'cache') {
        let saved;
        try { saved = await folderSync.cacheLive(id, () => authenticatedOwner(false) === owner); }
        catch { return fail(400, 'Could not save the live snapshot. Check the file, folder permissions and workspace quota.'); }
        db.audit(baseScope, 'storage', 'Saved a live PC file into the workspace.');
        return sendJson(res, 201, saved);
      }
      if (id && method === 'POST' && action === 'share') {
        if (!folderSync.liveInfo(id)) return fail(404, 'Live file unavailable. Refresh live files.');
        pruneTickets();
        if (liveShares.size >= 20) return fail(429, 'Too many active live shares.');
        const link = token();
        liveShares.set(link, { fileId: id, credential, expires: deadline(10) });
        db.audit(baseScope, 'transfer', 'Created a live PC guest link.');
        return sendJson(res, 201, { token: link });
      }
    }
    if (section === 'owner' && method === 'DELETE' && !id) {
      vault?.lock(binding);
      db.db.prepare('DELETE FROM sessions WHERE token_hash = ? AND mode_key = ?').run(hash(credential), scope);
      if (owner === 'shared') db.audit(baseScope, 'device', 'A browser disconnected its session.');
      return sendJson(res, 200, {});
    }
    if(section==='devices'&&id==='secure-workspace'&&method==='POST'&&!action&&owner==='shared'){
      if(!auth||!administrator())return fail(403,'Authenticator-protected owner access is required.');
      const code=req.headers['x-pocketpc-code'];
      const verified=auth.verify(typeof code==='string'?code.trim():'');
      if(verified!=='ok')return fail(verified==='locked'?429:401,'Enter a fresh authenticator or recovery code.');
      if(!administrator())return fail(401,'Session disconnected.');
      const result=db.secureWorkspace(owner,binding);
      const liveCount=liveShares.size;
      downloadTickets.clear();liveShares.clear();
      const folderCount=folderShares.revokeAll(owner);
      vault?.prune(value=>db.sessionRole(value,scope)==='owner');
      db.audit(baseScope,'security','Secured workspace: disconnected other devices and closed active shares and Drops.');
      const relayRevocation=relay?await relay.secureWorkspace():'not-configured';
      if(relayRevocation==='closed')db.audit(baseScope,'security','Closed temporary relay capabilities during workspace recovery.');
      if(relayRevocation==='unconfirmed')db.audit(baseScope,'security','Relay revocation could not be confirmed; new relay sharing paused.');
      return sendJson(res,200,{...result,shares:result.shares+liveCount+folderCount,relayRevocation});
    }
    if (section === 'devices' && owner === 'shared' && !action) {
      if (method === 'GET' && !id) return sendJson(res, 200, db.devices(owner, scope, credential, approvalRequired));
      if (method === 'DELETE' && id) {
        if (!db.revokeDevice(owner, scope, id)) return fail(404, 'Device session unavailable.');
        vault?.prune(value=>db.sessionRole(value,scope)==='owner');
        db.audit(baseScope, 'device', 'A device session was revoked.');
        return sendJson(res, 200, {});
      }
    }
    if (section === 'audit' && owner === 'shared' && method === 'GET' && !id) return sendJson(res, 200, db.auditEvents(baseScope));
    if (section === 'shares' && method === 'GET' && !id) {
      const rows = db.db.prepare('SELECT grants.id AS token, grants.expires, grants.fileId FROM grants WHERE owner = ? AND scope = ? AND expires > ? ORDER BY grants.rowid DESC')
        .all(owner, scope, Date.now());
      pruneTickets();
      const live = owner === 'shared' ? [...liveShares].flatMap(([token, share]) => {
        const file = folderSync?.liveInfo(share.fileId);
        return file ? [{ token, expires: share.expires, file, live: true }] : [];
      }) : [];
      return sendJson(res, 200, [...folderShares.list(owner), ...live, ...rows.map(row => ({ token: row.token, expires: row.expires, file: db.fileInfo(row.fileId as string) }))]);
    }
    if (section === 'storage' && owner === 'shared') {
      if (method === 'GET' && !id) return sendJson(res, 200, db.cacheSummary());
      if (method === 'POST' && (id === 'pause' || id === 'resume') && !action) {
        if (folderSync) await folderSync.setPaused(id === 'pause');
        else db.setSyncPaused(id === 'pause');
        db.audit(baseScope, 'sync', id === 'pause' ? 'Synchronization paused.' : 'Synchronization resumed.');
        return sendJson(res, 200, db.cacheSummary());
      }
      if (method === 'DELETE' && id === 'cache' && !action) {
        if (!db.isSyncPaused()) return fail(409, 'Pause synchronization before clearing cached copies.');
        if (folderSync) await folderSync.setPaused(true);
        if (!administrator()) return fail(401, 'Session disconnected.');
        const result = db.clearSyncCache();
        db.audit(baseScope, 'storage', 'Removed ' + result.removed + ' unused cached PC copies.');
        return sendJson(res, 200, result);
      }
    }
    if (section === 'sync-folders' && owner === 'shared' && id && !action && folderSync && ['POST','DELETE'].includes(method ?? '')) {
      if (!folderSync.setExcluded(id, method === 'POST')) return fail(404, 'Folder not available.');
      db.audit(baseScope, 'sync', method === 'POST' ? 'A folder was paused.' : 'A folder was resumed.');
      return sendJson(res, 200, {});
    }
    if (section === 'folders' && owner === 'shared' && id && action === 'create' && method === 'POST' && folderSync) {
      try {
        const created = await folderSync.createFolder(id, url.searchParams.get('name') ?? '', () => authenticatedOwner(false) === owner);
        db.audit(baseScope, 'storage', 'Created a new directory in an approved PC folder.');
        return sendJson(res, 201, created);
      } catch { return fail(409, 'Could not create the folder. Check its name, permissions and whether it already exists.'); }
    }
    const systemInfo = () => {
      const usage = db.db.prepare('SELECT count(*) AS files, coalesce(sum(length(bytes)), 0) AS bytes FROM files WHERE workspace = ?').get(owner)!;
      return {
        workspace: { files: Number(usage.files), bytes: Number(usage.bytes), fileLimit: fileCountLimit, byteLimit: workspaceBytesLimit },
        pc: owner === 'shared' ? { platform: platform(), architecture: arch(), cpu: cpus()[0]?.model ?? 'Unknown',
          logicalCores: cpus().length, memoryTotal: totalmem(), memoryFree: freemem(), uptimeSeconds: uptime() } : null,
      };
    }
    if (section === 'system' && method === 'GET' && !id) return sendJson(res,200,systemInfo());
    const syncStatus = folderSync?.status;
    const target = owner === 'shared' ? folderSync?.writeTarget(url.searchParams.get('target')) : undefined;
    const returnTarget = (receiver: Receiver) => {
      const original = db.sourceOf(receiver.returnOriginalId ?? receiver.fileId);
      const returned = db.fileInfo(receiver.returnId);
      return owner === 'shared' && returned && validWriteName(returned.name) ?
        folderSync?.originalTarget(original?.source, original?.identity) : undefined;
    };
    const toPc = url.searchParams.get('saveToPc') === '1';
    const workspaceSync = () => owner === 'shared' && syncStatus ? syncStatus :
      { configured: false, writeback: false, targetReady: false, state: 'not-configured', folder: null, synced: 0, skipped: 0, lastScan: null, issues: [], folders: [], targets: [] };
    const workspaceJobs = () => owner === 'shared' ? db.writeJobs() : [];
    const workspaceFiles = () => {
      const files = db.files(owner);
      return syncStatus?.state === 'online' ? files :
        files.map(file => file.syncState === 'synced' ? { ...file, syncState: 'cached' } : file);
    };
    const workspaceActivity = () => {
      const list = db.db.prepare('SELECT * FROM receivers WHERE owner = ? ORDER BY rowid DESC').all(owner) as Receiver[];
      return list.map(receiver => ({ ...db.describe(receiver), canSaveToPc: Boolean(returnTarget(receiver)) }));
    };
    if (section === 'workspace-state' && method === 'GET' && !id) return sendJson(res,200,{
      role, sync:workspaceSync(), files:workspaceFiles(),
      ...(role==='owner'?{activity:workspaceActivity(), jobs:workspaceJobs(),
        ...(url.searchParams.get('system')==='1'?{system:systemInfo()}:{}),
        ...(url.searchParams.get('copies')==='1'&&owner==='shared'&&pcCopies?{copies:pcCopies.list()}: {})}: {})
    });
    if (section === 'sync' && method === 'GET' && !id) return sendJson(res,200,workspaceSync());
    if (section === 'write-jobs' && method === 'GET' && !id) return sendJson(res,200,workspaceJobs());
    if (section === 'write-jobs' && method === 'POST' && id && !action && owner === 'shared') {
      const destination = url.searchParams.get('target') ? target : undefined;
      if (!destination || !db.retargetWrite(id, destination)) return fail(409, 'This save cannot be moved right now. Choose another writable folder and try again.');
      db.audit(baseScope, 'storage', 'Moved a blocked PC save to another approved folder.');
      return sendJson(res, 200, workspaceJobs());
    }
    if(section==='uploads' && id){
      const context={owner,binding,scope,authorized:()=>authenticatedOwner(false)===owner&&db.sessionRole(binding,scope,currentPeer)==='owner',
        target:(targetId:string)=>owner==='shared'?folderSync?.writeTarget(targetId):undefined};
      try{
        if(method==='POST'&&!action){
          const body=await readJson(req);
          if(body.target!==undefined&&body.target!==null&&!validWriteName(body.name??''))return fail(400,'Invalid PC filename.');
          return sendJson(res,200,resumable.begin(context,id,body));
        }
        if(method==='GET'&&!action)return sendJson(res,200,resumable.status(context,id));
        if(method==='DELETE'&&!action)return sendJson(res,200,resumable.cancel(context,id));
        if(method==='POST'&&action==='finish')return sendJson(res,201,resumable.finish(context,id));
        if(method==='PUT'&&action==='chunk'){
          const raw=url.searchParams.get('offset');
          if(raw===null||!/^\d+$/.test(raw))return fail(400,'Invalid chunk offset.');
          const offset=Number(raw),length=resumable.expected(context,id,offset);
          if(activeUploads>=4)return fail(429,'Too many concurrent uploads. Try again shortly.');
          activeUploads++;
          try{return sendJson(res,200,resumable.append(context,id,offset,await readChunk(req,length)))}
          finally{activeUploads--}
        }
        return fail(404,'Upload request unavailable.');
      }catch(error){
        return error instanceof UploadError?fail(error.status,error.message):fail(400,'Upload failed. Check file integrity and try again.');
      }
    }
    if (section === 'files' && method === 'GET' && !id) return sendJson(res,200,workspaceFiles());
    if (section === 'files' && method === 'POST' && !id) {
      if (toPc && (!target || !validWriteName(url.searchParams.get('name') ?? '')))
        return fail(409, 'PC saving is unavailable for this file or folder.');
      const uploadKey = url.searchParams.get('uploadId');
      if (uploadKey && !/^[a-f0-9]{32}$/.test(uploadKey)) return fail(400, 'Invalid upload ID.');
      const file = await upload(req, url, toPc ? target!.folder : 'Added files');
      if (authenticatedOwner(false) !== owner) return fail(401, 'Your device session was disconnected.');
      const requestHash = createHash('sha256').update(JSON.stringify([file.name, toPc ? target!.source : null, toPc ? target!.identity : null])).update(file.bytes).digest('hex');
      const result = db.transaction(() => {
        if (uploadKey) {
          const receipt = db.uploadReceipt(owner, uploadKey);
          if (receipt) return receipt.requestHash === requestHash ? db.fileInfo(receipt.fileId as string) : 'conflict';
        }
        if (!db.hasSpace(owner, file.bytes.length)) return null;
        const info = db.insertFile(token(), owner, file);
        if (toPc) db.queueWrite(info.id, target!);
        if (uploadKey) db.recordUpload(owner, uploadKey, info.id, requestHash);
        return info;
      });
      if (result === 'conflict') return fail(409, 'This upload ID was already used for a different file.');
      return result ? sendJson(res, 201, result) : fail(429, 'Workspace limit: ' + fileCountLimit + ' files and 1 GB.');
    }
    if (section === 'share' && method === 'DELETE' && id && !action) {
      const revoked = db.db.prepare('DELETE FROM grants WHERE id = ? AND owner = ? AND scope = ?').run(id, owner, scope);
      const liveRevoked = owner === 'shared' && liveShares.delete(id);
      const folderRevoked = folderShares.revoke(owner, id);
      if ((revoked.changes || liveRevoked || folderRevoked) && owner === 'shared') db.audit(baseScope, 'transfer', 'Revoked a guest share.');
      return sendJson(res, 200, {});
    }
    const fileId = url.searchParams.get('file') ?? id ?? '';
    const available = db.ownFile(owner, fileId);
    if (section === 'files' && id && action === 'favorite' && db.ownFile(owner, id)) {
      if (method === 'POST' || method === 'DELETE') {
        db.setFavorite(owner, id, method === 'POST');
        return sendJson(res, 200, {});
      }
    }
    if (section === 'files' && id && action === 'copy' && method === 'POST' && db.ownFile(owner, id)) {
      if (!target) return fail(409, 'Choose an available writable PC folder.');
      const original = db.file(id)!;
      const name = url.searchParams.get('name') ?? original.name;
      if (!validFileName(name) || name.slice(name.lastIndexOf('.')).toLowerCase() !== original.name.slice(original.name.lastIndexOf('.')).toLowerCase())
        return fail(400, 'Choose a valid filename with the original extension.');
      const copyKey = url.searchParams.get('uploadId');
      if (!copyKey || !/^[a-f0-9]{32}$/.test(copyKey)) return fail(400, 'Invalid copy ID.');
      const requestHash = hash(JSON.stringify(['copy', id, name, target.source, target.identity]));
      const result = db.transaction(() => {
        const receipt = db.uploadReceipt(owner, copyKey);
        if (receipt) return receipt.requestHash === requestHash ? db.fileInfo(receipt.fileId as string) : 'conflict';
        if (!db.hasSpace(owner, original.bytes.length)) return null;
        const info = db.insertFile(token(), owner, { ...original, name, folder: target.folder });
        db.queueWrite(info.id, target);
        db.recordUpload(owner, copyKey, info.id, requestHash);
        return info;
      });
      if (result === 'conflict') return fail(409, 'Copy ID was already used.');
      return result ? sendJson(res, 201, result) : fail(429, 'Workspace storage is full.');
    }
    if (section === 'files' && method === 'GET' && available && !action) return bufferedFile(fileId, false);
    if (section === 'pair' && method === 'POST' && available && !action) {
      const ids = [...new Set(url.searchParams.getAll('file'))];
      if (!ids.length || ids.length > 20 || !ids.every(id => db.ownFile(owner, id))) return fail(400, 'Choose up to 20 files from your workspace.');
      if (pairWindow <= Date.now()) { pairWindow = deadline(1); pairAttempts = 0; }
      if (++pairAttempts > 30) return fail(429, 'Too many code attempts. Try again in a minute.');
      const paired = db.transaction(() => {
        const receiver = db.db.prepare('SELECT id FROM receivers WHERE scope = ? AND code = ? AND uploadOnly = 0 AND fileId IS NULL AND closed = 0 AND expires > ?').get(scope, id, Date.now());
        if (!receiver) return false;
        db.db.prepare('UPDATE receivers SET owner = ?, fileId = ?, expires = ? WHERE id = ?').run(owner, ids[0], deadline(30), receiver.id!);
        const insert = db.db.prepare('INSERT INTO receiver_items VALUES (?, ?, ?)');
        ids.forEach((fileId, index) => insert.run(receiver.id!, fileId, index));
        return true;
      });
      if (!paired) return fail(404, 'Code unavailable. Check the receiver for its current code.');
      if (owner === 'shared') db.audit(baseScope, 'transfer', 'Sent a Drop containing ' + ids.length + ' file(s).');
      return sendJson(res, 200, { name: db.fileInfo(fileId)!.name, count: ids.length });
    }
    if (section === 'share' && method === 'POST' && available && !action) {
      const result = db.transaction(() => {
        const count = db.db.prepare('SELECT count(*) AS count FROM grants').get()!.count as number;
        if (count >= 20) return null;
        const link = token();
        db.db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run(link, owner, fileId, deadline(10), scope);
        return link;
      });
      if (result && owner === 'shared') db.audit(baseScope, 'transfer', 'Created a guest share.');
      return result ? sendJson(res, 201, { token: result }) : fail(429, 'Too many active links. Try again after a link expires.');
    }
    if (section === 'activity' && method === 'GET' && !id) return sendJson(res,200,workspaceActivity());
    if (section === 'activity' && id) {
      const receiver = db.receiver(id);
      if (receiver?.owner === owner && receiver.scope === scope && method === 'DELETE' && action === 'delivery') {
        db.db.prepare('UPDATE receivers SET closed = 1 WHERE id = ?').run(id);
        if (owner === 'shared') db.audit(baseScope, 'transfer', 'Closed a Drop delivery.');
        return sendJson(res, 200, {});
      }
      if (receiver?.owner === owner && receiver.returnId) {
        if (method === 'POST' && !action) {
          const destination = receiver.uploadOnly ? (validWriteName(db.fileInfo(receiver.returnId)?.name ?? '') ? target : undefined) : returnTarget(receiver);
          if (toPc && !destination) return fail(409, 'PC saving is unavailable for this return or original folder.');
          const result = db.transaction(() => {
            const fresh = db.receiver(id)!;
            if (!fresh.approved) {
              if (!db.hasSpace(owner, db.fileInfo(fresh.returnId)!.size)) return null;
              db.db.prepare('UPDATE files SET workspace = ? WHERE id = ?').run(owner, fresh.returnId);
              db.db.prepare('UPDATE receivers SET approved = 1 WHERE id = ?').run(id);
            }
            if (toPc) {
              // An already approved workspace file may have been returned to this PC before.
              if (!db.writeStatus(fresh.returnId) && db.ownFile(owner, fresh.returnId!)) db.queueWrite(fresh.returnId!, destination!);
            }
            return db.describe(db.receiver(id)!);
          });
          return result ? sendJson(res, 200, result) : fail(429, 'Workspace storage is full.');
        }
        if (method === 'GET' && action === 'file' && receiver.approved) return bufferedFile(receiver.returnId, false);
        if (method === 'GET' && action === 'review') return bufferedFile(receiver.returnId, url.searchParams.has('preview'));
        if (method === 'DELETE' && !action && !receiver.approved) {
          db.db.prepare('DELETE FROM receivers WHERE id = ? AND approved = 0').run(id);
          db.prune();
          return sendJson(res, 200, {});
        }
      }
    }
    return fail(404, 'This item is unavailable.');
  };
}
