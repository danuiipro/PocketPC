import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(action, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { const result = await action(); if (result) return result; }
    catch (error) { last = error; }
    await delay(100);
  }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// The origin private file system gives real directory handles without the native picker.
const mockPicker = 'window.showDirectoryPicker = () => navigator.storage.getDirectory();';

test('Chromium: send a folder, save it as a folder, resume, retry and explain the fallback', { timeout: 120000 }, async t => {
  const browser = process.env.POCKETPC_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  try { await access(browser); }
  catch { if (process.env.POCKETPC_BROWSER) throw new Error('POCKETPC_BROWSER cannot be opened'); return t.skip('Set POCKETPC_BROWSER to Chromium executable'); }
  const directory = await fixtureDirectory('pocketpc-folder-ui-');
  const root = join(directory, 'School'), trip = join(root, 'Trip'), device = join(directory, 'Holiday');
  await mkdir(join(trip, 'Photos'), { recursive: true });
  await mkdir(join(device, 'Inner'), { recursive: true });
  const big = randomBytes(2 * 1024 * 1024 + 9);
  await writeFile(join(trip, 'plan.txt'), 'the plan');
  await writeFile(join(trip, 'Photos', 'big.txt'), big);
  await writeFile(join(device, 'a.txt'), 'first');
  await writeFile(join(device, 'Inner', 'b.txt'), 'second');
  await writeFile(join(device, 'tool.exe'), 'MZ');
  const port = await fixturePort(), origin = 'http://127.0.0.1:' + port, key = 'folder_ui_workspace_key_123456789';
  Object.assign(process.env, { POCKETPC_DB: join(directory, 'state.sqlite'), POCKETPC_AUTH_DB: join(directory, 'unused-auth.sqlite'),
    POCKETPC_CONFIG: join(directory, 'unused.json'), PORT: String(port), POCKETPC_HOST: '127.0.0.1', POCKETPC_WORKSPACE_KEY: key,
    POCKETPC_SYNC_DIR: root, POCKETPC_SYNC_DIRS: '', POCKETPC_READONLY_DIRS: '', POCKETPC_WRITEBACK: '1', POCKETPC_RECURSIVE: '1',
    POCKETPC_LIVE_BROWSE: '1', POCKETPC_DEVICE_APPROVAL: '0' });
  for (const name of ['POCKETPC_TLS_CERT', 'POCKETPC_TLS_KEY', 'POCKETPC_TLS_NAME']) delete process.env[name];
  let server, scanner, chrome, socket;
  const errors = [];
  try {
    ({ server, folderSync: scanner } = await import('../server.ts'));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
    const owner = (await (await fetch(origin + '/api/owner', { method: 'POST', headers: { Authorization: 'Bearer ' + key, Connection: 'close' } })).json()).token;
    const profile = join(directory, 'profile');
    chrome = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const debugging = await until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 'browser debugging port');
    const page = await until(async () => (await (await fetch('http://127.0.0.1:' + debugging + '/json/list')).json()).find(item => item.type === 'page'), 'page');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let seq = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const task = pending.get(msg.id); pending.delete(msg.id);
        if (task) { clearTimeout(task.timer); msg.error ? task.reject(new Error(msg.error.message)) : task.resolve(msg.result); }
      }
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(Error('Timed out browser command: ' + method)); }, 20000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const has = selector => evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
    const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    const text = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.textContent ?? ""');
    const openSend = async () => {
      await call('Page.navigate', { url: origin + '/?page=drop' });
      await until(() => has('[data-send-folder]'), 'send folder button');
      await click('[data-send-folder]');
      await until(() => has('#folder-drop-zone'), 'folder dialog');
    };
    await call('Runtime.enable'); await call('Page.enable'); await call('DOM.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
    await call('Page.navigate', { url: origin + '/connect' });
    await until(() => evaluate('document.readyState === "complete"'), 'origin');
    await evaluate('localStorage.setItem("pocketpc.owner",' + JSON.stringify(owner) + ')');

    // PC folder to link.
    await openSend();
    await evaluate('(()=>{const s=document.querySelector("#folder-source");s.value=[...s.options].find(o=>o.textContent==="PC / School / Trip").value;s.dispatchEvent(new Event("change"))})()');
    assert.equal(await evaluate('document.querySelector("#folder-name").value'), 'Trip');
    await click('#folder-pc [type=submit]');
    const pcLink = await until(() => evaluate('document.querySelector("#guest-url")?.value'), 'PC folder link');

    // A folder chosen on this device; the unsupported file is announced first.
    await openSend();
    const input = await call('Runtime.evaluate', { expression: 'document.querySelector("#folder-input")' });
    await call('DOM.setFileInputFiles', { files: [device], objectId: input.result.objectId });
    await until(() => has('#folder-send'), 'upload review');
    assert.match(await text('#dialog'), /tool\.exe: Unsupported/);
    await click('#folder-send');
    const uploadedLink = await until(() => evaluate('document.querySelector("#guest-url")?.value'), 'uploaded folder link');

    // The same folder dropped from the file manager.
    await openSend();
    const box = JSON.parse(await evaluate('(()=>{const z=document.querySelector("#folder-drop-zone");z.scrollIntoView();const r=z.getBoundingClientRect();return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})})()'));
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await call('Input.dispatchDragEvent', { type, ...box, data: { items: [], files: [device], dragOperationsMask: 1 } });
    await until(() => has('#folder-send'), 'dropped folder review');
    assert.match(await text('#dialog'), /2 file\(s\)/);

    const script = await call('Page.addScriptToEvaluateOnNewDocument', { source: mockPicker + `
      // The first big download breaks halfway; one digest request fails once.
      const real = window.fetch.bind(window); let broken = false, refused = false; window.ranges = [];
      window.fetch = async (url, options) => {
        const range = options?.headers?.Range; if (range) window.ranges.push(range);
        const response = await real(url, options);
        if (!broken && String(url).includes('/file?') && Number(response.headers.get('Content-Length')) > 1000000) {
          broken = true;
          const bytes = new Uint8Array(await response.arrayBuffer());
          let sent = false;
          return new Response(new ReadableStream({ pull(c) { if (!sent) { sent = true; c.enqueue(bytes.slice(0, 500000)); } else c.error(new TypeError('network')); } }), { status: 200 });
        }
        if (!refused && String(url).includes('/digest?') && String(url).endsWith('index=1')) { refused = true; return new Response('{"error":"Temporary failure."}', { status: 503 }); }
        return response;
      };` });
    const list = 'const walk=async d=>{const o={};for await(const [n,h] of d.entries())o[n]=h.kind==="directory"?await walk(h):await (async()=>{const b=await (await h.getFile()).arrayBuffer();return [...new Uint8Array(await crypto.subtle.digest("SHA-256",b))].map(x=>x.toString(16).padStart(2,"0")).join("")})();return o};';
    await call('Page.navigate', { url: pcLink });
    await until(() => has('#folder-save'), 'recipient page');
    assert.match(await text('.folder-tree'), /Photos\/.*big\.txt/s);
    // An existing folder of the same name must survive untouched.
    await evaluate('(async()=>{const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle("Trip",{create:true});const w=await (await d.getFileHandle("plan.txt",{create:true})).createWritable();await w.write("mine");await w.close()})()');
    await click('#folder-save');
    await until(async () => /failed: Temporary failure/.test(await text('#folder-status')), 'one failed file');
    assert.equal(await text('#folder-save'), 'Retry remaining files');
    let tree = await evaluate('(async()=>{' + list + 'return walk(await navigator.storage.getDirectory())})()');
    assert.equal(Object.keys(tree['Trip (2)']).includes('plan.txt') && Object.keys(tree['Trip (2)'].Photos).includes('big.txt'), false, 'no failed file keeps its final name');
    await click('#folder-save');
    await until(async () => /Folder saved as "Trip \(2\)"\. 2 file\(s\) verified/.test(await text('#folder-status')), 'saved folder');
    tree = await evaluate('(async()=>{' + list + 'return walk(await navigator.storage.getDirectory())})()');
    assert.deepEqual(tree, { Trip: { 'plan.txt': sha('mine') }, 'Trip (2)': { 'plan.txt': sha('the plan'), Photos: { 'big.txt': sha(big) } } });
    assert.deepEqual(await evaluate('window.ranges'), ['bytes=500000-']);

    // The uploaded folder arrives with its structure too.
    await call('Page.navigate', { url: uploadedLink });
    await until(() => has('#folder-save'), 'uploaded recipient page');
    await click('#folder-save');
    // The injected digest failure happens once per page load.
    await until(async () => /failed: Temporary failure/.test(await text('#folder-status')), 'uploaded file failure');
    await click('#folder-save');
    await until(async () => /Folder saved as "Holiday"/.test(await text('#folder-status')), 'saved uploaded folder');
    tree = await evaluate('(async()=>{' + list + 'return walk(await navigator.storage.getDirectory())})()');
    assert.deepEqual(tree.Holiday, { 'a.txt': sha('first'), Inner: { 'b.txt': sha('second') } });

    // Without a folder picker (Safari, Firefox): tree, single downloads and the reason.
    await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: 'delete Window.prototype.showDirectoryPicker; delete window.showDirectoryPicker;' });
    await call('Page.navigate', { url: pcLink });
    await until(() => has('#folder-unsupported'), 'fallback');
    assert.equal(await has('#folder-save'), false);
    assert.match(await text('#folder-unsupported'), /Safari.*Firefox.*one by one/s);
    const links = await evaluate('[...document.querySelectorAll(".folder-tree a")].map(a=>[a.getAttribute("download"),a.href])');
    assert.deepEqual(links.map(l => l[0]).sort(), ['big.txt', 'plan.txt']);
    const plan = links.find(l => l[0] === 'plan.txt')[1];
    assert.equal(await (await fetch(plan, { headers: { Connection: 'close' } })).text(), 'the plan');
    assert(!(await evaluate('document.body.textContent')).includes('.zip'));
    assert.deepEqual(errors, []);
  } finally {
    socket?.close();
    if (chrome) { const exited = once(chrome, 'exit'); chrome.kill(); await Promise.race([exited, delay(5000)]); }
    server?.closeAllConnections?.();
    if (server?.listening) await new Promise(r => server.close(r));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
});
