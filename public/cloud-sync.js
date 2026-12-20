import { cloudBackupKey, exportCloudLibrary, importLibrary, libraryIds } from './offline-store.js';

const MAX=100*1024*1024+40+8192;
const revisionOf=response=>{
  const value=response.headers.get('ETag');
  if(!/^"[a-f0-9]{64}"$/.test(value??''))throw Error('Cloud returned an invalid revision.');
  return value;
};
const transient=message=>Object.assign(Error(message),{retryable:true});
const all=(need,have)=>[...need].every(id=>have.has(id));
async function snapshot(response){
  const size=Number(response.headers.get('Content-Length'));
  if(!Number.isSafeInteger(size)||size<56||size>MAX||!response.body)throw Error('Cloud returned an invalid snapshot size.');
  const reader=response.body.getReader(),parts=[];let total=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;if(total>size||total>MAX)throw Error('Cloud snapshot exceeded its declared size.');
      parts.push(value);
    }
  }catch(error){await reader.cancel().catch(()=>{});throw error}
  if(total!==size)throw Error('Cloud snapshot was incomplete.');
  return new Blob(parts,{type:'application/octet-stream'});
}
export class CloudSync {
  constructor(origin,token){
    const url=new URL(origin);
    if(url.origin!==origin||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname))))
      throw Error('Cloud must use trusted HTTPS or local testing.');
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('Enter the generated cloud access key.');
    this.origin=origin;this.token=token;this.controller=new AbortController();
    this.revision=null;this.ids=new Set();this.credential=null;this.connected=false;this.role=null;
  }
  disconnect(){
    this.controller.abort();this.token='';this.credential=null;this.connected=false;this.ids.clear();
  }
  async request(method,headers={},body){
    if(this.controller.signal.aborted)throw Error('Cloud disconnected.');
    let response;
    try{
      response=await fetch(this.origin+'/v1/snapshot',{
        method,headers:{Authorization:'Bearer '+this.token,...headers},body,
        credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',
        signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(120_000)])
      });
    }catch(error){
      if(this.controller.signal.aborted)throw Error('Cloud disconnected.');
      throw transient('Cloud host is unreachable. Local copies are retained.');
    }
    if(response.status===401)throw Error('Cloud access key was rejected.');
    if(response.status===429||response.status>=500)throw transient('Cloud is busy. Try again shortly.');
    if([200,201,304,404].includes(response.status)){
      const role=response.headers.get('X-PocketPC-Cloud-Role');
      if(!['sync','read'].includes(role))throw Error('Cloud returned an invalid access role.');
      this.role=role;
    }
    return response;
  }
  async sync(db,localKey,stillActive,passphrase){
    const active=()=>stillActive()&&!this.controller.signal.aborted;
    let imported=0, conflict=false;
    for(let attempt=0;attempt<3;attempt++){
      if(!active())throw Error('Offline library locked.');
      const localIds=new Set(await libraryIds(db));
      const conditional=!conflict&&this.revision&&all(this.ids,localIds)?{'If-None-Match':this.revision}:{};
      const response=await this.request('GET',conditional);
      if(response.status===200){
        const revision=revisionOf(response),blob=await snapshot(response);
        if(!this.credential){
          if(typeof passphrase!=='string')throw Error('Reconnect with the cloud passphrase.');
          this.credential=await cloudBackupKey(passphrase,blob);
        }else if(typeof passphrase==='string'){
          // During the first connection a simultaneous first publisher may set another salt.
          this.credential=await cloudBackupKey(passphrase,blob);
        }
        const result=await importLibrary(db,blob,this.credential,localKey,active);
        this.revision=revision;this.ids=new Set(result.ids);imported+=result.added;
      }else if(response.status===304){
        if(!this.revision)throw Error('Cloud returned an unexpected revision.');
      }else if(response.status===404){
        if(this.role==='read')throw Error('Cloud library has not been published yet. Use an authorized sync device first.');
        if(this.revision)throw Error('Cloud snapshot disappeared. Reconnect only after checking the host.');
        if(!this.credential){
          if(typeof passphrase!=='string')throw Error('Reconnect with the cloud passphrase.');
          this.credential=await cloudBackupKey(passphrase);
        }
        this.ids.clear();
      }else throw Error('Cloud download rejected ('+response.status+').');
      if(!active())throw Error('Offline library locked.');
      const current=new Set(await libraryIds(db));
      if(this.role==='read'){
        this.connected=true;return {imported,published:false,readOnly:true};
      }
      if(this.revision&&all(current,this.ids)&&all(this.ids,current)){
        this.connected=true;return {imported,published:false};
      }
      // Do not drop a remotely present version even if a second tab removed it locally.
      if(!all(this.ids,current)){conflict=true;continue}
      const backup=await exportCloudLibrary(db,localKey,this.credential,active);
      if(!all(this.ids,new Set(backup.ids))){conflict=true;continue}
      if(!active())throw Error('Offline library locked.');
      const put=await this.request('PUT',{'Content-Type':'application/octet-stream',
        ...(this.revision?{'If-Match':this.revision}:{'If-None-Match':'*'})},backup.blob);
      if(put.status===412){conflict=true;continue}
      if(put.status!==201)throw Error('Cloud rejected the encrypted snapshot ('+put.status+').');
      this.revision=revisionOf(put);this.ids=new Set(backup.ids);
      this.connected=true;return {imported,published:true};
    }
    throw transient('Cloud changed while syncing. Retry shortly; your local copies are safe.');
  }
}
