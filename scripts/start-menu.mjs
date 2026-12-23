// PocketPC managed installer v1
import { readFile,realpath,rmdir,unlink } from 'node:fs/promises';
import { basename,isAbsolute,join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ordinaryDirectory,optionalFile,atomicWrite } from './install-state.mjs';

// Per-user shortcuts only: no registry keys, services, startup entries or elevation.
export const startMenuRecord='start-menu.json';
export const startMenuEntries=Object.freeze([
  ['PocketPC','PocketPC.cmd','Start the PocketPC host on this PC'],
  ['Set up PocketPC','Setup PocketPC.cmd','Choose the approved folders (run this first)'],
  ['PocketPC status','PocketPC status.cmd','Installation status and what to run next'],
  ['PocketPC tools','PocketPC tools.cmd','Devices, authentication, network and maintenance'],
  ['PocketPC recovery','Recovery PocketPC.cmd','Encrypted PC backup and restore'],
  ['Uninstall PocketPC','Uninstall PocketPC.cmd','Remove PocketPC; your data is kept by default']
]);
// IShellLinkW, because WScript.Shell cannot handle names outside the ANSI code page.
const script=String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class PocketPCLink {
  [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int size, IntPtr data, uint flags);
    void GetIDList(out IntPtr list);
    void SetIDList(IntPtr list);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int size);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int size);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
    void GetHotkey(out short key);
    void SetHotkey(short key);
    void GetShowCmd(out int show);
    void SetShowCmd(int show);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int icon);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int icon);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
    void Resolve(IntPtr window, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string file);
  }
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  private class ShellLink { }
  public static void Write(string link, string target, string folder, string description) {
    var shell = (IShellLinkW)new ShellLink();
    shell.SetPath(target);
    shell.SetWorkingDirectory(folder);
    shell.SetDescription(description);
    ((IPersistFile)shell).Save(link, true);
  }
  public static string Target(string link) {
    var shell = (IShellLinkW)new ShellLink();
    ((IPersistFile)shell).Load(link, 0);
    var path = new StringBuilder(1024);
    shell.GetPath(path, path.Capacity, IntPtr.Zero, 4);
    return path.ToString();
  }
}
'@
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:POCKETPC_SHORTCUTS)) | ConvertFrom-Json
foreach ($item in $request.write) { [PocketPCLink]::Write($item.link, $item.target, $item.folder, $item.description) }
foreach ($link in $request.read) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([PocketPCLink]::Target($link))) }
`;
export function shortcuts({write=[],read=[]}){
  if(!write.length&&!read.length)return [];
  const env={...process.env,POCKETPC_SHORTCUT_SCRIPT:script,POCKETPC_SHORTCUTS:Buffer.from(JSON.stringify({write,read})).toString('base64')};
  // A PowerShell 7 parent leaves module paths that Windows PowerShell cannot load.
  for(const name of Object.keys(env))if(name.toUpperCase()==='PSMODULEPATH')delete env[name];
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','& ([ScriptBlock]::Create($env:POCKETPC_SHORTCUT_SCRIPT))'],{env,encoding:'utf8',windowsHide:true,timeout:60000});
  const lines=(result.stdout??'').split(/\r?\n/).filter(Boolean);
  if(result.error||result.status!==0||lines.length!==read.length)throw Error('Windows could not process the Start menu shortcuts. '+(result.stderr??result.error?.message??'').trim().slice(0,500));
  return lines.map(line=>Buffer.from(line,'base64').toString('utf8'));
}
async function samePath(left,right){
  const canonical=async path=>(await realpath(path).catch(()=>resolve(path))).toLowerCase();
  return Boolean(left)&&await canonical(left)===await canonical(right);
}
async function existingLinks(root,folder){
  const found=[];
  for(const [name,file,description] of startMenuEntries){
    const link=join(folder,name+'.lnk');
    found.push({link,target:join(root,file),folder:root,description,exists:Boolean(await optionalFile(link))});
  }
  const present=found.filter(item=>item.exists),targets=shortcuts({read:present.map(item=>item.link)});
  for(const [index,item] of present.entries())item.owned=await samePath(targets[index],item.target);
  return found;
}
// programs is the Start menu Programs folder; it is always passed in, never guessed here.
export async function createStartMenu(root,programs){
  if(!isAbsolute(programs))throw Error('The Start menu folder must be an absolute path.');
  root=resolve(root);
  const folder=join(resolve(programs),'PocketPC');
  await ordinaryDirectory(folder);
  const links=await existingLinks(root,folder);
  const foreign=links.find(item=>item.exists&&!item.owned);
  if(foreign)throw Error('Refusing to replace an unrelated shortcut: '+foreign.link);
  // Recorded first so that uninstall also finds a partly written set.
  await atomicWrite(join(root,startMenuRecord),JSON.stringify({format:1,folder},null,2)+'\n');
  shortcuts({write:links});
  return folder;
}
export async function recordedStartMenu(root){
  const path=join(root,startMenuRecord),info=await optionalFile(path);
  if(!info)return null;
  if(info.size>4096)throw Error('Invalid Start menu record.');
  const record=JSON.parse(await readFile(path,'utf8'));
  if(record?.format!==1||typeof record.folder!=='string'||!isAbsolute(record.folder)||basename(record.folder)!=='PocketPC')
    throw Error('Invalid Start menu record.');
  return record.folder;
}
// Removes only recorded shortcuts that still point into this installation.
export async function removeStartMenu(root){
  root=resolve(root);
  const folder=await recordedStartMenu(root),kept=[];
  if(!folder)return kept;
  for(const item of await existingLinks(root,folder)){
    if(!item.exists)continue;
    if(item.owned)await unlink(item.link);else kept.push(item.link);
  }
  await rmdir(folder).catch(error=>{if(!['ENOENT','ENOTEMPTY','EEXIST','EBUSY'].includes(error.code))throw error});
  await unlink(join(root,startMenuRecord));
  return kept;
}
