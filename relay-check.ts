import { readFile } from 'node:fs/promises';
import { isAbsolute,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { rendezvousClient } from './rendezvous-client.ts';
import { relayEndpoint } from './relay-network.ts';
import { readRelayProfile,relayProfilePath,relayEnvironmentPresent,validateRelayProfile } from './relay-profile.ts';

type Role='sender'|'recipient';
export async function inspectRelayReadiness(env:NodeJS.ProcessEnv,role:Role='sender',savedPath?:string){
  if(role!=='sender'&&role!=='recipient')throw Error('Choose sender or recipient readiness.');
  let endpoint:string,privateNetwork:boolean,trust:Buffer;
  if(!relayEnvironmentPresent(env)&&savedPath){
    const saved=await readRelayProfile(savedPath);if(!saved?.enabled)throw Error('No enabled saved relay profile.');
    validateRelayProfile(saved);endpoint=saved.endpoint;privateNetwork=saved.privateNetwork;trust=Buffer.from(saved.certificatePem);
  }else{
    const configured=env.POCKETPC_RELAY_ENDPOINT,certificate=env.POCKETPC_RELAY_CERT,flag=env.POCKETPC_RELAY_PRIVATE_NETWORK;
    if(!configured||!certificate||!isAbsolute(certificate)||(flag!==undefined&&flag!=='0'&&flag!=='1'))throw Error('Configure an explicit relay endpoint, absolute trusted certificate path and optional private-network flag.');
    endpoint=configured;privateNetwork=flag==='1';trust=await readFile(certificate);
  }
  const url=relayEndpoint(endpoint,privateNetwork);
  if(url.protocol!=='https:')throw Error('Relay readiness requires trusted HTTPS.');
  const client=rendezvousClient(endpoint,{certificate:trust,privateNetwork});
  const start=performance.now(),checked=await client.readiness();
  return {endpoint,privateNetwork,role,approved:checked[role],sender:checked.sender,recipient:checked.recipient,roundTripMs:Math.round(performance.now()-start)};
}
async function main(){
  const args=process.argv.slice(2);
  if(args.length>1||(args.length===1&&!['--sender','--recipient'].includes(args[0])))throw Error('Use npm run relay:check -- --sender or --recipient.');
  const checked=await inspectRelayReadiness(process.env,args[0]==='--recipient'?'recipient':'sender',relayProfilePath());
  console.log('Relay address: '+checked.endpoint);
  console.log('Network mode: '+(checked.privateNetwork?'authorized private network':'local HTTPS'));
  console.log('Pinned HTTPS endpoint reachable ('+checked.roundTripMs+' ms).');
  console.log('Sender peer approved: '+(checked.sender?'yes':'no'));
  console.log('Recipient peer approved: '+(checked.recipient?'yes':'no'));
  console.log('Requested role: '+checked.role+' - '+(checked.approved?'approved':'not approved'));
  console.log('This check sends no host or workspace credentials and does not test another device or file delivery.');
  if(!checked.approved)process.exitCode=1;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error('Relay readiness failed: '+(error instanceof Error?error.message:'unreachable'));process.exitCode=1;});
