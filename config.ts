import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPrivateIpv4, isOverlayIpv4, approvedPeers } from './network-policy.ts';

export type Config = {
  port: number;
  host: string;
  workspaceKey: string;
  directories: string[];
  writeback: boolean;
  recursive?: boolean;
  readOnlyDirectories?: string[];
  deviceApproval?: boolean;
  liveBrowse?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  tlsName?: string;
  privateNetwork?: boolean;
  approvedPeers?: string[];
};

export const configPath = () => process.env.POCKETPC_CONFIG ?? fileURLToPath(new URL('./.pocketpc/config.json', import.meta.url));
export const privateIpv4 = isPrivateIpv4;
export const overlayIpv4 = isOverlayIpv4;

export function readConfig(pathname = configPath()): Config | undefined {
  let raw: string;
  try { raw = readFileSync(pathname, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const parsed = JSON.parse(raw);
  if (!parsed || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535 ||
      typeof parsed.host !== 'string' || typeof parsed.workspaceKey !== 'string' ||
      !/^[A-Za-z0-9_-]{24,128}$/.test(parsed.workspaceKey) || !Array.isArray(parsed.directories) ||
      !parsed.directories.every((p: unknown) => typeof p === 'string' && !p.includes(';')) ||
      typeof parsed.writeback !== 'boolean' ||
      (parsed.recursive !== undefined && typeof parsed.recursive !== 'boolean') ||
      (parsed.deviceApproval !== undefined && typeof parsed.deviceApproval !== 'boolean') ||
      (parsed.liveBrowse !== undefined && typeof parsed.liveBrowse !== 'boolean') ||
      (parsed.privateNetwork !== undefined && typeof parsed.privateNetwork !== 'boolean') ||
      ['tlsCert','tlsKey','tlsName'].some(field => parsed[field] !== undefined && (typeof parsed[field] !== 'string' || !parsed[field])) ||
      Boolean(parsed.tlsCert) !== Boolean(parsed.tlsKey) ||
      (parsed.readOnlyDirectories !== undefined && (!Array.isArray(parsed.readOnlyDirectories) ||
        !parsed.readOnlyDirectories.every((p: unknown) => typeof p === 'string' && !p.includes(';'))))) throw new Error('Invalid PocketPC setup file. Run npm run setup.');
  if(parsed.approvedPeers!==undefined)approvedPeers(parsed.approvedPeers);
  return parsed;
}

export function saveConfig(config: Config) {
  const pathname = configPath();
  mkdirSync(dirname(pathname), { recursive: true });
  const staging = pathname + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(staging, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(staging, pathname);
}
