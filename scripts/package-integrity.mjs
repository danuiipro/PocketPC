// PocketPC managed installer v1
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat,readFile,readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const manifestName='PACKAGE-MANIFEST.json';
export function safePackagePath(name){
  return typeof name==='string'&&name.length<=512&&name.split('/').every(part=>
    /^[A-Za-z0-9_@.()+,=-][A-Za-z0-9_@.()+,= -]*$/.test(part)&&part!=='.'&&part!=='..'&&
    !/[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
export async function regularFile(root,name){
  if(!safePackagePath(name))throw Error('Unsafe package path: '+name);
  let path=root;
  const rootInfo=await lstat(root);
  if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw Error('Expected ordinary package directory.');
  const parts=name.split('/');
  for(let i=0;i<parts.length;i++){
    path=join(path,parts[i]);const info=await lstat(path);
    if(info.isSymbolicLink()||(i===parts.length-1?!info.isFile():!info.isDirectory()))throw Error('Unexpected package entry: '+name);
  }
  return path;
}
export async function fileRecord(root,name){
  const path=await regularFile(root,name),hash=createHash('sha256');let size=0;
  for await(const chunk of createReadStream(path)){hash.update(chunk);size+=chunk.length}
  return {path:name,size,sha256:hash.digest('hex')};
}
export async function dependencyFiles(root,prefix='node_modules'){
  const out=[],folder=join(root,prefix),info=await lstat(folder);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error('Invalid dependency directory: '+prefix);
  for(const entry of await readdir(folder,{withFileTypes:true})){
    const name=prefix+'/'+entry.name;
    if(!safePackagePath(name)||entry.isSymbolicLink())throw Error('Invalid dependency path: '+name);
    if(entry.isDirectory())out.push(...await dependencyFiles(root,name));
    else if(entry.isFile())out.push(name);
    else throw Error('Unsupported dependency entry: '+name);
    if(out.length>20000)throw Error('Too many bundled files.');
  }
  return out;
}
export async function makeManifest(root,paths,kind='source'){
  const files=[];
  for(const name of [...paths].sort())files.push(await fileRecord(root,name));
  return {format:1,kind,files};
}
export async function readManifest(root,base){
  const filename=await regularFile(root,manifestName),info=await lstat(filename);
  if(info.size>4*1024*1024)throw Error('Package manifest is too large.');
  const manifest=JSON.parse(await readFile(filename,'utf8'));
  if(manifest?.format!==1||!['source','portable'].includes(manifest.kind)||!Array.isArray(manifest.files)||!manifest.files.length||manifest.files.length>20000)
    throw Error('Invalid package manifest.');
  const seen=new Set();
  for(const entry of manifest.files){
    if(!entry||!safePackagePath(entry.path)||entry.path===manifestName||seen.has(entry.path.toLowerCase())||
      !Number.isSafeInteger(entry.size)||entry.size<0||entry.size>512*1024*1024||!(/^[a-f0-9]{64}$/.test(entry.sha256)))
      throw Error('Invalid package manifest entry.');
    seen.add(entry.path.toLowerCase());
    if(base&&!base.includes(entry.path)&&!(manifest.kind==='portable'&&(['runtime/node.exe','runtime/LICENSE'].includes(entry.path)||entry.path.startsWith('node_modules/'))))
      throw Error('Unexpected package file: '+entry.path);
  }
  if(base&&base.some(path=>!seen.has(path.toLowerCase())))throw Error('Package is missing required source files.');
  if(manifest.kind==='portable'&&(!seen.has('runtime/node.exe')||!seen.has('runtime/license')||!manifest.files.some(entry=>entry.path.startsWith('node_modules/'))))
    throw Error('Portable package has no runtime or dependencies.');
  return manifest;
}
export async function verifyPackage(root,base){
  const manifest=await readManifest(root,base);
  for(const expected of manifest.files){
    const found=await fileRecord(root,expected.path);
    if(found.size!==expected.size||found.sha256!==expected.sha256)throw Error('Package integrity check failed: '+expected.path);
  }
  return manifest;
}
