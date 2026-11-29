'use strict';

const oneDrive = (() => {
  const graph = 'https://graph.microsoft.com/v1.0/';
  const auth = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/';
  const scope = 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access';
  const prefix = 'lehrzeit-sync-';
  const collections = {
    entries: row => row.id, slots: row => row.id,
    adjustments: row => JSON.stringify([row.day,row.slot.id]), allowances: row => row.from,
    scheduleStarts: row => row
  };
  let config, adapter, access, pending = false, queued, paused = false, lastStatus = '';
  const documents = new Map();

  function read(storage,key) {
    const value = storage.getItem(key);
    return value ? JSON.parse(value) : null;
  }
  function store(storage,key,value) {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key,JSON.stringify(value));
  }
  function equal(a,b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b,key) && equal(a[key],b[key]));
  }
  function snapshot(data) {
    return Object.fromEntries(Object.keys(collections).map(name => [name,data[name] ?? []]));
  }
  function changes(before,after) {
    return Object.entries(collections).flatMap(([name,key]) => {
      const old = new Map((before[name] ?? []).map(row => [key(row),row]));
      const next = new Map((after[name] ?? []).map(row => [key(row),row]));
      return [...new Set([...old.keys(),...next.keys()])].flatMap(id => {
        const value = next.get(id) ?? null;
        return equal(old.get(id) ?? null,value) ? [] : [{name,id,value}];
      });
    });
  }
  function apply(data, operations) {
    const output = snapshot(data);
    for (const [name,key] of Object.entries(collections)) {
      const rows = new Map(output[name].map(row => [key(row),row]));
      for (const change of operations) {
        if (change.name !== name) continue;
        if (change.value === null) rows.delete(change.id);
        else rows.set(change.id,change.value);
      }
      output[name] = [...rows.values()];
    }
    return output;
  }
  function validBatch(batch) {
    if (!batch || batch.version !== 1 || !Number.isSafeInteger(batch.clock) || batch.clock < 1 ||
      !Array.isArray(batch.changes)) return false;
    return batch.changes.every(op => {
      const key = collections[op?.name];
      if (!Object.hasOwn(collections,op?.name) || typeof op.id !== 'string') return false;
      try { return op.value === null || key(op.value) === op.id; }
      catch { return false; }
    });
  }
  function materialize(batches) {
    const sorted = [...batches].sort(([aId,a],[bId,b]) => a.clock-b.clock || (aId < bId ? -1 : aId > bId ? 1 : 0));
    return apply({},sorted.flatMap(([,batch]) => batch.changes));
  }
  function isClientId(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  }
  function redirectUri() {
    const url = new URL(location.href);
    url.pathname = url.pathname.replace(/index\.html$/, '').replace(/\/?$/, '/');
    url.search = '';
    url.hash = '';
    return url.href;
  }
  function status(message) {
    lastStatus = message;
    adapter.status(message);
  }
  function unbind() {
    access = null;
    paused = false;
    store(sessionStorage,adapter.tokens,null);
    store(sessionStorage,adapter.login,null);
    store(localStorage,adapter.meta,null);
    config = null;
    store(localStorage,adapter.config,null);
    documents.clear();
    status('Nur lokal');
  }
  async function signIn(clientId) {
    if (!isClientId(clientId)) throw new Error('Gib die Microsoft-Anwendungs-ID (Client-ID) ein.');
    const state = crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(48));
    const base64url = array => btoa(String.fromCharCode(...array)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const verifier = base64url(bytes);
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    const redirect = redirectUri();
    store(sessionStorage,adapter.login,{state,verifier,clientId,redirect,created:Date.now()});
    location.assign(auth+'authorize?'+new URLSearchParams({
      client_id:clientId, response_type:'code', response_mode:'fragment', redirect_uri:redirect,
      scope,state,code_challenge:challenge,code_challenge_method:'S256',prompt:'select_account'
    }));
  }
  async function tokenRequest(clientId, fields, priorRefresh) {
    const response = await fetch(auth+'token',{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',
      body:new URLSearchParams({client_id:clientId,scope,...fields})});
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) throw new Error('Microsoft ist vorübergehend nicht erreichbar.');
      throw new Error('Microsoft-Anmeldung fehlgeschlagen. Melde dich erneut an und prüfe Client-ID und Umleitungsadresse.');
    }
    const value = await response.json();
    if (typeof value.access_token !== 'string' || !Number.isFinite(Number(value.expires_in))) {
      throw new Error('Microsoft hat keine gültige Anmeldung geliefert.');
    }
    return {token:value.access_token,refresh:value.refresh_token ?? priorRefresh,
      expires:Date.now()+Number(value.expires_in)*1000,clientId};
  }
  async function authToken() {
    access ??= read(sessionStorage,adapter.tokens);
    if (!access || access.clientId !== config.clientId) throw new Error('Melde dich für OneDrive erneut an.');
    if (access.expires > Date.now()+60000) return access.token;
    if (!access.refresh) throw new Error('Melde dich für OneDrive erneut an.');
    access = await tokenRequest(config.clientId,{grant_type:'refresh_token',refresh_token:access.refresh},access.refresh);
    store(sessionStorage,adapter.tokens,access);
    return access.token;
  }
  async function graphRequest(path,token,options = {}) {
    const url = new URL(path,graph);
    if (url.origin !== 'https://graph.microsoft.com' || !url.pathname.startsWith('/v1.0/')) {
      throw new Error('OneDrive lieferte eine ungültige Antwort.');
    }
    const response = await fetch(url,{...options,headers:{Authorization:'Bearer '+token,...options.headers},
      credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
    if (response.status === 401) { access = null; store(sessionStorage,adapter.tokens,null); }
    if (!response.ok) throw new Error(
      response.status === 401 ? 'Melde dich für OneDrive erneut an.' :
      response.status === 403 ? 'OneDrive-Zugriff verweigert. Prüfe die App-Ordner-Berechtigung.' :
      'OneDrive konnte die Anfrage nicht abschließen ('+response.status+').');
    return response.json();
  }
  async function download(file,rootPath,token) {
    const cached = documents.get(file.id);
    if (cached && cached.etag === file.eTag) return cached.batch;
    const item = await graphRequest(rootPath+'items/'+encodeURIComponent(file.id)+'?$select=id,%40microsoft.graph.downloadUrl',token);
    const url = new URL(item['@microsoft.graph.downloadUrl']);
    const allowed = ['files.1drv.com','files.live.com','storage.live.com','onedrive.com'];
    if (url.protocol !== 'https:' || url.username || url.password ||
      !allowed.some(host => url.hostname === host || url.hostname.endsWith('.'+host))) {
      throw new Error('OneDrive lieferte eine unbekannte Download-Adresse.');
    }
    const response = await fetch(url,{credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
    if (!response.ok) throw new Error('Ein OneDrive-Eintrag konnte nicht gelesen werden.');
    const batch = await response.json();
    if (!validBatch(batch)) throw new Error('Eine OneDrive-Synchronisierungsdatei ist ungültig. Der lokale Stand bleibt erhalten.');
    documents.set(file.id,{etag:file.eTag,batch});
    return batch;
  }
  async function readBatches(rootPath,folder,token) {
    const files = [];
    let path = rootPath+'items/'+encodeURIComponent(folder)+'/children?$select=id,name,eTag,file';
    while (path) {
      const page = await graphRequest(path,token);
      files.push(...page.value.filter(file => file.file && /^lehrzeit-sync-[0-9a-f-]{36}\.json$/.test(file.name)));
      path = page['@odata.nextLink'];
    }
    const result = new Map();
    for (let i=0;i<files.length;i+=6) {
      const group = files.slice(i,i+6);
      const batches = await Promise.all(group.map(file => download(file,rootPath,token)));
      group.forEach((file,index) => result.set(file.name,batches[index]));
    }
    return result;
  }
  async function performSync() {
    const clientId = config?.clientId;
    const activeConfig = () => Boolean(clientId && read(localStorage,adapter.config)?.clientId === clientId);
    if (!activeConfig()) return;
    const token = await authToken();
    const root = await graphRequest('me/drive/special/approot?$select=id,parentReference',token);
    if (typeof root.id !== 'string' || !root.id) throw new Error('Der OneDrive-App-Ordner ist nicht verfügbar.');
    const rootPath = 'me/drive/';
    const folderKey = root.id;
    const saved = read(localStorage,adapter.meta);
    if (saved && saved.folder !== folderKey) throw new Error('Auf diesem Gerät war ein anderes OneDrive verbunden. Trenne es zuerst in den Einstellungen.');
    const remote = await readBatches(rootPath,root.id,token);
    const current = snapshot(adapter.load());
    const remoteData = adapter.normalize(materialize(remote));
    if (!adapter.validate(remoteData)) throw new Error('Die OneDrive-Daten sind ungültig. Der lokale Stand bleibt erhalten.');
    if (saved?.known?.some(name => !remote.has(name))) {
      throw new Error('Im OneDrive-Ordner fehlen Synchronisierungsdateien. Prüfe den OneDrive-Papierkorb.');
    }
    const old = saved ?? {folder:folderKey,base:{},clock:0};
    const base = old.pending?.snapshot ?? old.base;
    const localChanges = changes(base,current);
    if (!saved) {
      const initial = apply({},localChanges);
      const initialCollision = changes({},remoteData).some(op => {
        const own = initial[op.name].find(item => collections[op.name](item) === op.id);
        return own !== undefined && !equal(own,op.value);
      });
      if (initialCollision && !confirm('Einige Einträge unterscheiden sich. Beim ersten Verbinden haben für diese Einträge die lokalen Fassungen Vorrang. Fortfahren?')) {
        paused = true;
        status('Synchronisierung pausiert. Starte sie über „Jetzt synchronisieren“.');
        return;
      }
    }
    const clock = Math.max(old.clock,old.pending?.batch.clock ?? 0,0,...[...remote.values()].map(batch => batch.clock));
    const outgoing = [];
    if (old.pending) outgoing.push(old.pending);
    if (localChanges.length) outgoing.push({
      name:prefix+crypto.randomUUID()+'.json',
      batch:{version:1,clock:clock+1,changes:localChanges},snapshot:current
    });
    const prospective = new Map([...remote,...outgoing.map(item => [item.name,item.batch])]);
    if (!adapter.validate(adapter.normalize(materialize(prospective)))) {
      throw new Error('Änderungen konnten nicht zusammengeführt werden. Der lokale Stand bleibt erhalten.');
    }
    const path = rootPath+'items/'+encodeURIComponent(root.id);
    for (const item of outgoing) {
      if (!activeConfig()) return;
      const known = remote.get(item.name);
      if (known && !equal(known,item.batch)) {
        throw new Error('Eine OneDrive-Datei konnte nicht eindeutig zugeordnet werden.');
      }
      store(localStorage,adapter.meta,{...old,pending:item});
      if (!known) {
        await graphRequest(path+':/'+item.name+':/content',token,{method:'PUT',
          headers:{'Content-Type':'application/json'},body:JSON.stringify(item.batch)});
      }
      if (!activeConfig()) return;
      remote.set(item.name,item.batch);
      old.base = item.snapshot;
      old.clock = Math.max(old.clock,item.batch.clock);
      delete old.pending;
      store(localStorage,adapter.meta,old);
    }
    if (!activeConfig()) return;
    const merged = adapter.normalize(materialize(remote));
    if (!adapter.validate(merged)) throw new Error('Zusammengeführte OneDrive-Daten sind ungültig. Der lokale Stand bleibt erhalten.');
    const latest = snapshot(adapter.load());
    const late = changes(current,latest);
    const local = adapter.normalize(apply(merged,late));
    if (!adapter.validate(local)) throw new Error('Änderungen konnten nicht zusammengeführt werden. Der lokale Stand bleibt erhalten.');
    if (!equal(latest,local)) adapter.commit(local);
    const finalClock = Math.max(0,...[...remote.values()].map(batch => batch.clock));
    store(localStorage,adapter.meta,{folder:folderKey,base:merged,clock:finalClock,known:[...remote.keys()]});
    if (late.length) schedule();
    status('Synchronisiert · '+new Date().toLocaleTimeString('de-DE',{hour:'2-digit',minute:'2-digit'}));
  }
  async function sync(manual = false) {
    if (!config || pending || (!manual && (document.hidden || paused))) return;
    if (manual) paused = false;
    if (read(localStorage,adapter.config)?.clientId !== config.clientId) return;
    if (!navigator.onLine) { status('Offline · Änderungen bleiben lokal'); return; }
    pending = true;
    status('OneDrive wird synchronisiert …');
    try {
      if (navigator.locks) await navigator.locks.request(adapter.meta,performSync);
      else await performSync();
    } catch (error) {
      status(error instanceof TypeError ? 'OneDrive ist gerade nicht erreichbar. Änderungen bleiben lokal.' : error.message);
    } finally { pending = false; }
  }
  function schedule() {
    if (!config) return;
    clearTimeout(queued);
    queued = setTimeout(() => sync(),900);
  }
  async function init(options) {
    adapter = options;
    try {
      config = read(localStorage,adapter.config);
      if (!isClientId(config?.clientId)) config = null;
      const secret = read(sessionStorage,adapter.login);
      const params = new URLSearchParams(location.hash.slice(1));
      if (params.has('code') || params.has('error')) {
        history.replaceState(history.state,'',location.pathname+location.search);
        store(sessionStorage,adapter.login,null);
        if (!secret || Date.now()-secret.created > 900000 || params.get('state') !== secret.state || !params.has('code')) {
          throw new Error('Die Microsoft-Anmeldung wurde abgebrochen oder ist abgelaufen.');
        }
        const next = await tokenRequest(secret.clientId,{grant_type:'authorization_code',code:params.get('code'),
          redirect_uri:secret.redirect,code_verifier:secret.verifier});
        if (config && config.clientId !== secret.clientId) throw new Error('Trenne zuerst die bisherige OneDrive-Verbindung.');
        config = {clientId:secret.clientId};
        store(localStorage,adapter.config,config);
        store(sessionStorage,adapter.tokens,next);
        access = next;
      }
      if (config) sync();
    } catch (error) { status(error.message); }
    window.addEventListener('online',schedule);
    window.addEventListener('storage',event => {
      if (event.key === adapter.config && !event.newValue) {
        config = null;
        access = null;
        store(sessionStorage,adapter.tokens,null);
        documents.clear();
        status('Nur lokal');
      }
    });
    document.addEventListener('visibilitychange',() => { if (!document.hidden) schedule(); });
    setInterval(() => sync(),60000);
  }
  return {init,sync,schedule,signIn,unbind,isClientId,redirectUri,
    configured:() => config?.clientId ?? '',status:() => lastStatus,busy:() => pending};
})();
