import { remoteSessionAction, reconnectDelay } from './session-policy.js';
import {receiverPairUrl,receiverCodeFromUrl,qrSvg} from './qr-pairing.js';
const samples = [
  { id: 'wing', name: 'Wing Layout.pdf', folder: 'RC Plane', mime: 'application/pdf', url: '/samples/wing.pdf' },
  { id: 'checklist', name: 'Workshop Checklist.pdf', folder: 'Workshop', mime: 'application/pdf', url: '/samples/checklist.pdf' },
  { id: 'notes', name: 'Build Notes.txt', folder: 'RC Plane', mime: 'text/plain', offline: true },
];
const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const reader = document.querySelector('#document-viewer');
const status = document.querySelector('#status');
const connectionNote = document.querySelector('#connection-note');
const path = location.pathname;
const pageNames = ['Home', 'Files', 'Drop', 'My PC'];
const state = { page: 'Home', folder: '', query: '', sort: 'name', fileLayout: 'list', category: 'all', favoriteOnly: false, files: [...samples], activity: [], jobs: [], receiver: null, selected: new Set(), system: null,
  sync: { configured: false, state: 'not-configured', folder: null, synced: 0, skipped: 0, lastScan: null, issues: [] } };
const moveSaveTargets = new Map();
const stored = (type, key) => { try { return window[type].getItem(key); } catch { return null; } };
const storeValue = (type, key, value) => { try { window[type].setItem(key, value); } catch {} };
const clearValue = (type, key) => { try { window[type].removeItem(key); } catch {} };
let owner = stored('localStorage', 'pocketpc.owner') ?? stored('sessionStorage', 'pocketpc.owner');
let localOwnerBound=Boolean(owner&&stored('localStorage','pocketpc.owner')===owner);
let cachedWorkspace=null;
let pendingEnrollment = stored('sessionStorage', 'pocketpc.enrollment');
let enrollmentTimer;
let receiverId = stored('sessionStorage', 'pocketpc.receiver');
let polling = false;
let pollTimer;
let pollFailures=0;
let workspaceConnected=true;
let lastWorkspaceRefresh=null;
let retryAfter=0;
let sendingReturn = false;
let creatingReceiver = false;
let previewUrl;
let previewRequest = 0;
let guestFile;
let statusTimeout;
let lastOpened = stored('sessionStorage', 'pocketpc.lastOpened');
let pendingFileRender = false;
let remoteLastInteraction=Date.now();
for(const name of ['pointerdown','keydown','touchstart']){
  window.addEventListener(name,event=>{if(event.isTrusted)remoteLastInteraction=Date.now()},{passive:true});
}
function checkSharedCredential(){
  if(path==='/'&&owner&&localOwnerBound&&!state.privateRemote&&stored('localStorage','pocketpc.owner')!==owner){
    forgetOwner();
    return true;
  }
  return false;
}
function retryConnection(){
  if(checkSharedCredential())return;
  if(pollTimer && !document.hidden){
    if(path==='/' && owner && lastWorkspaceRefresh && Date.now()-lastWorkspaceRefresh>10000)setConnection(false);
    void poll(true);
  }
}
document.addEventListener('visibilitychange',retryConnection);
window.addEventListener('online',retryConnection);
window.addEventListener('offline',()=>{if(pollTimer)setConnection(false);});
window.addEventListener('storage',event=>{
  if(event.key!=='pocketpc.owner'&&event.key!==null)return;
  try{if(event.storageArea!==window.localStorage)return;}catch{return;}
  checkSharedCredential();
});
// A cached history entry must not display a prior authenticated workspace before revalidation.
window.addEventListener('pagehide',event=>{
  if(event.persisted&&path==='/'&&owner){
    cachedWorkspace={credential:owner,local:localOwnerBound};
    forgetOwner({preserveStored:true});
  }
});
window.addEventListener('pageshow',event=>{
  if(!event.persisted||!cachedWorkspace)return;
  const previous=cachedWorkspace;cachedWorkspace=null;
  const storedCredential=stored(previous.local?'localStorage':'sessionStorage','pocketpc.owner');
  if(storedCredential===previous.credential)location.reload();
  else clearValue('sessionStorage','pocketpc.owner');
});
const params = new URLSearchParams(location.search);
let scannedRecipient=path==='/'?receiverCodeFromUrl(location.href,location.origin):null;
if(scannedRecipient)history.replaceState(history.state,'',location.pathname+location.search);
function shareQr(url,label){
  return '<div class="qr-card" role="img" aria-label="'+escape(label)+'">'+qrSvg(url)+'</div>';
}
const embedded = params.has('embedded');
const receiverPath = embedded ? '/receive?embedded=1' : '/receive';
const sendPath = embedded ? '/?page=drop&embedded=1' : '/?page=drop';
const guestId = params.get('drop');
const byId = id => state.files.find(file => file.id === id);
const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const kind = file => (file.name.split('.').pop() || 'FILE').toUpperCase();
const acceptedFiles = '.pdf,.txt,.csv,.md,.png,.jpg,.jpeg,.webp,.gif,.bmp,.heic,.docx,.xlsx,.pptx,.zip,.rar,.7z,.mp3,.wav,.mp4,.mov';
const fileKinds = 'Documents, photos, audio, video and supported archives';
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const demoFiles = () => state.shared || state.sync.configured ? [] : samples;
const size = bytes => bytes === 0 ? '0 B' : bytes >= 1024 * 1024 ? (bytes / (1024 * 1024)).toFixed(1) + ' MB' : Math.max(1, Math.ceil(bytes / 1024)) + ' KB';
const icon = name => '<span aria-hidden="true" class="nav-icon icon-' + name + '"></span>';
const icons = { Home: 'home', Files: 'files', Drop: 'drop', 'My PC': 'pc' };
const offlineFilesAvailable = () => state.shared && state.authenticator && state.role === 'owner' &&
  window.isSecureContext && window.crypto?.subtle && window.indexedDB;

function message(text) {
  clearTimeout(statusTimeout);
  const target = reader.open && !dialog.open ? reader.querySelector('.reader-status') : status;
  target.textContent = text;
  statusTimeout = setTimeout(() => { target.textContent = ''; }, 6500);
}

function updateDialogViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  dialog.style.setProperty('--viewport-height', viewport.height + 'px');
  dialog.style.setProperty('--viewport-top', viewport.offsetTop + 'px');
}

function releasePreview() {
  if (!previewUrl) return;
  URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
}

window.visualViewport?.addEventListener('resize', updateDialogViewport);
window.visualViewport?.addEventListener('scroll', updateDialogViewport);
reader.addEventListener('close', () => {
  if (reader.open) return;
  reader.replaceChildren();
  releasePreview();
});

function openDialog(markup, { focusHeading = false } = {}) {
  dialog.className = '';
  dialog.innerHTML = '<div class="dialog-body">' + markup +
    '<form method="dialog"><button class="close" aria-label="Close dialog">×</button></form></div>';
  const heading = dialog.querySelector('h2');
  heading.id = 'dialog-title';
  heading.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', heading.id);
  updateDialogViewport();
  if (!dialog.open) dialog.showModal();
  const input=[...dialog.querySelectorAll('input:not([readonly]):not([disabled]):not([type=hidden])')]
    .find(field=>!field.closest('details:not([open])'));
  ((focusHeading?null:input)??heading).focus({preventScroll:true});
}

function sessionChangedError(){
  return Object.assign(new Error('Workspace session ended.'),{code:'SESSION_CHANGED'});
}
async function api(url, options = {}, authenticated = false) {
  const credential=authenticated?owner:null;
  const checkSession=()=>{if(authenticated&&(!credential||owner!==credential))throw sessionChangedError();};
  checkSession();
  const headers = { ...options.headers };
  if (authenticated) headers.Authorization = 'Bearer ' + credential;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? (options.body ? 120000 : 20000));
  try {
    const response = await fetch('/api/' + url, { ...options, headers, signal: controller.signal });
    checkSession();
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      checkSession();
      const error = new Error(body.error ?? 'PocketPC could not complete the request.');
      error.status = response.status;
      throw error;
    }
    const result=await (response.headers.get('Content-Type')?.includes('application/json') ? response.json() : response.blob());
    checkSession();
    return result;
  } catch (error) {
    checkSession();
    if (error.name === 'AbortError') throw new Error('Connection timed out. Check that your PC is running and reachable.');
    throw error;
  } finally { clearTimeout(timeout); }
}

async function getOwner() {
  const config = await api('config');
  state.shared = config.shared;
  state.deviceApproval = Boolean(config.deviceApproval);
  state.authenticator = Boolean(config.authenticator);
  state.privateRemote=Boolean(config.privateRemote);
  if(state.privateRemote){owner=stored('sessionStorage','pocketpc.owner');localOwnerBound=false;clearValue('localStorage','pocketpc.owner');}
  state.vault = Boolean(config.vault);
  state.relay = Boolean(config.relay);
  state.passkeys = Boolean(config.passkeys && window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
  if (owner) {
    try { return await api('files', {}, true); }
    catch (error) { if (error.status !== 401) throw error; clearOwnerCredential(); }
  }
  if (config.shared) return null;
  await signIn();
  return [];
}

async function signIn(key, code) {
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  if (code) headers['X-PocketPC-Code'] = code;
  const response = await api('owner', { method: 'POST', headers });
  if (response.pending) {
    pendingEnrollment = response.token;
    storeValue('sessionStorage', 'pocketpc.enrollment', pendingEnrollment);
    return response;
  }
  rememberOwner(response.token);
  return response;
}

function rememberOwner(token) {
  owner = token;
  if(state.privateRemote)clearValue('localStorage','pocketpc.owner');
  else storeValue('localStorage', 'pocketpc.owner', owner);
  localOwnerBound=!state.privateRemote&&stored('localStorage','pocketpc.owner')===owner;
  storeValue('sessionStorage', 'pocketpc.owner', owner);
  remoteLastInteraction=Date.now();
}

function clearEnrollment() {
  clearTimeout(enrollmentTimer);
  pendingEnrollment = null;
  clearValue('sessionStorage', 'pocketpc.enrollment');
}

function renderEnrollment(code) {
  app.className = 'guest';
  app.innerHTML = '<section class="receive-panel"><h1>Approve this device</h1><p>On your PC, open a second terminal in the PocketPC project folder. Run:</p>' +
    '<code class="approval-command">npm.cmd run devices -- approve ' + escape(code || 'CODE') + '</code><p>Compare the code on your phone before approving.</p>' +
    '<output class="code">' + escape(code || '…') + '</output><p id="approval-status" role="status">Waiting for your PC approval…</p><button class="secondary" data-cancel-enrollment>Cancel request</button></section>';
}

async function pollEnrollment() {
  const credential = pendingEnrollment;
  if (!credential) return;
  try {
    const result = await api('enrollment', { headers: { Authorization: 'Bearer ' + credential } });
    if (pendingEnrollment !== credential) return;
    if (result.pending) {
      if (!app.querySelector('#approval-status') || app.querySelector('output')?.textContent !== result.code) renderEnrollment(result.code);
    } else {
      rememberOwner(credential);
      clearEnrollment();
      try { await startOwner(); beginPolling(); }
      catch (error) {
        if (error.status === 401) forgetOwner();
        else {
          app.className = 'guest';
          app.innerHTML = '<section class="receive-panel"><h1>Device approved</h1><p>' + escape(error.message) + '</p><a href="/" class="primary">Reconnect</a></section>';
        }
      }
      return;
    }
  } catch (error) {
    if (pendingEnrollment !== credential) return;
    if (error.status === 404) { clearEnrollment(); renderSignIn(); message(error.message); return; }
    const note = app.querySelector('#approval-status');
    if (note) note.textContent = 'Connection interrupted. Retrying…';
  }
  if (pendingEnrollment === credential) enrollmentTimer = setTimeout(pollEnrollment, 2000);
}

const fromBase64url = value => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(value.length/4)*4, '=')), char => char.charCodeAt(0));
const toBase64url = value => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const jsonOptions = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function credentialJson(credential, registering) {
  if (!credential) throw new Error('No passkey was selected.');
  if (typeof credential.toJSON === 'function') return credential.toJSON();
  const response = credential.response;
  return { id: credential.id, rawId: toBase64url(credential.rawId), type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(), authenticatorAttachment: credential.authenticatorAttachment,
    response: { clientDataJSON: toBase64url(response.clientDataJSON), ...(registering ?
      { attestationObject: toBase64url(response.attestationObject), transports: response.getTransports?.() ?? [] } :
      { authenticatorData: toBase64url(response.authenticatorData), signature: toBase64url(response.signature), userHandle: response.userHandle ? toBase64url(response.userHandle) : null }) } };
}
async function passkeySignIn() {
  const { options, requestId } = await api('passkeys/login-options', { method: 'POST' });
  const publicKey = { ...options, challenge: fromBase64url(options.challenge) };
  if (options.allowCredentials) publicKey.allowCredentials = options.allowCredentials.map(item => ({...item,id:fromBase64url(item.id)}));
  const result = await navigator.credentials.get({ publicKey });
  const session = await api('passkeys/login', jsonOptions({ requestId, response: credentialJson(result,false) }));
  rememberOwner(session.token);
  await startOwner();
  beginPolling();
}

function signInHelp() {
  const authenticator = state.authenticator ?
    '<p>Use the six-digit code from the PocketPC entry in your authenticator app, or one of the recovery codes saved when you set it up. Each recovery code works once.</p>' :
    '<p>Optional extra protection: stop PocketPC on the PC, then open <strong>PocketPC tools.cmd</strong> and choose <strong>3. Manage authentication</strong> (from a source folder: <code>npm.cmd run auth</code>). It shows a setup key for your authenticator app and one-time recovery codes.</p>';
  return '<details class="sign-in-help"><summary>Where do I find ' + (state.authenticator ? 'the key and codes' : 'the key') + '?</summary>' +
    '<p>On your PC, open the private settings file and copy the value of <code>workspaceKey</code>:</p>' +
    '<ul><li>Installed PocketPC: <code>%LOCALAPPDATA%\\PocketPC\\data\\config.json</code></li><li>Source folder: <code>.pocketpc\\config.json</code></li></ul>' +
    '<p>Setup (<strong>Setup PocketPC.cmd</strong> or <code>npm.cmd run setup</code>) also prints the key when you save your settings. Keep it private.</p>' + authenticator + '</details>';
}

function renderSignIn() {
  if (state.deviceApproval && pendingEnrollment) { renderEnrollment(); void pollEnrollment(); return; }
  app.className = 'guest';
  app.innerHTML = '<header class="workspace-head"><h1>Connect workspace</h1></header>' +
    '<section class="receive-panel"><h2>Workspace key</h2><p>Enter the key configured on your PC to open its shared workspace.</p>' +
    '<form id="sign-in"><label for="workspace-key">Key</label><input id="workspace-key" name="key" type="password" autocomplete="current-password" required>' +
    (state.authenticator ? '<label for="auth-code">Authenticator or recovery code</label><input id="auth-code" name="code" type="password" autocomplete="one-time-code" required maxlength="22"><p class="muted">Enter the current six-digit code from your authenticator, or a one-time recovery code. No PC approval is required.</p>' : '') +
    '<p role="alert"></p><button class="primary" type="submit">Connect</button></form>' + signInHelp() + (state.passkeys ? '<button class="secondary" id="passkey-sign-in">Sign in with a passkey</button>' : '') + '<p class="muted"><a href="/connect">Check this connection without signing in</a></p>'+(state.privateRemote?'<p class="muted">Private remote sessions expire after inactivity or a day. Sign in again with your passkey or authenticator; no PC approval is needed.</p>':'')+'</section>';
  const passkeyButton = app.querySelector('#passkey-sign-in');
  if (passkeyButton) passkeyButton.addEventListener('click', async () => {
    passkeyButton.disabled = true;
    try { await passkeySignIn(); } catch (error) { app.querySelector('#sign-in [role=alert]')?.replaceChildren(error.message); }
    finally { passkeyButton.disabled = false; }
  });
  const form = app.querySelector('#sign-in');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = form.querySelector('input');
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const code = form.querySelector('#auth-code');
      const response = await signIn(input.value.trim(), code?.value.trim());
      input.value = '';
      if (response.pending) { renderEnrollment(response.code); void pollEnrollment(); return; }
      state.files = [...samples, ...await api('files', {}, true)];
      await startOwner();
      beginPolling();
    } catch (error) { form.querySelector('[role="alert"]').textContent = error.message; }
    finally { button.disabled = false; }
  });
}

async function startOwner() {
  const snapshot = await api('workspace-state', {}, true);
  state.role = snapshot.role;
  if (state.role === 'viewer') state.page = 'Files';
  else if (params.get('page') === 'drop') state.page = 'Drop';
  state.sync = snapshot.sync;
  state.files = [...demoFiles(), ...snapshot.files];
  state.jobs = snapshot.jobs ?? [];
  state.activity = snapshot.activity ?? [];
  setConnection(true);
  renderOwner();
}

function syncLabel(file) {
  if(!workspaceConnected)return file.syncState==='queued'?'Last known: pending PC save':'Last known file / PC connection unavailable';
  return ({ synced: 'Synced to PC', cached: 'Copy saved in PocketPC', missing: 'Source missing - copy retained', queued: 'Waiting to save to PC' })[file.syncState] ?? '';
}

function syncClass(file) {
  if(!workspaceConnected)return 'offline-copy';
  return file.syncState==='synced'?'sync-ok':file.syncState==='cached'?'saved-copy':'offline-copy';
}

function syncSummary() {
  const sync = state.sync;
  if (!workspaceConnected) return 'PC connection unavailable / last known workspace';
  if (!sync.configured) return 'Folder sync off';
  if (sync.state === 'paused') return 'Synchronization paused';
  if (sync.state === 'scanning') return 'Scanning folder…';
  if (sync.state === 'unavailable') return 'Folder unavailable';
  const folders = sync.folders ?? [sync];
  const count = folders.filter(folder => folder.state === 'online').length;
  const unavailable = folders.length-count;
  const suffix = unavailable ? ' / '+unavailable+' not online' : '';
  if (sync.liveBrowse) return (sync.indexed ?? 0) + ' files on PC / on-demand access' + suffix;
  return sync.synced + (sync.synced === 1 ? ' file synced' : ' files synced') + ' / ' + count + (count === 1 ? ' folder online' : ' folders online') + suffix;
}

function desktopStatusTone(){
  return !workspaceConnected?'offline':state.sync.state==='online'?'online':'waiting';
}
function updateSyncSummary(){
  const summary=app.querySelector('#sync-summary');
  if(!summary)return;
  const desktop=summary.classList.contains('desktop-sync');
  summary.textContent=(desktop&&workspaceConnected?'Connected / ':'')+syncSummary();
  if(desktop)summary.dataset.tone=desktopStatusTone();
}
function lastSeenText(){
  return lastWorkspaceRefresh ? 'Last verified: '+new Date(lastWorkspaceRefresh).toLocaleTimeString() : 'No verified workspace status.';
}
function refreshWorkspaceConnectionLabels() {
  updateSyncSummary();
  const libraryMeta=app.querySelector('.library-result-meta span:last-child');
  if(libraryMeta)libraryMeta.textContent=workspaceConnected?'Copies stored in PocketPC':'Last-known metadata';
  refreshSyncPanels();
  refreshPcOverview();
  refreshPcReachability();
  for(const label of app.querySelectorAll('[data-file-sync]')){
    const file=byId(label.dataset.fileSync);
    if(!file)continue;
    label.textContent=syncLabel(file);
    label.hidden=!label.textContent;
    label.className=syncClass(file);
  }
}
function setConnection(connected) {
  const changed=path==='/'&&Boolean(owner&&state.role)&&workspaceConnected!==connected;
  if(path==='/' && owner && state.role){
    workspaceConnected=connected;
    if(connected)lastWorkspaceRefresh=Date.now();
    if(changed)refreshWorkspaceConnectionLabels();
    else refreshPcReachability();
  }
  connectionNote.hidden = connected;
  if (connected) {pollFailures=0;retryAfter=0;return;}
  if(!connectionNote.querySelector('button') || changed){
    const text=document.createElement('span');
    text.textContent=path==='/' ?
      'Cannot reach your PC. Displayed files and status are last-known metadata, not necessarily available offline. '+lastSeenText() :
      'Connection interrupted. Reconnecting automatically.';
    const retry=document.createElement('button');retry.type='button';retry.className='retry-connection';
    retry.textContent='Retry now';retry.addEventListener('click',()=>void poll(true));
    connectionNote.replaceChildren(text,retry);
    if(path==='/'&&offlineFilesAvailable()){
      for(const [href,title] of [['/offline-files','Open offline library'],['/offline','Open offline outbox']]){
        const link=document.createElement('a');link.href=href;link.className='retry-connection';link.textContent=title;
        connectionNote.append(link);
      }
    }
  }
}
function targetLabel(target){
  return target.folder+(!workspaceConnected?' (last known)':target.state&&target.state!=='online'?' (waiting for folder)':'');
}

function beginPolling() {
  remoteLastInteraction=Date.now();
  clearInterval(pollTimer);
  pollFailures=0;retryAfter=0;
  pollTimer = setInterval(poll, 1800);
}

function clearOwnerCredential(){
  const credential=owner;
  owner=null;localOwnerBound=false;
  // Never remove a newer credential that another tab has stored.
  if(credential&&stored('localStorage','pocketpc.owner')===credential)clearValue('localStorage','pocketpc.owner');
  clearValue('sessionStorage','pocketpc.owner');
}
function forgetOwner({preserveStored=false}={}) {
  clearInterval(pollTimer);
  pollTimer=undefined;
  pollFailures=0;retryAfter=0;
  if(preserveStored){owner=null;localOwnerBound=false;}else clearOwnerCredential();
  clearEnrollment();
  scannedRecipient=null;
  clearValue('sessionStorage', 'pocketpc.lastOpened');
  ++previewRequest;
  state.files = [];
  state.activity = [];
  state.jobs = [];
  moveSaveTargets.clear();
  state.system = null;
  state.sync={configured:false,state:'not-configured',folder:null,synced:0,skipped:0,lastScan:null,issues:[]};
  currentLiveFiles=[];
  liveSearch={q:'',folder:'',offset:0,category:'all',sort:'name'};
  pendingFileRender=false;
  state.selected.clear();
  state.role = undefined;
  workspaceConnected=true;lastWorkspaceRefresh=null;connectionNote.replaceChildren();
  state.page = 'Home';
  state.fileLayout='list';
  state.folder = '';
  state.query = '';
  lastOpened = null;
  // Remove sensitive markup immediately, even if a dialog was already closed.
  // Delayed close events must not retain an old vault credential or wipe a new dialog.
  const vaultCredential=vaultDialogToken;
  vaultDialogToken=null;vaultCopyId=null;clearTimeout(vaultExpiryTimer);
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
  if (reader.open) reader.close();
  reader.replaceChildren();releasePreview();
  clearTimeout(statusTimeout);status.textContent='';
  if(vaultCredential)void api('vault/lock',{method:'POST',headers:{Authorization:'Bearer '+vaultCredential}}).catch(()=>{});
  setConnection(true);
  renderSignIn();
}

function moveSaveControls(job) {
  const targets = job.blocked ? (state.sync.targets ?? []).filter(target => target.folder !== job.folder) : [];
  if (!targets.length) return '';
  const preferred = moveSaveTargets.get(job.id);
  const selected = targets.find(target => target.id === preferred)?.id ?? (!preferred && targets.length === 1 ? targets[0].id : '');
  const options = targets.map(target => '<option value="' + escape(target.id) + '"' + (target.id === selected ? ' selected' : '') + '>' + escape(targetLabel(target)) + '</option>').join('');
  return '<div class="actions"><select aria-label="Another PC folder" data-move-target="' + escape(job.id) + '"><option value="" disabled' + (!selected ? ' selected' : '') + '>Choose a folder</option>' + options + '</select><button class="secondary" data-move-save="' + escape(job.id) + '">Save there instead</button></div>';
}

function pcSaves() {
  const freshness=workspaceConnected?'':'<p class="muted">Last-known save state. '+escape(lastSeenText())+'</p>';
  return freshness+(state.jobs.length ? '<ul class="pc-saves">' + state.jobs.map(job => '<li><strong>' + escape(job.finalName || job.name) + '</strong><small class="' + (job.state === 'saved' ? 'sync-ok' : 'offline-copy') + '">' + escape(job.folder) + ' / ' + escape(job.state === 'saved' ? 'Saved to PC' : job.error || 'Waiting for the selected PC folder') + '</small>' + moveSaveControls(job) + '</li>').join('') + '</ul>' : '<p class="muted">No PC saves yet.</p>');
}

function refreshSyncPanels() {
  for(const [selector,markup] of [['#pc-saves',pcSaves],['#sync-details',syncDetails]]){
    const panel=app.querySelector(selector);
    if(!panel)continue;
    const focused=captureWorkspaceFocus(panel);
    panel.innerHTML=markup();
    restoreWorkspaceFocus(panel,focused,app.querySelector('.dock [aria-current="page"]'));
  }
}

function syncDetails() {
  const sync = state.sync;
  const freshness=workspaceConnected?'':'<p class="muted">Last-known folder and save state. '+escape(lastSeenText())+'</p>';
  if (!sync.configured) return freshness+'<p>Choose a folder on your PC to enable synchronization. Synced data stays in PocketPC.</p>';
  const folders = sync.folders ?? [sync];
  return freshness+`<div class="sync-folders">${folders.map(folder => {
    const when = folder.lastScan ? new Date(folder.lastScan).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'Waiting for scan';
    return '<div class="sync-folder"><strong>' + escape(folder.folder) + '</strong><small>' + (folder.writeback ? 'Read & copy' : 'Read-only') + ' / ' + escape(folder.state) + ' / ' + folder.synced + ' synced / ' + folder.skipped + ' skipped</small><small>Last scan: ' + when + '</small>' +
    (folder.id && !folder.excluded ? '<button class="secondary" data-exclude-folder="' + escape(folder.id) + '">Pause folder</button>' : '') +
    (folder.issues.length ? '<ul class="sync-issues">' + folder.issues.map(issue => '<li><strong>' + escape(issue.name) + '</strong><small>' + escape(issue.reason) + '</small></li>').join('') + '</ul>' : '') + '</div>';
  }).join('')}</div>
    ${sync.exclusions?.length ? '<h3>Paused folders</h3><div class="sync-folders">' + sync.exclusions.map(folder => '<div class="sync-folder"><strong>' + escape(folder.folder) + '</strong><button class="secondary" data-include-folder="' + escape(folder.id) + '">Resume folder</button></div>').join('') + '</div>' : ''}
    ${sync.discoveryLimited ? '<p class="muted">Folder or live-file discovery limit reached. Some entries are not included.</p>' : ''}
    <p>${sync.writeback ? 'Save to PC is enabled. Files are written as new copies, never overwritten.' : 'Read-only mode. Files are not written to Windows.'}</p>`;
}

function systemOverview() {
  if (!state.system?.pc) return '<p class="muted">Waiting for PC information.</p>';
  const freshness=workspaceConnected?'':'<p class="muted">Last reported PC information; not current.</p>';
  const pc=state.system.pc;
  const gb=bytes=>(bytes/1024**3).toFixed(1)+' GB';
  const used=Math.max(0,pc.memoryTotal-pc.memoryFree);
  const ratio=Math.round(Math.min(1,Math.max(0,used/(pc.memoryTotal||1)))*100);
  return freshness+`<div class="pc-hardware"><div><small>System</small><strong>${escape(pc.platform==='win32'?'Windows':pc.platform)} / ${escape(pc.architecture)}</strong></div>
    <div><small>Processor</small><strong>${escape(pc.cpu)}</strong><small>${pc.logicalCores} logical cores</small></div>
    <div><small>Memory</small><strong>${gb(used)} / ${gb(pc.memoryTotal)}</strong><progress value="${ratio}" max="100" aria-label="Memory usage"></progress></div>
    <div><small>PC uptime</small><strong>${Math.floor(pc.uptimeSeconds/3600)}h ${Math.floor(pc.uptimeSeconds/60)%60}m</strong></div></div>`;
}
function workspaceStorageOverview(){
  const storage=state.system?.workspace;
  if(!storage)return '<p class="muted">Waiting for workspace storage information.</p>';
  const ratio=Math.min(1,Math.max(0,storage.bytes/(storage.byteLimit||1)))*100;
  const capacity=bytes=>bytes>=1024**3?(bytes/1024**3).toFixed(1)+' GB':size(bytes);
  return `<div class="pc-quota-top"><strong>${capacity(storage.bytes)} <small>used</small></strong><span>${capacity(storage.byteLimit)} limit</span></div>
    <progress value="${ratio}" max="100" aria-label="Workspace storage usage"></progress>
    <div class="pc-quota-meta"><span>${storage.files} of ${storage.fileLimit} files</span><span>${capacity(Math.max(0,storage.byteLimit-storage.bytes))} remaining</span></div>
    <p class="muted">${workspaceConnected?'PocketPC workspace quota, not Windows disk capacity.':'Last-known workspace quota; not current.'}</p>`;
}
function refreshPcOverview(){
  const hardware=app.querySelector('#system-overview');
  if(hardware)hardware.innerHTML=systemOverview();
  const storage=app.querySelector('#pc-storage-overview');
  if(storage)storage.innerHTML=workspaceStorageOverview();
}
function pcReachability(){
  return !workspaceConnected?'Unavailable':lastWorkspaceRefresh?'Reachable':'Checking';
}
function refreshPcReachability(){
  const badge=app.querySelector('#pc-reachability');
  if(badge){badge.textContent=pcReachability();badge.dataset.tone=!workspaceConnected?'offline':lastWorkspaceRefresh?'online':'waiting';}
  const when=app.querySelector('#pc-last-verified');
  if(when)when.textContent=lastSeenText();
}
function pcSetting(iconName,title,detail,action,link=false){
  const inner=`<span class="pc-setting-icon">${icon(iconName)}</span><span class="pc-setting-text"><strong>${escape(title)}</strong><small>${escape(detail)}</small></span>${icon('next')}`;
  return link?`<a class="secondary pc-setting" href="${escape(action)}">${inner}</a>`:`<button class="secondary pc-setting" ${action}>${inner}</button>`;
}
function pcDashboard(){
  const auth=state.authenticator?'Authenticator sign-in enabled.':state.deviceApproval?'New devices require PC approval.':'Workspace key access is enabled.';
  const group=(title,rows)=>`<section class="pc-settings-group"><h2>${title}</h2><div class="pc-settings-rows">${rows}</div></section>`;
  const offline=offlineFilesAvailable()?pcSetting('download','Offline files','Encrypted copies saved on this device','/offline-files',true):'';
  const outbox=state.authenticator&&window.isSecureContext&&window.indexedDB?pcSetting('inbox','Offline outbox','Queue encrypted copies to send later','/offline',true):'';
  const settings=state.shared?`<div class="pc-manage">
    ${group('Device & connection',pcSetting('files','Manage sync & storage','Pause sync and manage retained copies','data-storage')+
      pcSetting('pc','Connected devices','Review and disconnect browser sessions','data-devices')+
      pcSetting('link','Connection','Workspace address and authorized network','data-connection')+
      pcSetting('download','Install app','Install on supported browsers','data-install-app')+
      (state.relay&&state.role==='owner'?pcSetting('link','Relay status','Advanced connection diagnostics','data-relay-status'):''))}
    ${group('Privacy & security',(state.passkeys?pcSetting('lock','Passkeys','Create, review or revoke sign-in credentials','data-passkeys'):'')+
      (state.vault?pcSetting('lock','Private vault','Separate encrypted copies, not PC originals','data-vault'):'')+
      pcSetting('files','Activity log','Recent workspace events','data-audit')+
      pcSetting('back','Disconnect this device','End this browser session','data-disconnect'))}
    <p class="pc-auth-note">${escape(auth)}</p>
    ${offline||outbox?group('Offline access',offline+outbox):'<section class="pc-settings-group"><h2>Offline access</h2><p class="muted">Encrypted device-local access requires authenticator sign-in and a supported secure browser.</p></section>'}
    </div>`:'';
  return `<div class="pc-dashboard">
    <section class="pc-hero" aria-label="Home PC status">
      <div class="pc-hero-top"><span class="pc-hero-symbol">${icon('pc')}</span><div><h2>Home PC</h2><p>Personal workspace</p></div><span id="pc-reachability" class="pc-reachability" data-tone="${!workspaceConnected?'offline':lastWorkspaceRefresh?'online':'waiting'}">${pcReachability()}</span></div>
      <div class="pc-hero-meta"><div><small>Synchronization</small><strong id="sync-summary">${escape(syncSummary())}</strong></div><div><small>Connection freshness</small><strong id="pc-last-verified">${escape(lastSeenText())}</strong></div></div>
    </section>
    <section class="pc-detail-panel pc-saves-returns"><h2>PC saves &amp; returns</h2><div id="pc-saves">${pcSaves()}</div><h3>Returns</h3><div id="activity">${activity()}</div></section>
    <section class="pc-quota"><div class="section-title"><h2>Workspace storage</h2></div><div id="pc-storage-overview">${workspaceStorageOverview()}</div></section>
    ${settings}
    <div class="pc-details">
      <section class="pc-detail-panel"><h2>PC overview</h2><div id="system-overview">${systemOverview()}</div>
      ${state.shared&&state.sync.configured?'<div class="pc-detail-actions"><button class="secondary" data-disk-capacity>PC disk space</button><button class="secondary" data-pc-copies>PC copy jobs</button></div>':''}</section>
      <section class="pc-detail-panel"><h2>Approved folders</h2><div id="sync-details">${syncDetails()}</div></section>
      <section class="pc-detail-panel"><h2>About PocketPC</h2><p class="project-credit-inline">PocketPC · Originally developed by danuiipro.</p><a href="https://github.com/danuiipro/PocketPC" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Source and license (AGPL-3.0)</a></section>
    </div>
  </div>`;
}
async function refreshSystem(snapshot) {
  const credential = owner;
  const next = snapshot ?? await api('system', {}, true);
  if (owner !== credential) return;
  state.system = next;
  refreshPcOverview();
}

function emptyFiles() {
  if (!state.sync.liveBrowse) return '<p class="empty">No matching files.</p>';
  const filtered = state.query.trim() || state.favoriteOnly || state.category !== 'all';
  const title = filtered ? 'No matching files.' : 'No copies stored in PocketPC here yet.';
  const note = 'Files on your PC are not copied here automatically.';
  // Home already has its own buttons for opening PC files.
  if (state.page === 'Home') return '<p class="empty">' + title + ' ' + note + '</p>';
  return '<div class="empty live-empty"><p><strong>' + title + '</strong> ' + note + '</p><button class="primary" id="empty-live-files" data-live-files data-from-view>Browse PC live</button></div>';
}

function fileRows(list, choose = false) {
  if (!list.length) return emptyFiles();
  return list.map(file => `
    <article class="file-row">
      <button class="file-open" data-${choose ? 'select-drop' : 'preview'}="${file.id}" ${choose ? 'aria-pressed="' + state.selected.has(file.id) + '"' : ''}>
        ${choose ? '<span class="select-mark" aria-hidden="true">' + (state.selected.has(file.id) ? '✓' : '') + '</span>' : ''}
        <span class="file-icon type-${kind(file).toLowerCase()}">${kind(file)}</span>
        <span class="file-label"><strong>${file.favorite ? '<span class="file-star" aria-label="Favorite">★ </span>' : ''}${escape(file.name)}</strong><small>${escape(file.folder)}${file.offline ? ' <span class="offline-copy">· Waiting for PC</span>' : ''}</small>
        <small data-file-sync="${escape(file.id)}" class="${syncClass(file)}" ${syncLabel(file)?'':'hidden'}>${syncLabel(file)}</small></span>
      </button>
      ${file.size ? `<span class="file-state">${size(file.size)}</span>` : ''}
      ${choose ? '' : `<button class="icon-btn" data-file-actions="${file.id}" aria-label="Actions for ${escape(file.name)}" title="File actions">•••</button>`}
    </article>`).join('');
}

function activity() {
  const entries = state.activity.filter(session => session.returned);
  if (!entries.length) return '<div class="inbox-empty">' + icon('inbox') +
    '<div><strong>Nothing to review</strong><small>Returned documents and requested files appear here.</small></div></div>';
  return entries.map(session => `
    <article class="file-row"><div class="file-open">
    <span class="file-icon type-${kind(session.returned).toLowerCase()}">${kind(session.returned)}</span>
    <span class="file-label"><strong>${escape(session.returned.name)}</strong>
    <small>${escape(session.returned.folder)} / ${session.pcWrite?.state === 'saved' ? 'Saved to PC' : session.pcWrite ? 'PC save queued' : session.approved ? 'Saved to workspace' : 'Awaiting approval'}</small></span></div>
    ${session.approved ? `<button class="secondary" data-download="${session.id}">Download</button>` :
    `<button class="secondary" data-approve="${session.id}">Review</button>`}</article>`).join('');
}

function nav() {
  return `<nav class="dock" aria-label="Workspace">${pageNames.filter(label => state.role !== "viewer" || label === "Files").map(label =>
    `<button data-page="${label}" ${state.page === label ? 'aria-current="page"' : ''}>
    ${icon(icons[label])}<span>${label}</span></button>`).join('')}</nav>`;
}

function visibleFiles() {
  const query = state.query.trim().toLowerCase();
  const files = state.files.filter(file => (!state.folder || file.folder === state.folder || (query && file.folder.startsWith(state.folder + ' / '))) &&
    (!state.favoriteOnly || file.favorite) && (state.category === 'all' || groupOf(file) === state.category) &&
    (file.name.toLowerCase().includes(query) || file.folder.toLowerCase().includes(query)));
  if(state.sort==='recent')return files.reverse();
  return files.sort((a,b) => state.sort === 'size' ? (b.size ?? 0) - (a.size ?? 0) || a.name.localeCompare(b.name) :
    state.sort === 'type' ? kind(a).localeCompare(kind(b)) || a.name.localeCompare(b.name) : a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function groupOf(file) {
  if (file.mime.startsWith('image/')) return 'images';
  if (/^(audio|video)\//.test(file.mime)) return 'media';
  if (/\.(zip|rar|7z)$/i.test(file.name)) return 'archives';
  return 'documents';
}

function copyCount(count) {
  if (!count && state.sync.liveBrowse) return 'Open live from PC';
  return count + (count === 1 ? ' copy' : ' copies') + ' in PocketPC';
}

function folderNavigation() {
  const folders = [...new Set([...state.files.map(file => file.folder), ...(state.sync.folders ?? []).map(folder => folder.folder)])].filter(Boolean).sort();
  const parts = state.folder.split(' / ');
  const parent = parts.length > 2 ? parts.slice(0,-1).join(' / ') : '';
  const roots = folders.filter(folder => !folders.some(other => other !== folder && folder.startsWith(other + ' / ')));
  const children = state.folder ? folders.filter(folder => folder.startsWith(state.folder + ' / ') &&
    !folder.slice(state.folder.length + 3).includes(' / ')) : roots;
  if(state.page==='Files'){
    const cards=children.map(folder=>{
      const count=state.files.filter(file=>file.folder===folder||file.folder.startsWith(folder+' / ')).length;
      const label=folder.split(' / ').pop();
      return `<button class="library-location-card" data-folder="${escape(folder)}" title="${escape(folder)}" aria-pressed="false"><span class="library-folder-icon">${icon('files')}</span><span><strong>${escape(label)}</strong><small>${copyCount(count)}</small></span>${icon('next')}</button>`;
    }).join('');
    return `<div class="folder-breadcrumb"><button class="text-btn" data-folder="">All files</button>${state.folder?'<span> / </span><strong>'+escape(state.folder)+'</strong>':''}${state.folder&&state.role==='owner'&&!rootFolders().includes(state.folder)?'<button class="text-btn pin-folder" data-pin-folder="'+escape(state.folder)+'">Add to desktop</button>':''}</div>
      ${state.folder?`<button class="library-up text-btn" data-folder="${escape(parent)}">${icon('back')} Up one level</button>`:''}
      <div class="library-location-grid">${cards||'<p class="empty">No subfolders here.</p>'}</div>`;
  }
  const tab = (folder, label) => `<button class="folder-tab" data-folder="${escape(folder)}" aria-pressed="${state.folder === folder}">${icon('files')} ${escape(label)}</button>`;
  return `<div class="folder-breadcrumb"><button class="text-btn" data-folder="">All files</button>${state.folder ? '<span> / </span><strong>' + escape(state.folder) + '</strong>' : ''}</div><div class="folder-children">${state.folder ? tab(parent, 'Up one level') : ''}${children.map(folder => tab(folder, state.folder ? folder.slice(state.folder.length + 3) : folder)).join('')}</div>`;
}

function search(choose) {
  return `<div class="file-catalog"><aside class="catalog-folders" aria-label="Folders">
    <h2>Folders</h2><div id="folder-navigation">${folderNavigation()}</div>
    </aside><div class="catalog-content"><div class="tools">
    <label class="search"><span class="sr-only">Search files</span>${icon('search')}<input id="search" placeholder="Search files" value="${escape(state.query)}" autocomplete="off"></label>
    ${state.role === 'viewer' ? (state.sync.liveBrowse ? '<button class="secondary" data-live-files>Browse PC live</button>' : '') : choose ? '<button class="primary" data-send-selected ' + (state.selected.size ? '' : 'disabled') + '>Send selected (' + state.selected.size + ')</button>' + (state.sync.liveBrowse ? '<button class="secondary" data-live-files>Browse PC live</button>' : '') : '<button class="primary" data-add>' + (state.sync.targetReady ? 'Send to my PC' : 'Add files') + '</button><button class="secondary" data-new-note>New note</button>' + (state.sync.recursive ? '<button class="secondary" data-new-folder ' + (state.sync.targetReady ? '' : 'hidden') + '>New folder</button>' : '') + (state.sync.liveBrowse ? '<button class="secondary" data-live-files>Browse PC live</button>' : '')}</div>
    <div class="catalog-filters"><button class="secondary" data-favorites aria-pressed="${state.favoriteOnly}">${state.favoriteOnly ? '★ Favorites' : '☆ Favorites'}</button>
      <label><span class="sr-only">File type</span><select id="category">${[['all','All types'],['documents','Documents'],['images','Images'],['media','Audio & video'],['archives','Archives']].map(([key,label]) => `<option value="${key}" ${state.category === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label><span class="sr-only">Sort files</span><select id="sort">${[['name','Name'],['recent','Recently added'],['size','Largest'],['type','Type']].map(([key,label]) => `<option value="${key}" ${state.sort === key ? 'selected' : ''}>Sort: ${label}</option>`).join('')}</select></label></div>
    <div class="catalog-heading"><span id="result-count" role="status" aria-live="polite">${visibleFiles().length} files</span><span>${choose ? '' : 'Actions'}</span></div>
    <div id="file-list">${fileRows(visibleFiles(), choose)}</div></div></div>`;
}

/* The open folder can be browsed live on the PC without caching anything first. */
function liveHere(){
  const folder=state.folder&&state.sync.liveBrowse&&(state.sync.folders??[]).find(item=>item.id&&item.folder===state.folder&&item.state!=='paused');
  return folder&&visibleFiles().length?'<button type="button" class="secondary live-here" data-live-folder="'+escape(folder.id)+'">Browse this folder live on PC</button>':'';
}
const libraryCategories=[['all','All'],['documents','Docs'],['images','Images'],['media','Media'],['archives','Archives']];
function filesLibrary(){
  const ownerActions=state.role==='owner';
  return `<div class="library-explorer">
    <label class="search library-search"><span class="sr-only">Search files stored in PocketPC</span>${icon('search')}<input id="search" placeholder="Search files in PocketPC" value="${escape(state.query)}" autocomplete="off"></label>
    <div class="library-actions">${ownerActions?`<button class="primary" data-add>${state.sync.targetReady?'Send to my PC':'Add files'}</button>${state.shared?'<button class="secondary" data-storage>Sync & storage</button>':''}`:''}
    ${state.sync.liveBrowse?'<button class="secondary" data-live-files>Browse PC live</button>':''}
    ${ownerActions?'<button class="secondary" data-new-note>New note</button>':''}
    ${ownerActions&&state.sync.recursive?'<button class="secondary" data-new-folder '+(state.sync.targetReady?'':'hidden')+'>New folder</button>':''}</div>
    <section class="library-quick" aria-labelledby="quick-heading"><div class="section-title"><h2 id="quick-heading">Quick access</h2><small>Approved locations</small></div><div id="folder-navigation">${folderNavigation()}</div></section>
    <section class="library-results" aria-labelledby="library-heading">
      <div class="section-title"><h2 id="library-heading">${state.folder?escape(state.folder.split(' / ').pop()):'Workspace files'}</h2><label class="library-sort"><span class="sr-only">Sort files</span><select id="sort">${[['name','Name'],['recent','Recently added'],['size','Largest'],['type','Type']].map(([key,label])=>`<option value="${key}" ${state.sort===key?'selected':''}>Sort: ${label}</option>`).join('')}</select></label></div>
      <div class="library-toolbar"><div class="library-filters" aria-label="File type">${libraryCategories.map(([key,label])=>`<button data-file-category="${key}" aria-pressed="${state.category===key}">${label}</button>`).join('')}</div>
      <div class="library-view-controls"><button class="secondary library-favorites" data-favorites aria-pressed="${state.favoriteOnly}">Favorites</button><button class="secondary library-mode" data-file-layout="list" aria-label="List view" title="List view" aria-pressed="${state.fileLayout==='list'}"><span class="library-list-icon" aria-hidden="true"></span></button><button class="secondary library-mode" data-file-layout="grid" aria-label="Grid view" title="Grid view" aria-pressed="${state.fileLayout==='grid'}"><span class="library-grid-icon" aria-hidden="true"></span></button></div></div>
      <div class="library-result-meta"><span id="result-count" role="status" aria-live="polite">${visibleFiles().length} files</span><span>${workspaceConnected?'Copies stored in PocketPC':'Last-known metadata'}</span></div>
      <div id="live-here">${liveHere()}</div>
      <div id="file-list" class="${state.fileLayout==='grid'?'library-grid':''}">${fileRows(visibleFiles())}</div>
    </section>
  </div>`;
}

/* Spatial desktop. The arrangement is visual only: it never calls the server,
   never moves or renames PC files and never copies bytes. Only hashes, file ids,
   positions and the owner's own board names are remembered on this device. */
const DESK_KEY='pocketpc.desk';
const DESK_GAP=14;
let deskDrag=null;
let deskReturnRef=null;
let deskSkipClickUntil=0;
let deskObserver;
const deskHash=text=>{let a=0x811c9dc5,b=0x01000193;for(const char of text){const c=char.codePointAt(0);a=Math.imul(a^c,0x01000193);b=Math.imul(b^c,0x85ebca6b);}return (a>>>0).toString(16).padStart(8,'0')+(b>>>0).toString(16).padStart(8,'0');};
const folderRef=label=>'f:'+deskHash(label);
const validRef=ref=>typeof ref==='string'&&/^[fp]:[\w-]{1,128}$/.test(ref);
function loadDesk(){
  let saved=null;
  try{saved=JSON.parse(stored('localStorage',DESK_KEY));}catch{}
  const desk={v:1,mode:'free',view:'grid',sort:'kind',pos:{},undo:null,pins:[],boards:[]};
  if(!saved||typeof saved!=='object')return desk;
  const positions=source=>Object.fromEntries(Object.entries(source??{}).filter(([,at])=>Number.isFinite(at?.x)&&Number.isFinite(at?.y)).map(([ref,at])=>[ref,{x:Math.min(1,Math.max(0,at.x)),y:Math.min(6000,Math.max(0,at.y)),z:Number.isInteger(at.z)?at.z:1,h:Number.isFinite(at.h)?at.h:0}]));
  if(saved.mode==='ordered')desk.mode='ordered';
  if(saved.view==='list')desk.view='list';
  if(saved.sort==='name')desk.sort='name';
  desk.pos=positions(saved.pos);
  if(saved.undo)desk.undo=positions(saved.undo);
  if(Array.isArray(saved.pins))desk.pins=saved.pins.filter(validRef);
  if(Array.isArray(saved.boards))desk.boards=saved.boards.filter(board=>/^[a-f0-9]{32}$/.test(board?.id)&&typeof board.name==='string').map(board=>({id:board.id,name:board.name.slice(0,40),mode:board.mode==='free'?'free':'ordered',pos:positions(board.pos),items:Array.isArray(board.items)?board.items.filter(validRef):[]}));
  return desk;
}
function saveDesk(desk){storeValue('localStorage',DESK_KEY,JSON.stringify(desk));}
function folderLabels(){
  return [...new Set([state.sync.folder,...(state.sync.folders??[]).map(folder=>folder.folder),...state.files.map(file=>file.folder)].filter(Boolean))].sort();
}
function rootFolders(){
  const labels=folderLabels();
  return labels.filter(folder=>!labels.some(other=>other!==folder&&folder.startsWith(other+' / ')));
}
const filesIn=folder=>state.files.filter(file=>file.folder===folder||file.folder.startsWith(folder+' / '));
function resolveRef(ref){
  if(ref.startsWith('p:')){const file=byId(ref.slice(2));return file?{ref,type:'file',file,name:file.name}:null;}
  const label=folderLabels().find(folder=>folderRef(folder)===ref);
  return label?{ref,type:'folder',label,name:label.split(' / ').pop()}:null;
}
function refName(ref){
  if(ref.startsWith('b:'))return loadDesk().boards.find(board=>'b:'+board.id===ref)?.name??'Board';
  if(ref.startsWith('w:'))return ({'w:pc':'My PC','w:drop':'Drop','w:continue':'Continue working','w:recent':'Recent files','w:incoming':'Returns and PC saves','w:offline':'Offline copies'})[ref]??'Widget';
  return resolveRef(ref)?.name??'Item';
}

function folderArt(label){
  const sheets=filesIn(label).slice(-3).map(file=>'<i class="type-'+escape(kind(file).toLowerCase())+'">'+escape(kind(file).slice(0,4))+'</i>').join('');
  return '<span class="folder-art" aria-hidden="true"><span class="folder-back"></span><span class="folder-sheets">'+(sheets||'<i></i><i></i>')+'</span><span class="folder-front"></span></span>';
}
function gripButton(ref,name){
  return '<button type="button" class="desk-grip" data-grip="'+escape(ref)+'" aria-label="Arrange '+escape(name)+'. Arrow keys move it, Enter opens options." title="Arrange"><span aria-hidden="true">•••</span></button>';
}
function deskIcon(ref,name,type,inner,extra=''){
  return '<div class="desk-item desk-icon desk-'+type+'" data-item="'+escape(ref)+'"'+extra+'>'+inner+gripButton(ref,name)+'</div>';
}
function deskWidget(ref,type,title,body){
  return '<section class="desk-item desk-widget desk-'+type+'" data-item="'+ref+'" aria-label="'+escape(title)+'"><div class="desk-bar"><h2>'+escape(title)+'</h2>'+gripButton(ref,title)+'</div>'+body+'</section>';
}
function folderIcon(item,index){
  const count=filesIn(item.label).length;
  return deskIcon(item.ref,item.name,'folder','<button class="desk-open desktop-location" data-project="'+escape(item.label)+'" title="'+escape(item.label)+'">'+folderArt(item.label)+'<strong>'+escape(item.name)+'</strong><small>'+copyCount(count)+'</small></button>',' data-tile="'+(index%4)+'"');
}
function fileIcon(item){
  const file=item.file;
  return deskIcon(item.ref,file.name,'file','<button class="desk-open" data-preview="'+escape(file.id)+'" title="'+escape(file.name)+'"><span class="file-sheet" aria-hidden="true"><span class="file-icon type-'+escape(kind(file).toLowerCase())+'">'+escape(kind(file))+'</span></span><strong>'+escape(file.name)+'</strong><small>'+(Number.isFinite(file.size)?size(file.size):'Shortcut')+'</small></button>');
}
const itemArt=item=>item.type==='folder'?folderArt(item.label):'<span class="file-sheet" aria-hidden="true"><span class="file-icon type-'+escape(kind(item.file).toLowerCase())+'">'+escape(kind(item.file))+'</span></span>';
function modeSwitch(current,attribute,label){
  return '<div class="mode-switch" role="group" aria-label="'+escape(label)+'">'+[['free','Free'],['ordered','Ordered']].map(([mode,name])=>'<button type="button" '+attribute+'="'+mode+'" aria-pressed="'+(current===mode)+'">'+name+'</button>').join('')+'</div>';
}
function boardPanel(board){
  const ref='b:'+board.id,items=board.items.map(resolveRef).filter(Boolean),free=board.mode==='free';
  const cells=items.map(item=>'<div class="group-item" data-ref="'+item.ref+'"><button class="desk-open" data-desk-open="'+item.ref+'" title="'+escape(item.name)+'">'+itemArt(item)+'<strong>'+escape(item.name)+'</strong></button>'+
    (free?'<button type="button" class="desk-grip group-grip" data-inner-grip="'+item.ref+'" aria-label="Move '+escape(item.name)+' inside '+escape(board.name)+' with arrow keys"><span aria-hidden="true">•••</span></button>':'')+'</div>').join('');
  return '<section class="desk-item desk-widget desk-board" data-item="'+ref+'" aria-label="Board '+escape(board.name)+'"><div class="desk-bar"><h2><button type="button" class="board-title" data-board="'+board.id+'">'+escape(board.name)+' <small>'+items.length+(items.length===1?' item':' items')+'</small></button></h2>'+modeSwitch(board.mode,'data-board-id="'+board.id+'" data-board-mode','Layout of board '+board.name)+gripButton(ref,board.name)+'</div><div class="group-area '+(free?'free':'ordered')+'" data-group="'+board.id+'">'+(cells||'<p class="empty">Drag a folder or file here, or open the board to add one.</p>')+'</div></section>';
}

function desktopContinue(){
  const opened=byId(lastOpened);
  const file=opened&&!opened.offline?opened:state.files.find(item=>!item.offline);
  if(!file&&state.sync.liveBrowse)return '<div class="desktop-continue-empty"><span class="desktop-document-mark">'+icon('files')+'</span><div><h3>Your files are on the PC</h3><p>Open them live. Nothing is copied into PocketPC until you choose to.</p><button class="primary" id="continue-live-files" data-live-files>Browse PC live '+icon('next')+'</button></div></div>';
  if(!file)return '<div class="desktop-continue-empty"><span class="desktop-document-mark">'+icon('files')+'</span><div><h3>No recently opened file</h3><p>Open an approved PC file to continue working here.</p><button class="primary" data-page="Files">Browse files '+icon('next')+'</button></div></div>';
  const type=escape(kind(file)),status=syncLabel(file);
  return `<div class="desktop-continue-file"><div class="desktop-continue-copy"><p class="desktop-file-kicker">${opened?.id===file.id?'Last opened':'Available file'} / ${type}</p>
    <h3>${escape(file.name)}</h3><p>${escape(file.folder)}${Number.isFinite(file.size)?' / '+size(file.size):''}</p>
    <small data-file-sync="${escape(file.id)}" class="${syncClass(file)}" ${status?'':'hidden'}>${escape(status)}</small>
    <div class="actions"><button class="primary resume-file" data-preview="${escape(file.id)}">${icon('next')} Open file</button><button class="secondary" data-drop="${escape(file.id)}" aria-label="Drop ${escape(file.name)} from Continue">${icon('drop')} Drop copy</button></div></div>
    <div class="desktop-document-mark" aria-hidden="true"><span class="file-icon type-${type.toLowerCase()}">${type}</span></div></div>`;
}
function desktopSaves(){
  if(!state.jobs.length)return '';
  const saved=state.jobs.filter(job=>job.state==='saved').length,waiting=state.jobs.length-saved;
  return '<button class="text-btn desk-saves-link" data-page="My PC">PC saves: '+saved+' saved'+(waiting?', '+waiting+' waiting':'')+' '+icon('next')+'</button>';
}
function desktopCanvas(){
  const desk=loadDesk();
  const grouped=new Set(desk.boards.flatMap(board=>board.items));
  const roots=rootFolders().map(label=>({ref:folderRef(label),type:'folder',label,name:label.split(' / ').pop()}));
  const shortcuts=desk.pins.filter(ref=>!roots.some(root=>root.ref===ref)&&!grouped.has(ref)).map(resolveRef).filter(Boolean);
  const recent=[...state.files].reverse().slice(0,4);
  const icons=[
    ...roots.filter(root=>!grouped.has(root.ref)).map((item,index)=>({name:item.name,markup:folderIcon(item,index)})),
    {name:'Drop',markup:deskIcon('w:drop','Drop','drop','<button class="desk-open" data-page="Drop" aria-label="Drop: send or receive files"><span class="drop-orb" aria-hidden="true">'+icon('drop')+'</span><strong>Drop</strong><small>Send a copy</small></button>')},
    ...shortcuts.map((item,index)=>({name:item.name,markup:item.type==='folder'?folderIcon(item,index+1):fileIcon(item)})),
  ];
  const groups=desk.boards.map(board=>({name:board.name,markup:boardPanel(board)}));
  const ordered=desk.mode==='ordered';
  let arranged=[...icons,...groups];
  if(ordered&&desk.sort==='name')arranged=arranged.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));
  const items=[
    deskWidget('w:pc','status','My PC',`<p id="sync-summary" class="desktop-sync" data-tone="${desktopStatusTone()}">${escape((workspaceConnected?'Connected / ':'')+syncSummary())}</p><button class="desktop-pc-detail secondary" data-page="My PC">${icon('pc')} PC details</button>${roots.length?'':'<p class="muted">Choose an approved PC folder in setup.</p>'}`),
    ...arranged.map(entry=>entry.markup),
    deskWidget('w:continue','continue','Continue working',`<div id="desktop-continue-body">${desktopContinue()}</div>`),
    deskWidget('w:recent','recent desktop-recent','Recent files',`<div class="file-list">${fileRows(recent)}</div><div class="desk-actions"><button class="text-btn" data-page="Files">View all ${icon('next')}</button>${state.sync.liveBrowse?'<button class="text-btn" data-recent-pc>Recently modified on PC</button>':''}</div>`),
    deskWidget('w:incoming','incoming desktop-incoming','Returns and PC saves',`<div id="activity">${activity()}</div><div id="desktop-saves">${desktopSaves()}</div><div class="desk-actions"><button class="text-btn" data-drop-returns>Review returns ${icon('next')}</button></div>`),
    ...(offlineFilesAvailable()?[deskWidget('w:offline','offline desktop-offline','Offline copies',`<a href="/offline-files" class="desktop-offline-link"><span class="desktop-offline-icon">${icon('download')}</span><span><strong>Offline workspace</strong><small>Open encrypted copies on this device</small></span>${icon('next')}</a><a href="/offline" class="desktop-outbox-link">Offline outbox ${icon('next')}</a>`)]:[]),
  ];
  return '<div class="desk '+desk.mode+(ordered&&desk.view==='list'?' list':'')+'">'+items.join('')+'</div>';
}
function deskControls(){
  const desk=loadDesk();
  return modeSwitch(desk.mode,'data-desk-mode','Desktop layout')+'<button type="button" class="glass" data-desk-new><span aria-hidden="true">＋</span> Board</button>'+
    (desk.mode==='free'?'<button type="button" class="glass" data-desk-tidy>Tidy up</button>'+(desk.undo?'<button type="button" class="glass" data-desk-undo>Undo tidy</button>':''):
    '<select class="glass" data-desk-view aria-label="Ordered view and sorting">'+[['grid:kind','Grid by kind'],['grid:name','Grid by name'],['list:kind','List by kind'],['list:name','List by name']].map(([value,name])=>'<option value="'+value+'"'+(value===desk.view+':'+desk.sort?' selected':'')+'>'+name+'</option>').join('')+'</select>');
}
function desktopHeading(){
  const date=new Intl.DateTimeFormat(undefined,{weekday:'short',day:'numeric',month:'long'}).format(new Date());
  return `<header class="workspace-head desktop-heading"><div class="page-title"><p class="page-kicker">${escape(date)}</p><h1>Home PC<span aria-hidden="true" class="desktop-dot">.</span></h1></div><div class="desk-tools">${deskControls()}</div></header>`;
}

/* Layout: remembered positions first, everything else takes the first free spot. */
function layoutDesk(){
  const canvas=app.querySelector('.desk');
  if(!canvas||deskDrag)return;
  const width=canvas.clientWidth,desk=loadDesk(),placed=[];
  if(!width)return;
  const items=[...canvas.children];
  layoutGroups(desk);
  if(desk.mode==='ordered'){
    for(const item of items)item.style.left=item.style.top=item.style.zIndex='';
    canvas.style.height='';canvas.dataset.ready='';
    return;
  }
  const put=(item,x,y,z)=>{item.style.left=x+'px';item.style.top=y+'px';item.style.zIndex=z;placed.push({x,y,w:item.offsetWidth,h:item.offsetHeight});};
  // Saved places are exact. Only when something above has grown since it was saved
  // are the items under it shown lower, so a longer list never hides a neighbour.
  const saved=items.map(item=>({item,at:desk.pos[item.dataset.item]})).filter(entry=>entry.at).sort((a,b)=>a.at.y-b.at.y);
  const shown=[];
  for(const {item,at} of saved){
    const x=Math.round(at.x*Math.max(0,width-item.offsetWidth));
    const push=Math.max(0,...shown.filter(above=>x<above.x+above.w&&x+item.offsetWidth>above.x&&above.savedY+above.savedH<=at.y+1).map(above=>above.push+above.grown));
    shown.push({x,w:item.offsetWidth,savedY:at.y,savedH:at.h||item.offsetHeight,push,grown:at.h?Math.max(0,item.offsetHeight-at.h):0});
    put(item,x,at.y+push,at.z);
  }
  for(const item of items){
    if(desk.pos[item.dataset.item])continue;
    const w=item.offsetWidth,h=item.offsetHeight;
    const xs=[0,...placed.map(r=>r.x+r.w+DESK_GAP),...placed.map(r=>r.x)].filter(x=>x+w<=width+1).sort((a,b)=>a-b);
    const ys=[0,...placed.map(r=>r.y+r.h+DESK_GAP)].sort((a,b)=>a-b);
    let spot;
    for(const y of ys){
      const x=xs.find(x=>!placed.some(r=>x<r.x+r.w+DESK_GAP-1&&x+w+DESK_GAP-1>r.x&&y<r.y+r.h+DESK_GAP-1&&y+h+DESK_GAP-1>r.y));
      if(x!==undefined){spot={x,y};break;}
    }
    put(item,spot?.x??0,spot?.y??0,1);
  }
  canvas.style.height=Math.max(0,...placed.map(r=>r.y+r.h))+'px';
  canvas.dataset.ready='';
}
/* A free board keeps its own positions; an ordered board is a plain grid. */
function layoutGroups(desk){
  for(const area of app.querySelectorAll('.group-area.free')){
    const board=desk.boards.find(item=>item.id===area.dataset.group);
    if(!board)continue;
    let bottom=190;
    [...area.querySelectorAll('.group-item')].forEach((item,index)=>{
      const room=Math.max(0,area.clientWidth-item.offsetWidth),columns=Math.max(1,Math.floor(area.clientWidth/item.offsetWidth));
      const at=board.pos[item.dataset.ref];
      const x=at?Math.round(at.x*room):(index%columns)*item.offsetWidth,y=at?at.y:Math.floor(index/columns)*(item.offsetHeight+8);
      item.style.left=x+'px';item.style.top=y+'px';
      bottom=Math.max(bottom,y+item.offsetHeight);
    });
    area.style.height=bottom+'px';
  }
}
function rememberInside(item){
  const desk=loadDesk(),area=item.parentElement,board=desk.boards.find(entry=>entry.id===area.dataset.group);
  if(!board)return;
  const room=area.clientWidth-item.offsetWidth;
  board.pos[item.dataset.ref]={x:room>0?item.offsetLeft/room:0,y:item.offsetTop,z:1};
  saveDesk(desk);
  area.style.height=Math.max(190,...[...area.querySelectorAll('.group-item')].map(entry=>entry.offsetTop+entry.offsetHeight))+'px';
}
function placeInside(item,x,y){
  const area=item.parentElement;
  item.style.left=Math.round(Math.min(Math.max(0,x),Math.max(0,area.clientWidth-item.offsetWidth)))+'px';
  item.style.top=Math.round(Math.min(600,Math.max(0,y)))+'px';
}
function watchDesk(){
  deskObserver?.disconnect();
  const canvas=app.querySelector('.desk');
  if(!canvas)return;
  let frame;
  let signature='';
  deskObserver=new ResizeObserver(()=>{
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      const next=canvas.clientWidth+':'+[...canvas.children].map(item=>item.offsetWidth+'x'+item.offsetHeight).join();
      if(next!==signature){signature=next;layoutDesk();}
    });
  });
  deskObserver.observe(canvas);
  for(const item of canvas.children)deskObserver.observe(item);
  layoutDesk();
}
function rememberPositions(front){
  const canvas=app.querySelector('.desk');
  if(!canvas||loadDesk().mode!=='free')return;
  const desk=loadDesk(),width=canvas.clientWidth;
  const top=Math.max(1,...Object.values(desk.pos).map(at=>at.z));
  for(const item of canvas.children){
    const room=width-item.offsetWidth;
    desk.pos[item.dataset.item]={x:room>0?Math.min(1,Math.max(0,item.offsetLeft/room)):0,y:item.offsetTop,h:item.offsetHeight,z:item===front?Math.min(9000,top+1):desk.pos[item.dataset.item]?.z??1};
  }
  saveDesk(desk);
  canvas.style.height=Math.max(0,...[...canvas.children].map(item=>item.offsetTop+item.offsetHeight))+'px';
  if(front)front.style.zIndex=desk.pos[front.dataset.item].z;
}
const deskItem=ref=>[...app.querySelectorAll('.desk-item')].find(item=>item.dataset.item===ref);
function focusDesk(ref){
  (deskItem(ref)?.querySelector('.desk-grip')??app.querySelector('[data-desk-new]'))?.focus({preventScroll:true});
}
function placeItem(item,x,y){
  const canvas=item.parentElement;
  item.style.left=Math.round(Math.min(Math.max(0,x),Math.max(0,canvas.clientWidth-item.offsetWidth)))+'px';
  item.style.top=Math.round(Math.min(6000,Math.max(0,y)))+'px';
}
function nudge(ref,direction,step){
  const item=deskItem(ref);
  if(!item)return;
  if(loadDesk().mode==='ordered'){message('Ordered view arranges items itself. Switch to Free to move them.');return;}
  const [dx,dy]={left:[-1,0],right:[1,0],up:[0,-1],down:[0,1]}[direction];
  placeItem(item,item.offsetLeft+dx*step,item.offsetTop+dy*step);
  rememberPositions(item);
  forgetUndo();
  message(refName(ref)+' moved '+direction+'.');
}
function refreshDesk(){
  const focused=captureWorkspaceFocus(app);
  renderOwner();
  restoreWorkspaceFocus(app,focused,app.querySelector('.dock [aria-current="page"]'));
}

/* Boards are visual groups kept only in this browser. */
const BOARD_NOTE='A board is a visual group on this device only. Nothing on your PC is moved, renamed, copied or changed.';
function addToBoard(boardId,ref){
  const desk=loadDesk(),board=desk.boards.find(item=>item.id===boardId);
  if(!board||!validRef(ref))return;
  for(const other of desk.boards)other.items=other.items.filter(item=>item!==ref);
  board.items.push(ref);
  saveDesk(desk);
}
function takeFromBoard(boardId,ref){
  const desk=loadDesk(),board=desk.boards.find(item=>item.id===boardId);
  if(!board)return;
  board.items=board.items.filter(item=>item!==ref);
  if(!desk.pins.includes(ref))desk.pins.push(ref);
  saveDesk(desk);
}
function pinToDesk(ref){
  const desk=loadDesk();
  if(!desk.pins.includes(ref))desk.pins.push(ref);
  saveDesk(desk);
}
function unpin(ref){
  const desk=loadDesk();
  desk.pins=desk.pins.filter(item=>item!==ref);
  for(const board of desk.boards)board.items=board.items.filter(item=>item!==ref);
  delete desk.pos[ref];
  saveDesk(desk);
}
function sheet(markup,className,ref){
  deskReturnRef=ref;
  openDialog(markup);
  dialog.classList.add(className);
  dialog.querySelector('h2').focus({preventScroll:true});
}
function boardForm(ref){
  sheet('<h2>New board</h2><p>'+BOARD_NOTE+'</p><form id="board-form"><label for="board-name">Board name</label><input id="board-name" name="name" required maxlength="40" autocomplete="off" placeholder="Weekend build"><p role="alert"></p><button class="primary" type="submit">Create board</button></form>','glass-menu',ref??null);
  dialog.querySelector('#board-name').focus();
  workingForm('#board-form',async values=>{
    const name=String(values.get('name')).trim().slice(0,40);
    if(!name)throw new Error('Enter a board name.');
    const desk=loadDesk(),id=randomId();
    desk.boards.push({id,name,mode:'ordered',pos:{},items:[]});
    saveDesk(desk);
    if(ref)addToBoard(id,ref);
    deskReturnRef='b:'+id;
    dialog.close();
    if(state.page==='Home')refreshDesk();
    focusDesk('b:'+id);
    message('Board "'+name+'" created. PC files are unchanged.');
  });
}
function boardWindow(id){
  const board=loadDesk().boards.find(item=>item.id===id);
  if(!board)return;
  const items=board.items.map(resolveRef).filter(Boolean);
  const candidates=[...folderLabels().map(label=>({ref:folderRef(label),name:label,type:'Folder'})),...state.files.filter(file=>!file.offline).map(file=>({ref:'p:'+file.id,name:file.name,type:file.folder}))].filter(item=>validRef(item.ref)&&!board.items.includes(item.ref));
  sheet(`<h2>${escape(board.name)}</h2><p class="muted">${BOARD_NOTE}</p>
    <div class="board-layout"><span>Board layout</span>${modeSwitch(board.mode,'data-board-id="'+board.id+'" data-board-mode','Layout of board '+board.name)}</div>
    <div class="board-grid">${items.map(item=>`<div class="board-cell"><button class="desk-open" data-desk-open="${item.ref}">${item.type==='folder'?folderArt(item.label):'<span class="file-sheet" aria-hidden="true"><span class="file-icon type-'+escape(kind(item.file).toLowerCase())+'">'+escape(kind(item.file))+'</span></span>'}<strong>${escape(item.name)}</strong></button><button class="text-btn" data-board-take="${item.ref}" data-board-id="${board.id}" aria-label="Take ${escape(item.name)} out of this board">Take out</button></div>`).join('')||'<p class="empty">Empty. Drag a folder or file onto this board, or add one below.</p>'}</div>
    <details class="board-more"><summary>Add items</summary><div class="menu-list">${candidates.map(item=>`<button class="secondary" data-board-add="${board.id}" data-ref="${item.ref}"><strong>${escape(item.name)}</strong><small>${escape(item.type)}</small></button>`).join('')||'<p class="empty">Everything is already here.</p>'}</div></details>
    <details class="board-more"><summary>Rename or delete board</summary><form id="board-rename"><label for="board-name">Board name</label><input id="board-name" name="name" required maxlength="40" value="${escape(board.name)}" autocomplete="off"><p role="alert"></p><button class="secondary" type="submit">Rename</button></form><button class="secondary" data-board-delete="${board.id}">Delete board (keeps every file)</button></details>`,'glass-window','b:'+board.id);
  workingForm('#board-rename',async values=>{
    const name=String(values.get('name')).trim().slice(0,40);
    if(!name)throw new Error('Enter a board name.');
    const desk=loadDesk();
    desk.boards.find(item=>item.id===id).name=name;
    saveDesk(desk);
    refreshDesk();
    boardWindow(id);
  });
}
function deskMenu(ref){
  const desk=loadDesk(),movable=ref.startsWith('f:')||ref.startsWith('p:');
  const label=ref.startsWith('f:')?resolveRef(ref)?.label:null;
  const shortcut=desk.pins.includes(ref)&&!(label&&rootFolders().includes(label));
  sheet(`<h2>${escape(refName(ref))}</h2><p class="muted">Arranging the desktop never changes files on your PC.</p>
    <div class="menu-list">
    ${ref==='w:pc'||ref==='w:continue'||ref==='w:recent'||ref==='w:incoming'||ref==='w:offline'?'':`<button class="primary" data-desk-open="${escape(ref)}">Open</button>`}
    <div class="nudge" role="group" aria-label="Move on the desktop" ${desk.mode==='free'?'':'hidden'}>${[['left','←'],['up','↑'],['down','↓'],['right','→']].map(([direction,arrow])=>`<button class="secondary" data-nudge="${escape(ref)}" data-direction="${direction}" aria-label="Move ${direction}">${arrow}</button>`).join('')}</div>
    ${movable?desk.boards.map(board=>`<button class="secondary" data-board-add="${board.id}" data-ref="${escape(ref)}">Add to board: ${escape(board.name)}</button>`).join('')+`<button class="secondary" data-board-with="${escape(ref)}">New board with this</button>`:''}
    ${ref.startsWith('b:')?`<button class="secondary" data-board="${escape(ref.slice(2))}">Board options</button>`:''}
    ${shortcut?`<button class="secondary" data-unpin="${escape(ref)}">Remove shortcut from desktop</button>`:''}</div>`,'glass-menu',ref);
}
function openRef(ref){
  if(dialog.open)dialog.close();
  deskReturnRef=null;
  if(ref.startsWith('b:'))return boardWindow(ref.slice(2));
  if(ref==='w:drop')return deskItem(ref)?.querySelector('[data-page]')?.click();
  const item=resolveRef(ref);
  if(item?.type==='folder'){
    state.page='Files';state.folder=item.label;state.query='';state.favoriteOnly=false;state.category='all';
    renderOwner();
    app.querySelector('.dock [aria-current="page"]')?.focus({preventScroll:true});
  }else if(item)return preview(item.file);
}
function forgetUndo(){
  const desk=loadDesk();
  if(!desk.undo)return;
  desk.undo=null;saveDesk(desk);
  app.querySelector('[data-desk-undo]')?.remove();
}
const deskActions=['grip','innerGrip','deskNew','deskMode','boardMode','deskTidy','deskUndo','board','deskOpen','nudge','boardWith','boardAdd','boardTake','boardDelete','pinFile','pinFolder','unpin'];
async function onDeskClick(data,button){
  if('grip' in data)deskMenu(data.grip);
  else if('innerGrip' in data)return;
  else if('deskNew' in data)boardForm();
  else if(data.deskMode){
    if(loadDesk().mode!==data.deskMode){
      // Snapshot an arranged desktop before leaving it, so it returns exactly.
      if(Object.keys(loadDesk().pos).length)rememberPositions();
      const desk=loadDesk();desk.mode=data.deskMode;saveDesk(desk);
      refreshDesk();
      app.querySelector('[data-desk-mode="'+data.deskMode+'"]')?.focus({preventScroll:true});
      message(data.deskMode==='free'?'Free arrangement restored.':'Ordered view. Your free arrangement is kept.');
    }
  }else if(data.boardMode){
    const inWindow=dialog.open&&dialog.contains(button);
    const desk=loadDesk(),board=desk.boards.find(item=>item.id===data.boardId);
    if(!board)return;
    board.mode=data.boardMode;saveDesk(desk);
    refreshDesk();
    if(inWindow)boardWindow(board.id);
    (inWindow?dialog:deskItem('b:'+board.id))?.querySelector('[data-board-mode="'+board.mode+'"]')?.focus({preventScroll:true});
    message('Board '+board.name+' is now '+(board.mode==='free'?'free':'ordered')+'.');
  }else if('deskTidy' in data){
    rememberPositions();
    const desk=loadDesk();desk.undo=desk.pos;desk.pos={};saveDesk(desk);
    layoutDesk();rememberPositions();
    app.querySelector('.desk-tools').innerHTML=deskControls();
    app.querySelector('[data-desk-undo]')?.focus({preventScroll:true});
    message('Desktop tidied once. You can undo it. PC files are unchanged.');
  }else if('deskUndo' in data){
    const desk=loadDesk();desk.pos=desk.undo??desk.pos;desk.undo=null;saveDesk(desk);
    layoutDesk();
    app.querySelector('.desk-tools').innerHTML=deskControls();
    app.querySelector('[data-desk-tidy]')?.focus({preventScroll:true});
    message('Previous arrangement restored.');
  }else if(data.board)boardWindow(data.board);
  else if(data.deskOpen)await openRef(data.deskOpen);
  else if(data.nudge)nudge(data.nudge,data.direction,48);
  else if(data.boardWith)boardForm(data.boardWith);
  else if(data.boardAdd){
    const inBoard=dialog.classList.contains('glass-window');
    addToBoard(data.boardAdd,data.ref);
    refreshDesk();
    if(inBoard)boardWindow(data.boardAdd);
    else{deskReturnRef='b:'+data.boardAdd;dialog.close();focusDesk('b:'+data.boardAdd);}
    message('Added to board. PC files are unchanged.');
  }else if(data.boardTake){takeFromBoard(data.boardId,data.boardTake);refreshDesk();boardWindow(data.boardId);}
  else if(data.boardDelete){
    const desk=loadDesk(),board=desk.boards.find(item=>item.id===data.boardDelete);
    desk.boards=desk.boards.filter(item=>item!==board);
    for(const ref of board?.items??[])if(!desk.pins.includes(ref))desk.pins.push(ref);
    delete desk.pos['b:'+data.boardDelete];
    saveDesk(desk);deskReturnRef=null;dialog.close();refreshDesk();
    app.querySelector('[data-desk-new]')?.focus({preventScroll:true});
    message('Board deleted. Its items are back on the desktop.');
  }else if(data.pinFile||data.pinFolder){
    pinToDesk(data.pinFile?'p:'+data.pinFile:folderRef(data.pinFolder));
    if(dialog.open)dialog.close();
    message('Added a shortcut to the desktop. The PC file is unchanged.');
  }else if(data.unpin){
    unpin(data.unpin);
    if(dialog.open){deskReturnRef=null;dialog.close();}
    if(state.page==='Home'){refreshDesk();app.querySelector('[data-desk-new]')?.focus({preventScroll:true});}
    message('Shortcut removed. The PC file is unchanged.');
  }
}

/* Pointer drag. Touch needs a press and hold on the tile so swipes keep scrolling. */
function boardUnder(item){
  if(!item.dataset.item||!/^[fp]:/.test(item.dataset.item))return null;
  const x=item.offsetLeft+item.offsetWidth/2,y=item.offsetTop+item.offsetHeight/2;
  return [...item.parentElement.querySelectorAll('.desk-board')].find(board=>x>board.offsetLeft+8&&x<board.offsetLeft+board.offsetWidth-8&&y>board.offsetTop+8&&y<board.offsetTop+board.offsetHeight-8)??null;
}
function endDrag(cancel){
  const drag=deskDrag;
  if(!drag)return;
  deskDrag=null;
  clearTimeout(drag.timer);
  const {item}=drag;
  item.classList.remove('lifted');
  app.querySelector('.drop-target')?.classList.remove('drop-target');
  if(!item.isConnected)return;
  if(drag.moved||drag.held)deskSkipClickUntil=Date.now()+400;
  if(drag.inner){
    if(cancel||!drag.moved)placeInside(item,drag.left,drag.top);
    else rememberInside(item);
    return;
  }
  if(cancel){placeItem(item,drag.left,drag.top);layoutDesk();return;}
  if(!drag.moved){if(drag.held)deskMenu(item.dataset.item);return;}
  const board=boardUnder(item);
  if(board){
    const id=board.dataset.item.slice(2),name=refName(item.dataset.item);
    addToBoard(id,item.dataset.item);
    refreshDesk();focusDesk(board.dataset.item);
    message(name+' added to '+refName('b:'+id)+'. PC files are unchanged.');
    return;
  }
  placeItem(item,Math.round(item.offsetLeft/8)*8,Math.round(item.offsetTop/8)*8);
  rememberPositions(item);
  forgetUndo();
}
app.addEventListener('pointerdown',event=>{
  const inner=event.target.closest('.group-area.free .group-item');
  const item=inner??event.target.closest('.desk-item');
  if(!item||event.button!==0||deskDrag)return;
  const grip=event.target.closest('.desk-grip');
  if(!inner){
    if(loadDesk().mode!=='free')return;
    if(item.classList.contains('desk-widget')&&(!event.target.closest('.desk-bar')||event.target.closest('.mode-switch')))return;
  }
  const hold=event.pointerType==='touch'&&!grip;
  deskSkipClickUntil=0;
  deskDrag={item,inner:Boolean(inner),id:event.pointerId,x:event.clientX,y:event.clientY+scrollY,left:item.offsetLeft,top:item.offsetTop,hold,held:false,moved:false};
  if(hold)deskDrag.timer=setTimeout(()=>{if(deskDrag){deskDrag.held=true;item.classList.add('lifted');navigator.vibrate?.(10);}},420);
});
window.addEventListener('pointermove',event=>{
  const drag=deskDrag;
  if(!drag||event.pointerId!==drag.id)return;
  if(!drag.item.isConnected)return endDrag(true);
  const dx=event.clientX-drag.x,dy=event.clientY+scrollY-drag.y,far=Math.hypot(dx,dy)>6;
  if(drag.hold&&!drag.held){if(far){clearTimeout(drag.timer);deskDrag=null;}return;}
  if(!drag.moved&&!far)return;
  drag.moved=true;
  drag.item.classList.add('lifted');
  drag.item.style.zIndex=9999;
  if(drag.inner){placeInside(drag.item,drag.left+dx,drag.top+dy);return;}
  placeItem(drag.item,drag.left+dx,drag.top+dy);
  const canvas=drag.item.parentElement;
  canvas.style.height=Math.max(canvas.offsetHeight,drag.item.offsetTop+drag.item.offsetHeight)+'px';
  app.querySelector('.drop-target')?.classList.remove('drop-target');
  boardUnder(drag.item)?.classList.add('drop-target');
  if(event.clientY>innerHeight-110)scrollBy(0,12);
  else if(event.clientY<90)scrollBy(0,-12);
});
window.addEventListener('pointerup',event=>{if(deskDrag&&event.pointerId===deskDrag.id)endDrag(false);});
window.addEventListener('pointercancel',event=>{if(deskDrag&&event.pointerId===deskDrag.id)endDrag(true);});
app.addEventListener('touchmove',event=>{if(deskDrag&&(deskDrag.held||!deskDrag.hold))event.preventDefault();},{passive:false});
app.addEventListener('dragstart',event=>{if(event.target.closest('.desk-item'))event.preventDefault();});
app.addEventListener('change',event=>{
  const view=event.target.closest('[data-desk-view]');
  if(!view)return;
  const desk=loadDesk();[desk.view,desk.sort]=view.value.split(':');saveDesk(desk);
  refreshDesk();
  app.querySelector('[data-desk-view]')?.focus({preventScroll:true});
});
app.addEventListener('click',event=>{
  if(Date.now()<deskSkipClickUntil&&event.target.closest('.desk-item')){event.preventDefault();event.stopPropagation();}
},true);
app.addEventListener('contextmenu',event=>{
  const item=event.target.closest('.desk-item.desk-icon, .desk-item .desk-bar');
  if(!item)return;
  event.preventDefault();
  if(!deskDrag&&!event.target.closest('.group-item'))deskMenu(item.closest('.desk-item').dataset.item);
});
window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&deskDrag){event.preventDefault();endDrag(true);return;}
  if(dialog.open||reader.open||!app.contains(event.target))return;
  const inner=event.target.closest?.('[data-inner-grip]');
  const grip=event.target.closest?.('[data-grip]');
  const direction={ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down'}[event.key];
  if(inner&&direction){
    event.preventDefault();
    const item=inner.closest('.group-item'),step=event.shiftKey?64:16;
    const [dx,dy]={left:[-1,0],right:[1,0],up:[0,-1],down:[0,1]}[direction];
    placeInside(item,item.offsetLeft+dx*step,item.offsetTop+dy*step);
    rememberInside(item);
    message(refName(item.dataset.ref)+' moved '+direction+'.');
  }else if(grip&&direction&&!event.altKey&&!event.ctrlKey&&!event.metaKey){
    event.preventDefault();
    nudge(grip.dataset.grip,direction,event.shiftKey?64:16);
  }else if(event.key==='Escape'&&app.classList.contains('owner')&&state.role==='owner'&&state.page!=='Home'&&!event.target.matches('input,select,textarea')){
    event.preventDefault();
    app.querySelector('.window-close')?.click();
  }
});
dialog.addEventListener('close',()=>{
  if(dialog.open||!deskReturnRef)return;
  const ref=deskReturnRef;deskReturnRef=null;
  if(state.page==='Home'&&(document.activeElement===document.body||!document.activeElement))focusDesk(ref);
});

function renderOwner() {
  if (state.role === "viewer") state.page = "Files";
  const page = state.page;
  const titles = { Home: 'Home PC', Files: 'Files', Drop: 'Drop', 'My PC': 'My PC' };
  const content = {
    Home: page==='Home' ? desktopCanvas() : '',
    Files: `<section class="library-view">${filesLibrary()}</section>`,
    Drop: `<section class="library-view drop-workspace">
      <div class="drop-mode-bar" aria-label="Transfer mode"><span aria-current="page">${icon('drop')} Send</span>
      <a href="${receiverPath}">${icon('inbox')} Receive</a><button data-drop-returns>Returns</button></div>
      <div class="drop-intro"><div class="drop-intro-symbol">${icon('drop')}</div><div><h2>Send to another device</h2><p>Drop sends a copy to another device with a six-digit code or a guest link. No app or account needed.</p></div></div>
      <div class="drop-utilities"><button class="secondary" data-receive-address>${icon('link')} Receiver address</button><button class="secondary" data-request-drop>${icon('inbox')} Request a Drop</button><button class="secondary" data-transfer-center>Shares &amp; history</button></div>
      ${scannedRecipient?'<p class="pairing-ready" role="status">Receiver QR scanned. Choose your files, review the code, then send.</p>':''}
      <section class="drop-picker" aria-label="Choose files to send">${search(true)}</section><p class="drop-copy-note">${icon('check')} Copies only. Original PC files stay unchanged.</p></section>`,
    'My PC': pcDashboard(),
  };
  app.className = 'owner';
  app.dataset.workspacePage=page;
  const settings=document.querySelector('[data-shell-settings]');
  settings.hidden=state.role==='viewer';
  document.querySelector('.shell-menu')?.removeAttribute('open');
  const kickers={Home:'Personal workspace',Files:'Home PC / Explorer',Drop:'Share outside your workspace','My PC':'Device management'};
  app.innerHTML = `${nav()}<div class="workspace${page==='Home'?'':' window glass'}">${page==='Home'?desktopHeading():`<header class="workspace-head"><div class="page-title"><p class="page-kicker">${kickers[page]}</p><h1>${titles[page]}</h1></div>
    ${state.role === 'viewer' ? '<span class="muted">Read-only access</span><button class="secondary" data-disconnect>Disconnect</button>' : '<button type="button" class="window-close" data-page="Home" aria-label="Close window and return to the desktop"><span aria-hidden="true">×</span></button>'}</header>`}
    <div class="workspace-content" id="workspace-content" tabindex="-1">${content[page]}</div></div>`;
  watchDesk();
  app.querySelector('#search')?.addEventListener('input', event => {
    state.query = event.target.value;
    renderFileList();
  });
  app.querySelector('#category')?.addEventListener('change', event => { state.category = event.target.value; renderFileList(); });
  app.querySelector('#sort')?.addEventListener('change', event => { state.sort = event.target.value; renderFileList(); });
}

function captureWorkspaceFocus(scope){
  const active=document.activeElement;
  if(!scope?.contains(active)||active===scope)return null;
  if(active.id)return {id:active.id};
  const item=active.closest('.desk-item');
  if(item)return {item:item.dataset.item,index:[...item.querySelectorAll('button,a')].indexOf(active)};
  for(const key of ['deskNew','deskTidy','deskUndo','deskMode','deskView','page','project','folder','preview','fileActions','selectDrop','approve','download','fileLayout','fileCategory','favorites','storage','devices','connection','passkeys','vault','audit','disconnect','liveFiles','recentPc','receiveAddress','requestDrop','transferCenter','dropReturns','moveSave','moveTarget','excludeFolder','includeFolder','liveFolder','pinFolder']){
    if(key in active.dataset)return {key,value:active.dataset[key]};
  }
  return null;
}
function restoreWorkspaceFocus(scope,saved,fallback){
  if(!saved||!scope)return;
  const target=saved.item?[...([...scope.querySelectorAll('.desk-item')].find(el=>el.dataset.item===saved.item)?.querySelectorAll('button,a')??[])][saved.index]:
    saved.id?[...scope.querySelectorAll('[id]')].find(el=>el.id===saved.id):
    [...scope.querySelectorAll('button,a,select')].find(el=>el.dataset[saved.key]===saved.value);
  const next=target?.getClientRects().length&&!target.disabled?target:fallback;
  next?.focus({preventScroll:true});
}
function renderFileList() {
  const files = visibleFiles();
  const list = app.querySelector('#file-list');
  const focused=captureWorkspaceFocus(list);
  if (list) list.innerHTML = fileRows(files, state.page === 'Drop');
  if(state.page==='Files'&&list){
    list.classList.toggle('library-grid',state.fileLayout==='grid');
    for(const button of app.querySelectorAll('[data-file-layout]'))button.setAttribute('aria-pressed',String(button.dataset.fileLayout===state.fileLayout));
    for(const button of app.querySelectorAll('[data-file-category]'))button.setAttribute('aria-pressed',String(button.dataset.fileCategory===state.category));
    const heading=app.querySelector('#library-heading');
    if(heading)heading.textContent=state.folder?state.folder.split(' / ').pop():'Workspace files';
    const live=app.querySelector('#live-here');
    if(live)live.innerHTML=liveHere();
  }
  const count = app.querySelector('#result-count');
  if (count) count.textContent = files.length + ' files';
  restoreWorkspaceFocus(list,focused,app.querySelector('#search'));
}

async function openDocument(file, { route, download, load, dropId } = {}) {
  const request = ++previewRequest;
  const plainText = file.mime.startsWith('text/plain');
  const pdf = file.mime === 'application/pdf';
  const image = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'].includes(file.mime);
  const audio = ['audio/mpeg','audio/wav'].includes(file.mime);
  const video = file.mime === 'video/mp4';
  const blob = load ? await load() : null;
  const text = plainText ? await (blob ?? await fetch(route).then(response => {
    if (!response.ok) throw new Error('This file is no longer available.');
    return response.blob();
  })).text() : null;
  if (request !== previewRequest) return false;
  releasePreview();
  if (blob) previewUrl = URL.createObjectURL(blob);
  const source = previewUrl ?? route;
  const name = escape(file.name);
  reader.innerHTML = `<header class="reader-toolbar">
    <button class="icon-btn reader-back" data-close-reader aria-label="${path==='/' ? 'Back to workspace' : 'Back to delivery'}" autofocus>${icon('back')}</button>
    <div class="reader-meta"><h1 id="reader-title" title="${name}">${name}</h1><p>${escape(file.folder ?? kind(file))}</p></div>
    </header>
    <div class="reader-stage">${plainText ? `<pre class="text-document" tabindex="0">${escape(text)}</pre>` :
      pdf ? `<iframe class="document-pdf" title="${name}" src="${escape(source)}#toolbar=0&amp;navpanes=0&amp;view=FitH"></iframe>` :
      image ? `<img class="document-image" src="${escape(source)}" alt="${name}">` :
      audio ? `<div class="media-stage"><audio controls preload="metadata" src="${escape(source)}"></audio></div>` :
      video ? `<div class="media-stage"><video controls playsinline preload="metadata" src="${escape(source)}"></video></div>` :
      `<div class="document-fallback"><span class="file-icon">${escape(kind(file))}</span><h2>${name}</h2><p>Download this file to open it in a compatible app.</p><a class="primary" href="${escape(download ?? source)}" download="${name}">Download file</a></div>`}</div>
    <footer class="reader-footer"><span class="reader-file-info">${escape(kind(file))}${Number.isFinite(file.size)?' / '+size(file.size):''}</span><div class="reader-actions">
      ${pdf?`<a class="secondary reader-action" href="${escape(source)}" target="_blank" rel="noopener" aria-label="Open in browser PDF reader">${icon('external')} Open PDF</a>`:''}
      <a class="secondary reader-action" href="${escape(download??source)}" download="${name}" aria-label="Download file">${icon('download')} Download</a>
      ${dropId?`<button class="primary reader-drop" data-drop="${dropId}">${icon('drop')} Drop copy</button>`:''}
    </div></footer>
    <div class="reader-status" role="status" aria-live="polite"></div>`;
  if (!reader.open) reader.showModal();
  return true;
}

async function preview(file) {
  if (file.offline) return waiting();
  if (!await openDocument(file, { route: file.url, load: file.url ? null : () => api('files/' + file.id, {}, true), dropId: state.role === 'viewer' ? undefined : file.id })) return;
  lastOpened = file.id;
  storeValue('sessionStorage', 'pocketpc.lastOpened', lastOpened);
  const continueBody=app.querySelector('#desktop-continue-body');
  if(continueBody)continueBody.innerHTML=desktopContinue();
}

function waiting() {
  openDialog('<h2>Waiting for Home PC</h2><p>Build Notes is a sample of a file that has yet to sync.</p>');
}

function workingForm(selector, handler) {
  const form = dialog.querySelector(selector);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector('[role="alert"]');
    button.disabled = true;
    errorBox.textContent = '';
    try { await handler(new FormData(form)); }
    catch (error) { errorBox.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

function drop(file) {
  if (file.offline) return waiting();
  dropFiles([file]);
}

function dropFiles(files) {
  if (!files.length) return;
  const address = location.origin + '/receive';
  openDialog(`<div class="drop-dialog-heading"><span class="page-kicker">Review delivery</span><h2>Send to another device</h2></div><p>Selected: ${files.length} file(s) · ${size(files.reduce((total,file)=>total+(file.size||0),0))}. Send copies; the originals stay where they are.</p>
    <section class="drop-recipient-guide" aria-labelledby="drop-step-one"><h3 id="drop-step-one">1. Open this address on the other device</h3>
    <textarea id="receiver-address" class="address-field" readonly rows="${Math.max(2, Math.ceil(address.length / 26))}" aria-label="Receiver address">${escape(address)}</textarea>
    <button class="secondary" data-copy-address>Copy receiver address</button>
    <p>Or scan this with the other device's camera:</p>${shareQr(address,'Receiver page QR')}</section>
    <form id="pair"><h3>2. Enter the code it shows</h3><p class="muted">You can instead scan the QR on that page with your phone camera. Sending requires your confirmation. No receiver login is required.</p><label for="code">Recipient code</label>
    <div class="actions pair-actions"><input id="code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="off" placeholder="6-digit code" value="${escape(scannedRecipient??'')}">
    <button class="primary" type="submit">Send ${files.length === 1 ? 'copy' : 'files'}</button></div><p role="alert"></p></form>
    <div class="drop-selection">${files.map(file => `<div class="resume-file dialog-file"><span class="file-icon type-${kind(file).toLowerCase()}">${kind(file)}</span>
    <span class="file-label"><strong>${escape(file.name)}</strong><small>${escape(file.folder)}</small></span></div>`).join('')}</div>
    ${files.length === 1 ? `<div class="drop-other-method"><div><h3>Guest link</h3><p>Share one file with a temporary link that expires after 10 minutes.</p></div><button class="secondary" data-share="${files[0].id}">${icon('link')} Create guest link</button></div>` : ''}`, { focusHeading: true });
  workingForm('#pair', async form => {
    const query = new URLSearchParams();
    for (const file of files) query.append('file', file.id);
    await api('pair/' + form.get('code') + '?' + query, { method: 'POST' }, true);
    scannedRecipient=null;
    dialog.close();
    state.selected.clear();
    renderOwner();
    message('Sent ' + (files.length === 1 ? files[0].name : files.length + ' files') + ' to the receiver.');
    await refreshActivity();
  });
}

async function share(file) {
  const { token } = await api('share/' + file.id, { method: 'POST' }, true);
  const url = new URL('/guest?drop=' + token, location.origin).href;
  openDialog(`<h2>Guest link</h2><p>${escape(file.name)} / Expires in 10 minutes. Scan on the receiving device or share the link. No app needed.</p>${shareQr(url,'Guest file link QR')}
    <label for="guest-url">Link</label><input id="guest-url" readonly value="${escape(url)}">
    <div class="actions"><button class="secondary" data-copy>Copy link</button>
    <a class="primary" href="${url}" target="_blank" rel="noopener">Open guest view</a>
    <button class="secondary" data-revoke="${token}">Revoke link</button></div>`);
}

function relayStatusTime(value){
  return Number.isSafeInteger(value)&&value>0?new Date(value).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}):'Not yet checked';
}
async function showRelayStatus(){
  if(!owner||state.role!=='owner'||!state.relay)return;
  const session=owner;
  openDialog('<h2>Relay status</h2><p role="status">Loading relay status...</p>');
  const body=dialog.querySelector('.dialog-body');
  const current=()=>owner===session&&state.role==='owner'&&dialog.open&&dialog.querySelector('.dialog-body')===body;
  try{
    const status=await api('relay',{},true);
    if(!current())return;
    const label=status.securityBlocked?'Relay sharing paused for workspace security':status.online?'Last heartbeat accepted':status.checking?'Checking connection':status.lastCheckAt?'Relay unavailable':'Not checked yet';
    const mode=status.mode==='private-network'?'Authorized private network':'Local HTTPS';
    openDialog(`<h2>Relay status</h2><p role="status" data-relay-summary>${label}</p>
      <dl class="relay-details"><div><dt>Network</dt><dd>${mode}</dd></div><div><dt>Last check</dt><dd>${escape(relayStatusTime(status.lastCheckAt))}</dd></div><div><dt>Last successful check</dt><dd>${escape(relayStatusTime(status.lastSuccessAt))}</dd></div><div><dt>Offer</dt><dd>${status.busy?'Preparing':status.offer?'Active until '+escape(relayStatusTime(status.offer.expiresAt)):'None'}</dd></div></dl>
      <p class="muted">This reports the PC's last relay heartbeat, not the recipient's reachability or an authenticated PC session. Only explicitly selected cached files up to 4 MiB can be offered.</p>
      <div class="actions"><button class="secondary" data-relay-status>Refresh status</button>${status.offer&&!status.busy?`<button class="secondary" data-relay-revoke="${escape(status.offer.series)}">Revoke active offer</button>`:''}</div>`);
  }catch(error){if(current())openDialog('<h2>Relay status</h2><p role="alert">'+escape(error.message)+'</p><button class="secondary" data-relay-status>Try again</button>');}
}
async function relayOfferDialog(file){
  const session=owner,status=await api('relay',{},true);
  if(owner!==session)return;
  if(status.securityBlocked)return openDialog('<h2>Encrypted relay offer</h2><p>Relay sharing is paused. Use My PC > Connected devices > Secure workspace to confirm revocation before creating another offer.</p>');
  if(status.offer)return openDialog(`<h2>Encrypted relay offer</h2><p>An offer is already active. Revoke it before creating another.</p><button class="secondary" data-relay-revoke="${escape(status.offer.series)}">Revoke active offer</button>`);
  openDialog(`<h2>Encrypted relay offer</h2><p>${escape(file.name)}</p><p>Development preview: a selected cached copy is encrypted and offered for up to five minutes. The original file is unchanged. The recipient must be able to reach the configured, trusted relay.</p><button class="primary" data-relay-create="${escape(file.id)}">Create encrypted offer</button><p role="alert"></p>`);
}
async function createRelayOffer(file,button){
  const session=owner,body=dialog.querySelector('.dialog-body');button.disabled=true;
  const alert=body.querySelector('[role="alert"]');alert.textContent='Preparing encrypted offer...';
  try{
    const offer=await api('relay/'+encodeURIComponent(file.id),{method:'POST',timeoutMs:120000},true);
    if(owner!==session||!dialog.open||dialog.querySelector('.dialog-body')!==body){if(owner===session)await api('relay/'+encodeURIComponent(offer.series),{method:'DELETE'},true).catch(()=>{});return;}
    openDialog(`<h2>Encrypted offer ready</h2><p>Open the receiver page on a device authorized to reach this relay. Share the ticket and encryption key separately through trusted channels.</p><label for="relay-endpoint">Receiver address</label><input id="relay-endpoint" readonly value="${escape(offer.endpoint+'/receive')}"><label for="relay-ticket">Download ticket</label><input id="relay-ticket" readonly autocomplete="off" value="${escape(offer.ticket)}"><label for="relay-key">Encryption key</label><input id="relay-key" readonly autocomplete="off" value="${escape(offer.key)}"><button class="secondary" data-relay-revoke="${escape(offer.series)}">Revoke offer</button>`);
  }catch(error){if(owner===session&&dialog.querySelector('.dialog-body')===body){alert.textContent=error.message;button.disabled=false;}}
}
dialog.addEventListener('close',()=>{if(!dialog.open&&dialog.querySelector('#relay-ticket'))dialog.replaceChildren();});

async function resumeUpload(item,target,onProgress){
  const base='uploads/'+item.id;
  if(item.digest===undefined)item.digest=crypto.subtle
    ?Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await item.file.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('')
    :null;
  const meta={name:item.file.name,size:item.file.size,digest:item.digest,target};
  let state=await api(base,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(meta)},true);
  if(state.complete){if(!state.file)throw Error("Previously completed file is unavailable. Check the workspace.");return state.file;}
  if(state.size!==item.file.size||!Number.isSafeInteger(state.received)||state.received<0||state.received>state.size||
      state.chunkSize!==1024*1024|| (state.received<state.size&&state.received%state.chunkSize!==0))throw Error('Invalid upload progress received.');
  onProgress(state.received);
  while(state.received<state.size){
    const end=Math.min(state.received+state.chunkSize,state.size);
    const next=await api(base+'/chunk?offset='+state.received,{method:'PUT',body:item.file.slice(state.received,end)},true);
    if(next.received!==end||next.size!==state.size||next.chunkSize!==state.chunkSize)throw Error('Upload progress was not confirmed. Retry this file.');
    state=next;onProgress(state.received);
  }
  const done=await api(base+'/finish',{method:'POST'},true);
  if(!done.complete||!done.file)throw Error('Upload completion was not confirmed. Retry this file.');
  return done.file;
}

function addFile() {
  const targets = state.sync.targets ?? [];
  const options = targets.map(target => '<option value="' + escape(target.id) + '"' +
    (target.folder === state.folder ? ' selected' : '') + '>' + escape(targetLabel(target)) + '</option>').join('');
  const destination = '<label for="destination">Save to</label><select id="destination" name="destination">' + options + '<option value="workspace">PocketPC workspace only</option></select>';
  openDialog('<h2>' + (targets.length ? 'Send to my PC' : 'Add files') + '</h2><p>Select files from this device. ' + fileKinds + ', up to 25 MB each.</p><form id="add-form"><label for="input-file">Files</label><input id="input-file" name="file" type="file" multiple accept="' + acceptedFiles + '" required>' + destination + '<div id="upload-progress" role="status" aria-live="polite"></div><p role="alert"></p><button class="primary" type="submit">Send files</button><button class="secondary" type="button" id="discard-uploads" hidden>Discard unfinished uploads</button></form>');
  const form = dialog.querySelector('#add-form');
  const picker = form.querySelector('#input-file');
  const selected = form.querySelector('#destination');
  const button = form.querySelector('button');
  const progress = form.querySelector('#upload-progress');
  const error = form.querySelector('[role="alert"]');
  let batch = [];
  const discard=form.querySelector('#discard-uploads');
  let busy = false;
  const preventCancel = event => { if (busy) event.preventDefault(); };
  dialog.addEventListener('cancel', preventCancel);
  dialog.addEventListener('close', () => dialog.removeEventListener('cancel', preventCancel), { once: true });
  picker.addEventListener('change', () => { batch = []; progress.replaceChildren(); error.textContent = ''; });
  discard.addEventListener('click',async()=>{
    if(busy)return;
    busy=true;discard.disabled=true;button.disabled=true;dialog.querySelector('.close').disabled=true;
    try{
      for(const item of batch.filter(item=>!item.done)){
        try{await api('uploads/'+item.id,{method:'DELETE'},true)}
        catch(error){if(error.status!==404&&error.status!==409)throw error}
      }
      batch=[];picker.value='';progress.replaceChildren();error.textContent='Unfinished uploads discarded. Confirmed files were retained.';
      picker.disabled=false;selected.disabled=false;button.textContent='Send files';discard.hidden=true;
    }catch(cause){error.textContent='Could not confirm cancellation. Reconnect and try again. '+cause.message}
    finally{busy=false;discard.disabled=false;button.disabled=false;dialog.querySelector('.close').disabled=false}
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    if (!batch.length) {
      const files = Array.from(picker.files);
      if (files.length > 20) { error.textContent = 'Choose at most 20 files per batch.'; return; }
      if (files.some(file => !file.size || file.size > 25 * 1024 * 1024)) { error.textContent = 'Each file must be non-empty and no larger than 25 MB.'; return; }
      batch = files.map(file => ({
        file, id: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''),
        status: 'Waiting', done: false,
      }));
    }
    const toPc = selected.value !== 'workspace';
    const paint = () => {
      progress.innerHTML = '<ul class="upload-list">' + batch.map(item => '<li><strong>' + escape(item.file.name) +
        '</strong><small class="' + (item.done ? 'sync-ok' : '') + '">' + escape(item.status) + '</small></li>').join('') + '</ul>';
    };
    busy = true; picker.disabled = true; selected.disabled = true; button.disabled = true;
    const close = dialog.querySelector('.close');
    close.disabled = true;
    error.textContent = '';
    try {
      for (const item of batch.filter(item => !item.done)) {
        item.status = 'Uploading'; paint();
        try {
          await resumeUpload(item,toPc?selected.value:null,received=>{
            item.status='Uploading '+Math.floor(100*received/item.file.size)+'% ('+size(received)+' / '+size(item.file.size)+')';paint();
          });
          item.done = true;
          item.status = toPc ? 'Queued for PC' : 'Saved to workspace';
        } catch (cause) { item.status = cause.message; }
        paint();
      }
      const failed = batch.filter(item => !item.done).length;
      if (failed) {
        error.textContent = failed + ' file(s) not confirmed. Retry only these files; completed uploads will not be repeated.';
        button.textContent = 'Retry unfinished files';
        discard.hidden=false;
      } else {
        state.page = 'Files';
        state.folder = toPc ? (targets.find(target => target.id === selected.value)?.folder ?? '') : 'Added files';
        state.query = '';
        dialog.close();
        // A failed refresh must not misreport a confirmed upload as lost.
        await refreshFiles().catch(() => {});
        renderOwner();
        message(batch.length + (toPc ? ' file(s) queued for your PC.' : ' file(s) added.'));
      }
    } finally {
      busy = false; button.disabled = false; close.disabled = false;
    }
  });
}

function fileActions(file) {
  if (file.offline) return waiting();
  if (state.role === "viewer") return openDialog(`<h2>${escape(file.name)}</h2><p>Read-only access</p><button class="primary" data-action-preview="${file.id}">Open file</button><button class="secondary" data-file-download="${file.id}">Download</button>`);
  const targets = state.sync.targets ?? [];
  const sample = Boolean(file.url);
  openDialog(`<h2>${escape(file.name)}</h2><p class="muted">${escape(file.folder)}${file.size ? ' · ' + size(file.size) : ''}</p>
    <button class="primary" data-action-preview="${file.id}">Open file</button>
    <button class="secondary" data-drop="${file.id}">Drop to another device</button>
    <button class="secondary" data-file-download="${file.id}">Download to this device</button>
    ${state.relay && state.role==='owner' && !sample && file.size<=4*1024*1024 ? `<button class="secondary" data-relay-offer="${file.id}">Advanced: encrypted offer</button>` : ''}
    ${!sample && offlineFilesAvailable() ? '<a class="secondary" href="/offline-files#' + encodeURIComponent(file.id) + '">Keep offline</a>' : ''}
    ${sample ? '' : `<button class="secondary" data-favorite-file="${file.id}" data-enabled="${file.favorite ? '0' : '1'}">${file.favorite ? 'Remove from favorites' : 'Add to favorites'}</button>`}
    ${!sample && file.mime.startsWith('text/plain') && file.size <= 256 * 1024 ? `<button class="secondary" data-edit-note="${file.id}">Edit text as new copy</button>` : ''}
    ${loadDesk().pins.includes('p:'+file.id) ? `<button class="secondary" data-unpin="p:${file.id}">Remove shortcut from desktop</button>` : `<button class="secondary" data-pin-file="${file.id}">Add shortcut to desktop</button>`}
    ${targets.length ? `<button class="secondary" data-copy-file="${file.id}">Copy to PC folder</button>` : ''}${state.vault && !sample ? `<button class="secondary" data-vault-copy="${file.id}">Copy into private vault</button>` : ''}`);
}

function noteEditor(file, text = '') {
  const targets = state.sync.targets ?? [];
  const name = file ? file.name.replace(/(\.[^.]+)$/, ' (edited)$1') : 'Untitled.txt';
  const preferred = file?.folder ?? state.folder;
  const options = targets.map(target => '<option value="' + escape(target.id) + '"' + (target.folder === preferred ? ' selected' : '') + '>' + escape(targetLabel(target)) + '</option>').join('');
  openDialog(`<h2>${file ? 'Edit a copy' : 'New note'}</h2><p>Save as a new text file. Existing PC files are never overwritten.</p>
    <form id="note-form"><label for="note-name">Filename (.txt, .md or .csv)</label><input id="note-name" name="name" required value="${escape(name)}" maxlength="128">
    <label for="note-content">Note</label><textarea id="note-content" name="content" rows="8" required maxlength="262144"></textarea>
    <label for="note-target">Save to</label><select id="note-target" name="target">${options}<option value="workspace">PocketPC workspace only</option></select>
    <p role="alert"></p><button class="primary" type="submit">Save new file</button></form>`);
  dialog.querySelector('#note-content').value = text;
  let previous = '', id = randomId();
  workingForm('#note-form', async form => {
    const name = String(form.get('name'));
    const content = String(form.get('content'));
    const target = String(form.get('target'));
    const bytes = new TextEncoder().encode(content);
    if (!/\.(txt|md|csv)$/i.test(name) || !bytes.length || bytes.length > 256 * 1024) throw new Error('Choose a text filename and enter up to 256 KB of text.');
    const signature = JSON.stringify([name, content, target]);
    if (previous && previous !== signature) id = randomId();
    previous = signature;
    const query = new URLSearchParams({ name, uploadId: id });
    if (target !== 'workspace') { query.set('saveToPc', '1'); query.set('target', target); }
    await api('files?' + query, { method: 'POST', body: new Blob([bytes], { type: 'text/plain' }) }, true);
    dialog.close();
    await refreshFiles().catch(() => {});
    message(target === 'workspace' ? 'Note saved.' : 'Note queued for your PC.');
  });
}

function newFolder() {
  const targets = state.sync.targets ?? [];
  if (!targets.length) return message('No writable PC folder is available.');
  openDialog(`<h2>New PC folder</h2><p>Creates an empty folder on your PC. Existing files and folders are not changed.</p>
    <form id="new-folder-form"><label for="folder-name">Folder name</label><input id="folder-name" name="name" required maxlength="80">
    <label for="folder-target">Create inside</label><select id="folder-target" name="target">${targets.map(target => '<option value="' + escape(target.id) + '"' + (target.folder === state.folder ? ' selected' : '') + '>' + escape(targetLabel(target)) + '</option>').join('')}</select>
    <p role="alert"></p><button class="primary" type="submit">Create folder</button></form>`);
  workingForm('#new-folder-form', async form => {
    const result = await api('folders/' + form.get('target') + '/create?' + new URLSearchParams({ name: form.get('name') }), { method: 'POST' }, true);
    dialog.close();
    message('Created ' + result.folder + '. It will appear after the next scan.');
    await refreshSync();
  });
}

function copyFile(file) {
  const targets = state.sync.targets ?? [];
  if (!targets.length) return message('No writable PC folder is available.');
  const options = targets.map(target => '<option value="' + escape(target.id) + '">' + escape(targetLabel(target)) + '</option>').join('');
  openDialog(`<h2>Copy to PC</h2><p>A new copy will be saved. Your original file will not be changed or deleted.</p>
    <form id="copy-form"><label for="copy-name">New filename</label><input id="copy-name" name="name" value="${escape(file.name)}" required maxlength="128">
    <label for="copy-target">Destination folder</label><select id="copy-target" name="target">${options}</select>
    <p role="alert"></p><button class="primary" type="submit">Save copy</button></form>`);
  let previous = '', copyId = randomId();
  workingForm('#copy-form', async form => {
    const values = [form.get('name'), form.get('target')];
    const signature = JSON.stringify(values);
    if (previous && previous !== signature) copyId = randomId();
    previous = signature;
    const query = new URLSearchParams({ name: values[0], target: values[1], uploadId: copyId });
    await api('files/' + file.id + '/copy?' + query, { method: 'POST' }, true);
    dialog.close();
    await refreshFiles().catch(() => {});
    message('Copy queued for the selected PC folder.');
  });
}

let vaultDialogToken = null;
let vaultExpiryTimer;
let vaultCopyId = null;
dialog.addEventListener('close', () => {
  if (!vaultDialogToken) return;
  const credential = vaultDialogToken;
  vaultDialogToken = null;
  vaultCopyId = null;
  clearTimeout(vaultExpiryTimer);
  // The close event is queued; a different dialog may already be open.
  // Still lock the vault, but never clear the newly opened screen.
  if(!dialog.open)dialog.replaceChildren();
  void api('vault/lock', {method:'POST',headers:{Authorization:'Bearer '+credential}}).catch(()=>{});
});
async function manageVault() {
  const credential = owner;
  const info = await api('vault', {}, true);
  if (credential !== owner) return;
  vaultDialogToken = credential;
  clearTimeout(vaultExpiryTimer);
  if (!info.unlocked) {
    const setup = !info.configured;
    openDialog('<h2>Private vault</h2><p>' + (setup ? 'Create a separate encrypted space. Use a unique passphrase of at least 16 characters; there is no recovery if it is forgotten. Ordinary PC files are not protected automatically.' : 'Unlock for five minutes. Closing this screen locks the vault.') + '</p>' +
      '<form id="vault-access"><label>Vault passphrase<input name="passphrase" type="password" autocomplete="' + (setup ? 'new-password' : 'current-password') + '" minlength="16" maxlength="512" required></label>' +
      (setup ? '<label>Confirm passphrase<input name="confirm" type="password" autocomplete="new-password" minlength="16" maxlength="512" required></label><label>Fresh authenticator or recovery code<input name="code" type="password" autocomplete="one-time-code" maxlength="22" required></label>' : '') +
      '<p role="alert"></p><button class="primary" type="submit">' + (setup ? 'Create vault' : 'Unlock vault') + '</button></form>');
    workingForm('#vault-access', async (form) => {
      const passphrase = form.get('passphrase');
      if (setup && passphrase !== form.get('confirm')) throw new Error('Passphrases do not match.');
      const options = jsonOptions({passphrase});
      if (setup) options.headers['X-PocketPC-Code'] = String(form.get('code')).trim();
      dialog.querySelector('#vault-access').reset();
      await api('vault/' + (setup ? 'setup' : 'unlock'), options, true);
      if (vaultDialogToken === credential && dialog.open) await manageVault();
      else await api('vault/lock',{method:'POST',headers:{Authorization:'Bearer '+credential}}).catch(()=>{});
    });
    return;
  }
  const files = await api('vault/files',{},true);
  if (owner !== credential || vaultDialogToken !== credential) return;
  openDialog('<h2>Private vault</h2><p>Unlocked until ' + escape(new Date(info.expires).toLocaleTimeString()) + '. Files here are separate encrypted copies. Downloads leave the vault.</p><button class="secondary" data-vault-lock>Lock now</button>' +
    (vaultCopyId && byId(vaultCopyId) ? '<p>Copy <strong>'+escape(byId(vaultCopyId).name)+'</strong> into this vault? The original and existing shares remain unchanged.</p><button class="primary" data-vault-confirm-copy>Encrypt this copy</button><button class="secondary" data-vault-cancel-copy>Cancel copy</button>' : '') +
    '<div class="device-list">' + (files.length ? files.map(file=>'<div class="device-session"><div><strong>'+escape(file.name)+'</strong><small>'+size(file.size)+'</small></div><div class="actions"><button class="secondary" data-vault-download="'+escape(file.id)+'" data-name="'+escape(file.name)+'">Download</button><button class="secondary" data-vault-remove="'+escape(file.id)+'">Remove copy</button></div></div>').join('') : '<p>No files yet.</p>') + '</div>' +
    '<form id="vault-upload"><label>Add private copy<input name="file" type="file" accept="'+acceptedFiles+'" required></label><p role="alert"></p><button class="primary" type="submit">Encrypt and add</button></form>');
  workingForm('#vault-upload',async form=>{
    const file=form.get('file');
    if (!file.size) throw new Error('Choose a non-empty file.');
    await api('vault/files?'+new URLSearchParams({name:file.name}),{method:'POST',body:file},true);
    if (vaultDialogToken === credential && dialog.open) await manageVault();
  });
  vaultExpiryTimer=setTimeout(()=>{if(vaultDialogToken===credential && dialog.open){dialog.close();message('Private vault locked.');}},Math.max(0,info.expires-Date.now()));
}
async function managePasskeys() {
  const keys = await api('passkeys', {}, true);
  openDialog('<h2>Passkeys</h2><p>Sign in with your device PIN, fingerprint or face verification. Choose owner or read-only access for each passkey. Keep your authenticator and recovery codes as a backup.</p>' +
    '<div class="device-list pc-security-records">' + keys.map(key => '<div class="device-session"><div><strong>' + escape(key.label) + '</strong><small>' + (key.role === 'viewer' ? 'Read-only · ' : 'Owner · ') + (key.used ? 'Last used ' + escape(new Date(key.used).toLocaleDateString()) : 'Not used yet') + '</small></div><div class="passkey-actions"><button class="secondary" data-change-passkey="' + escape(key.id) + '" data-current-role="' + escape(key.role) + '">' + (key.role==='viewer'?'Make owner':'Make read-only') + '</button><button class="secondary" data-remove-passkey="' + escape(key.id) + '">Revoke</button></div></div>').join('') + '</div>' +
    '<form id="passkey-enroll"><label>Passkey name<input name="label" maxlength="60" required placeholder="My phone"></label><label>Access<select name="role"><option value="owner">Owner — full access</option><option value="viewer">Read-only — browse and download</option></select></label><label>Fresh authenticator or recovery code<input name="code" type="password" autocomplete="one-time-code" maxlength="22" required></label><p role="alert"></p><button class="primary" type="submit">Create passkey</button></form>');
  const form = dialog.querySelector('#passkey-enroll');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button'); button.disabled = true;
    try {
      const request = jsonOptions({ label: form.elements.label.value, role: form.elements.role.value });
      request.headers['X-PocketPC-Code'] = form.elements.code.value.trim();
      form.elements.code.value = '';
      const { options, requestId } = await api('passkeys/register-options', request, true);
      const publicKey = { ...options, challenge: fromBase64url(options.challenge), user: {...options.user, id:fromBase64url(options.user.id)},
        excludeCredentials: (options.excludeCredentials ?? []).map(item => ({...item,id:fromBase64url(item.id)})) };
      const result = await navigator.credentials.create({ publicKey });
      await api('passkeys/register', jsonOptions({ requestId, response: credentialJson(result,true) }), true);
      await managePasskeys();
    } catch (error) { form.querySelector('[role=alert]').textContent = error.message; }
    finally { button.disabled = false; }
  });
}
function removePasskey(id) {
  openDialog('<h2>Revoke passkey?</h2><p>This removes its ability to sign in and disconnects sessions created with it. Your authenticator and other passkeys still work.</p><form id="passkey-revoke"><label>Fresh authenticator or recovery code<input name="code" type="password" required maxlength="22" autocomplete="one-time-code"></label><p role="alert"></p><button class="primary" type="submit">Revoke passkey</button></form>');
  const form = dialog.querySelector('#passkey-revoke');
  form.addEventListener('submit', async event => {
    event.preventDefault(); const button = form.querySelector('button'); button.disabled = true;
    try {
      await api('passkeys/' + encodeURIComponent(id), { method:'DELETE', headers:{'X-PocketPC-Code':form.elements.code.value.trim()} }, true);
      await managePasskeys();
    } catch (error) { if (error.status === 401 && !await api('files', {}, true).then(() => true, () => false)) forgetOwner(); else form.querySelector('[role=alert]').textContent = error.message; }
    finally { button.disabled = false; }
  });
}
function changePasskeyRole(id,currentRole) {
  const role=currentRole==='viewer'?'owner':'viewer';
  openDialog('<h2>'+ (role==='viewer'?'Make this passkey read-only?':'Grant owner access?') +'</h2><p>'+
    (role==='viewer'?'This passkey will only browse and download approved files. It will no longer be able to upload, share, write to your PC, or manage security.':'This passkey will gain full workspace owner permissions, including transfers, approved PC writes and security management.')+
    ' Existing sessions from this passkey will be disconnected. Previously sent cached links and downloads are not removed.</p>'+
    '<form id="passkey-change-role"><label>Fresh authenticator or recovery code<input name="code" type="password" required maxlength="22" autocomplete="one-time-code"></label><p role="alert"></p><button class="primary" type="submit">Confirm '+(role==='viewer'?'read-only':'owner')+' access</button><button class="secondary" type="button" data-passkeys>Cancel</button></form>');
  const form=dialog.querySelector('#passkey-change-role');
  form.addEventListener('submit',async event=>{
    event.preventDefault();const button=form.querySelector('button');button.disabled=true;
    const credential=owner;
    try{
      const options=jsonOptions({role});options.headers['X-PocketPC-Code']=form.elements.code.value.trim();form.elements.code.value='';
      const result=await api('passkeys/'+encodeURIComponent(id)+'/role',options,true);
      if(owner!==credential)return;
      if(result.currentSessionRevoked){forgetOwner();message('Passkey access changed. Sign in again.');return;}
      await managePasskeys();message('Passkey permissions updated. '+result.disconnected+' session(s) disconnected.');
    }catch(error){
      if(owner!==credential)return;
      if(error.status===401&&!await api('session',{},true).then(()=>true,()=>false)){forgetOwner();return;}
      form.querySelector('[role=alert]').textContent=error.message;
    }finally{button.disabled=false;}
  });
}
async function showConnection(){
  const start=performance.now();
  const info=await api('connection',{},true);
  const names={local:'PC only',lan:'Trusted local network','private-remote':'Authorized private network'};
  const delay=Math.round(performance.now()-start);
  openDialog('<h2>Connection</h2><p>Current PC endpoint and connection status. Save this address privately; it does not include your login credentials.</p>'+
    '<div class="device-list pc-connection-facts"><div class="device-session"><div><strong>'+escape(names[info.mode]??info.mode)+'</strong><small>'+escape(info.encrypted?'HTTPS':'HTTP — test files only')+' · '+delay+' ms server round trip</small></div></div>'+
    '<div class="device-session"><div><strong>'+escape(info.authRequired?'Authenticator configured':'Workspace key access')+'</strong><small>'+(info.allowedPeerCount===null?'Private remote peer restrictions not enabled':escape(info.allowedPeerCount)+' approved private-network peers')+'</small></div></div></div>'+
    (info.certificateExpires?'<p class="muted">Certificate expires '+escape(new Date(info.certificateExpires).toLocaleDateString())+'</p>':'')+
    (info.peer?'<p class="muted">This session is bound to your private peer '+escape(info.peer)+'. It expires after '+escape(info.remoteIdleMinutes)+' minutes without authenticated requests or 24 hours.</p>':'')+
    '<label for="receiver-address">Workspace address</label><input id="receiver-address" readonly value="'+escape(info.endpoint)+'"><div class="actions"><button class="primary" data-copy-address>Copy address</button><button class="secondary" data-connection>Refresh</button><a class="secondary" href="/connect" target="_blank" rel="noopener">Check connection</a></div>'+
    '<label for="phone-setup-link">Phone setup link</label><input id="phone-setup-link" readonly value="'+escape(info.endpoint+'/connect')+'"><button class="secondary" data-copy-setup-link>Copy setup link</button><p class="muted">The link contains only the address, not a sign-in or enrollment key. '+(info.mode==='local'?'This is a PC-only address; configure an authorized network before connecting a phone.':info.encrypted?'Paste it into the Android companion or open it on the phone.':'Use a browser for trusted LAN testing only; the Android companion requires HTTPS.')+'</p>'+
    '<p class="muted">Open '+escape(info.endpoint)+'/connect on the phone before leaving home. The PC must stay online and the device must already have an authorized network route. This is not a public internet connection.</p>');
}
async function connectedDevices() {
  const devices = await api('devices', {}, true);
  openDialog(`<h2>Connected devices</h2><p>Revoke a session to disconnect that browser. ${state.authenticator ? 'A new sign-in requires a registered passkey or the workspace key plus authenticator or recovery code.' : state.deviceApproval ? 'A new sign-in requires local PC approval.' : 'A device with the workspace key can sign in again.'}</p>
    <div class="device-list pc-security-records">${devices.map(device => `<div class="device-session"><div><strong>${escape(device.name)}${device.current ? ' (this device)' : ''}</strong><small>${device.role === 'viewer' ? 'Read-only' : 'Owner'}</small>
    <small>${device.peer ? 'Private peer: '+escape(device.peer)+' / ':''}${device.lastSeen ? 'Last active: ' + escape(new Date(device.lastSeen).toLocaleString()) : 'Last activity unknown'}</small></div>
    ${device.current ? '' : `<button class="secondary" data-revoke-device="${device.id}">Disconnect</button>`}</div>`).join('')}</div>${state.authenticator?'<button class="secondary" data-secure-workspace>Secure workspace</button>':''}`);
}

async function manageStorage() {
  const cache = await api('storage', {}, true);
  openDialog(`<h2>Sync & storage</h2><p>${cache.files} cached PC files · ${size(cache.bytes)}. ${cache.paused ? 'Synchronization is paused.' : 'Synchronization is running.'}</p>
    <p>Pause sync to stop new scans and PC saves. Cached files remain available. Clearing the cache removes unused synced copies from PocketPC, not Windows originals. Copies required by transfers or pending jobs are retained.</p>
    <button class="primary" data-toggle-sync="${cache.paused ? 'resume' : 'pause'}">${cache.paused ? 'Resume synchronization' : 'Pause synchronization'}</button>
    ${cache.paused ? '<button class="secondary" data-clear-cache>Clear unused cached copies</button>' : ''}`);
}

async function showAudit() {
  const events = await api('audit', {}, true);
  openDialog(`<h2>Activity log</h2><p>Recent workspace security, sync and sharing events. This log is not a complete security audit.</p>
    ${events.length ? '<div class="device-list">' + events.map(event => '<div class="device-session"><div><strong>' + escape(event.detail) + '</strong><small>' + escape(new Date(event.created).toLocaleString()) + '</small></div></div>').join('') + '</div>' : '<p>No activity yet.</p>'}`);
}

function receiverAddress() {
  const address = location.origin + '/receive';
  openDialog(`<h2>Receiver address</h2><p>Open or scan this address on the other computer, phone or tablet. The recipient needs a route to this development workspace, not a PocketPC installation.</p>${shareQr(address,'Receiver page QR')}
    <input id="receiver-address" readonly value="${escape(address)}" aria-label="Receiver address">
    <button class="primary" data-copy-address>Copy address</button><p class="muted">The receiver does not need your workspace key.</p>`);
}

let liveSearch = { q: '', folder: '', offset: 0, category:'all',sort:'name' };
let currentLiveFiles = [];
function livePreviewAllowed(file) {
  return file.mime === 'application/pdf' || (file.mime.startsWith('text/plain') && file.size <= 2 * 1024 * 1024) ||
    ['image/png','image/jpeg','image/webp','image/gif','image/bmp','audio/mpeg','audio/wav','video/mp4'].includes(file.mime);
}
async function liveBrowser() {
  const query = new URLSearchParams(liveSearch);
  const result = await api('live?' + query, {}, true);
  liveSearch.offset = result.offset;
  currentLiveFiles = result.files;
  const folders = (state.sync.folders ?? []).filter(folder => folder.state !== 'paused');
  const categories = [['all','All types'],['documents','Documents'],['images','Images'],['media','Audio & video'],['archives','Archives']];
  const sorts = [['name','Filename'],['recent','Recently modified'],['size','Largest first']];
  const options = (list, selected) => list.map(([key,label]) => '<option value="' + escape(key) + '"' + (key === selected ? ' selected' : '') + '>' + escape(label) + '</option>').join('');
  const active = [liveSearch.q ? '"' + liveSearch.q + '"' : '', folders.find(folder => folder.id === liveSearch.folder)?.folder,
    liveSearch.category !== 'all' ? categories.find(([key]) => key === liveSearch.category)?.[1] : '',
    liveSearch.sort !== 'name' ? sorts.find(([key]) => key === liveSearch.sort)?.[1] : ''].filter(Boolean).join(', ');
  openDialog(`<h2>Live PC files</h2><p class="muted">Opened from your PC. Nothing is stored in PocketPC unless you choose it.</p>
    <details id="live-filters" class="live-filters"><summary>Search and filters${active ? '<small>' + escape(active) + '</small>' : ''}</summary>
    <form id="live-search"><label for="live-query">Search</label><input id="live-query" name="q" value="${escape(liveSearch.q)}" placeholder="Search filenames">
    <label for="live-folder">Folder</label><select id="live-folder" name="folder">${options([['', 'All folders'], ...folders.map(folder => [folder.id ?? '', folder.folder])], liveSearch.folder)}</select>
    <label for="live-category">File type</label><select id="live-category" name="category">${options(categories, liveSearch.category)}</select>
    <label for="live-sort">Sort</label><select id="live-sort" name="sort">${options(sorts, liveSearch.sort)}</select>
    <p role="alert"></p><button class="primary" type="submit">Search / refresh</button></form></details>
    <p class="muted">${result.total ? result.offset + 1 : 0}–${result.offset + result.files.length} of ${result.total} files</p>
    <div class="live-results">${result.files.map(liveRow).join('') || '<p>No matching live files. Try again after the scan completes.</p>'}</div>
    <div class="actions">${result.offset > 0 ? '<button class="secondary" data-live-page="' + Math.max(0, result.offset - 100) + '">Previous</button>' : ''}${result.offset + result.files.length < result.total ? '<button class="secondary" data-live-page="' + (result.offset + 100) + '">Next</button>' : ''}${state.role !== "viewer" && state.sync.targets?.length ? '<button class="secondary" data-pc-copies>PC copy jobs</button>' : ''}</div>
    <details class="live-about"><summary>About live PC files</summary><p>Browse approved folders without caching every file. Open files from approved PC folders${state.role === 'viewer' ? ' or download them directly.' : ', send copies to other devices, or download directly. A Drop prepares the selected copy on the PC, not on your phone.'}</p></details>`);
  workingForm('#live-search', async form => {
    liveSearch = { q: form.get('q'), folder: form.get('folder'), offset: 0, category:form.get('category'),sort:form.get('sort') };
    await liveBrowser();
  });
}

// Two everyday actions stay visible; the rest sit behind a native "More" disclosure.
function liveRow(file) {
  const id = escape(file.id);
  const main = (livePreviewAllowed(file) ? '<button class="secondary" data-live-preview="' + id + '">Preview</button>' : '') +
    '<button class="secondary" data-live-download="' + id + '">Download</button>';
  let more = '';
  if (state.role !== 'viewer') {
    if (file.snapshotAllowed) more += '<button class="secondary" data-live-drop="' + id + '">Drop to another device</button>';
    more += '<button class="secondary" data-live-share="' + id + '">Share link</button>';
    if (state.sync.targets?.length) more += '<button class="secondary" data-live-copy="' + id + '">Copy on PC</button>';
    if (file.snapshotAllowed) more += '<button class="secondary" data-live-cache="' + id + '">Keep a copy in PocketPC</button>';
  }
  return '<div class="live-result"><div><strong>' + escape(file.name) + '</strong><small>' + escape(file.folder) + ' · ' + size(file.size) + ' · ' + escape(new Date(file.modified).toLocaleDateString()) + '</small></div><div class="actions">' + main +
    (more ? '<details class="live-more"><summary class="secondary">More<span class="sr-only"> actions for ' + escape(file.name) + '</span></summary><div class="actions">' + more + '</div></details>' : '') + '</div></div>';
}

function liveCopyForm(file) {
  const targets=state.sync.targets??[];
  if(!targets.length)return message('No approved writable PC folder is available.');
  openDialog(`<h2>Copy on PC</h2><p>${escape(file.name)} · ${size(file.size)}</p><p>Copies directly between approved PC folders without using phone storage or the PocketPC cache. The original stays unchanged. Existing filenames cannot be overwritten.</p>
    <form id="live-copy-form"><label for="live-copy-name">New filename</label><input id="live-copy-name" name="name" value="${escape(file.name)}" required maxlength="128">
    <label for="live-copy-target">Destination folder</label><select id="live-copy-target" name="target">${targets.map(target=>'<option value="'+escape(target.id)+'">'+escape(targetLabel(target))+'</option>').join('')}</select>
    <p role="alert"></p><button class="primary" type="submit">Start copy</button></form><button class="secondary" data-live-return>Back to live files</button>`);
  let requestId=randomId(),previous='';
  workingForm('#live-copy-form',async form=>{
    const name=String(form.get('name')),target=String(form.get('target'));
    const signature=JSON.stringify([name,target]);
    if(previous&&previous!==signature)requestId=randomId();
    previous=signature;
    await api('pc-copies',jsonOptions({fileId:file.id,name,target,requestId}),true);
    await showPcCopies();
  });
}
function pcCopyRows(jobs){
  return jobs.length?jobs.map(job=>{
    const active=job.state==='running'||job.state==='cancelling';
    const phase=({preparing:'Preparing',copying:'Copying',verifying:'Verifying bytes',publishing:'Publishing new file',done:'Finished'})[job.phase]??'Working';
    const percent=job.size?Math.round(Math.min(1,job.bytes/job.size)*100):100;
    return `<div class="device-session pc-copy-job"><div><strong>${escape(job.name)}</strong><small>${escape(job.folder)} · ${size(job.size)}</small><small>${escape(active?(job.state==='cancelling'?'Cancelling…':phase):({completed:'Completed',cancelled:'Cancelled',failed:'Failed'})[job.state]??job.state)}</small>
      ${active?`<progress value="${percent}" max="100" aria-label="Copy progress"></progress><small>${percent}% · ${size(job.bytes)} / ${size(job.size)}</small>`:''}
      ${job.error?'<small class="offline-copy">'+escape(job.error)+'</small>':''}</div>
      ${job.state==='running'?'<button class="secondary" data-cancel-pc-copy="'+escape(job.id)+'">Cancel copy</button>':''}</div>`;
  }).join(''):'<p>No copy jobs yet.</p>';
}
async function showPcCopies(){
  const jobs=await api('pc-copies',{},true);
  openDialog('<h2>PC copy jobs</h2><p>Only one direct file copy runs at a time. You can close this panel; jobs continue while the PC and originating session remain available. History resets when the server restarts.</p><div id="pc-copy-list" class="device-list" aria-live="polite">'+pcCopyRows(jobs)+'</div><button class="secondary" data-live-return>Browse live files</button>');
}
async function refreshPcCopies(snapshot){
  const panel=dialog.querySelector('#pc-copy-list');
  if(!dialog.open||!panel||state.role==='viewer')return;
  const credential=owner;
  const jobs=snapshot ?? await api('pc-copies',{},true);
  if(credential===owner&&dialog.open&&panel===dialog.querySelector('#pc-copy-list')){
    const markup=pcCopyRows(jobs);
    if(panel.innerHTML!==markup)panel.innerHTML=markup;
  }
}
async function showDiskCapacity(){
  const volumes=await api('disk-capacity',{},true);
  openDialog('<h2>PC disk space</h2><p>Available storage on the volumes containing your approved root folders. Different folders may be on the same volume.</p>'+
    (volumes.length?volumes.map(volume=>{
      const total=volume.bytesTotal,free=volume.bytesAvailable,used=Math.max(0,total-free);
      const percent=Math.round(Math.max(0,Math.min(1,used/(total||1)))*100);
      return '<div class="pc-storage"><strong>'+escape(volume.folder)+'</strong><small>'+size(free)+' available of '+size(total)+'</small><progress max="100" value="'+percent+'" aria-label="Disk usage"></progress></div>';
    }).join(''):'<p>Disk capacity is unavailable. Check whether the approved folders are online.</p>')+'<button class="secondary" data-disk-capacity>Refresh</button>');
}

async function transferCenter() {
  const [shares, sent] = await Promise.all([api('shares', {}, true), api('activity', {}, true)]);
  openDialog(`<h2>Shares & Drops</h2><h3>Active guest links</h3>
    ${shares.length ? shares.map(share => `<div class="device-session"><div><strong>${escape(share.file.name)}</strong><small>Expires ${escape(new Date(share.expires).toLocaleTimeString())}</small><button class="text-btn" data-share-address="${escape(share.token)}">Show link</button></div><button class="secondary" data-revoke-share="${escape(share.token)}">Revoke</button></div>`).join('') : '<p>No active guest links.</p>'}
    <h3>File requests</h3>${sent.filter(item => item.request).map(item => {
      const active = !item.closed && item.expires > Date.now() && !item.returned;
      return `<div class="device-session"><div><strong>${item.returned ? escape(item.returned.name) : 'Upload request'}</strong><small>${item.returned ? 'File submitted' : active ? 'Expires ' + escape(new Date(item.expires).toLocaleTimeString()) : 'Closed or expired'}</small>${active ? '<button class="text-btn" data-request-address="' + escape(item.id) + '">Show link</button>' : ''}</div>${active ? '<button class="secondary" data-close-delivery="' + escape(item.id) + '">Revoke</button>' : ''}</div>`;
    }).join('') || '<p>No file requests.</p>'}
    <h3>Sent Drops</h3>${sent.filter(item => item.file).map(item => {
      const active = !item.closed && item.expires > Date.now();
      return `<div class="device-session"><div><strong>${escape(item.file.name)}${item.files.length > 1 ? ' +' + (item.files.length - 1) : ''}</strong><small>${active ? 'Active until ' + escape(new Date(item.expires).toLocaleTimeString()) : item.closed ? 'Closed' : 'Expired'}${item.returned ? ' · Return received' : ''}</small></div>${active ? '<button class="secondary" data-close-delivery="' + escape(item.id) + '">Close</button>' : ''}</div>`;
    }).join('') || '<p>No recent Drops.</p>'}<p class="muted">Revoking stops future downloads, not copies already downloaded.</p>`);
}

function invalidateDeliveryPreview(){
  ++previewRequest;
  if(reader.open)reader.close();
  reader.replaceChildren();
  releasePreview();
}
function viewFile(file, route) {
  return `<div class="delivery-file"><div class="file-open"><span class="file-icon type-${kind(file).toLowerCase()}">${kind(file)}</span>
    <span class="file-label"><strong>${escape(file.name)}</strong><small>${size(file.size)}</small></span></div>
    <div class="actions">${file.downloadOnly ? '' : `<button class="primary" data-open-delivery="${escape(file.id)}">Open file</button>`}
    <a class="secondary" href="${route}" download>Download</a></div></div>`;
}

function renderReceiver() {
  const session = state.receiver;
  const delivered = session?.files ?? (session?.file ? [session.file] : []);
  app.className = 'guest';
  app.innerHTML = `<header class="workspace-head recipient-heading"><div><p class="page-kicker">PocketPC / Browser delivery</p><h1>Receive files</h1><p>No app or account needed.</p></div></header>
    <section class="receive-panel recipient-panel">${!session ?
    '<h2>Code expired</h2><button class="primary" data-new>Get new code</button>' : session.file ?
    `<h2 class="receipt-title">${icon('check')} ${delivered.length === 1 ? 'File received' : delivered.length + ' files received'}</h2>${delivered.map(file => viewFile(file, '/api/receivers/' + session.id + '/file?file=' + encodeURIComponent(file.id))).join('')}
    <div class="return-box"><h2>Send a file back</h2>${session.returned ?
      `<p>${escape(session.returned.name)} / ${session.approved ? 'Saved to workspace' : 'Awaiting approval'}</p>` :
      `<label for="return-original">Return for</label><select id="return-original">${delivered.map(file => '<option value="' + escape(file.id) + '">' + escape(file.name + ' / ' + file.folder) + '</option>').join('')}</select><label class="drop-area">Drop a file here, or choose a file<input id="return-file" type="file" accept="${acceptedFiles}"></label><p class="muted">Up to 25 MB. One return per session.</p>`}</div>
    <button class="secondary" data-new>End session and get new code</button>` :
    `<div class="recipient-ready"><span class="receive-icon">${icon('pc')}</span><div><h2>Ready to receive</h2><p>Have the sender scan this QR or give them your code. Nothing is sent until they confirm.</p></div></div>
    <div class="recipient-pairing"><div class="recipient-qr" data-pair-url="${escape(receiverPairUrl(location.origin,session.code))}">${shareQr(receiverPairUrl(location.origin,session.code),'Receiver pairing QR')}</div>
    <div class="recipient-code-panel"><p class="page-kicker">Recipient code</p><div class="receiver-code"><output class="code" aria-label="Receiver code">${session.code}</output>
    <button class="secondary" data-copy-code>Copy code</button></div><p class="muted">Expires after 10 minutes.</p><button class="secondary" data-new>Get new code</button></div></div>`}</section>`;
  const fileInput = app.querySelector('#return-file');
  if (!fileInput) return;
  const zone = fileInput.closest('.drop-area');
  fileInput.addEventListener('change', () => sendReturn(fileInput.files[0]));
  zone.addEventListener('dragover', event => { event.preventDefault(); zone.dataset.dragging = ''; });
  zone.addEventListener('dragleave', () => delete zone.dataset.dragging);
  zone.addEventListener('drop', event => {
    event.preventDefault();
    delete zone.dataset.dragging;
    sendReturn(event.dataTransfer.files[0]);
  });
}

async function sendReturn(file) {
  if (!file || sendingReturn) return;
  sendingReturn = true;
  const activeReceiver = receiverId;
  const nextButton = app.querySelector('[data-new]');
  if (nextButton) nextButton.disabled = true;
  message('Sending ' + file.name + '…');
  try {
    const original = app.querySelector('#return-original')?.value ?? state.receiver.file.id;
    const response = await api('receivers/' + activeReceiver + '/return?name=' + encodeURIComponent(file.name) + '&original=' + encodeURIComponent(original),
      { method: 'POST', body: file });
    if (activeReceiver !== receiverId) return;
    state.receiver = response;
    renderReceiver();
    message('Sent back for approval.');
  } catch (error) { message(error.message); }
  finally { sendingReturn = false; if (nextButton) nextButton.disabled = false; }
}

async function newReceiver() {
  if (creatingReceiver || sendingReturn) return;
  creatingReceiver = true;
  try {
  const previous = receiverId;
  if(previous){
    // Do not announce a fresh session until the old capability is confirmed closed.
    try{await api('receivers/'+previous,{method:'DELETE'});}
    catch(error){if(error.status!==404)throw new Error('Could not confirm the previous session closed. Retry before getting a new code.');}
    receiverId=null;
    clearValue('sessionStorage','pocketpc.receiver');
    state.receiver=null;
    invalidateDeliveryPreview();
    renderReceiver();
  }
  const next = await api('receivers', { method: 'POST' });
  invalidateDeliveryPreview();
  receiverId = next.id;
  storeValue('sessionStorage', 'pocketpc.receiver', receiverId);
  state.receiver = next;
  renderReceiver();
  } finally { creatingReceiver = false; }
}

function showRequest(id) {
  const url = new URL('/request?drop=' + encodeURIComponent(id), location.origin).href;
  openDialog(`<h2>Request a Drop</h2><p>Share this link or QR. The recipient can upload one supported file (up to 25 MB) within 10 minutes, without an account or app. Review it before saving.</p>${shareQr(url,'Upload request QR')}<label>Request link<input id="receiver-address" readonly value="${escape(url)}"></label><div class="actions"><button class="primary" data-copy-address>Copy link</button><button class="secondary" data-close-delivery="${escape(id)}">Revoke</button></div>`);
}
async function renderRequest() {
  app.className = 'guest';
  const route = 'requests/' + encodeURIComponent(guestId ?? '');
  let request;
  try { request = await api(route); }
  catch {
    app.innerHTML = '<header class="workspace-head"><h1>File request unavailable</h1></header><p>Ask the sender for a new link, or retry if the PC is offline.</p>';
    return;
  }
  app.innerHTML = '<header class="workspace-head recipient-heading"><div><p class="page-kicker">PocketPC / File request</p><h1>Send a requested file</h1><p>No app or account needed.</p></div></header><section class="receive-panel recipient-panel">' +
    (request.submitted ? '<h2>File submitted</h2><p>Your file was submitted for the owner’s review. No further upload is needed.</p>' :
    '<p>Choose one file to send for review. No PocketPC account or app needed.</p><form id="request-upload"><label>Choose file<input id="request-file" type="file" accept="' + acceptedFiles + '" required></label><p class="muted">Supported file types, up to 25 MB.</p><button class="primary" type="submit">Submit file</button><p role="alert"></p></form>') + '</section>';
  const form = app.querySelector('#request-upload');
  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const file = form.querySelector('#request-file').files[0];
    const button = form.querySelector('button');
    if (!file || button.disabled) return;
    button.disabled = true;
    try {
      await api(route + '?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
      app.innerHTML = '<header class="workspace-head"><h1>File submitted</h1></header><section class="receive-panel"><p>Your file was submitted for the owner’s review.</p></section>';
    } catch (error) {
      form.querySelector('[role=alert]').textContent = error.message;
      button.disabled = false;
    }
  });
}
async function renderGuest() {
  app.className = 'guest';
  try {
    guestFile = await api('guest/' + encodeURIComponent(guestId ?? ''));
    app.innerHTML = '<header class="workspace-head recipient-heading"><div><p class="page-kicker">PocketPC / Guest delivery</p><h1>Shared file</h1><p>Open or download the selected copy. No account needed.</p></div></header><section class="receive-panel recipient-panel">' +
      viewFile(guestFile, '/api/guest/' + encodeURIComponent(guestId) + '/file') + '</section>';
  } catch {
    app.innerHTML = '<header class="workspace-head"><h1>Guest link unavailable</h1></header><p>The link may have expired, been revoked, or the PC may be unreachable. Ask the sender for a new link or retry when connected.</p>';
  }
}

async function refreshActivity(snapshot) {
  if (state.role === "viewer") return;
  const credential = owner;
  const next = snapshot ?? await api('activity', {}, true);
  if (owner !== credential) return;
  if (JSON.stringify(next) === JSON.stringify(state.activity)) return;
  if (next.some(session => session.returned && !state.activity.find(old => old.id === session.id)?.returned)) {
    message('A file arrived. Open Returns to review it.');
  }
  state.activity = next;
  const container = app.querySelector('#activity');
  if (container) {
    const focused=captureWorkspaceFocus(container);
    container.innerHTML = activity();
    restoreWorkspaceFocus(container,focused,app.querySelector('.dock [aria-current="page"]'));
  }
}

async function refreshFiles(snapshot) {
  const credential = owner;
  const next = [...demoFiles(), ...(snapshot ?? await api('files', {}, true))];
  if (owner !== credential) return;
  if (JSON.stringify(next) !== JSON.stringify(state.files)) {
    state.files = next;
    state.selected = new Set([...state.selected].filter(id => next.some(file => file.id === id)));
    pendingFileRender = true;
  }
  if (pendingFileRender && !deskDrag && !dialog.open && !reader.open && document.activeElement?.id !== 'search') {
    const focused=captureWorkspaceFocus(app);
    renderOwner();
    restoreWorkspaceFocus(app,focused,app.querySelector('.dock [aria-current="page"]'));
    pendingFileRender = false;
  }
}

async function refreshSync(snapshot, snapshotJobs) {
  const credential = owner;
  const next = snapshot ?? await api('sync', {}, true);
  const jobs = state.role === 'viewer' ? [] : snapshotJobs ?? await api('write-jobs', {}, true);
  if (owner !== credential) return;
  if (JSON.stringify(next) === JSON.stringify(state.sync) && JSON.stringify(jobs) === JSON.stringify(state.jobs)) return;
  const labels = sync => JSON.stringify((sync.folders ?? []).map(f => f.folder));
  const foldersChanged = labels(next) !== labels(state.sync);
  state.sync = next;
  state.jobs = jobs;
  const add = app.querySelector('[data-add]');
  if (add) add.textContent = next.targetReady ? 'Send to my PC' : 'Add files';
  const newFolderButton = app.querySelector('[data-new-folder]');
  if (newFolderButton) newFolderButton.hidden = !next.targetReady;
  updateSyncSummary();
  refreshSyncPanels();
  const saves=app.querySelector('#desktop-saves');
  if(saves){
    const markup=desktopSaves();
    if(saves.innerHTML!==markup)saves.innerHTML=markup;
  }
  if(foldersChanged&&app.querySelector('.desk'))pendingFileRender=true;
  if (foldersChanged) {
    const navigation = app.querySelector('#folder-navigation');
    if (navigation) {
      const focused = captureWorkspaceFocus(navigation);
      navigation.innerHTML = folderNavigation();
      restoreWorkspaceFocus(navigation, focused, navigation.querySelector('button') ?? app.querySelector('#search'));
    }
  }
}

function saveDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function onClick(event) {
  const move = event.target.closest('[data-move-save]');
  if (move) {
    const jobId = move.dataset.moveSave;
    const target = move.parentElement.querySelector('select').value;
    if (!target) { message('Choose another PC folder first.'); return; }
    await api('write-jobs/' + encodeURIComponent(jobId) + '?target=' + encodeURIComponent(target), { method: 'POST' }, true);
    moveSaveTargets.delete(jobId);
    await refreshSync();
    return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  const data = button.dataset;
  if (state.role === 'owner' && deskActions.some(key => key in data)) return onDeskClick(data,button);
  if ('shellSearch' in data || 'shellSettings' in data) {
    if(!owner||!state.role||app.className!=='owner')return;
    if('shellSettings' in data&&state.role!=='owner')return;
    const destination='shellSearch' in data?'Files':'My PC';
    app.querySelector('.dock [data-page="'+destination+'"]')?.click();
    if(destination==='Files')app.querySelector('#search')?.focus({preventScroll:true});
  } else if ('cancelEnrollment' in data) {
    const credential = pendingEnrollment;
    clearEnrollment();
    if (credential) await api('enrollment', { method: 'DELETE', headers: { Authorization: 'Bearer ' + credential } }).catch(() => {});
    renderSignIn();
  } else if ('connection' in data) {
    await showConnection();
  } else if ('secureWorkspace' in data) {
    openDialog('<h2>Secure workspace</h2><p>Keep this browser signed in, disconnect every other workspace session, and close active guest links, Drops and temporary relay capabilities.</p><p>Existing PC files and returned documents are preserved. Incomplete uploads from disconnected devices are discarded. Already downloaded copies, enrolled passkeys, durable relay registrations and independent cloud credentials are not revoked. If the relay is unreachable, new relay sharing is paused and revocation remains unconfirmed.</p><form id="secure-workspace-form"><label>Fresh authenticator or recovery code<input name="code" required type="password" autocomplete="one-time-code" maxlength="22"></label><p role="alert"></p><button class="primary" type="submit">Disconnect others and close shares</button></form>');
    workingForm('#secure-workspace-form',async values=>{
      const result=await api('devices/secure-workspace',{method:'POST',timeoutMs:120000,headers:{'X-PocketPC-Code':String(values.get('code'))}},true);
      await connectedDevices();
      const relayNote=result.relayRevocation==='closed'?' Temporary relay capabilities closed.':result.relayRevocation==='unconfirmed'?' Relay revocation NOT confirmed. New relay sharing paused. Retry Secure workspace.':'';
      message(result.sessions+' device session(s) disconnected, '+result.shares+' link(s) and '+result.drops+' Drop(s) closed.'+relayNote);
      if(result.relayRevocation==='unconfirmed')dialog.querySelector('.dialog-body')?.insertAdjacentHTML('afterbegin','<p role="alert">Relay revocation could not be confirmed. New relay sharing is paused; retry Secure workspace with a fresh code.</p>');
    });
  } else if ('storage' in data) {
    await manageStorage();
  } else if ('audit' in data) {
    await showAudit();
  } else if ('receiveAddress' in data) {
    receiverAddress();
  } else if ('diskCapacity' in data) {
    await showDiskCapacity();
  } else if ('pcCopies' in data) {
    await showPcCopies();
  } else if (data.cancelPcCopy) {
    button.disabled=true;
    try{await api('pc-copies/'+encodeURIComponent(data.cancelPcCopy)+'/cancel',{method:'POST'},true);await refreshPcCopies()}
    finally{button.disabled=false}
  } else if (data.liveCopy) {
    const file=currentLiveFiles.find(item=>item.id===data.liveCopy);
    if(file)liveCopyForm(file);
  } else if ('liveReturn' in data) {
    await liveBrowser();
  } else if ('recentPc' in data) {
    liveSearch={q:'',folder:'',offset:0,category:'all',sort:'recent'};
    await liveBrowser();
  } else if (data.liveFolder) {
    liveSearch = { q: '', folder: data.liveFolder, offset: 0, category:'all',sort:'name' };
    await liveBrowser();
  } else if ('liveFiles' in data) {
    liveSearch = { q: '', folder: '', offset: 0, category:'all',sort:'name' };
    if ('fromView' in data) {
      // Carry the current search, folder and type over to the PC catalog.
      liveSearch.q = state.query.trim();
      liveSearch.folder = (state.sync.folders ?? []).find(folder => folder.state !== 'paused' && folder.folder === state.folder)?.id ?? '';
      liveSearch.category = state.category;
    }
    await liveBrowser();
  } else if ('livePage' in data) {
    liveSearch.offset = Number(data.livePage);
    await liveBrowser();
  } else if (data.liveDownload) {
    button.disabled = true;
    try {
      const ticket = await api('live/' + data.liveDownload + '/ticket', { method: 'POST' }, true);
      const link = document.createElement('a');
      link.href = ticket.url; link.download = ''; link.click();
      message('Live download requested.');
    } finally { button.disabled = false; }
  } else if (data.livePreview) {
    const file = currentLiveFiles.find(file => file.id === data.livePreview);
    if (file) {
      button.disabled = true;
      try {
        const ticket = await api('live/' + file.id + '/ticket?preview=1', { method: 'POST' }, true);
        dialog.close();
        await openDocument(file, { route: ticket.url });
      } finally { button.disabled = false; }
    }
  } else if (data.liveShare) {
    const file = currentLiveFiles.find(file => file.id === data.liveShare);
    if (file) {
      button.disabled = true;
      try {
        const result = await api('live/' + file.id + '/share', { method: 'POST' }, true);
        const url = location.origin + '/guest?drop=' + encodeURIComponent(result.token);
        openDialog(`<h2>Live file link</h2>${shareQr(url,'Live guest file QR')}<p>${escape(file.name)} · 10 minutes. The PC must remain online and the file unchanged. This link expires on server restart or device disconnection.</p><input id="guest-url" readonly value="${escape(url)}"><div class="actions"><button class="primary" data-copy>Copy link</button><button class="secondary" data-revoke="${escape(result.token)}">Revoke link</button></div>`);
      } finally { button.disabled = false; }
    }
  } else if (data.liveDrop) {
    const file=currentLiveFiles.find(item=>item.id===data.liveDrop);
    if(!file||!file.snapshotAllowed||state.role!=='owner')return;
    const credential=owner,body=dialog.querySelector('.dialog-body');
    button.disabled=true;
    try{
      const saved=await api('live/'+encodeURIComponent(file.id)+'/cache',{method:'POST'},true);
      // Creating a verified PC-side snapshot must not auto-send it, reopen a
      // closed/replaced dialog, or transfer file bytes through the phone.
      if(owner!==credential||state.role!=='owner'||!dialog.open||dialog.querySelector('.dialog-body')!==body)return;
      if(!saved?.id||saved.name!==file.name)throw Error('The selected copy could not be confirmed. Refresh PC files.');
      state.files=[...state.files.filter(item=>item.id!==saved.id),saved];
      dropFiles([saved]);
    }finally{button.disabled=false;}
  } else if (data.liveCache) {
    button.disabled = true;
    try {
      await api('live/' + data.liveCache + '/cache', { method: 'POST' }, true);
      message('Copy saved in PocketPC. Open Files or Drop to use it.');
      await refreshFiles();
    } finally { button.disabled = false; }
  } else if ('copyAddress' in data) {
    const input = dialog.querySelector('#receiver-address');
    try { await navigator.clipboard.writeText(input.value); message('Receiver address copied.'); }
    catch { input.focus(); input.select(); message('Select and copy the displayed address.'); }
  } else if ('copySetupLink' in data) {
    const input=dialog.querySelector('#phone-setup-link');
    try{await navigator.clipboard.writeText(input.value);message('Phone setup link copied.');}
    catch{input.focus();input.select();message('Select and copy the phone setup link.');}
  } else if ('requestDrop' in data) {
    button.disabled = true;
    try {
      const request = await api('requests', { method: 'POST' }, true);
      showRequest(request.id);
    } finally { button.disabled = false; }
  } else if (data.requestAddress) {
    showRequest(data.requestAddress);
  } else if ('dropReturns' in data) {
    const credential=owner;
    await refreshActivity();
    if(credential===owner&&state.role==='owner')openDialog('<h2>Incoming files</h2><p>Review returned documents and requested files. Returned documents can be saved to the original project folder when available.</p><div class="file-list">'+activity()+'</div>');
  } else if ('transferCenter' in data) {
    await transferCenter();
  } else if (data.shareAddress) {
    const url = location.origin + '/guest?drop=' + encodeURIComponent(data.shareAddress);
    openDialog(`<h2>Guest link</h2>${shareQr(url,'Guest file link QR')}<input id="receiver-address" readonly value="${escape(url)}" aria-label="Guest link"><button class="primary" data-copy-address>Copy link</button><button class="secondary" data-transfer-center>Back to shares</button>`);
  } else if (data.revokeShare) {
    await api('share/' + data.revokeShare, { method: 'DELETE' }, true);
    await transferCenter();
  } else if (data.closeDelivery) {
    await api('activity/' + data.closeDelivery + '/delivery', { method: 'DELETE' }, true);
    await transferCenter();
  } else if (data.toggleSync) {
    button.disabled = true;
    try { await api('storage/' + data.toggleSync, { method: 'POST' }, true); await refreshSync(); await manageStorage(); }
    finally { button.disabled = false; }
  } else if ('clearCache' in data) {
    openDialog('<h2>Clear cached PC copies?</h2><p>Windows originals, uploads and copies still needed by transfers or jobs are preserved. Sync will remain paused.</p><button class="primary" data-confirm-clear-cache>Clear unused copies</button>');
  } else if ('confirmClearCache' in data) {
    button.disabled = true;
    try {
      const result = await api('storage/cache', { method: 'DELETE' }, true);
      dialog.close();
      await refreshFiles();
      message('Removed ' + result.removed + ' cached copies; retained ' + result.retained + '.');
    } finally { button.disabled = false; }
  } else if (data.excludeFolder || data.includeFolder) {
    button.disabled = true;
    try { await api('sync-folders/' + (data.excludeFolder || data.includeFolder), { method: data.excludeFolder ? 'POST' : 'DELETE' }, true); await refreshSync(); }
    finally { button.disabled = false; }
  } else if (data.page || data.project) {
    state.page = data.page ?? 'Files';
    state.folder = data.project ?? '';
    state.query = '';
    state.favoriteOnly = false;
    state.category = 'all';
    renderOwner();
    window.scrollTo({ top: 0, behavior: 'instant' });
    app.querySelector('[aria-current="page"]')?.focus({ preventScroll: true });
    if (state.page === 'My PC') await refreshSystem();
  } else if ('folder' in data) {
    const focused=document.activeElement===button;
    state.folder = data.folder;
    const navigation=app.querySelector('#folder-navigation');
    navigation.innerHTML = folderNavigation();
    renderFileList();
    if(focused){
      const fallback=[...navigation.querySelectorAll('button')].find(el=>el.getClientRects().length)??app.querySelector('#search');
      fallback?.focus({preventScroll:true});
    }
  } else if(data.fileCategory&&state.page==='Files'){
    if(libraryCategories.some(([key])=>key===data.fileCategory)){state.category=data.fileCategory;renderFileList();}
  } else if(data.fileLayout&&state.page==='Files'){
    if(['list','grid'].includes(data.fileLayout)){state.fileLayout=data.fileLayout;renderFileList();}
  } else if ('favorites' in data) {
    state.favoriteOnly = !state.favoriteOnly;
    button.setAttribute('aria-pressed', String(state.favoriteOnly));
    button.textContent = 'Favorites';
    renderFileList();
  } else if (data.fileActions) {
    const file = byId(data.fileActions); if (file) fileActions(file);
  } else if (data.actionPreview) {
    const file = byId(data.actionPreview); if (file) { dialog.close(); await preview(file); }
  } else if (data.fileDownload) {
    const file = byId(data.fileDownload);
    if (file) {
      const blob = file.url ? await fetch(file.url).then(response => { if (!response.ok) throw new Error('File unavailable.'); return response.blob(); }) : await api('files/' + file.id, {}, true);
      saveDownload(blob, file.name);
    }
  } else if (data.favoriteFile) {
    await api('files/' + data.favoriteFile + '/favorite', { method: data.enabled === '1' ? 'POST' : 'DELETE' }, true);
    dialog.close();
    await refreshFiles();
  } else if (data.copyFile) {
    const file = byId(data.copyFile); if (file) copyFile(file);
  } else if ('newNote' in data) {
    noteEditor(null);
  } else if ('newFolder' in data) {
    newFolder();
  } else if (data.editNote) {
    const file = byId(data.editNote);
    if (file && file.mime.startsWith('text/plain') && file.size <= 256 * 1024) {
      const blob = await api('files/' + file.id, {}, true);
      noteEditor(file, await blob.text());
    }
  } else if (data.vaultCopy) {
    vaultCopyId=data.vaultCopy;
    await manageVault();
  } else if ('vaultConfirmCopy' in data) {
    if (!vaultCopyId) return;
    button.disabled=true;
    try {
      await api('vault/copy/'+encodeURIComponent(vaultCopyId),{method:'POST'},true);
      vaultCopyId=null;
      if(dialog.open && vaultDialogToken===owner) await manageVault();
    } finally {button.disabled=false;}
  } else if ('vaultCancelCopy' in data) {
    vaultCopyId=null;
    await manageVault();
  } else if ('vault' in data) {
    await manageVault();
  } else if ('vaultLock' in data) {
    await api('vault/lock',{method:'POST'},true);
    await manageVault();
  } else if (data.vaultDownload) {
    const blob=await api('vault/files/'+encodeURIComponent(data.vaultDownload),{},true);
    if(vaultDialogToken===owner && dialog.open) saveDownload(blob,data.name);
  } else if (data.vaultRemove) {
    openDialog('<h2>Remove encrypted copy?</h2><p>This removes this vault copy. Any original PC or phone file is unchanged. This is not a secure erase of backups.</p><button class="primary" data-vault-confirm-remove="'+escape(data.vaultRemove)+'">Remove vault copy</button><button class="secondary" data-vault>Cancel</button>');
  } else if(data.vaultConfirmRemove) {
    await api('vault/files/'+encodeURIComponent(data.vaultConfirmRemove),{method:'DELETE'},true);
    await manageVault();
  } else if ('passkeys' in data) {
    await managePasskeys();
  } else if (data.removePasskey) {
    removePasskey(data.removePasskey);
  } else if (data.changePasskey) {
    changePasskeyRole(data.changePasskey,data.currentRole);
  } else if ('devices' in data) {
    await connectedDevices();
  } else if (data.revokeDevice) {
    openDialog('<h2>Disconnect this device?</h2><p>Its current session will be revoked. Your files and other sessions remain intact.</p><button class="primary" data-confirm-revoke-device="' + escape(data.revokeDevice) + '">Disconnect session</button>');
  } else if (data.confirmRevokeDevice) {
    await api('devices/' + data.confirmRevokeDevice, { method: 'DELETE' }, true);
    await connectedDevices();
  } else if ('closeReader' in data) reader.close();
  else if ('openDelivery' in data) {
    const file = path === '/receive' ? (state.receiver?.files ?? []).find(file => file.id === data.openDelivery) : guestFile;
    if (!file) return;
    const base = path === '/receive' ? 'receivers/' + receiverId : 'guest/' + encodeURIComponent(guestId);
    const download = '/api/' + base + '/file' + (path === '/receive' ? '?file=' + encodeURIComponent(file.id) : '');
    await openDocument(file, { route: download + (path === '/receive' ? '&preview' : '?preview'), download });
  } else if (data.selectDrop) {
    const file = byId(data.selectDrop);
    if (!file) return;
    if (file.offline) return waiting();
    if (state.selected.has(file.id)) state.selected.delete(file.id);
    else if (state.selected.size >= 20) return message('Choose up to 20 files.');
    else state.selected.add(file.id);
    renderFileList();
    const send = app.querySelector('[data-send-selected]');
    send.disabled = !state.selected.size;
    send.textContent = 'Send selected (' + state.selected.size + ')';
  } else if ('sendSelected' in data) {
    dropFiles([...state.selected].map(byId).filter(Boolean));
  } else if (data.preview) { const file = byId(data.preview); if (file) await preview(file); else message('File changed. Refreshing your workspace.'); }
  else if (data.drop) { const file = byId(data.drop); if (file) drop(file); else message('File changed. Refreshing your workspace.'); }
  else if (data.share) { const file = byId(data.share); if (file) await share(file); else message('File changed. Refreshing your workspace.'); }
  else if('relayStatus' in data){await showRelayStatus();}
  else if(data.relayOffer){const file=byId(data.relayOffer);if(file)await relayOfferDialog(file);}
  else if(data.relayCreate){const file=byId(data.relayCreate);if(file)await createRelayOffer(file,event.target.closest('button'));}
  else if(data.relayRevoke){await api('relay/'+encodeURIComponent(data.relayRevoke),{method:'DELETE'},true);dialog.close();message('Encrypted relay offer revoked.');}
  else if (data.revoke) {
    await api('share/' + data.revoke, { method: 'DELETE' }, true);
    dialog.close();
    message('Guest link revoked.');
  }
  else if ('add' in data) addFile();
  else if ('copyCode' in data) {
    try { await navigator.clipboard.writeText(state.receiver.code); message('Receiver code copied.'); }
    catch {
      const range = document.createRange();
      range.selectNodeContents(app.querySelector('.code'));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      message('Receiver code selected. Copy it using your browser.');
    }
  }
  else if ('copy' in data) {
    const input = dialog.querySelector('#guest-url');
    try { await navigator.clipboard.writeText(input.value); message('Guest link copied.'); }
    catch { input.focus(); input.select(); message('Link selected. Copy it with Ctrl+C.'); }
  } else if (data.approve) {
    const session = state.activity.find(item => item.id === data.approve);
    const requestTargets = session.request ? (state.sync.targets ?? []) : [];
    openDialog(`<h2>Save to ${escape(session.returned.folder)}?</h2><p>${escape(session.returned.name)}</p>
      <p class="muted">${session.canSaveToPc ? 'Save a new copy to your original PC folder, or keep it in the workspace only.' : 'The approved file will be saved in your PocketPC workspace.'}</p>
      <button class="secondary" data-review="${session.id}">Preview returned file</button>
      ${requestTargets.length ? '<label>Approved PC destination<select id="request-target"><option value="">Choose a folder</option>' + requestTargets.map(target=>'<option value="'+escape(target.id)+'">'+escape(targetLabel(target))+'</option>').join('') + '</select></label>' : ''}
      ${session.canSaveToPc || requestTargets.length ? `<button class="primary" data-save="${session.id}" data-pc="1">Save to PC</button>` : ''}
      <button class="${session.canSaveToPc ? 'secondary' : 'primary'}" data-save="${session.id}">Save to workspace only</button>
      <button class="secondary" data-dismiss="${session.id}">Dismiss return</button>`);
  } else if (data.review) {
    const session = state.activity.find(item => item.id === data.review);
    dialog.close();
    await openDocument(session.returned, { load: () => api('activity/' + session.id + '/review', {}, true) });
  } else if (data.dismiss) {
    openDialog('<h2>Dismiss this return?</h2><p>The unapproved copy will be removed from PocketPC. Your original PC file is unchanged.</p><button class="secondary" data-confirm-dismiss="' + escape(data.dismiss) + '">Dismiss returned copy</button>');
  } else if (data.confirmDismiss) {
    await api('activity/' + data.confirmDismiss, { method: 'DELETE' }, true);
    dialog.close();
    await refreshActivity();
    message('Returned copy dismissed.');
  } else if (data.save) {
    const destination = dialog.querySelector('#request-target');
    if (data.pc && destination && !destination.value) return message('Choose an approved PC folder first.');
    const query = data.pc ? '?saveToPc=1' + (destination ? '&target=' + encodeURIComponent(destination.value) : '') : '';
    await api('activity/' + data.save + query, { method: 'POST' }, true);
    dialog.close();
    await refreshFiles();
    await refreshActivity();
    message(data.pc ? 'Return queued for saving to your PC.' : 'Return saved to your workspace.');
  } else if (data.download) {
    const file = state.activity.find(item => item.id === data.download)?.returned;
    if (file) saveDownload(await api('activity/' + data.download + '/file', {}, true), file.name);
  } else if ('disconnect' in data) {
    openDialog('<h2>Disconnect this device?</h2><p>Reconnect using a registered passkey or your usual sign-in method. Files on your PC are not removed.</p><button class="primary" data-confirm-disconnect>Disconnect</button>');
  } else if ('confirmDisconnect' in data) {
    await api('owner', { method: 'DELETE' }, true);
    forgetOwner();
  } else if ('new' in data) await newReceiver();
}

document.addEventListener('change', event => {
  const select = event.target.closest('select[data-move-target]');
  if (select) moveSaveTargets.set(select.dataset.moveTarget, select.value);
});
document.addEventListener('click', event => onClick(event).catch(error => {if(error.code!=='SESSION_CHANGED')message(error.message);}));

async function poll(force=false) {
  if(checkSharedCredential())return;
  if(path==='/'&&state.privateRemote&&owner){
    const action=remoteSessionAction(Date.now(),remoteLastInteraction,document.hidden);
    if(action==='lock'){
      const credential=owner;
      forgetOwner();
      message('Remote workspace locked after inactivity. Sign in again.');
      void api('owner',{method:'DELETE',headers:{Authorization:'Bearer '+credential}}).catch(()=>{});
      return;
    }
    if(action==='pause')return;
  }
  if (polling || !pollTimer || (!force && Date.now()<retryAfter)) return;
  if(document.hidden)return;
  polling = true;
  const credential = owner;
  try {
    if (path === '/') {
      const query = new URLSearchParams();
      if (state.page === 'My PC') query.set('system','1');
      if (dialog.open && dialog.querySelector('#pc-copy-list')) query.set('copies','1');
      const snapshot = await api('workspace-state?' + query, {}, true);
      if (owner !== credential) return;
      await refreshSync(snapshot.sync,snapshot.jobs);
      if (owner !== credential) return;
      await refreshFiles(snapshot.files);
      if (owner !== credential) return;
      if (snapshot.activity) await refreshActivity(snapshot.activity);
      if (snapshot.system) await refreshSystem(snapshot.system);
      if (snapshot.copies) await refreshPcCopies(snapshot.copies);
    }
    if (path === '/receive' && receiverId) {
      const currentId = receiverId;
      const next = await api('receivers/' + currentId).catch(error => {
        if (error.status === 404) return null;
        throw error;
      });
      if (currentId === receiverId && !sendingReturn && JSON.stringify(next) !== JSON.stringify(state.receiver)) {
        if(!next||(!next.file&&state.receiver?.file))invalidateDeliveryPreview();
        state.receiver = next;
        renderReceiver();
      }
    }
    if(path!=='/'||owner===credential)setConnection(true);
  } catch (error) {
    if (path === '/' && owner !== credential) return;
    if (path === '/' && error.status === 401 && state.shared) forgetOwner();
    else {pollFailures++;retryAfter=Date.now()+reconnectDelay(pollFailures);setConnection(false);}
  }
  finally { polling = false; }
}

async function start() {
  const menu=document.querySelector('.shell-menu');
  menu?.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&menu.open){event.preventDefault();menu.open=false;menu.querySelector('summary')?.focus();}
  });
  const other = document.querySelector('#other-view');
  const phoneLink = document.querySelector('.phone-link');
  if (params.has('phone') && path === '/') {
    phoneLink.href = '/';
    phoneLink.textContent = 'Full-size workspace';
    phoneLink.hidden = false;
    return phonePreview();
  }
  if (embedded) {
    document.documentElement.dataset.embedded = '';
    document.querySelector('.brand').href = '/?embedded=1';
  }
  if (path !== '/') { other.href = path === '/receive' ? sendPath : embedded ? '/?embedded=1' : '/'; other.textContent = path === '/receive' ? 'Send from workspace' : 'Open workspace'; }
  if (path === '/request') { other.hidden = true; return renderRequest(); }
  if (path === '/guest') return renderGuest();
  if (path === '/receive') {
    if (!receiverId) await newReceiver();
    else {
      state.receiver = await api('receivers/' + receiverId).catch(error => {
        if (error.status === 404) return null;
        throw error;
      });
      renderReceiver();
    }
  } else {
    const files = await getOwner();
    if (files === null) return renderSignIn();
    state.files = [...samples, ...files];
    await startOwner();
  }
  beginPolling();
}

function phonePreview() {
  const groups = [
    { name: 'Apple', phones: [
      { id: '393', width: 393, height: 852, name: 'iPhone 16' },
      { id: '440', width: 440, height: 956, name: 'iPhone 16 Pro Max' },
    ] },
    ...[
      ['S22', [['', 360, 780], ['+', 360, 780], [' Ultra', 360, 772]]],
      ['S23', [['', 360, 780], ['+', 360, 780], [' Ultra', 384, 824], [' FE', 360, 780]]],
      ['S24', [['', 360, 780], ['+', 384, 832], [' Ultra', 384, 832], [' FE', 360, 780]]],
      ['S25', [['', 360, 780], ['+', 384, 832], [' Ultra', 384, 832], [' Edge', 384, 832], [' FE', 360, 780]]],
      ['S26', [['', 360, 780], ['+', 384, 832], [' Ultra', 412, 891], [' FE', 360, 780]]],
    ].map(([series, variants]) => ({
      name: 'Samsung Galaxy ' + series,
      phones: variants.map(([variant, width, height]) => ({
        id: 'galaxy-' + series.toLowerCase() + (variant === '+' ? '-plus' : variant.toLowerCase().replace(/^ /, '-')),
        name: 'Galaxy ' + series + variant, width, height, samsung: true,
      })),
    })),
    { name: 'Generic Android', phones: [
      { id: '360', width: 360, height: 800, name: 'Compact Android' },
      { id: '412', width: 412, height: 915, name: 'Large Android' },
    ] },
  ];
  const presets = groups.flatMap(group => group.phones);
  const initial = presets.find(phone => phone.id === params.get('phone')) ?? presets[0];
  app.className = 'phone-preview';
  app.innerHTML = `<header class="preview-controls">
    <h1>Phone sizes</h1>
    <label for="phone-size">Device size</label>
    <select id="phone-size">${groups.map(group =>
      `<optgroup label="${group.name}">${group.phones.map(phone =>
      `<option value="${phone.id}" ${phone === initial ? 'selected' : ''}>
        ${phone.name} · ${phone.width} × ${phone.height}
      </option>`).join('')}</optgroup>`).join('')}</select>
    <p id="preset-note" class="muted" hidden>Representative CSS viewport. Samsung display settings and browser controls can change the visible size.</p>
    </header>
    <div class="preview-stage"><div class="preview-frame">
      <iframe src="/?embedded=1" title="PocketPC phone preview"></iframe>
    </div></div>`;
  const select = app.querySelector('#phone-size');
  const stage = app.querySelector('.preview-stage');
  const frame = app.querySelector('.preview-frame');
  const screen = frame.querySelector('iframe');
  const note = app.querySelector('#preset-note');
  const resize = () => {
    const phone = presets.find(item => item.id === select.value);
    const scale = Math.min(1, stage.clientWidth / phone.width);
    note.hidden = !phone.samsung;
    frame.style.width = phone.width * scale + 'px';
    frame.style.height = phone.height * scale + 'px';
    screen.style.width = phone.width + 'px';
    screen.style.height = phone.height + 'px';
    screen.style.transform = 'scale(' + scale + ')';
  };
  select.addEventListener('change', () => {
    resize();
    const url = new URL(location.href);
    url.searchParams.set('phone', select.value);
    history.replaceState(null, '', url);
  });
  new ResizeObserver(resize).observe(stage);
  resize();
}

start().catch(error => {
  app.className = 'guest';
  app.innerHTML = '<section class="receive-panel"><h1>Unable to open PocketPC</h1><p>' + escape(error.message) + '</p><p>Check that your PC server is running, and open its exact address.</p><button class="primary" id="retry-start">Try again</button><p><a href="/connect">Check connection</a></p>'+(path==='/'?'<p><a href="/offline-files">Open offline library</a> / <a href="/offline">Open offline outbox</a></p>':'')+'</section>';
  app.querySelector('#retry-start').addEventListener('click',()=>location.reload());
});
