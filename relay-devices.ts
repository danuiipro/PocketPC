import { createHash,createPublicKey,generateKeyPairSync,sign,verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync,lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const trustedDeviceLimits=Object.freeze({perHost:8,lifetimeMs:30*24*60*60_000,challengeMs:30_000,publicKeyBytes:44,signatureBytes:64,proofBytes:96});
const appId=0x50504352;
const idPattern=/^[A-Za-z0-9_-]{22}$/;
const secretPattern=/^[A-Za-z0-9_-]{43}$/;
const hashPattern=/^[a-f0-9]{64}$/;
const keyPrefix=Buffer.from('302a300506032b6570032100','hex');
export const deviceTokenHash=(token:string)=>createHash('sha256').update(token).digest('hex');
export function parseDevicePublicKey(der:Uint8Array){
  const publicKey=Buffer.from(der);
  if(publicKey.length!==trustedDeviceLimits.publicKeyBytes||!publicKey.subarray(0,keyPrefix.length).equals(keyPrefix))throw Error('Invalid trusted device public key.');
  const parsed=createPublicKey({key:publicKey,format:'der',type:'spki'});
  if(parsed.asymmetricKeyType!=='ed25519'||!parsed.export({format:'der',type:'spki'}).equals(publicKey))throw Error('Invalid trusted device public key.');
  return parsed;
}
export function generateRelayDeviceKey(){const {publicKey,privateKey}=generateKeyPairSync('ed25519');return {publicKey:publicKey.export({format:'der',type:'spki'}),privateKey};}
function deviceProofMessage(host:string,id:string,nonce:string){
  if(!idPattern.test(host)||!idPattern.test(id)||!secretPattern.test(nonce))throw Error('Invalid device challenge.');
  return Buffer.from(JSON.stringify(['PocketPC relay presence proof v1',host,id,nonce]));
}
export function signRelayDeviceChallenge(privateKey:KeyObject,host:string,id:string,nonce:string){
  if(privateKey.type!=='private'||privateKey.asymmetricKeyType!=='ed25519')throw Error('Invalid trusted device private key.');
  return sign(null,deviceProofMessage(host,id,nonce),privateKey);
}
export function verifyRelayDeviceChallenge(publicKey:Uint8Array,host:string,id:string,nonce:string,signature:Buffer){
  return Buffer.isBuffer(signature)&&signature.length===trustedDeviceLimits.signatureBytes&&verify(null,deviceProofMessage(host,id,nonce),parseDevicePublicKey(publicKey),signature);
}

export type TrustedRelayDevice={id:string;host:string;binding:string;tokenHash:string;publicKey:Uint8Array;expires:number};
export class RelayDeviceStore {
  private db:DatabaseSync;
  constructor(path=':memory:'){
    if(path!==':memory:'&&!isAbsolute(path))throw Error('Choose an absolute dedicated relay devices database path.');
    const existing=path!==':memory:'&&existsSync(path);
    if(existing){
      const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink())throw Error('Relay devices database must be a regular file.');
      const check=new DatabaseSync(path,{readOnly:true});
      try{this.checkSchema(check);}finally{check.close();}
    }
    const db=new DatabaseSync(path);this.db=db;
    try{
      if(!existing)db.exec(`BEGIN IMMEDIATE; PRAGMA application_id=${appId}; PRAGMA user_version=1;
        CREATE TABLE relay_devices(id TEXT PRIMARY KEY,host TEXT NOT NULL,binding TEXT NOT NULL,tokenHash TEXT NOT NULL UNIQUE,publicKey BLOB NOT NULL,expires INTEGER NOT NULL,UNIQUE(host,publicKey)); COMMIT;`);
      this.checkSchema(db);
    }catch(error){db.close();throw error;}
  }
  private checkSchema(db:DatabaseSync){
    if(db.prepare('PRAGMA application_id').get()?.application_id!==appId||db.prepare('PRAGMA user_version').get()?.user_version!==1||
      db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name).join(',')!=='relay_devices')
      throw Error('Not a supported dedicated relay devices database.');
    const columns=db.prepare('PRAGMA table_info(relay_devices)').all().map(row=>row.name).join(',');
    if(columns!=='id,host,binding,tokenHash,publicKey,expires')throw Error('Invalid relay devices database schema.');
    if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok')throw Error('Relay devices database integrity check failed.');
  }
  // A removed host or replaced owner key must not silently inherit old devices.
  retainHosts(bindings:Map<string,string>,now:number){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const rows=this.db.prepare('SELECT id,host,binding,tokenHash,publicKey,expires FROM relay_devices LIMIT 129').all();
      if(rows.length>128)throw Error('Stored relay device limit exceeded.');
      const counts=new Map<string,number>();
      for(const row of rows){
        const record=row as unknown as TrustedRelayDevice;
        if(!idPattern.test(record.id)||!idPattern.test(record.host)||!hashPattern.test(record.binding)||!hashPattern.test(record.tokenHash)||!Number.isSafeInteger(record.expires))throw Error('Invalid stored relay device.');
        parseDevicePublicKey(record.publicKey);
        if(bindings.get(record.host)!==record.binding||record.expires<=now)this.remove(record.id);
        else{
          if(record.expires>now+trustedDeviceLimits.lifetimeMs)throw Error('Stored relay device expiration is invalid.');
          const count=(counts.get(record.host)??0)+1;counts.set(record.host,count);
          if(count>trustedDeviceLimits.perHost)throw Error('Stored relay device limit exceeded.');
        }
      }
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  get(tokenHash:string){return this.db.prepare('SELECT * FROM relay_devices WHERE tokenHash=?').get(tokenHash) as unknown as TrustedRelayDevice|undefined;}
  getById(id:string){return this.db.prepare('SELECT * FROM relay_devices WHERE id=?').get(id) as unknown as TrustedRelayDevice|undefined;}
  list(host:string){return this.db.prepare('SELECT * FROM relay_devices WHERE host=? ORDER BY id').all(host) as unknown as TrustedRelayDevice[];}
  enroll(device:TrustedRelayDevice){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const devices=this.list(device.host);
      if(devices.length>=trustedDeviceLimits.perHost||devices.some(existing=>Buffer.from(existing.publicKey).equals(device.publicKey))){this.db.exec('ROLLBACK');return false;}
      this.db.prepare('INSERT INTO relay_devices(id,host,binding,tokenHash,publicKey,expires) VALUES(?,?,?,?,?,?)').run(device.id,device.host,device.binding,device.tokenHash,device.publicKey,device.expires);
      this.db.exec('COMMIT');return true;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  remove(id:string){this.db.prepare('DELETE FROM relay_devices WHERE id=?').run(id);}
  expire(now:number){return this.db.prepare('DELETE FROM relay_devices WHERE expires<=? RETURNING id').all(now).map(row=>String(row.id));}
  close(){this.db.close();}
}
