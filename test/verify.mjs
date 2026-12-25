import { readdirSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const mode=process.argv[2]??'all';
if(!['all','backend','browser','syntax'].includes(mode))throw new Error('Unknown verification mode.');
// Never let a developer's real workspace paths or keys leak into test processes.
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('POCKETPC_') || ['POCKETPC_BROWSER','POCKETPC_OPENSSL'].includes(name)));
delete env.PORT;
// Windows hosted runners may expose an 8.3 alias (e.g. RUNNER~1) for TEMP.
// Use the canonical fixture location rather than weakening production path validation.
const fixtureBase = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_TEMP ? process.env.RUNNER_TEMP : tmpdir();
const canonicalTemp = realpathSync.native(fixtureBase);
for (const name of Object.keys(env)) if (['TEMP','TMP','TMPDIR'].includes(name.toUpperCase())) delete env[name];
for (const name of ['TEMP','TMP','TMPDIR']) env[name] = canonicalTemp;
console.log('Using canonical temporary directory for isolated tests.');
function run(args){
 const result=spawnSync(process.execPath,args,{cwd,env,stdio:'inherit',windowsHide:true});
 if(result.error)throw result.error;
 if(result.status!==0)process.exit(result.status??1);
}
const names=readdirSync(join(cwd,'test')).filter(name=>name.endsWith('.test.mjs')).sort();
if(mode==='all'||mode==='syntax'){
 const paths=[...readdirSync(cwd).filter(name=>name.endsWith('.ts')), ...readdirSync(join(cwd,'public')).filter(name=>name.endsWith('.js')).map(name=>'public/'+name),...readdirSync(join(cwd,'scripts')).filter(name=>name.endsWith('.mjs')).map(name=>'scripts/'+name),...names.map(name=>'test/'+name),'test/verify.mjs','test/fixtures.mjs'];
 for(const path of paths)run(['--check',path]);
 console.log('Syntax checks passed:',paths.length,'source files.');
}
if(mode==='all'){
 const browser=env.POCKETPC_BROWSER||(process.platform==='win32'?'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe':'');
 if(!browser || !existsSync(browser))throw new Error('Full verification requires Chromium: set POCKETPC_BROWSER to the executable path.');
 env.POCKETPC_BROWSER=browser;
 const candidates=[];
 if(env.POCKETPC_OPENSSL)candidates.push(env.POCKETPC_OPENSSL);
 else if(process.platform==='win32'){
   const found=spawnSync('where.exe',['openssl.exe'],{env,encoding:'utf8',windowsHide:true});
   if(found.status===0)candidates.push(...found.stdout.trim().split(/\r?\n/).filter(Boolean));
   for(const root of [env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean)){
     candidates.push(join(root,'Git','mingw64','bin','openssl.exe'),join(root,'Git','usr','bin','openssl.exe'),
       join(root,'OpenSSL-Win64','bin','openssl.exe'));
   }
   if(env.OPENSSL_ROOT_DIR)candidates.push(join(env.OPENSSL_ROOT_DIR,'bin','openssl.exe'));
 }else candidates.push('openssl');
 const openssl=candidates.find(candidate=>spawnSync(candidate,['version'],{env,stdio:'ignore',windowsHide:true}).status===0);
 if(!openssl)throw new Error('Full verification requires OpenSSL. Set POCKETPC_OPENSSL to an installed executable.');
 env.POCKETPC_OPENSSL=openssl;
}
if(mode==='all'||mode==='backend')run(['--test',...names.filter(name=>!name.endsWith('browser.test.mjs')).map(name=>'test/'+name)]);
if(mode==='all'||mode==='browser')run(['--test','--test-concurrency=1',...names.filter(name=>name.endsWith('browser.test.mjs')).map(name=>'test/'+name)]);
