let installPrompt;
const workspace=location.pathname==='/'||location.pathname==='/offline';
if(workspace && window.isSecureContext && 'serviceWorker' in navigator){
  navigator.serviceWorker.register('/sw.js',{scope:'/'}).catch(()=>{});
}
window.addEventListener('beforeinstallprompt',event=>{
  if(!workspace)return;
  event.preventDefault();
  installPrompt=event;
});
window.addEventListener('appinstalled',()=>{installPrompt=undefined});
document.addEventListener('click',async event=>{
  if(!event.target.closest('[data-install-app]'))return;
  const status=document.querySelector('#status');
  const say=text=>{if(status)status.textContent=text};
  if(!window.isSecureContext){say('Installation requires trusted HTTPS or localhost.');return}
  if(matchMedia('(display-mode: standalone)').matches||navigator.standalone){say('PocketPC is already running as an installed app.');return}
  if(!installPrompt){say('Open your browser menu and choose Install app or Add to Home Screen.');return}
  const prompt=installPrompt;installPrompt=undefined;
  try{await prompt.prompt();const choice=await prompt.userChoice;say(choice.outcome==='accepted'?'Installation requested.':'Installation cancelled.')}
  catch{say('Use your browser menu to install PocketPC.')}
});
