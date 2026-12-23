import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readdir, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixtureDirectory } from './fixtures.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
// installer/ is not shipped inside packages, and it only compiles on Windows.
const skip=process.platform!=='win32'?'Windows only':!existsSync(join(root,'installer','Setup.cs'))?'installer sources not present':false;

// Loads the compiled installer without running Main. No window is shown and the shell is never called.
const probe=String.raw`param([string]$Exe,[string]$Folder)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$type = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($Exe)).GetType('Setup', $true)
$static = [Reflection.BindingFlags]'NonPublic,Static'
$click = [Windows.Forms.Button].GetMethod('OnClick', [Reflection.BindingFlags]'NonPublic,Instance')
function Press($button) { [void]$click.Invoke($button, [object[]]@([EventArgs]::Empty)) }
function Find($form, $name) { $form.Controls.Find($name, $true)[0] }

$script:opened = @()
$script:fail = $false
$action = [Action[string]]{ param($path) if ($script:fail) { throw 'fixture shell failure' }; $script:opened += $path }
$form = $type.GetMethod('CreateSuccessForm', $static).Invoke($null, [object[]]@($Folder, $action, $true))
$result = @{ path = (Find $form 'InstallPath').Text; open = (Find $form 'OpenFolder').Text; close = (Find $form 'Close').Text }
$result.openedBeforeClick = $script:opened.Count
$result.next = (Find $form 'Next').Text
Press (Find $form 'OpenFolder')
$result.opened = @($script:opened)
$script:fail = $true
Press (Find $form 'OpenFolder')
$result.failure = (Find $form 'Status').Text
$result.afterFailure = [string]$form.DialogResult
Press (Find $form 'Close')
$result.afterClose = [string]$form.DialogResult
$form.Dispose()

$script:started = @()
$start = [Func[Diagnostics.ProcessStartInfo,Diagnostics.Process]]{ param($info) $script:started += @{ file = $info.FileName; shell = $info.UseShellExecute }; $null }
$openFolder = $type.GetMethod('OpenFolder', $static)
[void]$openFolder.Invoke($null, [object[]]@($Folder, $start))
try { [void]$openFolder.Invoke($null, [object[]]@((Join-Path $Folder 'missing'), $start)); $result.missing = 'accepted' }
catch { $result.missing = 'rejected' }
$result.started = @($script:started)
$result | ConvertTo-Json -Depth 4 -Compress
`;

function powershell(args,env){
  return spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',...args],{env,encoding:'utf8',windowsHide:true,timeout:60000});
}
async function cleanup(fixture){
  const rel=relative(resolve(tmpdir()),resolve(fixture));
  if(/^pocketpc-installer-[^\\/]+$/.test(rel))await rm(fixture,{recursive:true,force:true});
}
test('Windows installer success actions and headless failures',{skip,timeout:180000},async()=>{
  const fixture=await fixtureDirectory('pocketpc-installer-');
  try{
    const temp=join(fixture,'temp'),folder=join(fixture,'install folder');
    await mkdir(temp);await mkdir(folder);
    const env={...process.env,TEMP:temp,TMP:temp};
    // A PowerShell 7 parent leaves module paths that Windows PowerShell cannot load; let it rebuild them.
    for(const name of Object.keys(env))if(name.toUpperCase()==='PSMODULEPATH')delete env[name];
    // Deliberately not a ZIP: a headless run fails during extraction and can never install anything.
    const payload=join(fixture,'payload.zip'),exe=join(fixture,'setup.exe'),script=join(fixture,'probe.ps1');
    await writeFile(payload,'not a package');await writeFile(script,probe);
    const built=powershell([join(root,'installer','build.ps1'),'-PortableZip',payload,'-Output',exe],env);
    assert.equal(built.status,0,built.stdout+built.stderr);

    const probed=powershell([script,'-Exe',exe,'-Folder',folder],env);
    assert.equal(probed.status,0,probed.stdout+probed.stderr);
    const result=JSON.parse(probed.stdout);
    assert.equal(result.path,folder);
    assert.equal(result.open,'Open install folder');assert.equal(result.close,'Close');
    assert.equal(result.openedBeforeClick,0);
    assert.match(result.next,/Start menu.*Set up PocketPC.*No workspace was started/);
    assert.deepEqual(result.opened,[folder]);
    assert.match(result.failure,/still installed.*fixture shell failure/);
    assert.equal(result.afterFailure,'None');assert.equal(result.afterClose,'Cancel');
    assert.deepEqual(result.started,[{file:folder+'\\',shell:true}]);
    assert.equal(result.missing,'rejected');

    const headless=args=>spawnSync(exe,args,{env,encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(headless(['--invalid']).status,2);
    const relativeRun=headless(['--destination','relative']);
    assert.equal(relativeRun.status,1);assert.match(relativeRun.stderr,/absolute destination/);
    const destination=join(fixture,'never installed');
    const broken=headless(['--destination',destination]);
    assert.equal(broken.status,1);assert.notEqual(broken.stderr.trim(),'');
    assert(!existsSync(destination));
    const menu=join(fixture,'never a menu');
    assert.match(headless(['--destination',destination,'--start-menu','relative']).stderr,/Start menu folder must be an absolute path/);
    assert.equal(headless(['--destination',destination,'--start-menu',menu]).status,1);
    assert(!existsSync(destination)&&!existsSync(menu));
    assert.deepEqual((await readdir(temp)).filter(name=>name.startsWith('pp-')),[]);
  }finally{await cleanup(fixture)}
});
