// Whole-folder sending and receiving. The recipient gets a real folder, never an
// archive. app.js only supplies its API helper, dialog and two buttons.
import { qrSvg } from './qr-pairing.js';

export const isFolderShare = id => typeof id === 'string' && id.startsWith('dir.');

const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const size = bytes => bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + ' GB' : bytes >= 1024 ** 2 ? (bytes / 1024 ** 2).toFixed(1) + ' MB' :
  bytes ? Math.max(1, Math.ceil(bytes / 1024)) + ' KB' : '0 B';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

// Incremental SHA-256. WebCrypto cannot hash a stream and is missing on plain HTTP.
const K = new Uint32Array(64), H = new Uint32Array(8);
for (let n = 2, i = 0; i < 64; n++) {
  if (Array.from({ length: Math.floor(Math.sqrt(n)) - 1 }, (_, d) => d + 2).some(d => n % d === 0)) continue;
  if (i < 8) H[i] = (Math.sqrt(n) % 1) * 2 ** 32;
  K[i++] = (Math.cbrt(n) % 1) * 2 ** 32;
}
export class Sha256 {
  constructor() { this.state = H.slice(); this.block = new Uint8Array(64); this.used = 0; this.length = 0; this.words = new Uint32Array(64); }
  compress(data, at) {
    const w = this.words, s = this.state;
    for (let i = 0; i < 16; i++, at += 4) w[i] = (data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3];
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      w[i] = w[i - 16] + w[i - 7] + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = s;
    for (let i = 0; i < 64; i++) {
      const one = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const two = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + one) | 0; d = c; c = b; b = a; a = (one + two) | 0;
    }
    s[0] += a; s[1] += b; s[2] += c; s[3] += d; s[4] += e; s[5] += f; s[6] += g; s[7] += h;
  }
  update(data) {
    let at = 0;
    this.length += data.length;
    if (this.used) {
      at = Math.min(64 - this.used, data.length);
      this.block.set(data.subarray(0, at), this.used);
      this.used += at;
      if (this.used < 64) return this;
      this.compress(this.block, 0);
      this.used = 0;
    }
    for (; at + 64 <= data.length; at += 64) this.compress(data, at);
    this.block.set(data.subarray(at), 0);
    this.used = data.length - at;
    return this;
  }
  hex() {
    const length = this.length, pad = new Uint8Array(((length + 9 + 63) & ~63) - length);
    pad[0] = 128;
    const view = new DataView(pad.buffer);
    view.setUint32(pad.length - 8, Math.floor(length / 2 ** 29));
    view.setUint32(pad.length - 4, (length * 8) >>> 0);
    this.update(pad);
    return Array.from(this.state, word => word.toString(16).padStart(8, '0')).join('');
  }
}
async function hashBlob(blob) {
  const hash = new Sha256(), reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return hash.hex();
    hash.update(value);
  }
}

function tree(files, directories, link) {
  const root = { folders: new Map(), files: [] };
  const folder = parts => parts.reduce((node, part) => {
    if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
    return node.folders.get(part);
  }, root);
  for (const path of directories) folder(path.split('/'));
  files.forEach((file, index) => {
    const parts = file.path.split('/');
    folder(parts.slice(0, -1)).files.push({ name: parts.at(-1), size: file.size, index });
  });
  const list = node => '<ul>' + [...node.folders].map(([name, child]) => '<li><details open><summary>' + escape(name) + '/</summary>' + list(child) + '</details></li>').join('') +
    node.files.map(file => '<li>' + link(file) + ' <small>' + size(file.size) + '</small> <small data-file-state="' + file.index + '"></small></li>').join('') + '</ul>';
  return '<div class="folder-tree" style="overflow-wrap:anywhere">' + list(root) + '</div>';
}

// ---- Recipient ----

const saveSupport = () => !window.isSecureContext ? 'insecure' : typeof window.showDirectoryPicker !== 'function' ? 'unsupported' : 'yes';

async function exists(directory, name) {
  for (const method of ['getDirectoryHandle', 'getFileHandle']) {
    try { await directory[method](name); return true; }
    catch (error) {
      if (error.name === 'TypeMismatchError') return true;
      if (error.name !== 'NotFoundError') throw error;
    }
  }
  return false;
}
// Always writes into a folder that did not exist, so nothing can be overwritten.
export async function freshFolder(parent, name) {
  for (let i = 1; i <= 1000; i++) {
    const candidate = i === 1 ? name : name + ' (' + i + ')';
    if (await exists(parent, candidate)) continue;
    const handle = await parent.getDirectoryHandle(candidate, { create: true });
    let empty = true;
    for await (const entry of handle.keys()) { void entry; empty = false; break; }
    if (empty) return { handle, name: candidate };
  }
  throw new Error('No free folder name. Choose another location.');
}

async function request(url, options, signal) {
  for (let waits = 0; ; waits++) {
    const response = await fetch(url, { ...options, signal, cache: 'no-store' });
    if (response.status !== 429 || waits >= 30) return response;
    await response.body?.cancel();
    await sleep(Math.min(30, Number(response.headers.get('Retry-After')) || 2) * 1000);
  }
}
async function refusal(response) {
  const body = await response.json().catch(() => ({}));
  return Object.assign(new Error(body.error ?? 'The PC refused the request.'), { status: response.status });
}

async function saveFile(base, file, index, directory, name, signal, progress) {
  if (await exists(directory, name)) throw new Error('A file with this name appeared in the new folder. It was left unchanged.');
  const handle = await directory.getFileHandle(name, { create: true });
  let writable, saved = false;
  try {
    writable = await handle.createWritable();
    const hash = new Sha256();
    let offset = 0, complete = false;
    for (let attempt = 1; !complete; attempt++) {
      let writing = false;
      try {
        const response = await request(base + '/file?index=' + index, { headers: offset ? { Range: 'bytes=' + offset + '-' } : {} }, signal);
        if (response.status !== (offset ? 206 : 200)) throw await refusal(response);
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          writing = true;
          await writable.write(value);
          writing = false;
          hash.update(value);
          offset += value.length;
          progress(offset);
        }
        if (offset !== file.size) throw new Error('The download was incomplete.');
        complete = true;
      } catch (error) {
        // Disk errors and refusals will not heal; a dropped connection resumes.
        if (writing || signal.aborted || error.status || attempt >= 4) throw error;
        await sleep(attempt * 700);
      }
    }
    await writable.close();
    writable = undefined;
    const response = await request(base + '/digest?index=' + index, {}, signal);
    if (!response.ok) throw await refusal(response);
    const expected = (await response.json()).sha256;
    if (hash.hex() !== expected || await hashBlob(await handle.getFile()) !== expected) throw new Error('Integrity check failed.');
    saved = true;
  } finally {
    if (!saved) {
      try { await writable?.abort(); } catch {}
      // Only the file this attempt created, inside the folder this page created.
      try { await directory.removeEntry(name); } catch {}
    }
  }
}

export async function renderFolderGuest(app, id) {
  app.className = 'guest';
  const base = '/api/folder-guest/' + encodeURIComponent(id);
  let share;
  try {
    const response = await request(base);
    if (!response.ok) throw await refusal(response);
    share = await response.json();
  } catch {
    app.innerHTML = '<header class="workspace-head"><h1>Folder link unavailable</h1></header><p>The link may have expired, been revoked, or the PC may be unreachable. Ask the sender for a new link.</p>';
    return;
  }
  const support = saveSupport(), total = share.files.reduce((n, file) => n + file.size, 0);
  app.innerHTML = '<header class="workspace-head recipient-heading"><div><p class="page-kicker">PocketPC / Folder delivery</p><h1>' + escape(share.name) + '</h1><p>' +
    share.files.length + ' file(s), ' + size(total) + '. Available until ' + escape(new Date(share.expires).toLocaleTimeString()) + '. No account needed.</p></div></header>' +
    '<section class="receive-panel recipient-panel">' +
    (share.omitted ? '<p role="note">' + share.omitted + ' item(s) from the original folder are not included (hidden, unsupported, empty, linked or over the limits).</p>' : '') +
    (support === 'yes' ? '<p>Choose where to put it. PocketPC creates a new folder there and never overwrites existing files.</p>' +
      '<div class="actions"><button class="primary" id="folder-save">Save folder</button><button class="secondary" id="folder-cancel" hidden>Cancel</button></div>' +
      '<progress id="folder-progress" max="100" value="0" hidden aria-label="Save progress"></progress><p id="folder-status" role="status" aria-live="polite"></p>' +
      '<details><summary>Or download files one by one</summary>' :
      '<p role="note" id="folder-unsupported">' + (support === 'insecure' ? 'Saving a whole folder needs a secure (HTTPS) connection, and this page was opened without one.' :
        'This browser cannot save a whole folder: it does not let a web page create folders on your device (this includes Safari on iPhone, iPad and Mac, and Firefox). Chrome or Edge on a computer, or Chrome 132 or later on Android, can.') +
      ' You can download the files one by one below. They arrive as separate files, so the folder structure shown here is not recreated.</p><div><div>') +
    tree(share.files, share.directories, file => '<a href="' + base + '/file?index=' + file.index + '" download="' + escape(file.name) + '">' + escape(file.name) + '</a>') +
    (support === 'yes' ? '</details>' : '</div></div>') + '</section>';
  if (support !== 'yes') return;

  const button = app.querySelector('#folder-save'), cancel = app.querySelector('#folder-cancel');
  const bar = app.querySelector('#folder-progress'), note = app.querySelector('#folder-status');
  const done = new Set();
  let target, controller;
  const mark = (index, text) => { const item = app.querySelector('[data-file-state="' + index + '"]'); if (item) item.textContent = text; };
  const warn = event => { event.preventDefault(); event.returnValue = ''; };
  const subfolder = async path => {
    let handle = target.handle;
    for (const part of path) handle = await handle.getDirectoryHandle(part, { create: true });
    return handle;
  };
  cancel.addEventListener('click', () => controller?.abort());
  button.addEventListener('click', async () => {
    let failed = 0, reason = '';
    button.disabled = true;
    try {
      if (!target) {
        const parent = await window.showDirectoryPicker({ mode: 'readwrite' });
        target = await freshFolder(parent, share.name);
      }
      controller = new AbortController();
      window.addEventListener('beforeunload', warn);
      cancel.hidden = bar.hidden = false;
      for (const path of share.directories) await subfolder(path.split('/'));
      let received = share.files.reduce((n, file, i) => n + (done.has(i) ? file.size : 0), 0);
      for (const [index, file] of share.files.entries()) {
        if (done.has(index)) continue;
        if (controller.signal.aborted) break;
        const parts = file.path.split('/');
        mark(index, 'saving');
        note.textContent = 'Saving ' + (done.size + 1) + ' of ' + share.files.length + ': ' + file.path;
        try {
          await saveFile(base, file, index, await subfolder(parts.slice(0, -1)), parts.at(-1), controller.signal,
            bytes => { bar.value = total ? Math.round((received + bytes) / total * 100) : 100; });
          done.add(index);
          received += file.size;
          mark(index, 'saved and verified');
        } catch (error) {
          mark(index, controller.signal.aborted ? 'cancelled' : 'failed: ' + error.message);
          if (controller.signal.aborted) break;
          failed++;
          reason = error.message;
          if (error.status === 404) break;
        }
      }
      const left = share.files.length - done.size;
      if (!left) {
        bar.value = 100;
        note.textContent = 'Folder saved as "' + target.name + '". ' + done.size + ' file(s) verified.';
        button.hidden = true;
      } else {
        note.textContent = (controller.signal.aborted ? 'Cancelled. ' : failed + ' file(s) failed: ' + reason + ' ') + done.size + ' of ' + share.files.length +
          ' saved in "' + target.name + '". Keep this page open and retry to get the rest.';
        button.textContent = 'Retry remaining files';
      }
    } catch (error) {
      note.hidden = false;
      note.textContent = error.name === 'AbortError' ? 'No folder was chosen.' : 'Could not save the folder: ' + error.message;
    } finally {
      button.disabled = false;
      cancel.hidden = true;
      window.removeEventListener('beforeunload', warn);
    }
  });
}

// ---- Sender ----

async function patient(action) {
  for (let waits = 0; ; waits++) {
    try { return await action(); }
    catch (error) {
      if (error.status !== 429 || !/Too many (requests|concurrent)/.test(error.message) || waits >= 30) throw error;
      await sleep(2000);
    }
  }
}

// A folder dropped from the file manager, including its empty subfolders.
async function fromEntry(top) {
  const files = [], directories = [];
  let count = 0;
  const walk = async (entry, prefix) => {
    if (++count > 6000) throw new Error('This folder is too large to share.');
    const path = prefix + entry.name;
    if (entry.isFile) files.push({ path, file: await new Promise((resolve, reject) => entry.file(resolve, reject)) });
    else {
      if (path) directories.push(path);
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, path + '/');
      }
    }
  };
  const reader = top.createReader();
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    for (const child of batch) await walk(child, '');
  }
  return { name: top.name, files, directories };
}

export function installFolderDrop({ api, openDialog, dialog, getState, showPcCopies }) {
  const json = (body, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 180000 });
  const problem = text => { const line = dialog.querySelector('#folder-problem'); if (line) line.textContent = text; };
  const skippedList = (skipped, count) => count ? '<details><summary>' + count + ' item(s) not included</summary><ul style="overflow-wrap:anywhere">' +
    skipped.map(item => '<li>' + escape(item.path) + ': ' + escape(item.reason) + '</li>').join('') + '</ul></details>' : '';

  function showLink(result, extra = '') {
    const url = location.origin + '/guest?drop=' + encodeURIComponent(result.token);
    openDialog('<h2>Folder link</h2><p>' + escape(result.name) + ' / Expires in 10 minutes. The recipient gets this folder only.</p>' +
      '<div class="qr-card" role="img" aria-label="Folder link QR">' + qrSvg(url) + '</div>' + extra +
      '<label for="guest-url">Link</label><input id="guest-url" readonly value="' + escape(url) + '">' +
      '<div class="actions"><button class="secondary" data-copy>Copy link</button><a class="primary" href="' + escape(url) + '" target="_blank" rel="noopener">Open guest view</a>' +
      '<button class="secondary" data-revoke="' + escape(result.token) + '">Revoke link</button></div>');
  }

  function open() {
    const state = getState();
    if (state.role !== 'owner') return;
    const folders = state.sync.liveBrowse ? (state.sync.folders ?? []).filter(folder => folder.state === 'online') : [];
    const targets = state.sync.recursive ? state.sync.targets ?? [] : [];
    openDialog('<h2>Send a folder</h2><p>The recipient receives a folder, not a zip.</p>' +
      (folders.length ? '<form id="folder-pc"><label for="folder-source">Folder on the PC</label><select id="folder-source">' +
        folders.map(folder => '<option value="' + escape(folder.id) + '">' + escape(folder.folder) + '</option>').join('') + '</select>' +
        '<div class="actions"><button class="primary" type="submit">Create folder link</button></div>' +
        (targets.length ? '<details><summary>Copy this folder to another PC folder</summary><label for="folder-target">Destination</label><select id="folder-target">' +
          targets.map(target => '<option value="' + escape(target.id) + '">' + escape(target.folder) + '</option>').join('') + '</select>' +
          '<label for="folder-name">New folder name</label><input id="folder-name" maxlength="80"><button class="secondary" type="button" id="folder-copy">Copy on PC</button></details>' : '') +
        '</form><p class="muted">PC files are read when the recipient downloads them. A file changed after you create the link is not sent.</p><h3>Or from this device</h3>' :
        '<p class="muted">To send a PC folder directly, turn on on-demand PC browsing in setup.</p>') +
      '<div id="folder-drop-zone" style="border:2px dashed currentColor;border-radius:9px;padding:20px;text-align:center">Drop a folder here</div>' +
      '<label for="folder-input">Or choose a folder</label><input id="folder-input" type="file" webkitdirectory multiple>' +
      '<p class="muted">Up to 1,000 files, 25 MB each, 1 GB in total, supported file types only.</p><p id="folder-problem" role="alert"></p>');
    const form = dialog.querySelector('#folder-pc'), source = dialog.querySelector('#folder-source');
    if (form) {
      const name = dialog.querySelector('#folder-name');
      const suggest = () => { if (name) name.value = source.selectedOptions[0].textContent.split(' / ').pop(); };
      source.addEventListener('change', suggest);
      suggest();
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('[type=submit]');
        button.disabled = true;
        problem('Checking the folder...');
        try {
          const result = await api('folder-shares', json({ source: 'live', folderId: source.value }), true);
          showLink(result, '<p>' + result.files + ' file(s), ' + size(result.bytes) + '.</p>' + skippedList(result.omitted, result.omittedCount));
        } catch (error) { problem(error.message); button.disabled = false; }
      });
      const requestIds = new Map();
      dialog.querySelector('#folder-copy')?.addEventListener('click', async () => {
        const body = { folderId: source.value, target: dialog.querySelector('#folder-target').value, name: name.value };
        const key = JSON.stringify(body);
        if (!requestIds.has(key)) requestIds.set(key, randomId());
        try {
          await api('pc-folder-copies', json({ ...body, requestId: requestIds.get(key) }), true);
          await showPcCopies();
        } catch (error) { problem(error.message); }
      });
    }
    const input = dialog.querySelector('#folder-input'), zone = dialog.querySelector('#folder-drop-zone');
    input.addEventListener('change', () => {
      const list = [...input.files];
      if (!list.length) return;
      const name = list[0].webkitRelativePath.split('/')[0];
      prepare({ name, directories: [], files: list.map(file => ({ file, path: file.webkitRelativePath.slice(name.length + 1) })) });
    });
    zone.addEventListener('dragover', event => event.preventDefault());
    zone.addEventListener('drop', event => {
      event.preventDefault();
      // Entries must be taken before the first await.
      const entries = [...event.dataTransfer.items].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
      if (entries.length !== 1 || !entries[0].isDirectory) return problem('Drop exactly one folder.');
      problem('Reading the folder...');
      fromEntry(entries[0]).then(prepare, error => problem(error.message || 'Could not read the folder.'));
    });
  }

  async function prepare(folder) {
    let draft;
    try {
      draft = await api('folder-shares', json({ source: 'upload', name: folder.name, directories: folder.directories,
        files: folder.files.map(item => ({ path: item.path, size: item.file.size })) }), true);
    } catch (error) { return problem(error.message); }
    const sent = new Set();
    openDialog('<h2>Send ' + escape(folder.name) + '</h2><p>' + draft.files.length + ' file(s), ' + size(draft.bytes) + '.</p>' +
      skippedList(draft.skipped, draft.skippedCount) + '<progress id="folder-upload" max="' + Math.max(1, draft.files.length) + '" value="0" aria-label="Upload progress"></progress>' +
      '<p id="folder-upload-status" role="status"></p><p id="folder-problem" role="alert"></p><div class="actions">' +
      '<button class="primary" id="folder-send">Send ' + draft.files.length + ' file(s)</button><button class="secondary" id="folder-without" hidden>Create link without failed files</button></div>');
    const send = dialog.querySelector('#folder-send'), without = dialog.querySelector('#folder-without');
    const bar = dialog.querySelector('#folder-upload'), line = dialog.querySelector('#folder-upload-status');
    const finish = async omit => {
      const result = await api('folder-shares/' + draft.token + '/finish', json({ omit }), true);
      showLink(result, '<p>' + result.files + ' file(s) ready.</p>');
    };
    const run = async () => {
      send.disabled = true;
      without.hidden = true;
      problem('');
      const failures = [];
      for (const { position, index } of draft.files) {
        if (!dialog.open || !line.isConnected) return;
        if (sent.has(position)) continue;
        const item = folder.files[index];
        line.textContent = 'Sending ' + (sent.size + 1) + ' of ' + draft.files.length + ': ' + item.path;
        try {
          const digest = await hashBlob(item.file);
          const result = await patient(() => api('folder-shares/' + draft.token + '/file?index=' + position, { method: 'PUT', body: item.file, timeoutMs: 180000 }, true));
          if (result.sha256 !== digest) throw new Error('Integrity check failed.');
          sent.add(position);
          bar.value = sent.size;
        } catch (error) {
          if (error.code === 'SESSION_CHANGED') return;
          failures.push({ position, text: item.path + ': ' + error.message });
          if (error.status === 404 || error.status === 401) break;
        }
      }
      try {
        if (!failures.length) return await finish([]);
      } catch (error) { failures.push({ position: -1, text: error.message }); }
      line.textContent = sent.size + ' of ' + draft.files.length + ' sent.';
      problem(failures.slice(0, 5).map(item => item.text).join(' | ') + (failures.length > 5 ? ' | and ' + (failures.length - 5) + ' more' : ''));
      send.disabled = false;
      send.textContent = 'Retry failed files';
      without.hidden = !sent.size;
    };
    send.addEventListener('click', () => void run());
    without.addEventListener('click', () => finish(draft.files.map(f => f.position).filter(p => !sent.has(p))).catch(error => problem(error.message)));
  }

  document.addEventListener('click', event => {
    if (event.target.closest('[data-send-folder]')) open();
  });
  // A folder dropped beside the drop zone must not navigate away.
  dialog.addEventListener('dragover', event => { if (dialog.querySelector('#folder-drop-zone')) event.preventDefault(); });
  dialog.addEventListener('drop', event => { if (dialog.querySelector('#folder-drop-zone')) event.preventDefault(); });
}
