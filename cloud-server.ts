import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import type { IncomingMessage,ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { dirname,resolve,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { cloudOrigin,validCloudToken,cloudPage,snapshotShape,snapshotLimit } from './cloud-policy.ts';
import { approvedPeers,peerAllowed,isOverlayIpv4,validateCertificate } from './network-policy.ts';
import { listenWithRetry,bindFailure } from './listen-policy.ts';

type Access={token:string;role:'sync'|'read'};
type Settings={origin:string;host:string;token?:string;devices?:Access[];database:string;clients:string[];peers?:string[];tls?:{cert:Buffer;key:Buffer}};
const uploadIdleTimeout=30_000;
const hash=(value:string)=>createHash('sha256').update(value).digest();
const json=(res:ServerResponse,status:number,body:unknown)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));
const staticRoutes=new Map([
  ['/offline-files',['offline-files.html','text/html; charset=utf-8']],
  ['/offline-files.js',['offline-files.js','text/javascript; charset=utf-8']],
  ['/offline-store.js',['offline-store.js','text/javascript; charset=utf-8']],
  ['/cloud-sync.js',['cloud-sync.js','text/javascript; charset=utf-8']],
  ['/styles.css',['styles.css','text/css; charset=utf-8']],
  ['/cloud-sw.js',['sw.js','text/javascript; charset=utf-8']],
  ['/icon-192.png',['icon-192.png','image/png']],
  ['/icon-512.png',['icon-512.png','image/png']],
]);
export function createCloudService(settings:Settings){
  const origin=cloudOrigin(settings.origin),url=new URL(origin),port=Number(url.port)||(url.protocol==='https:'?443:80);
  const host=settings.host,remote=host!=='127.0.0.1',peers=approvedPeers(settings.peers??[]);
  const devices:Access[]=[...(settings.token?[{token:settings.token,role:'sync' as const}]:[]),...(settings.devices??[])];
  if(!isAbsolute(settings.database)||devices.length<1||devices.length>16||!devices.some(d=>d.role==='sync')||
      devices.some(d=>!validCloudToken(d.token)||!['sync','read'].includes(d.role))||new Set(devices.map(d=>d.token)).size!==devices.length)
    throw Error('Set an absolute cloud database path and 1–16 unique generated access keys, including at least one sync key.');
  if(Boolean(settings.tls)!==(url.protocol==='https:'))throw Error('Cloud endpoint protocol and TLS configuration must match.');
  if(remote&&(!isOverlayIpv4(host)||!settings.tls||!peers.length))throw Error('Non-loopback cloud hosting requires authorized overlay peers and trusted HTTPS.');
  if(!remote&&!['127.0.0.1','localhost'].includes(url.hostname))throw Error('Loopback cloud hosting requires a loopback endpoint.');
  if(settings.tls)validateCertificate(settings.tls.cert,settings.tls.key,url.hostname);
  const clients=new Set([origin,...settings.clients.map(cloudOrigin)]);
  if(clients.size>17)throw Error('Configure at most 16 approved PC origins.');
  mkdirSync(dirname(settings.database),{recursive:true});
  const db=new DatabaseSync(settings.database);
  try{
    const tables=db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
    if(tables.some(table=>table.name!=='cloud_snapshot'||table.type!=='table'))throw Error('Choose a separate cloud database; an existing non-cloud database was not modified.');
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS cloud_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),revision TEXT NOT NULL,created INTEGER NOT NULL,bytes BLOB NOT NULL)');
  }
  catch(error){db.close();throw error}
  const accessKeys=devices.map(device=>({hash:hash(device.token),role:device.role}));
  let activeUpload=false,activeDownloads=0;
  const metadata=()=>db.prepare('SELECT revision,created,length(bytes) AS size FROM cloud_snapshot WHERE id=1').get();
  const handler=async(req:IncomingMessage,res:ServerResponse)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');
    if(req.headers.host?.toLowerCase()!==url.host.toLowerCase()||!peerAllowed(req.socket.remoteAddress,host,remote,peers))
      return json(res,403,{error:'Use the approved cloud endpoint.'});
    const requestOrigin=req.headers.origin;
    if(requestOrigin&&!clients.has(requestOrigin))return json(res,403,{error:'This origin is not approved.'});
    const path=req.url??'';
    if(path==='/v1/reachability'){
      if(req.method!=='GET')return json(res,405,{error:'Unsupported cloud request.'});
      return json(res,200,{reachable:true,service:'cloud',version:1,encrypted:Boolean(settings.tls),serverTime:Date.now()});
    }
    if(path==='/v1/snapshot'){
      if(requestOrigin){
        res.setHeader('Access-Control-Allow-Origin',requestOrigin);res.setHeader('Vary','Origin');
        res.setHeader('Access-Control-Expose-Headers','ETag, Content-Length, X-PocketPC-Cloud-Role');
      }
      if(req.method==='OPTIONS'){
        if(!requestOrigin)return json(res,403,{error:'Origin required.'});
        res.setHeader('Access-Control-Allow-Methods','GET, HEAD, PUT, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, If-Match, If-None-Match');
        return res.writeHead(204).end();
      }
      const credential=req.headers.authorization;
      if(typeof credential!=='string'||!credential.startsWith('Bearer ')||!validCloudToken(credential.slice(7)))
        return json(res,401,{error:'Cloud access key is invalid.'});
      const supplied=hash(credential.slice(7));
      const device=accessKeys.find(key=>timingSafeEqual(supplied,key.hash));
      if(!device)return json(res,401,{error:'Cloud access key is invalid.'});
      res.setHeader('X-PocketPC-Cloud-Role',device.role);
      if(req.method==='PUT'&&device.role!=='sync')return json(res,403,{error:'This cloud access key is read-only.'});
      const current=metadata();
      if(req.method==='GET'||req.method==='HEAD'){
        if(!current)return res.writeHead(404).end();
        const currentTag='"'+current.revision+'"';
        res.setHeader('ETag',currentTag);
        if(req.headers['if-none-match']===currentTag)return res.writeHead(304).end();
        if(req.method==='HEAD')return res.writeHead(200,{'Content-Length':Number(current.size),'Content-Type':'application/octet-stream'}).end();
        if(activeDownloads>=2)return json(res,429,{error:'Cloud busy. Try again.'});
        activeDownloads++;
        res.once('close',()=>{activeDownloads--});
        // Read the revision and body together, even if a second process updates the store.
        const row=db.prepare('SELECT revision,bytes FROM cloud_snapshot WHERE id=1').get();
        if(!row)return res.writeHead(404).end();
        const bytes=row.bytes as Uint8Array;
        return res.writeHead(200,{'ETag':'"'+row.revision+'"','Content-Type':'application/octet-stream','Content-Length':bytes.byteLength}).end(bytes);
      }
      if(req.method==='PUT'){
        const match=req.headers['if-match'],none=req.headers['if-none-match'];
        const expected=typeof match==='string'&&/^"[a-f0-9]{64}"$/.test(match)?match.slice(1,-1):null;
        if((match!==undefined&&!expected)||(none!==undefined&&none!=='*')||Boolean(match)===Boolean(none))
          return json(res,428,{error:'A valid revision or create-only precondition is required.'});
        const agrees=(row:ReturnType<typeof metadata>)=>expected?row?.revision===expected:!row;
        if(!agrees(current))return json(res,412,{error:'Cloud changed. Download and merge the latest revision.'});
        const length=Number(req.headers['content-length']);
        if(req.headers['content-type']!=='application/octet-stream'||!Number.isSafeInteger(length)||length<56||length>snapshotLimit)
          return json(res,400,{error:'Invalid encrypted snapshot size or content type.'});
        if(activeUpload)return json(res,429,{error:'Another cloud upload is active.'});
        activeUpload=true;
        try{
          const chunks:Buffer[]=[];let received=0;
          const uploadSocket=req.socket;
          const previousTimeout=uploadSocket.timeout??0;
          const stopIdleUpload=()=>req.destroy();
          // A connected client that stops sending body bytes must also release the upload slot.
          req.once('timeout',stopIdleUpload);
          try{
            req.setTimeout(uploadIdleTimeout);
            for await(const chunk of req){
              received+=chunk.length;
              if(received>length||received>snapshotLimit)throw Error('Snapshot size limit exceeded.');
              chunks.push(chunk);
            }
          }catch(error){
            if(!req.complete&&req.destroyed)return;
            throw error;
          }finally{
            req.off('timeout',stopIdleUpload);
            if(!uploadSocket.destroyed)uploadSocket.setTimeout(previousTimeout);
          }
          if(!req.complete||received!==length)return json(res,400,{error:'Snapshot interrupted.'});
          const bytes=Buffer.concat(chunks,received);
          if(!snapshotShape(bytes))return json(res,400,{error:'Invalid encrypted snapshot envelope.'});
          const revision=randomBytes(32).toString('hex');
          db.exec('BEGIN IMMEDIATE');
          try{
            if(!agrees(metadata())){db.exec('ROLLBACK');return json(res,412,{error:'Cloud changed. Download and merge the latest revision.'})}
            db.prepare('INSERT INTO cloud_snapshot VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,created=excluded.created,bytes=excluded.bytes')
              .run(revision,Date.now(),bytes);
            db.exec('COMMIT');
          }catch(error){db.exec('ROLLBACK');throw error}
          res.setHeader('ETag','"'+revision+'"');return res.writeHead(201).end();
        }finally{activeUpload=false}
      }
      return json(res,405,{error:'Unsupported cloud request.'});
    }
    if(req.method==='GET'&&path==='/')return res.writeHead(302,{Location:'/offline-files'}).end();
    if(req.method!=='GET'||!staticRoutes.has(path))return json(res,404,{error:'Cloud page unavailable.'});
    const [filename,type]=staticRoutes.get(path)!;
    let body=await readFile(fileURLToPath(new URL('./public/'+filename,import.meta.url)));
    if(filename==='offline-files.html'){
      body=cloudPage(body,origin,true);
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    }
    return res.writeHead(200,{'Content-Type':type}).end(body);
  };
  const handle=(req:IncomingMessage,res:ServerResponse)=>{void handler(req,res).catch(()=>{
    if(!res.headersSent&&!res.destroyed)json(res,500,{error:'Cloud request failed. Existing snapshot retained.'});
    else if(!res.destroyed)res.destroy();
  })};
  const server=settings.tls?httpsServer({...settings.tls,minVersion:'TLSv1.2'},handle):httpServer(handle);
  server.requestTimeout=120_000;server.headersTimeout=15_000;
  server.once('close',()=>db.close());
  return {server,port,host,origin};
}
async function main(){
  const env=process.env,cert=env.POCKETPC_CLOUD_TLS_CERT,key=env.POCKETPC_CLOUD_TLS_KEY;
  if(Boolean(cert)!==Boolean(key))throw Error('Set both cloud TLS paths.');
  const instance=createCloudService({
    origin:env.POCKETPC_CLOUD_ENDPOINT??'http://127.0.0.1:4195',host:env.POCKETPC_CLOUD_HOST??'127.0.0.1',
    token:env.POCKETPC_CLOUD_TOKEN||undefined,database:env.POCKETPC_CLOUD_DB??'',
    devices:env.POCKETPC_CLOUD_DEVICES?.split(';').filter(Boolean).map(value=>{
      const [role,token,...extra]=value.split(':');
      if(extra.length||!['sync','read'].includes(role)||!validCloudToken(token))throw Error('Use sync:KEY or read:KEY entries for cloud devices.');
      return {role:role as Access['role'],token};
    })??[],
    clients:env.POCKETPC_CLOUD_CLIENT_ORIGINS?.split(';').filter(Boolean)??[],
    peers:env.POCKETPC_CLOUD_PEERS?.split(',').filter(Boolean)??[],
    tls:cert&&key?{cert:await readFile(cert),key:await readFile(key)}:undefined
  });
  try{
    await listenWithRetry(instance.server,instance.host,instance.port,{onRetry:delay=>console.log('Configured cloud interface is not ready. Retrying the same address in '+delay/1000+' seconds.')});
    instance.server.on('error',()=>{console.error('Cloud listener failed.');process.exitCode=1;instance.server.close();});
    console.log('PocketPC encrypted sync host at '+instance.origin);
  }catch(error){instance.server.close();throw Error(bindFailure(error,instance.host,instance.port));}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1});
