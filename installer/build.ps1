# SPDX-License-Identifier: AGPL-3.0-only
param([Parameter(Mandatory=$true)][string]$PortableZip,[Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference = 'Stop'
$zip = (Resolve-Path -LiteralPath $PortableZip).Path
$out = [IO.Path]::GetFullPath($Output)
if ((Test-Path -LiteralPath $out) -or [IO.Path]::GetExtension($out) -ne '.exe') { throw 'Output must be a new EXE path.' }
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $csc)) { throw 'Windows .NET Framework compiler not available.' }
$hash = Join-Path ([IO.Path]::GetTempPath()) ('pocketpc-payload-' + [guid]::NewGuid().ToString('N') + '.txt')
try {
    [IO.File]::WriteAllText($hash, (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash)
    & $csc /nologo /target:winexe /platform:anycpu /optimize+ /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll "/resource:$zip,PocketPC.Payload.zip" "/resource:$hash,PocketPC.Payload.SHA256" "/out:$out" (Join-Path $PSScriptRoot 'Setup.cs')
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $out)) { throw 'Installer compilation failed.' }
} finally { if (Test-Path -LiteralPath $hash) { Remove-Item -LiteralPath $hash } }
