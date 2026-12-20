import { validateReachability,readProbeJson } from './reachability.js';
const result=document.querySelector('#connection-result'),address=document.querySelector('#workspace-address'),button=document.querySelector('#check-again');
address.value=location.origin;
const labels={local:'PC only',lan:'Trusted LAN','private-remote':'Authorized private network'};
function line(label,value){
  const div=document.createElement('div');div.className='device-session';
  const text=document.createElement('div'),strong=document.createElement('strong'),small=document.createElement('small');
  strong.textContent=label;small.textContent=value;text.append(strong,small);div.append(text);return div;
}
async function check(){
  button.disabled=true;result.textContent='Checking the endpoint…';
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000),started=performance.now();
  try{
    const response=await fetch('/api/reachability',{cache:'no-store',credentials:'omit',signal:controller.signal,redirect:'error'});
    const data=validateReachability(await readProbeJson(response),location.protocol);
    const latency=Math.round(performance.now()-started),clock=Math.abs(Date.now()-data.serverTime);
    const rows=document.createElement('div');rows.className='device-list';
    rows.append(line('PC reachable',labels[data.mode]+' · '+latency+' ms round trip'),
      line('Transport',data.encrypted?'HTTPS connection established':'HTTP — use test files only'),
      line('Sign-in',data.passkeys?'Passkey or authenticator':data.authRequired?'Authenticator configured':'Workspace key or local mode'),
      line('Device clock',clock>60_000?'Clock differs from PC by more than a minute. Check automatic time before using authenticator codes.':'Clock and PC are within one minute.'));
    const secure=window.isSecureContext;
    const passkeyClient=Boolean(secure&&window.PublicKeyCredential&&navigator.credentials);
    let offlineClient=false;
    try {offlineClient=Boolean(secure&&window.crypto?.subtle&&window.indexedDB);}catch{}
    rows.append(line('Secure browser context',secure?'Available':'Unavailable - use trusted HTTPS or localhost'),
      line('Passkey compatibility',!data.passkeys?'Not enabled at this endpoint':passkeyClient?'Browser supports the required interface; use sign-in to verify enrollment':'Browser interface unavailable; use authenticator sign-in'),
      line('Encrypted offline library',offlineClient?'Required browser interfaces available; unlock or set up the library to verify storage':'Required browser interfaces unavailable'),
      line('Home screen app',secure&&'serviceWorker' in navigator?'Browser supports service workers; installation depends on browser policy':'Service workers unavailable at this address'));
    if(data.mode==='private-remote')rows.append(line('Remote access','Direct approved peer; re-sign in with a passkey or authenticator if your session expires.'));
    result.replaceChildren(rows);
  }catch(error){result.textContent=error.name==='AbortError'?'PC did not respond. Check that it is online and the authorized private network is connected.':error.message;}
  finally{clearTimeout(timer);button.disabled=false}
}
button.addEventListener('click',check);
document.querySelector('#copy-address').addEventListener('click',async()=>{
  try{await navigator.clipboard.writeText(address.value);document.querySelector('#copy-address').textContent='Copied'}
  catch{address.focus();address.select()}
});
void check();
