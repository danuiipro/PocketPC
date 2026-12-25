import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Storage, token } from './storage.ts';
import { validFileName, fileMime, maxBytes } from './file-types.ts';

export const chunkBytes=1024*1024;
const pendingLifetime=60*60_000, receiptLifetime=24*60*60_000;
const pendingLimit=20, totalLimit=40, reservedBytes=200*1024*1024;
type Target={ source:string; identity:string; folder:string };
type Context={owner:string; binding:string; scope:string; authorized:()=>boolean; target:(id:string)=>Target|undefined};
type Upload={owner:string; id:string; binding:string; scope:string; name:string; size:number; digest:string|null; target:string|null; received:number; fileId:string|null; expires:number};
export class UploadError extends Error {
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status}
}
const reject=(status:number,message:string):never=>{throw new UploadError(status,message)};
const validId=(id:string)=>/^[a-f0-9]{32}$/.test(id);
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

export async function readChunk(req:IncomingMessage,expected:number){
  if(Number(req.headers['content-length'])!==expected)reject(400,'Chunk length does not match the expected range.');
  const chunks:Buffer[]=[];let length=0;
  for await(const part of req){
    length+=part.length;
    if(length>expected)reject(400,'Chunk is too large.');
    chunks.push(part);
  }
  if(length!==expected)reject(400,'Chunk interrupted; retry from the confirmed offset.');
  return Buffer.concat(chunks,length);
}
export class ResumableUploads {
  private readonly storage:Storage;
  constructor(storage:Storage){this.storage=storage}
  private get db(){return this.storage.db}
  private lookup(ctx:Context,id:string):Upload|undefined{
    if(!validId(id))reject(400,'Invalid upload ID.');
    return this.db.prepare('SELECT * FROM resumable_uploads WHERE owner=? AND id=? AND expires>?').get(ctx.owner,id,Date.now()) as Upload|undefined;
  }
  private require(ctx:Context,id:string){
    if(!ctx.authorized())reject(401,'Session disconnected.');
    const row=this.lookup(ctx,id);
    if(!row||row.binding!==ctx.binding||row.scope!==ctx.scope)reject(404,'Upload unavailable.');
    return row!;
  }
  private describe(row:Upload){
    return {id:row.id,received:row.received,size:row.size,chunkSize:chunkBytes,complete:Boolean(row.fileId),
      ...(row.fileId?{file:this.storage.fileInfo(row.fileId)}:{})};
  }
  begin(ctx:Context,id:string,body:Record<string,unknown>){
    if(!validId(id))reject(400,'Invalid upload ID.');
    if(!ctx.authorized())reject(401,'Session disconnected.');
    const {name,size,digest=null,target=null}=body;
    if(typeof name!=='string'||!validFileName(name)||typeof size!=='number'||!Number.isSafeInteger(size)||size<1||size>maxBytes||
      (digest!==null&&(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)))||
      (target!==null&&(typeof target!=='string'||!/^[a-f0-9]{64}$/.test(target))))reject(400,'Invalid upload metadata.');
    return this.storage.transaction(()=>{
      const existing=this.lookup(ctx,id);
      if(existing){
        if(existing.binding!==ctx.binding||existing.scope!==ctx.scope)reject(404,'Upload unavailable.');
        if(existing.name!==name||existing.size!==size||existing.digest!==digest||existing.target!==target)reject(409,'Upload metadata changed; start a new upload.');
        return this.describe(existing);
      }
      if(this.storage.uploadReceipt(ctx.owner,id))reject(409,'Upload ID has already been used.');
      if(target!==null&&!ctx.target(target as string))reject(409,'PC destination is unavailable.');
      const usage=this.db.prepare('SELECT count(*) AS count, coalesce(sum(size),0) AS bytes FROM resumable_uploads WHERE fileId IS NULL').get()!;
      const own=this.db.prepare('SELECT count(*) AS count FROM resumable_uploads WHERE owner=? AND fileId IS NULL').get(ctx.owner)!;
      if(Number(own.count)>=pendingLimit||Number(usage.count)>=totalLimit||Number(usage.bytes)+Number(size)>reservedBytes||!this.storage.hasSpace(ctx.owner,size as number))
        reject(429,'Pending upload or workspace storage limit reached.');
      this.db.prepare('INSERT INTO resumable_uploads(owner,id,binding,scope,name,size,digest,target,expires) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(ctx.owner,id,ctx.binding,ctx.scope,name as string,size as number,digest as string|null,target as string|null,Date.now()+pendingLifetime);
      return this.describe(this.require(ctx,id));
    });
  }
  status(ctx:Context,id:string){return this.describe(this.require(ctx,id))}
  expected(ctx:Context,id:string,offset:number){
    const row=this.require(ctx,id);
    if(row.fileId)reject(409,'Upload is already complete.');
    if(!Number.isSafeInteger(offset)||offset<0||offset>=row.size||offset%chunkBytes!==0||offset>row.received)reject(409,'Use the confirmed upload offset.');
    return Math.min(chunkBytes,row.size-offset);
  }
  append(ctx:Context,id:string,offset:number,bytes:Buffer){
    return this.storage.transaction(()=>{
      const length=this.expected(ctx,id,offset),row=this.require(ctx,id);
      if(bytes.length!==length)reject(400,'Invalid chunk length.');
      if(offset<row.received){
        const old=this.db.prepare('SELECT bytes FROM upload_chunks WHERE owner=? AND id=? AND offset=?').get(ctx.owner,id,offset);
        if(!old||!Buffer.from(old.bytes as Uint8Array).equals(bytes))reject(409,'Previously confirmed chunk differs.');
        return this.describe(row);
      }
      this.db.prepare('INSERT INTO upload_chunks VALUES(?,?,?,?)').run(ctx.owner,id,offset,bytes);
      this.db.prepare('UPDATE resumable_uploads SET received=?,expires=? WHERE owner=? AND id=?').run(offset+length,Date.now()+pendingLifetime,ctx.owner,id);
      return this.describe(this.require(ctx,id));
    });
  }
  finish(ctx:Context,id:string){
    return this.storage.transaction(()=>{
      const row=this.require(ctx,id);
      if(row.fileId)return this.describe(row);
      if(row.received!==row.size)reject(409,'Upload is incomplete.');
      const target=row.target?ctx.target(row.target):undefined;
      if(row.target&&!target)reject(409,'PC destination is unavailable; upload retained.');
      // Keep just the assembled file and the current SQLite row in memory.
      const bytes = Buffer.alloc(row.size);
      const parts = this.db.prepare('SELECT offset,bytes FROM upload_chunks WHERE owner=? AND id=? ORDER BY offset').iterate(ctx.owner, id);
      let position = 0;
      for (const part of parts) {
        const chunk = part.bytes as Uint8Array;
        if (position === row.size || Number(part.offset) !== position ||
            chunk.length !== Math.min(chunkBytes, row.size - position))
          reject(409, 'Upload integrity check failed.');
        bytes.set(chunk, position);
        position += chunk.length;
      }
      if (position !== row.size) reject(409, 'Upload integrity check failed.');
      if(row.digest&&sha(bytes)!==row.digest)reject(409,'File checksum did not match. Discard and start again.');
      const mime=fileMime(row.name,bytes);
      const requestHash=createHash('sha256').update(JSON.stringify([row.name,target?.source??null,target?.identity??null])).update(bytes).digest('hex');
      const receipt=this.storage.uploadReceipt(ctx.owner,id);
      if(receipt&&receipt.requestHash!==requestHash)reject(409,'Upload ID was already used for a different file.');
      if(!receipt&&!this.storage.hasSpace(ctx.owner,row.size))reject(429,'Workspace storage is full; upload retained.');
      const info=receipt?this.storage.fileInfo(receipt.fileId as string):this.storage.insertFile(token(),ctx.owner,{name:row.name,folder:target?.folder??'Added files',mime,bytes});
      if(!info)reject(409,'Completed file unavailable.');
      if(!receipt){
        if(target)this.storage.queueWrite(info!.id,target);
        this.storage.recordUpload(ctx.owner,id,info!.id,requestHash);
      }
      this.db.prepare('DELETE FROM upload_chunks WHERE owner=? AND id=?').run(ctx.owner,id);
      this.db.prepare('UPDATE resumable_uploads SET fileId=?,expires=? WHERE owner=? AND id=?').run(info!.id,Date.now()+receiptLifetime,ctx.owner,id);
      return this.describe(this.require(ctx,id));
    });
  }
  cancel(ctx:Context,id:string){
    const row=this.require(ctx,id);
    if(row.fileId)reject(409,'Upload is already complete. The saved file was not removed.');
    this.db.prepare('DELETE FROM resumable_uploads WHERE owner=? AND id=?').run(ctx.owner,id);
    return {};
  }
}
