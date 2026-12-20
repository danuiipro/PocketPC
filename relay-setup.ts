import { createInterface } from 'node:readline/promises';
import { stdin,stdout } from 'node:process';
import { existsSync } from 'node:fs';
import { resolve,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authPath } from './auth.ts';
import { relayProfilePath,readRelayProfile,saveRelayProfile,validateRelayProfile,relayProfileFromEnvironment } from './relay-profile.ts';
import { inspectRelayReadiness } from './relay-check.ts';

export async function relayProfileMenu(ask:(prompt:string)=>Promise<string>,path:string,authEnabled:boolean){
  const existing=await readRelayProfile(path);
  console.log('Saved relay: '+(existing?.enabled?'enabled ('+existing.endpoint+')':'disabled'));
  console.log('1. Import an approved sender profile\n2. Disable saved relay\n3. Check saved relay connectivity\n0. Cancel');
  const choice=(await ask('Choose relay option: ')).trim();
  if(choice==='0'||choice==='')return;
  if(choice==='3'){
    if(!existing?.enabled)throw Error('No enabled relay profile.');
    const report=await inspectRelayReadiness({},'sender',path);
    console.log('Trusted relay reachable: '+report.endpoint+'; sender approved: '+(report.approved?'yes':'no'));
    if(!report.approved)throw Error('This device is not an approved relay sender.');return;
  }
  if(choice==='2'){
    if(!existing?.enabled){console.log('Saved relay already disabled.');return;}
    if((await ask('Disable saved relay on next start? Type DISABLE to confirm: ')).trim()!=='DISABLE'){console.log('Cancelled.');return;}
    await saveRelayProfile(path,{version:1,enabled:false});
    console.log('Saved relay disabled. Stop and restart PocketPC to end the running relay bridge. This does not delete workspace files or revoke independent copies.');return;
  }
  if(choice!=='1')throw Error('Invalid relay option.');
  if(!authEnabled)throw Error('Enable PocketPC authenticator mode before importing a sender profile.');
  const source=(await ask('Absolute path to trusted sender profile JSON: ')).trim().replace(/^"(.*)"$/,'$1');
  const imported=await readRelayProfile(source);
  if(!imported?.enabled)throw Error('Choose an enabled sender profile provided by the relay operator.');
  const checked=validateRelayProfile(imported);
  if(!checked.enabled)throw Error('Invalid sender profile.');
  console.log('Relay endpoint: '+checked.endpoint+' ('+(checked.privateNetwork?'authorized private network':'local HTTPS')+')');
  console.log('Confirm that you own or are authorized to use this relay and received its certificate and credential through a trusted channel.');
  if((await ask('Save this sender profile? Type SAVE to confirm: ')).trim()!=='SAVE'){console.log('Cancelled.');return;}
  await saveRelayProfile(path,checked);
  console.log('Saved. Restart PocketPC and check relay connectivity. Keep the imported profile private.');
}
async function main(){
  const args=process.argv.slice(2);
  if(args.length>1||(args.length===1&&args[0]!=='--export'))throw Error('Use npm run relay:setup or npm run relay:setup -- --export.');
  const rl=createInterface({input:stdin,output:stdout});
  try{
    if(args[0]==='--export'){
      const profile=await relayProfileFromEnvironment(process.env);
      console.log('Export sender profile for '+profile.endpoint+'. This file contains a private relay credential. Keep it out of Git and share it only with the authorized sender.');
      const output=(await rl.question('Absolute new .ppcrelay.json output path: ')).trim().replace(/^"(.*)"$/,'$1');
      if(!isAbsolute(output)||!output.endsWith('.ppcrelay.json'))throw Error('Choose a new absolute .ppcrelay.json file.');
      if(await readRelayProfile(output))throw Error('Export destination already exists.');
      if((await rl.question('Type EXPORT to save: ')).trim()!=='EXPORT'){console.log('Cancelled.');return;}
      await saveRelayProfile(output,profile,true);console.log('Sender profile exported. Keep it private.');
    }else await relayProfileMenu(prompt=>rl.question(prompt),relayProfilePath(),existsSync(authPath()));
  }finally{rl.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error instanceof Error?error.message:'Relay setup failed.');process.exitCode=1;});
