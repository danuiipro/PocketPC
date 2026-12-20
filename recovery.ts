import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRecoveryBackup, restoreRecoveryBackup, recoveryEnvironment } from './workspace-recovery.ts';

async function secret(prompt:string) {
  if(!stdin.isTTY||!stdout.isTTY)throw Error('Run recovery in a private interactive terminal; passphrases are never accepted through arguments or environment variables.');
  const muted=new Writable({write(_chunk,_encoding,callback){callback();}});
  const rl=createInterface({input:stdin,output:muted,terminal:true});
  const controller=new AbortController();
  rl.once('SIGINT',()=>controller.abort());
  rl.once('close',()=>controller.abort());
  stdout.write(prompt);
  try{return await rl.question('',{signal:controller.signal});}
  finally{rl.close();stdout.write('\n');}
}
async function menu(){
  if(!stdin.isTTY||!stdout.isTTY)return [];
  const rl=createInterface({input:stdin,output:stdout});
  try{
    console.log('PocketPC recovery\n1. Create encrypted backup\n2. Restore to a new profile\n3. Enroll authenticator for recovered profile\n4. Open recovered profile (PC only)\n0. Exit');
    const choice=(await rl.question('Choose an option: ')).trim();
    const ask=async(label:string)=>(await rl.question(label)).trim().replace(/^"(.*)"$/,'$1');
    if(choice==='1'){
      const target=await ask('New backup file path: '),source=await ask('Source state.sqlite (Enter for this workspace): ');
      return target?['backup',target,...(source?[source]:[])]:[];
    }
    if(choice==='2'){
      const source=await ask('Backup file path: '),target=await ask('New recovery directory: ');
      return source&&target?['restore',source,target]:[];
    }
    if(choice==='3'||choice==='4'){
      const profile=await ask('Recovered profile directory: ');
      return profile?[choice==='3'?'auth':'open',profile]:[];
    }
    return [];
  }finally{rl.close();}
}
async function main(){
  const [action,...args]=process.argv.length>2?process.argv.slice(2):await menu();
  if(action==='backup'&&(args.length===1||args.length===2)){
    const pass=await secret('New backup passphrase (hidden): ');
    if(pass!==await secret('Repeat backup passphrase (hidden): '))throw Error('Passphrases did not match.');
    const source=args[1]??process.env.POCKETPC_DB??fileURLToPath(new URL('./.pocketpc/state.sqlite',import.meta.url));
    const result=await createRecoveryBackup(source,args[0],pass);
    console.log('Created encrypted recovery archive: '+result.files+' workspace files, '+result.vaultFiles+' locked vault files.');
    console.log('Keep the backup and vault passphrases separately. Test restoration to a new profile.');
  }else if(action==='restore'&&args.length===2){
    const result=await restoreRecoveryBackup(args[0],args[1],await secret('Backup passphrase (hidden): '));
    console.log('Recovered '+result.files+' workspace files and '+result.vaultFiles+' locked vault files in a NEW PC-only profile.');
    console.log('The new workspace key is in its config.json. Use recovery open, or enroll a new authenticator first with recovery auth.');
    console.log('Original folders, credentials, and shares were not restored. The original vault passphrase is still required.');
  }else if(['open','auth'].includes(action)&&args.length===1){
    const env=await recoveryEnvironment(args[0]);
    const script=action==='open'?'server.ts':'auth-setup.ts';
    const child=spawn(process.execPath,[fileURLToPath(new URL('./'+script,import.meta.url))],
      {env,stdio:'inherit',cwd:fileURLToPath(new URL('./',import.meta.url))});
    process.exitCode=await new Promise<number>((ok,fail)=>{child.once('error',fail);child.once('exit',code=>ok(code??1));});
  }else{
    console.log('PC recovery (stop the host before backup):\n  npm.cmd run recovery -- backup "archive.ppcrecovery" ["state.sqlite"]\n  npm.cmd run recovery -- restore "archive.ppcrecovery" "new-profile-directory"\n  npm.cmd run recovery -- auth "new-profile-directory"\n  npm.cmd run recovery -- open "new-profile-directory"');
    if(action)process.exitCode=1;
  }
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Recovery failed. Original data was not changed.');process.exitCode=1;});
