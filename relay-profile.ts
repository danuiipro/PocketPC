import { lstat,readFile,realpath,open,rename,unlink } from 'node:fs/promises';
import { dirname,join,resolve,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes,X509Certificate } from 'node:crypto';
import { validHostId,validRelaySecret } from './rendezvous.ts';
import { relayEndpoint } from './relay-network.ts';

export type ActiveRelayProfile={version:1;enabled:true;endpoint:string;hostId:string;hostKey:string;privateNetwork:boolean;certificatePem:string};
export type RelayProfile=ActiveRelayProfile|{version:1;enabled:false};
const maxProfileBytes=96*1024;
const relayFields=['POCKETPC_RELAY_ENDPOINT','POCKETPC_RELAY_HOST_ID','POCKETPC_RELAY_HOST_KEY','POCKETPC_RELAY_CERT','POCKETPC_RELAY_PRIVATE_NETWORK'];
export const relayEnvironmentPresent=(env:NodeJS.ProcessEnv)=>relayFields.some(name=>env[name]!==undefined);
export function relayProfilePath(env:NodeJS.ProcessEnv=process.env){
  const config=env.POCKETPC_CONFIG??fileURLToPath(new URL('./.pocketpc/config.json',import.meta.url));
  return join(dirname(resolve(config)),'relay-profile.json');
}
const normalize=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
function exactFields(value:object,fields:string[]){return Object.keys(value).sort().join(',')===[...fields].sort().join(',');}
export function parseRelayProfile(value:unknown):RelayProfile{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid relay profile.');
  const profile=value as Record<string,unknown>;
  if(profile.version!==1)throw Error('Unsupported relay profile version.');
  if(profile.enabled===false){if(!exactFields(profile,['version','enabled']))throw Error('Invalid disabled relay profile.');return {version:1,enabled:false};}
  if(profile.enabled!==true||!exactFields(profile,['version','enabled','endpoint','hostId','hostKey','privateNetwork','certificatePem'])||typeof profile.endpoint!=='string'||!validHostId(profile.hostId)||!validRelaySecret(profile.hostKey)||typeof profile.privateNetwork!=='boolean'||typeof profile.certificatePem!=='string'||Buffer.byteLength(profile.certificatePem)>64*1024)throw Error('Invalid relay profile.');
  const endpoint=relayEndpoint(profile.endpoint,profile.privateNetwork);
  if(endpoint.protocol!=='https:')throw Error('Saved relay profiles require trusted HTTPS.');
  const pattern=/-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const matches=profile.certificatePem.match(pattern);
  if(!matches?.length||profile.certificatePem.replace(pattern,'').trim())throw Error('Relay profile must contain public certificate PEM only.');
  const certificates=matches.map(pem=>new X509Certificate(pem));
  if(!certificates[0].checkIP(endpoint.hostname))throw Error('Relay certificate does not match the configured IP.');
  return {version:1,enabled:true,endpoint:profile.endpoint,hostId:profile.hostId,hostKey:profile.hostKey,privateNetwork:profile.privateNetwork,certificatePem:profile.certificatePem};
}
export function validateRelayProfile(profile:RelayProfile,now=Date.now()){
  const parsed=parseRelayProfile(profile);
  if(parsed.enabled){const cert=new X509Certificate(parsed.certificatePem);if(now<Date.parse(cert.validFrom)||now>=Date.parse(cert.validTo))throw Error('Relay certificate is not currently valid.');}
  return parsed;
}
export async function relayProfileFromEnvironment(env:NodeJS.ProcessEnv):Promise<ActiveRelayProfile>{
  const endpoint=env.POCKETPC_RELAY_ENDPOINT,hostId=env.POCKETPC_RELAY_HOST_ID,hostKey=env.POCKETPC_RELAY_HOST_KEY,certificate=env.POCKETPC_RELAY_CERT,flag=env.POCKETPC_RELAY_PRIVATE_NETWORK;
  if(!endpoint||!hostId||!hostKey||!certificate||!isAbsolute(certificate)||(flag!==undefined&&flag!=='0'&&flag!=='1'))throw Error('Set the complete explicit relay sender environment before exporting a profile.');
  const info=await ordinaryPath(certificate,'file');if(info.size>64*1024)throw Error('Relay certificate exceeds size limit.');
  const profile=validateRelayProfile({version:1,enabled:true,endpoint,hostId,hostKey,privateNetwork:flag==='1',certificatePem:await readFile(certificate,'utf8')});
  if(!profile.enabled)throw Error('Invalid sender profile.');return profile;
}
async function ordinaryPath(path:string,kind:'file'|'directory'){
  if(!isAbsolute(path))throw Error('Choose an absolute relay profile path.');
  const info=await lstat(path);
  if(info.isSymbolicLink()||(kind==='file'?!info.isFile():!info.isDirectory())||normalize(await realpath(path))!==normalize(resolve(path)))throw Error('Choose an ordinary relay profile path without linked ancestors.');
  return info;
}
export async function readRelayProfile(path:string):Promise<RelayProfile|undefined>{
  let info;
  try{info=await ordinaryPath(path,'file');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  if(info.size>maxProfileBytes)throw Error('Relay profile exceeds size limit.');
  const bytes=await readFile(path);if(bytes.length>maxProfileBytes)throw Error('Relay profile exceeds size limit.');
  let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{throw Error('Invalid relay profile JSON.');}
  return parseRelayProfile(value);
}
export async function saveRelayProfile(path:string,profile:RelayProfile,createOnly=false){
  const checked=validateRelayProfile(profile);
  await ordinaryPath(dirname(path),'directory');
  // Refuse to overwrite unrelated or corrupt files at this dedicated path.
  const existing=await readRelayProfile(path);if(createOnly&&existing)throw Error('Export destination already exists.');
  const contents=JSON.stringify(checked,null,2)+'\n';
  // Exclusive creation works on ordinary Windows volumes and avoids a hard
  // link requirement. A failed/incomplete export is rejected on import.
  if(createOnly){const output=await open(path,'wx',0o600);try{await output.writeFile(contents);await output.sync();}finally{await output.close();}return;}
  const temporary=path+'.'+randomBytes(8).toString('hex')+'.tmp';
  const handle=await open(temporary,'wx',0o600);
  try{try{await handle.writeFile(contents);await handle.sync();}finally{await handle.close();}await rename(temporary,path);}
  finally{await unlink(temporary).catch(()=>{});}
}
