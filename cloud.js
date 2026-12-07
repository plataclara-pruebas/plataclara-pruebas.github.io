/* Plata Clara - cuenta y sincronización en la nube (Supabase).
   Si config.js está vacío, esto no hace nada y la app funciona igual que antes (solo local). */
(function () {
  'use strict';
  var C = window.PC_CONFIG || {};
  if (!C.SUPABASE_URL || !C.SUPABASE_ANON_KEY) return;
  window.__pcCloud = true;   // el respaldo de 10 s de index.html ya no debe desbloquear: aqui se decide

  var SYNC_KEY = ((window.PC_CONFIG && window.PC_CONFIG.PREFIX) || '') + 'plataclara.sync', consentOK = false, consentSeq = 0;
  var sb = null, user = null, pushTimer = null, pushing = false, pending = false, status = 'idle', applying = false;
  var successTimer = null, successVisible = false;
  var recovering = /(?:^|&)type=recovery(?:&|$)/.test(location.hash.slice(1)), recoveryShown = false;
  var btn = document.getElementById('b-account');
  if (btn) btn.hidden = false;

  var root = document.documentElement;
  function lock() { root.classList.add('pc-lock'); }
  function unlock() { if (!root.classList.contains('pc-lock')) return; root.classList.remove('pc-lock'); if (ov) close(); }
  function wipeLocal() {
    applying = true;
    try { window.__pc.apply(window.__pc.empty()); } finally { applying = false; }
    setMark({});
    if (model) remember(); legacyPending = false; mergeNotice = '';
  }
  function getMark() { try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || {}; } catch (e) { return {}; } }
  function setMark(o) { try { localStorage.setItem(SYNC_KEY, JSON.stringify(o)); } catch (e) {} }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function st() { return window.__pc && window.__pc.get(); }
  var model = window.PCSyncModel, snapshot = model.copy(st()), legacyPending = !!(getMark().legacyReview || (getMark().dirty && !st()._sync));
  if (legacyPending) { var oldMark = getMark(); oldMark.legacyReview = true; setMark(oldMark); }
  var actorKey = SYNC_KEY + '.device', actor;
  try { actor = localStorage.getItem(actorKey); if (!actor) { actor = crypto.randomUUID(); localStorage.setItem(actorKey, actor); } }
  catch (e) { actor = Math.random().toString(36).slice(2); }
  function remember() { snapshot = model.copy(st()); }
  var trackFailed = false;
  window.__pcTrack = function (data) {
    if (applying) return;
    try {
      var tracked = model.track(snapshot, data, getMark().at, actor, saveSeq + 1);
      data._sync = tracked._sync;
      ['moves', 'goals', 'debts', 'quicks', 'wallets', 'owed', 'xfers', 'recur'].forEach(function (k) { if (tracked[k]) data[k] = tracked[k]; });
      remember(); trackFailed = false;
    } catch (e) { trackFailed = true; setStatus('error'); } // el guardado local continúa aunque no pueda sincronizar
  };
  /* ---------- version de la nube: fecha + codigo de escritura. Dos escrituras con la misma fecha ya no se confunden. ---------- */
  function newRev() { try { return crypto.randomUUID(); } catch (e) { return Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); } }
  function rowRev(row) { return (row && row.data && row.data._sync && row.data._sync.rev) || ''; }
  function whereRev(q, mark) { return mark.rev ? q.eq('data->_sync->>rev', mark.rev) : q.is('data->_sync->>rev', null); }
  function canon(x) { return Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.keys(x).sort().reduce(function (o, k) { o[k] = canon(x[k]); return o; }, {}) : x; }
  function sameDoc(a, b, meta) {
    var f = function (d) {
      var c = model.copy(d || {}); if (!meta) delete c._sync; else if (c._sync) delete c._sync.rev;
      Object.keys(c).forEach(function (k) {
        if (!Array.isArray(c[k]) || !c[k][0] || !c[k][0].id) return;
        if (!meta) c[k].forEach(function (x) { delete x.u; });
        c[k].sort(function (p, q) { return p.id < q.id ? -1 : p.id > q.id ? 1 : 0; });
      });
      return JSON.stringify(canon(c));
    };
    return f(a) === f(b);
  }
  function anyData(d) { return !!d && !d.demo && ['moves', 'goals', 'debts', 'quicks', 'wallets', 'owed', 'xfers', 'recur'].some(function (k) { return d[k] && d[k].length; }); }

  /* ---------- servidor en mantenimiento (instancia cerrada) ---------- */
  var closed = false, closedTimer = null;
  function isClosed(e) { return !!e && /instancia_cerrada/.test(String(e.message || '')); }
  function waitClosed() { clearTimeout(closedTimer); closedTimer = setTimeout(retryClosed, 60000 + Math.floor(Math.random() * 60000)); }
  function enterClosed(silent) {
    closed = true; consentOK = false; clearTimeout(pushTimer); pushTimer = null; waitClosed();
    if (silent) { setStatus('maint'); return; }
    if (user && getMark().uid === user.id) { firstDone = true; setStatus('maint'); unlockReady(); return; }   // dispositivo conocido: se usa en local, como sin internet
    setStatus('maint'); lock();
    show('<h2>Estamos en mantenimiento</h2><p>Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.</p><button class="pc-b" data-r>Reintentar</button><button class="pc-l" data-o>Cerrar sesión</button><div class="pc-m" role="status"></div>', function (o) {
      o.querySelector('[data-r]').onclick = function () { entering = null; enter(); };
      o.querySelector('[data-o]').onclick = safeSignOut;
    }, true);
  }
  function retryClosed() {
    clearTimeout(closedTimer); closedTimer = null;
    if (!user || !closed) return Promise.resolve();
    return checkConsent(true).then(function (ok) {
      if (ok) { paint(); syncPush(); return reconcile(); }
      if (user && !closed) { entering = null; return enter(); }
      if (user && !closedTimer) waitClosed();
    });
  }
  // Una lectura vacia puede ser el cierre (RLS), no una cuenta sin datos: confirmar con el servidor y releer.
  function readRow(uid) {
    var sel = function () { return sb.from('user_data').select('data,updated_at').eq('user_id', uid).maybeSingle(); };
    return sel().then(function (x) {
      if (x.error || x.data) return x;
      return sb.rpc('pc_access_status').then(function (a) {
        if (a.error) return { error: a.error };
        return sel().then(function (y) {
          if (y.error || y.data) return y;
          return sb.rpc('pc_access_status').then(function (b) { return b.error ? { error: b.error } : y; });
        });
      });
    });
  }
  function syncError(e) {   // error de nube: distinguir mantenimiento de un fallo comun
    if (isClosed(e)) { enterClosed(true); return Promise.resolve('error'); }
    setStatus('error');
    if (e && e.code === '42501' && user) return checkConsent(true).then(function () { return 'error'; });
    return Promise.resolve('error');
  }

  /* ---------- salir sin dejar datos accesibles ni perder pendientes sin avisar ---------- */
  function endSession() { return Promise.resolve(sb.auth.signOut()).then(function (x) { return x && x.error ? sb.auth.signOut({ scope: 'local' }) : x; }).catch(function (e) { return { error: e }; }); }
  function outFailed() { msg('No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.', 'e'); }
  function leaveReason() {
    if (closed) return 'Estamos en mantenimiento y no podemos comprobar tu cuenta.';
    if (navigator.onLine === false) return 'No hay conexión a internet.';
    if (!consentOK) return 'Todavía no se pudo verificar el acceso a tu cuenta.';
    if (status === 'error' || trackFailed) return 'No se pudo sincronizar con tu cuenta.';
    return 'Todavía hay cambios subiendo a tu cuenta.';
  }
  function leaveSheet() {   // no se guarda ninguna copia: o se sigue esperando, o la persona confirma que se descarta
    var uid0 = user && user.id, gate = root.classList.contains('pc-lock'), m = getMark(), n = m.count || (m.dirty ? 1 : 0);
    show('<h2>No cerramos tu sesión</h2><p>' + leaveReason() + '</p><p>' + (n ? 'Cambios sin subir: ' + n + '. ' : '') + 'Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.</p><button class="pc-b" data-stay>Seguir esperando</button><button class="pc-l" data-drop>Cerrar sesión y descartar los cambios</button><div class="pc-m" role="status"></div>', function (o) {
      o.querySelector('[data-stay]').onclick = function () {
        close(); if (!sameUser(uid0)) return;
        if (gate) { entering = null; enter(); return; }
        syncPush(); if (closed) retryClosed(); else if (cloudAllowed()) reconcile(); else paint();   // sigue intentando subir
      };
      o.querySelector('[data-drop]').onclick = function () {
        if (!sameUser(uid0) || !confirm(tr('Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?')) || !sameUser(uid0)) return;
        clearTimeout(pushTimer); pushTimer = null;
        endSession().then(function (x) { if (x && x.error) return outFailed(); if (getMark().uid === uid0) wipeLocal(); });
      };
    }, gate);
  }
  function safeSignOut() {   // salida desde pantallas de bloqueo
    var m = getMark(), mine = !!(user && m.uid === user.id);
    if (mine && (m.dirty !== false || anyData(st()))) { leaveSheet(); return; }
    var seq = saveSeq;
    endSession().then(function (x) { if (x && x.error) return outFailed(); if (saveSeq === seq && (mine || (!m.uid && !anyData(st())))) wipeLocal(); });   // datos de otra cuenta: conservar con su marca
  }

  /* ---------- copia descargada a peticion de la persona, e importacion que fusiona ---------- */
  function downloadCopy(data, at) {
    var l = document.createElement('a'), doc = { app: 'plata-clara', version: 2, exported: new Date().toISOString().slice(0, 10), data: data, copia: { v: 1, uid: user.id, at: at || '' } };
    l.href = URL.createObjectURL(new Blob([JSON.stringify(doc)], { type: 'application/json' })); l.download = 'plata-clara-copia-' + doc.exported + '.json';
    document.body.appendChild(l); l.click(); setTimeout(function () { URL.revokeObjectURL(l.href); l.remove(); }, 1500);
  }
  // true: copia atendida aqui. false: sin historial; la app ofrece su restauracion normal (reemplaza, con confirmacion).
  window.__pcImport = function (raw, clean) {
    var say = function (t) { show('<h2>Importar copia</h2><p>' + t + '</p><button class="pc-b" data-x>Cerrar</button>', function (o) { o.querySelector('[data-x]').onclick = close; }); return true; };
    if (!user || getMark().uid !== user.id || !cloudAllowed()) return say('Conéctate y espera a que termine la sincronización antes de importar esta copia.');
    var uid0 = user.id;
    if (raw.copia.uid !== uid0) return say('Esta copia es de otra cuenta. No se importó nada.');
    if (!raw.data || !raw.data._sync || !st()._sync || legacyPending) return false;
    if (!confirm(tr('¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.'))) return true;
    Promise.resolve(reconcile()).then(function () {
      if (!user || user.id !== uid0 || status === 'conflict') return;
      if (status !== 'ok' || getMark().uid !== uid0) return say('Conéctate y espera a que termine la sincronización antes de importar esta copia.');
      var out, at = getMark().at;
      try { out = model.adopt(st(), clean, raw.data._sync, at); } catch (e) { return say('La copia no es válida. No se importó nada.'); }
      if (sameDoc(out, model.normalize(st(), at), true)) return say('Esta copia ya estaba incluida en tu cuenta.');
      applying = true; try { window.__pc.apply(out); } finally { applying = false; }
      remember(); saveSeq++; markDirty();
      return pushNow().then(function (x) { if (x !== 'conflict') say(x === 'ok' ? 'Copia juntada con tu cuenta.' : 'La copia se juntó en este dispositivo y se subirá después.'); });
    });
    return true;
  };
  function hasUserData(d) { return !!(d && !d.demo && ((d.moves && d.moves.length) || (d.goals && d.goals.length) || (d.debts && d.debts.length))); }

  /* ---------- carga de la librería ---------- */
  function loadLib() {
    return new Promise(function (ok, fail) {
      if (window.supabase) return ok();
      var s = document.createElement('script');
      s.src = 'vendor/supabase-js-2.45.4.umd.js';   // autoalojado (MIT): sin terceros en el arranque
      // SRI: sha384 del archivo oficial 2.45.4 (idéntico al del paquete npm). Si cambias la versión, recalcula el hash y el nombre del archivo.
      s.integrity = 'sha384-0w2KAL2YHP6wKOkUDzkCDGgVvfmHnj02DHeQ6XcHOgTfFsGyonKOpShMH1x6nk9o';
      s.crossOrigin = 'anonymous';
      s.onload = ok; s.onerror = function () { fail(new Error('lib')); };
      document.head.appendChild(s);
    });
  }
  function client() {
    if (sb) return Promise.resolve(sb);
    return loadLib().then(function () {
      sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
      sb.auth.onAuthStateChange(function (ev, session) {
        var prev = user && user.id;
        user = session ? session.user : null;
        if ((user && user.id) !== prev) { consentOK = false; consentSeq++; }
        if (ev === 'PASSWORD_RECOVERY') recovering = true;
        if (recovering && user) { setTimeout(passwordRecoverySheet, 0); return; }
        if (!user) { consentOK = false; window.PCPlan = null; window.PCAdmin = false; window.dispatchEvent(new Event('pcplan')); try { window.__pc.hReset(); } catch (e) {} }
        if (!user) { enterUid = null; entering = null; firstDone = false; closed = false; clearTimeout(closedTimer); closedTimer = null; }
        if (!user && ev === 'SIGNED_OUT') { lock(); accessSheet(); }
        paint();
        if (user && user.id !== prev && ev !== 'TOKEN_REFRESHED') { enter().then(function (ok) { if (ok) { syncPush(); setTimeout(offerPushOnce, 3000); setTimeout(offerInstallOnce, 4500); } }); }
      });
      return sb;
    });
  }

  /* ---------- sincronización ---------- */
  function setStatus(s, quiet) {
    clearTimeout(successTimer); successTimer = null;
    status = s; successVisible = s === 'ok' && !quiet; paint();
    if (s === 'ok' && !getMark().dirty) successTimer = setTimeout(function () {
      if (status === 'ok' && !getMark().dirty) { successVisible = false; mergeNotice = ''; paint(); }
    }, mergeNotice ? 8000 : 3000);
  }

  /* Fase A (2026-11): la marca guarda también "dirty" = hay cambios de este dispositivo sin subir (sobrevive a recargar).
     La subida es condicional: solo reemplaza la nube si sigue en la versión que este dispositivo conoce (updated_at = marca). */
  function tms(s) { var n = Date.parse(s || ''); return isNaN(n) ? 0 : n; }
  function markDirty() { var m = getMark(); if ((user && m.uid === user.id) || (!user && m.uid)) { m.dirty = true; m.count = (m.count || 0) + 1; setMark(m); } }
  var inflight = null, saveSeq = 0;   // saveSeq: guardados locales; si cambia durante una subida, sigue habiendo pendientes
  // Devuelve una promesa con 'ok' | 'error' | 'conflict'. force=true: reemplaza la nube (solo cuando la persona lo eligió o no hay versión previa).
  function pushNow(force, attempt) {
    attempt = attempt || 0;
    if (!user || !sb) return Promise.resolve('error');
    if (navigator.onLine === false || !consentOK) return Promise.resolve('wait');
    // Datos locales de otra cuenta o aún sin decidir: solo reconcile()/decisión explícita (force) pueden subir. Evita escribir datos de A en B.
    if (!force && getMark().uid !== user.id) { pending = false; clearTimeout(pushTimer); pushTimer = null; return Promise.resolve('wait'); }
    if (trackFailed) { setStatus('error'); return Promise.resolve('error'); }
    if (pushing) { pending = true; return inflight || Promise.resolve('ok'); }
    clearTimeout(pushTimer); pushTimer = null;
    var uid = user.id, mark = getMark(), now = new Date(Math.max(Date.now(), tms(mark.at) + 1)).toISOString(), mySeq = saveSeq, body, rev = newRev();
    try { body = { data: model.normalize(st(), mark.at), updated_at: now }; body.data._sync.rev = rev; }
    catch (e) { setStatus('error'); return Promise.resolve('error'); }
    pushing = true; setStatus('saving');
    var cond = !force && mark.uid === user.id && mark.at;
    var q = force === 'create'
      ? sb.from('user_data').insert({ user_id: user.id, data: body.data, updated_at: now }).select('updated_at')
      : cond
      ? whereRev(sb.from('user_data').update(body).eq('user_id', user.id).eq('updated_at', mark.at), mark).select('updated_at')
      : sb.from('user_data').upsert({ user_id: user.id, data: body.data, updated_at: now }).select('updated_at');
    inflight = q.then(function (r) {
      pushing = false; inflight = null;
      if (!user || user.id !== uid) return 'error';
      if (r.error && !(force === 'create' && r.error.code === '23505')) return syncError(r.error);
      if (!r.data || !r.data.length) {                         // la nube cambió desde nuestra versión (u otra fila): no pisar
        return readRow(user.id).then(function (r2) {
          if (!user || user.id !== uid) return 'error';          // la sesión cambió durante la relectura
          if (r2.error) return syncError(r2.error);
          if (!r2.data) return pushNow('create');              // INSERT evita pisar una primera subida concurrente
          if (attempt >= 4) { setStatus('error'); return 'error'; }
          return mergeRemote(r2.data, attempt + 1);
        }, function () { setStatus('error'); return 'error'; });
      }
      var newer = pending || saveSeq !== mySeq;
      setMark({ uid: user.id, at: r.data[0].updated_at, rev: rev, dirty: newer, count: newer ? getMark().count || 1 : 0 });
      legacyPending = false;
      setStatus('ok');
      if (newer) { pending = false; schedulePush(); }
      return 'ok';
    }, function () { pushing = false; inflight = null; setStatus('error'); return 'error'; });
    return inflight;
  }
  function schedulePush() { clearTimeout(pushTimer); if (closed) { pushTimer = null; setStatus('maint'); return; } setStatus(navigator.onLine === false ? 'offline' : 'saving'); pushTimer = setTimeout(function () { pushTimer = null; pushNow(); }, 1500); }

  /* La app llama a esto cada vez que guarda. */
  window.__pcPush = function () { if (!applying && (user || getMark().uid)) { saveSeq++; markDirty(); if (trackFailed) setStatus('error'); else if (user && getMark().uid === user.id) schedulePush(); else if (!user) setStatus('offline'); } };

  function applyRemote(row) {
    applying = true;
    try { window.__pc.apply(model.normalize(row.data, row.updated_at)); } finally { applying = false; }
    remember(); legacyPending = false; trackFailed = false;
    setMark({ uid: user.id, at: row.updated_at, rev: rowRev(row), dirty: false, count: 0 });
    setStatus('ok');
  }

  var mergeNotice = '';
  function cleanChange(row, mark) {
    var local = st(), merged;
    if (legacyPending || !row.data._sync || !local._sync) {
      if (!anyData(local) || sameDoc(local, row.data)) return applyRemote(row);
      conflictSheet(row); return 'conflict';
    }
    try { merged = model.merge(local, row.data, mark.at, row.updated_at).data; }
    catch (e) { if (e.code === 'UNVERSIONED') { conflictSheet(row); return 'conflict'; } setStatus('error'); return 'error'; }
    return sameDoc(merged, model.normalize(row.data, row.updated_at), true) ? applyRemote(row) : mergeRemote(row, 0);
  }
  function mergeRemote(row, attempt) {
    if (legacyPending || !row.data._sync) { conflictSheet(row); return Promise.resolve('conflict'); }
    try {
      var mark = getMark(), result = model.merge(st(), row.data, mark.at, row.updated_at);
      applying = true;
      try { window.__pc.apply(result.data); } finally { applying = false; }
      remember();
      setMark({ uid: user.id, at: row.updated_at, rev: rowRev(row), dirty: true, count: mark.count || 1 });
      mergeNotice = result.conflicts ? 'Se juntaron los cambios. Para elementos editados en ambos dispositivos se conservó la edición más reciente.' : 'Se juntaron los cambios de tus dispositivos.';
      return pushNow(false, attempt);
    } catch (e) { if (e.code === 'UNVERSIONED') { conflictSheet(row); return Promise.resolve('conflict'); } setStatus('error'); return Promise.resolve('error'); }
  }

  function cloudAllowed() { return !!(sb && user && consentOK && navigator.onLine !== false); }
  window.PCSb = function () { return cloudAllowed() ? sb : null; };
  window.PCRpc = function (n, a) { return cloudAllowed() ? sb.rpc(n, a) : Promise.reject(new Error('Falta verificar el acceso con conexión.')); };
  function loadPlan() {
    if (!sb || !user) return;
    sb.rpc('is_admin').then(function (r) { window.PCAdmin = r.data === true; window.dispatchEvent(new Event('pcplan')); }, function () {});
  }
  var reconciling = null;
  function reconcile() {
    if (reconciling) return reconciling;   // una sola lectura en curso (arranque, volver a la app y reconexion coinciden)
    if (!cloudAllowed()) return Promise.resolve();
    loadPlan();
    if (!user || pushing) return inflight || Promise.resolve();
    var readAt = getMark().at, readUid = user.id;
    setStatus('saving');
    reconciling = readRow(user.id).then(function (r) {
      if (r.error) return syncError(r.error);
      var row = r.data, mark = getMark(), local = st();
      if (!user || user.id !== readUid || mark.at !== readAt) return;
      if (mark.uid && mark.uid !== user.id) return foreignData(row, mark);   // datos de otra cuenta: no mezclar
      if (!row) { return pushNow('create'); }                  // primera vez en la nube: insertar sin sobrescribir
      if (mark.uid === user.id) {                              // este dispositivo ya se había sincronizado antes
        if (row.updated_at !== mark.at || rowRev(row) !== (mark.rev || '')) {                     // cualquier versión distinta, incluso con reloj atrasado
          if (mark.dirty) return mergeRemote(row, 0);
          return cleanChange(row, mark);
        }
        if (mark.dirty === false) { setStatus('ok', true); return; } // al día y sin pendientes: nada que subir ni anunciar
        return pushNow();                                      // pendientes (o marca antigua sin "dirty"): subida condicional
      }
      if (!hasUserData(local)) return applyRemote(row);        // dispositivo sin datos propios: bajar la nube
      setStatus('ok'); chooseSheet(row);                       // ambos tienen datos: que decida la persona
    }, function () { setStatus('error'); }).then(function () { reconciling = null; firstReady(); try { window.__pc.maybeTour(); } catch (e) {} try { window.__pc.hInit(); } catch (e) {} });
    return reconciling;
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && user && closed) retryClosed();
    else if (!document.hidden && user && !pushing && !pushTimer) reconcile();   // pushTimer vuelve a null tras cada subida
    else if (!document.hidden && !user && getMark().uid && navigator.onLine !== false) boot(true);
  });
  window.addEventListener('offline', function () { consentOK = false; consentSeq++; clearTimeout(pushTimer); pushTimer = null; setStatus('offline'); });
  window.addEventListener('online', function () {
    if (user) checkConsent().then(function (ok) { if (ok) { reconcile(); syncPush(); } });
    else if (getMark().uid) boot(true);
  });
  window.addEventListener('offline', function () { if (user || getMark().uid) setStatus('offline'); });

  /* ---------- avisos de cuotas (notificaciones push) ---------- */
  var VAPID = C.VAPID_PUBLIC_KEY || '';
  var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  var standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function b64ToU8(s) {
    var p = '='.repeat((4 - s.length % 4) % 4), b = (s + p).replace(/-/g, '+').replace(/_/g, '/'), r = atob(b), o = new Uint8Array(r.length);
    for (var i = 0; i < r.length; i++) o[i] = r.charCodeAt(i);
    return o;
  }
  function myTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Lima'; } catch (e) { return 'America/Lima'; } }
  function currentSub() {
    if (!pushSupported()) return Promise.resolve(null);
    return navigator.serviceWorker.getRegistration().then(function (reg) { return reg && reg.active ? reg.pushManager.getSubscription() : null; }).catch(function () { return null; });
  }
  function enablePush() {
    return enablePush0().then(function () { return refreshNotif(); });
  }
  function enablePush0() {
    if (!cloudAllowed()) return Promise.reject(new Error('Falta verificar el acceso con conexión.'));
    var uid = user.id;
    return Notification.requestPermission().then(function (p) {
      if (p !== 'granted') throw new Error('denied');
      return navigator.serviceWorker.ready;
    }).then(function (reg) {
      return reg.pushManager.getSubscription().then(function (s) {
        return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(VAPID) });
      });
    }).then(function (sub) {
      if (!cloudAllowed() || user.id !== uid) throw new Error('La sesión cambió.');
      var j = sub.toJSON();
      return sb.from('push_subscriptions').upsert({ user_id: user.id, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, tz: myTz() }, { onConflict: 'endpoint' });
    }).then(function (r) { if (r.error) throw r.error; });
  }
  function disablePush() {
    return disablePush0().then(function () { return refreshNotif(); }, function (e) { refreshNotif(); throw e; });
  }
  function disablePush0() {
    return currentSub().then(function (s) {
      if (!s) return;
      return sb.from('push_subscriptions').delete().eq('endpoint', s.endpoint).then(function () { return s.unsubscribe(); });
    });
  }
  /* Si viajas o cambias de zona horaria, el aviso de las 10:00 sigue la hora de tu dispositivo. */
  /* El usuario gestiona las notificaciones desde el telefono: la app solo refleja ese permiso en el servidor. */
  var syncing = false;
  function syncPush() {
    if (!cloudAllowed() || syncing || !VAPID || !pushSupported() || (isIOS && !standalone)) return Promise.resolve();
    syncing = true;
    var p = Notification.permission;
    var job = p === 'granted'
      ? enablePush0().then(function () { markPushAsked('activado-en-telefono'); })   // suscribe o actualiza (no muestra nada)
      : p === 'denied' ? disablePush0() : Promise.resolve();
    return job.catch(function () {}).then(function () { syncing = false; });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && user) syncPush(); });
  function refreshPushTz() {
    if (!cloudAllowed() || !VAPID || !pushSupported() || Notification.permission !== 'granted') return;
    var uid = user.id;
    currentSub().then(function (s) {
      if (!s || !cloudAllowed() || user.id !== uid) return;
      var j = s.toJSON();
      return sb.from('push_subscriptions').upsert({ user_id: user.id, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, tz: myTz() }, { onConflict: 'endpoint' });
    }).catch(function () {});
  }
  function testPush() {
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.showNotification('Plata Clara', { body: 'Así te avisaremos: “Mañana vence tu cuota”.', icon: 'notif-icon.png', badge: 'badge.png', vibrate: [250, 120, 250, 120, 500], tag: 'prueba', data: { url: './#deudas' } });
    });
  }


  /* ---------- permiso de notificaciones: UNA sola vez por dispositivo, al terminar el tutorial ---------- */
  // Se marca en este dispositivo (localStorage) ANTES de preguntar: acepte, rechace, bloquee o cierre, no se vuelve a pedir.
  var ASK_KEY = 'pc-avisos-preguntado';
  function pushAsked() { try { return !!localStorage.getItem(ASK_KEY); } catch (e) { return true; } }
  function markPushAsked(v) { try { localStorage.setItem(ASK_KEY, v + '|' + new Date().toISOString()); } catch (e) {} }
  function canAskPush() { return !!(VAPID && user && pushSupported() && !(isIOS && !standalone)); }
  function requestPushNow() {   // llamar solo desde un toque del usuario (iOS y Chrome lo exigen)
    return enablePush0().then(function () { markPushAsked('aceptado'); return true; }, function () { markPushAsked('no-aceptado'); return false; });
  }
  function askPushOnce() {      // fin del tutorial
    if (!canAskPush() || pushAsked()) return Promise.resolve(false);
    if (Notification.permission === 'granted') return requestPushNow();              // ya activadas en el telefono
    if (Notification.permission === 'denied') { markPushAsked('bloqueado'); return Promise.resolve(false); }  // no se insiste
    markPushAsked('preguntado');
    return requestPushNow();
  }
  window.__pcPushOnce = function () { var p = askPushOnce(); p.then(function () { setTimeout(offerInstallOnce, 1500); }); return p; };
  // Cuentas que terminaron el tutorial antes de este cambio: una sola hoja, una sola vez por dispositivo.
  function offerPushOnce() {
    if (ov || document.getElementById('coach') || !canAskPush() || pushAsked()) return;
    var S0 = window.__pc && window.__pc.get && window.__pc.get();
    if (!S0 || !S0.tour) return;
    if (Notification.permission !== 'default') { askPushOnce(); return; }
    markPushAsked('ofrecido');
    show('<h2>Notificaciones de Plata Clara</h2><p>Te recordamos anotar tus movimientos a las 8:00, 12:00, 16:00 y 20:00 (hora de Perú).</p>' +
      '<div class="pc-m" style="min-height:0">Luego podrás activarlas o desactivarlas desde los ajustes de tu teléfono.</div>' +
      '<button class="pc-b" data-ya>Permitir notificaciones</button><button class="pc-b alt" data-no>Ahora no</button>', function (o) {
        o.querySelector('[data-ya]').onclick = function () { close(); requestPushNow(); };
        o.querySelector('[data-no]').onclick = function () { markPushAsked('ahora-no'); close(); };
      });
  }
  /* ---------- instalar como app (acceso directo): una sola oferta automatica por dispositivo; siempre disponible en Tu cuenta ---------- */
  var INST_KEY = 'pc-instalar-ofrecido', instEvt = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); instEvt = e; });
  window.addEventListener('appinstalled', function () { instEvt = null; markInst('instalado'); });
  function instOffered() { try { return !!localStorage.getItem(INST_KEY); } catch (e) { return true; } }
  function markInst(v) { try { localStorage.setItem(INST_KEY, v + '|' + new Date().toISOString()); } catch (e) {} }
  function instKind() {
    var ua = navigator.userAgent || '';
    if (standalone) return 'ya';
    if (/FBAN|FBAV|FB_IAB|Instagram|musical_ly|Bytedance|TikTok|Line\/|Twitter|Snapchat|GSA\//i.test(ua)) return 'inapp';
    if (isIOS || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
      var m = ua.match(/OS (\d+)_(\d+)/), v = m ? +m[1] + m[2] / 100 : 99;
      if (/CriOS|FxiOS|EdgiOS/.test(ua)) return v >= 16.04 ? 'ios-otro' : 'ios-safari-req';
      return 'ios-safari';
    }
    if (instEvt) return 'prompt';
    if (/android/i.test(ua)) return 'android-menu';
    return 'pc';
  }
  var SHARE_ICO = '<svg width="16" height="18" viewBox="0 0 16 20" aria-hidden="true" style="vertical-align:-3px"><path d="M8 1v12M4 5l4-4 4 4M3 9H1.5v9.5h13V9H13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // Textos por idioma (los mismos 6 idiomas de la app). {S} = icono de Compartir.
  var IT = {
    es: { title: 'Ten Plata Clara en tu pantalla de inicio', why: 'Así la abres con un toque, como cualquier app.', whyIos: 'Así la abres con un toque, como cualquier app, y en iPhone es necesario para recibir notificaciones.',
      safari: ['Toca el botón <b>Compartir</b> {S} en la barra de Safari. Si no lo ves, toca primero <b>···</b>.', 'Baja y elige <b>Agregar a pantalla de inicio</b>.', 'Toca <b>Agregar</b>. Luego abre Plata Clara desde el nuevo ícono.'],
      otro: ['Toca el botón <b>Compartir</b> {S} junto a la barra de dirección (o en el menú <b>···</b>).', 'Elige <b>Agregar a pantalla de inicio</b>.', 'Toca <b>Agregar</b>. Si no aparece la opción, abre este enlace en <b>Safari</b> y repite los pasos.'],
      req: 'En tu versión de iPhone el acceso directo solo se crea desde <b>Safari</b>. Copia el enlace, ábrelo en Safari y elige Compartir → <b>Agregar a pantalla de inicio</b>.',
      inapp: 'Abriste el enlace dentro de otra app (Instagram, TikTok, Facebook…). Desde ahí no se puede crear el acceso directo.',
      inappSteps: ['Toca <b>···</b> y elige <b>Abrir en el navegador</b> (Safari en iPhone, Chrome en Android).', 'O copia el enlace y pégalo en el navegador.', 'Ahí busca <b>Agregar a pantalla de inicio</b>.'],
      amenu: ['Toca el menú <b>⋮</b> del navegador.', 'Elige <b>Instalar app</b> o <b>Agregar a pantalla principal</b>.', 'Confirma. Luego abre Plata Clara desde el nuevo ícono.'],
      prompt: 'Tendrás Plata Clara como una app más: se abre en pantalla completa y funciona sin internet.', pc: 'Abre este enlace en tu celular para tener Plata Clara como app en tu pantalla de inicio.',
      install: 'Instalar app', copy: 'Copiar enlace', copied: 'Enlace copiado. Pégalo en tu navegador.', copiedIos: 'Enlace copiado. Pégalo en Safari.', later: 'Ahora no', close: 'Cerrar', also: 'También lo encuentras luego en Tu cuenta.', account: 'Instalar en este dispositivo' },
    en: { title: 'Put Plata Clara on your Home Screen', why: 'Open it with one tap, like any other app.', whyIos: 'Open it with one tap, like any other app. On iPhone, this is also required to get notifications.',
      safari: ['Tap the <b>Share</b> button {S} in the Safari toolbar. If you don’t see it, tap <b>···</b> first.', 'Scroll down and choose <b>Add to Home Screen</b>.', 'Tap <b>Add</b>. Then open Plata Clara from the new icon.'],
      otro: ['Tap the <b>Share</b> button {S} next to the address bar (or in the <b>···</b> menu).', 'Choose <b>Add to Home Screen</b>.', 'Tap <b>Add</b>. If the option isn’t there, open this link in <b>Safari</b> and repeat the steps.'],
      req: 'On your iPhone version, shortcuts can only be added from <b>Safari</b>. Copy the link, open it in Safari and choose Share → <b>Add to Home Screen</b>.',
      inapp: 'You opened the link inside another app (Instagram, TikTok, Facebook…). You can’t add a shortcut from there.',
      inappSteps: ['Tap <b>···</b> and choose <b>Open in browser</b> (Safari on iPhone, Chrome on Android).', 'Or copy the link and paste it into your browser.', 'Then look for <b>Add to Home Screen</b>.'],
      amenu: ['Tap the browser menu <b>⋮</b>.', 'Choose <b>Install app</b> or <b>Add to Home screen</b>.', 'Confirm. Then open Plata Clara from the new icon.'],
      prompt: 'Plata Clara will work like any other app: it opens full screen and works offline.', pc: 'Open this link on your phone to add Plata Clara to your Home Screen.',
      install: 'Install app', copy: 'Copy link', copied: 'Link copied. Paste it into your browser.', copiedIos: 'Link copied. Paste it into Safari.', later: 'Not now', close: 'Close', also: 'You can also find this later in Your account.', account: 'Install on this device' },
    pt: { title: 'Tenha o Plata Clara na sua tela de início', why: 'Assim você abre com um toque, como qualquer app.', whyIos: 'Assim você abre com um toque, como qualquer app. No iPhone, isso também é necessário para receber notificações.',
      safari: ['Toque no botão <b>Compartilhar</b> {S} na barra do Safari. Se não aparecer, toque primeiro em <b>···</b>.', 'Role para baixo e escolha <b>Adicionar à Tela de Início</b>.', 'Toque em <b>Adicionar</b>. Depois abra o Plata Clara pelo novo ícone.'],
      otro: ['Toque no botão <b>Compartilhar</b> {S} ao lado da barra de endereço (ou no menu <b>···</b>).', 'Escolha <b>Adicionar à Tela de Início</b>.', 'Toque em <b>Adicionar</b>. Se a opção não aparecer, abra este link no <b>Safari</b> e repita os passos.'],
      req: 'Na sua versão do iPhone, o atalho só pode ser criado pelo <b>Safari</b>. Copie o link, abra no Safari e escolha Compartilhar → <b>Adicionar à Tela de Início</b>.',
      inapp: 'Você abriu o link dentro de outro app (Instagram, TikTok, Facebook…). Por lá não é possível criar o atalho.',
      inappSteps: ['Toque em <b>···</b> e escolha <b>Abrir no navegador</b> (Safari no iPhone, Chrome no Android).', 'Ou copie o link e cole no navegador.', 'Lá, procure <b>Adicionar à Tela de Início</b>.'],
      amenu: ['Toque no menu <b>⋮</b> do navegador.', 'Escolha <b>Instalar app</b> ou <b>Adicionar à tela inicial</b>.', 'Confirme. Depois abra o Plata Clara pelo novo ícone.'],
      prompt: 'O Plata Clara vai funcionar como qualquer app: abre em tela cheia e funciona sem internet.', pc: 'Abra este link no seu celular para ter o Plata Clara na tela de início.',
      install: 'Instalar app', copy: 'Copiar link', copied: 'Link copiado. Cole no seu navegador.', copiedIos: 'Link copiado. Cole no Safari.', later: 'Agora não', close: 'Fechar', also: 'Você também encontra isso depois em Sua conta.', account: 'Instalar neste dispositivo' },
    fr: { title: 'Ajoute Plata Clara à ton écran d’accueil', why: 'Tu l’ouvres d’un geste, comme n’importe quelle app.', whyIos: 'Tu l’ouvres d’un geste, comme n’importe quelle app. Sur iPhone, c’est aussi nécessaire pour recevoir les notifications.',
      safari: ['Touche le bouton <b>Partager</b> {S} dans la barre de Safari. Si tu ne le vois pas, touche d’abord <b>···</b>.', 'Fais défiler et choisis <b>Sur l’écran d’accueil</b>.', 'Touche <b>Ajouter</b>. Ouvre ensuite Plata Clara depuis la nouvelle icône.'],
      otro: ['Touche le bouton <b>Partager</b> {S} à côté de la barre d’adresse (ou dans le menu <b>···</b>).', 'Choisis <b>Sur l’écran d’accueil</b>.', 'Touche <b>Ajouter</b>. Si l’option n’apparaît pas, ouvre ce lien dans <b>Safari</b> et recommence.'],
      req: 'Sur ta version d’iPhone, le raccourci ne peut être créé que depuis <b>Safari</b>. Copie le lien, ouvre-le dans Safari et choisis Partager → <b>Sur l’écran d’accueil</b>.',
      inapp: 'Tu as ouvert le lien dans une autre app (Instagram, TikTok, Facebook…). Impossible d’y créer le raccourci.',
      inappSteps: ['Touche <b>···</b> et choisis <b>Ouvrir dans le navigateur</b> (Safari sur iPhone, Chrome sur Android).', 'Ou copie le lien et colle-le dans ton navigateur.', 'Cherche ensuite <b>Sur l’écran d’accueil</b>.'],
      amenu: ['Touche le menu <b>⋮</b> du navigateur.', 'Choisis <b>Installer l’application</b> ou <b>Ajouter à l’écran d’accueil</b>.', 'Confirme. Ouvre ensuite Plata Clara depuis la nouvelle icône.'],
      prompt: 'Plata Clara fonctionnera comme une app : plein écran et même sans internet.', pc: 'Ouvre ce lien sur ton téléphone pour ajouter Plata Clara à ton écran d’accueil.',
      install: 'Installer l’app', copy: 'Copier le lien', copied: 'Lien copié. Colle-le dans ton navigateur.', copiedIos: 'Lien copié. Colle-le dans Safari.', later: 'Plus tard', close: 'Fermer', also: 'Tu le retrouveras aussi dans Ton compte.', account: 'Installer sur cet appareil' },
    de: { title: 'Plata Clara auf deinen Home-Bildschirm', why: 'So öffnest du sie mit einem Tipp, wie jede andere App.', whyIos: 'So öffnest du sie mit einem Tipp, wie jede andere App. Auf dem iPhone ist das auch für Mitteilungen nötig.',
      safari: ['Tippe in der Safari-Leiste auf <b>Teilen</b> {S}. Falls du es nicht siehst, tippe zuerst auf <b>···</b>.', 'Scrolle nach unten und wähle <b>Zum Home-Bildschirm</b>.', 'Tippe auf <b>Hinzufügen</b>. Öffne Plata Clara dann über das neue Symbol.'],
      otro: ['Tippe neben der Adressleiste (oder im Menü <b>···</b>) auf <b>Teilen</b> {S}.', 'Wähle <b>Zum Home-Bildschirm</b>.', 'Tippe auf <b>Hinzufügen</b>. Fehlt die Option, öffne diesen Link in <b>Safari</b> und wiederhole die Schritte.'],
      req: 'Auf deiner iPhone-Version geht das nur in <b>Safari</b>. Kopiere den Link, öffne ihn in Safari und wähle Teilen → <b>Zum Home-Bildschirm</b>.',
      inapp: 'Du hast den Link in einer anderen App geöffnet (Instagram, TikTok, Facebook…). Dort lässt sich keine Verknüpfung anlegen.',
      inappSteps: ['Tippe auf <b>···</b> und wähle <b>Im Browser öffnen</b> (Safari auf dem iPhone, Chrome auf Android).', 'Oder kopiere den Link und füge ihn im Browser ein.', 'Suche dort <b>Zum Home-Bildschirm</b>.'],
      amenu: ['Tippe auf das Browsermenü <b>⋮</b>.', 'Wähle <b>App installieren</b> oder <b>Zum Startbildschirm hinzufügen</b>.', 'Bestätige. Öffne Plata Clara dann über das neue Symbol.'],
      prompt: 'Plata Clara funktioniert dann wie jede App: im Vollbild und auch offline.', pc: 'Öffne diesen Link auf deinem Handy, um Plata Clara auf den Home-Bildschirm zu legen.',
      install: 'App installieren', copy: 'Link kopieren', copied: 'Link kopiert. Füge ihn im Browser ein.', copiedIos: 'Link kopiert. Füge ihn in Safari ein.', later: 'Nicht jetzt', close: 'Schließen', also: 'Du findest das später auch unter Dein Konto.', account: 'Auf diesem Gerät installieren' },
    it: { title: 'Metti Plata Clara nella schermata Home', why: 'Così la apri con un tocco, come qualsiasi app.', whyIos: 'Così la apri con un tocco, come qualsiasi app. Su iPhone serve anche per ricevere le notifiche.',
      safari: ['Tocca il pulsante <b>Condividi</b> {S} nella barra di Safari. Se non lo vedi, tocca prima <b>···</b>.', 'Scorri e scegli <b>Aggiungi alla schermata Home</b>.', 'Tocca <b>Aggiungi</b>. Poi apri Plata Clara dalla nuova icona.'],
      otro: ['Tocca il pulsante <b>Condividi</b> {S} accanto alla barra degli indirizzi (o nel menu <b>···</b>).', 'Scegli <b>Aggiungi alla schermata Home</b>.', 'Tocca <b>Aggiungi</b>. Se l’opzione non c’è, apri questo link in <b>Safari</b> e ripeti i passaggi.'],
      req: 'Sulla tua versione di iPhone il collegamento si crea solo da <b>Safari</b>. Copia il link, aprilo in Safari e scegli Condividi → <b>Aggiungi alla schermata Home</b>.',
      inapp: 'Hai aperto il link dentro un’altra app (Instagram, TikTok, Facebook…). Da lì non si può creare il collegamento.',
      inappSteps: ['Tocca <b>···</b> e scegli <b>Apri nel browser</b> (Safari su iPhone, Chrome su Android).', 'Oppure copia il link e incollalo nel browser.', 'Lì cerca <b>Aggiungi alla schermata Home</b>.'],
      amenu: ['Tocca il menu <b>⋮</b> del browser.', 'Scegli <b>Installa app</b> o <b>Aggiungi a schermata Home</b>.', 'Conferma. Poi apri Plata Clara dalla nuova icona.'],
      prompt: 'Plata Clara funzionerà come un’app: a schermo intero e anche senza internet.', pc: 'Apri questo link sul telefono per avere Plata Clara nella schermata Home.',
      install: 'Installa app', copy: 'Copia link', copied: 'Link copiato. Incollalo nel browser.', copiedIos: 'Link copiato. Incollalo in Safari.', later: 'Non ora', close: 'Chiudi', also: 'Lo trovi anche più tardi in Il tuo account.', account: 'Installa su questo dispositivo' }
  };
  function IL(k) { var l = (document.documentElement.lang || 'es').slice(0, 2); var d = IT[l] || IT.es; return d[k] != null ? d[k] : IT.es[k]; }
  function instSteps(k) {
    var li = function (a) { return '<ol style="margin:0 0 6px;padding-left:22px;line-height:1.6;font-size:15px">' + a.map(function (x) { return '<li style="margin:4px 0">' + x.replace('{S}', SHARE_ICO) + '</li>'; }).join('') + '</ol>'; };
    if (k === 'ios-safari') return li(IL('safari'));
    if (k === 'ios-otro') return li(IL('otro'));
    if (k === 'ios-safari-req') return '<p>' + IL('req') + '</p>';
    if (k === 'inapp') return '<p>' + IL('inapp') + '</p>' + li(IL('inappSteps'));
    if (k === 'android-menu') return li(IL('amenu'));
    if (k === 'prompt') return '<p>' + IL('prompt') + '</p>';
    return '<p>' + IL('pc') + '</p>';
  }
  function installSheet(auto) {
    var k = instKind();
    if (k === 'ya') return;
    var copy = k === 'inapp' || k === 'ios-safari-req' || k === 'pc';
    show('<h2>' + IL('title') + '</h2>' +
      (k === 'prompt' ? '' : '<p>' + IL(isIOS ? 'whyIos' : 'why') + '</p>') +
      instSteps(k) +
      (k === 'prompt' ? '<button class="pc-b" data-in>' + IL('install') + '</button>' : '') +
      (copy ? '<button class="pc-b" data-cp>' + IL('copy') + '</button><div class="pc-m" data-cm style="min-height:0"></div>' : '') +
      '<button class="pc-b alt" data-x>' + IL(auto ? 'later' : 'close') + '</button>' +
      (auto ? '<div class="pc-m" style="min-height:0;font-size:13px">' + IL('also') + '</div>' : ''), function (o) {
        var bi = o.querySelector('[data-in]'), bc = o.querySelector('[data-cp]');
        if (bi) bi.onclick = function () {
          var e = instEvt; if (!e) { close(); return; }
          instEvt = null; e.prompt();
          (e.userChoice || Promise.resolve({})).then(function (r) { markInst(r && r.outcome === 'accepted' ? 'instalado' : 'rechazado'); close(); });
        };
        if (bc) bc.onclick = function () {
          var url = location.origin + location.pathname, m = o.querySelector('[data-cm]');
          var ok = function () { if (m) { m.className = 'pc-m o'; m.textContent = IL(isIOS ? 'copiedIos' : 'copied'); } };
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(ok, function () { if (m) m.textContent = url; });
          else if (m) m.textContent = url;
        };
        o.querySelector('[data-x]').onclick = function () { if (auto) markInst('ahora-no'); close(); };
      });
  }
  function offerInstallOnce() {
    if (ov || document.getElementById('coach') || document.querySelector('dialog[open]') || !user || instOffered()) return;
    var k = instKind(); if (k === 'ya' || k === 'pc') return;
    var S0 = window.__pc && window.__pc.get && window.__pc.get();
    if (!S0 || !S0.tour) return;
    markInst('ofrecido');
    installSheet(true);
  }
  window.__pcInstall = function () { installSheet(false); };
  // Pasos para activarlas a mano (la web no puede abrir los ajustes del telefono directamente).
  function pasosAjustes() {
    if (/android/i.test(navigator.userAgent)) return standalone
      ? 'Para activarlas: Ajustes del teléfono → Apps → Plata Clara → Notificaciones → Activar.'
      : 'Para activarlas: en Chrome, toca ⋮ → Configuración → Configuración de sitios → Notificaciones → permite este sitio. Revisa también Ajustes del teléfono → Apps → Chrome → Notificaciones.';
    if (isIOS) return 'Para activarlas: Ajustes del iPhone → Notificaciones → Plata Clara → Permitir notificaciones.';
    return 'Para activarlas: permite las notificaciones de este sitio en la configuración de tu navegador.';
  }

  /* ---------- aviso pequeño con interruptor (Resumen y Deudas) ---------- */
  var nt = { on: false, busy: false, err: '' };
  function T(k, v) { try { return window.__pc && window.__pc.t ? window.__pc.t(k, v) : k; } catch (e) { return k; } }
  function refreshNotif() {
    if (!VAPID || !user || !pushSupported()) { paintNotif(); return Promise.resolve(); }
    return currentSub().then(function (s) {
      nt.on = !!(s && Notification.permission === 'granted');
    }).catch(function () { nt.on = false; }).then(paintNotif);
  }
  function paintNotif() {
    var el = document.getElementById('notif');
    if (!el) return;
    el.hidden = true; el.innerHTML = ''; return;   // avisos: sin interruptor en la app; se gestionan en el telefono
    var v = window.__pc && window.__pc.view && window.__pc.view();
    if (!VAPID || !user || (v !== 'resumen' && v !== 'deudas')) { el.hidden = true; el.innerHTML = ''; return; }
    var blocked = pushSupported() && Notification.permission === 'denied';
    var needIOS = isIOS && !standalone;
    var unsupported = !pushSupported() || needIOS;
    var sub = unsupported
      ? (needIOS ? T('En iPhone, agrega la app a tu pantalla de inicio y ábrela desde ese ícono para activar los avisos.') : T('Este navegador no permite avisos.'))
      : blocked ? T('Los avisos están bloqueados en este dispositivo. Actívalos en los ajustes del navegador.')
      : nt.err ? nt.err
      : nt.on ? T('Activados: te avisamos 1 día antes y el mismo día de cada cuota.')
      : T('Te avisamos 1 día antes y el mismo día de cada cuota, a las 10:00 a. m.');
    el.hidden = false;
    el.innerHTML =
      '<span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9M10 20a2 2 0 0 0 4 0"/></svg></span>' +
      '<span class="tx"><b id="nt-l">' + esc(T('Avisos de cuotas')) + '</b><small' + ((blocked || nt.err) ? ' class="e"' : '') + '>' + esc(sub) + '</small></span>' +
      '<button type="button" class="sw" role="switch" aria-labelledby="nt-l" aria-checked="' + (nt.on ? 'true' : 'false') + '"' + ((unsupported || blocked || nt.busy) ? ' disabled' : '') + '></button>';
    var sw = el.querySelector('.sw');
    if (sw) sw.onclick = toggleNotif;
  }
  function toggleNotif() {
    if (nt.busy || !user) return;
    nt.busy = true; nt.err = ''; paintNotif();
    var job = nt.on ? disablePush() : enablePush();
    Promise.resolve(job).catch(function (e) {
      nt.err = (e && e.message === 'denied') ? T('No diste permiso. Vuelve a intentar y elige “Permitir”.') : T('No se pudo cambiar. Intenta de nuevo.');
    }).then(function () { nt.busy = false; return refreshNotif(); });
  }
  document.addEventListener('pc-render', paintNotif);
  document.addEventListener('visibilitychange', function () { if (!document.hidden && user) refreshNotif(); });

  /* ---------- interfaz ---------- */
  var ov = null;
  function css() {
    if (document.getElementById('pc-cloud-css')) return;
    var s = document.createElement('style'); s.id = 'pc-cloud-css';
    s.textContent =
      '#pc-ov{position:fixed;inset:0;z-index:100;background:rgba(10,20,15,.5);display:flex;align-items:center;justify-content:center;padding:16px}' +
      '#pc-ov .pc-card{background:var(--surface);color:var(--ink);border-radius:18px;box-shadow:var(--shadow);width:100%;max-width:400px;padding:22px;max-height:92vh;overflow:auto;font-family:var(--f-body)}' +
      '#pc-ov h2{font-size:21px;margin:0 0 4px}#pc-ov p{color:var(--muted);margin:0 0 14px;font-size:14px}' +
      '#pc-ov label{display:block;font-size:13px;font-weight:600;margin:10px 0 4px}' +
      '#pc-ov input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface2);font-size:16px}' +
      '#pc-ov .pc-b{display:block;width:100%;margin-top:14px;padding:12px;border:0;border-radius:12px;background:var(--accent);color:var(--accent-ink);font-weight:600}' +
      '#pc-ov .pc-b.alt{background:var(--surface2);color:var(--ink);border:1px solid var(--line)}#pc-ov .pc-b[disabled]{opacity:.6}' +
      '#pc-ov .pc-l{background:none;border:0;color:var(--accent);padding:6px 0;margin-top:8px;font-size:14px;text-decoration:underline}' +
      '#pc-ov .pc-m{margin-top:10px;font-size:14px;min-height:18px}#pc-ov .pc-m.e{color:var(--exp)}#pc-ov .pc-m.o{color:var(--inc)}' +
      '#pc-ov.gate{z-index:1000;flex-direction:column;gap:18px;overflow:auto;background:radial-gradient(circle at 12% 8%,rgba(255,206,84,.55),transparent 38%),radial-gradient(circle at 92% 92%,rgba(40,220,170,.55),transparent 45%),linear-gradient(160deg,#0A5A43 0%,#0E8A67 55%,#13B98D 100%)}' +
      '#pc-ov .pc-hero{text-align:center;color:#fff;margin-top:auto}' +
      '#pc-ov .pc-logo{width:68px;height:68px;border-radius:22px;background:#fff;color:#0E6B50;font:800 30px/68px var(--f-display);margin:0 auto 12px;box-shadow:0 12px 30px rgba(0,0,0,.28)}' +
      '#pc-ov .pc-name{font:700 32px var(--f-display);letter-spacing:-.01em}' +
      '#pc-ov .pc-tag{opacity:.92;font-size:15.5px;margin-top:3px}' +
      '#pc-ov.gate .pc-card{margin-bottom:auto;--surface:#fff;--surface2:#F3F8F5;--ink:#12201A;--muted:#566860;--line:#D3DED8;--accent:#0E6B50;--accent-ink:#fff;border-radius:24px;box-shadow:0 24px 60px rgba(0,0,0,.35);padding:24px}' +
      '#pc-ov.gate .pc-b{background:linear-gradient(135deg,#0E6B50,#12A37A);box-shadow:0 8px 18px rgba(14,107,80,.35)}\n' +
      '#pc-ov.gate .pc-b.alt{background:var(--surface2);color:var(--ink);box-shadow:none}' +
      '#pc-ov.gate input:focus{outline:2px solid #12A37A;border-color:#12A37A}' +
      '#b-account.on{color:var(--accent)}' +
      '#pc-ov .pc-lg{margin-top:12px}#pc-ov .pc-lg select{width:auto;min-width:160px;padding:7px 10px;font-size:14px;background:rgba(255,255,255,.2);color:#fff;border:1px solid rgba(255,255,255,.45)}#pc-ov .pc-lg option{color:#14231d}' +
      '#pc-ov select{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface2);color:var(--ink);font-size:16px}';
    s.textContent +=
      '#pc-ov input:not([type=checkbox]),#pc-ov select{min-height:48px}#pc-ov .pc-b{min-height:48px}#pc-ov .pc-l{min-height:48px;padding:12px 0}' +
      '#pc-ov .pc-legal{display:flex;align-items:center;gap:12px;min-height:48px;margin:12px 0 4px;padding:6px 8px;border-radius:12px;font-size:13px;font-weight:400;line-height:1.45;cursor:pointer}' +
      '#pc-ov .pc-legal input{width:22px;height:22px;min-width:22px;min-height:0;margin:0;padding:0;accent-color:var(--accent)}' +
      '#pc-ov .pc-legal a{color:var(--accent);font-weight:600}' +
      '#pc-ov .pc-legal.err{outline:2px solid var(--exp);background:color-mix(in srgb,var(--exp) 8%,transparent)}' +
      '#pc-ov .pc-m.e,#pc-ov .pc-m.o{padding:10px 12px;border-radius:10px;font-weight:500}' +
      '#pc-ov .pc-m.e{background:color-mix(in srgb,var(--exp) 10%,transparent)}#pc-ov .pc-m.o{background:color-mix(in srgb,var(--inc) 10%,transparent)}' +
      '#pc-ov .pc-b[disabled]{cursor:progress}';
    document.head.appendChild(s);
  }
  function close() { if (ov) { ov.remove(); ov = null; } }
  /* ---- Traducción de la pantalla de registro y acceso ---- */
  var TR = {"en": {"Bienvenido a Plata Clara": "Welcome to Plata Clara", "Anota tus ingresos y gastos, controla tus deudas y cuánto te deben, y cumple tus metas de ahorro. Tus datos quedan guardados en tu cuenta.": "Track your income and spending, manage your debts and what people owe you, and reach your savings goals. Your data is saved in your account.", "Crear mi cuenta": "Create my account", "Tus finanzas, claras y en orden": "Your finances, clear and in order", "Acceso privado": "Private access", "Plata Clara es de acceso privado. Para usarla, primero gestiona tu acceso con un ": "Plata Clara is private. To use it, first arrange your access with a ", "pago único": "one-time payment", ". Cuando recibamos tu pago te daremos permiso con tu correo y podrás crear tu cuenta.": ". Once we receive your payment, we will enable your email and you can create your account.", "Gestionar mi acceso": "Get my access", "Pídele el acceso a quien te compartió este enlace.": "Ask for access from whoever shared this link.", "Ya me dieron acceso: crear mi cuenta": "I have access: create my account", "Ya tengo cuenta: ingresar": "I have an account: sign in", "Términos y Condiciones": "Terms and Conditions", "Términos": "Terms", "Política de Privacidad": "Privacy Policy", "Privacidad": "Privacy", " y la ": " and the ", "Recuperar contraseña": "Reset password", "Crear cuenta": "Create account", "Ingresar": "Sign in", "Te enviaremos un enlace a tu correo.": "We will send a link to your email.", "Tus datos se guardan en la nube y los ves en todos tus dispositivos.": "Your data is saved in the cloud and you see it on all your devices.", "Nombre": "First name", "Apellido": "Last name", "Género": "Gender", "Elige una opción": "Choose an option", "Femenino": "Female", "Masculino": "Male", "Otro": "Other", "Prefiero no decirlo": "Prefer not to say", "Fecha de nacimiento": "Date of birth", "Correo de tu mamá, papá o tutor": "Email of your mom, dad or guardian", "Tienes menos de 14 años: le enviaremos un aviso para que autorice que uses la app. Sin su permiso no podrás entrar.": "You are under 14: we will send them a notice so they can authorize you to use the app. Without their permission you will not be able to enter.", "Correo": "Email", "Usa el mismo correo con el que gestionaste tu acceso.": "Use the same email you used to arrange your access.", "Confirma tu correo": "Confirm your email", "Crea una contraseña para la app": "Create a password for the app", "Contraseña": "Password", "Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.": "At least 8 characters. Different from your email password.", "Confirma la contraseña": "Confirm the password", "He leído y acepto los ": "I have read and accept the ", ". Si tengo menos de 18 años, mi mamá, papá o tutor sabe que uso la app.": ". If I am under 18, my mom, dad or guardian knows I use the app.", "Enviar enlace": "Send link", "Volver": "Back", "Ya tengo cuenta": "I already have an account", "No tengo cuenta": "I don't have an account", "Olvidé mi contraseña": "I forgot my password", "Completa todos tus datos.": "Fill in all your details.", "Los correos no coinciden.": "The emails do not match.", "La contraseña debe tener al menos 8 caracteres.": "The password must have at least 8 characters.", "Las contraseñas no coinciden.": "The passwords do not match.", "Escribe un correo válido de tu mamá, papá o tutor.": "Enter a valid email for your mom, dad or guardian.", "El correo de tu mamá, papá o tutor debe ser distinto al tuyo.": "The email of your mom, dad or guardian must be different from yours.", "Debes aceptar los Términos y la Política de Privacidad.": "You must accept the Terms and the Privacy Policy.", "Listo. Revisa tu correo.": "Done. Check your email.", "Te enviamos un correo para confirmar tu cuenta. Al entrar, avisaremos a tu mamá, papá o tutor para que autorice.": "We sent you an email to confirm your account. When you sign in, we will notify your mom, dad or guardian to authorize.", "Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.": "We sent you an email. Tap the link to confirm, then sign in.", "Ese correo todavía no tiene acceso. Primero gestiona tu acceso con un pago único.": "That email does not have access yet. First arrange your access with a one-time payment.", "Correo o contraseña incorrectos.": "Incorrect email or password.", "Ese correo ya tiene cuenta. Ingresa con tu contraseña.": "That email already has an account. Sign in with your password.", "La contraseña debe tener al menos 6 caracteres.": "The password must have at least 6 characters.", "Demasiados intentos. Espera unos minutos.": "Too many attempts. Wait a few minutes.", "Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.": "Confirm your email with the link we sent you and sign in again.", "Sin conexión. Revisa tu internet.": "No connection. Check your internet.", "No se pudo completar. Intenta de nuevo.": "Could not complete. Try again.", "No autorizado": "Not authorized", "Tu mamá, papá o tutor no autorizó el uso de la app, así que no puedes entrar.": "Your mom, dad or guardian did not authorize the app, so you cannot enter.", "Cerrar sesión": "Sign out", "Cerrar": "Close", "No se pudo verificar": "Could not verify", "Revisa tu internet e inténtalo de nuevo.": "Check your internet and try again.", "Reintentar": "Retry", "Falta el permiso de tus padres": "Your parents' permission is missing", "Enviamos un aviso a ": "We sent a notice to ", ". Cuando autorice, toca “Ya autorizaron”.": ". When they authorize, tap “They authorized”.", "Ya autorizaron, entrar": "They authorized, enter", "Reenviar el aviso": "Resend the notice", "Todavía no hay respuesta de tus padres.": "No reply from your parents yet.", "Aviso enviado. Revisa que le llegue (también en spam).": "Notice sent. Make sure it arrives (check spam too).", "Espera un par de minutos para reenviar.": "Wait a couple of minutes to resend.", "No se pudo enviar. Intenta de nuevo.": "Could not send. Try again.", "Autorización": "Authorization", "Un momento…": "One moment…", "Enlace no válido": "Invalid link", "Este enlace venció o ya se usó. Pídele a tu hijo/a que reenvíe el aviso desde la app.": "This link expired or was already used. Ask your child to resend the notice from the app.", "¿Autorizas el uso de Plata Clara?": "Do you authorize the use of Plata Clara?", " quiere usar Plata Clara, una app de finanzas personales. Como tiene menos de 14 años, necesitamos tu permiso. Se guardarán sus datos de registro y los movimientos de dinero que anote. Puedes leer los ": " wants to use Plata Clara, a personal finance app. As they are under 14, we need your permission. Their registration data and the money movements they record will be stored. You can read the ", "Sí, autorizo": "Yes, I authorize", "No autorizo": "I do not authorize", "Listo, autorizado": "Done, authorized", "Respuesta enviada": "Reply sent", "Ya puede entrar a la app.": "They can now enter the app.", "No se permitirá el uso de la app.": "Use of the app will not be allowed.", " Puedes cerrar esta página.": " You can close this page.", "Sin conexión. Intenta de nuevo.": "No connection. Try again.", "Sin conexión": "No connection", "Revisa tu internet y abre el enlace de nuevo.": "Check your internet and open the link again.", "Tu cuenta": "Your account", "Sincronizar ahora": "Sync now", "Cargando…": "Loading…", "Código de invitación (opcional)": "Invitation code (optional)", "Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.": "If you were invited to a household, enter the code: you don't need to pay for access.", "Ese código no es válido o ya venció.": "That code is not valid or has expired."}, "pt": {"Tus finanzas, claras y en orden": "Suas finanças, claras e em ordem", "Acceso privado": "Acesso privado", "Plata Clara es de acceso privado. Para usarla, primero gestiona tu acceso con un ": "O Plata Clara é de acesso privado. Para usá-lo, primeiro providencie seu acesso com um ", "pago único": "pagamento único", ". Cuando recibamos tu pago te daremos permiso con tu correo y podrás crear tu cuenta.": ". Quando recebermos seu pagamento, liberaremos seu e-mail e você poderá criar sua conta.", "Gestionar mi acceso": "Providenciar meu acesso", "Pídele el acceso a quien te compartió este enlace.": "Peça o acesso a quem compartilhou este link.", "Ya me dieron acceso: crear mi cuenta": "Já tenho acesso: criar minha conta", "Ya tengo cuenta: ingresar": "Já tenho conta: entrar", "Términos y Condiciones": "Termos e Condições", "Términos": "Termos", "Política de Privacidad": "Política de Privacidade", "Privacidad": "Privacidade", " y la ": " e a ", "Recuperar contraseña": "Recuperar senha", "Crear cuenta": "Criar conta", "Ingresar": "Entrar", "Te enviaremos un enlace a tu correo.": "Enviaremos um link para seu e-mail.", "Tus datos se guardan en la nube y los ves en todos tus dispositivos.": "Seus dados ficam salvos na nuvem e você os vê em todos os seus dispositivos.", "Nombre": "Nome", "Apellido": "Sobrenome", "Género": "Gênero", "Elige una opción": "Escolha uma opção", "Femenino": "Feminino", "Masculino": "Masculino", "Otro": "Outro", "Prefiero no decirlo": "Prefiro não dizer", "Fecha de nacimiento": "Data de nascimento", "Correo de tu mamá, papá o tutor": "E-mail da sua mãe, pai ou responsável", "Tienes menos de 14 años: le enviaremos un aviso para que autorice que uses la app. Sin su permiso no podrás entrar.": "Você tem menos de 14 anos: enviaremos um aviso para que autorize o uso do app. Sem a permissão não será possível entrar.", "Correo": "E-mail", "Usa el mismo correo con el que gestionaste tu acceso.": "Use o mesmo e-mail com o qual providenciou seu acesso.", "Confirma tu correo": "Confirme seu e-mail", "Crea una contraseña para la app": "Crie uma senha para o app", "Contraseña": "Senha", "Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.": "Mínimo de 8 caracteres. Diferente da senha do seu e-mail.", "Confirma la contraseña": "Confirme a senha", "He leído y acepto los ": "Li e aceito os ", ". Si tengo menos de 18 años, mi mamá, papá o tutor sabe que uso la app.": ". Se tenho menos de 18 anos, minha mãe, pai ou responsável sabe que uso o app.", "Enviar enlace": "Enviar link", "Volver": "Voltar", "Ya tengo cuenta": "Já tenho conta", "No tengo cuenta": "Não tenho conta", "Olvidé mi contraseña": "Esqueci minha senha", "Completa todos tus datos.": "Preencha todos os seus dados.", "Los correos no coinciden.": "Os e-mails não coincidem.", "La contraseña debe tener al menos 8 caracteres.": "A senha deve ter pelo menos 8 caracteres.", "Las contraseñas no coinciden.": "As senhas não coincidem.", "Escribe un correo válido de tu mamá, papá o tutor.": "Digite um e-mail válido da sua mãe, pai ou responsável.", "El correo de tu mamá, papá o tutor debe ser distinto al tuyo.": "O e-mail da sua mãe, pai ou responsável deve ser diferente do seu.", "Debes aceptar los Términos y la Política de Privacidad.": "Você deve aceitar os Termos e a Política de Privacidade.", "Listo. Revisa tu correo.": "Pronto. Verifique seu e-mail.", "Te enviamos un correo para confirmar tu cuenta. Al entrar, avisaremos a tu mamá, papá o tutor para que autorice.": "Enviamos um e-mail para confirmar sua conta. Ao entrar, avisaremos sua mãe, pai ou responsável para autorizar.", "Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.": "Enviamos um e-mail. Toque no link para confirmar e depois entre.", "Ese correo todavía no tiene acceso. Primero gestiona tu acceso con un pago único.": "Esse e-mail ainda não tem acesso. Primeiro providencie seu acesso com um pagamento único.", "Correo o contraseña incorrectos.": "E-mail ou senha incorretos.", "Ese correo ya tiene cuenta. Ingresa con tu contraseña.": "Esse e-mail já tem conta. Entre com sua senha.", "La contraseña debe tener al menos 6 caracteres.": "A senha deve ter pelo menos 6 caracteres.", "Demasiados intentos. Espera unos minutos.": "Muitas tentativas. Aguarde alguns minutos.", "Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.": "Confirme seu e-mail pelo link que enviamos e entre novamente.", "Sin conexión. Revisa tu internet.": "Sem conexão. Verifique sua internet.", "No se pudo completar. Intenta de nuevo.": "Não foi possível concluir. Tente novamente.", "No autorizado": "Não autorizado", "Tu mamá, papá o tutor no autorizó el uso de la app, así que no puedes entrar.": "Sua mãe, pai ou responsável não autorizou o uso do app, então você não pode entrar.", "Cerrar sesión": "Sair", "Cerrar": "Fechar", "No se pudo verificar": "Não foi possível verificar", "Revisa tu internet e inténtalo de nuevo.": "Verifique sua internet e tente novamente.", "Reintentar": "Tentar novamente", "Falta el permiso de tus padres": "Falta a permissão dos seus pais", "Enviamos un aviso a ": "Enviamos um aviso para ", ". Cuando autorice, toca “Ya autorizaron”.": ". Quando autorizar, toque em “Já autorizaram”.", "Ya autorizaron, entrar": "Já autorizaram, entrar", "Reenviar el aviso": "Reenviar o aviso", "Todavía no hay respuesta de tus padres.": "Ainda não há resposta dos seus pais.", "Aviso enviado. Revisa que le llegue (también en spam).": "Aviso enviado. Verifique se chegou (também no spam).", "Espera un par de minutos para reenviar.": "Aguarde alguns minutos para reenviar.", "No se pudo enviar. Intenta de nuevo.": "Não foi possível enviar. Tente novamente.", "Autorización": "Autorização", "Un momento…": "Um momento…", "Enlace no válido": "Link inválido", "Este enlace venció o ya se usó. Pídele a tu hijo/a que reenvíe el aviso desde la app.": "Este link expirou ou já foi usado. Peça ao seu filho(a) que reenvie o aviso pelo app.", "¿Autorizas el uso de Plata Clara?": "Você autoriza o uso do Plata Clara?", " quiere usar Plata Clara, una app de finanzas personales. Como tiene menos de 14 años, necesitamos tu permiso. Se guardarán sus datos de registro y los movimientos de dinero que anote. Puedes leer los ": " quer usar o Plata Clara, um app de finanças pessoais. Como tem menos de 14 anos, precisamos da sua permissão. Serão guardados seus dados de cadastro e as movimentações de dinheiro que registrar. Você pode ler os ", "Sí, autorizo": "Sim, autorizo", "No autorizo": "Não autorizo", "Listo, autorizado": "Pronto, autorizado", "Respuesta enviada": "Resposta enviada", "Ya puede entrar a la app.": "Já pode entrar no app.", "No se permitirá el uso de la app.": "O uso do app não será permitido.", " Puedes cerrar esta página.": " Você pode fechar esta página.", "Sin conexión. Intenta de nuevo.": "Sem conexão. Tente novamente.", "Sin conexión": "Sem conexão", "Revisa tu internet y abre el enlace de nuevo.": "Verifique sua internet e abra o link novamente.", "Tu cuenta": "Sua conta", "Sincronizar ahora": "Sincronizar agora", "Cargando…": "Carregando…", "Código de invitación (opcional)": "Código de convite (opcional)", "Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.": "Se você foi convidado para uma casa, digite o código: não precisa pagar o acesso.", "Ese código no es válido o ya venció.": "Esse código não é válido ou já venceu."}, "fr": {"Tus finanzas, claras y en orden": "Vos finances, claires et en ordre", "Acceso privado": "Accès privé", "Plata Clara es de acceso privado. Para usarla, primero gestiona tu acceso con un ": "Plata Clara est en accès privé. Pour l'utiliser, obtenez d'abord votre accès avec un ", "pago único": "paiement unique", ". Cuando recibamos tu pago te daremos permiso con tu correo y podrás crear tu cuenta.": ". Quand nous recevrons votre paiement, nous activerons votre e-mail et vous pourrez créer votre compte.", "Gestionar mi acceso": "Obtenir mon accès", "Pídele el acceso a quien te compartió este enlace.": "Demandez l'accès à la personne qui vous a partagé ce lien.", "Ya me dieron acceso: crear mi cuenta": "J'ai l'accès : créer mon compte", "Ya tengo cuenta: ingresar": "J'ai un compte : me connecter", "Términos y Condiciones": "Conditions générales", "Términos": "Conditions", "Política de Privacidad": "Politique de confidentialité", "Privacidad": "Confidentialité", " y la ": " et la ", "Recuperar contraseña": "Récupérer le mot de passe", "Crear cuenta": "Créer un compte", "Ingresar": "Se connecter", "Te enviaremos un enlace a tu correo.": "Nous vous enverrons un lien par e-mail.", "Tus datos se guardan en la nube y los ves en todos tus dispositivos.": "Vos données sont enregistrées dans le cloud et visibles sur tous vos appareils.", "Nombre": "Prénom", "Apellido": "Nom de famille", "Género": "Genre", "Elige una opción": "Choisissez une option", "Femenino": "Féminin", "Masculino": "Masculin", "Otro": "Autre", "Prefiero no decirlo": "Je préfère ne pas le dire", "Fecha de nacimiento": "Date de naissance", "Correo de tu mamá, papá o tutor": "E-mail de ta mère, ton père ou ton tuteur", "Tienes menos de 14 años: le enviaremos un aviso para que autorice que uses la app. Sin su permiso no podrás entrar.": "Tu as moins de 14 ans : nous leur enverrons un avis pour qu'ils autorisent ton utilisation de l'app. Sans leur accord, tu ne pourras pas entrer.", "Correo": "E-mail", "Usa el mismo correo con el que gestionaste tu acceso.": "Utilise le même e-mail que pour obtenir ton accès.", "Confirma tu correo": "Confirme ton e-mail", "Crea una contraseña para la app": "Crée un mot de passe pour l'app", "Contraseña": "Mot de passe", "Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.": "8 caractères minimum. Différent du mot de passe de ton e-mail.", "Confirma la contraseña": "Confirme le mot de passe", "He leído y acepto los ": "J'ai lu et j'accepte les ", ". Si tengo menos de 18 años, mi mamá, papá o tutor sabe que uso la app.": ". Si j'ai moins de 18 ans, ma mère, mon père ou mon tuteur sait que j'utilise l'app.", "Enviar enlace": "Envoyer le lien", "Volver": "Retour", "Ya tengo cuenta": "J'ai déjà un compte", "No tengo cuenta": "Je n'ai pas de compte", "Olvidé mi contraseña": "J'ai oublié mon mot de passe", "Completa todos tus datos.": "Remplis toutes tes informations.", "Los correos no coinciden.": "Les e-mails ne correspondent pas.", "La contraseña debe tener al menos 8 caracteres.": "Le mot de passe doit contenir au moins 8 caractères.", "Las contraseñas no coinciden.": "Les mots de passe ne correspondent pas.", "Escribe un correo válido de tu mamá, papá o tutor.": "Saisis un e-mail valide de ta mère, ton père ou ton tuteur.", "El correo de tu mamá, papá o tutor debe ser distinto al tuyo.": "L'e-mail de ta mère, ton père ou ton tuteur doit être différent du tien.", "Debes aceptar los Términos y la Política de Privacidad.": "Tu dois accepter les Conditions et la Politique de confidentialité.", "Listo. Revisa tu correo.": "C'est fait. Vérifie ton e-mail.", "Te enviamos un correo para confirmar tu cuenta. Al entrar, avisaremos a tu mamá, papá o tutor para que autorice.": "Nous t'avons envoyé un e-mail pour confirmer ton compte. À ta connexion, nous préviendrons ta mère, ton père ou ton tuteur pour qu'ils autorisent.", "Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.": "Nous t'avons envoyé un e-mail. Touche le lien pour confirmer, puis connecte-toi.", "Ese correo todavía no tiene acceso. Primero gestiona tu acceso con un pago único.": "Cet e-mail n'a pas encore accès. Obtiens d'abord ton accès avec un paiement unique.", "Correo o contraseña incorrectos.": "E-mail ou mot de passe incorrect.", "Ese correo ya tiene cuenta. Ingresa con tu contraseña.": "Cet e-mail a déjà un compte. Connecte-toi avec ton mot de passe.", "La contraseña debe tener al menos 6 caracteres.": "Le mot de passe doit contenir au moins 6 caractères.", "Demasiados intentos. Espera unos minutos.": "Trop de tentatives. Attends quelques minutes.", "Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.": "Confirme ton e-mail avec le lien que nous t'avons envoyé, puis reconnecte-toi.", "Sin conexión. Revisa tu internet.": "Pas de connexion. Vérifie ton internet.", "No se pudo completar. Intenta de nuevo.": "Impossible de terminer. Réessaie.", "No autorizado": "Non autorisé", "Tu mamá, papá o tutor no autorizó el uso de la app, así que no puedes entrar.": "Ta mère, ton père ou ton tuteur n'a pas autorisé l'app, tu ne peux donc pas entrer.", "Cerrar sesión": "Se déconnecter", "Cerrar": "Fermer", "No se pudo verificar": "Vérification impossible", "Revisa tu internet e inténtalo de nuevo.": "Vérifie ton internet et réessaie.", "Reintentar": "Réessayer", "Falta el permiso de tus padres": "L'autorisation de tes parents manque", "Enviamos un aviso a ": "Nous avons envoyé un avis à ", ". Cuando autorice, toca “Ya autorizaron”.": ". Quand ils auront autorisé, touche « Ils ont autorisé ».", "Ya autorizaron, entrar": "Ils ont autorisé, entrer", "Reenviar el aviso": "Renvoyer l'avis", "Todavía no hay respuesta de tus padres.": "Pas encore de réponse de tes parents.", "Aviso enviado. Revisa que le llegue (también en spam).": "Avis envoyé. Vérifie qu'il arrive (aussi dans les spams).", "Espera un par de minutos para reenviar.": "Attends quelques minutes avant de renvoyer.", "No se pudo enviar. Intenta de nuevo.": "Envoi impossible. Réessaie.", "Autorización": "Autorisation", "Un momento…": "Un instant…", "Enlace no válido": "Lien non valide", "Este enlace venció o ya se usó. Pídele a tu hijo/a que reenvíe el aviso desde la app.": "Ce lien a expiré ou a déjà été utilisé. Demande à ton enfant de renvoyer l'avis depuis l'app.", "¿Autorizas el uso de Plata Clara?": "Autorises-tu l'utilisation de Plata Clara ?", " quiere usar Plata Clara, una app de finanzas personales. Como tiene menos de 14 años, necesitamos tu permiso. Se guardarán sus datos de registro y los movimientos de dinero que anote. Puedes leer los ": " veut utiliser Plata Clara, une app de finances personnelles. Ayant moins de 14 ans, nous avons besoin de ton accord. Ses données d'inscription et les mouvements d'argent saisis seront conservés. Tu peux lire les ", "Sí, autorizo": "Oui, j'autorise", "No autorizo": "Je n'autorise pas", "Listo, autorizado": "C'est fait, autorisé", "Respuesta enviada": "Réponse envoyée", "Ya puede entrar a la app.": "Il ou elle peut maintenant entrer dans l'app.", "No se permitirá el uso de la app.": "L'utilisation de l'app ne sera pas autorisée.", " Puedes cerrar esta página.": " Tu peux fermer cette page.", "Sin conexión. Intenta de nuevo.": "Pas de connexion. Réessaie.", "Sin conexión": "Pas de connexion", "Revisa tu internet y abre el enlace de nuevo.": "Vérifie ton internet et ouvre à nouveau le lien.", "Tu cuenta": "Ton compte", "Sincronizar ahora": "Synchroniser maintenant", "Cargando…": "Chargement…", "Código de invitación (opcional)": "Code d'invitation (facultatif)", "Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.": "Si on vous a invité dans un foyer, saisissez le code : vous n'avez pas à payer l'accès.", "Ese código no es válido o ya venció.": "Ce code n'est pas valide ou a expiré."}, "de": {"Tus finanzas, claras y en orden": "Deine Finanzen, klar und in Ordnung", "Acceso privado": "Privater Zugang", "Plata Clara es de acceso privado. Para usarla, primero gestiona tu acceso con un ": "Plata Clara ist privat. Um es zu nutzen, besorge dir zuerst den Zugang mit einer ", "pago único": "Einmalzahlung", ". Cuando recibamos tu pago te daremos permiso con tu correo y podrás crear tu cuenta.": ". Sobald deine Zahlung eingegangen ist, schalten wir deine E-Mail frei und du kannst dein Konto erstellen.", "Gestionar mi acceso": "Meinen Zugang besorgen", "Pídele el acceso a quien te compartió este enlace.": "Frage die Person, die dir diesen Link geschickt hat, nach dem Zugang.", "Ya me dieron acceso: crear mi cuenta": "Ich habe Zugang: Konto erstellen", "Ya tengo cuenta: ingresar": "Ich habe ein Konto: anmelden", "Términos y Condiciones": "Nutzungsbedingungen", "Términos": "Bedingungen", "Política de Privacidad": "Datenschutzerklärung", "Privacidad": "Datenschutz", " y la ": " und die ", "Recuperar contraseña": "Passwort zurücksetzen", "Crear cuenta": "Konto erstellen", "Ingresar": "Anmelden", "Te enviaremos un enlace a tu correo.": "Wir senden dir einen Link per E-Mail.", "Tus datos se guardan en la nube y los ves en todos tus dispositivos.": "Deine Daten werden in der Cloud gespeichert und sind auf allen Geräten sichtbar.", "Nombre": "Vorname", "Apellido": "Nachname", "Género": "Geschlecht", "Elige una opción": "Wähle eine Option", "Femenino": "Weiblich", "Masculino": "Männlich", "Otro": "Divers", "Prefiero no decirlo": "Keine Angabe", "Fecha de nacimiento": "Geburtsdatum", "Correo de tu mamá, papá o tutor": "E-Mail deiner Mutter, deines Vaters oder Vormunds", "Tienes menos de 14 años: le enviaremos un aviso para que autorice que uses la app. Sin su permiso no podrás entrar.": "Du bist unter 14: Wir senden ihnen eine Nachricht, damit sie die Nutzung erlauben. Ohne ihre Erlaubnis kannst du nicht hinein.", "Correo": "E-Mail", "Usa el mismo correo con el que gestionaste tu acceso.": "Verwende dieselbe E-Mail, mit der du den Zugang besorgt hast.", "Confirma tu correo": "Bestätige deine E-Mail", "Crea una contraseña para la app": "Erstelle ein Passwort für die App", "Contraseña": "Passwort", "Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.": "Mindestens 8 Zeichen. Anders als dein E-Mail-Passwort.", "Confirma la contraseña": "Bestätige das Passwort", "He leído y acepto los ": "Ich akzeptiere die ", ". Si tengo menos de 18 años, mi mamá, papá o tutor sabe que uso la app.": ". Wenn ich unter 18 bin, wissen meine Eltern oder mein Vormund, dass ich die App nutze.", "Enviar enlace": "Link senden", "Volver": "Zurück", "Ya tengo cuenta": "Ich habe schon ein Konto", "No tengo cuenta": "Ich habe kein Konto", "Olvidé mi contraseña": "Passwort vergessen", "Completa todos tus datos.": "Fülle alle Angaben aus.", "Los correos no coinciden.": "Die E-Mails stimmen nicht überein.", "La contraseña debe tener al menos 8 caracteres.": "Das Passwort muss mindestens 8 Zeichen haben.", "Las contraseñas no coinciden.": "Die Passwörter stimmen nicht überein.", "Escribe un correo válido de tu mamá, papá o tutor.": "Gib eine gültige E-Mail deiner Eltern oder deines Vormunds ein.", "El correo de tu mamá, papá o tutor debe ser distinto al tuyo.": "Die E-Mail deiner Eltern oder deines Vormunds muss sich von deiner unterscheiden.", "Debes aceptar los Términos y la Política de Privacidad.": "Du musst die Nutzungsbedingungen und die Datenschutzerklärung akzeptieren.", "Listo. Revisa tu correo.": "Fertig. Prüfe deine E-Mail.", "Te enviamos un correo para confirmar tu cuenta. Al entrar, avisaremos a tu mamá, papá o tutor para que autorice.": "Wir haben dir eine E-Mail zur Bestätigung gesendet. Beim Anmelden benachrichtigen wir deine Eltern oder deinen Vormund zur Freigabe.", "Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.": "Wir haben dir eine E-Mail gesendet. Tippe auf den Link zum Bestätigen und melde dich dann an.", "Ese correo todavía no tiene acceso. Primero gestiona tu acceso con un pago único.": "Diese E-Mail hat noch keinen Zugang. Besorge dir zuerst den Zugang mit einer Einmalzahlung.", "Correo o contraseña incorrectos.": "E-Mail oder Passwort falsch.", "Ese correo ya tiene cuenta. Ingresa con tu contraseña.": "Diese E-Mail hat bereits ein Konto. Melde dich mit deinem Passwort an.", "La contraseña debe tener al menos 6 caracteres.": "Das Passwort muss mindestens 6 Zeichen haben.", "Demasiados intentos. Espera unos minutos.": "Zu viele Versuche. Warte ein paar Minuten.", "Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.": "Bestätige deine E-Mail mit dem Link, den wir dir geschickt haben, und melde dich erneut an.", "Sin conexión. Revisa tu internet.": "Keine Verbindung. Prüfe dein Internet.", "No se pudo completar. Intenta de nuevo.": "Fehlgeschlagen. Versuche es erneut.", "No autorizado": "Nicht genehmigt", "Tu mamá, papá o tutor no autorizó el uso de la app, así que no puedes entrar.": "Deine Eltern oder dein Vormund haben die Nutzung nicht erlaubt, daher kannst du nicht hinein.", "Cerrar sesión": "Abmelden", "Cerrar": "Schließen", "No se pudo verificar": "Überprüfung fehlgeschlagen", "Revisa tu internet e inténtalo de nuevo.": "Prüfe dein Internet und versuche es erneut.", "Reintentar": "Erneut versuchen", "Falta el permiso de tus padres": "Die Erlaubnis deiner Eltern fehlt", "Enviamos un aviso a ": "Wir haben eine Nachricht gesendet an ", ". Cuando autorice, toca “Ya autorizaron”.": ". Wenn sie erlaubt haben, tippe auf „Sie haben erlaubt“.", "Ya autorizaron, entrar": "Sie haben erlaubt, hinein", "Reenviar el aviso": "Nachricht erneut senden", "Todavía no hay respuesta de tus padres.": "Noch keine Antwort deiner Eltern.", "Aviso enviado. Revisa que le llegue (también en spam).": "Nachricht gesendet. Prüfe, ob sie ankommt (auch im Spam).", "Espera un par de minutos para reenviar.": "Warte ein paar Minuten, bevor du erneut sendest.", "No se pudo enviar. Intenta de nuevo.": "Senden fehlgeschlagen. Versuche es erneut.", "Autorización": "Genehmigung", "Un momento…": "Einen Moment…", "Enlace no válido": "Ungültiger Link", "Este enlace venció o ya se usó. Pídele a tu hijo/a que reenvíe el aviso desde la app.": "Dieser Link ist abgelaufen oder wurde bereits verwendet. Bitte dein Kind, die Nachricht in der App erneut zu senden.", "¿Autorizas el uso de Plata Clara?": "Erlaubst du die Nutzung von Plata Clara?", " quiere usar Plata Clara, una app de finanzas personales. Como tiene menos de 14 años, necesitamos tu permiso. Se guardarán sus datos de registro y los movimientos de dinero que anote. Puedes leer los ": " möchte Plata Clara, eine App für persönliche Finanzen, nutzen. Da er/sie unter 14 ist, brauchen wir deine Erlaubnis. Registrierungsdaten und erfasste Geldbewegungen werden gespeichert. Lies auch die ", "Sí, autorizo": "Ja, ich erlaube", "No autorizo": "Ich erlaube nicht", "Listo, autorizado": "Fertig, erlaubt", "Respuesta enviada": "Antwort gesendet", "Ya puede entrar a la app.": "Er oder sie kann jetzt in die App.", "No se permitirá el uso de la app.": "Die Nutzung der App wird nicht erlaubt.", " Puedes cerrar esta página.": " Du kannst diese Seite schließen.", "Sin conexión. Intenta de nuevo.": "Keine Verbindung. Versuche es erneut.", "Sin conexión": "Keine Verbindung", "Revisa tu internet y abre el enlace de nuevo.": "Prüfe dein Internet und öffne den Link erneut.", "Tu cuenta": "Dein Konto", "Sincronizar ahora": "Jetzt synchronisieren", "Cargando…": "Lädt…", "Código de invitación (opcional)": "Einladungscode (optional)", "Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.": "Wenn du in einen Haushalt eingeladen wurdest, gib den Code ein: Du musst den Zugang nicht bezahlen.", "Ese código no es válido o ya venció.": "Dieser Code ist ungültig oder abgelaufen."}, "it": {"Tus finanzas, claras y en orden": "Le tue finanze, chiare e in ordine", "Acceso privado": "Accesso privato", "Plata Clara es de acceso privado. Para usarla, primero gestiona tu acceso con un ": "Plata Clara è ad accesso privato. Per usarla, prima gestisci il tuo accesso con un ", "pago único": "pagamento unico", ". Cuando recibamos tu pago te daremos permiso con tu correo y podrás crear tu cuenta.": ". Quando riceveremo il pagamento, abiliteremo la tua email e potrai creare il tuo account.", "Gestionar mi acceso": "Gestisci il mio accesso", "Pídele el acceso a quien te compartió este enlace.": "Chiedi l'accesso a chi ti ha condiviso questo link.", "Ya me dieron acceso: crear mi cuenta": "Ho l'accesso: crea il mio account", "Ya tengo cuenta: ingresar": "Ho un account: accedi", "Términos y Condiciones": "Termini e Condizioni", "Términos": "Termini", "Política de Privacidad": "Informativa sulla privacy", "Privacidad": "Privacy", " y la ": " e l'", "Recuperar contraseña": "Recupera la password", "Crear cuenta": "Crea account", "Ingresar": "Accedi", "Te enviaremos un enlace a tu correo.": "Ti invieremo un link via email.", "Tus datos se guardan en la nube y los ves en todos tus dispositivos.": "I tuoi dati sono salvati nel cloud e li vedi su tutti i tuoi dispositivi.", "Nombre": "Nome", "Apellido": "Cognome", "Género": "Genere", "Elige una opción": "Scegli un'opzione", "Femenino": "Femminile", "Masculino": "Maschile", "Otro": "Altro", "Prefiero no decirlo": "Preferisco non dirlo", "Fecha de nacimiento": "Data di nascita", "Correo de tu mamá, papá o tutor": "Email di tua madre, tuo padre o tutore", "Tienes menos de 14 años: le enviaremos un aviso para que autorice que uses la app. Sin su permiso no podrás entrar.": "Hai meno di 14 anni: invieremo loro un avviso per autorizzarti a usare l'app. Senza il loro permesso non potrai entrare.", "Correo": "Email", "Usa el mismo correo con el que gestionaste tu acceso.": "Usa la stessa email con cui hai gestito il tuo accesso.", "Confirma tu correo": "Conferma la tua email", "Crea una contraseña para la app": "Crea una password per l'app", "Contraseña": "Password", "Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.": "Minimo 8 caratteri. Diversa dalla password della tua email.", "Confirma la contraseña": "Conferma la password", "He leído y acepto los ": "Ho letto e accetto i ", ". Si tengo menos de 18 años, mi mamá, papá o tutor sabe que uso la app.": ". Se ho meno di 18 anni, mia madre, mio padre o il mio tutore sa che uso l'app.", "Enviar enlace": "Invia link", "Volver": "Indietro", "Ya tengo cuenta": "Ho già un account", "No tengo cuenta": "Non ho un account", "Olvidé mi contraseña": "Ho dimenticato la password", "Completa todos tus datos.": "Compila tutti i tuoi dati.", "Los correos no coinciden.": "Le email non coincidono.", "La contraseña debe tener al menos 8 caracteres.": "La password deve avere almeno 8 caratteri.", "Las contraseñas no coinciden.": "Le password non coincidono.", "Escribe un correo válido de tu mamá, papá o tutor.": "Inserisci un'email valida di tua madre, tuo padre o tutore.", "El correo de tu mamá, papá o tutor debe ser distinto al tuyo.": "L'email di tua madre, tuo padre o tutore deve essere diversa dalla tua.", "Debes aceptar los Términos y la Política de Privacidad.": "Devi accettare i Termini e l'Informativa sulla privacy.", "Listo. Revisa tu correo.": "Fatto. Controlla la tua email.", "Te enviamos un correo para confirmar tu cuenta. Al entrar, avisaremos a tu mamá, papá o tutor para que autorice.": "Ti abbiamo inviato un'email per confermare l'account. Quando accedi, avviseremo tua madre, tuo padre o tutore per l'autorizzazione.", "Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.": "Ti abbiamo inviato un'email. Tocca il link per confermare e poi accedi.", "Ese correo todavía no tiene acceso. Primero gestiona tu acceso con un pago único.": "Questa email non ha ancora accesso. Prima gestisci l'accesso con un pagamento unico.", "Correo o contraseña incorrectos.": "Email o password errati.", "Ese correo ya tiene cuenta. Ingresa con tu contraseña.": "Questa email ha già un account. Accedi con la tua password.", "La contraseña debe tener al menos 6 caracteres.": "La password deve avere almeno 6 caratteri.", "Demasiados intentos. Espera unos minutos.": "Troppi tentativi. Attendi qualche minuto.", "Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.": "Conferma la tua email con il link che ti abbiamo inviato e accedi di nuovo.", "Sin conexión. Revisa tu internet.": "Nessuna connessione. Controlla internet.", "No se pudo completar. Intenta de nuevo.": "Impossibile completare. Riprova.", "No autorizado": "Non autorizzato", "Tu mamá, papá o tutor no autorizó el uso de la app, así que no puedes entrar.": "Tua madre, tuo padre o tutore non ha autorizzato l'app, quindi non puoi entrare.", "Cerrar sesión": "Esci", "Cerrar": "Chiudi", "No se pudo verificar": "Impossibile verificare", "Revisa tu internet e inténtalo de nuevo.": "Controlla internet e riprova.", "Reintentar": "Riprova", "Falta el permiso de tus padres": "Manca il permesso dei tuoi genitori", "Enviamos un aviso a ": "Abbiamo inviato un avviso a ", ". Cuando autorice, toca “Ya autorizaron”.": ". Quando autorizzano, tocca “Hanno autorizzato”.", "Ya autorizaron, entrar": "Hanno autorizzato, entra", "Reenviar el aviso": "Reinvia l'avviso", "Todavía no hay respuesta de tus padres.": "Nessuna risposta dai tuoi genitori.", "Aviso enviado. Revisa que le llegue (también en spam).": "Avviso inviato. Controlla che arrivi (anche nello spam).", "Espera un par de minutos para reenviar.": "Attendi un paio di minuti per reinviare.", "No se pudo enviar. Intenta de nuevo.": "Invio non riuscito. Riprova.", "Autorización": "Autorizzazione", "Un momento…": "Un momento…", "Enlace no válido": "Link non valido", "Este enlace venció o ya se usó. Pídele a tu hijo/a que reenvíe el aviso desde la app.": "Questo link è scaduto o è già stato usato. Chiedi a tuo figlio/a di reinviare l'avviso dall'app.", "¿Autorizas el uso de Plata Clara?": "Autorizzi l'uso di Plata Clara?", " quiere usar Plata Clara, una app de finanzas personales. Como tiene menos de 14 años, necesitamos tu permiso. Se guardarán sus datos de registro y los movimientos de dinero que anote. Puedes leer los ": " vuole usare Plata Clara, un'app di finanze personali. Avendo meno di 14 anni, serve il tuo permesso. Verranno salvati i dati di registrazione e i movimenti di denaro inseriti. Puoi leggere i ", "Sí, autorizo": "Sì, autorizzo", "No autorizo": "Non autorizzo", "Listo, autorizado": "Fatto, autorizzato", "Respuesta enviada": "Risposta inviata", "Ya puede entrar a la app.": "Ora può entrare nell'app.", "No se permitirá el uso de la app.": "L'uso dell'app non sarà consentito.", " Puedes cerrar esta página.": " Puoi chiudere questa pagina.", "Sin conexión. Intenta de nuevo.": "Nessuna connessione. Riprova.", "Sin conexión": "Nessuna connessione", "Revisa tu internet y abre el enlace de nuevo.": "Controlla internet e riapri il link.", "Tu cuenta": "Il tuo account", "Sincronizar ahora": "Sincronizza ora", "Cargando…": "Caricamento…", "Código de invitación (opcional)": "Codice di invito (facoltativo)", "Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.": "Se sei stato invitato in una famiglia, inserisci il codice: non devi pagare l'accesso.", "Ese código no es válido o ya venció.": "Questo codice non è valido o è scaduto."}}, TR_RE = {};
  var TR2 = {"en":{"Estamos en mantenimiento":"We are under maintenance","Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.":"Your account has not been deleted. Try again in a few minutes.","Tus cambios siguen en este dispositivo y se subirán al terminar.":"Your changes are still on this device and will upload when it ends.","Tus datos siguen en este dispositivo.":"Your data is still on this device.","Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?":"Changes that are not in your account will be erased from this device. This cannot be undone. Continue?","No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.":"Could not sign out. Check your internet and try again.","Hay cambios en otro dispositivo":"There are changes on another device","Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.":"Your account has changes without a compatible edit history. Check which version to keep before continuing.","Solo en este dispositivo (":"Only on this device (","Solo en tu cuenta (":"Only in your account (","Ninguno (pueden ser ediciones o borrados).":"None (they may be edits or deletions).","Conservar los de este dispositivo":"Keep the ones on this device","Usar los de mi cuenta":"Use the ones in my account","Decidir después":"Decide later","Descargar copia de este dispositivo":"Download a copy from this device","Descargar copia de mi cuenta":"Download a copy from my account","Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.":"What you don't choose is replaced. You can download a copy first: the file is not encrypted, so keep it somewhere safe. If you decide later, your changes stay on this device and are not uploaded.","Hay datos de otra cuenta":"There is data from another account","Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con ":"This device has data from another Plata Clara account. It will not be mixed with ","Cerrar sesión y volver a la otra cuenta":"Sign out and go back to the other account","Borrar esos datos de aquí y usar esta cuenta":"Erase that data from here and use this account","Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?":"The other account's data will be erased from this device, including changes not uploaded. Continue?","Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.":"To keep it, sign out and sign in with the previous account: it will upload to that account.","Importar copia":"Import copy","¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.":"Merge this copy with your account? What you deleted afterwards will not reappear.","Conéctate y espera a que termine la sincronización antes de importar esta copia.":"Connect and wait for syncing to finish before importing this copy.","Esta copia es de otra cuenta. No se importó nada.":"This copy belongs to another account. Nothing was imported.","La copia no es válida. No se importó nada.":"The copy is not valid. Nothing was imported.","Esta copia ya estaba incluida en tu cuenta.":"This copy was already included in your account.","Copia juntada con tu cuenta.":"Copy merged with your account.","La copia se juntó en este dispositivo y se subirá después.":"The copy was merged on this device and will upload later.","No cerramos tu sesión":"We did not sign you out","Estamos en mantenimiento y no podemos comprobar tu cuenta.":"We are under maintenance and cannot check your account.","No hay conexión a internet.":"There is no internet connection.","Todavía no se pudo verificar el acceso a tu cuenta.":"Access to your account could not be verified yet.","No se pudo sincronizar con tu cuenta.":"Could not sync with your account.","Todavía hay cambios subiendo a tu cuenta.":"Some changes are still uploading to your account.","Cambios sin subir: ":"Changes not uploaded: ","Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.":"If you sign out now, anything not in your account will be lost.","Seguir esperando":"Keep waiting","Cerrar sesión y descartar los cambios":"Sign out and discard the changes"},"pt":{"Estamos en mantenimiento":"Estamos em manutenção","Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.":"Sua conta não foi apagada. Tente novamente em alguns minutos.","Tus cambios siguen en este dispositivo y se subirán al terminar.":"Suas alterações continuam neste dispositivo e serão enviadas ao terminar.","Tus datos siguen en este dispositivo.":"Seus dados continuam neste dispositivo.","Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?":"As alterações que não estiverem na sua conta serão apagadas deste dispositivo. Não é possível desfazer. Continuar?","No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.":"Não foi possível sair. Verifique sua internet e tente novamente.","Hay cambios en otro dispositivo":"Há alterações em outro dispositivo","Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.":"Sua conta tem alterações sem histórico de edição compatível. Verifique qual versão manter antes de continuar.","Solo en este dispositivo (":"Só neste dispositivo (","Solo en tu cuenta (":"Só na sua conta (","Ninguno (pueden ser ediciones o borrados).":"Nenhum (podem ser edições ou exclusões).","Conservar los de este dispositivo":"Manter os deste dispositivo","Usar los de mi cuenta":"Usar os da minha conta","Decidir después":"Decidir depois","Descargar copia de este dispositivo":"Baixar cópia deste dispositivo","Descargar copia de mi cuenta":"Baixar cópia da minha conta","Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.":"O que você não escolher será substituído. Antes, você pode baixar uma cópia: o arquivo não é criptografado, guarde-o em um lugar seguro. Se decidir depois, suas alterações continuam neste dispositivo e não são enviadas.","Hay datos de otra cuenta":"Há dados de outra conta","Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con ":"Este dispositivo tem dados de outra conta do Plata Clara. Eles não serão misturados com ","Cerrar sesión y volver a la otra cuenta":"Sair e voltar para a outra conta","Borrar esos datos de aquí y usar esta cuenta":"Apagar esses dados daqui e usar esta conta","Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?":"Os dados da outra conta serão apagados deste dispositivo, incluindo alterações não enviadas. Continuar?","Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.":"Para não perdê-los, saia e entre com a conta anterior: serão enviados para essa conta.","Importar copia":"Importar cópia","¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.":"Juntar esta cópia com sua conta? O que você apagou depois não reaparecerá.","Conéctate y espera a que termine la sincronización antes de importar esta copia.":"Conecte-se e aguarde a sincronização terminar antes de importar esta cópia.","Esta copia es de otra cuenta. No se importó nada.":"Esta cópia é de outra conta. Nada foi importado.","La copia no es válida. No se importó nada.":"A cópia não é válida. Nada foi importado.","Esta copia ya estaba incluida en tu cuenta.":"Esta cópia já estava incluída na sua conta.","Copia juntada con tu cuenta.":"Cópia juntada à sua conta.","La copia se juntó en este dispositivo y se subirá después.":"A cópia foi juntada neste dispositivo e será enviada depois.","No cerramos tu sesión":"Não encerramos sua sessão","Estamos en mantenimiento y no podemos comprobar tu cuenta.":"Estamos em manutenção e não podemos verificar sua conta.","No hay conexión a internet.":"Não há conexão com a internet.","Todavía no se pudo verificar el acceso a tu cuenta.":"Ainda não foi possível verificar o acesso à sua conta.","No se pudo sincronizar con tu cuenta.":"Não foi possível sincronizar com sua conta.","Todavía hay cambios subiendo a tu cuenta.":"Ainda há alterações sendo enviadas para sua conta.","Cambios sin subir: ":"Alterações não enviadas: ","Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.":"Se sair agora, o que não estiver na sua conta será perdido.","Seguir esperando":"Continuar esperando","Cerrar sesión y descartar los cambios":"Sair e descartar as alterações"},"fr":{"Estamos en mantenimiento":"Maintenance en cours","Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.":"Ton compte n'a pas été supprimé. Réessaie dans quelques minutes.","Tus cambios siguen en este dispositivo y se subirán al terminar.":"Tes modifications restent sur cet appareil et seront envoyées à la fin.","Tus datos siguen en este dispositivo.":"Tes données restent sur cet appareil.","Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?":"Les modifications absentes de ton compte seront effacées de cet appareil. C'est irréversible. Continuer ?","No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.":"Déconnexion impossible. Vérifie ton internet et réessaie.","Hay cambios en otro dispositivo":"Il y a des modifications sur un autre appareil","Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.":"Ton compte contient des modifications sans historique compatible. Vérifie quelle version garder avant de continuer.","Solo en este dispositivo (":"Seulement sur cet appareil (","Solo en tu cuenta (":"Seulement dans ton compte (","Ninguno (pueden ser ediciones o borrados).":"Aucun (il peut s'agir de modifications ou de suppressions).","Conservar los de este dispositivo":"Garder ceux de cet appareil","Usar los de mi cuenta":"Utiliser ceux de mon compte","Decidir después":"Décider plus tard","Descargar copia de este dispositivo":"Télécharger une copie de cet appareil","Descargar copia de mi cuenta":"Télécharger une copie de mon compte","Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.":"Ce que tu ne choisis pas est remplacé. Tu peux d'abord télécharger une copie : le fichier n'est pas chiffré, garde-le en lieu sûr. Si tu décides plus tard, tes modifications restent sur cet appareil et ne sont pas envoyées.","Hay datos de otra cuenta":"Il y a des données d'un autre compte","Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con ":"Cet appareil contient des données d'un autre compte Plata Clara. Elles ne seront pas mélangées avec ","Cerrar sesión y volver a la otra cuenta":"Me déconnecter et revenir à l'autre compte","Borrar esos datos de aquí y usar esta cuenta":"Effacer ces données d'ici et utiliser ce compte","Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?":"Les données de l'autre compte seront effacées de cet appareil, y compris les modifications non envoyées. Continuer ?","Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.":"Pour ne pas les perdre, déconnecte-toi et connecte-toi avec le compte précédent : elles y seront envoyées.","Importar copia":"Importer une copie","¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.":"Fusionner cette copie avec ton compte ? Ce que tu as supprimé ensuite ne réapparaîtra pas.","Conéctate y espera a que termine la sincronización antes de importar esta copia.":"Connecte-toi et attends la fin de la synchronisation avant d'importer cette copie.","Esta copia es de otra cuenta. No se importó nada.":"Cette copie appartient à un autre compte. Rien n'a été importé.","La copia no es válida. No se importó nada.":"La copie n'est pas valide. Rien n'a été importé.","Esta copia ya estaba incluida en tu cuenta.":"Cette copie était déjà incluse dans ton compte.","Copia juntada con tu cuenta.":"Copie fusionnée avec ton compte.","La copia se juntó en este dispositivo y se subirá después.":"La copie a été fusionnée sur cet appareil et sera envoyée plus tard.","No cerramos tu sesión":"Nous ne t'avons pas déconnecté","Estamos en mantenimiento y no podemos comprobar tu cuenta.":"Une maintenance est en cours et nous ne pouvons pas vérifier ton compte.","No hay conexión a internet.":"Il n'y a pas de connexion internet.","Todavía no se pudo verificar el acceso a tu cuenta.":"L'accès à ton compte n'a pas encore pu être vérifié.","No se pudo sincronizar con tu cuenta.":"Synchronisation avec ton compte impossible.","Todavía hay cambios subiendo a tu cuenta.":"Des modifications sont encore en cours d'envoi vers ton compte.","Cambios sin subir: ":"Modifications non envoyées : ","Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.":"Si tu te déconnectes maintenant, ce qui n'est pas dans ton compte sera perdu.","Seguir esperando":"Continuer à attendre","Cerrar sesión y descartar los cambios":"Me déconnecter et abandonner les modifications"},"de":{"Estamos en mantenimiento":"Wir führen Wartungsarbeiten durch","Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.":"Dein Konto wurde nicht gelöscht. Versuche es in ein paar Minuten erneut.","Tus cambios siguen en este dispositivo y se subirán al terminar.":"Deine Änderungen bleiben auf diesem Gerät und werden danach hochgeladen.","Tus datos siguen en este dispositivo.":"Deine Daten bleiben auf diesem Gerät.","Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?":"Änderungen, die nicht in deinem Konto sind, werden von diesem Gerät gelöscht. Das lässt sich nicht rückgängig machen. Fortfahren?","No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.":"Abmelden fehlgeschlagen. Prüfe dein Internet und versuche es erneut.","Hay cambios en otro dispositivo":"Es gibt Änderungen auf einem anderen Gerät","Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.":"Dein Konto enthält Änderungen ohne kompatiblen Bearbeitungsverlauf. Prüfe, welche Version du behalten willst.","Solo en este dispositivo (":"Nur auf diesem Gerät (","Solo en tu cuenta (":"Nur in deinem Konto (","Ninguno (pueden ser ediciones o borrados).":"Keine (es können Bearbeitungen oder Löschungen sein).","Conservar los de este dispositivo":"Die von diesem Gerät behalten","Usar los de mi cuenta":"Die aus meinem Konto verwenden","Decidir después":"Später entscheiden","Descargar copia de este dispositivo":"Kopie von diesem Gerät herunterladen","Descargar copia de mi cuenta":"Kopie aus meinem Konto herunterladen","Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.":"Was du nicht wählst, wird ersetzt. Du kannst vorher eine Kopie herunterladen: Die Datei ist nicht verschlüsselt, bewahre sie sicher auf. Wenn du später entscheidest, bleiben deine Änderungen auf diesem Gerät und werden nicht hochgeladen.","Hay datos de otra cuenta":"Es gibt Daten eines anderen Kontos","Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con ":"Dieses Gerät enthält Daten eines anderen Plata-Clara-Kontos. Sie werden nicht vermischt mit ","Cerrar sesión y volver a la otra cuenta":"Abmelden und zum anderen Konto zurückkehren","Borrar esos datos de aquí y usar esta cuenta":"Diese Daten hier löschen und dieses Konto verwenden","Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?":"Die Daten des anderen Kontos werden von diesem Gerät gelöscht, auch nicht hochgeladene Änderungen. Fortfahren?","Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.":"Um sie zu behalten, melde dich ab und mit dem vorherigen Konto an: Sie werden dorthin hochgeladen.","Importar copia":"Kopie importieren","¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.":"Diese Kopie mit deinem Konto zusammenführen? Was du danach gelöscht hast, erscheint nicht wieder.","Conéctate y espera a que termine la sincronización antes de importar esta copia.":"Verbinde dich und warte, bis die Synchronisierung fertig ist, bevor du diese Kopie importierst.","Esta copia es de otra cuenta. No se importó nada.":"Diese Kopie gehört zu einem anderen Konto. Es wurde nichts importiert.","La copia no es válida. No se importó nada.":"Die Kopie ist ungültig. Es wurde nichts importiert.","Esta copia ya estaba incluida en tu cuenta.":"Diese Kopie war bereits in deinem Konto enthalten.","Copia juntada con tu cuenta.":"Kopie mit deinem Konto zusammengeführt.","La copia se juntó en este dispositivo y se subirá después.":"Die Kopie wurde auf diesem Gerät zusammengeführt und wird später hochgeladen.","No cerramos tu sesión":"Wir haben dich nicht abgemeldet","Estamos en mantenimiento y no podemos comprobar tu cuenta.":"Wegen Wartungsarbeiten können wir dein Konto nicht prüfen.","No hay conexión a internet.":"Es besteht keine Internetverbindung.","Todavía no se pudo verificar el acceso a tu cuenta.":"Der Zugang zu deinem Konto konnte noch nicht geprüft werden.","No se pudo sincronizar con tu cuenta.":"Synchronisierung mit deinem Konto fehlgeschlagen.","Todavía hay cambios subiendo a tu cuenta.":"Einige Änderungen werden noch in dein Konto hochgeladen.","Cambios sin subir: ":"Nicht hochgeladene Änderungen: ","Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.":"Wenn du dich jetzt abmeldest, geht alles verloren, was nicht in deinem Konto ist.","Seguir esperando":"Weiter warten","Cerrar sesión y descartar los cambios":"Abmelden und Änderungen verwerfen"},"it":{"Estamos en mantenimiento":"Siamo in manutenzione","Tu cuenta no se ha borrado. Vuelve a intentarlo en unos minutos.":"Il tuo account non è stato eliminato. Riprova tra qualche minuto.","Tus cambios siguen en este dispositivo y se subirán al terminar.":"Le modifiche restano su questo dispositivo e verranno caricate al termine.","Tus datos siguen en este dispositivo.":"I tuoi dati restano su questo dispositivo.","Se borrarán de este dispositivo los cambios que no estén en tu cuenta. No se puede deshacer. ¿Continuar?":"Le modifiche non presenti nel tuo account verranno cancellate da questo dispositivo. Non si può annullare. Continuare?","No se pudo cerrar la sesión. Revisa tu internet e inténtalo de nuevo.":"Impossibile uscire. Controlla internet e riprova.","Hay cambios en otro dispositivo":"Ci sono modifiche su un altro dispositivo","Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.":"Il tuo account contiene modifiche senza cronologia compatibile. Controlla quale versione conservare prima di continuare.","Solo en este dispositivo (":"Solo su questo dispositivo (","Solo en tu cuenta (":"Solo nel tuo account (","Ninguno (pueden ser ediciones o borrados).":"Nessuno (possono essere modifiche o eliminazioni).","Conservar los de este dispositivo":"Conserva quelli di questo dispositivo","Usar los de mi cuenta":"Usa quelli del mio account","Decidir después":"Decidi dopo","Descargar copia de este dispositivo":"Scarica una copia di questo dispositivo","Descargar copia de mi cuenta":"Scarica una copia del mio account","Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.":"Ciò che non scegli viene sostituito. Prima puoi scaricare una copia: il file non è cifrato, conservalo in un luogo sicuro. Se decidi dopo, le modifiche restano su questo dispositivo e non vengono caricate.","Hay datos de otra cuenta":"Ci sono dati di un altro account","Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con ":"Questo dispositivo contiene dati di un altro account Plata Clara. Non verranno mescolati con ","Cerrar sesión y volver a la otra cuenta":"Esci e torna all'altro account","Borrar esos datos de aquí y usar esta cuenta":"Cancella quei dati da qui e usa questo account","Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?":"I dati dell'altro account verranno cancellati da questo dispositivo, comprese le modifiche non caricate. Continuare?","Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.":"Per non perderli, esci e accedi con l'account precedente: verranno caricati lì.","Importar copia":"Importa copia","¿Juntar esta copia con tu cuenta? Lo que borraste después no reaparecerá.":"Unire questa copia al tuo account? Ciò che hai eliminato dopo non riapparirà.","Conéctate y espera a que termine la sincronización antes de importar esta copia.":"Connettiti e attendi la fine della sincronizzazione prima di importare questa copia.","Esta copia es de otra cuenta. No se importó nada.":"Questa copia è di un altro account. Non è stato importato nulla.","La copia no es válida. No se importó nada.":"La copia non è valida. Non è stato importato nulla.","Esta copia ya estaba incluida en tu cuenta.":"Questa copia era già inclusa nel tuo account.","Copia juntada con tu cuenta.":"Copia unita al tuo account.","La copia se juntó en este dispositivo y se subirá después.":"La copia è stata unita su questo dispositivo e verrà caricata più tardi.","No cerramos tu sesión":"Non abbiamo chiuso la sessione","Estamos en mantenimiento y no podemos comprobar tu cuenta.":"Siamo in manutenzione e non possiamo controllare il tuo account.","No hay conexión a internet.":"Non c'è connessione a internet.","Todavía no se pudo verificar el acceso a tu cuenta.":"Non è stato ancora possibile verificare l'accesso al tuo account.","No se pudo sincronizar con tu cuenta.":"Impossibile sincronizzare con il tuo account.","Todavía hay cambios subiendo a tu cuenta.":"Alcune modifiche sono ancora in caricamento sul tuo account.","Cambios sin subir: ":"Modifiche non caricate: ","Si cierras sesión ahora, se perderá lo que no esté en tu cuenta.":"Se esci ora, ciò che non è nel tuo account andrà perso.","Seguir esperando":"Continua ad attendere","Cerrar sesión y descartar los cambios":"Esci e scarta le modifiche"}};
  Object.keys(TR2).forEach(function (l) { Object.keys(TR2[l]).forEach(function (k) { TR[l][k] = TR2[l][k]; }); });
  /* Textos de la decisión de edades (13 con correo y verificación pendiente; 14-17 consentimiento propio). */
  var TR_EDADES = {
    en: {
      'Falta la autorización de tu representante': 'Your representative\'s authorization is missing',
      'La solicitud usa el correo ': 'The request uses the email ',
      '. Tu madre, padre o tutor debe responder. Aceptar el correo no habilita la cuenta: también falta verificar su identidad y representación. Mientras tanto, no podrás usar la app.': '. Your mother, father or guardian must reply. Accepting the email does not enable the account: their identity and representation must also be verified. Until then, you will not be able to use the app.',
      'Volver a comprobar': 'Check again',
      'Aceptar registra tu respuesta, pero no habilita la cuenta. Antes de permitir el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. No envíes documentos por correo.': 'Accepting records your answer, but does not enable the account. Before access is allowed, your identity and that you are their mother, father or guardian must be verified. Do not send documents by email.',
      'Registramos tu autorización. Antes de habilitar el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. Esa verificación todavía no está disponible; mientras tanto la cuenta sigue sin acceso. No envíes documentos por correo.': 'We recorded your authorization. Before access is enabled, your identity and that you are their mother, father or guardian must be verified. That verification is not available yet; until then the account remains without access. Do not send documents by email.',
      'Aún falta un paso': 'One step is still missing',
      'Tu madre, padre o tutor respondió que sí. Antes de habilitar la cuenta hay que verificar su identidad y que es tu representante. Esa verificación todavía no está disponible, así que por ahora no puedes usar la app. Tus datos no se han borrado.': 'Your mother, father or guardian said yes. Before the account is enabled, their identity and that they are your representative must be verified. That verification is not available yet, so for now you cannot use the app. Your data has not been deleted.',
      'No envíes documentos ni contraseñas por correo.': 'Do not send documents or passwords by email.',
      'Tienes 13 años: le enviaremos un correo para que acepte o rechace.': 'You are 13: we will send them an email so they can accept or decline.',
      'Antes de crear la cuenta:': 'Before creating the account:',
      ' la verificación de tu representante todavía no está disponible. Aunque acepte el correo, eso no habilitará el acceso. Hasta completar ambos pasos no podrás usar la app.': ' verification of your representative is not available yet. Even if they accept the email, that will not enable access. Until both steps are completed you will not be able to use the app.',
      'Disponible desde los 13 años. Si tienes 13 años, necesitas autorización de tu madre, padre o tutor.': 'Available from age 13. If you are 13, you need authorization from your mother, father or guardian.',
      'Plata Clara está disponible desde los 13 años.': 'Plata Clara is available from age 13.',
      'Actualizamos los Términos': 'We updated the Terms',
      'Hay una nueva versión de los Términos y Condiciones (': 'There is a new version of the Terms and Conditions (',
      '). Cambió la sección 2, «Quién puede usarla»: de 14 a 17 años la cuenta se crea con consentimiento propio, sin pedir el correo de la madre, padre o tutor; a los 13 años, aceptar por correo no habilita la cuenta hasta verificar a quien autoriza.': '). Section 2, "Who can use it", changed: from 14 to 17 the account is created with the user\'s own consent, without asking for the email of their mother, father or guardian; at 13, accepting by email does not enable the account until the person who authorizes is verified.',
      'Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.': 'Your previous acceptance is kept as you gave it. This notice does not record any new acceptance.',
      'Leer los Términos ': 'Read the Terms ',
      'Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».': 'If you do not agree, you can download your data from Settings ("Download backup") or delete your account from "Your account".'
    },
    pt: {
      'Falta la autorización de tu representante': 'Falta a autorização do seu responsável',
      'La solicitud usa el correo ': 'A solicitação usa o e-mail ',
      '. Tu madre, padre o tutor debe responder. Aceptar el correo no habilita la cuenta: también falta verificar su identidad y representación. Mientras tanto, no podrás usar la app.': '. Sua mãe, pai ou responsável deve responder. Aceitar o e-mail não habilita a conta: também falta verificar a identidade e a representação dessa pessoa. Enquanto isso, você não poderá usar o app.',
      'Volver a comprobar': 'Verificar de novo',
      'Aceptar registra tu respuesta, pero no habilita la cuenta. Antes de permitir el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. No envíes documentos por correo.': 'Aceitar registra a sua resposta, mas não habilita a conta. Antes de permitir o acesso, falta verificar a sua identidade e que você é a mãe, o pai ou o responsável. Não envie documentos por e-mail.',
      'Registramos tu autorización. Antes de habilitar el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. Esa verificación todavía no está disponible; mientras tanto la cuenta sigue sin acceso. No envíes documentos por correo.': 'Registramos a sua autorização. Antes de habilitar o acesso, falta verificar a sua identidade e que você é a mãe, o pai ou o responsável. Essa verificação ainda não está disponível; enquanto isso, a conta continua sem acesso. Não envie documentos por e-mail.',
      'Aún falta un paso': 'Ainda falta um passo',
      'Tu madre, padre o tutor respondió que sí. Antes de habilitar la cuenta hay que verificar su identidad y que es tu representante. Esa verificación todavía no está disponible, así que por ahora no puedes usar la app. Tus datos no se han borrado.': 'Sua mãe, pai ou responsável respondeu que sim. Antes de habilitar a conta, é preciso verificar a identidade dessa pessoa e que ela é sua representante. Essa verificação ainda não está disponível, por isso, por enquanto, você não pode usar o app. Seus dados não foram apagados.',
      'No envíes documentos ni contraseñas por correo.': 'Não envie documentos nem senhas por e-mail.',
      'Tienes 13 años: le enviaremos un correo para que acepte o rechace.': 'Você tem 13 anos: enviaremos um e-mail para que aceite ou recuse.',
      'Antes de crear la cuenta:': 'Antes de criar a conta:',
      ' la verificación de tu representante todavía no está disponible. Aunque acepte el correo, eso no habilitará el acceso. Hasta completar ambos pasos no podrás usar la app.': ' a verificação do seu responsável ainda não está disponível. Mesmo que aceite o e-mail, isso não habilitará o acesso. Até concluir as duas etapas, você não poderá usar o app.',
      'Disponible desde los 13 años. Si tienes 13 años, necesitas autorización de tu madre, padre o tutor.': 'Disponível a partir dos 13 anos. Se você tem 13 anos, precisa da autorização da sua mãe, pai ou responsável.',
      'Plata Clara está disponible desde los 13 años.': 'O Plata Clara está disponível a partir dos 13 anos.',
      'Actualizamos los Términos': 'Atualizamos os Termos',
      'Hay una nueva versión de los Términos y Condiciones (': 'Há uma nova versão dos Termos e Condições (',
      '). Cambió la sección 2, «Quién puede usarla»: de 14 a 17 años la cuenta se crea con consentimiento propio, sin pedir el correo de la madre, padre o tutor; a los 13 años, aceptar por correo no habilita la cuenta hasta verificar a quien autoriza.': '). A seção 2, «Quem pode usar», mudou: de 14 a 17 anos a conta é criada com consentimento próprio, sem pedir o e-mail da mãe, pai ou responsável; aos 13 anos, aceitar por e-mail não habilita a conta até verificar quem autoriza.',
      'Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.': 'A sua aceitação anterior é mantida como você a deu. Este aviso não registra nenhuma aceitação nova.',
      'Leer los Términos ': 'Ler os Termos ',
      'Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».': 'Se você não concordar, pode baixar seus dados em Ajustes («Baixar backup») ou excluir sua conta em «Sua conta».'
    },
    fr: {
      'Falta la autorización de tu representante': 'Il manque l\'autorisation de ton représentant',
      'La solicitud usa el correo ': 'La demande utilise l\'e-mail ',
      '. Tu madre, padre o tutor debe responder. Aceptar el correo no habilita la cuenta: también falta verificar su identidad y representación. Mientras tanto, no podrás usar la app.': '. Ta mère, ton père ou ton tuteur doit répondre. Accepter l\'e-mail n\'active pas le compte : il faut aussi vérifier son identité et sa qualité de représentant. En attendant, tu ne pourras pas utiliser l\'app.',
      'Volver a comprobar': 'Vérifier à nouveau',
      'Aceptar registra tu respuesta, pero no habilita la cuenta. Antes de permitir el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. No envíes documentos por correo.': 'Accepter enregistre ta réponse, mais n\'active pas le compte. Avant d\'autoriser l\'accès, il faut vérifier ton identité et que tu es sa mère, son père ou son tuteur. N\'envoie pas de documents par e-mail.',
      'Registramos tu autorización. Antes de habilitar el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. Esa verificación todavía no está disponible; mientras tanto la cuenta sigue sin acceso. No envíes documentos por correo.': 'Nous avons enregistré ton autorisation. Avant d\'activer l\'accès, il faut vérifier ton identité et que tu es sa mère, son père ou son tuteur. Cette vérification n\'est pas encore disponible ; en attendant, le compte reste sans accès. N\'envoie pas de documents par e-mail.',
      'Aún falta un paso': 'Il reste une étape',
      'Tu madre, padre o tutor respondió que sí. Antes de habilitar la cuenta hay que verificar su identidad y que es tu representante. Esa verificación todavía no está disponible, así que por ahora no puedes usar la app. Tus datos no se han borrado.': 'Ta mère, ton père ou ton tuteur a répondu oui. Avant d\'activer le compte, il faut vérifier son identité et qu\'il est ton représentant. Cette vérification n\'est pas encore disponible, donc pour l\'instant tu ne peux pas utiliser l\'app. Tes données n\'ont pas été supprimées.',
      'No envíes documentos ni contraseñas por correo.': 'N\'envoie ni documents ni mots de passe par e-mail.',
      'Tienes 13 años: le enviaremos un correo para que acepte o rechace.': 'Tu as 13 ans : nous enverrons un e-mail à ton représentant pour qu\'il accepte ou refuse.',
      'Antes de crear la cuenta:': 'Avant de créer le compte :',
      ' la verificación de tu representante todavía no está disponible. Aunque acepte el correo, eso no habilitará el acceso. Hasta completar ambos pasos no podrás usar la app.': ' la vérification de ton représentant n\'est pas encore disponible. Même s\'il accepte l\'e-mail, cela n\'activera pas l\'accès. Tant que les deux étapes ne sont pas terminées, tu ne pourras pas utiliser l\'app.',
      'Disponible desde los 13 años. Si tienes 13 años, necesitas autorización de tu madre, padre o tutor.': 'Disponible à partir de 13 ans. Si tu as 13 ans, tu as besoin de l\'autorisation de ta mère, ton père ou ton tuteur.',
      'Plata Clara está disponible desde los 13 años.': 'Plata Clara est disponible à partir de 13 ans.',
      'Actualizamos los Términos': 'Nous avons mis à jour les Conditions',
      'Hay una nueva versión de los Términos y Condiciones (': 'Il existe une nouvelle version des Conditions générales (',
      '). Cambió la sección 2, «Quién puede usarla»: de 14 a 17 años la cuenta se crea con consentimiento propio, sin pedir el correo de la madre, padre o tutor; a los 13 años, aceptar por correo no habilita la cuenta hasta verificar a quien autoriza.': '). La section 2, « Qui peut l\'utiliser », a changé : de 14 à 17 ans, le compte est créé avec ton propre consentement, sans demander l\'e-mail de ta mère, ton père ou ton tuteur ; à 13 ans, accepter par e-mail n\'active pas le compte tant que la personne qui autorise n\'est pas vérifiée.',
      'Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.': 'Ton acceptation précédente est conservée telle que tu l\'as donnée. Cet avis n\'enregistre aucune nouvelle acceptation.',
      'Leer los Términos ': 'Lire les Conditions ',
      'Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».': 'Si tu n\'es pas d\'accord, tu peux télécharger tes données dans Réglages (« Télécharger la sauvegarde ») ou supprimer ton compte dans « Ton compte ».'
    },
    de: {
      'Falta la autorización de tu representante': 'Die Zustimmung deiner gesetzlichen Vertretung fehlt',
      'La solicitud usa el correo ': 'Die Anfrage nutzt die E-Mail ',
      '. Tu madre, padre o tutor debe responder. Aceptar el correo no habilita la cuenta: también falta verificar su identidad y representación. Mientras tanto, no podrás usar la app.': '. Deine Mutter, dein Vater oder Vormund muss antworten. Die Zustimmung per E-Mail schaltet das Konto nicht frei: Auch Identität und Vertretungsbefugnis müssen geprüft werden. Bis dahin kannst du die App nicht nutzen.',
      'Volver a comprobar': 'Erneut prüfen',
      'Aceptar registra tu respuesta, pero no habilita la cuenta. Antes de permitir el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. No envíes documentos por correo.': 'Mit der Zustimmung wird deine Antwort gespeichert, das Konto aber nicht freigeschaltet. Vor dem Zugang müssen deine Identität und deine Rolle als Mutter, Vater oder Vormund geprüft werden. Sende keine Dokumente per E-Mail.',
      'Registramos tu autorización. Antes de habilitar el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. Esa verificación todavía no está disponible; mientras tanto la cuenta sigue sin acceso. No envíes documentos por correo.': 'Wir haben deine Zustimmung gespeichert. Vor der Freischaltung müssen deine Identität und deine Rolle als Mutter, Vater oder Vormund geprüft werden. Diese Prüfung ist noch nicht verfügbar; bis dahin bleibt das Konto ohne Zugang. Sende keine Dokumente per E-Mail.',
      'Aún falta un paso': 'Ein Schritt fehlt noch',
      'Tu madre, padre o tutor respondió que sí. Antes de habilitar la cuenta hay que verificar su identidad y que es tu representante. Esa verificación todavía no está disponible, así que por ahora no puedes usar la app. Tus datos no se han borrado.': 'Deine Mutter, dein Vater oder Vormund hat zugestimmt. Vor der Freischaltung müssen Identität und Vertretungsbefugnis geprüft werden. Diese Prüfung ist noch nicht verfügbar, daher kannst du die App vorerst nicht nutzen. Deine Daten wurden nicht gelöscht.',
      'No envíes documentos ni contraseñas por correo.': 'Sende weder Dokumente noch Passwörter per E-Mail.',
      'Tienes 13 años: le enviaremos un correo para que acepte o rechace.': 'Du bist 13: Wir senden ihnen eine E-Mail, damit sie zustimmen oder ablehnen.',
      'Antes de crear la cuenta:': 'Bevor du das Konto erstellst:',
      ' la verificación de tu representante todavía no está disponible. Aunque acepte el correo, eso no habilitará el acceso. Hasta completar ambos pasos no podrás usar la app.': ' Die Prüfung deiner gesetzlichen Vertretung ist noch nicht verfügbar. Auch eine Zustimmung per E-Mail schaltet den Zugang nicht frei. Bis beide Schritte abgeschlossen sind, kannst du die App nicht nutzen.',
      'Disponible desde los 13 años. Si tienes 13 años, necesitas autorización de tu madre, padre o tutor.': 'Verfügbar ab 13 Jahren. Wenn du 13 bist, brauchst du die Zustimmung deiner Mutter, deines Vaters oder Vormunds.',
      'Plata Clara está disponible desde los 13 años.': 'Plata Clara ist ab 13 Jahren verfügbar.',
      'Actualizamos los Términos': 'Wir haben die Nutzungsbedingungen aktualisiert',
      'Hay una nueva versión de los Términos y Condiciones (': 'Es gibt eine neue Version der Nutzungsbedingungen (',
      '). Cambió la sección 2, «Quién puede usarla»: de 14 a 17 años la cuenta se crea con consentimiento propio, sin pedir el correo de la madre, padre o tutor; a los 13 años, aceptar por correo no habilita la cuenta hasta verificar a quien autoriza.': '). Abschnitt 2, „Wer sie nutzen darf“, wurde geändert: Mit 14 bis 17 Jahren wird das Konto mit eigener Einwilligung erstellt, ohne die E-Mail von Mutter, Vater oder Vormund; mit 13 Jahren schaltet eine Zustimmung per E-Mail das Konto erst frei, wenn die zustimmende Person geprüft ist.',
      'Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.': 'Deine frühere Zustimmung bleibt so erhalten, wie du sie gegeben hast. Dieser Hinweis speichert keine neue Zustimmung.',
      'Leer los Términos ': 'Nutzungsbedingungen lesen ',
      'Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».': 'Wenn du nicht einverstanden bist, kannst du deine Daten unter Einstellungen („Sicherung herunterladen“) herunterladen oder dein Konto unter „Dein Konto“ löschen.'
    },
    it: {
      'Falta la autorización de tu representante': 'Manca l\'autorizzazione del tuo rappresentante',
      'La solicitud usa el correo ': 'La richiesta usa l\'email ',
      '. Tu madre, padre o tutor debe responder. Aceptar el correo no habilita la cuenta: también falta verificar su identidad y representación. Mientras tanto, no podrás usar la app.': '. Tua madre, tuo padre o il tutore deve rispondere. Accettare l\'email non abilita l\'account: bisogna anche verificare la sua identità e la rappresentanza. Nel frattempo non potrai usare l\'app.',
      'Volver a comprobar': 'Controlla di nuovo',
      'Aceptar registra tu respuesta, pero no habilita la cuenta. Antes de permitir el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. No envíes documentos por correo.': 'Accettare registra la tua risposta, ma non abilita l\'account. Prima di consentire l\'accesso, bisogna verificare la tua identità e che sei sua madre, suo padre o il tutore. Non inviare documenti via email.',
      'Registramos tu autorización. Antes de habilitar el acceso, falta verificar tu identidad y que eres su madre, padre o tutor. Esa verificación todavía no está disponible; mientras tanto la cuenta sigue sin acceso. No envíes documentos por correo.': 'Abbiamo registrato la tua autorizzazione. Prima di abilitare l\'accesso, bisogna verificare la tua identità e che sei sua madre, suo padre o il tutore. Questa verifica non è ancora disponibile; nel frattempo l\'account resta senza accesso. Non inviare documenti via email.',
      'Aún falta un paso': 'Manca ancora un passaggio',
      'Tu madre, padre o tutor respondió que sí. Antes de habilitar la cuenta hay que verificar su identidad y que es tu representante. Esa verificación todavía no está disponible, así que por ahora no puedes usar la app. Tus datos no se han borrado.': 'Tua madre, tuo padre o il tutore ha risposto di sì. Prima di abilitare l\'account bisogna verificare la sua identità e che è il tuo rappresentante. Questa verifica non è ancora disponibile, quindi per ora non puoi usare l\'app. I tuoi dati non sono stati cancellati.',
      'No envíes documentos ni contraseñas por correo.': 'Non inviare documenti né password via email.',
      'Tienes 13 años: le enviaremos un correo para que acepte o rechace.': 'Hai 13 anni: invieremo loro un\'email per accettare o rifiutare.',
      'Antes de crear la cuenta:': 'Prima di creare l\'account:',
      ' la verificación de tu representante todavía no está disponible. Aunque acepte el correo, eso no habilitará el acceso. Hasta completar ambos pasos no podrás usar la app.': ' la verifica del tuo rappresentante non è ancora disponibile. Anche se accetta l\'email, questo non abiliterà l\'accesso. Finché non completi entrambi i passaggi non potrai usare l\'app.',
      'Disponible desde los 13 años. Si tienes 13 años, necesitas autorización de tu madre, padre o tutor.': 'Disponibile dai 13 anni. Se hai 13 anni, ti serve l\'autorizzazione di tua madre, tuo padre o del tutore.',
      'Plata Clara está disponible desde los 13 años.': 'Plata Clara è disponibile dai 13 anni.',
      'Actualizamos los Términos': 'Abbiamo aggiornato i Termini',
      'Hay una nueva versión de los Términos y Condiciones (': 'C\'è una nuova versione dei Termini e Condizioni (',
      '). Cambió la sección 2, «Quién puede usarla»: de 14 a 17 años la cuenta se crea con consentimiento propio, sin pedir el correo de la madre, padre o tutor; a los 13 años, aceptar por correo no habilita la cuenta hasta verificar a quien autoriza.': '). È cambiata la sezione 2, «Chi può usarla»: dai 14 ai 17 anni l\'account si crea con il proprio consenso, senza chiedere l\'email di madre, padre o tutore; a 13 anni, accettare via email non abilita l\'account finché non si verifica chi autorizza.',
      'Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.': 'La tua accettazione precedente resta com\'era. Questo avviso non registra nessuna nuova accettazione.',
      'Leer los Términos ': 'Leggi i Termini ',
      'Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».': 'Se non sei d\'accordo, puoi scaricare i tuoi dati da Impostazioni («Scarica backup») o eliminare l\'account da «Il tuo account».'
    }
  };
  Object.keys(TR_EDADES).forEach(function (l) { if (TR[l]) Object.keys(TR_EDADES[l]).forEach(function (k) { TR[l][k] = TR_EDADES[l][k]; }); });
  var TR_MIN14 = {"en": {"Plata Clara está disponible desde los 14 años.": "Plata Clara is available from age 14.", "Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "Available from age 14. From 14 to 17, consent must match your capacity and applicable law.", "No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.": "You cannot use the app if you are under 14. Do not send documents by email.", "Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.": "This authorization link belongs to the previous process. Email authorization is no longer requested to create new accounts. You can close this page.", "). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "). The minimum age is now 14. The email of your mother, father or guardian is not requested to create new accounts. From 14 to 17, consent must match your capacity and applicable law."}, "pt": {"Plata Clara está disponible desde los 14 años.": "O Plata Clara está disponível a partir dos 14 anos.", "Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "Disponível a partir dos 14 anos. Dos 14 aos 17 anos, o consentimento deve respeitar a sua capacidade e a legislação aplicável.", "No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.": "Você não pode usar o app com menos de 14 anos. Não envie documentos por e-mail.", "Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.": "Este link de autorização pertence ao processo anterior. Não é mais solicitada autorização por e-mail para criar novas contas. Você pode fechar esta página.", "). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "). A idade mínima agora é de 14 anos completos. Não é solicitado o e-mail da sua mãe, pai ou responsável para criar novas contas. Dos 14 aos 17 anos, o consentimento deve respeitar a sua capacidade e a legislação aplicável."}, "fr": {"Plata Clara está disponible desde los 14 años.": "Plata Clara est disponible à partir de 14 ans.", "Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "Disponible à partir de 14 ans. De 14 à 17 ans, le consentement doit tenir compte de ta capacité et de la réglementation applicable.", "No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.": "Tu ne peux pas utiliser l’app si tu as moins de 14 ans. N’envoie pas de documents par e-mail.", "Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.": "Ce lien d’autorisation appartient à l’ancien processus. Aucune autorisation par e-mail n’est désormais demandée pour créer de nouveaux comptes. Tu peux fermer cette page.", "). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "). L’âge minimum est désormais de 14 ans révolus. L’adresse e-mail de ta mère, de ton père ou de ton tuteur n’est pas demandée pour créer de nouveaux comptes. De 14 à 17 ans, le consentement doit tenir compte de ta capacité et de la réglementation applicable."}, "de": {"Plata Clara está disponible desde los 14 años.": "Plata Clara ist ab 14 Jahren verfügbar.", "Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "Verfügbar ab 14 Jahren. Mit 14 bis 17 Jahren muss deine Einwilligung deiner Einsichtsfähigkeit und dem geltenden Recht entsprechen.", "No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.": "Unter 14 Jahren kannst du die App nicht nutzen. Sende keine Dokumente per E-Mail.", "Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.": "Dieser Zustimmungslink gehört zum bisherigen Verfahren. Für neue Konten wird keine Zustimmung per E-Mail mehr angefordert. Du kannst diese Seite schließen.", "). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "). Das Mindestalter beträgt jetzt 14 vollendete Jahre. Für neue Konten wird keine E-Mail-Adresse deiner Mutter, deines Vaters oder deiner gesetzlichen Vertretung angefordert. Mit 14 bis 17 Jahren muss deine Einwilligung deiner Einsichtsfähigkeit und dem geltenden Recht entsprechen."}, "it": {"Plata Clara está disponible desde los 14 años.": "Plata Clara è disponibile dai 14 anni.", "Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "Disponibile dai 14 anni. Dai 14 ai 17 anni, il consenso deve rispettare la tua capacità e la normativa applicabile.", "No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.": "Non puoi usare l’app se hai meno di 14 anni. Non inviare documenti via email.", "Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.": "Questo link di autorizzazione appartiene alla procedura precedente. Non viene più richiesta l’autorizzazione via email per creare nuovi account. Puoi chiudere questa pagina.", "). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.": "). L’età minima è ora di 14 anni compiuti. Non viene richiesta l’email di tua madre, tuo padre o tutore per creare nuovi account. Dai 14 ai 17 anni, il consenso deve rispettare la tua capacità e la normativa applicabile."}};
  Object.keys(TR_MIN14).forEach(function (l) { Object.assign(TR[l] || (TR[l] = {}), TR_MIN14[l]); });
  function tr(s) {
    var l = (document.documentElement.lang || 'es').slice(0, 2), d = TR[l];
    if (!d || typeof s !== 'string') return s;
    if (!TR_RE[l]) TR_RE[l] = new RegExp(Object.keys(d).sort(function (a, b) { return b.length - a.length; }).map(function (k) { return k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|'), 'g');
    return s.replace(TR_RE[l], function (m) { return d[m]; });
  }
  function langPick() {
    var P = window.__pc, L = (P && P.langs) || [], cur = (document.documentElement.lang || 'es').slice(0, 2);
    if (!L.length) return '';
    return '<div class="pc-lg"><select id="pc-lg" aria-label="Idioma / Language">' + L.map(function (x) { return '<option value="' + x.c + '"' + (x.c === cur ? ' selected' : '') + '>' + x.n + '</option>'; }).join('') + '</select></div>';
  }
  function show(html, bind, sticky) {
    css(); close();
    var orig = html; html = tr(html);
    var gate = !user || !!sticky;
    ov = document.createElement('div'); ov.id = 'pc-ov'; if (gate) ov.className = 'gate pc-entry';
    ov.innerHTML = (gate ? '<div class="pc-hero"><div class="pc-logo"><img src="icon.svg" alt="" width="72" height="72"></div><div class="pc-name">Plata Clara</div><div class="pc-tag">' + tr('Tus finanzas, claras y en orden') + '</div>' + langPick() + '<div class="pc-auth-art" aria-hidden="true"><i></i><i></i><i></i></div></div>' : '') +
      '<div class="pc-card pc-auth-card" role="dialog" aria-modal="true" aria-label="Plata Clara">' + html + '</div>';
    if (!gate) ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    document.body.appendChild(ov);
    if (bind) bind(ov);
    var lg = ov.querySelector('#pc-lg');
    if (lg) lg.onchange = function () { if (window.__pc && window.__pc.setLang) { window.__pc.setLang(lg.value); show(orig, bind, sticky); } };
    var f = ov.querySelector('input'); if (f) f.focus();
  }
  function msg(t, kind) { var m = ov && (ov.querySelector('.pc-m[role="status"]') || ov.querySelector('.pc-m')); if (m) { m.textContent = tr(t); m.className = 'pc-m ' + (kind || ''); } }
  function hogaresOn() { return !!(window.PC_FLAGS && window.PC_FLAGS.households === true); }
  function friendly(e) {
    var m = (e && e.message || '').toLowerCase();
    if (m.indexOf('edad_no_permitida') > -1) return 'Plata Clara está disponible desde los 14 años.';
    if (m.indexOf('codigo_invalido') > -1) return 'Ese código no es válido o ya venció.';
    if (m.indexOf('database error saving new user') > -1 || m.indexOf('sin_acceso') > -1) return 'Este correo aún no tiene acceso a la beta privada. Pide acceso a Plata Clara.';
    if (m.indexOf('sending confirmation') > -1 || m.indexOf('not authorized') > -1 || m.indexOf('sending recovery') > -1) return 'No pudimos enviar el correo. Escríbenos para activar tu cuenta.';
        if (m.indexOf('invalid login') > -1) return 'Correo o contraseña incorrectos.';
    if (m.indexOf('already registered') > -1) return 'Ese correo ya tiene cuenta. Ingresa con tu contraseña.';
    if (m.indexOf('password') > -1 && m.indexOf('6') > -1) return 'La contraseña debe tener al menos 6 caracteres.';
    if (m.indexOf('rate limit') > -1 || m.indexOf('too many') > -1) return 'Demasiados intentos. Espera unos minutos.';
    if (m.indexOf('email not confirmed') > -1) return 'Confirma tu correo con el enlace que te enviamos y vuelve a ingresar.';
    if (m.indexOf('fetch') > -1 || m.indexOf('network') > -1) return 'Sin conexión. Revisa tu internet.';
    return 'No se pudo completar. Intenta de nuevo.';
  }

  function age(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
    var p = s.split('-'), date = new Date(+p[0], +p[1] - 1, +p[2]);
    if (date.getFullYear() !== +p[0] || date.getMonth() + 1 !== +p[1] || date.getDate() !== +p[2]) return null;
    var n = new Date(), a = n.getFullYear() - (+p[0]), m = n.getMonth() + 1 - (+p[1]);
    if (m < 0 || (m === 0 && n.getDate() < (+p[2]))) a--;
    return isFinite(a) ? a : null;
  }
  function registrationAgeError(s) {
    var a = age(s);
    if (a == null || a < 0 || a > 120) return 'Completa todos tus datos.';
    return a < 14 ? 'Plata Clara está disponible desde los 14 años.' : '';
  }
  /* Términos: cada versión tiene su archivo inmutable. El registro envía TERMS_VERSION y enlaza a ese texto exacto.
     terminos.html conserva la versión 2026-12-01 mientras el servidor acepte altas de clientes v49 (ver 83a/83b). */
  var TERMS_VERSION = '2026-12-07-14', TERMS_URL = 'terminos-' + TERMS_VERSION + '.html';
  var MAILRE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  function maskMail(e) { var p = String(e || '').split('@'); return p.length === 2 ? p[0].slice(0, 2) + '***@' + p[1] : ''; }
  function callConsent(body, jwt) {
    return fetch(C.SUPABASE_URL + '/functions/v1/parent-consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: C.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + (jwt || C.SUPABASE_ANON_KEY) },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json(); });
  }

  /* ---------- permiso de padres (menores de 14) ---------- */
  function checkConsent(silent) {
    consentOK = false;
    var seq = ++consentSeq;
    if (!user || !sb) return Promise.resolve(false);
    var uid = user.id;
    return Promise.all([
      sb.rpc('pc_access_status'),
      sb.from('profiles').select('consent_status,parent_email,consent_sent_at,fecha_nacimiento').eq('user_id', uid).maybeSingle()
    ]).then(function (results) {
      var access = results[0], r = results[1];
      if (!user || user.id !== uid || seq !== consentSeq) return false;
      if (isClosed(access.error)) { enterClosed(silent); return false; }
      if (!access.error) { closed = false; clearTimeout(closedTimer); closedTimer = null; }
      if (r.error) {
        if (!silent) waitSheet('error');
        return false;
      }
      var p = r.data, s = p && p.consent_status;
      if (!p) { if (!silent) waitSheet('profile'); return false; }
      if (age(p.fecha_nacimiento) == null || age(p.fecha_nacimiento) < 14) {
        if (!silent) waitSheet('age');
        return false;
      }
      if (s !== 'approved' && s !== 'not_required') {
        if (!silent) waitSheet('error');
        return false;
      }
      if (access.error || !access.data || access.data.allowed !== true) {
        // El servidor decide el acceso: el cambio de edad no elimina los demás controles.
        if (!silent) waitSheet(access.error ? 'error' : 'review', p);
        return false;
      }
      consentOK = true; return true;
    }, function () {
      if (user && user.id === uid && seq === consentSeq && !silent) waitSheet('error');
      return false;
    });
  }
  function waitSheet(s, p) {
    lock();
    var out = function (o) {
      var b = o.querySelector('[data-o]');
      if (b) b.onclick = safeSignOut;
    };
    if (s === 'age') {
      show('<h2>Plata Clara está disponible desde los 14 años.</h2><p>No puedes usar la app con una edad inferior a 14 años. No envíes documentos por correo.</p><button class="pc-l" data-o>Cerrar sesión</button>', out, true);
      return;
    }
    if (s === 'review') {
      show('<h2>Acceso pendiente de revisión</h2><p>El servidor todavía no ha confirmado los requisitos de acceso. No hemos borrado tus datos. La edad mínima es de 14 años cumplidos; si tu perfil está incompleto, solicita ayuda para corregirlo.</p>' +
        '<p>Solicita ayuda en <a href="mailto:plataclaracompany@gmail.com">plataclaracompany@gmail.com</a>. No envíes contraseñas.</p>' +
        '<button class="pc-b" data-r>Volver a comprobar</button><button class="pc-l" data-o>Cerrar sesión</button>', function (o) {
          out(o); o.querySelector('[data-r]').onclick = function () { entering = null; enter(); };
        }, true);
      return;
    }
    if (s === 'profile') {
      show('<h2>Necesitamos completar tu perfil</h2><p>No hemos borrado tus datos. Para recuperar la sincronización necesitamos verificar tu perfil y, cuando corresponda, la autorización de tu padre, madre o tutor.</p>' +
        '<p>Escríbenos a <a href="mailto:plataclaracompany@gmail.com?subject=Completar%20perfil">plataclaracompany@gmail.com</a> desde el correo de tu cuenta. También puedes solicitar ayuda para eliminarla. No envíes tu contraseña.</p>' +
        '<button class="pc-b" data-r>Volver a comprobar</button>' +
        (getMark().uid === user.id ? '<button class="pc-b alt" data-local>Consultar la copia de este dispositivo</button>' : ''), function (o) {
          var uid = user.id;
          o.querySelector('[data-r]').onclick = function () { if (user && user.id === uid) { entering = null; enter(); } };
          var local = o.querySelector('[data-local]');
          if (local) local.onclick = function () {
            if (!user || user.id !== uid || getMark().uid !== uid) return;
            close(); unlockReady(); setStatus('error');
          };
        }, true);
      return;
    }
    show('<h2>No se pudo verificar</h2><p>Revisa tu internet e inténtalo de nuevo.</p><button class="pc-b" data-r>Reintentar</button><button class="pc-l" data-o>Cerrar sesión</button>', function (o) {
      out(o); o.querySelector('[data-r]').onclick = function () { entering = null; enter(); };
    }, true);
  }
  /* Pantalla que ve el padre/madre al abrir el enlace del correo (no necesita cuenta) */
  function consentSheet(token) {
    show('<h2>Plata Clara está disponible desde los 14 años.</h2><p>Este enlace de autorización pertenece al proceso anterior. Ya no se solicita autorización por correo para crear cuentas nuevas. Puedes cerrar esta página.</p>');
  }

  /* Pantalla de entrada: bienvenida, registro libre */
  function accessSheet() {
    show('<h2>Bienvenido a Plata Clara</h2><p>Anota tus ingresos y gastos, controla tus deudas y cuánto te deben, y cumple tus metas de ahorro. Tus datos quedan guardados en tu cuenta.</p>' +
      '<button class="pc-b" data-m="register">Crear mi cuenta</button>' +
      '<button class="pc-b alt" data-m="login">Ya tengo cuenta: ingresar</button>' +
      '<p class="pc-m" style="min-height:0;margin-top:10px"><a href="' + TERMS_URL + '" target="_blank" rel="noopener">Términos</a> · <a href="privacidad.html" target="_blank" rel="noopener">Privacidad</a></p>',
      function (o) { o.querySelectorAll('[data-m]').forEach(function (b) { b.onclick = function () { authSheet(b.getAttribute('data-m')); }; }); });
  }

  function authSheet(mode) {
    var reg = mode === 'register', reset = mode === 'reset', today = new Date().toISOString().slice(0, 10);
    var personal = reg ?
      '<label for="pc-n">Nombre</label><input id="pc-n" maxlength="40" autocomplete="given-name" required>' +
      '<label for="pc-a">Apellido</label><input id="pc-a" maxlength="40" autocomplete="family-name" required>' +
      '<label for="pc-g">Género</label><select id="pc-g" required><option value="">Elige una opción</option><option value="F">Femenino</option><option value="M">Masculino</option><option value="O">Otro</option><option value="N">Prefiero no decirlo</option></select>' +
      '<label for="pc-d">Fecha de nacimiento</label><input id="pc-d" type="date" min="1900-01-01" max="' + today + '" required>' +
      '' : '';
    show(
      '<h2>' + (reset ? 'Recuperar contraseña' : reg ? 'Crear cuenta' : 'Ingresar') + '</h2>' +
      (reg ? '<p>Disponible desde los 14 años. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.</p>' : '') +
      '<p>' + (reset ? 'Te enviaremos un enlace a tu correo.' : 'Tus datos se guardan en la nube y los ves en todos tus dispositivos.') + '</p>' +
      '<form id="pc-f">' + personal +
      '<label for="pc-e">Correo</label><input id="pc-e" type="email" autocomplete="email" required>' +
            (reg ? '<label for="pc-e2">Confirma tu correo</label><input id="pc-e2" type="email" autocomplete="off" required>' : '') +
      (reg && hogaresOn() ? '<label for="pc-ic">Código de invitación (opcional)</label><input id="pc-ic" maxlength="20" autocomplete="off" placeholder="XXXX-XXXX-XXXX"><div class="pc-m" style="min-height:0">Si te invitaron a un hogar, escribe el código: no necesitas pagar el acceso.</div>' : '') +
      (reset ? '' : '<label for="pc-p">' + (reg ? 'Crea una contraseña para la app' : 'Contraseña') + '</label><input id="pc-p" type="password" minlength="' + (reg ? 8 : 6) + '" autocomplete="' + (reg ? 'new-password' : 'current-password') + '" required>') +
      (reg ? '<div class="pc-m" style="min-height:0;margin-top:4px">Mínimo 8 caracteres. Que sea distinta a la contraseña de tu correo.</div><label for="pc-p2">Confirma la contraseña</label><input id="pc-p2" type="password" autocomplete="new-password" required>' : '') +
      (reg ? '<label class="pc-legal" for="pc-t"><input id="pc-t" type="checkbox"><span>He leído y acepto los <a href="' + TERMS_URL + '" target="_blank" rel="noopener">Términos y Condiciones</a> y la <a href="privacidad.html" target="_blank" rel="noopener">Política de Privacidad</a>.</span></label>' : '') +
      '<button class="pc-b" type="submit">' + (reset ? 'Enviar enlace' : reg ? 'Crear cuenta' : 'Ingresar') + '</button></form>' +
      '<div class="pc-m" role="status"></div>' +
      (reset ? '<button class="pc-l" data-m="login">Volver</button>' :
        '<button class="pc-l" data-m="' + (reg ? 'login' : 'access') + '">' + (reg ? 'Ya tengo cuenta' : 'No tengo cuenta') + '</button>' +
        (reg ? '' : '<br><button class="pc-l" data-m="reset">Olvidé mi contraseña</button>')) +
      '',
      function (o) {
        o.querySelectorAll('[data-m]').forEach(function (b) { b.onclick = function () { var m = b.getAttribute('data-m'); if (m === 'access') accessSheet(); else authSheet(m); }; });
        var tc = o.querySelector('#pc-t');
        if (tc) tc.onchange = function () { var lg = o.querySelector('.pc-legal'); if (lg && tc.checked) lg.classList.remove('err'); };
        o.querySelectorAll('.pc-legal a').forEach(function (a) { a.onclick = function (ev) { ev.stopPropagation(); }; });
        var val = function (id) { var x = o.querySelector(id); return x ? x.value.trim() : ''; };
        var icode = function () { return val('#pc-ic').replace(/[^A-Za-z0-9]/g, '').toUpperCase(); };
        o.querySelector('#pc-f').onsubmit = function (ev) {
          ev.preventDefault(); ev.stopPropagation();   // que el manejador global de la app no lo tome como suyo
          var email = val('#pc-e'), pw = (o.querySelector('#pc-p') || {}).value, go = o.querySelector('.pc-b'), meta = null, bad = '';
          if (reg) {
            var nm = val('#pc-n'), ap = val('#pc-a'), ge = val('#pc-g'), fd = val('#pc-d');
            if (!nm || !ap || !ge || !fd) bad = 'Completa todos tus datos.';
            else if (registrationAgeError(fd)) bad = registrationAgeError(fd);
            else if (email.toLowerCase() !== val('#pc-e2').toLowerCase()) bad = 'Los correos no coinciden.';
            else if (!pw || pw.length < 8) bad = 'La contraseña debe tener al menos 8 caracteres.';
            else if (pw !== o.querySelector('#pc-p2').value) bad = 'Las contraseñas no coinciden.';
            else if (!o.querySelector('#pc-t').checked) bad = 'Debes aceptar los Términos y la Política de Privacidad.';
            meta = { nombre: nm, apellido: ap, genero: ge, fecha_nacimiento: fd, terms_version: TERMS_VERSION, invite_code: (hogaresOn() && icode()) || undefined };
            // Desde14: no se solicita ni se envía correo del representante.
          }
          var lg = o.querySelector('.pc-legal');
          if (lg) lg.classList.toggle('err', reg && !o.querySelector('#pc-t').checked && bad.indexOf('Términos') > -1);
          if (bad) { msg(bad, 'e'); return; }
          go.disabled = true; msg('Un momento…');
          client().then(function () {
            if (reset) return sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname }).then(function (r) { if (r.error) throw r.error; msg('Listo. Revisa tu correo.', 'o'); });
            if (reg) return (icode() ? sb.rpc('can_register_invite', { p_email: email, p_code: icode() }) : Promise.resolve({ data: true })).then(function (g) {
              if (g.error) throw g.error;
              if (g.data !== true) throw new Error('codigo_invalido');
              return sb.auth.signUp({ email: email, password: pw, options: { data: meta, emailRedirectTo: location.origin + location.pathname } });
            }).then(function (r) {
              if (r.error) throw r.error;
              if (!r.data.session) { msg('Te enviamos un correo. Toca el enlace para confirmar y luego ingresa.', 'o'); }
            });
            return sb.auth.signInWithPassword({ email: email, password: pw }).then(function (r) { if (r.error) throw r.error; });
          }).catch(function (e) { msg(friendly(e), 'e'); }).then(function () { go.disabled = false; });
        };
      });
  }

  /* Datos de OTRA cuenta en este dispositivo (p. ej. enlace de recuperación o confirmación de otra cuenta, o sesión vencida).
     Sin pendientes: ya están en la nube de su cuenta, se reemplazan por los de esta. Con pendientes: no se suben a esta cuenta ni se borran sin confirmar. */
  function sameUser(uid0) { if (user && user.id === uid0) return true; if (ov) close(); return false; }   // hoja abierta de otra sesión: se cierra sin actuar
  function useThisAccount(row) {
    if (row) { applyRemote(row); return Promise.resolve('ok'); }
    wipeLocal(); return pushNow('create');
  }
  function foreignData(row, mark) {
    if (mark.dirty === false && !anyData(st())) return useThisAccount(row);
    setStatus('conflict');
    var uid0 = user.id;   // si la sesión cambia mientras la hoja está abierta, sus botones no actúan sobre la cuenta nueva
    show('<h2>Hay datos de otra cuenta</h2><p>Este dispositivo tiene datos de otra cuenta de Plata Clara. No se mezclarán con <b>' + esc(user.email) + '</b>.</p>' +
      '<button class="pc-b" data-foreign-out>Cerrar sesión y volver a la otra cuenta</button>' +
      '<button class="pc-b alt" data-foreign-use>Borrar esos datos de aquí y usar esta cuenta</button>' +
      '<div class="pc-m">Para no perderlos, cierra sesión e ingresa con la cuenta anterior: se subirán a esa cuenta.</div>', function (o) {
      o.querySelector('[data-foreign-out]').onclick = function () { if (!sameUser(uid0)) return; clearTimeout(pushTimer); pushTimer = null; sb.auth.signOut(); };   // conserva datos y marca
      o.querySelector('[data-foreign-use]').onclick = function () {
        if (!sameUser(uid0)) return;
        if (!confirm(tr('Se borrarán de este dispositivo los datos de la otra cuenta, incluidos sus cambios sin subir. ¿Continuar?'))) return;
        if (!sameUser(uid0)) return;
        close(); useThisAccount(row).then(function () { firstReady(); });
      };
    }, true);
    return Promise.resolve('conflict');
  }
  function chooseSheet(row) {
    var uid0 = user && user.id;
    var cnt = function (d) { return ((d.moves || []).length) + ' movimientos'; };
    show(
      '<h2>Ya tienes datos en la nube</h2>' +
      '<p>Este dispositivo también tiene datos (' + cnt(st()) + '). La nube tiene ' + cnt(row.data) + '. ¿Cuáles quieres conservar?</p>' +
      '<button class="pc-b" data-c="cloud">Usar los de la nube</button>' +
      '<button class="pc-b alt" data-c="local">Subir los de este dispositivo</button>' +
      '<div class="pc-m">Lo que no elijas se reemplaza. Si dudas, usa los de la nube.</div>',
      function (o) {
        o.querySelectorAll('[data-c]').forEach(function (b) {
          b.onclick = function () {
            var c = b.getAttribute('data-c'); close();
            if (!sameUser(uid0)) return;
            if (c === 'cloud') applyRemote(row); else pushNow(true);
          };
        });
      });
  }

  /* Fase A: la nube cambió (otro dispositivo) y aquí hay cambios sin subir. Sin fusión todavía: se muestra qué se perdería y decide la persona. */
  function conflictSheet(row) {
    setStatus('conflict');
    var uid0 = user && user.id;
    var loc = st() || {}, rem = row.data || {};
    var ids = function (d) { var o = {}; (d.moves || []).forEach(function (m) { o[m.id] = m; }); return o; };
    var li = ids(loc), ri = ids(rem);
    var soloAqui = Object.keys(li).filter(function (k) { return !ri[k]; }).map(function (k) { return li[k]; });
    var soloNube = Object.keys(ri).filter(function (k) { return !li[k]; }).map(function (k) { return ri[k]; });
    var lista = function (a) { return a.length ? '<ul style="margin:4px 0 10px;padding-left:20px">' + a.slice(0, 3).map(function (m) { return '<li>' + esc(m.desc || m.cat || m.type) + '</li>'; }).join('') + (a.length > 3 ? '<li>y ' + (a.length - 3) + ' más</li>' : '') + '</ul>' : '<p style="margin:4px 0 10px">Ninguno (pueden ser ediciones o borrados).</p>'; };
    show(
      '<h2>Hay cambios en otro dispositivo</h2>' +
      '<p>Tu cuenta recibió cambios desde una versión anterior de la app sin historial de edición compatible. Revisa qué versión conservar antes de continuar.</p>' +
      '<p style="margin:10px 0 0"><b>Solo en este dispositivo (' + soloAqui.length + '):</b></p>' + lista(soloAqui) +
      '<p style="margin:0"><b>Solo en tu cuenta (' + soloNube.length + '):</b></p>' + lista(soloNube) +
      '<button class="pc-b" data-c="local">Conservar los de este dispositivo</button>' +
      '<button class="pc-b alt" data-c="cloud">Usar los de mi cuenta</button>' +
      '<button class="pc-b alt" data-c="later">Decidir después</button>' +
      '<button class="pc-l" data-d="local">Descargar copia de este dispositivo</button> <button class="pc-l" data-d="cloud">Descargar copia de mi cuenta</button>' +
      '<div class="pc-m" role="status">Lo que no elijas se reemplaza. Antes puedes descargar una copia: el archivo no está cifrado, guárdalo en un lugar seguro. Si decides después, tus cambios siguen guardados en este dispositivo y no se suben.</div>',
      function (o) {
        o.querySelectorAll('[data-d]').forEach(function (b) {
          b.onclick = function () { if (!sameUser(uid0)) return; if (b.getAttribute('data-d') === 'local') downloadCopy(st(), getMark().at); else downloadCopy(row.data, row.updated_at); };
        });
        o.querySelectorAll('[data-c]').forEach(function (b) {
          b.onclick = function () {
            var c = b.getAttribute('data-c'); close();
            if (!sameUser(uid0)) return;
            if (c === 'cloud') applyRemote(row); else if (c === 'local') pushNow(true); else setStatus('conflict');
          };
        });
      });
  }

  function pushBlock(sub) {
    if (!VAPID) return '';
    var est = !pushSupported() || (isIOS && !standalone) ? (isIOS && !standalone ? 'En iPhone, agrega la app a tu pantalla de inicio y ábrela desde ese ícono para recibir notificaciones.' : 'Este navegador no permite notificaciones.')
      : Notification.permission === 'granted' && sub ? 'Notificaciones activadas en este dispositivo.'
      : Notification.permission === 'denied' ? 'Notificaciones desactivadas en este dispositivo. ' + pasosAjustes() : 'Notificaciones sin activar en este dispositivo. ' + pasosAjustes();
    return '<h3 style="font-size:16px;margin:18px 0 4px">Notificaciones</h3><div class="pc-m">' + est + '</div>' +
      '<p style="margin:6px 0 0;font-size:14px">Te recordamos anotar tus movimientos a las 8:00, 12:00, 16:00 y 20:00 (hora de Perú). Las notificaciones se activan o desactivan desde los ajustes de tu teléfono.</p>';
    var h = '<h3 style="font-size:16px;margin:18px 0 4px">Avisos de cuotas</h3>';
    h += '<p style="margin:0 0 8px">Te avisamos al celular 1 día antes y el mismo día de cada cuota, a las 10:00 a. m.</p>';
    if (!pushSupported() || (isIOS && !standalone)) {
      h += '<div class="pc-m">' + (isIOS && !standalone
        ? 'En iPhone, primero agrega la app a tu pantalla de inicio (Compartir → “Agregar a pantalla de inicio”) y ábrela desde ese ícono. Luego vuelve aquí para activar los avisos.'
        : 'Este navegador no permite avisos. Prueba con Chrome en Android o instala la app en tu pantalla de inicio.') + '</div>';
    } else if (Notification.permission === 'denied') {
      h += '<div class="pc-m e">Los avisos están bloqueados en este dispositivo. Actívalos en los ajustes del navegador o de la app y vuelve aquí.</div>';
    } else if (sub && Notification.permission === 'granted') {
      h += '<div class="pc-m o">Avisos activados en este dispositivo.</div>' +
        '<button class="pc-b alt" data-pt>Probar aviso</button><button class="pc-b alt" data-pd>Desactivar avisos</button>';
    } else {
      h += '<button class="pc-b" data-pe>Activar avisos en este dispositivo</button><div class="pc-m" data-pm></div>';
    }
    return h;
  }

  function passwordRecoverySheet() {
    if (!recovering || recoveryShown || !user) return;
    recoveryShown = true;
    show('<h2>Elige tu nueva contraseña</h2><form data-recovery><label>Nueva contraseña<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><label>Repite la contraseña<input name="confirm" type="password" autocomplete="new-password" minlength="8" required></label><p class="pc-m e" role="status" data-error></p><button class="pc-b" type="submit">Guardar contraseña</button></form>', function (o) {
      o.querySelector('[data-recovery]').onsubmit = function (e) {
        e.preventDefault();
        var form=e.target, password=form.elements.password.value, repeat=form.elements.confirm.value;
        var msg=o.querySelector('[data-error]'), button=form.querySelector('button');
        if (password.length < 8) { msg.textContent='Usa al menos 8 caracteres.'; return; }
        if (password !== repeat) { msg.textContent='Las contraseñas no coinciden.'; return; }
        button.disabled=true; msg.textContent='Guardando…';
        sb.auth.updateUser({password:password}).then(function (r) {
          if (r.error) throw r.error;
          recovering=false; recoveryShown=false; form.reset();
          show('<h2>Contraseña actualizada</h2><p>Ya puedes ingresar con tu nueva contraseña.</p><button class="pc-b" data-continue>Continuar</button>', function (done) {
            done.querySelector('[data-continue]').onclick=function () { close(); enterUid=null; entering=null; enter(); };
          }, true);
        }).catch(function () { button.disabled=false; msg.textContent='No se pudo cambiar la contraseña. Prueba una diferente o solicita un enlace nuevo si venció.'; });
      };
    }, true);
  }
  // v49: primero el registro externo de eliminaciones (Edge «eliminar-cuenta»), que
  // borra la cuenta solo con recibo. Transición: si la función aún no existe (404),
  // usa el RPC directo, que el servidor acepta mientras el modo estricto esté apagado.
  // Cualquier otro fallo (registro caído, error, red) NO cae al RPC: no se borra nada.
  async function deletionMissing() {   // peticion simple (sin OPTIONS): solo NOT_FOUND de Supabase significa «no desplegada»
    try {
      var x = await fetch(C.SUPABASE_URL + '/functions/v1/eliminar-cuenta', { cache: 'no-store' });
      if (x.status !== 404) return false;
      var j = await x.json(); return !!j && j.code === 'NOT_FOUND';
    } catch (_) { return false; }
  }
  async function requestDeletion(token) {
    var h = { apikey: C.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    var r;
    try { r = await fetch(C.SUPABASE_URL + '/functions/v1/eliminar-cuenta', { method: 'POST', headers: h, body: '{}' }); }
    catch (_) { if (!(await deletionMissing())) throw new Error('delete_failed'); r = { ok: false, status: 404 }; }
    if (r.ok) {
      var b = null; try { b = await r.json(); } catch (_) {}
      if (b && b.ok === true) return;
      throw new Error('delete_failed');
    }
    if (r.status === 404) {
      var legacy = await fetch(C.SUPABASE_URL + '/rest/v1/rpc/delete_my_account', { method: 'POST', headers: h, body: '{}' });
      if (legacy.ok) return;
    }
    throw new Error('delete_failed');
  }
  async function deleteAccount(uid) {
    if (!sameUser(uid)) throw new Error('account_changed');
    var session = await sb.auth.getSession();
    if (!sameUser(uid) || !session.data.session || session.data.session.user.id !== uid || !session.data.session.access_token) throw new Error('account_changed');
    // Fijar el token comprobado evita que un cambio de sesión del SDK borre B
    // mientras sigue pendiente la petición iniciada por A.
    await requestDeletion(session.data.session.access_token);
    // El borrado remoto ya terminó: un fallo posterior de signOut no lo deshace.
    // Una respuesta tardía de A nunca debe vaciar los datos de B.
    if (user && user.id !== uid) return;
    consentOK = false; consentSeq++;
    clearTimeout(pushTimer); pushTimer = null;
    lock();
    if (getMark().uid === uid) wipeLocal();
    try {
      var current = await sb.auth.getSession();
      if (user && user.id !== uid) return;
      if (current.data.session && current.data.session.user.id !== uid) return;
      await sb.auth.signOut({ scope: 'local' });
    } catch (_) { /* La copia local ya fue limpiada tras el éxito del RPC. */ }
    if (user && user.id !== uid) return;
    user = null; enterUid = null; entering = null; firstDone = false;
    accessSheet();
  }
  function accountSheet() {
    var accountUid = user && user.id;
    var label = { saving: 'Subiendo cambios…', ok: 'Todo guardado en la nube', offline: 'Sin conexión. Tus cambios siguen en este dispositivo.', error: 'No se pudo sincronizar. Tus cambios siguen en este dispositivo. Toca “Sincronizar ahora” para reintentar.', maint: tr('Estamos en mantenimiento') + '. ' + tr('Tus cambios siguen en este dispositivo y se subirán al terminar.'), conflict: 'Hay cambios anteriores a esta actualización. Toca “Sincronizar ahora” para elegir qué conservar.', idle: '' }[status];
    if (status === 'ok' && getMark().dirty) label = 'Hay cambios en este dispositivo sin subir.';
    currentSub().then(function (sub) {
      show(
        '<h2>Tu cuenta</h2><p>' + esc(user.email) + '</p>' +
        '<div class="pc-m ' + (status === 'error' || status === 'conflict' ? 'e' : 'o') + '">' + label + '</div>' +
        '<button class="pc-b alt" data-s>Sincronizar ahora</button>' +
        pushBlock(sub) +
        (standalone ? '' : '<button class="pc-b alt" data-inst>' + IL('account') + '</button>') +
        '<button class="pc-b alt" data-o>Cerrar sesión</button>' +
        '<button class="pc-b alt" data-x>Cerrar</button>' +
        '<button class="pc-l" data-del style="color:#BE4129">Eliminar mi cuenta</button>' +
        '<div class="pc-m e" data-dm style="min-height:0"></div>',
        function (o) {
          o.querySelector('[data-s]').onclick = function () { (closed ? retryClosed() : reconcile()).then(function () { if (ov && status !== 'conflict') accountSheet(); }); };
          o.querySelector('[data-o]').onclick = function () {
            clearTimeout(pushTimer); pushTimer = null;
            var dm0 = o.querySelector('[data-dm]');
            Promise.resolve(disablePush()).catch(function () {})            // este dispositivo deja de recibir avisos de esta cuenta
              .then(function () {
                if (closed || !cloudAllowed()) return 'unsure';
                if (getMark().dirty !== false) return pushNow();
                return Promise.resolve(reconcile()).then(function () { return status === 'ok' && !closed ? 'ok' : 'unsure'; });   // la nube pudo volver a un respaldo antiguo
              })
              .then(function (res) {                                         // No borrar si hubo otro guardado durante la subida.
                if (res !== 'ok' || getMark().dirty) { if (user && user.id === accountUid && status !== 'conflict') leaveSheet(); throw new Error('pendiente'); }
                var seq0 = saveSeq;
                return endSession().then(function (x) { if (x && x.error) return outFailed(); if (saveSeq === seq0) wipeLocal(); });   // un guardado durante la salida no se borra en silencio
              })
              .then(null, function () {});
          };
          o.querySelector('[data-x]').onclick = close;
          var bInst = o.querySelector('[data-inst]'); if (bInst) bInst.onclick = function () { installSheet(false); };
          o.querySelector('[data-del]').onclick = function () {
            if (!sameUser(accountUid)) return;
            if (!confirm('¿Eliminar tu cuenta y tus datos personales de Plata Clara? Si eres dueño de un Hogar, también se borrará ese Hogar y su contenido para todos. Si eres miembro, los movimientos compartidos pueden permanecer en el Hogar con tu usuario desvinculado. Tus archivos de respaldo y las copias de otros dispositivos no se borran a distancia.')) return;
            if (!confirm('Última confirmación: el borrado de tu cuenta no se puede deshacer. ¿Continuar?')) return;
            var dm = o.querySelector('[data-dm]'), db = o.querySelector('[data-del]'); db.disabled = true;
            deleteAccount(accountUid)
              .catch(function () { db.disabled = false; if (dm) dm.textContent = 'No se pudo eliminar la cuenta. Revisa tu internet e inténtalo de nuevo, o escríbenos.'; });
          };
          var pe = o.querySelector('[data-pe]'), pd = o.querySelector('[data-pd]'), pt = o.querySelector('[data-pt]');
          if (pe) pe.onclick = function () {
            pe.disabled = true;
            enablePush().then(function () { accountSheet(); }).catch(function (e) {
              pe.disabled = false;
              var m = o.querySelector('[data-pm]');
              if (m) { m.className = 'pc-m e'; m.textContent = (e && e.message === 'denied') ? 'No diste permiso. Pulsa de nuevo y elige “Permitir”.' : 'No se pudieron activar los avisos. Intenta de nuevo.'; }
            });
          };
          if (pd) pd.onclick = function () { pd.disabled = true; disablePush().then(function () { accountSheet(); }, function () { accountSheet(); }); };
          if (pt) pt.onclick = function () { testPush(); };
        });
    });
  }

  /* Aviso de cambio de Términos a cuentas creadas con otra versión (sección 12 de los Términos).
     Solo informa: NO registra aceptación. La marca local solo evita repetir el aviso en este dispositivo.
     user_metadata.terms_version es lo que envió el cliente al registrarse; sirve para decidir si avisar, no como prueba. */
  var termsNoticeDone = null;
  function termsNotice() {
    var uid = user && user.id;
    if (!uid || termsNoticeDone === uid || ov || termsGateOn()) return;
    var had = (user.user_metadata && user.user_metadata.terms_version) || '';
    var seen = 'pc-aviso-terminos-visto:' + uid + ':' + TERMS_VERSION;
    if (had === TERMS_VERSION) { termsNoticeDone = uid; return; }
    try { if (localStorage.getItem(seen)) { termsNoticeDone = uid; return; } } catch (e) { return; }
    termsNoticeDone = uid;
    show('<h2>Actualizamos los Términos</h2><p>Hay una nueva versión de los Términos y Condiciones (' + TERMS_VERSION + '). Ahora la edad mínima es de 14 años cumplidos. No se solicita el correo de tu madre, padre o tutor para crear cuentas nuevas. De 14 a 17 años, el consentimiento debe ajustarse a tu capacidad y a la normativa aplicable.</p>' +
      '<p>Tu aceptación anterior se conserva tal como la diste. Este aviso no registra ninguna aceptación nueva.</p>' +
      '<p><a href="' + TERMS_URL + '" target="_blank" rel="noopener">Leer los Términos ' + TERMS_VERSION + '</a></p>' +
      '<p>Si no estás de acuerdo, puedes descargar tus datos desde Ajustes («Descargar respaldo») o eliminar tu cuenta desde «Tu cuenta».</p>' +
      '<button class="pc-b" data-x>Cerrar</button>', function (o) {
        o.querySelector('[data-x]').onclick = function () { try { localStorage.setItem(seen, '1'); } catch (e) {} close(); };
      });
  }
  function termsGateOn() { return false; }

  var lastUid = null;
  var syncBar = document.createElement('section');
  syncBar.id = 'pc-sync-status'; syncBar.hidden = true;
  syncBar.setAttribute('aria-label', 'Sincronización');
  syncBar.innerHTML = '<span role="status" aria-live="polite" aria-atomic="true"></span><button type="button" hidden>Reintentar</button>';
  var top = document.querySelector('.top'); if (top) top.insertAdjacentElement('afterend', syncBar);
  var syncStyle = document.createElement('style');
  syncStyle.textContent = '#pc-sync-status{position:fixed;z-index:60;left:50%;top:calc(env(safe-area-inset-top,0px) + 26px);transform:translateX(-50%);width:min(560px,calc(100vw - 24px));box-sizing:border-box;box-shadow:0 10px 28px -12px #0a513c59;display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 14px;margin:0;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--ink);font-size:14px;line-height:1.5}#pc-sync-status[hidden]{display:none}#pc-sync-status span{flex:1;min-width:160px}#pc-sync-status button{min-height:48px;min-width:48px;padding:8px 14px;background:var(--surface2);color:var(--ink);border:1px solid var(--line);border-radius:10px;font:inherit}';
  document.head.appendChild(syncStyle);
  syncBar.querySelector('button').onclick = function () { if (user && closed) retryClosed(); else if (user) reconcile(); else boot(); };
  function paintSync() {
    var m = getMark(), text = '', retry = false;
    if (user || m.uid) {
      var count = m.count || (m.dirty ? 1 : 0), changes = count === 1 ? '1 cambio sin subir' : count + ' cambios sin subir';
      if (status === 'offline' || navigator.onLine === false) text = 'Sin conexión. ' + (m.dirty ? changes + ', guardados en este dispositivo. Se subirán al volver.' : 'Tus datos siguen en este dispositivo.');
      else if (status === 'maint') { text = tr('Estamos en mantenimiento') + '. ' + tr(m.dirty ? 'Tus cambios siguen en este dispositivo y se subirán al terminar.' : 'Tus datos siguen en este dispositivo.'); retry = true; }
      else if (status === 'error') { text = 'No se pudo sincronizar. ' + (m.dirty ? changes + ', guardados en este dispositivo.' : 'Revisa tu conexión e inténtalo de nuevo.'); retry = true; }
      else if (status === 'conflict') { text = 'Hay cambios por revisar. Tus cambios siguen en este dispositivo.'; retry = true; }
      else if (m.dirty) text = 'Subiendo… ' + changes + ', guardados en este dispositivo.';
      else if (status === 'ok' && successVisible) text = mergeNotice || 'En tu cuenta ✓';
    }
    syncBar.hidden = !text;
    var label = syncBar.querySelector('span');
    // El estado de progreso no interrumpe al lector de pantalla.
    label.setAttribute('aria-live', status === 'saving' ? 'off' : 'polite');
    if (label.textContent !== text) label.textContent = text;
    syncBar.querySelector('button').hidden = !retry;
  }
  function paint() {
    if (syncBar) paintSync();
    if (!recovering && user && consentOK && (firstDone || getMark().uid === user.id)) { unlock(); termsNotice(); }
    if ((user && user.id) !== lastUid) { lastUid = user && user.id; nt.err = ''; refreshNotif(); }
    if (!btn) return;
    btn.classList.toggle('on', !!user);
    btn.setAttribute('aria-label', user ? 'Tu cuenta' : 'Ingresar');
    btn.title = user ? (status === 'error' ? 'Error al sincronizar' : status === 'conflict' ? 'Cambios por revisar' : getMark().dirty ? 'Cambios sin subir' : 'Sincronizado') : 'Ingresar';
  }

  if (btn) btn.addEventListener('click', function () {
    client().then(function () { return sb.auth.getSession(); }).then(function (r) {
      user = r.data.session ? r.data.session.user : null;
      if (user) accountSheet(); else accessSheet();
    }).catch(function () { show('<h2>Sin conexión</h2><p>No se pudo cargar el inicio de sesión. Revisa tu internet.</p><button class="pc-b" data-x>Cerrar</button>', function (o) { o.querySelector('[data-x]').onclick = close; }); });
  });

  /* Arranque coordinado: boot() y onAuthStateChange llegan aqui; una sola comprobacion y una sola lectura por cuenta. */
  var entering = null, enterUid = null, firstDone = false;
  function enter() {
    if (recovering) { passwordRecoverySheet(); return Promise.resolve(false); }
    if (!user) return Promise.resolve(false);
    if (entering && enterUid === user.id) return entering;
    enterUid = user.id; firstDone = getMark().uid === user.id;   // dispositivo conocido: sus datos locales ya son de esta cuenta
    var uid = user.id;
    entering = checkConsent().then(function (ok) {
      if (!ok || !user || user.id !== uid) { if (!ok) entering = null; return false; }
      if (ov && !firstDone) close();   // cierra el acceso; mientras llega la nube se ve la pantalla inicial, no datos de ejemplo
      paint(); reconcile(); return true;
    });
    return entering;
  }
  // Primer resultado de la nube en un dispositivo nuevo: recien ahora se muestran los datos (nunca los de ejemplo u otra cuenta).
  function firstReady() {
    if (!user || firstDone) return;
    if (getMark().uid === user.id) { firstDone = true; paint(); return; }   // ya bajo o subio los datos de esta cuenta
    if (ov) return;   // hay una pregunta abierta (que datos conservar): la app sigue oculta hasta que responda
    if (closed) { enterClosed(false); return; }
    if (status === 'error') show('<h2>No se pudieron cargar tus datos</h2><p>Revisa tu conexión e inténtalo de nuevo. Tus datos están a salvo en tu cuenta.</p><button class="pc-b" data-r>Reintentar</button><button class="pc-l" data-o>Cerrar sesión</button>', function (o) {
      o.querySelector('[data-r]').onclick = function () { close(); reconcile(); };
      o.querySelector('[data-o]').onclick = safeSignOut;
    }, true);
  }
  // Sin red se muestra la app enseguida: esperar a las fuentes (no a un temporizador) evita que el texto salte al cambiar de letra.
  function unlockReady() {
    var go = function () { unlock(); };
    // Tambien espera a DOMContentLoaded: ahi ya corrio dashboard.js (defer), que da su estilo final a la vista.
    var dom = document.readyState === 'loading' ? new Promise(function (r) { document.addEventListener('DOMContentLoaded', r, { once: true }); }) : Promise.resolve();
    var fonts; try { fonts = Promise.all([document.fonts.load('400 16px Figtree'), document.fonts.load('700 16px "Bricolage Grotesque"')]); } catch (e) { fonts = Promise.resolve(); }
    Promise.all([dom, fonts.catch(function () {})]).then(go, go);
  }
  // Respaldo, no la solucion principal: si nada respondio en 20 s, no dejar la pantalla inicial para siempre.
  var wdTimer = null;
  function watchdog() {
    clearTimeout(wdTimer);
    wdTimer = setTimeout(function () {
      if (!root.classList.contains('pc-lock') || ov) return;
      show('<h2>Está tardando más de lo normal</h2><p>Revisa tu conexión e inténtalo de nuevo.</p><button class="pc-b" data-r>Reintentar</button>', function (o) { o.querySelector('[data-r]').onclick = function () { location.reload(); }; }, true);
    }, 20000);
  }
  /* Compuerta: la app no se ve hasta ingresar. again=true: reintento silencioso (volver a la app, reconexion) sin tapar lo que la persona usa. */
  function boot(again) {
    // Un dispositivo conocido puede abrir y guardar sin esperar la librería de acceso ni la red.
    if (navigator.onLine === false && getMark().uid) { unlockReady(); setStatus('offline'); return; }
    if (again !== true) { lock(); watchdog(); }
    // Sin sesion guardada ni enlace de acceso en la URL: el acceso no necesita esperar la libreria.
    var saved = false; try { saved = Object.keys(localStorage).some(function (k) { return /^sb-.*-auth-token$/.test(k); }); } catch (e) { saved = true; }
    if (again !== true && !saved && !/access_token|refresh_token|[?&]code=|error_description/.test(location.hash + location.search)) accessSheet();
    client().then(function () { return sb.auth.getSession(); }).then(function (r) {
      if (r.data.session) { if (!user) { user = r.data.session.user; } enter(); }
      else if (again !== true && !(ov && ov.querySelector('[data-m]'))) accessSheet();
    }).catch(function () {
      if (getMark().uid) { unlockReady(); setStatus('offline'); return; }   // dejar usar sin internet y marcar también guardados sin sesión cargada
      if (again === true) return;
      show('<h2>Sin conexión</h2><p>Necesitas internet para ingresar la primera vez.</p><button class="pc-b" data-r>Reintentar</button>',
        function (o) { o.querySelector('[data-r]').onclick = function () { boot(); }; });
    });
  }
  var ctoken = null; try {
    ctoken = new URLSearchParams(location.search).get('consent') || new URLSearchParams(location.hash.slice(1)).get('consent');
    if (ctoken) {
      var cleanConsentURL = new URL(location.href);
      cleanConsentURL.searchParams.delete('consent');
      if (new URLSearchParams(cleanConsentURL.hash.slice(1)).has('consent')) cleanConsentURL.hash = '';
      history.replaceState(history.state, '', cleanConsentURL.pathname + cleanConsentURL.search + cleanConsentURL.hash);
    }
  } catch (e) {}
  if (ctoken) { lock(); consentSheet(ctoken); } else boot();
})();
