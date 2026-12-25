import { fixtureDirectory, fixturePort } from './fixtures.mjs';
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, dirname } from 'node:path';
import { spawn,spawnSync } from 'node:child_process';
import { AuthStore } from '../auth.ts';
import { once } from 'node:events';
import { randomBytes, createHash, X509Certificate } from 'node:crypto';
import { createCloudService } from '../cloud-server.ts';
import { createRendezvousService } from '../rendezvous-server.ts';
import { rendezvousClient,resumeChunkDownload } from '../rendezvous-client.ts';
import { newHostId,newRelaySecret } from '../rendezvous.ts';
import { relayProfilePath,saveRelayProfile } from '../relay-profile.ts';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(action, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { const result = await action(); if (result) return result; }
    catch (error) { last = error; }
    await delay(120);
  }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function freePort() {
  const port=await fixturePort();
  return port;
}

test('Chromium: real workspace, mobile layout and batch upload/drop', { timeout: 120000 }, async t => {
  const browser = process.env.POCKETPC_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  try { await access(browser); }
  catch { if (process.env.POCKETPC_BROWSER) throw new Error('POCKETPC_BROWSER cannot be opened'); return t.skip('Set POCKETPC_BROWSER to Chromium executable'); }
  const directory = await fixtureDirectory('pocketpc-browser-');
  const profile = join(directory, 'profile');
  const folder = join(directory, 'PC-files');
  const nested = join(folder, 'Projects');
  const uploads = join(directory, 'phone-files');
  await mkdir(folder);
  await mkdir(nested);
  await mkdir(uploads);
  await writeFile(join(folder, 'from-home.txt'), 'Original synced content');
  await writeFile(join(nested, 'project.txt'), 'nested file');
  await writeFile(join(uploads, 'phone-one.txt'), 'first phone file');
  await writeFile(join(uploads, 'phone-two.csv'), 'a,b\n1,2\n');
  await writeFile(join(uploads, 'resumable-browser.txt'), Buffer.alloc(2*1024*1024+13,65));
  await writeFile(join(uploads, 'teacher-return.txt'), 'corrected by teacher');
  const key = 'browser_test_workspace_key_123456';
  process.env.POCKETPC_DB = join(directory, 'test.sqlite');
  process.env.POCKETPC_CONFIG = join(directory, 'unused-config.json');
  process.env.POCKETPC_HOST = '127.0.0.1';
  process.env.POCKETPC_WORKSPACE_KEY = key;
  process.env.POCKETPC_SYNC_DIR = folder;
  delete process.env.POCKETPC_SYNC_DIRS;
  process.env.POCKETPC_WRITEBACK = '1';
  process.env.POCKETPC_RECURSIVE = '1';
  delete process.env.POCKETPC_READONLY_DIRS;
  process.env.POCKETPC_DEVICE_APPROVAL = '0';
  process.env.POCKETPC_LIVE_BROWSE = '1';
  process.env.POCKETPC_AUTH_DB = join(directory, 'test-auth.sqlite');
  const recovery = AuthStore.provision(process.env.POCKETPC_AUTH_DB, Buffer.from('12345678901234567890'), Math.floor(Date.now()/30000));
  // Extra one-time codes only in the disposable browser fixture, to cover both
  // permission transitions without changing production enrollment policy.
  const permissionCodes=Array.from({length:3},()=>randomBytes(16).toString('base64url'));
  const operationCodes=Array.from({length:2},()=>randomBytes(16).toString('base64url'));
  const fixtureAuth=new AuthStore(process.env.POCKETPC_AUTH_DB);
  for(const code of [...permissionCodes,...operationCodes])fixtureAuth.db.prepare('INSERT INTO recovery VALUES (?)').run(createHash('sha256').update(code).digest('hex'));
  fixtureAuth.close();
  for (const name of ['POCKETPC_TLS_CERT','POCKETPC_TLS_KEY','POCKETPC_TLS_NAME']) delete process.env[name];
  process.env.PORT = String(await freePort());
  const origin='http://127.0.0.1:'+process.env.PORT;
  const cloudPort=await fixturePort(),cloudOrigin='http://127.0.0.1:'+cloudPort;
  const cloudToken=randomBytes(32).toString('base64url'),cloudReadKey=randomBytes(32).toString('base64url'),cloudPass='fixture distinct cloud passphrase';
  process.env.POCKETPC_CLOUD_ORIGIN=cloudOrigin;
  let server, scanner, chrome, socket, cloudHost,relayHost;
  const errors = [];
  try {
    const relayPort=await fixturePort(),relayCert=join(directory,'relay-cert.pem'),relayKey=join(directory,'relay-key.pem');
    const openssl=process.env.POCKETPC_OPENSSL||(process.platform==='win32'?'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe':'openssl');
    const generated=spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',relayKey,'-out',relayCert],{encoding:'utf8',windowsHide:true});
    assert.equal(generated.status,0,generated.stderr);
    const relayTls={cert:await readFile(relayCert),key:await readFile(relayKey)},relayProvision={id:newHostId(),secret:newRelaySecret()};
    relayHost=createRendezvousService([relayProvision],relayPort,relayTls);relayHost.listen();await once(relayHost.server,'listening');
    await saveRelayProfile(relayProfilePath(process.env),{version:1,enabled:true,endpoint:relayHost.origin,hostId:relayProvision.id,hostKey:relayProvision.secret,privateNetwork:false,certificatePem:relayTls.cert.toString('utf8')});
    ({ server, folderSync: scanner } = await import('../server.ts'));
    if (!server.listening) await once(server, 'listening');
    await scanner.scan();
    cloudHost=createCloudService({origin:cloudOrigin,host:'127.0.0.1',token:cloudToken,devices:[{token:cloudReadKey,role:'read'}],database:join(directory,'cloud.sqlite'),clients:[origin,origin.replace('127.0.0.1','localhost')]});
    cloudHost.server.listen(cloudPort,'127.0.0.1');await once(cloudHost.server,'listening');
    const fixturePin=createHash('sha256').update(new X509Certificate(relayTls.cert).publicKey.export({format:'der',type:'spki'})).digest('base64');
    chrome = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check','--ignore-certificate-errors-spki-list='+fixturePin,
      '--disable-background-networking', '--blink-settings=preferredColorScheme=1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let browserLog = '';
    chrome.stderr.on('data', chunk => { browserLog = (browserLog + chunk.toString()).slice(-3000); });
    chrome.on('error', error => errors.push(error.message));
    const port = await until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 'browser debugging port')
      .catch(error => { throw new Error(error.message + '\nBrowser exit code: ' + chrome.exitCode + '\n' + browserLog); });
    const page = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.type === 'page'), 'page');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let seq = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const task = pending.get(msg.id); pending.delete(msg.id);
        if (task) {clearTimeout(task.timer);msg.error ? task.reject(new Error(msg.error.message)) : task.resolve(msg.result);}
      }
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text + ': ' + (msg.params.exceptionDetails.exception?.description ?? ''));
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Timed out browser command: '+method))},20000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const exists = selector => evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
    const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    await call('Runtime.enable');
    await call('Page.enable');
    await call('DOM.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
    await call('Page.navigate',{url:origin+'/connect'});
    await until(()=>evaluate('document.querySelector("#connection-result").innerText.includes("PC reachable")'),'credential-free connection checker');
    assert.equal(await evaluate('document.querySelector("#workspace-address").value'),origin);
    for(const feature of ['Secure browser context','Passkey compatibility','Encrypted offline library','Home screen app'])
      assert(await evaluate('document.querySelector("#connection-result").innerText.includes('+JSON.stringify(feature)+')'),feature);

    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'),null);
    await click('#check-again');
    await until(()=>evaluate('document.querySelector("#connection-result").innerText.includes("PC reachable")'),'connection checker retry');
    await call('Page.navigate', { url: origin });
    await until(() => exists('#sign-in'), 'sign-in form');
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".phone-link")).display'),'none','developer preview is not offered before sign-in');
    assert.equal(await evaluate('document.querySelector(".sign-in-help").open'),false);
    for(const hint of ['workspaceKey','.pocketpc','config.json','Setup PocketPC.cmd','recovery codes'])
      assert.equal(await evaluate('document.querySelector(".sign-in-help").textContent.includes('+JSON.stringify(hint)+')'),true,'sign-in help: '+hint);
    await evaluate('document.querySelector("#workspace-key").value=' + JSON.stringify(key) + ';document.querySelector("#auth-code").value=' + JSON.stringify(recovery[0]) + ';document.querySelector("#sign-in").requestSubmit()');
    await until(() => exists('[data-page="Files"]'), 'workspace');
    // V6 shell: navigation points to real views, not prototype-only controls.
    assert.equal(await evaluate('document.querySelector(".dock [data-page=Home]").textContent.trim()'),'Home');
    assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Home');
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".workspace-tools")).display'),'flex');
    await click('[data-shell-search]');
    assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Files');
    assert.equal(await evaluate('document.activeElement.id'),'search');
    assert.equal(await exists('[data-shell-settings]'),false,'My PC is reached once, from the navigation');
    await click('.dock [data-page="My PC"]');
    await until(()=>evaluate('document.querySelector(".dock [aria-current=page]").dataset.page==="My PC"'),'navigation opens PC settings');
    assert.equal(await exists('.pc-settings-rows a[href="/offline-files"]'),true);
    assert.equal(await exists('.pc-settings-rows a[href="/offline"]'),true);
    assert.equal(await evaluate('document.querySelector(".project-credit-inline").textContent.includes("Originally developed by danuiipro")'),true,'owner attribution');
    assert.equal(await evaluate('document.querySelector(".project-credit-inline + a").rel.includes("noreferrer")'),true,'source link does not disclose workspace referrer');
    await click('.dock [data-page="Home"]');
    assert.equal(await evaluate('document.querySelector(".desktop-heading h1").textContent'),'Home PC');
    assert.equal(await evaluate('document.querySelectorAll("[data-page=Drop],[data-page=\\"My PC\\"]").length'),2,'Drop and My PC appear only in the navigation');
    assert.equal(await evaluate('[...document.querySelectorAll(".desk-item")].every(item=>/^[fp]:/.test(item.dataset.item))'),true,'only folders and files on the desktop');
    assert.equal(await exists('.desktop-recent'),false,'recent files are off by default');
    assert.equal(await evaluate('document.querySelector("#sync-summary").classList.contains("desktop-sync")'),true,'quiet status line');
    await click('[data-desk-recent]');
    assert.equal(await evaluate('document.querySelector("[data-desk-recent]").getAttribute("aria-pressed")'),'true');
    assert.equal(await evaluate('[...document.querySelectorAll(".desk-item")].every(item=>item.querySelector(".desk-grip"))'),true,'every canvas item has a keyboard handle');
    assert.equal(await exists('.desktop-recent [data-live-files]'),true,'empty recent list leads to PC files');
    assert.equal(await exists('.desktop-recent [data-recent-pc]'),true);
    assert.equal(await evaluate('document.querySelector(".desktop-recent .file-list").textContent.includes("not copied here automatically")'),true);
    assert.equal(await exists('[data-project="PC / PC-files"]'),true,'actual approved root');
    for(const width of [320,390,1200]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
      await delay(260); // let the actual shell transition finish before inspecting and capturing
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'shell overflow at '+width);
      assert.equal(await evaluate('Array.from(document.querySelectorAll(".dock button,.workspace-tools button:not([hidden])")).every(b=>{const r=b.getBoundingClientRect();return r.width>=44&&r.height>=44})'),true,'shell touch targets at '+width);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".dock")).position'),'fixed','floating dock');
      assert.equal(await evaluate("getComputedStyle(document.querySelector('.dock [data-page=Files]')).color"),'rgb(63, 71, 99)');
      assert.equal(await evaluate('(()=>{const dock=document.querySelector(".dock").getBoundingClientRect();return dock.bottom<innerHeight&&parseFloat(getComputedStyle(document.querySelector(".workspace")).paddingBottom)>innerHeight-dock.top})()'),true,'floating dock leaves room to scroll content clear of it at '+width);
      if(process.env.PP_TEST_SCREENSHOTS&&width!==320){
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-2-empty-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
    }
    // Keyboard and reduced-motion behavior on the actual owner shell.
    await evaluate('document.querySelector(".skip-workspace").focus();document.querySelector(".skip-workspace").click()');
    assert.equal(await evaluate('document.activeElement.id'),'workspace-content','skip link focuses the workspace');
    await evaluate('history.replaceState(null,"",location.pathname+location.search)');
    await click('.shell-menu summary');
    assert.equal(await evaluate('document.querySelector(".shell-menu").open'),true);
    await evaluate('document.querySelector(".shell-menu summary").focus();document.querySelector(".shell-menu summary").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    assert.equal(await evaluate('document.querySelector(".shell-menu").open'),false);
    assert.equal(await evaluate('document.activeElement.matches(".shell-menu summary")'),true);
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".workspace-content")).animationName'),'none');
    await call('Emulation.setEmulatedMedia',{features:[]});
    for(const width of [430,768]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'shell overflow at '+width);
    }
    await call('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    await call('Emulation.setDeviceMetricsOverride',{width:844,height:390,deviceScaleFactor:1,mobile:true});
    await delay(260);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'landscape owner shell fits');
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".dock")).position'),'fixed','touch landscape dock');
    await call('Emulation.setTouchEmulationEnabled',{enabled:false});
    await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});

    // With on-demand access, an empty Files view leads to the PC files, keeps
    // keyboard focus through a background re-render and carries the filter over.
    await click('.dock [data-page="Files"]');
    assert.equal(await exists('#file-list #empty-live-files'),true,'empty Files view offers PC files');
    assert.equal(await evaluate('document.querySelector(".library-location-card small").textContent'),'On PC');
    await click('[data-file-category="images"]');
    await evaluate('document.querySelector("#empty-live-files").focus();window.fixtureEmptyButton=document.activeElement');
    const focusDb=new DatabaseSync(process.env.POCKETPC_DB);
    try{
      await evaluate('fetch("/api/files?name=focus-fixture.txt",{method:"POST",headers:{Authorization:"Bearer "+localStorage.getItem("pocketpc.owner")},body:"focus"}).then(r=>r.ok)');
      await until(()=>evaluate('document.querySelector("#empty-live-files")!==window.fixtureEmptyButton'),'background refresh re-rendered Files');
      assert.equal(await evaluate('document.activeElement.id'),'empty-live-files','empty-state button keeps focus across polling');
    }finally{focusDb.prepare("DELETE FROM files WHERE name='focus-fixture.txt'").run();focusDb.close();}
    await click('#empty-live-files');
    await until(()=>exists('#live-filters'),'live catalog from empty state');
    assert.equal(await evaluate('document.querySelector("#live-category").value'),'images');
    assert.equal(await evaluate('document.querySelector("#live-filters").open'),false,'filters start collapsed');
    assert.equal(await evaluate('document.querySelector("#live-filters summary").textContent.includes("Images")'),true,'active filter is visible while collapsed');
    assert.equal(await evaluate('document.activeElement.id'),'dialog-title');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-file-category="all"]');
    await click('.dock [data-page="Home"]');

    // Simulate a temporary endpoint failure without disconnecting the real fixture.
    await evaluate(`window.fixtureFetch=window.fetch;window.fixtureFailedPolls=0;
      window.fetch=(url,...args)=>String(url).includes('/api/workspace-state')?(window.fixtureFailedPolls++,Promise.reject(new TypeError('fixture offline'))):window.fixtureFetch(url,...args);`);
    await until(()=>exists('.retry-connection'),'connection recovery banner');
    await until(()=>evaluate('window.fixtureFailedPolls>=2'),'automatic reconnect attempt');
    assert.equal(await evaluate('document.querySelector("#connection-note").hidden'),false);
    assert.equal(await evaluate('document.querySelector("#sync-summary").textContent.includes("connection unavailable")'),true);
    assert.equal(await evaluate('document.querySelector("#sync-summary").dataset.tone'),'offline');
    assert.equal(await evaluate('document.querySelector("#connection-note").textContent.includes("Last verified:")'),true);
    assert.equal(await exists('#connection-note a[href="/offline-files"]'),true);
    assert.equal(await exists('#connection-note a[href="/offline"]'),true);
    await click('[data-page="My PC"]');
    assert.equal(await evaluate('document.querySelector("#sync-details").textContent.includes("Last-known folder")'),true);
    assert.equal(await evaluate('document.querySelector("#pc-reachability").dataset.tone'),'offline');
    assert.equal(await evaluate('document.querySelector("#pc-reachability").textContent'),'Unavailable');
    assert.equal(await evaluate('document.querySelector("#pc-last-verified").textContent.includes("Last verified:")'),true);
    await until(()=>evaluate('document.querySelector("#system-overview").textContent.includes("not current")'),'last-known PC information');
    await click('[data-page="Home"]');

    await evaluate('window.fetch=window.fixtureFetch');
    await click('.retry-connection');
    await until(()=>evaluate('document.querySelector("#connection-note").hidden'),'manual reconnect clears banner');
    assert.equal(await exists('[data-page="Files"]'),true);
    assert.equal(await evaluate('document.querySelector("#sync-summary").textContent.includes("connection unavailable")'),false);
    assert.equal(await evaluate('document.querySelector("#sync-summary").dataset.tone'),'online');

    // A return refused by a folder without safe publication can be moved from the screen.
    const extraDestination = join(folder, 'Recovery');
    await mkdir(extraDestination);
    await scanner.scan();
    await click('[data-page="My PC"]');
    const realLink=fsp.link;
    mock.method(fsp,'link',async(from,to)=>{
      if(dirname(String(to))===folder)throw Object.assign(new Error('EPERM'),{code:'EPERM'});
      return realLink(from,to);
    });
    const realExecFile=childProcess.execFile;
    mock.method(childProcess,'execFile',(file,args,options,done)=>
      dirname(String(options?.env?.POCKETPC_MOVE_TO))===folder?done(Object.assign(new Error('ENOTSUP'),{code:'ENOTSUP'})):realExecFile(file,args,options,done));
    syncBuiltinESMExports();
    const saves=new DatabaseSync(process.env.POCKETPC_DB);
    try{
      const blocked=scanner.targets().find(target=>!target.folder.endsWith('Projects'));
      saves.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)').run('move-fixture',null,'moved-return.txt','Added files','text/plain',Buffer.from('moved return'));
      saves.prepare('INSERT INTO write_jobs (id, fileId, source, identity, folder) VALUES (?, ?, ?, ?, ?)')
        .run('move-job','move-fixture',blocked.source,blocked.identity,blocked.folder);
      await until(()=>exists('[data-move-save="move-job"]'),'blocked save offers another folder',20000);
      const moveTargetSelector = 'select[data-move-target="move-job"]';
      const projectsTarget = scanner.targets().find(target => target.folder.endsWith('/ Projects'));
      assert.ok(projectsTarget);
      const encodedSelector = JSON.stringify(moveTargetSelector);
      const encodedTarget = JSON.stringify(projectsTarget.id);
      assert.equal(await evaluate('document.querySelector(".pc-hero").nextElementSibling.matches(".pc-saves-returns")&&Boolean(document.querySelector(".pc-saves-returns #activity"))'),true,'saves and returns follow the status card');
      assert.equal(await evaluate('document.querySelector('+encodedSelector+').value'),'');
      assert.equal(await evaluate('(()=>{const select=document.querySelector('+encodedSelector+'); if(select.options.length!==3)return false; select.value='+encodedTarget+'; select.dispatchEvent(new Event("change",{bubbles:true})); window.fixtureMoveSelector=select;select.focus();return true})()'),true);
      await delay(1100);
      await scanner.scan();
      await until(()=>evaluate('Boolean(window.fixtureMoveSelector)&&document.querySelector('+encodedSelector+')!==window.fixtureMoveSelector'),'PC save controls refreshed after selection',20000);
      assert.equal(await evaluate('document.querySelector('+encodedSelector+').value'),projectsTarget.id,'the selected folder survives the refresh');
      assert.equal(await evaluate('document.activeElement===document.querySelector('+encodedSelector+')'),true,'PC save control keeps focus across the refresh');
      assert.equal(await evaluate('document.querySelector("#pc-saves").textContent.includes("cannot save safely")'),true);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'blocked save fits a phone screen');
      await until(()=>evaluate('(()=>{const button=document.querySelector(\'[data-move-save="move-job"]\');if(!button)return false;button.click();return true})()'),'move the blocked save');
      await until(async()=>(await readFile(join(nested,'moved-return.txt'),'utf8'))==='moved return','moved save published',20000);
      await assert.rejects(access(join(folder,'moved-return.txt')));
      await assert.rejects(access(join(extraDestination,'moved-return.txt')));
      await until(()=>evaluate('!document.querySelector(\'[data-move-save="move-job"]\')'),'moved save leaves the blocked state',20000);
    }finally{
      mock.restoreAll();syncBuiltinESMExports();
      await rm(join(nested,'moved-return.txt'),{force:true});
      await fsp.rmdir(extraDestination);
      const ids=saves.prepare("SELECT id FROM files WHERE name='moved-return.txt'").all().map(row=>row.id);
      saves.prepare("DELETE FROM write_jobs WHERE id='move-job'").run();
      saves.prepare("DELETE FROM sync_entries WHERE relative_path='moved-return.txt'").run();
      for(const id of ids){
        saves.prepare('DELETE FROM sync_versions WHERE fileId=?').run(id);
        saves.prepare('DELETE FROM files WHERE id=?').run(id);
      }
      saves.close();
    }
    await click('[data-page="Home"]');

    await click('[data-page="Files"]');
    await click('[data-live-files]');
    await until(() => exists('[data-live-cache]'), 'live catalog');
    await delay(300);
    assert.equal(await evaluate('document.querySelector("#live-filters").open'),false);
    assert.equal(await evaluate('document.querySelector(".live-result").getBoundingClientRect().top<innerHeight/2'),true,'first live file is near the top');
    assert.equal(await evaluate('[...document.querySelector(".live-result > .actions").children].map(el=>el.tagName).join()'),'BUTTON,BUTTON,DETAILS');
    assert.equal(await evaluate('document.querySelector(".live-more").open'),false);
    assert.equal(await evaluate('document.querySelector(".live-more summary").textContent.includes("actions for")'),true,'More names its file');
    await evaluate('document.querySelector(".live-more summary").focus()');
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
    await until(()=>evaluate('document.querySelector(".live-more").open'),'keyboard opens More');
    assert.equal(await evaluate('[...document.querySelectorAll(".live-more[open] button")].every(b=>b.getBoundingClientRect().height>=44)'),true);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'live dialog fits');
    await evaluate('document.querySelector("#live-category").value="images";document.querySelector("#live-search").requestSubmit()');
    await until(()=>evaluate('document.querySelector(".live-results")?.innerText.includes("No matching")'),'live category filter');
    await evaluate('document.querySelector("#live-category").value="all";document.querySelector("#live-sort").value="recent";document.querySelector("#live-search").requestSubmit()');
    await until(()=>exists('[data-live-copy]'),'live filters restored');

    await evaluate('Array.from(document.querySelectorAll(".live-result")).find(row=>row.innerText.includes("project.txt")).querySelector("[data-live-copy]").click()');
    await until(()=>exists('#live-copy-form'),'PC copy form');
    await evaluate('document.querySelector("#live-copy-name").value="direct-browser-copy.txt";document.querySelector("#live-copy-form").requestSubmit()');
    await until(()=>evaluate('document.querySelector("#pc-copy-list")?.innerText.includes("Completed")'),'PC copy completed');
    assert.equal(await readFile(join(folder,'direct-browser-copy.txt'),'utf8'),'nested file');
    assert.equal(await readFile(join(nested,'project.txt'),'utf8'),'nested file');
    await click('[data-live-return]');
    await until(()=>exists('[data-live-preview]'),'live catalog after PC copy');

    await evaluate('Array.from(document.querySelectorAll(".live-result")).find(row=>row.innerText.includes("project.txt")).querySelector("[data-live-preview]").click()');
    await until(() => evaluate('document.querySelector(".text-document")?.textContent === "nested file"'), 'live text preview');
    await click('[data-close-reader]');
    await click('[data-live-files]');
    await until(() => exists('[data-live-cache]'), 'live catalog reopened');
    const liveRecipient=await fetch(origin+'/api/receivers',{method:'POST'}).then(r=>r.json());
    await evaluate('Array.from(document.querySelectorAll(".live-result")).find(row=>row.innerText.includes("from-home.txt")).querySelector("[data-live-drop]").click()');
    await until(()=>exists('#pair'),'direct live Drop opens recipient pairing');
    assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("Send to another device")'),true);
    assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("from-home.txt")'),true);
    assert.equal((await fetch(origin+'/api/receivers/'+liveRecipient.id).then(r=>r.json())).file??null,null);
    await evaluate('document.querySelector("#code").value='+JSON.stringify(liveRecipient.code)+';document.querySelector("#pair").requestSubmit()');
    await until(()=>evaluate('!document.querySelector("#dialog").open'),'direct live Drop delivered');
    const liveDelivery=await fetch(origin+'/api/receivers/'+liveRecipient.id).then(r=>r.json());
    assert.equal(liveDelivery.files[0].name,'from-home.txt');
    assert.equal(await fetch(origin+'/api/receivers/'+liveRecipient.id+'/file?file='+encodeURIComponent(liveDelivery.files[0].id)).then(r=>r.text()),'Original synced content');
    assert.equal(await readFile(join(folder,'from-home.txt'),'utf8'),'Original synced content');
    await fetch(origin+'/api/receivers/'+liveRecipient.id,{method:'DELETE'});
    await click('[data-live-files]');await until(()=>exists('[data-live-cache]'),'live catalog reopened after Drop');
    await evaluate('Array.from(document.querySelectorAll(".live-result")).find(row=>row.innerText.includes("project.txt")).querySelector("[data-live-cache]").click()');
    await until(() => evaluate('Array.from(document.querySelectorAll("[data-live-cache]")).every(b=>!b.disabled)'), 'nested snapshot');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-page="Files"]');
    await until(() => evaluate('document.body.innerText.includes("from-home.txt")'), 'synced file');
    await until(()=>evaluate('[...document.querySelectorAll("#file-list .saved-copy")].some(el=>el.textContent==="Copy saved in PocketPC")'),'stored copy is labelled without a warning',20000);
    assert.equal(await evaluate('document.body.innerText.includes("Wing Layout.pdf")'), false);
    await click('.dock [data-page="Home"]');
    await until(()=>evaluate('document.querySelector(".desktop-recent").innerText.includes("from-home.txt")'),'real Home recent file');
    const homeFile=await evaluate('Array.from(document.querySelectorAll(".desktop-recent [data-preview]")).find(el=>el.innerText.includes("from-home.txt")).dataset.preview');
    await click('.desktop-recent [data-preview="'+homeFile+'"]');
    await until(()=>evaluate('document.querySelector(".text-document")?.textContent==="Original synced content"'),'Home opens real file');
    await click('[data-close-reader]');
    assert.equal(await evaluate('document.querySelector("#desktop-recent-list [data-preview]").dataset.preview'),homeFile,'the last opened file leads');
    assert.equal(await evaluate('document.querySelector("#desktop-recent-list .file-row").textContent.includes("Last opened")'),true);
    await until(()=>evaluate('!document.querySelector("#document-viewer").open&&!document.querySelector(".text-document")'),'reader closed');
    await click('#desktop-recent-list [data-preview]');
    await until(()=>evaluate('document.querySelector(".text-document")?.textContent==="Original synced content"'),'recent list reopens the exact last file');
    await click('[data-close-reader]');
    const pcRoot=folder;
    // Spatial desktop: a visual arrangement kept on this device only.
    {
      const at=selector=>evaluate('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');return [e.offsetLeft,e.offsetTop]})()');
      const centre=selector=>evaluate('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');e.scrollIntoView({block:"center",behavior:"instant"});const r=e.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()');
      const mouse=(type,x,y)=>call('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
      const dragBy=async(selector,dx,dy)=>{const [x,y]=await centre(selector);await mouse('mousePressed',x,y);
        for(const part of [.4,1])await mouse('mouseMoved',x+dx*part,y+dy*part);await mouse('mouseReleased',x+dx,y+dy);await delay(450);};
      const key=async name=>{for(const type of ['rawKeyDown','keyUp'])await call('Input.dispatchKeyEvent',{type,key:name,code:name,windowsVirtualKeyCode:{ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Tab:9,Escape:27}[name]});};
      const reload=async()=>{await evaluate('window.fixtureOld=true');await call('Page.reload');await until(()=>evaluate('!window.fixtureOld&&Boolean(document.querySelector(".desk[data-ready] .desk-item"))'),'desktop reloaded');
        await evaluate('window.fixtureFetch=window.fetch');await delay(300);};
      const desk=()=>evaluate('localStorage.getItem("pocketpc.desk")??""');
      const folder='.desk-item[data-item^="f:"]';
      const diskBefore=(await fsp.readdir(pcRoot,{recursive:true})).sort().join();
      await delay(300);
      const start=await at(folder);
      await dragBy(folder+' .desk-open',96,40);
      const moved=await at(folder);
      assert.notDeepEqual(moved,start,'mouse drag moves a folder tile');
      assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Home','a drag does not open the folder');
      assert.equal(/PC-files|from-home|project/.test(await desk()),false,'only hashes, ids and positions are stored');
      await reload();
      assert.deepEqual(await at(folder),moved,'position survives a reload');

      await evaluate('document.querySelector('+JSON.stringify(folder+' .desk-grip')+').focus()');
      await key('ArrowDown');
      const nudged=await at(folder);
      assert.equal(nudged[1],moved[1]+16,'arrow keys move an item');
      // A background refresh rebuilds the canvas; keyboard focus must stay visible on the same handle.
      await evaluate(`window.fixtureGrip=document.activeElement;window.fetch=async(url,...args)=>{const response=await window.fixtureFetch(url,...args);
        if(!String(url).includes('/api/workspace-state'))return response;const body=await response.json();
        body.files=[...body.files,{id:'desk-poll-fixture',name:'polled.txt',folder:'PC / PC-files',mime:'text/plain',size:1}];return new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}})}`);
      await until(()=>evaluate('!window.fixtureGrip.isConnected'),'canvas rebuilt by polling');
      assert.equal(await evaluate('document.activeElement.matches(".desk-grip:focus-visible")&&document.activeElement.closest(".desk-item").dataset.item.startsWith("f:")'),true,'focus survives polling');
      assert.equal(await evaluate('getComputedStyle(document.activeElement).outlineStyle'),'solid');
      await evaluate('window.fixtureGrip=document.activeElement;window.fetch=window.fixtureFetch');
      await until(()=>evaluate('!window.fixtureGrip.isConnected'),'fixture file removed');
      await delay(300);

      // Free and Ordered alternate without destroying the free arrangement.
      const places=()=>evaluate('JSON.stringify([...document.querySelectorAll(".desk-item")].map(e=>[e.dataset.item,e.offsetLeft,e.offsetTop]).sort())');
      const free=await places();
      await click('[data-desk-mode="ordered"]');
      assert.equal(await evaluate('document.querySelector(".desk").classList.contains("ordered")&&[...document.querySelectorAll(".desk-item")].every(e=>!e.style.left&&getComputedStyle(e).position==="relative")'),true,'ordered grid');
      assert.equal(await evaluate('document.querySelector("[data-desk-mode=ordered]").getAttribute("aria-pressed")'),'true');
      assert.equal(await exists('[data-desk-tidy]'),false,'Tidy belongs to Free mode');
      await evaluate('(()=>{const s=document.querySelector("[data-desk-view]");s.value="list:name";s.dispatchEvent(new Event("change",{bubbles:true}))})()');
      assert.equal(await evaluate('document.querySelector(".desk").classList.contains("list")'),true,'ordered list');
      await reload();
      assert.equal(await evaluate('document.querySelector(".desk").classList.contains("ordered")&&document.querySelector("[data-desk-view]").value'),'list:name','mode and sorting remembered');
      await click('[data-desk-mode="free"]');await delay(300);
      assert.equal(await places(),free,'free positions return exactly');
      await click('[data-desk-tidy]');
      assert.notEqual(await places(),free,'tidy rearranges once');
      await click('[data-desk-undo]');
      assert.equal(await places(),free,'tidy can be undone');

      // Boards: a visual group, never a PC operation.
      await click('[data-desk-new]');
      assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("Nothing on your PC is moved, renamed, copied or changed")'),true,'the group explains that PC files stay put');
      await evaluate('document.querySelector("#board-name").value="Bench";document.querySelector("#board-form").requestSubmit()');
      await until(()=>exists('.desk-board[data-ready], .desk-board'),'board on canvas');
      await delay(350);
      const home=await at(folder);
      const from=await centre(folder+' .desk-open');
      const to=await evaluate('(()=>{const r=document.querySelector(".desk-board").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()');
      await dragBy(folder+' .desk-open',to[0]-from[0],to[1]-from[1]);
      await until(()=>exists('.desk-board .group-item'),'folder dragged into board');
      assert.equal(await exists(folder),false,'grouped folder leaves the canvas');
      assert.equal((await desk()).includes('PC-files'),false);
      assert.equal(await evaluate('document.querySelector(".group-area").classList.contains("ordered")'),true);
      await click('.desk-board [data-board-mode="free"]');
      await evaluate('document.querySelector(".desk-board [data-inner-grip]").focus()');
      await key('ArrowRight');await key('ArrowDown');
      const inside=await at('.group-item');
      assert.deepEqual(inside,[16,16],'keyboard moves an item inside a free board');
      await click('.desk-board [data-board-mode="ordered"]');
      await click('.desk-board [data-board-mode="free"]');
      assert.deepEqual(await at('.group-item'),inside,'board arrangement returns');
      await click('[data-desk-mode="ordered"]');
      assert.equal(await exists('.desk.ordered .group-area.free'),true,'free board inside the ordered view');
      await reload();
      assert.equal(await exists('.desk.ordered .group-area.free'),true,'board mode remembered');
      await click('[data-desk-mode="free"]');
      await click('.desk-board [data-board-mode="ordered"]');
      assert.equal(await exists('.desk.free .group-area.ordered'),true,'ordered board on the free canvas');
      for(const mode of ['ordered','free']){
        await click('[data-desk-mode="'+mode+'"]');
        await call('Emulation.setDeviceMetricsOverride',{width:320,height:800,deviceScaleFactor:1,mobile:true});await delay(300);
        assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1&&[...document.querySelectorAll(".desk-item")].every(e=>e.getBoundingClientRect().right<=innerWidth+1)'),true,mode+' desktop at 320px');
        await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});await delay(300);
      }
      await click('.board-title');
      await click('#dialog [data-desk-open]');
      assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Files','board item opens its folder');
      assert.equal(await exists('.window .window-close'),true,'folder opens as a window');
      await click('.window-close');
      await click('.board-title');
      await click('#dialog [data-board-take]');
      await evaluate('document.querySelector("#dialog").close()');
      await delay(300);
      assert.equal(await exists(folder),true,'taken out item returns to the desktop');
      assert.deepEqual(await at(folder),home,'at its free position');
      // Dragging also works in and out of a board.
      const boardCentre=()=>evaluate('(()=>{const r=document.querySelector(".desk-board").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()');
      const source=await centre(folder+' .desk-open'),target=await boardCentre();
      await dragBy(folder+' .desk-open',target[0]-source[0],target[1]-source[1]);
      await until(()=>exists('.desk-board .group-item'),'folder dragged back into board');
      const grabbed=await centre('.group-item .desk-open');
      const bottom=await evaluate('document.querySelector(".desk-board").getBoundingClientRect().bottom');
      await dragBy('.group-item .desk-open',0,bottom-grabbed[1]+60);
      assert.equal(await exists('.desk-board .group-item'),false,'dragged out of the board');
      assert.equal(await exists(folder),true,'back on the desktop');
      assert.equal((await desk()).includes('PC-files'),false);
      await click('.board-title');
      await click('#dialog [data-board-delete]');
      assert.equal(await exists('.desk-board'),false);

      // File shortcuts are pointers only; Escape closes a window back to the desktop.
      await click('.desktop-recent [data-file-actions]');
      await click('[data-pin-file]');
      await click('.dock [data-page="Files"]');
      await evaluate('document.querySelector(".window-close").focus()');
      await key('Escape');
      await until(()=>exists('.desk-file [data-preview]'),'shortcut on the desktop');
      assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Home');
      await click('.desk-file .desk-grip');
      await click('#dialog [data-unpin]');
      assert.equal(await exists('.desk-file'),false);

      // Touch: press and hold opens the menu; holding then moving drags.
      await call('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
      await delay(300);
      const touch=(type,x,y)=>call('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x,y}]});
      const [tx,ty]=await centre(folder+' .desk-open');
      await touch('touchStart',tx,ty);await delay(700);await touch('touchEnd');
      await until(()=>exists('#dialog.glass-menu[open] [data-nudge]'),'long press opens the glass menu');
      await evaluate('document.querySelector("#dialog").close()');
      const before=await at(folder),[hx,hy]=await centre(folder+' .desk-open');
      await touch('touchStart',hx,hy);await delay(700);await touch('touchMove',hx+40,hy+24);await touch('touchMove',hx+80,hy+48);await touch('touchEnd');
      await delay(300);
      assert.notDeepEqual(await at(folder),before,'press, hold and drag by touch');
      assert.equal(await evaluate('document.querySelector("#dialog").open'),false);
      await call('Emulation.setTouchEmulationEnabled',{enabled:false});

      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".dock")).backdropFilter'),'none','opaque surfaces on request');
      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
      assert.equal(await evaluate('getComputedStyle(document.body).backgroundColor'),'rgb(18, 20, 42)','dark mode');
      await call('Emulation.setEmulatedMedia',{features:[]});
      assert.equal((await fsp.readdir(pcRoot,{recursive:true})).sort().join(),diskBefore,'arranging never changes PC files');
      await evaluate('localStorage.removeItem("pocketpc.desk")');
      await reload();
    }
    if(process.env.PP_TEST_SCREENSHOTS){
      for(const width of [390,1200]){
        await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
        await delay(260);
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-2-populated-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
      await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    }
    await click('[data-project="PC / PC-files"]');
    assert.equal(await evaluate('document.querySelector(".dock [aria-current=page]").dataset.page'),'Files');
    assert.equal(await evaluate('document.querySelector("#folder-navigation").innerText.includes("PC-files")'),true);
    await click('.dock [data-page="Files"]');
    assert.equal(await exists('.library-explorer'),true);
    assert.equal(await exists('.library-location-card[data-folder="PC / PC-files"]'),true);
    await evaluate(`(()=>{const card=[...document.querySelectorAll(".library-location-card")].find(b=>b.dataset.folder==="PC / PC-files");card.focus();card.click()})()`);
    assert.equal(await evaluate('document.querySelector("#folder-navigation").contains(document.activeElement)'),true,'folder navigation retains keyboard focus');
    await click('.dock [data-page="Files"]');
    await click('[data-file-layout="grid"]');
    assert.equal(await evaluate('document.querySelector("#file-list").classList.contains("library-grid")'),true);
    assert.equal(await evaluate('document.querySelector("[data-file-layout=grid]").getAttribute("aria-pressed")'),'true');
    await click('[data-file-category="images"]');
    assert.equal(await evaluate('document.querySelector("#file-list").innerText.includes("No matching files")'),true);
    await click('[data-file-category="documents"]');
    assert.equal(await exists('#file-list [data-preview="'+homeFile+'"]'),true);
    await click('[data-file-category="all"]');
    await evaluate('document.querySelector("#sort").value="recent";document.querySelector("#sort").dispatchEvent(new Event("change"))');
    assert.equal(await evaluate('document.querySelector("#sort").value'),'recent');
    if(process.env.PP_TEST_SCREENSHOTS){
      await call('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:true});
      await delay(260);
      const shot=await call('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-3-grid-390.png'),Buffer.from(shot.data,'base64'));
    }
    await click('[data-file-layout="list"]');
    await evaluate('document.querySelector("#sort").value="name";document.querySelector("#sort").dispatchEvent(new Event("change"))');
    assert.equal(await evaluate('document.querySelector("#file-list").classList.contains("library-grid")'),false);
    if(process.env.PP_TEST_SCREENSHOTS){
      for(const width of [390,1200]){
        await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
        await delay(260);
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-3-list-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
      await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    }
    await click('#file-list [data-preview="'+homeFile+'"]');
    await until(()=>evaluate('document.querySelector(".text-document")?.textContent==="Original synced content"'),'Files document preview');
    assert.equal(await exists('.reader-footer [data-drop="'+homeFile+'"]'),true);
    assert.equal(await exists('.reader-footer a[download]'),true);
    if(process.env.PP_TEST_SCREENSHOTS){
      await call('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:true});await delay(260);
      const shot=await call('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-3-reader-390.png'),Buffer.from(shot.data,'base64'));
      await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    }
    await click('[data-close-reader]');

    // A cached server snapshot is not the same as a phone-local offline copy.
    await evaluate(`window.fetch=(url,...args)=>String(url).includes('/api/workspace-state')?Promise.reject(new TypeError('fixture offline')):window.fixtureFetch(url,...args);window.dispatchEvent(new Event('offline'));`);
    await until(()=>evaluate('Array.from(document.querySelectorAll("[data-file-sync]")).some(el=>el.textContent.includes("PC connection unavailable"))'),'last known file labels');
    assert.equal(await evaluate('document.querySelector("#file-list").innerText.includes("from-home.txt")'),true);
    await evaluate('window.fetch=window.fixtureFetch;window.dispatchEvent(new Event("online"))');
    await until(()=>evaluate('document.querySelector("#connection-note").hidden'),'online event refreshes snapshot');
    assert.equal(await evaluate('Array.from(document.querySelectorAll("[data-file-sync]")).some(el=>el.textContent.includes("PC connection unavailable"))'),false);

    for (const [width, height] of [[360,800], [412,915], [440,956], [1200,800]]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await delay(250);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true, 'horizontal overflow at ' + width);
    }
    await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
    await click('[data-folder="PC / PC-files"]');
    await click('[data-folder="PC / PC-files / Projects"]');
    assert.equal(await evaluate('document.querySelector("#file-list").innerText.includes("project.txt")'), true);
    assert.equal(await evaluate('document.querySelector("#file-list").innerText.includes("from-home.txt")'), false);
    await click('[data-file-actions]');await click('[data-relay-offer]');await until(()=>exists('[data-relay-create]'),'relay confirmation loaded');await click('[data-relay-create]');
    await until(()=>exists('#relay-ticket'),'encrypted relay offer ready');
    const relayTicket=await evaluate('document.querySelector("#relay-ticket").value'),relayEncryptionKey=await evaluate('document.querySelector("#relay-key").value');
    const relayGuest=rendezvousClient(relayHost.origin,{certificate:relayTls.cert});
    assert.deepEqual(await resumeChunkDownload(relayGuest,relayTicket,relayEncryptionKey),{name:'project.txt',bytes:Buffer.from('nested file')});
    assert.equal(await readFile(join(nested,'project.txt'),'utf8'),'nested file');
    assert.equal(await evaluate(`JSON.stringify([Object.entries(localStorage),Object.entries(sessionStorage)]).includes(${JSON.stringify(relayTicket)})||JSON.stringify([Object.entries(localStorage),Object.entries(sessionStorage)]).includes(${JSON.stringify(relayEncryptionKey)})`),false);
    await evaluate('document.querySelector("#dialog").close()');await until(()=>evaluate('!document.querySelector("#relay-ticket")'),'relay secrets cleared');
    await call('Page.navigate',{url:relayHost.origin+'/receive'});await until(()=>exists('#receive-form[data-ready="true"]'),'recipient page ready');
    await evaluate(`document.querySelector('#ticket').value=${JSON.stringify(relayTicket)};document.querySelector('#key').value=${JSON.stringify(newRelaySecret())};document.querySelector('#receive-form').requestSubmit()`);
    await until(()=>evaluate('document.querySelector("#result").textContent.includes("Authentication failed")'),'wrong encryption key rejected').catch(async error=>{throw Error(error.message+': '+await evaluate('document.querySelector("#result").textContent'));});
    await evaluate(`document.querySelector('#key').value=${JSON.stringify(relayEncryptionKey)};document.querySelector('#receive-form').requestSubmit()`);
    await until(()=>evaluate('!document.querySelector("#download").hidden'),'recipient verified download');
    assert.equal(await evaluate('document.querySelector("#download").download'),'project.txt');
    await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:uploads});await click('#download');
    assert.equal(await until(()=>readFile(join(uploads,'project.txt'),'utf8'),'verified file saved'),'nested file');
    assert.equal(await evaluate('document.querySelector("#key").value'), '');
    await click('#clear');assert.equal(await evaluate('document.querySelector("#download").hidden'),true);
    await call('Page.navigate',{url:origin});await until(()=>exists('[data-page="Files"]'),'workspace restored');await click('[data-page="Files"]');await click('[data-folder="PC / PC-files"]');await click('[data-folder="PC / PC-files / Projects"]');
    assert.equal((await fetch(origin+'/api/relay')).status,401);
    const relayOwner=await evaluate('localStorage.getItem("pocketpc.owner")');
    const authHeaders={Authorization:'Bearer '+relayOwner};
    assert.equal((await fetch(origin+'/api/relay/invalid-file',{method:'POST',headers:authHeaders})).status,404);
    assert.equal((await fetch(origin+'/api/relay/wing',{method:'POST',headers:authHeaders})).status,404);
    assert.equal((await fetch(origin+'/api/relay/invalid-file?path=Desktop',{method:'POST',headers:authHeaders})).status,400);
    const relayStatus=await fetch(origin+'/api/relay',{headers:authHeaders}).then(response=>response.json());
    assert.equal(relayStatus.mode,'local-https');
    assert.equal(typeof relayStatus.lastCheckAt,'number');assert.equal(typeof relayStatus.lastSuccessAt,'number');
    assert.equal(JSON.stringify(relayStatus).includes(relayTicket),false);
    assert.equal(JSON.stringify(relayStatus).includes(relayEncryptionKey),false);
    await click('[data-page="My PC"]');await click('[data-relay-status]');
    await until(()=>exists('[data-relay-revoke]'),'active relay offer shown in My PC');
    assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("Last heartbeat accepted")'),true);
    await click('#dialog [data-relay-status]');await until(()=>exists('[data-relay-revoke]'),'refreshed relay status');
    assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("Active until")'),true);
    await click('[data-relay-revoke]');
    await until(()=>evaluate('!document.querySelector("#dialog").open'),'relay offer revoked');
    await assert.rejects(relayGuest.getChunkManifest(relayTicket),/401/);
    await click('[data-page="Drop"]');
    assert.equal(await exists('#app [data-relay-status]'),false,'relay diagnostics stay in My PC');
    assert.equal(await exists('[data-live-files]'),true,'Drop can browse approved live files');
    await click('[data-drop-returns]');await until(()=>evaluate('document.querySelector("#dialog h2")?.textContent==="Incoming files"'),'returns accessible from Drop');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-page="My PC"]');await click('[data-relay-status]');
    await until(()=>exists('[data-relay-summary]'),'relay status in My PC');
    assert.equal(await evaluate('document.querySelector("#dialog").innerText.includes("None")'),true);
    assert.equal(await evaluate('document.querySelector("#dialog").querySelector("[data-relay-revoke]")===null'),true);
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-page="Files"]');await click('[data-folder="PC / PC-files"]');await click('[data-folder="PC / PC-files / Projects"]');
    await click('[data-file-actions]');
    await click('[data-favorite-file]');
    await until(() => exists('.file-star'), 'favorite marked');
    await click('[data-favorites]');
    assert.equal(await evaluate('document.querySelectorAll("#file-list .file-row").length'), 1);
    await click('[data-file-actions]');
    await click('[data-copy-file]');
    await evaluate('document.querySelector("#copy-name").value="project-copy.txt";document.querySelector("#copy-form").requestSubmit()');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'copy queued');
    await scanner.scan();
    assert.equal(await readFile(join(folder, 'project-copy.txt'), 'utf8'), 'nested file');
    await click('[data-page="Files"]');
    await click('[data-folder="PC / PC-files"]');
    await click('[data-new-folder]');
    await evaluate('document.querySelector("#folder-name").value="Phone folder";document.querySelector("#new-folder-form").requestSubmit()');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'new folder created');
    await scanner.scan();
    await until(() => exists('[data-folder="PC / PC-files / Phone folder"]'), 'new folder visible');
    await click('[data-new-note]');
    await evaluate('document.querySelector("#note-name").value="my-note.txt";document.querySelector("#note-content").value="Typed on phone";document.querySelector("#note-form").requestSubmit()');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'new note saved');
    await scanner.scan();
    assert.equal(await readFile(join(folder, 'my-note.txt'), 'utf8'), 'Typed on phone');
    await until(() => evaluate('document.querySelector("#file-list").innerText.includes("my-note.txt")'), 'note listed');
    await evaluate('Array.from(document.querySelectorAll(".file-row")).find(row=>row.innerText.includes("my-note.txt")).querySelector("[data-file-actions]").click()');
    await click('[data-edit-note]');
    await until(() => exists('#note-content'), 'text editor');
    assert.equal(await evaluate('document.querySelector("#note-content").value'), 'Typed on phone');
    await evaluate('document.querySelector("#note-content").value="New content";document.querySelector("#note-form").requestSubmit()');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'edited note saved');
    await scanner.scan();
    assert.equal(await readFile(join(folder, 'my-note (edited).txt'), 'utf8'), 'New content');
    assert.equal(await readFile(join(folder, 'my-note.txt'), 'utf8'), 'Typed on phone');
    await click('[data-add]');
    await until(() => exists('#input-file'), 'upload dialog');
    const { root } = await call('DOM.getDocument');
    const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '#input-file' });
    await call('DOM.setFileInputFiles', { nodeId, files: [join(uploads, 'phone-one.txt'), join(uploads, 'phone-two.csv')] });
    await click('#add-form button[type=submit]');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'upload completed');
    await scanner.scan();
    assert.equal(await readFile(join(folder, 'phone-one.txt'), 'utf8'), 'first phone file');
    assert.equal(await readFile(join(folder, 'phone-two.csv'), 'utf8'), 'a,b\n1,2\n');
    await until(() => evaluate('document.body.innerText.includes("phone-two.csv")'), 'uploaded files shown');
    // Simulate a lost connection after the first chunk, then retry in the same dialog.
    await click('[data-add]');
    await until(()=>exists('#input-file'),'resumable upload dialog');
    const resRoot=(await call('DOM.getDocument')).root;
    const resInput=await call('DOM.querySelector',{nodeId:resRoot.nodeId,selector:'#input-file'});
    await call('DOM.setFileInputFiles',{nodeId:resInput.nodeId,files:[join(uploads,'resumable-browser.txt')]});
    await evaluate(`document.querySelector('#destination').value='workspace';window.originalFetch=window.fetch;window.chunkOffsets=[];window.failedChunk=false;window.fetch=(url,options)=>{if(String(url).includes('/chunk?offset=')){let offset=Number(String(url).split('offset=')[1]);chunkOffsets.push(offset);if(offset===1048576&&!failedChunk){failedChunk=true;return Promise.reject(new TypeError('Simulated interrupted connection'))}}return originalFetch(url,options)}`);
    await click('#add-form button[type=submit]');
    await until(()=>evaluate('document.querySelector("#add-form button[type=submit]")?.textContent.includes("Retry unfinished")'),'interrupted upload retained');
    assert.equal(await evaluate('document.querySelector("#destination").disabled'),true);
    await click('#add-form button[type=submit]');
    await until(()=>evaluate('!document.querySelector("#dialog").open'),'resumed upload completed');
    assert.deepEqual(await evaluate('chunkOffsets'),[0,1048576,1048576,2097152]);
    await evaluate('window.fetch=window.originalFetch');
    const resumeToken=await evaluate('localStorage.getItem("pocketpc.owner")');
    const resumeFiles=await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+resumeToken}}).then(r=>r.json());
    const resumed=resumeFiles.filter(file=>file.name==='resumable-browser.txt');assert.equal(resumed.length,1);
    const resumedBytes=Buffer.from(await (await fetch(origin+'/api/files/'+resumed[0].id,{headers:{Authorization:'Bearer '+resumeToken}})).arrayBuffer());
    assert.deepEqual(resumedBytes,Buffer.alloc(2*1024*1024+13,65));
    await click('[data-page="Drop"]');
    assert.equal(await evaluate('document.querySelector(".drop-mode-bar [aria-current]").textContent.trim()'), 'Send');
    assert.equal(await evaluate('document.querySelectorAll(".drop-mode-bar > *").length'),3);
    assert.equal(await evaluate('document.querySelector("[data-send-selected]").disabled'),true);
    for(const width of [320,390,1200]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
      await delay(260);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'Drop overflow at '+width);
      assert.equal(await evaluate('Array.from(document.querySelectorAll(".drop-mode-bar > *,.drop-utilities > button")).every(x=>x.getBoundingClientRect().height>=44)'),true,'Drop touch targets');
      if(width<600)assert.equal(await evaluate('document.querySelector("#file-list").getBoundingClientRect().top < 700'),true,'mobile file picker is visible at '+width);
      if(process.env.PP_TEST_SCREENSHOTS&&width!==320){
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-4-drop-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
    }
    await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    await click('[data-receive-address]');
    assert.equal(await evaluate('document.querySelector("#receiver-address").value'), origin + '/receive');
    assert.equal(await exists('#dialog .qr-symbol'),true);
    await evaluate('document.querySelector("#dialog").close()');
    const receiver = await (await fetch(origin + '/api/receivers', { method: 'POST' })).json();
    await evaluate('sessionStorage.setItem("pocketpc.receiver",'+JSON.stringify(receiver.id)+')');
    await call('Page.navigate',{url:origin+'/receive'});
    await until(()=>exists('[data-pair-url] .qr-symbol'),'browser receiver displays pairing QR');
    assert.equal(await evaluate('document.querySelector(".recipient-heading h1").textContent'),'Receive files');
    assert.equal(await evaluate('document.querySelector(".recipient-heading a")===null'),true,'no duplicate sender link');
    assert.equal(await evaluate('document.querySelector("#other-view").getAttribute("href")'),'/?page=drop','sender can return directly to Drop');
    assert.equal(await evaluate('document.querySelector(".receiver-code output").textContent'),receiver.code);
    assert.equal(await evaluate('document.querySelector(".dock")===null'),true,'receiver has no workspace navigation');
    for(const width of [320,390,1200]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
      await delay(260);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'Receiver overflow at '+width);
      if(process.env.PP_TEST_SCREENSHOTS&&width!==320){
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-4-receive-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
    }
    await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    const pairUrl=await evaluate('document.querySelector("[data-pair-url]").dataset.pairUrl');
    assert.equal(pairUrl,origin+'/?page=drop#receiver='+receiver.code);
    assert.equal(pairUrl.includes(receiver.id),false);
    await call('Page.navigate',{url:pairUrl});
    await until(()=>evaluate('document.body.innerText.includes("Receiver QR scanned")'),'scanned QR opens Drop');
    assert.equal(await evaluate('location.hash'),'');
    assert.equal((await fetch(origin+'/api/receivers/'+receiver.id).then(r=>r.json())).file??null,null,'QR does not auto-send');
    await click('[data-folder="PC / PC-files"]');
    await until(() => exists('[data-select-drop]'), 'drop file list');
    const focusedDropId=await evaluate('document.querySelector("[data-select-drop]").dataset.selectDrop');
    await evaluate('document.querySelector("[data-select-drop]").focus()');
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32,text:' ',unmodifiedText:' '});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
    await until(()=>evaluate('document.activeElement.getAttribute("aria-pressed")==="true"'),'native keyboard selection');
    assert.equal(await evaluate('document.activeElement.dataset.selectDrop'),focusedDropId,'Drop row retains focus after keyboard selection');
    await click('[data-select-drop][aria-pressed=false]');
    assert.match(await evaluate('document.querySelector("[data-send-selected]").textContent'), /2/);
    await click('[data-send-selected]');
    assert.equal(await evaluate('document.querySelector("#code").value'),receiver.code,'QR prefills the recipient code');
    assert.equal(await exists('.drop-recipient-guide .qr-symbol'),true,'address QR is step one');
    assert.equal(await evaluate('document.querySelector("#receiver-address").value'),origin+'/receive');
    assert.equal(await evaluate('(()=>{const a=document.querySelector("#receiver-address");return a.scrollHeight<=a.clientHeight+1&&a.scrollWidth<=a.clientWidth+1})()'),true,'receiver address is shown in full');
    assert.equal(await evaluate('Boolean(document.querySelector("#receiver-address").compareDocumentPosition(document.querySelector("#code"))&Node.DOCUMENT_POSITION_FOLLOWING)'),true,'address comes before the code');
    assert.equal(await evaluate('document.activeElement.id'),'dialog-title','send dialog opens at step one');
    assert.equal(await exists('#dialog [data-share]'),false,'guest links are single-file only');
    await evaluate('document.querySelector("#pair").requestSubmit()');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'sent batch');
    const delivered = await (await fetch(origin + '/api/receivers/' + receiver.id)).json();
    assert.equal(delivered.files.length, 2);
    await evaluate('sessionStorage.setItem("pocketpc.receiver",' + JSON.stringify(receiver.id) + ')');
    await call('Page.navigate', { url: origin + '/receive' });
    await until(() => evaluate('document.querySelectorAll(".delivery-file").length === 2'), 'receiver batch');
    await click('[data-open-delivery="' + delivered.files[1].id + '"]');
    await until(() => exists('.text-document'), 'receiver text preview');
    await click('[data-close-reader]');
    await evaluate('document.querySelector("#return-original").value=' + JSON.stringify(delivered.files[1].id));
    const returnRoot = (await call('DOM.getDocument')).root;
    const returnNode = await call('DOM.querySelector', { nodeId: returnRoot.nodeId, selector: '#return-file' });
    await call('DOM.setFileInputFiles', { nodeId: returnNode.nodeId, files: [join(uploads, 'teacher-return.txt')] });
    await until(() => evaluate('document.body.innerText.includes("Awaiting approval")'), 'return submitted');
    await call('Page.navigate', { url: origin });
    await until(() => exists('#desktop-notes [data-drop-returns]'), 'inbox return');
    assert.equal(await evaluate('document.querySelector("#desktop-notes [data-drop-returns]").textContent'),'1 return to review');
    await click('#desktop-notes [data-drop-returns]');
    await until(() => exists('#dialog [data-approve]'), 'returns list from the desktop');
    await click('[data-approve]');
    await click('[data-review]');
    await until(() => evaluate('document.querySelector(".text-document")?.textContent === "corrected by teacher"'), 'owner return preview');
    await click('[data-close-reader]');
    await click('#desktop-notes [data-drop-returns]');
    await until(() => exists('#dialog [data-approve]'), 'returns list again');
    await click('#dialog [data-approve]');
    await click('[data-save][data-pc]');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'return approved');
    await scanner.scan();
    assert.equal(await readFile(join(folder, 'teacher-return.txt'), 'utf8'), 'corrected by teacher');
    const session = await evaluate('localStorage.getItem("pocketpc.owner")');
    // Hold an actually authorized recipient preview while its browser ends the delivery.
    const previewReceiver=await fetch(origin+'/api/receivers',{method:'POST'}).then(r=>r.json());
    const pairedPreview=await fetch(origin+'/api/pair/'+previewReceiver.code+'?file='+encodeURIComponent(delivered.files[1].id),{method:'POST',headers:{Authorization:'Bearer '+session}});
    assert.equal(pairedPreview.ok,true);
    await evaluate('sessionStorage.setItem("pocketpc.receiver",'+JSON.stringify(previewReceiver.id)+')');
    await call('Page.navigate',{url:origin+'/receive'});
    await until(()=>exists('[data-open-delivery]'),'receiver preview lifecycle fixture');
    await evaluate(`window.deliveryFixtureFetch=window.fetch;window.releaseDeliveryPreview=null;window.blockFixtureEnd=true;window.fetch=async(url,...args)=>{if(window.blockFixtureEnd&&String(url).startsWith('/api/receivers/')&&args[0]?.method==='DELETE')return new Response(JSON.stringify({error:'fixture offline'}),{status:503,headers:{'Content-Type':'application/json'}});const response=await window.deliveryFixtureFetch(url,...args);if(String(url).includes('/api/receivers/')&&String(url).includes('/file?'))await new Promise(resolve=>window.releaseDeliveryPreview=resolve);return response;}`);
    await click('[data-open-delivery]');
    await until(()=>evaluate('typeof window.releaseDeliveryPreview==="function"'),'hold recipient preview response');
    await click('[data-new]');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("Could not confirm")'),'failed close does not announce a new code');
    assert.equal(await evaluate('sessionStorage.getItem("pocketpc.receiver")'),previewReceiver.id);
    assert.equal(await exists('[data-pair-url]'),false);
    await evaluate('window.blockFixtureEnd=false');
    await click('[data-new]');
    await until(()=>exists('[data-pair-url]'),'new receiver replaces confirmed closed delivery');
    await evaluate('window.fetch=window.deliveryFixtureFetch;window.releaseDeliveryPreview()');
    await delay(350);
    assert.equal(await evaluate('document.querySelector("#document-viewer").open||document.querySelector("#document-viewer").childElementCount>0'),false,'ended delivery cannot reopen stale preview');
    const freshReceiver=await evaluate('sessionStorage.getItem("pocketpc.receiver")');
    await fetch(origin+'/api/receivers/'+freshReceiver,{method:'DELETE'});
    await call('Page.navigate',{url:origin});
    await until(()=>exists('[data-page="Drop"]'),'owner workspace after guest lifecycle fixture');
    await click('[data-page="Drop"]');
    await click('[data-request-drop]');
    await until(()=>exists('#dialog .qr-symbol'),'request QR');
    const requestUrl=await evaluate('document.querySelector("#receiver-address").value');
    assert.match(requestUrl,/\/request\?drop=[A-Za-z0-9_-]+$/);
    const requestId=new URL(requestUrl).searchParams.get('drop');
    // Navigate as a browser with no owner session.
    await evaluate('localStorage.removeItem("pocketpc.owner");sessionStorage.removeItem("pocketpc.owner")');
    await call('Page.navigate',{url:requestUrl});
    await until(()=>exists('#request-file'),'upload-only guest page');
    assert.equal(await exists('.recipient-panel'),true);
    assert.equal(await evaluate('document.querySelector("#app + .project-credit").textContent.includes("Originally developed by danuiipro")'),true,'recipient attribution');
    assert.equal(await evaluate('getComputedStyle(document.querySelector("#app + .project-credit")).display!=="none"'),true,'recipient credit visible');
    assert.equal(await evaluate('document.querySelector(".dock")===null && document.querySelectorAll(".delivery-file").length===0'),true,'request has no workspace or delivery access');
    const guestRoot=(await call('DOM.getDocument')).root;
    const guestInput=await call('DOM.querySelector',{nodeId:guestRoot.nodeId,selector:'#request-file'});
    await call('DOM.setFileInputFiles',{nodeId:guestInput.nodeId,files:[join(uploads,'phone-one.txt')]});
    assert.equal((await fetch(origin+'/api/requests/'+requestId).then(r=>r.json())).submitted,false);
    await click('#request-upload button[type=submit]');
    await until(()=>evaluate('document.body.innerText.includes("File submitted")'),'requested file submitted');
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(session)+')');
    await call('Page.navigate',{url:origin});
    const openReturns=async()=>{await until(()=>exists('#desktop-notes [data-drop-returns]'),'request appears on the desktop');
      await click('#desktop-notes [data-drop-returns]');
      await until(()=>exists('#dialog [data-approve="'+requestId+'"]'),'request appears in owner inbox');
      await click('#dialog [data-approve="'+requestId+'"]');};
    await openReturns();
    await click('[data-review="'+requestId+'"]');
    await until(()=>evaluate('document.querySelector(".text-document")?.textContent === "first phone file"'),'request preview');
    await click('[data-close-reader]');
    await openReturns();
    await until(()=>exists('#request-target'),'owner chooses approved PC destination');
    await evaluate('document.querySelector("#request-target").selectedIndex=1');
    await click('[data-save="'+requestId+'"][data-pc]');
    await until(()=>evaluate('!document.querySelector("#dialog").open'),'request approved');
    await scanner.scan();
    assert.equal(await readFile(join(folder,'phone-one.txt'),'utf8'),'first phone file');
    const requestStatus=await fetch(origin+'/api/activity',{headers:{Authorization:'Bearer '+session}}).then(r=>r.json());
    const approvedRequest=requestStatus.find(row=>row.id===requestId);
    assert.equal(approvedRequest.approved,true);
    assert.equal(approvedRequest.pcWrite.state,'saved');
    assert.notEqual(approvedRequest.pcWrite.finalName,'phone-one.txt');
    assert.equal(await readFile(join(folder,approvedRequest.pcWrite.finalName),'utf8'),'first phone file');
    const share = await (await fetch(origin + '/api/share/' + delivered.files[0].id, { method: 'POST', headers: { Authorization: 'Bearer ' + session } })).json();
    const guestUrl=origin+'/guest?drop='+encodeURIComponent(share.token);
    await evaluate('localStorage.removeItem("pocketpc.owner");sessionStorage.removeItem("pocketpc.owner")');
    await call('Page.navigate',{url:guestUrl});
    await until(()=>exists('.recipient-panel .delivery-file'),'app-free guest delivery');
    assert.equal(await evaluate('document.querySelectorAll(".delivery-file").length'),1);
    assert.equal(await evaluate('document.querySelector(".dock")===null && localStorage.getItem("pocketpc.owner")===null'),true,'guest has no owner session or catalog');
    assert.equal(await evaluate('document.querySelector(".delivery-file .file-label strong").textContent'),delivered.files[0].name);
    assert.equal(await evaluate('document.querySelector(".delivery-file a[download]").getAttribute("href")'),'/api/guest/'+share.token+'/file');
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(session)+')');
    await call('Page.navigate',{url:origin+'/?page=drop'});
    await until(()=>exists('[data-transfer-center]'),'owner returns to Drop');
    await click('[data-transfer-center]');
    await until(() => exists('[data-revoke-share]'), 'active share listed');
    await click('[data-revoke-share]');
    await until(() => evaluate('document.querySelector("#dialog").innerText.includes("No active guest links")'), 'share revoked');
    assert.equal((await fetch(origin + '/api/guest/' + share.token)).status, 404);
    await click('[data-close-delivery]');
    await until(() => evaluate('!document.querySelector("[data-close-delivery]")'), 'delivery closed');
    await evaluate('document.querySelector("#dialog").close()');
    await evaluate('localStorage.removeItem("pocketpc.owner");sessionStorage.removeItem("pocketpc.owner")');
    await call('Page.navigate',{url:guestUrl});
    await until(()=>evaluate('document.querySelector("h1")?.textContent==="Guest link unavailable"'),'revoked guest unavailable');
    assert.equal(await exists('.delivery-file'),false);
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(session)+')');
    await call('Page.navigate',{url:origin});
    await until(()=>exists('[data-page="My PC"]'),'owner workspace restored');
    const other = await (await fetch(origin + '/api/owner', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'User-Agent': 'iPhone Safari', 'X-PocketPC-Code': recovery[1] } })).json();
    await click('[data-page="My PC"]');
    await until(() => evaluate('document.querySelector("#system-overview").innerText.includes("Processor")'), 'PC overview');
    assert.equal(await evaluate('document.querySelector("#pc-reachability").dataset.tone'),'online');
    assert.equal(await evaluate('document.querySelector("#pc-storage-overview progress").max'),100);
    assert.equal(await evaluate('document.querySelectorAll(".pc-settings-group").length'),3);
    assert.equal(await evaluate('document.querySelector("#pc-storage-overview").innerText.includes("not Windows disk capacity")'),true);
    for(const width of [320,390,1200]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<600});
      await delay(260);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'My PC overflow at '+width);
      assert.equal(await evaluate('Array.from(document.querySelectorAll(".pc-setting")).every(x=>x.getBoundingClientRect().height>=44)'),true,'My PC setting touch targets');
      if(process.env.PP_TEST_SCREENSHOTS&&width!==320){
        const shot=await call('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.PP_TEST_SCREENSHOTS,'stage29-5-pc-'+width+'.png'),Buffer.from(shot.data,'base64'));
      }
    }
    await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:2,mobile:true});
    await click('[data-connection]');
    await until(()=>evaluate('document.querySelector("#dialog h2")?.textContent==="Connection"'),'connection information');
    assert.equal(await exists('.pc-connection-facts'),true);
    assert.equal(await evaluate('document.querySelector("#receiver-address").value'),origin);
    assert.equal(await evaluate('document.querySelector("#phone-setup-link").value'),origin+'/connect');
    assert.equal(await exists('[data-copy-setup-link]'),true);
    await evaluate('document.querySelector("#dialog").close()');

    await click('[data-disk-capacity]');
    await until(()=>evaluate('document.querySelector("#dialog").innerText.includes("PC disk space")'),'PC disk capacity screen');
    await evaluate('document.querySelector("#dialog").close()');

    await click('[data-devices]');
    await until(() => exists('[data-revoke-device]'), 'other device listed');
    assert.equal(await exists('.pc-security-records'),true);
    assert.equal(await evaluate('document.activeElement.id'),'dialog-title','non-input settings dialog focuses its heading');
    await click('[data-revoke-device]');
    await click('[data-confirm-revoke-device]');
    // The confirmation dialog also hides the revoke button before the async
    // request completes. Wait for actual revocation and the refreshed list.
    await until(async () => {
      const response=await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+other.token}});
      return response.status===401 && await evaluate('document.querySelector("#dialog h2")?.textContent === "Connected devices" && !document.querySelector("[data-revoke-device]")');
    },'other device disconnected');
    assert.equal((await fetch(origin + '/api/files', { headers: { Authorization: 'Bearer ' + other.token } })).status, 401);
    const emergencyShare=await fetch(origin+'/api/share/'+delivered.files[0].id,{method:'POST',headers:{Authorization:'Bearer '+session}}).then(r=>r.json());
    const emergencyOfferResponse=await fetch(origin+'/api/relay/'+delivered.files[0].id,{method:'POST',headers:{Authorization:'Bearer '+session}});
    assert.equal(emergencyOfferResponse.status,201);const emergencyOffer=await emergencyOfferResponse.json();
    assert.equal((await relayGuest.getChunkManifest(emergencyOffer.ticket)).series,emergencyOffer.series);

    const emergencyRequest=await fetch(origin+'/api/requests',{method:'POST',headers:{Authorization:'Bearer '+session}}).then(r=>r.json());
    assert.equal((await fetch(origin+'/api/requests/'+emergencyRequest.id)).status,200);
    await click('[data-secure-workspace]');
    await until(()=>exists('#secure-workspace-form'),'workspace recovery confirmation');
    const emergencyCode=operationCodes[0];
    await evaluate('document.querySelector("#secure-workspace-form [name=code]").value='+JSON.stringify(emergencyCode)+';document.querySelector("#secure-workspace-form").requestSubmit()');
    await until(()=>evaluate('document.querySelector("#dialog h2")?.textContent==="Connected devices"'),'workspace secured');
    assert.equal((await fetch(origin+'/api/guest/'+emergencyShare.token)).status,404);
    assert.equal((await fetch(origin+'/api/requests/'+emergencyRequest.id)).status,404);
    await assert.rejects(relayGuest.getChunkManifest(emergencyOffer.ticket),/401/);
    assert.equal((await fetch(origin+'/api/relay',{headers:{Authorization:'Bearer '+session}}).then(r=>r.json())).offer,null);
    assert.equal(await evaluate('document.querySelector("#status").textContent.includes("Temporary relay capabilities closed")'),true);

    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+session}})).status,200);
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-storage]');
    await until(() => exists('[data-toggle-sync="pause"]'), 'storage settings');
    await click('[data-toggle-sync="pause"]');
    await until(() => exists('[data-clear-cache]'), 'sync paused');
    await click('[data-clear-cache]');
    await click('[data-confirm-clear-cache]');
    await until(() => evaluate('!document.querySelector("#dialog").open'), 'cache cleared');
    await click('[data-audit]');
    await until(() => evaluate('document.querySelector("#dialog").innerText.includes("unused cached PC copies")'), 'activity log');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-storage]');
    await until(() => exists('[data-toggle-sync="resume"]'), 'paused storage settings');
    await click('[data-toggle-sync="resume"]');
    await until(() => exists('[data-toggle-sync="pause"]'), 'sync resumed');
    await evaluate('document.querySelector("#dialog").close()');
    // Keep an actual PC version, then reload and read it with no network.
    await click('[data-page="Files"]');
    await click('[data-file-actions][aria-label="Actions for from-home.txt"]');
    await click('#dialog a[href^="/offline-files#"]');
    await until(() => exists('#offline-files-unlock'), 'offline files setup');
    assert.equal(await exists('.local-workspace .local-workspace-panel'),true);
    assert.equal(await evaluate('document.querySelector(".local-workspace-panel .page-kicker").textContent'),'Device-local encrypted library');
    assert.equal(await evaluate('document.querySelectorAll("[data-open-copy]").length'),0,'locked local files expose no file rows');
    await until(() => evaluate('document.querySelector("#offline-files").innerText.includes("Ready to open offline")'), 'offline files shell installed');
    const libraryPass = 'browser fixture offline file passphrase';
    const unlockFiles = (passphrase, setup = false) => evaluate(`
      document.querySelector('#offline-files-unlock [name=passphrase]').value=${JSON.stringify(passphrase)};
      if (${setup}) document.querySelector('#offline-files-unlock [name=confirm]').value=${JSON.stringify(passphrase)};
      document.querySelector('#offline-files-unlock').requestSubmit();
    `);
    await unlockFiles(libraryPass, true);
    await until(() => exists('[data-save-copy]'), 'offline files unlocked');
    await click('[data-save-copy]');
    await until(() => exists('[data-open-copy]'), 'encrypted copy saved');
    assert.equal(await evaluate(`new Promise((resolve,reject)=>{
      const request=indexedDB.open('pocketpc-offline-files-v1',1);
      request.onerror=reject;
      request.onsuccess=()=>{
        const db=request.result, records=db.transaction('items').objectStore('items').getAll();
        records.onerror=reject;
        records.onsuccess=()=>{
          const [record]=records.result, data=new TextDecoder().decode(record.encrypted);
          db.close();
          resolve(records.result.length===1 && Object.keys(record).sort().join(',')==='encrypted,id,iv' &&
            !data.includes('from-home.txt') && !data.includes('Original synced content'));
        };
      };
    })`), true);
    // Exercise the actual export control, capturing the encrypted download in memory.
    await evaluate(`window.backupBytes=null;window.originalAnchorClick=HTMLAnchorElement.prototype.click;window.originalCreateUrl=URL.createObjectURL;
      URL.createObjectURL=function(blob){blob.arrayBuffer().then(bytes=>window.backupBytes=Array.from(new Uint8Array(bytes)));return originalCreateUrl.call(URL,blob)};
      HTMLAnchorElement.prototype.click=function(){if(!this.download.endsWith('.ppcbackup'))originalAnchorClick.call(this)}`);
    await click('[data-export-library]');
    await until(()=>evaluate('Array.isArray(window.backupBytes)'),'encrypted library backup exported').catch(async error=>{throw Error(error.message+'; '+await evaluate('document.querySelector("#status").textContent'))});
    const backupBytes=Buffer.from(await evaluate('window.backupBytes'));
    assert.equal(backupBytes.subarray(0,8).toString(),'PPCOFF01');
    assert(!backupBytes.includes(Buffer.from('from-home.txt')));
    assert(!backupBytes.includes(Buffer.from('Original synced content')));
    await evaluate('HTMLAnchorElement.prototype.click=window.originalAnchorClick;URL.createObjectURL=window.originalCreateUrl');
    await call('Network.enable');
    await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    await call('Page.navigate',{url:origin+'/offline-files'});
    await until(() => exists('#offline-files-unlock'), 'offline files shell loaded without network');
    await unlockFiles('wrong offline files passphrase');
    await until(() => evaluate('document.querySelector("#offline-files-unlock [role=alert]").textContent.includes("Incorrect")'), 'incorrect library passphrase rejected');
    await unlockFiles(libraryPass);
    await until(() => exists('[data-open-copy]'), 'encrypted file reopened while offline');
    await click('[data-open-copy]');
    await until(() => evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent === "Original synced content"'), 'offline document matches PC copy');
    await evaluate('document.querySelector("#document-viewer").close()');
    await click('[data-lock]');
    await until(() => exists('#offline-files-unlock'), 'offline files locked');
    assert.equal(await exists('#document-viewer .text-document'), false);
    await unlockFiles(libraryPass);
    await until(() => exists('[data-remove-copy]'), 'offline file available after locking');
    await evaluate('window.confirm=()=>true;document.querySelector("[data-remove-copy]").click()');
    await until(() => evaluate('document.querySelector("#offline-files").innerText.includes("No offline files yet")'), 'offline copy removed');
    assert.equal(await readFile(join(folder, 'from-home.txt'), 'utf8'), 'Original synced content');
    // Restore/merge uses only the encrypted backup, even with the PC unreachable.
    const submitBackup=async (bytes,pass)=>evaluate(`
      document.querySelector('#library-import').closest('details').open=true;
      {const form=document.querySelector('#library-import'), transfer=new DataTransfer();
      transfer.items.add(new File([new Uint8Array(${JSON.stringify(Array.from(bytes))})],'fixture.ppcbackup'));
      form.querySelector('[name=backup]').files=transfer.files;
      form.querySelector('[name=backupPassphrase]').value=${JSON.stringify(pass)};form.requestSubmit()}
    `);
    await submitBackup(backupBytes,'wrong offline backup passphrase');
    await until(()=>evaluate('document.querySelector("#library-import [role=alert]").textContent.includes("Incorrect")'),'wrong backup password rejected');
    const tampered=Buffer.from(backupBytes);tampered[tampered.length-1]^=1;
    await submitBackup(tampered,libraryPass);
    await until(()=>evaluate('document.querySelector("#library-import [role=alert]").textContent.includes("integrity")'),'tampered backup rejected');
    assert.equal(await exists('[data-open-copy]'),false);
    await submitBackup(backupBytes.subarray(0,backupBytes.length-1),libraryPass);
    await until(()=>evaluate('document.querySelector("#library-import [role=alert]").textContent.includes("size")'),'truncated backup rejected');
    assert.equal(await exists('[data-open-copy]'),false);
    await submitBackup(backupBytes,libraryPass);
    await until(()=>exists('[data-open-copy]'),'encrypted import restored removed copy');
    await submitBackup(backupBytes,libraryPass);
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("1 existing version")'),'duplicate import did not overwrite');
    assert.equal(await evaluate('document.querySelectorAll("[data-open-copy]").length'),1);
    await click('[data-open-copy]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="Original synced content"'),'restored bytes match');
    await evaluate('document.querySelector("#document-viewer").close()');
    await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    // localhost is a separate browser origin/storage (a clean device simulation).
    const freshOrigin=origin.replace('127.0.0.1','localhost');
    await call('Page.navigate',{url:freshOrigin+'/offline-files'});
    await until(()=>exists('#library-import'),'clean library restore');
    await submitBackup(backupBytes,libraryPass);
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("Unlock with the backup passphrase")'),'restored new library');
    await unlockFiles(libraryPass);
    await until(()=>exists('[data-open-copy]'),'new library unlocked');
    await click('[data-open-copy]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="Original synced content"'),'clean device copy matches');
    await evaluate('document.querySelector("#document-viewer").close()');
    // Clear only this disposable browser origin's library, then exercise a different destination key.
    await call('Page.navigate',{url:freshOrigin+'/'});
    await until(()=>exists('#app'),'clean origin workspace');
    await evaluate(`new Promise((resolve,reject)=>{let r=indexedDB.deleteDatabase('pocketpc-offline-files-v1');r.onsuccess=()=>resolve(true);r.onerror=()=>reject(r.error);r.onblocked=()=>reject(Error('Fixture database still open'))})`);
    await call('Page.navigate',{url:freshOrigin+'/offline-files'});
    await until(()=>exists('#library-import'),'new destination library setup');
    const destinationPass='different destination library passphrase';
    await unlockFiles(destinationPass,true);
    await until(()=>exists('[data-export-library]'),'different destination key unlocked');
    await submitBackup(backupBytes,libraryPass);
    await until(()=>exists('[data-open-copy]'),'backup merged under different key');
    await click('[data-lock]');
    await until(()=>exists('#offline-files-unlock'),'merged library locked');
    await unlockFiles(destinationPass);
    await until(()=>exists('[data-open-copy]'),'merged copy reopened under destination key');
    await click('[data-open-copy]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="Original synced content"'),'different-key import matches source');
    await evaluate('document.querySelector("#document-viewer").close()');
    // Actual independent cloud host: publish the PC library and sync another browser origin.
    await call('Page.navigate',{url:origin+'/offline-files'});
    await until(()=>exists('#offline-files-unlock'),'PC library ready for cloud sync');
    await unlockFiles(libraryPass);
    await until(()=>exists('#cloud-connect'),'cloud integration configured');
    const connectCloud=(access,pass)=>evaluate(`
      document.querySelector('#cloud-connect [name=cloudToken]').value=${JSON.stringify(access)};
      document.querySelector('#cloud-connect [name=cloudPassphrase]').value=${JSON.stringify(pass)};
      document.querySelector('#cloud-connect').requestSubmit();
    `);
    await connectCloud(cloudToken,cloudPass);
    await until(()=>exists('[data-cloud-disconnect]'),'PC encrypted snapshot published');
    const stored=await fetch(cloudOrigin+'/v1/snapshot',{headers:{Authorization:'Bearer '+cloudToken}});
    assert.equal(stored.status,200);
    const initialCloudRev=stored.headers.get('etag'),cloudBytes=Buffer.from(await stored.arrayBuffer());
    assert(!cloudBytes.includes(Buffer.from('Original synced content'))&&!cloudBytes.includes(Buffer.from('from-home.txt')));
    assert.notEqual(cloudBytes.subarray(8,24).toString('hex'),backupBytes.subarray(8,24).toString('hex'),'cloud has independent encryption salt');
    await call('Page.navigate',{url:cloudOrigin+'/offline-files'});
    await until(()=>exists('#offline-files-unlock'),'standalone cloud library');
    const cloudDevicePass='separate cloud device local passphrase';
    await unlockFiles(cloudDevicePass,true);
    await until(()=>exists('#cloud-connect'),'cloud device local library unlocked');
    await connectCloud(randomBytes(32).toString('base64url'),cloudPass);
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("rejected")'),'wrong cloud access key rejected');
    await connectCloud(cloudToken,'wrong cloud encryption passphrase');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("Incorrect")'),'wrong cloud encryption key rejected');
    assert.equal(await exists('[data-open-copy]'),false);
    await connectCloud(cloudToken,cloudPass);
    await until(()=>exists('[data-cloud-disconnect]'),'cloud device synchronized');
    await click('[data-open-copy]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="Original synced content"'),'cloud device reads PC file');
    await evaluate('document.querySelector("#document-viewer").close()');
    // Add a second selected version to the second device using an isolated fixture.
    const extraId=randomBytes(24).toString('base64url');
    await evaluate(`(async()=>{const m=await import('/offline-store.js'),db=await m.openOutbox('pocketpc-offline-files-v1');
      try{const k=await m.unlock(db,${JSON.stringify(cloudDevicePass)},false);
      await m.keepFile(db,k,${JSON.stringify(extraId)},new File(['second device content'],'second-device.txt',{type:'text/plain'}),'Fixture folder')}
      finally{db.close()}})()`);
    // A competing write advances the real server revision immediately before the
    // next automatic publication. The client must safely retry and retain the union.
    await evaluate(`window.cloudOriginalFetch=window.fetch;window.cloudRace=false;
      window.fetch=async(url,options)=>{if(String(url).endsWith('/v1/snapshot')&&options?.method==='PUT'&&!cloudRace){
        cloudRace=true;const existing=await cloudOriginalFetch(url,{headers:{Authorization:options.headers.Authorization}});
        const body=await existing.blob();const update=await cloudOriginalFetch(url,{method:'PUT',headers:{Authorization:options.headers.Authorization,'Content-Type':'application/octet-stream','If-Match':existing.headers.get('ETag')},body});
        if(update.status!==201)throw Error('Fixture concurrent cloud publication failed');
      }return cloudOriginalFetch(url,options)}`);
    await until(()=>evaluate('window.cloudRace&&document.querySelector("#status").textContent.includes("published")'),'automatic upload retried a real stale revision',35000);
    await evaluate('window.fetch=window.cloudOriginalFetch');
    assert.notEqual((await fetch(cloudOrigin+'/v1/snapshot',{method:'HEAD',headers:{Authorization:'Bearer '+cloudToken}})).headers.get('etag'),initialCloudRev);
    // No credential or secret persisted to browser local or session storage.
    assert.equal(await evaluate(`JSON.stringify({...localStorage,...sessionStorage}).includes(${JSON.stringify(cloudToken)})||JSON.stringify({...localStorage,...sessionStorage}).includes(${JSON.stringify(cloudPass)})`),false);
    await call('Page.navigate',{url:origin+'/offline-files'});
    await until(()=>exists('#offline-files-unlock'),'PC library reopened');
    await unlockFiles(libraryPass);
    await until(()=>exists('#cloud-connect'),'PC cloud reconnection');
    await connectCloud(cloudToken,cloudPass);
    await until(()=>evaluate('document.querySelectorAll("[data-open-copy]").length===2'),'PC merged second device version');
    await click('[data-open-copy="'+extraId+'"]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="second device content"'),'merged cloud version byte match');
    await evaluate('document.querySelector("#document-viewer").close()');
    await click('[data-cloud-disconnect]');
    await until(()=>exists('#cloud-connect'),'cloud disconnect retained local files');
    // Real offline outbox: prepare the static shell, queue a file offline, reload,
    // unlock, reconnect, upload to the authenticated PC workspace.
    const manifest=await fetch(origin+'/manifest.webmanifest').then(r=>r.json());
    assert.equal(manifest.display,'standalone');
    for(const icon of manifest.icons){
      const response=await fetch(origin+icon.src);
      assert.equal(response.headers.get('content-type'),'image/png');
      const bytes=Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.readUInt32BE(16),Number(icon.sizes.split('x')[0]));
    }
    await call('Page.navigate',{url:origin+'/offline'});
    await until(()=>exists('#outbox-unlock'),'offline outbox setup');
    assert.equal(await exists('.local-workspace .local-workspace-panel'),true);
    assert.equal(await evaluate('document.querySelector(".local-workspace-panel .page-kicker").textContent'),'Device-local encrypted queue');
    assert.equal(await exists('[data-send]'),false,'locked outbox exposes no send action');
    await until(()=>evaluate('document.body.innerText.includes("Offline page is installed")'),'offline shell installed');
    const outboxPass='browser fixture offline passphrase';
    await evaluate('document.querySelector("#outbox-unlock [name=passphrase]").value='+JSON.stringify(outboxPass)+';document.querySelector("#outbox-unlock [name=confirm]").value='+JSON.stringify(outboxPass)+';document.querySelector("#outbox-unlock").requestSubmit()');
    await until(()=>exists('#outbox-add'),'outbox unlocked');
    await call('Network.enable');
    await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    const outRoot=(await call('DOM.getDocument')).root;
    const outFile=await call('DOM.querySelector',{nodeId:outRoot.nodeId,selector:'#outbox-add input[type=file]'});
    await call('DOM.setFileInputFiles',{nodeId:outFile.nodeId,files:[join(uploads,'phone-two.csv')]});
    await click('#outbox-add button[type=submit]');
    await until(()=>exists('[data-send]'),'queued while offline');
    assert.equal(await evaluate(`new Promise((resolve,reject)=>{let r=indexedDB.open('pocketpc-offline-outbox-v1',1);r.onerror=reject;r.onsuccess=()=>{let db=r.result,q=db.transaction('items').objectStore('items').getAll();q.onerror=reject;q.onsuccess=()=>{const item=q.result[0];const plaintext=new TextDecoder().decode(item.encrypted);db.close();resolve(Object.keys(item).sort().join(',')==='encrypted,id,iv'&&!plaintext.includes('phone-two.csv')&&!plaintext.includes('a,b'))}}})`),true);
    await click('[data-send]');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("retained")'),'offline send retains queue');
    assert.equal(await exists('[data-send]'),true);

    await call('Page.navigate',{url:origin+'/offline'});
    await until(()=>exists('#outbox-unlock'),'offline reload from cached shell');
    await evaluate('document.querySelector("#outbox-unlock [name=passphrase]").value="incorrect browser fixture passphrase";document.querySelector("#outbox-unlock").requestSubmit()');
    await until(()=>evaluate('document.querySelector("#outbox-unlock [role=alert]")?.textContent.includes("Incorrect")'),'wrong outbox passphrase rejected');

    await evaluate('document.querySelector("#outbox-unlock [name=passphrase]").value='+JSON.stringify(outboxPass)+';document.querySelector("#outbox-unlock").requestSubmit()');
    await until(()=>exists('[data-send]'),'encrypted queued file restored');
    await click('[data-send-later]');
    await until(()=>exists('[data-cancel-later]'),'retry scheduled');
    await click('[data-cancel-later]');
    await until(()=>exists('[data-send-later]'),'retry cancelled');
    // The PC accepts the upload, but confirmation is delayed until the outbox locks.
    const outboxId=await evaluate('document.querySelector("[data-send]").dataset.send');
    await evaluate(`window.outboxFetch=window.fetch;window.releaseOutboxReceipt=null;window.fetch=async(url,...args)=>{
      const response=await window.outboxFetch(url,...args);
      if(String(url).includes('/api/files?')&&String(url).includes('uploadId='))await new Promise(resolve=>window.releaseOutboxReceipt=resolve);
      return response;
    }`);
    await click('[data-send-later]');
    await until(()=>exists('[data-cancel-later]'),'retry scheduled again');
    await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    await until(()=>evaluate('typeof window.releaseOutboxReceipt==="function"'),'PC accepted queued upload; receipt held');
    await click('[data-lock]');
    await until(()=>exists('#outbox-unlock'),'lock hides queued filenames');
    assert.equal(await evaluate('document.body.innerText.includes("phone-two.csv")'),false);
    await evaluate('window.fetch=window.outboxFetch;window.releaseOutboxReceipt()');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("retained")'),'stale confirmation retained encrypted file');
    await evaluate('document.querySelector("#outbox-unlock [name=passphrase]").value='+JSON.stringify(outboxPass)+';document.querySelector("#outbox-unlock").requestSubmit()');
    await until(()=>exists('[data-send="'+outboxId+'"]'),'same encrypted record and upload ID restored');
    // A response for an earlier credential must not erase the local record.
    await evaluate(`window.fetch=async(url,...args)=>{const response=await window.outboxFetch(url,...args);
      if(String(url).includes('/api/files?')&&String(url).includes('uploadId='))localStorage.setItem('pocketpc.owner','fixture-changed-session');
      return response;}`);
    await click('[data-send="'+outboxId+'"]');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("account changed")'),'changed session retains queue');
    assert.equal(await exists('[data-send="'+outboxId+'"]'),true);
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(session)+')');
    // Reject a malformed success receipt rather than discarding the local copy.
    await evaluate(`window.fetch=async(url,...args)=>{const response=await window.outboxFetch(url,...args);
      if(String(url).includes('/api/files?')&&String(url).includes('uploadId='))return new Response(JSON.stringify({id:'invalid',name:'phone-two.csv',size:8,folder:'Added files'}),{status:201,headers:{'Content-Type':'application/json'}});
      return response;}`);
    await click('[data-send="'+outboxId+'"]');
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("Could not verify")'),'invalid receipt retains queue');
    assert.equal(await exists('[data-send="'+outboxId+'"]'),true);
    await evaluate('window.fetch=window.outboxFetch');
    await click('[data-send="'+outboxId+'"]');
    await until(()=>evaluate('document.body.innerText.includes("No queued files")'),'offline file uploaded');
    const syncedOutbox=await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+session}}).then(r=>r.json());
    const outboxCopies=syncedOutbox.filter(file=>file.name==='phone-two.csv'&&file.folder==='Added files');
    assert.equal(outboxCopies.length,1);
    assert.equal(await fetch(origin+'/api/files/'+outboxCopies[0].id,{headers:{Authorization:'Bearer '+session}}).then(r=>r.text()),'a,b\n1,2\n');
    const pcCacheUrls=await evaluate('(async()=>{const keys=await caches.keys();return (await Promise.all(keys.map(async key=>(await (await caches.open(key)).keys()).map(request=>request.url)))).flat()})()');
    const pcStaticPaths=new Set(['/offline','/offline.js','/offline-files','/offline-files.js','/offline-store.js','/cloud-sync.js','/styles.css','/install.js','/manifest.webmanifest','/icon-192.png','/icon-512.png']);
    assert(pcCacheUrls.length>0);
    assert(pcCacheUrls.every(raw=>{const url=new URL(raw);return url.origin===origin&&!url.search&&pcStaticPaths.has(url.pathname)}),'PC offline cache contains only public shell assets');
    await call('Page.navigate',{url:origin});
    await until(()=>exists('[data-page="My PC"]'),'workspace back after outbox');
    await click('[data-page="My PC"]');
    await click('[data-disconnect]');
    await click('[data-confirm-disconnect]');
    await until(() => exists('#sign-in'), 'device disconnected');
    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'), null);
    assert.equal((await fetch(origin + '/api/files', { headers: { Authorization: 'Bearer ' + session } })).status, 401);
    assert.equal(await readFile(join(folder, 'teacher-return.txt'), 'utf8'), 'corrected by teacher');
    await evaluate('document.querySelector("#workspace-key").value=' + JSON.stringify(key) + ';document.querySelector("#auth-code").value=' + JSON.stringify(recovery[2]) + ';document.querySelector("#sign-in").requestSubmit()');
    await until(() => exists('[data-page="Files"]'), 'remote-style re-login without PC approval');
    // Actual WebAuthn protocol through a Chromium virtual authenticator.
    const passkeyOrigin = 'http://localhost:' + process.env.PORT;
    await call('WebAuthn.enable');
    const ownerAuthenticator = await call('WebAuthn.addVirtualAuthenticator', {options:{protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true}});
    await call('Page.navigate', {url:passkeyOrigin});
    await until(() => exists('#sign-in'), 'localhost sign-in');
    assert.equal(await exists('#passkey-sign-in'),true);
    await evaluate('document.querySelector("#workspace-key").value=' + JSON.stringify(key) + ';document.querySelector("#auth-code").value=' + JSON.stringify(recovery[3]) + ';document.querySelector("#sign-in").requestSubmit()');
    await until(() => exists('[data-page="My PC"]'), 'passkey setup workspace');
    const adminSession = await evaluate('localStorage.getItem("pocketpc.owner")');
    assert.equal((await fetch(origin+'/api/config').then(r=>r.json())).passkeys,undefined);
    assert.equal(await evaluate('fetch("/api/passkeys").then(r=>r.status)'),401);
    assert.equal(await evaluate('fetch("/api/passkeys/register-options",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({label:"Unauthorized"})}).then(r=>r.status)'),401);
    assert.equal(await evaluate('fetch("/api/passkeys/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({requestId:"invented",response:{}})}).then(r=>r.status)'),401);

    await click('[data-page="My PC"]');
    await click('[data-vault]');
    await until(()=>exists('#vault-access'),'vault setup');
    const vaultPass='Browser fixture separate private vault passphrase';
    const freshCode=operationCodes[1];
    await evaluate('document.querySelector("#vault-access [name=passphrase]").value='+JSON.stringify(vaultPass)+';document.querySelector("#vault-access [name=confirm]").value='+JSON.stringify(vaultPass)+';document.querySelector("#vault-access [name=code]").value='+JSON.stringify(freshCode)+';document.querySelector("#vault-access").requestSubmit()');
    await until(()=>exists('#vault-upload'),'vault created');
    const vaultRoot=(await call('DOM.getDocument')).root;
    const vaultInput=await call('DOM.querySelector',{nodeId:vaultRoot.nodeId,selector:'#vault-upload input[type=file]'});
    await call('DOM.setFileInputFiles',{nodeId:vaultInput.nodeId,files:[join(uploads,'phone-one.txt')]});
    await click('#vault-upload button[type=submit]');
    await until(()=>exists('[data-vault-download]'),'vault upload');
    const vaultId=await evaluate('document.querySelector("[data-vault-download]").dataset.vaultDownload');
    assert.equal(await fetch(origin+'/api/vault/files/'+vaultId,{headers:{Authorization:'Bearer '+adminSession}}).then(r=>r.text()),'first phone file');
    await evaluate('document.querySelector("#dialog").close()');
    await until(async()=>!(await fetch(origin+'/api/vault',{headers:{Authorization:'Bearer '+adminSession}}).then(r=>r.json())).unlocked,'vault locks on close');
    await click('[data-vault]');
    await until(()=>exists('#vault-access'),'vault unlock');
    await evaluate('document.querySelector("#vault-access [name=passphrase]").value='+JSON.stringify(vaultPass)+';document.querySelector("#vault-access").requestSubmit()');
    await until(()=>exists('[data-vault-download]'),'vault reopened');
    await click('[data-vault-lock]');
    await until(()=>exists('#vault-access'),'vault locked from screen');
    await evaluate('document.querySelector("#dialog").close()');
    const originalCopy=await fetch(origin+'/api/files?name=private-copy-original.txt',{method:'POST',headers:{Authorization:'Bearer '+adminSession},body:'original copy fixture'}).then(r=>r.json());
    await click('[data-page="Files"]');
    await until(()=>exists('[data-file-actions="'+originalCopy.id+'"]'),'copy source listed');
    await click('[data-file-actions="'+originalCopy.id+'"]');
    await click('[data-vault-copy]');
    await until(()=>exists('#vault-access'),'copy unlock screen');
    await evaluate('document.querySelector("#vault-access [name=passphrase]").value='+JSON.stringify(vaultPass)+';document.querySelector("#vault-access").requestSubmit()');
    await until(()=>exists('[data-vault-confirm-copy]'),'copy confirmation');
    await click('[data-vault-confirm-copy]');
    await until(()=>evaluate('document.querySelector("#dialog").innerText.includes("private-copy-original.txt") && !document.querySelector("[data-vault-confirm-copy]")'),'vault copy complete');
    assert.equal(await fetch(origin+'/api/files/'+originalCopy.id,{headers:{Authorization:'Bearer '+adminSession}}).then(r=>r.text()),'original copy fixture');
    // Exercise a queued vault close event while a new dialog is already open.
    // The old vault must lock without wiping the replacement content.
    await evaluate(`{const d=document.querySelector('#dialog');d.close();d.innerHTML='<h2 id="replacement-dialog-test">Replacement</h2>';d.showModal()}`);
    await until(async()=>!(await fetch(origin+'/api/vault',{headers:{Authorization:'Bearer '+adminSession}}).then(r=>r.json())).unlocked,'vault locks after rapid dialog replacement');
    assert.equal(await evaluate('!!document.querySelector("#replacement-dialog-test")'),true);
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-page="My PC"]');
    await click('[data-passkeys]');
    await until(() => exists('#passkey-enroll'), 'passkey enrollment form');
    await evaluate('document.querySelector("#passkey-enroll [name=label]").value="Test phone";document.querySelector("#passkey-enroll [name=code]").value=' + JSON.stringify(recovery[4]) + ';document.querySelector("#passkey-enroll").requestSubmit()');
    await until(() => exists('[data-remove-passkey]'), 'passkey enrolled');
    const passkeyId = await evaluate('document.querySelector("[data-remove-passkey]").dataset.removePasskey');
    await evaluate('document.querySelector("#dialog").close()');
    // Hold a real authenticated device-list response until after logout. A
    // delayed response must neither reopen a private dialog nor retain markup.
    await evaluate(`window.sessionFixtureFetch=window.fetch;window.releaseDeviceList=null;window.fetch=async(url,...args)=>{const response=await window.sessionFixtureFetch(url,...args);if(String(url)==='/api/devices')await new Promise(resolve=>window.releaseDeviceList=resolve);return response;}`);
    await click('[data-devices]');await until(()=>evaluate('typeof window.releaseDeviceList==="function"'),'held device-list response');
    await click('[data-disconnect]');
    await click('[data-confirm-disconnect]');
    await until(() => exists('#passkey-sign-in'), 'passkey login form');
    await evaluate('window.releaseDeviceList();window.fetch=window.sessionFixtureFetch');
    await delay(350);
    assert.equal(await evaluate('document.querySelector("#dialog").open||document.querySelector("#dialog").childElementCount>0'),false,'late response and closed markup cleared');
    assert.equal(await evaluate('document.querySelector("#document-viewer").childElementCount'),0);
    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'),null);
    assert.equal(await evaluate('sessionStorage.getItem("pocketpc.owner")'),null);
    // Simulate a reload with an already revoked credential in both stores.
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(adminSession)+');sessionStorage.setItem("pocketpc.owner",'+JSON.stringify(adminSession)+')');
    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+adminSession}})).status,401); await call('Page.navigate',{url:passkeyOrigin});await until(()=>exists('#passkey-sign-in'),'revoked stored session rejected');
    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'),null);
    assert.equal(await evaluate('sessionStorage.getItem("pocketpc.owner")'),null);
    // Capture the assertion to ensure the server rejects replay.
    await evaluate('window.originalFetch=window.fetch;window.fetch=(url,opts)=>{if(String(url).endsWith("/passkeys/login"))window.lastAssertion=opts.body;return originalFetch(url,opts)}');
    await click('#passkey-sign-in');
    await until(() => exists('[data-page="My PC"]'), 'passkey sign-in');
    const passkeySession = await evaluate('localStorage.getItem("pocketpc.owner")');
    assert.notEqual(passkeySession,adminSession);
    const replay = await evaluate('originalFetch("/api/passkeys/login",{method:"POST",headers:{"Content-Type":"application/json"},body:lastAssertion}).then(r=>r.status)');
    assert.equal(replay,401);
    // A real same-origin browsing context changes the shared credential; old
    // private markup must clear without deleting the newly stored credential.
    await click('[data-page="My PC"]');
    await click('[data-devices]');
    await until(()=>exists('.pc-security-records'),'private settings before cross-context change');
    await evaluate('(()=>{const frame=document.createElement("iframe");document.body.append(frame);frame.contentWindow.localStorage.setItem("pocketpc.owner","fixture-new-tab-credential");frame.remove()})()');
    await until(()=>exists('#passkey-sign-in'),'changed shared credential clears previous tab');
    assert.equal(await evaluate('document.querySelector("#dialog").childElementCount'),0);
    assert.equal(await evaluate('document.querySelector("#document-viewer").childElementCount'),0);
    assert.equal(await evaluate('document.querySelector(".dock")===null'),true);
    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'),'fixture-new-tab-credential');
    assert.equal(await evaluate('sessionStorage.getItem("pocketpc.owner")'),null);
    // Restore the real fixture credential without issuing a new owner grant.
    await evaluate('localStorage.setItem("pocketpc.owner",'+JSON.stringify(passkeySession)+')');
    await call('Page.navigate',{url:passkeyOrigin});
    await until(()=>exists('[data-page="My PC"]'),'valid fixture session revalidated');
    // Simulate the BFCache lifecycle: clear rendered data, keep the same stored
    // credential and force revalidation when the history entry is restored.
    await evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide",{persisted:true}))');
    assert.equal(await evaluate('document.querySelector(".dock")===null'),true,'cached owner markup cleared');
    assert.equal(await evaluate('localStorage.getItem("pocketpc.owner")'),passkeySession);
    await evaluate('window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true}))');
    await until(()=>exists('[data-page="My PC"]'),'cached workspace revalidated');
    // Change the currently signed-in passkey to read-only, then promote it
    // from an independent freshly authenticated owner session.
    await click('[data-page="My PC"]');
    await click('[data-passkeys]');
    await until(()=>exists('[data-change-passkey]'),'passkey permission controls');
    const invalidRoleResponse=await evaluate('fetch("/api/passkeys/"+encodeURIComponent(document.querySelector("[data-change-passkey]").dataset.changePasskey)+"/role",{method:"POST",headers:{Authorization:"Bearer "+localStorage.getItem("pocketpc.owner")},body:"{\\"private-fixture-input\\":"}).then(async r=>({status:r.status,body:await r.json()}))');
    assert.equal(invalidRoleResponse.status,400);
    assert.equal(invalidRoleResponse.body.error,'Invalid JSON request.');
    const oversizedRoleResponse=await evaluate('fetch("/api/passkeys/"+encodeURIComponent(document.querySelector("[data-change-passkey]").dataset.changePasskey)+"/role",{method:"POST",headers:{Authorization:"Bearer "+localStorage.getItem("pocketpc.owner")},body:" ".repeat(65537)}).then(r=>r.status)');
    assert.equal(oversizedRoleResponse,413);
    await click('[data-change-passkey]');
    await until(()=>exists('#passkey-change-role'),'permission confirmation');
    await evaluate('document.querySelector("#passkey-change-role [name=code]").value='+JSON.stringify(permissionCodes[0])+';document.querySelector("#passkey-change-role").requestSubmit()');
    await until(()=>exists('#passkey-sign-in'),'downgrading current passkey signs out');
    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+passkeySession}})).status,401);
    await click('#passkey-sign-in');
    await until(()=>evaluate('document.body.innerText.includes("Read-only access")'),'same passkey now read-only');
    const downgraded=await evaluate('localStorage.getItem("pocketpc.owner")');
    assert.equal((await fetch(origin+'/api/session',{headers:{Authorization:'Bearer '+downgraded}}).then(r=>r.json())).role,'viewer');
    assert.equal(await exists('[data-add]'),false);
    assert.equal(await exists('.library-actions [data-storage]'),false);
    assert.equal(await exists('.library-actions [data-new-note]'),false);
    await click('[data-disconnect]');await click('[data-confirm-disconnect]');
    await until(()=>exists('#sign-in'),'owner reauthentication');
    await evaluate('document.querySelector("#workspace-key").value='+JSON.stringify(key)+';document.querySelector("#auth-code").value='+JSON.stringify(permissionCodes[1])+';document.querySelector("#sign-in").requestSubmit()');
    await until(()=>exists('[data-page="My PC"]'),'separate owner session');
    await click('[data-page="My PC"]');await click('[data-passkeys]');
    await until(()=>evaluate('document.querySelector("[data-change-passkey]")?.textContent==="Make owner"'),'persistent read-only role');
    await click('[data-change-passkey]');
    await evaluate('document.querySelector("#passkey-change-role [name=code]").value='+JSON.stringify(permissionCodes[2])+';document.querySelector("#passkey-change-role").requestSubmit()');
    await until(()=>evaluate('document.querySelector("[data-change-passkey]")?.textContent==="Make read-only"'),'owner permission restored');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-disconnect]');await click('[data-confirm-disconnect]');
    await until(()=>exists('#passkey-sign-in'),'promoted passkey login');
    await click('#passkey-sign-in');
    await until(()=>exists('[data-page="My PC"]'),'same passkey owner again');
    const promotedSession=await evaluate('localStorage.getItem("pocketpc.owner")');
    assert.equal((await fetch(origin+'/api/session',{headers:{Authorization:'Bearer '+promotedSession}}).then(r=>r.json())).role,'owner');
    await click('[data-page="My PC"]');
    await click('[data-passkeys]');
    await until(() => exists('[data-remove-passkey]'), 'passkey listed');
    await click('[data-remove-passkey]');
    await evaluate('document.querySelector("#passkey-revoke [name=code]").value=' + JSON.stringify(recovery[5]) + ';document.querySelector("#passkey-revoke").requestSubmit()');
    await until(() => exists('#sign-in'), 'revoking current passkey disconnects its session');
    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+passkeySession}})).status,401);
    assert.equal((await fetch(origin+'/api/files',{headers:{Authorization:'Bearer '+promotedSession}})).status,401);
    await click('#passkey-sign-in');
    await until(() => evaluate('document.querySelector("#sign-in [role=alert]")?.textContent.includes("Passkey sign-in failed")'), 'revoked passkey can no longer log in');
    // A separate device authenticator enrolls a persistent read-only passkey.
    await call('WebAuthn.removeVirtualAuthenticator',{authenticatorId:ownerAuthenticator.authenticatorId});
    await call('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true}});
    await evaluate('document.querySelector("#workspace-key").value=' + JSON.stringify(key) + ';document.querySelector("#auth-code").value=' + JSON.stringify(recovery[6]) + ';document.querySelector("#sign-in").requestSubmit()');
    await until(()=>exists('[data-page="My PC"]'),'owner recovery sign-in');
    await click('[data-page="My PC"]');
    await click('[data-passkeys]');
    await until(()=>exists('#passkey-enroll'),'viewer enrollment');
    await evaluate('document.querySelector("#passkey-enroll [name=label]").value="Read-only device";document.querySelector("#passkey-enroll [name=role]").value="viewer";document.querySelector("#passkey-enroll [name=code]").value='+JSON.stringify(recovery[7])+';document.querySelector("#passkey-enroll").requestSubmit()');
    await until(()=>exists('[data-remove-passkey]'),'viewer passkey enrolled');
    await evaluate('document.querySelector("#dialog").close()');
    await click('[data-disconnect]');await click('[data-confirm-disconnect]');
    await until(()=>exists('#passkey-sign-in'),'viewer login form');
    await click('#passkey-sign-in');
    await until(()=>evaluate('document.body.innerText.includes("Read-only access")'),'viewer workspace');
    assert.equal(await exists('[data-add]'),false);
    assert.equal(await exists('[data-page="Drop"]'),false);
    assert.equal(await evaluate('[...document.querySelectorAll(".dock button")].map(button=>button.dataset.page).join()'),'Files','viewer navigation has no device management');
    assert.equal(await exists('[data-vault]'),false);
    const viewerToken = await evaluate('localStorage.getItem("pocketpc.owner")');
    const viewerReq=(url,method='GET')=>fetch(origin+'/api/'+url,{method,headers:{Authorization:'Bearer '+viewerToken}});
    assert.equal((await viewerReq('session').then(r=>r.json())).role,'viewer');
    assert.equal((await viewerReq('relay')).status,403);
    assert.equal((await viewerReq('requests','POST')).status,403);
    assert.equal(await exists('[data-relay-status]'),false);
    assert.equal((await viewerReq('files')).status,200);
    assert.equal((await viewerReq('live')).status,200);
    assert.equal(await evaluate('fetch("/api/passkeys",{headers:{Authorization:"Bearer "+localStorage.getItem("pocketpc.owner")}}).then(r=>r.status)'),403);
    const live=(await viewerReq('live').then(r=>r.json())).files.find(f=>f.name==='from-home.txt');
    const ticket=await viewerReq('live/'+live.id+'/ticket','POST').then(r=>r.json());
    assert.equal(await fetch(origin+ticket.url).then(r=>r.text()),'Original synced content');

    for(const [route,method] of [['files','POST'],['vault','GET'],['devices','GET'],['activity','GET'],['storage','GET'],['shares','GET'],['share/'+delivered.files[0].id,'POST'],['files/'+delivered.files[0].id+'/favorite','POST'],['live/invalid/share','POST'],['folders/invalid/create','POST'],['pc-copies','GET'],['pc-copies','POST'],['disk-capacity','GET'],['relay','GET'],['relay/'+delivered.files[0].id,'POST']])
      assert.equal((await viewerReq(route,method)).status,403,route);
    await click('[data-live-files]');await until(()=>exists('.live-results'),'viewer live browse');
    assert.equal(await exists('[data-live-share]'),false);
    assert.equal(await exists('[data-live-cache]'),false);
    assert.equal(await exists('[data-live-drop]'),false);
    assert.equal(await exists('[data-live-copy]'),false);
    assert.equal(await exists('.live-more'),false,'viewer has no extra live actions');
    // Shut down the actual PC host while the independent cloud host stays reachable.
    await scanner.stop();scanner=undefined;
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));server=undefined;
    await call('Page.navigate',{url:cloudOrigin+'/offline-files'});
    await until(()=>exists('#offline-files-unlock'),'cloud reachable without PC host');
    await unlockFiles(cloudDevicePass);
    await until(()=>exists('#cloud-connect'),'cloud independent library unlocked');
    await connectCloud(cloudToken,cloudPass);
    await until(()=>exists('[data-cloud-disconnect]'),'cloud sync succeeds with PC stopped');
    await click('[data-open-copy="'+extraId+'"]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="second device content"'),'cloud files accessible with PC stopped');
    await evaluate('document.querySelector("#document-viewer").close()');
    await click('[data-cloud-disconnect]');
    await until(()=>exists('#cloud-connect'),'cloud read-only test');
    const beforeViewer=(await fetch(cloudOrigin+'/v1/snapshot',{method:'HEAD',headers:{Authorization:'Bearer '+cloudToken}})).headers.get('etag');
    await connectCloud(cloudReadKey,cloudPass);
    await until(()=>evaluate('document.querySelector("#status").textContent.includes("Read-only")'),'read-only cloud key connected');
    const viewerCopy=randomBytes(24).toString('base64url');
    await evaluate(`(async()=>{const m=await import('/offline-store.js'),db=await m.openOutbox('pocketpc-offline-files-v1');
      try{const k=await m.unlock(db,${JSON.stringify(cloudDevicePass)},false);
      await m.keepFile(db,k,${JSON.stringify(viewerCopy)},new File(['private device copy'],'local-only.txt',{type:'text/plain'}),'Fixture folder')}
      finally{db.close()}})()`);
    await click('[data-cloud-sync]');
    await until(()=>exists('[data-open-copy="'+viewerCopy+'"]'),'read-only cloud retained local copy');
    assert.equal((await fetch(cloudOrigin+'/v1/snapshot',{method:'HEAD',headers:{Authorization:'Bearer '+cloudToken}})).headers.get('etag'),beforeViewer);
    assert.equal(await evaluate(`(async()=>{const names=await caches.keys();return (await Promise.all(names.map(async name=>(await (await caches.open(name)).keys()).map(request=>new URL(request.url).pathname)))).flat().some(path=>path.startsWith('/v1/'))})()`),false);
    await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    await call('Page.navigate',{url:cloudOrigin+'/offline-files'});
    await until(()=>exists('#offline-files-unlock'),'standalone cloud shell offline');
    await unlockFiles(cloudDevicePass);
    await until(()=>exists('[data-open-copy="'+extraId+'"]'),'local encrypted cloud copy retained offline');
    await click('[data-open-copy="'+extraId+'"]');
    await until(()=>evaluate('document.querySelector("#document-viewer[open] .text-document")?.textContent==="second device content"'),'cloud version readable offline');
    assert.equal(await exists('[data-cloud-disconnect]'),false,'cloud credentials were not persisted after navigation');
    await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});


    assert.deepEqual(errors, []);
  } finally {
    socket?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill();
      await Promise.race([once(chrome, 'exit'), delay(3000)]).catch(() => {});
    }
    await scanner?.stop();
    if (server) {server.closeAllConnections();await new Promise(resolve => server.close(resolve));}
    if(relayHost){relayHost.server.closeAllConnections();await new Promise(resolve=>relayHost.server.close(resolve));}
    if(cloudHost){cloudHost.server.closeAllConnections();await new Promise(resolve=>cloudHost.server.close(resolve))}
    const cleanup = relative(resolve(tmpdir()), resolve(directory));
    if (/^pocketpc-browser-[^\\/]+$/.test(cleanup))
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }).catch(() => {});
  }
});
