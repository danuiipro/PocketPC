const CLOUD=self.location.pathname==='/cloud-sw.js';
const CACHE=CLOUD?'pocketpc-cloud-shell-v1':'pocketpc-offline-shell-v5';
const STATIC=CLOUD?['/offline-files','/offline-files.js','/offline-store.js','/cloud-sync.js','/styles.css']:['/offline','/offline.js','/offline-files','/offline-files.js','/offline-store.js','/cloud-sync.js','/styles.css','/install.js','/manifest.webmanifest','/icon-192.png','/icon-512.png'];
self.addEventListener('install',event=>{event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await cache.addAll(STATIC);
  await self.skipWaiting();
})())});
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const name of await caches.keys())if(name.startsWith(CLOUD?'pocketpc-cloud-shell-':'pocketpc-offline-shell-')&&name!==CACHE)await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.origin!==self.location.origin)return;
  // Never intercept API calls, private data, shares, downloads or guest pages.
  if(url.search||!STATIC.includes(url.pathname)){
    if(event.request.mode==='navigate'&&url.pathname==='/'&&!url.search)
      event.respondWith(fetch(event.request).catch(()=>caches.match(CLOUD?'/offline-files':'/offline')));
    return;
  }
  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    try{
      const response=await fetch(event.request);
      if(response.ok&&response.type==='basic')await cache.put(url.pathname,response.clone());
      return response;
    }catch{
      return await cache.match(url.pathname)??new Response('Offline page unavailable.',{status:503});
    }
  })());
});
