import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { configuredFolders, validateRecursiveRoots } from './folder-sync.ts';
import { readConfig, saveConfig, privateIpv4, overlayIpv4 } from './config.ts';
import type { Config } from './config.ts';

const rl = createInterface({ input: stdin, output: stdout });
const ask = async (message: string) => (await rl.question(message)).trim();
try {
  let existing: Config | undefined;
  try { existing = readConfig(); }
  catch { console.log('Existing setup could not be read. A new setup will replace it only if you confirm.'); }
  const environmentFolders = configuredFolders(process.env.POCKETPC_SYNC_DIR, process.env.POCKETPC_SYNC_DIRS);
  const current = environmentFolders.length ? environmentFolders : existing?.directories ?? [];
  console.log('\nPocketPC setup - choose only folders you own and want to sync.');
  console.log('Only chosen folders are synced. Nested folders require a separate opt-in.');
  console.log('Current folders: ' + (current.length ? current.join(';') : '(none)'));
  const folders = await ask('Enter absolute folder paths separated by ; (Enter keeps current, - clears): ');
  const directories = folders === '-' ? [] : folders ? configuredFolders(undefined, folders) : current;
  for (const dir of directories) {
    const info = await lstat(dir);
    const actual = await realpath(dir);
    const normalized = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    if (!info.isDirectory() || info.isSymbolicLink() || normalized(actual) !== normalized(dir)) throw new Error('Choose an existing regular directory without linked ancestors: ' + dir);
  }
  const writeback = directories.length > 0 && /^y(es)?$/i.test(await ask('Allow approved phone uploads and returns to write new copies into these folders? [y/N]: '));
  const recursive = directories.length > 0 && /^y(es)?$/i.test(await ask('Include nested subfolders of these approved folders? [y/N]: '));
  if (recursive) validateRecursiveRoots(directories);
  const liveDefault = existing?.liveBrowse ?? true;
  const liveAnswer = directories.length ? await ask('Browse PC files on demand instead of caching all files? [' + (liveDefault ? 'Y/n' : 'y/N') + ']: ') : 'n';
  const liveBrowse = liveAnswer ? /^y(es)?$/i.test(liveAnswer) : liveDefault;
  let readOnlyDirectories: string[] = [];
  if (writeback) {
    directories.forEach((dir, index) => console.log((index + 1) + '. ' + dir));
    const priorReadOnly = configuredFolders(undefined, process.env.POCKETPC_READONLY_DIRS ?? existing?.readOnlyDirectories?.join(';'));
    const normalized = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
    readOnlyDirectories = directories.filter(dir => priorReadOnly.some(old => normalized(old) === normalized(dir)));
    const readOnly = await ask('Keep any folders read-only? Enter numbers separated by commas (Enter keeps current, - clears): ');
    if (readOnly === '-') readOnlyDirectories = [];
    else if (readOnly) {
      const indices = readOnly.split(',').map(value => Number(value.trim()));
      if (indices.some(index => !Number.isInteger(index) || index < 1 || index > directories.length)) throw new Error('Invalid read-only folder number.');
      readOnlyDirectories = [...new Set(indices)].map(index => directories[index - 1]);
    }
  }
  const addresses = [...new Set(Object.values(networkInterfaces()).flatMap(items => items ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal && (privateIpv4(item.address) || (existing?.privateNetwork && existing.tlsCert && overlayIpv4(item.address)))).map(item => item.address))];
  console.log('\nConnection options:');
  console.log('0. PC only (127.0.0.1, safest)');
  addresses.forEach((address, index) => console.log((index + 1) + '. Trusted home network (' + address + ')'));
  console.log(existing?.tlsCert ? 'Existing HTTPS configuration will be retained. Use network setup to change trusted certificates.' : 'LAN development mode uses unencrypted HTTP. Use test files only; never expose the port to the internet.');
  const defaultChoice = Math.max(0, addresses.indexOf(existing?.host ?? '') + 1);
  const choice = Number(await ask('Choose connection [' + defaultChoice + ']: ') || defaultChoice);
  if (!Number.isInteger(choice) || choice < 0 || choice > addresses.length) throw new Error('Invalid connection choice.');
  const host = choice ? addresses[choice - 1] : '127.0.0.1';
  const defaultPort = Number(process.env.PORT || existing?.port || 4190);
  const port = Number(await ask('Port [' + defaultPort + ']: ') || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port.');
  const workspaceKey = process.env.POCKETPC_WORKSPACE_KEY || existing?.workspaceKey || randomBytes(24).toString('base64url');
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(workspaceKey)) throw new Error('The existing key is invalid.');
  const approvalAnswer = await ask('Require local PC approval for new devices? [' + (existing?.deviceApproval ? 'Y/n' : 'y/N') + ']: ');
  const deviceApproval = approvalAnswer ? /^y(es)?$/i.test(approvalAnswer) : Boolean(existing?.deviceApproval);
  console.log('\nFolders: ' + (directories.join('; ') || '(none)'));
  console.log('Writeback: ' + (writeback ? 'enabled (new copies only)' : 'disabled'));
  console.log('Nested folders: ' + (recursive ? 'enabled' : 'disabled'));
  console.log('File access: ' + (liveBrowse ? 'on-demand browsing' : 'automatic cache'));
  console.log('Read-only roots: ' + (readOnlyDirectories.join('; ') || '(none individually selected)'));
  console.log('Address: ' + (existing?.tlsCert ? 'https://' + (existing.tlsName ?? host) : 'http://' + host) + ':' + port);
  console.log('Device approval: ' + (deviceApproval ? 'required' : 'workspace key only'));
  if (!/^y(es)?$/i.test(await ask('Save these settings? [y/N]: '))) console.log('Setup cancelled.');
  else {
    // Preserve secure network settings when reconfiguring ordinary folders.
    saveConfig({ ...(existing ?? {}), directories, writeback, recursive, readOnlyDirectories, host, port, workspaceKey, deviceApproval, liveBrowse });
    console.log('\nSettings saved. Keep this workspace key private: ' + workspaceKey);
    console.log('Open a fresh Command Prompt and run npm.cmd start from the PocketPC project folder.');
    console.log('Explicit environment variables in your terminal override saved settings.');
  }
} catch (error) {
  console.error('Setup stopped: ' + (error instanceof Error ? error.message : 'Unknown error'));
  process.exitCode = 1;
} finally {
  rl.close();
}
