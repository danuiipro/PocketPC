import { CloudSync } from './cloud-sync.js';
import { supported, openOutbox, settings, unlock, keepFile, listFiles, readFile, removeFile, exportLibrary, importLibrary } from './offline-store.js';

const root = document.querySelector('#offline-files');
const reader = document.querySelector('#document-viewer');
const status = document.querySelector('#status');
const maxSize = 25 * 1024 * 1024;
const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const owner = () => localStorage.getItem('pocketpc.owner') ?? sessionStorage.getItem('pocketpc.owner');
const requested = location.hash.slice(1);
let pending = /^[A-Za-z0-9_-]{32}$/.test(requested) ? requested : null;
if (location.hash) history.replaceState(null, '', '/offline-files');
let db, key, expiry, generation = 0, busy = false, previewUrl;
let ready = false;
const cloudOrigin=document.querySelector('meta[name=pocketpc-cloud-origin]').content;
const cloudMode=document.querySelector('meta[name=pocketpc-cloud-mode]').content==='cloud';
let cloud=null,cloudTimer;
if(cloudMode)document.querySelectorAll('[data-pc-only]').forEach(element=>element.remove());
function stopCloud(){
  clearInterval(cloudTimer);cloudTimer=undefined;
  cloud?.disconnect();cloud=null;
}
function cloudPanel(){
  if(!cloudOrigin)return '';
  const intro='<section class="receive-panel"><h2>Cloud library</h2><p class="muted">Encrypted, add-only sync with <a href="'+escape(cloudOrigin)+'/offline-files" target="_blank" rel="noopener noreferrer">'+escape(cloudOrigin)+'</a>. The cloud key is separate from your local library passphrase. Removing a local copy does not delete it from the cloud.</p>';
  if(cloud?.connected)return intro+(cloud.role==='read'?'<p class="muted">Read-only cloud access. New local copies are not published.</p>':'')+'<div class="actions"><button class="secondary" data-cloud-sync>Sync now</button><button class="secondary" data-cloud-disconnect>Disconnect cloud</button></div><p class="muted">Sync runs every 20 seconds while this library is unlocked. It stops on lock or disconnect.</p></section>';
  return intro+'<form id="cloud-connect"><label>Cloud access key<input name="cloudToken" required type="password" minlength="43" maxlength="43" autocomplete="off"></label>'+
    '<label>Cloud encryption passphrase<input name="cloudPassphrase" required type="password" minlength="16" autocomplete="current-password"></label>'+
    '<p class="muted">Use the same cloud encryption passphrase on all devices. No passphrase or access key is persisted by this page.</p><p role="alert"></p>'+
    '<button type="submit" class="primary">Connect and sync</button></form></section>';
}
async function runCloud(passphrase){
  if(!cloud||!key||busy)return;
  const session=cloud,activeKey=key;
  busy=true;
  try{
    status.textContent='Syncing encrypted cloud library…';
    const result=await session.sync(db,activeKey,()=>key===activeKey&&cloud===session,passphrase);
    if(cloud!==session||key!==activeKey)return;
    status.textContent=result.imported+' new file(s) received. '+(result.readOnly?'Read-only cloud access.':result.published?'Encrypted versions published.':'Cloud library up to date.');
    if(!cloudTimer)cloudTimer=setInterval(()=>void runCloud(),20_000);
    await render();
  }catch(error){
    if(cloud!==session||key!==activeKey)return;
    status.textContent=error.message;
    if(!session.connected||!error.retryable){stopCloud();await render()}
  }finally{busy=false}
}
window.addEventListener('online',()=>void runCloud());


function releaseReader() {
  if (reader.open) reader.close();
  reader.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
}

function clearKey() {
  stopCloud();
  key = undefined;
  generation++;
  clearTimeout(expiry);
  releaseReader();
}

function lock() {
  clearKey();
  status.textContent = '';
  root.replaceChildren();
  void render().catch(error => { status.textContent = error.message; });
}

async function request(path, token) {
  if (!token || token !== owner()) throw Error('Sign in to your PC workspace to save a new copy.');
  let response;
  try {
    response = await fetch('/api/' + path, {
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store',
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    throw Error('Your PC is unreachable. Reconnect before saving a new copy.');
  }
  if (response.status === 401) throw Error('Your PC session expired. Sign in again to save a new copy.');
  if (!response.ok) throw Error('This file is no longer available from your PC.');
  return response;
}

async function requireOwner(token) {
  const [config, session] = await Promise.all(['config', 'session'].map(async path =>
    (await request(path, token)).json()));
  if (!config.shared || !config.authenticator || session.role !== 'owner')
    throw Error('Saving offline copies requires an owner session with authenticator sign-in enabled.');
}

async function saveCopy(activeKey) {
  const id = pending;
  if (!id) return;
  const token = owner();
  await requireOwner(token);
  const files = await (await request('files', token)).json();
  const file = files.find(item => item.id === id);
  if (!file) throw Error('This version changed or is no longer available. Choose the file again in Files.');
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxSize)
    throw Error('Each offline copy can be up to 25 MiB.');
  const blob = await (await request('files/' + id, token)).blob();
  if (blob.size !== file.size) throw Error('The transfer was incomplete. Try saving this file again.');
  await requireOwner(token);
  if (key !== activeKey || owner() !== token) throw Error('Saving stopped. Open the library and try again.');
  await keepFile(db, activeKey, id, new File([blob], file.name, { type: blob.type }), file.folder);
  pending = null;
  if (key === activeKey) status.textContent = 'Encrypted copy saved on this device.';
}

function importForm(locked){
  return '<details class="receive-panel"><summary>'+ (locked?'Restore an encrypted backup':'Import encrypted backup')+'</summary>'+
    '<p class="muted">Select a PocketPC .ppcbackup file and enter the passphrase used by the source library. Existing copies are never overwritten.</p>'+
    '<form id="library-import"><label>Backup file<input type="file" name="backup" accept=".ppcbackup" required></label>'+
    '<label>Backup passphrase<input name="backupPassphrase" type="password" autocomplete="current-password" required minlength="16"></label>'+
    '<p role="alert"></p><button class="secondary" type="submit">'+(locked?'Restore library':'Import missing copies')+'</button></form></details>';
}

async function render() {
  const previous = generation;
  const activeKey = key;
  const config = await settings(db);
  const files = activeKey ? await listFiles(db, activeKey) : [];
  if (generation !== previous) return;
  root.removeAttribute('aria-busy');
  const heading = '<p class="page-kicker">'+(cloudMode?'Encrypted cloud and local library':'Device-local encrypted library')+'</p><h1>Offline files</h1><p>'+(cloudMode?'Access your encrypted cloud library and device-local copies independently of the PC.':'Open encrypted copies saved on this device when your PC is off or you lose your connection.')+'</p>';
  if (!activeKey) {
    root.innerHTML = '<section class="receive-panel local-workspace-panel">' + heading +
      (ready ? '<p class="muted">Ready to open offline. Bookmark this page.</p>' : '<p class="muted">Preparing this page for offline use requires an online visit.</p>') +
      '<form id="offline-files-unlock"><label>Offline files passphrase<input name="passphrase" type="password" required minlength="16" autocomplete="' +
      (config ? 'current-password' : 'new-password') + '"></label>' +
      (config ? '' : '<label>Repeat passphrase<input name="confirm" type="password" required minlength="16" autocomplete="new-password"></label><p class="muted">Use a unique passphrase of at least 16 characters. PocketPC cannot recover it for you.</p>') +
      '<p role="alert"></p><button class="primary" type="submit">' + (config ? 'Unlock files' : 'Set up offline files') + '</button></form></section>'+(!config?importForm(true):'');
    return;
  }
  root.innerHTML = '<section class="receive-panel local-workspace-panel">' + heading +
    '<div class="actions"><button class="secondary" data-lock>Lock</button><button class="secondary" data-export-library>Export encrypted backup</button>'+(cloudMode?'':'<a class="secondary" href="/">Open workspace</a>')+'</div>' +
    (pending ? '<p><button class="primary" data-save-copy>Save selected file offline</button></p>' : '') +
    '<div class="device-list">' + (files.length ? files.map(file =>
      '<div class="device-session"><div><strong>' + escape(file.name) + '</strong><small>' + escape(file.folder) +
      ' · ' + escape(new Date(file.created).toLocaleString()) + '</small></div><div class="actions">' +
      '<button class="secondary" data-open-copy="' + escape(file.id) + '">Open</button>' +
      '<button class="secondary" data-remove-copy="' + escape(file.id) + '">Remove</button></div></div>'
    ).join('') : '<p>No offline files yet. In your PC workspace, open a file’s actions and choose <strong>Keep offline</strong>.</p>') + '</div>' +
    '<p class="muted">Copies show the version you saved. To get an updated version, save it again when your PC is reachable. Clearing browser data removes these copies. Backups are manual; cloud connection is optional.</p></section>'+cloudPanel()+importForm(false);
}

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']);
const mediaTypes = new Set(['audio/mpeg', 'audio/wav', 'video/mp4']);
async function openCopy(id, activeKey) {
  const file = await readFile(db, activeKey, id);
  try {
    if (key !== activeKey) return;
    releaseReader();
    const mime = file.mime?.split(';')[0];
    const text = mime === 'text/plain' || mime === 'text/csv';
    const pdf = mime === 'application/pdf';
    const image = imageTypes.has(mime);
    const media = mediaTypes.has(mime);
    const blob = new Blob([file.bytes], { type: text || pdf || image || media ? mime : 'application/octet-stream' });
    previewUrl = URL.createObjectURL(blob);
    const name = escape(file.name);
    const url = escape(previewUrl);
    const download = '<a class="secondary" href="' + url + '" download="' + name + '">Download</a>';
    let content = '<div class="document-fallback"><p>Download this file to open it in a compatible app.</p></div>';
    if (text) content = '<pre class="text-document" tabindex="0">' + escape(new TextDecoder().decode(file.bytes)) + '</pre>';
    if (pdf) content = '<iframe class="document-pdf" title="' + name + '" src="' + url + '"></iframe>';
    if (image) content = '<img class="document-image" src="' + url + '" alt="' + name + '">';
    if (media) {
      const element = mime.startsWith('audio/') ? 'audio' : 'video';
      content = '<div class="media-stage"><' + element + ' controls playsinline src="' + url + '"></' + element + '></div>';
    }
    reader.innerHTML = '<header class="reader-toolbar"><form method="dialog"><button class="secondary">Back</button></form>' +
      '<div class="reader-meta"><h1 id="reader-title">' + name + '</h1><p>Offline copy</p></div>' + download + '</header>' +
      '<div class="reader-stage">' + content + '</div>';
    reader.showModal();
  } finally { file.bytes.fill(0); }
}

root.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const form = event.target;
  if(form.id==='cloud-connect'){
    const values=new FormData(form);form.reset();
    if(!key||!cloudOrigin)return;
    try{
      stopCloud();cloud=new CloudSync(cloudOrigin,String(values.get('cloudToken')));
      await runCloud(String(values.get('cloudPassphrase')));
    }catch(error){stopCloud();status.textContent=error.message;await render()}
    return;
  }
  const values = new FormData(form);
  const button = form.querySelector('button');
  const alert = form.querySelector('[role=alert]');
  const previous = generation;
  busy = true;
  button.disabled = true;
  alert.textContent = '';
  form.reset();
  try {
    if(form.id==='library-import'){
      const activeKey=key;
      const result=await importLibrary(db,values.get('backup'),values.get('backupPassphrase'),activeKey,
        ()=>generation===previous&&key===activeKey);
      if(generation!==previous)return;
      status.textContent=result.added+' offline file(s) imported; '+result.skipped+' existing version(s) kept.'+
        (!activeKey?' Unlock with the backup passphrase.':'');
      await render();return;
    }
    const setup = !await settings(db);
    if (setup && values.get('passphrase') !== values.get('confirm')) throw Error('Passphrases do not match.');
    const unlocked = await unlock(db, values.get('passphrase'), setup);
    if (previous !== generation) return;
    key = unlocked;
    expiry = setTimeout(lock, 5 * 60_000);
    await render();
  } catch (error) { alert.textContent = error.message; }
  finally { busy = false; button.disabled = false; }
});

root.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { openCopy: open, removeCopy: remove, saveCopy: save } = button.dataset;
  if ('lock' in button.dataset) { lock(); return; }
  if ('cloudDisconnect' in button.dataset){stopCloud();status.textContent='Cloud disconnected. Local copies retained.';await render();return}
  if ('cloudSync' in button.dataset){await runCloud();return}
  if (busy || !key || (!open && !remove && save === undefined && !('exportLibrary' in button.dataset))) return;
  const activeKey = key;
  busy = true;
  button.disabled = true;
  status.textContent = '';
  try {
    if ('exportLibrary' in button.dataset) {
      const backup=await exportLibrary(db,activeKey,()=>key===activeKey);
      if(key!==activeKey)return;
      const url=URL.createObjectURL(backup),a=document.createElement('a');
      a.href=url;a.download='PocketPC-offline-'+new Date().toISOString().slice(0,10)+'.ppcbackup';
      document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000);
      status.textContent='Encrypted backup prepared. Keep the passphrase and backup somewhere safe.';
    } else if (open) await openCopy(open, activeKey);
    else if (remove) {
      if (confirm('Remove this offline copy from this device?'+(cloud?' It may be downloaded again by cloud sync.':''))) {
        await removeFile(db, remove);
        status.textContent = 'Offline copy removed.';
        await render();
      }
    } else {
      await saveCopy(activeKey);
      await render();
    }
  } catch (error) { status.textContent = error.message; }
  finally { busy = false; button.disabled = false; }
});

reader.addEventListener('close', () => { if (!reader.open) releaseReader(); });
window.addEventListener('pagehide', () => { clearKey(); root.replaceChildren(); });
window.addEventListener('pageshow', event => { if (event.persisted && db) lock(); });

async function start() {
  if (!supported()) throw Error('Offline files require trusted HTTPS or localhost and encrypted browser storage.');
  db = await openOutbox('pocketpc-offline-files-v1');
  await render();
  if ('serviceWorker' in navigator) {
    await navigator.serviceWorker.register(cloudMode?'/cloud-sw.js':'/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const cached = await caches.match('/offline-files.js');
    ready = Boolean(cached);
    if (!busy && !key) await render();
  }
}
start().catch(error => {
  root.removeAttribute('aria-busy');
  if (!db) root.innerHTML = '<section class="receive-panel"><h1>Offline files unavailable</h1></section>';
  status.textContent = error.message;
});
