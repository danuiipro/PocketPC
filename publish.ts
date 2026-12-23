import { execFile } from 'node:child_process';
import { join } from 'node:path';

// Publishes a finished file under its final name on drives without hard links
// (exFAT, FAT32). .NET File.Move renames within the folder and fails instead of
// replacing an existing file. Node's rename replaces it, so it cannot be used.
// Paths travel in the environment so they are never parsed as script.
export function moveWithoutReplacing(from: string, to: string) {
  if (process.platform !== 'win32')
    return Promise.reject(Object.assign(new Error('No non-replacing move on this system.'), { code: 'ENOTSUP' }));
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise<void>((resolve, reject) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; [System.IO.File]::Move($env:POCKETPC_MOVE_FROM, $env:POCKETPC_MOVE_TO)"],
      { env: { ...process.env, POCKETPC_MOVE_FROM: from, POCKETPC_MOVE_TO: to }, windowsHide: true, timeout: 60_000 },
      error => error ? reject(error) : resolve());
  });
}
