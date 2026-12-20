export const snapshotLimit=100*1024*1024+40+8192;
export function cloudOrigin(value:string){
  let url:URL;
  try{url=new URL(value)}catch{throw Error('Enter a valid cloud origin.')}
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||
    (url.protocol!=='https:'&&!(url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname))))
    throw Error('Cloud origins require HTTPS (HTTP is allowed only on localhost for development).');
  if(url.hostname.includes('*')||url.hostname.includes('%'))throw Error('Invalid cloud origin.');
  return url.origin;
}
export function validCloudToken(value:unknown):value is string{
  return typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
}
export function cloudPage(body:Buffer,origin:string,standalone:boolean){
  // Only canonical configured origins reach this HTML attribute.
  const safe=origin.replace(/[&"<>]/g,c=>({'&':'&amp;','"':'&quot;','<':'&lt;','>':'&gt;'}[c]!));
  return Buffer.from(body.toString('utf8').replace('name="pocketpc-cloud-origin" content=""','name="pocketpc-cloud-origin" content="'+safe+'"')
    .replace('name="pocketpc-cloud-mode" content="pc"','name="pocketpc-cloud-mode" content="'+(standalone?'cloud':'pc')+'"'));
}
export function snapshotShape(bytes:Buffer){
  if(bytes.length<56||bytes.length>snapshotLimit||bytes.subarray(0,8).toString()!=='PPCOFF01')return false;
  const manifest=bytes.readUInt32BE(36);
  return manifest>=16&&manifest<=8192&&40+manifest<=bytes.length;
}
