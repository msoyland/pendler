// Pendler service worker: appens egne filer hentes fra nettet først (så nye versjoner
// kommer med en gang), med mellomlagret kopi som reserve hvis nettet er tregt eller borte.
// Entur-kall går rett til nettet og mellomlagres ikke her.
const CACHE='pendler-v2';
const SHELL=['./','index.html','manifest.webmanifest','icon.png','icon-192.png','icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const r=e.request;
  if(r.method!=='GET'||new URL(r.url).origin!==self.location.origin)return;
  e.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    const net=fetch(r).then(res=>{if(res.ok)cache.put(r,res.clone());return res});
    const timeout=new Promise(res=>setTimeout(res,2500));
    try{
      const first=await Promise.race([net,timeout]);
      if(first)return first;
      return (await cache.match(r,{ignoreSearch:true}))||await net;
    }catch{
      return (await cache.match(r,{ignoreSearch:true}))||(await cache.match('index.html'))||Response.error();
    }
  })());
});

// Varsel «Gå nå» fra push-tjenesten
self.addEventListener('push',e=>{
  let m={title:'Pendler',body:''};try{m=e.data.json()}catch{}
  e.waitUntil(self.registration.showNotification(m.title||'Pendler',{body:m.body||'',tag:m.tag||'pendler',renotify:true,icon:'icon-192.png',badge:'icon-192.png',data:{url:'./'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
    for(const c of cs){if('focus' in c)return c.focus()}
    return self.clients.openWindow('./');
  }));
});
