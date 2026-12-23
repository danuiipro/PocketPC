// Local, read-only selection preview. It lists metadata inside explicitly approved
// folders and prints a suggested set. It never reads file content, uploads, opens a
// network connection, or changes anything. Standalone: nothing else imports it.
//
// Usage: node smart-selection.ts --settings <file.json> [--as-of <ISO time>] [--watch]
//
// Settings (version 1, unknown keys are rejected, all paths are absolute):
// {
//   "version": 1,
//   "roots": ["D:\\School"],                 approved folders; nothing else is listed
//   "pins": ["D:\\School\\syllabus.pdf"],    optional
//   "exclusions": ["D:\\School\\Old"],       optional files or folders
//   "events": [{"path": "D:\\School\\a.pdf", "action": "open|send|save",
//               "at": "2030-01-01T10:00:00Z", "fileId": "optional"}],
//   "budgetBytes": 104857600, "maxItems": 20, "maxFileBytes": 26214400,
//   "settleSeconds": 5, "debounceSeconds": 5, "intervalMinutes": 15
// }
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Action = 'open' | 'send' | 'save';
export type Settings = {
  version: 1;
  roots: string[];
  pins: string[];
  exclusions: string[];
  events: { path: string; action: Action; at: number; fileId?: string }[];
  budgetBytes: number;
  maxItems: number;
  maxFileBytes: number;
  settleSeconds: number;
  debounceSeconds: number;
  intervalMinutes: number;
};
export type Entry = { name: string; attributes: number; size: number };
export type Listing = { entries?: Entry[] };
// Windows file attributes are not exposed by Node, so listing is a separate step
// that uses directory enumeration only and never opens the listed objects.
export type Provider = {
  list(directories: string[]): Promise<Listing[]>;
  attributes(paths: string[]): Promise<(number | null)[]>;
};
// trustedBase exists for synthetic fixtures; the command line never sets it.
export type Policy = { denied: string[]; home: string; trustedBase?: string };
export type ScanOptions = {
  provider?: Provider;
  policy?: Policy;
  now?: () => number;
  maxEntries?: number;
  beforeRevalidate?: () => Promise<void>;
};
export type Candidate = { path: string; size: number; modified: number; fileId: string | null };
export type Scan = {
  candidates: Candidate[];
  skipped: Record<string, number>;
  roots: { path: string; ok: boolean; reason?: string }[];
};
export type Pick = Candidate & { pinned: boolean; score: number; reasons: string[] };
export type Selection = { name: string; selected: Pick[]; bytes: number };
export type Result = {
  status: 'ok' | 'attention' | 'conflict';
  problems: { path?: string; reason: string }[];
  recency: Selection;
  weighted: Selection;
  ignoredEvents: number;
};

const HIDDEN = 0x2, SYSTEM = 0x4, DIRECTORY = 0x10, DEVICE = 0x40, TEMPORARY = 0x100,
  REPARSE = 0x400, OFFLINE = 0x1000, RECALL_ON_OPEN = 0x40000, RECALL_ON_DATA_ACCESS = 0x400000;
const MAX_DEPTH = 32;
const DEFAULT_MAX_ENTRIES = 100_000;

const sensitiveDirectory = /^(node_modules|appdata|application data|windows|windows\.old|programdata|program files( \(x86\))?|system volume information|recovery|msocache|perflogs|temp|tmp|cache|caches|keys|certificates|private)$/i;
const sensitiveWords = /(passw(or)?ds?|passwd|credential|secret|token|private[ _-]?key|(recovery|backup)[ _-]?(code|key|phrase)s?|seed[ _-]?phrase|mnemonic|keychain|keystore|wallet|(^|[^a-z])(2fa|otp|totp)([^a-z]|$)|парол|секрет|ключ[ _-]?восстанов|slapta[zž]od)/i;
const credentialFile = /(\.(pem|key|pfx|p12|p7b|p8|der|cer|crt|csr|ppk|kdbx?|psafe3|1pux|agilekeychain|keystore|jks|ovpn|rdp|gpg|pgp|asc|env|pst|ost|sqlite3?|db|reg|dmp)$|^(id_(rsa|dsa|ecdsa|ed25519)|known_hosts|authorized_keys|kubeconfig|shadow|sam|ntds\.dit)(\.|$)|service[ _-]?account.*\.json$|^client_secret)/i;
const temporaryFile = /(^~|~$|\.(tmp|temp|part|partial|crdownload|download|swp|swo|lock|lck|bak|old)$|^(thumbs\.db|desktop\.ini|ntuser\..*|pagefile\.sys|hiberfil\.sys|swapfile\.sys)$)/i;
const reservedName = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;

const fold = (path: string) => path.toLowerCase();
const compare = (a: string, b: string) => fold(a) < fold(b) ? -1 : fold(a) > fold(b) ? 1 : a < b ? -1 : a > b ? 1 : 0;
const inside = (parent: string, child: string) => {
  const rel = relative(fold(parent), fold(child));
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
const covers = (parent: string, child: string) => fold(parent) === fold(child) || inside(parent, child);

// Names that Windows would reinterpret, or that could disguise terminal output.
function ambiguousName(name: string) {
  return !name || name === '.' || name === '..' || /[\x00-\x1f\x7f-\x9f<>:"/\\|?*\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufffd]/.test(name) ||
    /[. ]$/.test(name) || reservedName.test(name.split('.')[0].trim());
}

export function nameRejection(name: string, directory: boolean): string | null {
  if (ambiguousName(name)) return 'ambiguous-name';
  if (name.startsWith('.') || name.startsWith('$')) return 'hidden';
  if (sensitiveWords.test(name)) return 'sensitive';
  if (directory) return sensitiveDirectory.test(name) ? 'sensitive' : null;
  if (credentialFile.test(name)) return 'sensitive';
  if (temporaryFile.test(name)) return 'temporary';
  return null;
}

export function attributeRejection(attributes: number): string | null {
  if (attributes & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS)) return 'online-placeholder';
  if (attributes & REPARSE) return 'link-or-reparse';
  if (attributes & (HIDDEN | SYSTEM)) return 'hidden';
  if (attributes & (TEMPORARY | DEVICE)) return 'temporary';
  return null;
}

// A settings path must be a plain drive path: no UNC, device, stream or relative forms.
function plainPath(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value)) throw new Error('Settings paths must be absolute local drive paths.');
  const rest = value.slice(3).replace(/[\\/]$/, '');
  if (rest && rest.split(/[\\/]/).some(part => ambiguousName(part))) throw new Error('Settings contain an ambiguous path: ' + JSON.stringify(value));
  return resolve(value);
}

export function parseSettings(raw: unknown): Settings {
  const value = raw as Record<string, unknown>;
  const defaults = { pins: [], exclusions: [], events: [], settleSeconds: 5, debounceSeconds: 5, intervalMinutes: 15 };
  const keys = ['version', 'roots', 'budgetBytes', 'maxItems', 'maxFileBytes', ...Object.keys(defaults)];
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid selection settings.');
  const all = { ...defaults, ...value } as Record<string, unknown>;
  const number = (key: string, min: number) => {
    const n = all[key];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min) throw new Error('Invalid setting: ' + key);
    return n;
  };
  const list = (key: string) => {
    if (!Array.isArray(all[key])) throw new Error('Invalid setting: ' + key);
    return all[key] as unknown[];
  };
  const unique = (paths: string[]) => [...new Map(paths.map(path => [fold(path), path])).values()].sort(compare);
  const roots = list('roots').map(plainPath);
  if (roots.some((root, i) => roots.some((other, j) => i !== j && covers(root, other)))) throw new Error('Approved folders must not repeat or overlap.');
  const events = list('events').map(item => {
    const event = item as Record<string, unknown>;
    const at = typeof event?.at === 'string' ? Date.parse(event.at) : NaN;
    if (!event || Object.keys(event).some(key => !['path', 'action', 'at', 'fileId'].includes(key)) ||
        !['open', 'send', 'save'].includes(event.action as string) || !Number.isFinite(at) ||
        (event.fileId !== undefined && typeof event.fileId !== 'string')) throw new Error('Invalid in-app event.');
    return { path: plainPath(event.path), action: event.action as Action, at, ...(event.fileId ? { fileId: event.fileId as string } : {}) };
  });
  return {
    version: 1, roots, events,
    pins: unique(list('pins').map(plainPath)),
    exclusions: unique(list('exclusions').map(plainPath)),
    budgetBytes: number('budgetBytes', 0), maxItems: number('maxItems', 0), maxFileBytes: number('maxFileBytes', 0),
    settleSeconds: number('settleSeconds', 0), debounceSeconds: number('debounceSeconds', 1), intervalMinutes: number('intervalMinutes', 1),
  };
}

export function defaultPolicy(env: NodeJS.ProcessEnv = process.env): Policy {
  const names = ['systemroot', 'windir', 'programfiles', 'programfiles(x86)', 'programw6432', 'programdata', 'appdata', 'localappdata', 'temp', 'tmp'];
  const denied = Object.entries(env).filter(([key, path]) => names.includes(key.toLowerCase()) && path && isAbsolute(path)).map(([, path]) => resolve(path!));
  return { denied, home: resolve(homedir()) };
}

const listScript = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.Encoding]::UTF8
$request = $utf8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$results = New-Object Collections.ArrayList
foreach ($path in @($request.paths)) {
  try {
    if ($request.mode -eq 'attributes') {
      [void]$results.Add([int][IO.File]::GetAttributes($path))
    } else {
      $entries = New-Object Collections.ArrayList
      foreach ($item in ([IO.DirectoryInfo]::new($path)).EnumerateFileSystemInfos()) {
        $size = 0
        if ($item -is [IO.FileInfo]) { $size = $item.Length }
        [void]$entries.Add(@{ name = $item.Name; attributes = [int]$item.Attributes; size = $size })
      }
      [void]$results.Add(@{ entries = $entries.ToArray() })
    }
  } catch {
    if ($request.mode -eq 'attributes') { [void]$results.Add($null) } else { [void]$results.Add(@{}) }
  }
}
$json = ConvertTo-Json -InputObject @{ results = $results.ToArray() } -Depth 6 -Compress
[Console]::Out.Write([Convert]::ToBase64String($utf8.GetBytes($json)))
`;

function powershell(mode: 'list' | 'attributes', paths: string[]): Promise<any[]> {
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || !root) return Promise.reject(new Error('This preview needs Windows file attributes and will not run without them.'));
  // A newer PowerShell parent can leave module paths Windows PowerShell cannot load.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  return new Promise((done, fail) => {
    const child = execFile(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(listScript, 'utf16le').toString('base64')],
      { env, windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 }, (error, stdout) => {
        try {
          if (error) throw error;
          const { results } = JSON.parse(Buffer.from(stdout, 'base64').toString('utf8'));
          if (!Array.isArray(results) || results.length !== paths.length) throw new Error('count');
          done(results);
        } catch { fail(new Error('Windows file listing failed; nothing was selected.')); }
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(Buffer.from(JSON.stringify({ mode, paths }), 'utf8').toString('base64'));
  });
}

export const windowsProvider: Provider = {
  list: paths => paths.length ? powershell('list', paths) : Promise.resolve([]),
  attributes: paths => paths.length ? powershell('attributes', paths) : Promise.resolve([]),
};

const info = (path: string) => lstat(path, { bigint: true });
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
const identity = (s: BigIntStats) => s.ino > 0n ? `${s.dev}:${s.ino}` : null;
const unlinked = async (path: string) => fold(await realpath(path)) === fold(path);

// The approved folder and every parent must be ordinary, non-sensitive directories.
async function checkRoot(root: string, policy: Policy, provider: Provider): Promise<string> {
  if (fold(root) === fold(parse(root).root)) throw new Error('drive-root');
  if (covers(root, policy.home)) throw new Error('home-folder');
  const base = policy.trustedBase && covers(policy.trustedBase, root) ? policy.trustedBase : parse(root).root;
  if (policy.denied.some(denied => covers(denied, root) && !(policy.trustedBase && covers(denied, policy.trustedBase))) ||
      policy.denied.some(denied => inside(root, denied))) throw new Error('system-or-private-location');
  const chain: string[] = [];
  let current = base;
  for (const part of relative(base, root).split(sep).filter(Boolean)) {
    if (nameRejection(part, true)) throw new Error('sensitive-path');
    current = join(current, part);
    chain.push(current);
  }
  const stats = await info(root);
  if (!stats.isDirectory() || stats.isSymbolicLink() || !(await unlinked(root))) throw new Error('link-or-not-a-folder');
  for (const attributes of await provider.attributes(chain)) {
    if (attributes === null) throw new Error('inaccessible');
    const reason = attributeRejection(attributes);
    if (reason) throw new Error(reason);
  }
  return `${stats.dev}:${stats.ino}`;
}

type Found = Candidate & { stamp: string; root: string; folder: string; name: string; attributes: number };

export async function scan(settings: Settings, options: ScanOptions = {}): Promise<Scan> {
  const provider = options.provider ?? windowsProvider;
  const policy = options.policy ?? defaultPolicy();
  const now = options.now ?? Date.now;
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const roots: Scan['roots'] = [];
  const identities = new Map<string, string>();
  const found: Found[] = [];
  const excluded = (path: string) => settings.exclusions.some(item => covers(item, path));
  let budget = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  for (const root of settings.roots) {
    try { identities.set(root, await checkRoot(root, policy, provider)); }
    catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ? 'unavailable' : (error as Error).message;
      roots.push({ path: root, ok: false, reason });
      continue;
    }
    roots.push({ path: root, ok: true });
    let level = [root];
    for (let depth = 0; level.length; depth++) {
      if (depth > MAX_DEPTH) { level.forEach(() => skip('too-deep')); break; }
      const open_: string[] = [];
      for (const folder of level) {
        try {
          const stats = await info(folder);
          if (!stats.isDirectory() || stats.isSymbolicLink() || !(await unlinked(folder))) skip('link-or-reparse');
          else open_.push(folder);
        } catch { skip('inaccessible'); }
      }
      const listings = await provider.list(open_);
      const next: string[] = [];
      for (const [index, folder] of open_.entries()) {
        const entries = listings[index]?.entries;
        if (!entries) { skip('inaccessible'); continue; }
        // A partial inventory would bias the comparison, so an oversized one stops everything.
        if ((budget -= entries.length) < 0) throw new Error('Approved folders hold too many entries; choose smaller folders.');
        const has = (name: string, directory: boolean) => entries.some(e => fold(e.name) === name && Boolean(e.attributes & DIRECTORY) === directory);
        if (has('head', false) && has('objects', true) && has('refs', true)) { skip('git-history'); continue; }
        const counts = new Map<string, number>();
        for (const entry of entries) counts.set(fold(entry.name), (counts.get(fold(entry.name)) ?? 0) + 1);
        for (const entry of entries) {
          const directory = Boolean(entry.attributes & DIRECTORY);
          const reason = attributeRejection(entry.attributes) ?? nameRejection(entry.name, directory) ??
            (counts.get(fold(entry.name))! > 1 ? 'ambiguous-name' : null);
          if (reason) { skip(reason); continue; }
          const path = join(folder, entry.name);
          if (excluded(path)) { skip('excluded'); continue; }
          if (directory) { next.push(path); continue; }
          try {
            const before = await info(path);
            if (before.isSymbolicLink() || !before.isFile() || !(await unlinked(path))) { skip('link-or-reparse'); continue; }
            if (before.nlink !== 1n) { skip('hard-link'); continue; }
            const modified = Number(before.mtimeNs / 1_000_000n);
            if (Number(before.size) !== entry.size || Math.abs(now() - modified) < settings.settleSeconds * 1000) { skip('changing'); continue; }
            // Opened only to detect locks and denied access. Content is never read.
            const handle = await open(path, 'r');
            try {
              if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) { skip('changing'); continue; }
            } finally { await handle.close(); }
            found.push({ path, size: Number(before.size), modified, fileId: identity(before), stamp: stamp(before), root, folder, name: entry.name, attributes: entry.attributes });
          } catch { skip('locked-or-inaccessible'); }
        }
      }
      level = next;
    }
  }

  await options.beforeRevalidate?.();
  const folders = [...new Set(found.map(file => file.folder))];
  const again = new Map((await provider.list(folders)).map((listing, i) => [folders[i], listing.entries ?? []]));
  let candidates: Found[] = [];
  for (const file of found) {
    try {
      const entry = again.get(file.folder)?.find(e => e.name === file.name);
      const stats = await info(file.path);
      if (!entry || entry.attributes !== file.attributes || entry.size !== file.size || stats.isSymbolicLink() ||
          stamp(stats) !== file.stamp || !(await unlinked(file.path))) skip('changing');
      else candidates.push(file);
    } catch { skip('changing'); }
  }
  // A folder that vanished, moved or was replaced during the scan contributes nothing.
  for (const root of roots.filter(item => item.ok)) {
    try { if (await checkRoot(root.path, policy, provider) !== identities.get(root.path)) throw new Error('replaced'); }
    catch {
      root.ok = false; root.reason = 'changed-or-disconnected';
      candidates = candidates.filter(file => file.root !== root.path);
    }
  }
  return {
    candidates: candidates.map(({ path, size, modified, fileId }) => ({ path, size, modified, fileId })).sort((a, b) => compare(a.path, b.path)),
    skipped, roots,
  };
}

const DAY = 86_400_000;
const age = (asOf: number, at: number) => Math.max(0, asOf - at);
const band = <T>(value: number, bands: [number, T][]) => bands.find(([limit]) => value <= limit);
const documents = /\.(pdf|pptx?|ppsx|odp|docx?|odt|rtf|xlsx?|ods|csv|txt|md)$/i;
const images = /\.(png|jpe?g|gif|webp|heic|bmp|svg)$/i;

function weigh(file: Candidate, events: Settings['events'], asOf: number) {
  let score = 0;
  const reasons: string[] = [];
  const add = (points: number, reason: string) => { score += points; reasons.push(`${reason} (+${points})`); };
  const recent = band(age(asOf, file.modified), [[DAY, 50], [7 * DAY, 30], [30 * DAY, 15], [180 * DAY, 5]]);
  if (recent) add(recent[1], `modified within ${recent[0] / DAY} days`);
  for (const [action, weight] of [['send', 20], ['save', 15], ['open', 10]] as const) {
    let points = 0, count = 0;
    for (const event of events) {
      if (event.action !== action || event.at > asOf) continue;
      const bonus = band(age(asOf, event.at), [[DAY, 3], [7 * DAY, 2], [30 * DAY, 1]]);
      if (bonus) { points += weight * bonus[1]; count++; }
    }
    if (count) add(Math.min(points, weight * 5), `${action} in app ${count}x in 30 days`);
  }
  if (documents.test(file.path)) add(20, 'document or slides');
  else if (images.test(file.path)) add(10, 'image');
  const small = band(file.size, [[1024 * 1024, 10], [10 * 1024 * 1024, 5]]);
  if (small) add(small[1], `at most ${small[0] / 1024 / 1024} MiB`);
  return { score, reasons };
}

// Pure and deterministic: the same candidates, settings and time give the same result.
export function select(scanned: Scan, settings: Settings, asOf: number): Result {
  const problems: Result['problems'] = [];
  let conflict = false;
  const excluded = (path: string) => settings.exclusions.some(item => covers(item, path));
  const eligible = scanned.candidates.filter(file => !excluded(file.path) && settings.roots.some(root => inside(root, file.path)));
  const byPath = new Map(eligible.map(file => [fold(file.path), file]));
  for (const root of scanned.roots) if (!root.ok) problems.push({ path: root.path, reason: 'approved folder not used: ' + root.reason });

  const pinned: Candidate[] = [];
  for (const path of settings.pins) {
    const file = byPath.get(fold(path));
    if (!settings.roots.some(root => inside(root, path))) { problems.push({ path, reason: 'pin is outside approved folders' }); conflict = true; }
    else if (excluded(path)) { problems.push({ path, reason: 'pin is also excluded' }); conflict = true; }
    else if (!file) problems.push({ path, reason: 'pinned file is missing or not eligible' });
    else if (file.size > settings.maxFileBytes) { problems.push({ path, reason: 'pin exceeds the per-file limit' }); conflict = true; }
    else pinned.push(file);
  }
  const pinBytes = pinned.reduce((sum, file) => sum + file.size, 0);
  if (pinBytes > settings.budgetBytes) { problems.push({ reason: `pins need ${pinBytes} bytes; budget is ${settings.budgetBytes}` }); conflict = true; }
  if (pinned.length > settings.maxItems) { problems.push({ reason: `${pinned.length} pins exceed the limit of ${settings.maxItems} files` }); conflict = true; }

  const events = new Map<string, Settings['events']>();
  let ignoredEvents = 0;
  for (const event of settings.events) {
    // A recorded file ID follows renames. A different ID at the same path is a new file.
    const file = event.fileId ? eligible.find(item => item.fileId === event.fileId) : byPath.get(fold(event.path));
    if (!file || !settings.roots.some(root => inside(root, event.path))) { ignoredEvents++; continue; }
    events.set(file.path, [...events.get(file.path) ?? [], event]);
  }

  const pinSet = new Set(pinned.map(file => file.path));
  const rest = eligible.filter(file => !pinSet.has(file.path) && file.size <= settings.maxFileBytes &&
    !settings.pins.some(pin => fold(pin) === fold(file.path)));
  const fill = (name: string, ranked: Pick[]): Selection => {
    // With an unresolved conflict nothing is suggested, so no pin is ever dropped quietly.
    const selected: Pick[] = [];
    let bytes = 0;
    if (!conflict) {
      const first = pinned.map(file => ({ ...file, pinned: true, score: 0, reasons: ['pinned'] }));
      for (const item of [...first, ...ranked]) {
        if (selected.length >= settings.maxItems || bytes + item.size > settings.budgetBytes) continue;
        selected.push(item);
        bytes += item.size;
      }
    }
    return { name, selected, bytes };
  };
  const newest = (file: Candidate) => Math.min(file.modified, asOf);
  const order = (a: Pick, b: Pick) => b.score - a.score || newest(b) - newest(a) || compare(a.path, b.path);
  const recency = rest.map(file => ({ ...file, pinned: false, score: 0, reasons: ['recently modified ' + new Date(file.modified).toISOString()] }));
  const weighted = rest.map(file => ({ ...file, pinned: false, ...weigh(file, events.get(file.path) ?? [], asOf) }));
  return {
    status: conflict ? 'conflict' : problems.length ? 'attention' : 'ok',
    problems, ignoredEvents,
    recency: fill('recency', recency.sort(order)),
    weighted: fill('weighted-v1', weighted.sort(order)),
  };
}

export function render(scanned: Scan, result: Result, settings: Settings, asOf: number): string {
  const lines = [
    'Local preview only. Nothing was uploaded, copied or changed.',
    `As of ${new Date(asOf).toISOString()}; budget ${settings.budgetBytes} bytes, ${settings.maxItems} files, ${settings.maxFileBytes} bytes per file.`,
    `Status: ${result.status}. Eligible files: ${scanned.candidates.length}.`,
    'Skipped: ' + (Object.entries(scanned.skipped).sort().map(([reason, n]) => `${reason}=${n}`).join(', ') || 'none'),
  ];
  for (const problem of result.problems) lines.push(`Problem: ${problem.reason}${problem.path ? ': ' + JSON.stringify(problem.path) : ''}`);
  if (result.status === 'conflict') lines.push('Resolve the conflict in the settings; no set is suggested until then.');
  for (const set of [result.recency, result.weighted]) {
    lines.push('', `${set.name}: ${set.selected.length} files, ${set.bytes} bytes`);
    for (const file of set.selected) lines.push(`  ${JSON.stringify(file.path)}  ${file.size} B  score ${file.score}  [${file.reasons.join('; ')}]`);
  }
  const names = (set: Selection) => new Set(set.selected.map(file => file.path));
  const a = names(result.recency), b = names(result.weighted);
  lines.push('', `Comparison: ${[...a].filter(path => b.has(path)).length} in both, ${[...a].filter(path => !b.has(path)).length} only recency, ${[...b].filter(path => !a.has(path)).length} only weighted-v1. Ignored in-app events: ${result.ignoredEvents}.`);
  return lines.join('\n') + '\n';
}

// Change notices are only a hint to rescan; the periodic pass catches missed ones.
export function recalculate(roots: string[], run: () => Promise<void>, debounceMs: number, intervalMs: number, onError: (error: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, dirty = false, closed = false;
  const watched = new Map<string, ReturnType<typeof watch>>();
  const attach = () => {
    for (const root of roots) {
      if (closed || watched.has(root)) continue;
      try {
        const watcher = watch(root, { recursive: true }, () => schedule());
        watcher.on('error', () => { watcher.close(); watched.delete(root); schedule(); });
        watched.set(root, watcher);
      } catch { /* missing or disconnected: the next periodic pass retries */ }
    }
  };
  const pass = async () => {
    if (closed) return;
    if (running) { dirty = true; return; }
    running = true;
    try { attach(); await run(); }
    catch (error) { onError(error); }
    finally {
      running = false;
      if (dirty) { dirty = false; schedule(); }
    }
  };
  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(pass, debounceMs);
  };
  const periodic = setInterval(pass, intervalMs);
  attach();
  return () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(periodic);
    for (const watcher of watched.values()) watcher.close();
    watched.clear();
  };
}

export async function main(args: string[], options: ScanOptions = {}, write: (text: string) => void = text => void process.stdout.write(text)): Promise<number> {
  let file: string | undefined, asOf: number | undefined, watching = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--settings' && args[i + 1]) file = args[++i];
    else if (args[i] === '--as-of' && Number.isFinite(Date.parse(args[i + 1] ?? ''))) asOf = Date.parse(args[++i]);
    else if (args[i] === '--watch') watching = true;
    else { file = undefined; break; }
  }
  if (!file) { write('Usage: node smart-selection.ts --settings <file.json> [--as-of <ISO time>] [--watch]\n'); return 2; }
  const load = async () => parseSettings(JSON.parse((await readFile(file, 'utf8')).replace(/^\ufeff/, '')));
  let settings = await load();
  let status: Result['status'] = 'ok';
  const approved: string[] = [];
  const run = async () => {
    settings = { ...await load(), roots: settings.roots };
    const time = asOf ?? options.now?.() ?? Date.now();
    const scanned = await scan(settings, options);
    const result = select(scanned, settings, time);
    status = result.status;
    // Only folders that passed the root checks are watched.
    for (const root of scanned.roots) if (root.ok && !approved.includes(root.path)) approved.push(root.path);
    write(render(scanned, result, settings, time));
  };
  await run();
  if (watching) {
    // Approved folders are fixed for one watch session; restart to approve others.
    recalculate(approved, run, settings.debounceSeconds * 1000, settings.intervalMinutes * 60_000,
      error => write(`Recalculation failed; the earlier preview is stale: ${(error as Error).message}\n`));
  }
  return status === 'conflict' ? 3 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`Preview stopped: ${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
