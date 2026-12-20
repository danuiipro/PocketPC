import { supported,openOutbox,settings,unlock,addFile,listFiles,readFile,removeFile } from './offline-store.js';
const root=document.querySelector('#offline-root'),status=document.querySelector('#status');
const accepted='.pdf,.txt,.csv,.md,.png,.jpg,.jpeg,.webp,.gif,.bmp,.heic,.docx,.xlsx,.pptx,.zip,.rar,.7z,.mp3,.wav,.mp4,.mov';
const esc=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const size=n=>n>=1024*1024?(n/1024/1024).toFixed(1)+' MiB':Math.ceil(n/1024)+' KiB';
let db,key,expiry,busy=false,ready=false,epoch=0;
const say=text=>status.textContent=text;
const pending=new Map();
const owner=()=>localStorage.getItem('pocketpc.owner')??sessionStorage.getItem('pocketpc.owner');
const retryable=message=>Object.assign(Error(message),{retryable:true});
function clearPending(){pending.clear()}

function clearKey(){
  key=undefined;epoch++;clearTimeout(expiry);clearPending();
  root.replaceChildren();status.textContent='';
}
function lock(){
  clearKey();
  if(db)void render().catch(e=>say(e.message));
}
function checkSession(session){
  if(session!==owner())throw Error('The signed-in account changed. Queued files are retained.');
}
async function request(path,options={},session=owner()){
  checkSession(session);
  if(!session)throw Error('Sign in to PocketPC after reconnecting, then reopen the outbox.');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),45000);
  try{
    const response=await fetch('/api/'+path,{...options,headers:{...options.headers,Authorization:'Bearer '+session},signal:controller.signal});
    checkSession(session);
    if(!response.ok){const result=await response.json().catch(()=>({}));checkSession(session);if(response.status>=500)throw retryable('PC unavailable. Queued files are retained.');throw Error(response.status===401?'Your PC session expired. Sign in again; queued files are retained.':result.error??'PC unavailable. Queued files are retained.')}
    const result=await response.json().catch(()=>{throw Error('Could not confirm the response. Queued files are retained.')});
    checkSession(session);
    return result;
  }catch(error){if(error.name==='AbortError'||error instanceof TypeError)throw retryable('PC is not reachable. Queued files are retained.');throw error}
  finally{clearTimeout(timer)}
}
async function send(id,activeKey,token=owner(),scheduled=false){
  const generation=epoch;
  const checkActive=()=>{
    checkSession(token);
    if(key!==activeKey||generation!==epoch||(scheduled&&pending.get(id)!==token))throw Error('Send stopped or confirmation interrupted. Encrypted copy retained.');
  };
  checkActive();
  const config=await request('config',{},token);
  const session=await request('session',{},token);
  if(!config.shared||!config.authenticator||session.role!=='owner')throw Error('An authenticated owner workspace is required. Queued files are retained.');
  checkActive();
  const file=await readFile(db,activeKey,id);
  try{
    checkActive();
    // Same ID and bytes for retries. The local queue is removed only after a
    // valid receipt and while the initiating session/unlock is still current.
    const receipt=await request('files?'+new URLSearchParams({name:file.name,uploadId:id}),{method:'POST',body:new Blob([file.bytes])},token);
    checkActive();
    if(!receipt||typeof receipt.id!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(receipt.id)||receipt.name!==file.name||receipt.size!==file.size||receipt.folder!=='Added files')
      throw Error('Could not verify the upload receipt. Encrypted copy retained.');
    await removeFile(db,id);pending.delete(id);
    say('File saved to PocketPC workspace on the PC.');
  }finally{file.bytes.fill(0)}
}
async function runPending(){
  if(!key||busy||!navigator.onLine||!pending.size)return;
  const [id,token]=pending.entries().next().value;
  const activeKey=key;
  busy=true;
  try{await send(id,activeKey,token,true)}
  catch(error){
    if(!error.retryable){pending.delete(id);say(error.message)}
    else if(pending.has(id))say('Waiting for your PC. Retrying while this outbox stays unlocked.');
  }
  finally{busy=false;await render().catch(error=>say(error.message))}
}
setInterval(()=>void runPending(),5000);
window.addEventListener('online',()=>void runPending());
async function render(){
  const activeKey=key,generation=epoch;
  const config=await settings(db);
  if(generation!==epoch)return;
  if(!activeKey){
    root.innerHTML='<section class="receive-panel local-workspace-panel"><p class="page-kicker">Device-local encrypted queue</p><h1>Offline outbox</h1><p>Queue encrypted copies on this device, then send them when your PC is reachable. You choose which files to send; scheduled retries stop when the outbox locks or closes.</p><p class="muted">'+(ready?'Offline page is installed. Bookmark this address.':'Offline page preparation may require an online visit.')+'</p>'+
      '<form id="outbox-unlock"><label>Outbox passphrase<input name="passphrase" type="password" required minlength="16" autocomplete="'+(config?'current-password':'new-password')+'"></label>'+
      (config?'':'<label>Repeat passphrase<input name="confirm" type="password" required minlength="16" autocomplete="new-password"></label><p class="muted">Use a unique 16+ character passphrase. There is no recovery if it is forgotten.</p>')+
      '<p role="alert"></p><button class="primary" type="submit">'+(config?'Unlock outbox':'Create outbox')+'</button></form></section>';
    return;
  }
  const files=await listFiles(db,activeKey);
  if(generation!==epoch||key!==activeKey)return;
  root.innerHTML='<section class="receive-panel local-workspace-panel"><p class="page-kicker">Device-local encrypted queue</p><h1>Offline outbox</h1><p>Files stay encrypted locally until you explicitly send them. PocketPC must be reachable and you must have an authenticated owner session.</p>'+
    '<div class="actions"><button class="secondary" data-lock>Lock now</button><a class="secondary" href="/">Open workspace</a></div>'+
    '<form id="outbox-add"><label>Add a private copy<input name="file" type="file" accept="'+accepted+'" required></label><p role="alert"></p><button class="primary" type="submit">Queue file</button></form>'+
    '<div class="device-list">'+(files.length?files.map(file=>'<div class="device-session"><div><strong>'+esc(file.name)+'</strong><small>'+size(file.size)+(pending.has(file.id)?' · Waiting for PC':'')+'</small></div><div class="actions"><button class="secondary" data-send="'+esc(file.id)+'">Send to PC</button>'+(pending.has(file.id)?'<button class="secondary" data-cancel-later="'+esc(file.id)+'">Cancel retry</button>':'<button class="secondary" data-send-later="'+esc(file.id)+'">Send when reachable</button>')+'<button class="secondary" data-remove="'+esc(file.id)+'">Remove queued copy</button></div></div>').join(''):'<p>No queued files.</p>')+'</div>'+
    '<p class="muted">Sent files go into the PocketPC workspace first. You can then copy them into approved PC folders. Scheduled retries run only while this page is open and unlocked (up to five minutes). Locking or closing cancels future retries, but an upload already started may finish. An interrupted confirmation retains the encrypted copy; retrying the same retained upload avoids a duplicate while the PC copy exists. Browser storage may be cleared by the browser or device.</p></section>';
}
root.addEventListener('submit',async event=>{
  event.preventDefault();if(busy)return;
  const form=event.target,values=new FormData(form),button=form.querySelector('button');
  busy=true;button.disabled=true;
  const generation=epoch;
  try{
    if(form.id==='outbox-unlock'){
      const passphrase=values.get('passphrase'),setup=!await settings(db);
      if(setup&&passphrase!==values.get('confirm'))throw Error('Passphrases do not match.');
      form.reset();
      const unlocked=await unlock(db,passphrase,setup);
      if(generation!==epoch)return;
      key=unlocked;clearTimeout(expiry);expiry=setTimeout(lock,5*60*1000);
    }else if(form.id==='outbox-add'){
      if(!key)throw Error('Outbox is locked.');
      await addFile(db,key,values.get('file'));say('Encrypted copy queued.');
    }
    await render();
  }catch(error){const box=form.querySelector('[role=alert]');if(box?.isConnected)box.textContent=error.message;else say(error.message)}
  finally{busy=false;button.disabled=false}
});
root.addEventListener('click',async event=>{
  const button=event.target.closest('button');if(!button)return;
  if('lock' in button.dataset){lock();return}
  if(!key)return;
  const {sendLater,cancelLater}=button.dataset;
  if(cancelLater){pending.delete(cancelLater);say('Retry cancelled; encrypted copy retained.');await render();return}
  if(busy)return;
  if(sendLater){
    const token=owner();
    if(!token){say('Sign in to PocketPC before scheduling a send.');return}
    pending.set(sendLater,token);say('Scheduled to send while this outbox stays unlocked.');await render();void runPending();return
  }
  const {send:id,remove}=button.dataset;
  if(!id&&!remove)return;
  busy=true;button.disabled=true;
  const activeKey=key;
  try{
    if(id){pending.delete(id);await send(id,activeKey);}
    else if(confirm('Remove this encrypted queued copy? The original file is unchanged.')){await removeFile(db,remove);pending.delete(remove);}
    await render();
  }catch(error){say(error.message)}
  finally{busy=false;button.disabled=false}
});
window.addEventListener('pagehide',clearKey);
window.addEventListener('pageshow',event=>{if(event.persisted&&db)lock()});
window.addEventListener('storage',event=>{if(event.key==='pocketpc.owner'||event.key===null)lock()});
async function start(){
  if(!supported()){root.innerHTML='<section class="receive-panel"><h1>Offline outbox unavailable</h1><p>Use trusted HTTPS or localhost and a browser with encrypted local storage.</p></section>';return}
  db=await openOutbox();
  await render();
  if('serviceWorker' in navigator){
    try{await navigator.serviceWorker.register('/sw.js',{scope:'/'});await navigator.serviceWorker.ready;ready=true;if(!key&&!busy)await render()}
    catch{say('Offline page installation failed. You can still queue files while this page is open.')}
  }
}
start().catch(error=>{root.innerHTML='<section class="receive-panel"><h1>Offline outbox unavailable</h1><p>'+esc(error.message)+'</p></section>'});
