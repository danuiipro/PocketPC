import { qrcode } from './qrcode-generator.js';

// Receiver QR carries only the short-lived pairing code, never the receiver
// session credential or owner token. Fragments are not sent in HTTP requests.
export function receiverPairUrl(origin,code){
  const base=new URL(origin);
  if(!['http:','https:'].includes(base.protocol)||base.origin!==origin||!/^\d{6}$/.test(code))throw Error('Invalid receiver pairing information.');
  return base.origin+'/?page=drop#receiver='+code;
}
export function receiverCodeFromUrl(raw,origin){
  if(typeof raw!=='string'||raw.length>2048)return null;
  try{
    const url=new URL(raw);
    if(url.origin!==origin||!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search!=='?page=drop')return null;
    return /^#receiver=(\d{6})$/.exec(url.hash)?.[1]??null;
  }catch{return null;}
}
// The vendored MIT encoder is pinned; render only numeric geometry, not raw
// URL text in SVG attributes. Four quiet-zone modules on every edge.
export function qrSvg(value){
  if(typeof value!=='string'||!value.length||value.length>512||!/^https?:\/\/[\x21-\x7e]+$/.test(value))throw Error('Invalid QR address.');
  const qr=qrcode(0,'M');qr.addData(value,'Byte');qr.make();
  const count=qr.getModuleCount(),side=count+8;
  let path='';
  for(let y=0;y<count;y++)for(let x=0;x<count;x++)if(qr.isDark(y,x))path+='M'+(x+4)+' '+(y+4)+'h1v1h-1z';
  return '<svg class="qr-symbol" viewBox="0 0 '+side+' '+side+'" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" shape-rendering="crispEdges"><rect width="'+side+'" height="'+side+'" fill="#fff"/><path d="'+path+'" fill="#000"/></svg>';
}
