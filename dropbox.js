'use strict';

const dropboxSync = (() => {
  const api = 'https://api.dropboxapi.com/2/';
  const content = 'https://content.dropboxapi.com/2/';
  const scope = 'account_info.read files.metadata.read files.content.read files.content.write';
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
    return typeof value === 'string' && /^[a-z0-9]{10,64}$/i.test(value);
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
    if (!isClientId(clientId)) throw new Error('Gib den Dropbox-App-Key ein.');
    const state = crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(48));
    const base64url = array => btoa(String.fromCharCode(...array)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const verifier = base64url(bytes);
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    const redirect = redirectUri();
    store(sessionStorage,adapter.login,{state,verifier,clientId,redirect,created:Date.now()});
    location.assign('https://www.dropbox.com/oauth2/authorize?'+new URLSearchParams({
      client_id:clientId, response_type:'code', token_access_type:'offline', redirect_uri:redirect,
      scope,state,code_challenge:challenge,code_challenge_method:'S256'
    }));
  }
  async function tokenRequest(clientId, fields, priorRefresh) {
    const response = await fetch('https://api.dropboxapi.com/oauth2/token',{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',
      body:new URLSearchParams({client_id:clientId,...fields})});
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) throw new Error('Dropbox ist vorübergehend nicht erreichbar.');
      throw new Error('Dropbox-Anmeldung fehlgeschlagen. Melde dich erneut an und prüfe App-Key und Umleitungsadresse.');
    }
    const value = await response.json();
    if (typeof value.access_token !== 'string' || !Number.isFinite(Number(value.expires_in))) {
      throw new Error('Dropbox hat keine gültige Anmeldung geliefert.');
    }
    return {token:value.access_token,refresh:value.refresh_token ?? priorRefresh,
      expires:Date.now()+Number(value.expires_in)*1000,clientId};
  }
  async function authToken() {
    access ??= read(sessionStorage,adapter.tokens);
    if (!access || access.clientId !== config.clientId) throw new Error('Melde dich für Dropbox erneut an.');
    if (access.expires > Date.now()+60000) return access.token;
    if (!access.refresh) throw new Error('Melde dich für Dropbox erneut an.');
    access = await tokenRequest(config.clientId,{grant_type:'refresh_token',refresh_token:access.refresh},access.refresh);
    store(sessionStorage,adapter.tokens,access);
    return access.token;
  }
  async function request(base,path,token,{json,arg,body} = {}) {
    const headers = {Authorization:'Bearer '+token};
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    if (arg) headers['Dropbox-API-Arg'] = JSON.stringify(arg);
    if (base === content && body !== undefined) headers['Content-Type'] = 'application/octet-stream';
    const response = await fetch(base+path,{method:'POST',headers,body,
      credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
    if (response.status === 401) { access = null; store(sessionStorage,adapter.tokens,null); }
    if (!response.ok) throw new Error(
      response.status === 401 ? 'Melde dich für Dropbox erneut an.' :
      response.status === 403 ? 'Dropbox-Zugriff verweigert. Prüfe die App-Berechtigungen.' :
      'Dropbox konnte die Anfrage nicht abschließen ('+response.status+').');
    return response.json();
  }
  async function download(file,token) {
    const cached = documents.get(file.id);
    if (cached && cached.rev === file.rev) return cached.batch;
    const batch = await request(content,'files/download',token,{arg:{path:file.id}});
    if (!validBatch(batch)) throw new Error('Eine Dropbox-Synchronisierungsdatei ist ungültig. Der lokale Stand bleibt erhalten.');
    documents.set(file.id,{rev:file.rev,batch});
    return batch;
  }
  async function readBatches(token) {
    const files = [];
    let page = await request(api,'files/list_folder',token,{json:{path:''}});
    while (true) {
      files.push(...page.entries.filter(file => file['.tag'] === 'file' && /^lehrzeit-sync-[0-9a-f-]{36}\.json$/.test(file.name)));
      if (!page.has_more) break;
      page = await request(api,'files/list_folder/continue',token,{json:{cursor:page.cursor}});
    }
    const result = new Map();
    for (let i=0;i<files.length;i+=6) {
      const group = files.slice(i,i+6);
      const batches = await Promise.all(group.map(file => download(file,token)));
      group.forEach((file,index) => result.set(file.name,batches[index]));
    }
    return result;
  }
  async function performSync() {
    const clientId = config?.clientId;
    const activeConfig = () => Boolean(clientId && read(localStorage,adapter.config)?.clientId === clientId);
    if (!activeConfig()) return;
    const token = await authToken();
    const account = await request(api,'users/get_current_account',token);
    if (typeof account.account_id !== 'string' || !account.account_id) throw new Error('Das Dropbox-Konto konnte nicht geprüft werden.');
    const folderKey = clientId+'|'+account.account_id;
    const saved = read(localStorage,adapter.meta);
    if (saved && saved.folder !== folderKey) throw new Error('Auf diesem Gerät war ein anderes Dropbox-Konto verbunden. Trenne es zuerst in den Einstellungen.');
    const remote = await readBatches(token);
    const current = snapshot(adapter.load());
    const remoteData = adapter.normalize(materialize(remote));
    if (!adapter.validate(remoteData)) throw new Error('Die Dropbox-Daten sind ungültig. Der lokale Stand bleibt erhalten.');
    if (saved?.known?.some(name => !remote.has(name))) {
      throw new Error('Im Dropbox-Ordner fehlen Synchronisierungsdateien. Prüfe den Verzeichnis „Gelöschte Dateien“ in Dropbox.');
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
    for (const item of outgoing) {
      if (!activeConfig()) return;
      const known = remote.get(item.name);
      if (known && !equal(known,item.batch)) {
        throw new Error('Eine Dropbox-Datei konnte nicht eindeutig zugeordnet werden.');
      }
      store(localStorage,adapter.meta,{...old,pending:item});
      if (!known) {
        await request(content,'files/upload',token,{arg:{
          path:'/'+item.name,mode:'add',autorename:false,strict_conflict:true
        },body:JSON.stringify(item.batch)});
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
    if (!adapter.validate(merged)) throw new Error('Zusammengeführte Dropbox-Daten sind ungültig. Der lokale Stand bleibt erhalten.');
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
    status('Dropbox wird synchronisiert …');
    try {
      if (navigator.locks) await navigator.locks.request(adapter.meta,performSync);
      else await performSync();
    } catch (error) {
      status(error instanceof TypeError ? 'Dropbox ist gerade nicht erreichbar. Änderungen bleiben lokal.' : error.message);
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
      const params = new URLSearchParams(location.search);
      if ((params.has('code') || params.has('error')) && (params.has('state') || secret)) {
        history.replaceState(history.state,'',location.pathname+location.hash);
        store(sessionStorage,adapter.login,null);
        if (!secret || Date.now()-secret.created > 900000 || params.get('state') !== secret.state || !params.has('code')) {
          throw new Error('Die Dropbox-Anmeldung wurde abgebrochen oder ist abgelaufen.');
        }
        const next = await tokenRequest(secret.clientId,{grant_type:'authorization_code',code:params.get('code'),
          redirect_uri:secret.redirect,code_verifier:secret.verifier});
        if (config && config.clientId !== secret.clientId) throw new Error('Trenne zuerst die bisherige Dropbox-Verbindung.');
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
