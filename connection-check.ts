import { readConfig, configPath } from './config.ts';
import { fileURLToPath } from 'node:url';
import { inspectWorkspaceHealth, printWorkspaceHealth } from './workspace-health.ts';
import { networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { authPath } from './auth.ts';
import { probeConnection } from './connection-probe.ts';
import { approvedPeers, connectionProfile, isOverlayIpv4, isPrivateIpv4, validateCertificate } from './network-policy.ts';

const args=process.argv.slice(2);
if(args.length>1||(args.length===1&&!['--probe','--doctor'].includes(args[0])))throw Error('Use npm run connection [-- --probe|--doctor].');
const health=async()=>{
  const report=await inspectWorkspaceHealth({config:configPath(),database:process.env.POCKETPC_DB??fileURLToPath(new URL('./.pocketpc/state.sqlite',import.meta.url)),authDatabase:authPath(),packageRoot:fileURLToPath(new URL('./',import.meta.url))});
  printWorkspaceHealth(report);
  if(report.needsAttention)process.exitCode=1;
};
if(args[0]==='--doctor'){await health();}
else {

if(!args.length)await health();
const config=readConfig();
if(!config)throw new Error('Run npm run setup first.');
const host=(process.env.POCKETPC_HOST??config.host)||'127.0.0.1';
const port=Number(process.env.PORT||config.port);
const certPath=process.env.POCKETPC_TLS_CERT??config.tlsCert;
const keyPath=process.env.POCKETPC_TLS_KEY??config.tlsKey;
const name=process.env.POCKETPC_TLS_NAME??config.tlsName;
const remote=isOverlayIpv4(host);
const auth=existsSync(authPath());
const peers=approvedPeers(process.env.POCKETPC_APPROVED_PEERS!==undefined?process.env.POCKETPC_APPROVED_PEERS.split(',').map(v=>v.trim()).filter(Boolean):config.approvedPeers??[]);
const enabled=process.env.POCKETPC_PRIVATE_NETWORK!==undefined?process.env.POCKETPC_PRIVATE_NETWORK==='1':Boolean(config.privateNetwork);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid port.');
if(host!=='127.0.0.1'&&!isPrivateIpv4(host)&&!remote)throw new Error('The configured bind address is not an allowed private address.');
if(name&&!certPath)throw new Error('A TLS endpoint name requires a certificate.');
if(Boolean(certPath)!==Boolean(keyPath))throw new Error('Configure both certificate and private key.');
if(remote&&(!enabled||!auth||!certPath||!peers.length))throw new Error('Private remote profile is incomplete. Use npm run network.');
if(auth&&host!=='127.0.0.1'&&!certPath)throw new Error('Authenticator network access requires trusted HTTPS.');
const certificate=certPath&&keyPath?validateCertificate(await readFile(certPath),await readFile(keyPath),name||host):undefined;
const present=Object.values(networkInterfaces()).flatMap(v=>v??[]).some(v=>v.family==='IPv4'&&v.address===host);
const profile=connectionProfile(host,port,Boolean(certificate),name,auth,remote,peers,certificate?.expires??null);
console.log('Connection mode: '+profile.mode);
console.log('Workspace address: '+profile.endpoint);
console.log('Local interface: '+(present?'available':'not currently available'));
console.log('TLS: '+(profile.encrypted?'certificate matches endpoint':'not encrypted; test files only'));
if(profile.certificateExpires){
  console.log('Certificate expires: '+new Date(profile.certificateExpires).toISOString());
  if(profile.certificateExpires-Date.now()<14*24*60*60_000)console.log('Certificate expires within 14 days. Renew the trusted certificate before travelling.');
}
console.log('Authenticator: '+(auth?'configured':'not configured'));
if(remote)console.log('Approved peers: '+peers.length);
if(!present){
  console.log('Connect the configured network interface or deliberately update the saved profile. PocketPC does not select another adapter automatically.');
  process.exitCode=1;
}
if(args[0]==='--probe'&&present){
  try{
    const ca=process.env.POCKETPC_PROBE_CA?await readFile(process.env.POCKETPC_PROBE_CA):undefined;
    const checked=await probeConnection(profile.endpoint,ca);
    if(checked.mode!==profile.mode||checked.authRequired!==profile.authRequired)throw Error('The running endpoint does not match this configuration.');
    console.log('Live endpoint check: reachable ('+checked.roundTripMs+' ms), '+(checked.passkeys?'passkeys available':'passkeys unavailable'));
    console.log('Open '+profile.endpoint+'/connect on your phone to check that device directly.');
  }catch(error){console.error('Live endpoint check failed: '+(error instanceof Error?error.message:'unreachable'));process.exitCode=1}
}else console.log('This is a local configuration check. Use npm run connection -- --probe to test the running endpoint.');
console.log('A local check cannot prove phone reachability, phone certificate trust, or remote network permissions.');


}
