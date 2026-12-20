import { readFile,writeFile,lstat } from 'node:fs/promises';
import { basename,dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileRecord } from './package-integrity.mjs';

const receiptName='BUILD-INFO.json',sumsName='SHA256SUMS.txt';
const windowsPattern=/^PocketPC-Windows-(?:Portable-)?\d+\.\d+\.\d+-[a-f0-9]{6}\.zip$/;
function checkNames(platform,names,version){
  if(new Set(names.map(name=>name.toLowerCase())).size!==names.length)throw Error('Duplicate artifact filenames.');
  if(platform==='windows'){
    const zips=names.filter(name=>windowsPattern.test(name)&&name.includes('-'+version+'-'));
    const installer='PocketPC-Setup-'+version+'.exe';
    if(zips.length!==2||zips.filter(name=>name.startsWith('PocketPC-Windows-Portable-')).length!==1||
      !(names.length===2||(names.length===3&&names.includes(installer))))
      throw Error('Expected one source ZIP, one portable ZIP and an optional legacy-compatible installer EXE.');
  }else if(platform==='android'){
    if(names.length!==1||names[0]!=='PocketPC-Android-debug.apk')throw Error('Expected the verified Android debug APK.');
  }else throw Error('Unknown receipt platform.');
}
function validateIdentity(identity){
  if(!/^\d+\.\d+\.\d+$/.test(identity.packageVersion)||!(/^[a-f0-9]{40}$/.test(identity.sourceCommit??'')||identity.sourceCommit===null)||
     !(/^\d+$/.test(identity.workflowRun??'')||identity.workflowRun===null)||
     !(/^\d+$/.test(identity.workflowAttempt??'')||identity.workflowAttempt===null))
    throw Error('Invalid build identity.');
}
function sums(artifacts){return artifacts.map(item=>item.sha256+'  '+item.path+'\n').join('');}
async function checkedRecord(root,name){
  const before=await lstat(join(root,name));
  const record=await fileRecord(root,name);
  const after=await lstat(join(root,name));
  if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ino!==after.ino||record.size!==after.size||record.size<1)
    throw Error('Artifact changed during hashing.');
  return record;
}
export async function createReleaseReceipt(platform,outputDirectory,artifacts,identity){
  const root=resolve(outputDirectory);
  validateIdentity(identity);
  const files=artifacts.map(path=>resolve(path));
  const key=path=>process.platform==='win32'?path.toLowerCase():path;
  if(files.some(path=>key(dirname(path))!==key(root)))throw Error('Artifacts must be in the receipt directory.');
  const names=files.map(path=>basename(path)).sort();checkNames(platform,names,identity.packageVersion);
  if(platform==='windows'&&names.length!==3)throw Error('New Windows receipts require the installer EXE.');
  const records=[];
  for(const name of names)records.push(await checkedRecord(root,name));
  const receipt={format:1,platform,packageVersion:identity.packageVersion,sourceCommit:identity.sourceCommit,
    workflowRun:identity.workflowRun,workflowAttempt:identity.workflowAttempt,artifacts:records};
  await writeFile(join(root,receiptName),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
  await writeFile(join(root,sumsName),sums(records),{flag:'wx'});
  return receipt;
}
export async function verifyReleaseReceipt(directory,expectedIdentity){
  if(expectedIdentity!==undefined)validateIdentity(expectedIdentity);
  const root=resolve(directory),info=await lstat(join(root,receiptName));
  if(!info.isFile()||info.isSymbolicLink()||info.size>65536)throw Error('Invalid build receipt.');
  const receipt=JSON.parse(await readFile(join(root,receiptName),'utf8'));
  if(receipt?.format!==1||!Array.isArray(receipt.artifacts)||receipt.artifacts.length>3)throw Error('Invalid build receipt.');
  validateIdentity(receipt);
  if(expectedIdentity!==undefined){
    for(const field of ['packageVersion','sourceCommit','workflowRun','workflowAttempt'])
      if(receipt[field]!==expectedIdentity[field])throw Error('Build identity does not match expected '+field+'.');
  }
  if(receipt.artifacts.some(row=>!row||typeof row.path!=='string'||!Number.isSafeInteger(row.size)||row.size<1||!(/^[a-f0-9]{64}$/.test(row.sha256))))throw Error('Invalid artifact receipt.');
  const names=receipt.artifacts.map(row=>row.path);checkNames(receipt.platform,names,receipt.packageVersion);
  for(const expected of receipt.artifacts){
    const actual=await checkedRecord(root,expected.path);
    if(actual.size!==expected.size||actual.sha256!==expected.sha256)throw Error('Artifact checksum mismatch: '+expected.path);
  }
  const checksumFile=await lstat(join(root,sumsName));
  if(!checksumFile.isFile()||checksumFile.isSymbolicLink()||checksumFile.size>65536||await readFile(join(root,sumsName),'utf8')!==sums(receipt.artifacts))throw Error('Checksum list does not match the receipt.');
  return receipt;
}
async function main(){
  const [action,...args]=process.argv.slice(2);
  if(action==='write'&&args.length>=3){
    const [platform,directory,...files]=args;
    const version=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
    const identity={packageVersion:version,sourceCommit:process.env.GITHUB_SHA??null,
      workflowRun:process.env.GITHUB_RUN_ID??null,workflowAttempt:process.env.GITHUB_RUN_ATTEMPT??null};
    if(process.env.GITHUB_ACTIONS==='true'&&(!identity.sourceCommit||!identity.workflowRun||!identity.workflowAttempt))throw Error('CI build identity is incomplete.');
    await createReleaseReceipt(platform,directory,files,identity);
    await verifyReleaseReceipt(directory,identity);
    console.log('Build receipt and checksums verified against CI identity.');
  }else if(action==='verify'&&(args.length===1||args.length===9)){
    const [directory,...flags]=args;
    let expected;
    if(flags.length){
      const names=['--version','--commit','--run','--attempt'];
      if(names.some((flag,index)=>flags[index*2]!==flag))throw Error('Expected --version VERSION --commit SHA --run ID --attempt NUMBER.');
      expected={packageVersion:flags[1],sourceCommit:flags[3],workflowRun:flags[5],workflowAttempt:flags[7]};
    }
    const result=await verifyReleaseReceipt(directory,expected);
    console.log('Verified '+result.platform+' artifacts against receipt; source commit: '+(result.sourceCommit??'not supplied'));
    console.log(expected?'Expected CI identity matched.':'Receipt identity was not independently checked. Supply expected CI identity for Alpha.');
    console.log('Checksums are not publisher signatures. Obtain the receipt from a trusted workflow.');
  }else throw Error('Usage: release-receipt.mjs write PLATFORM DIRECTORY FILE... | verify DIRECTORY [--version VERSION --commit SHA --run ID --attempt NUMBER]');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
