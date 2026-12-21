/* 會後會議紀錄：錄音或上傳 → Soniox 錄音檔辨識（分講者）→ 標名字和哪一方 → Claude 整理成中文會議紀錄 */
(function () {
  'use strict';

  var LS = 'mm.';
  var CKEY = 'mt.ckey';            // Claude 金鑰和「開會即時翻譯」共用同一格
  // v3（Jason 12/21「換成 Soniox，把 ElevenLabs 拿掉」）：Soniox 錄音檔辨識，金鑰和「開會即時翻譯」共用 mt.skey
  var SKEY = 'mt.skey';
  var SX_API = 'https://api.soniox.com/v1';
  var SX_MODEL = 'stt-async-v6';
  var SX_PRICE = 0.10;             // 美元／小時（soniox.com/pricing：錄音檔約 0.10 美元一小時，分講者、語言判斷都含在內）
  var CLAUDE_PRICE = { 'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-haiku-5-5': [0.10, 0.50] };
  var MODELS = { 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5' };
  var COLORS = ['#2f6f5e', '#e08a2c', '#3c6fb4', '#b0457a', '#7a5cc0', '#4a9a3a', '#c0503c', '#2a8fa0', '#8a6d3b', '#5d6b75'];
  var DEFAULT_SIDES = '我方\n客戶\n供應商\n其他';
  var IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var IS_MOBILE = IS_IOS || /Android|Mobile/i.test(navigator.userAgent);
  var CAN_SCREEN = !IS_MOBILE && !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

  function $(s) { return document.querySelector(s); }
  function store(k, v) { try { localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); return true; } catch (e) { return false; } }
  function load(k, d) { try { var v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
  function loadJSON(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function hms(sec) { sec = Math.max(0, Math.floor(sec || 0)); return pad(Math.floor(sec / 3600)) + ':' + pad(Math.floor(sec % 3600 / 60)) + ':' + pad(sec % 60); }
  function durText(sec) {
    sec = Math.round(sec || 0);
    if (sec < 60) return sec + ' 秒';
    var h = Math.floor(sec / 3600), mi = Math.round(sec % 3600 / 60);
    if (mi === 60) { h++; mi = 0; }
    return h ? h + ' 小時' + (mi ? ' ' + mi + ' 分' : '') : mi + ' 分鐘';
  }
  function money(usd) { return 'US$' + usd.toFixed(usd < 0.01 ? 4 : usd < 0.1 ? 3 : 2); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function mask(k) { return k ? k.slice(0, 6) + '…' + k.slice(-4) : ''; }
  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, ms || 2800);
  }
  function banner(html) { var b = $('#banner'); if (!html) { b.hidden = true; b.innerHTML = ''; return b; } b.innerHTML = html; b.hidden = false; return b; }
  // 要按兩次才會做的按鈕（刪除、覆蓋）
  function twice(btn, label, fn) {
    var orig = btn.textContent, t = null;
    btn.addEventListener('click', function () {
      if (btn.classList.contains('sure')) { clearTimeout(t); btn.classList.remove('sure'); btn.textContent = orig; fn(); return; }
      btn.classList.add('sure'); btn.textContent = label;
      t = setTimeout(function () { btn.classList.remove('sure'); btn.textContent = orig; }, 4000);
    });
  }

  /* ---------- 版本：拿到新版就重新整理一次 ---------- */
  var busy = function () { return rec.on || asr.on || gen.on; };
  fetch('version.txt', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (v) {
    v = (v || '').trim(); if (!v) return;
    var old = load(LS + 'ver', '');
    store(LS + 'ver', v);
    $('#verNote').textContent = '版本 ' + v;
    if (old && old !== v && !busy()) location.reload();
  }).catch(function () {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});

  /* ---------- IndexedDB：錄音邊錄邊存，網頁當掉也不會不見 ---------- */
  var dbP = null;
  function db() {
    if (dbP) return dbP;
    dbP = new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('no-idb')); return; }
      var r = indexedDB.open('meeting-minutes', 1);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { autoIncrement: true });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
    dbP.catch(function () { dbP = null; });
    return dbP;
  }
  function idb(storeName, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var tx = d.transaction(storeName, mode), s = tx.objectStore(storeName), out;
        var req = fn(s);
        if (req) req.onsuccess = function () { out = req.result; };
        tx.oncomplete = function () { res(out); };
        tx.onerror = tx.onabort = function () { rej(tx.error); };
      });
    });
  }
  function idbAll(storeName) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var out = [], tx = d.transaction(storeName, 'readonly'), c = tx.objectStore(storeName).openCursor();
        c.onsuccess = function () { var cur = c.result; if (cur) { out.push({ key: cur.key, value: cur.value }); cur.continue(); } };
        tx.oncomplete = function () { res(out); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }

  /* ---------- 這場會議（存在 localStorage） ---------- */
  var m = null;
  function newMeeting() {
    return { id: 'm' + Date.now(), created: Date.now(), title: '', date: today(), people: '', terms: '', lang: '', count: '',
      audioName: '', audioDur: 0, utts: [], spk: {}, order: [], minutes: '', cost: { asr: 0, claude: 0 } };
  }
  var saveT = null;
  function save(now) {
    clearTimeout(saveT);
    var go = function () {
      var hist = loadJSON(LS + 'hist', []).filter(function (x) { return x.id !== m.id; });
      // v4：只有錄音、還沒填表也要存，不然重開後找不到這段錄音（品質檢查第 13 項）
      var empty = !m.title && !m.people && !m.utts.length && !m.minutes && !m.audioName;
      if (!empty) hist.unshift(m);
      hist = hist.slice(0, 20);
      // v4：瀏覽器空間不夠時說出來，不再默默刪掉（品質檢查第 14 項）
      var n0 = hist.length, ok = store(LS + 'hist', hist);
      while (!ok && hist.length > 1) { hist.pop(); ok = store(LS + 'hist', hist); }
      if (!ok) { if (!save.warned) { save.warned = true; toast('瀏覽器空間滿了，這場會議存不進去。請先按「複製逐字稿」或下載，再刪掉一些舊會議', 9000); } }
      else if (hist.length < n0) toast('瀏覽器空間不夠，刪掉了最舊的 ' + (n0 - hist.length) + ' 場會議紀錄', 7000);
      store(LS + 'cur', m.id);
    };
    if (now) go(); else saveT = setTimeout(go, 400);
  }
  function openMeeting(id) {
    var hist = loadJSON(LS + 'hist', []);
    var x = null;
    for (var i = 0; i < hist.length; i++) if (hist[i].id === id) x = hist[i];
    m = x || newMeeting();
    if (!x && id) m.id = id;   // v4：清單裡找不到也沿用原本的 id，才找得到這場的錄音（品質檢查第 13 項）
    if (!m.cost) m.cost = { asr: 0, claude: 0 };
    if (!m.order) m.order = Object.keys(m.spk || {});
    fillForm();
    clearAudio(true);
    var p = idb('audio', 'readonly', function (s) { return s.get(m.id); }).then(function (a) {
      if (a && a.blob && m.id === id) showAudio(a.blob, a.name, a.dur, true);
    }).catch(function () {});
    renderAll();
    return p;
  }

  /* ---------- 會議資料表單 ---------- */
  function fillForm() {
    $('#mTitle').value = m.title || '';
    $('#mDate').value = m.date || today();
    $('#mPeople').value = m.people || '';
    $('#mTerms').value = m.terms || '';
    $('#mLang').value = m.lang || '';
    $('#mCount').value = m.count || '';
    $('#minutes').value = m.minutes || '';
  }
  [['mTitle', 'title'], ['mDate', 'date'], ['mPeople', 'people'], ['mTerms', 'terms'], ['mLang', 'lang'], ['mCount', 'count']].forEach(function (p) {
    var el = $('#' + p[0]);
    var on = function () { m[p[1]] = el.value; save(); if (p[1] === 'people') { autoSides(); renderSpkSoon(); } if (p[1] === 'terms') estimate(); };
    el.addEventListener('input', on); el.addEventListener('change', on);
  });
  $('#minutes').addEventListener('input', function () { m.minutes = $('#minutes').value; save(); });

  function sides() {
    var s = (load(LS + 'sides', DEFAULT_SIDES) || DEFAULT_SIDES).split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    return s.length ? s : DEFAULT_SIDES.split('\n');
  }
  // 「我方：Jason、王經理」→ [{side:'我方', names:['Jason','王經理']}]
  function parsePeople() {
    var out = [];
    (m.people || '').split(/\r?\n/).forEach(function (line) {
      var mm = line.match(/^\s*([^:：]{1,20})[:：](.*)$/);
      if (!mm) return;
      var names = mm[2].split(/[、,，\/／;；]+/).map(function (x) { return x.trim(); }).filter(Boolean);
      out.push({ side: mm[1].trim(), names: names });
    });
    return out;
  }
  function peopleNames() { var a = []; parsePeople().forEach(function (p) { a = a.concat(p.names); }); return a; }
  function bareName(x) { return String(x || '').toLowerCase().replace(/\s+/g, '').replace(/(さん|様|さま|san|先生|小姐|女士|經理|總經理|課長|部長|主任|協理|副總|董事長)$/i, ''); }
  function sideOfName(name) {
    if (!name || !name.trim()) return '';
    var raw = name.toLowerCase().replace(/\s+/g, ''), n = bareName(name), found = '';
    parsePeople().forEach(function (p) {
      p.names.forEach(function (x) {
        if (found) return;
        var yr = x.toLowerCase().replace(/\s+/g, ''), y = bareName(x);
        if (yr === raw || (y && y === n) || (n.length >= 2 && y.length >= 2 && (y.indexOf(n) >= 0 || n.indexOf(y) >= 0))) found = p.side;
      });
    });
    return found;
  }
  function autoSides() {
    (m.order || []).forEach(function (id) {
      var sp = m.spk[id];
      if (sp && sp.name && !sp.side) { var s = sideOfName(sp.name); if (s) { sp.side = s; sp.autoSide = true; } }
    });
  }

  /* ---------- 錄音來源分頁 ---------- */
  var srcMode = load(LS + 'src', 'mic');
  if (['mic', 'screen', 'file'].indexOf(srcMode) < 0) srcMode = 'mic';
  function setSrc(s) {
    if (rec.on) return;
    srcMode = s; store(LS + 'src', s);
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) { b.classList.toggle('on', b.getAttribute('data-src') === s); });
    Array.prototype.forEach.call(document.querySelectorAll('#s2 .pane'), function (p) { p.classList.toggle('on', p.getAttribute('data-src') === s); });
    $('#screenNo').hidden = CAN_SCREEN;
    $('#recBox').hidden = s === 'file' || (s === 'screen' && !CAN_SCREEN);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
    b.addEventListener('click', function () { setSrc(b.getAttribute('data-src')); });
  });

  /* ---------- 錄音 ---------- */
  var rec = { on: false, mr: null, streams: [], ctx: null, chunks: [], t0: 0, timer: null, wake: null, recId: '', mime: '' };
  function pickMime() {
    var c = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    for (var i = 0; i < c.length; i++) if (MediaRecorder.isTypeSupported(c[i])) return c[i];
    return '';
  }
  function extOf(type) { return /mp4|m4a|aac/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : /mpeg|mp3/.test(type) ? 'mp3' : 'webm'; }
  function stamp() { var d = new Date(); return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()); }

  function getStreams() {
    var md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return Promise.reject(new Error('no-media'));
    if (srcMode === 'mic') {
      return md.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } }).then(function (s) { return [s]; });
    }
    // 線上會議：電腦的聲音（分頁或整個螢幕）＋ 自己的麥克風
    return md.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include', selfBrowserSurface: 'exclude' }).then(function (disp) {
      if (!disp.getAudioTracks().length) {
        disp.getTracks().forEach(function (t) { t.stop(); });
        var e = new Error('no-share-audio'); throw e;
      }
      return md.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).then(function (mic) {
        return [disp, mic];
      }, function () {
        toast('麥克風打不開，只錄電腦的聲音（你自己的聲音錄不到）', 5000);
        return [disp];
      });
    });
  }
  function startRec() {
    if (rec.on) return;
    if (!window.MediaRecorder) { toast('這個瀏覽器不能錄音，請改用上傳錄音檔'); return; }
    if (asr.on) { toast('正在轉文字，等一下再錄'); return; }
    if (st.blob && !m.utts.length) {
      if (!confirmReplace()) return;
    }
    // v4：這場已經轉好文字，新錄音開一場新的會議，免得蓋掉這場的錄音（品質檢查第 15 項）
    if (m.utts.length) { startNew(); toast('這場已經轉好文字，新的錄音放在一場新的會議'); }
    $('#recBtn').disabled = true;
    var gotS = null, gotCtx = null;
    getStreams().then(function (streams) {
      gotS = streams;
      var Ctx = window.AudioContext || window.webkitAudioContext;
      var ctx = new Ctx(), dest = null, an = ctx.createAnalyser();
      gotCtx = ctx;
      an.fftSize = 1024;
      var withTracks = streams.filter(function (s) { return s.getAudioTracks().length; });
      // v4：只有一個聲音來源（實體會議的麥克風）時直接錄它，AudioContext 只用來畫音量。
      // 兩個來源（電腦聲音＋麥克風）才要混音（品質檢查第 21 項：iPhone 的 AudioContext 可能一直暫停，錄成無聲）
      if (withTracks.length > 1) dest = ctx.createMediaStreamDestination();
      withTracks.forEach(function (s) {
        var node = ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks()));
        if (dest) node.connect(dest);
        node.connect(an);
      });
      streams.forEach(function (s) {
        s.getTracks().forEach(function (t) { t.onended = function () { if (rec.on && (srcMode === 'screen' ? s === streams[0] : true)) stopRec(); }; });
      });
      var recStream = dest ? dest.stream : new MediaStream(withTracks.length ? withTracks[0].getAudioTracks() : []);
      // 來電、切 App 時 AudioContext 會被暫停；回來時接著跑（混音時才會影響錄音）
      ctx.onstatechange = function () {
        if (!rec.on) return;
        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
          try { ctx.resume(); } catch (e) {}
          if (dest) toast('錄音被系統暫停了一下（例如來電），回到這裡會接著錄', 5000);
        }
      };
      rec.mime = pickMime();
      var opt = { audioBitsPerSecond: 64000 }; if (rec.mime) opt.mimeType = rec.mime;
      var mr;
      try { mr = new MediaRecorder(recStream, opt); } catch (e) { mr = new MediaRecorder(recStream); }
      rec.mime = mr.mimeType || rec.mime || 'audio/webm';
      rec.mr = mr; rec.ctx = ctx; rec.streams = streams; rec.an = an; rec.chunks = []; rec.recId = 'r' + Date.now(); rec.n = 0;
      var meta = { recId: rec.recId, mime: rec.mime, srcMode: srcMode, t0: Date.now(), mid: m.id };
      mr.ondataavailable = function (e) {
        if (!e.data || !e.data.size) return;
        rec.chunks.push(e.data);
        var item = { recId: meta.recId, mime: meta.mime, t0: meta.t0, mid: meta.mid, i: rec.n++, blob: e.data };
        idb('chunks', 'readwrite', function (s) { s.add(item); }).catch(function () {});
      };
      mr.onstop = finishRec;
      mr.start(10000);
      if (ctx.state === 'suspended') ctx.resume();
      rec.on = true; rec.t0 = Date.now();
      $('#recBtn').disabled = false; $('#recBtn').textContent = '■ 停止錄音'; $('#recBtn').classList.add('on');
      Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) { b.disabled = true; });
      rec.timer = setInterval(tick, 200);
      if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function (w) { rec.wake = w; }).catch(function () {});
      updateStatus();
    }).catch(function (e) {
      $('#recBtn').disabled = false;
      // v4：錄音沒能開始時，把已經打開的麥克風、螢幕分享、聲音元件都關掉（品質檢查第 18 項）
      if (gotS && !rec.on) gotS.forEach(function (x) { x.getTracks().forEach(function (t) { t.onended = null; t.stop(); }); });
      if (gotCtx && !rec.on) { try { gotCtx.close(); } catch (er) {} }
      var n = e && e.name;
      if (e && e.message === 'no-share-audio') toast('沒有分享到聲音。請再按一次，分享時記得勾選「分享系統音訊」或「分享分頁音訊」', 7000);
      else if (n === 'NotAllowedError') toast(srcMode === 'screen' ? '沒有允許分享畫面，所以沒開始錄' : '沒有允許使用麥克風。請到瀏覽器設定允許這個網站用麥克風', 6000);
      else if (n === 'NotFoundError') toast('找不到麥克風');
      else toast('錄音沒有開始：' + (e && (e.message || e.name) || '原因不明'), 6000);
    });
  }
  var lastLevel = 0;
  function tick() {
    var sec = (Date.now() - rec.t0) / 1000;
    $('#recTime').textContent = hms(sec);
    if (rec.an) {
      var a = new Uint8Array(rec.an.fftSize); rec.an.getByteTimeDomainData(a);
      var sum = 0; for (var i = 0; i < a.length; i++) { var v = (a[i] - 128) / 128; sum += v * v; }
      var lv = Math.min(1, Math.sqrt(sum / a.length) * 4);
      lastLevel = lastLevel * 0.6 + lv * 0.4;
      $('#meterBar').style.width = Math.round(lastLevel * 100) + '%';
    }
    if (Math.floor(sec) % 5 === 0) updateStatus();
  }
  function stopRec() {
    if (!rec.on) return;
    rec.on = false;
    try { if (rec.mr.state !== 'inactive') rec.mr.stop(); else finishRec(); } catch (e) { finishRec(); }   // v4：錄音器已經停了也要收尾，按鈕才不會卡住
  }
  function finishRec() {
    clearInterval(rec.timer);
    var dur = (Date.now() - rec.t0) / 1000;
    rec.streams.forEach(function (s) { s.getTracks().forEach(function (t) { t.onended = null; t.stop(); }); });
    try { rec.ctx.close(); } catch (e) {}
    if (rec.wake) { try { rec.wake.release(); } catch (e) {} rec.wake = null; }
    rec.on = false;
    $('#recBtn').textContent = '● 開始錄音'; $('#recBtn').classList.remove('on');
    $('#meterBar').style.width = '0';
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) { b.disabled = false; });
    var blob = new Blob(rec.chunks, { type: rec.mime });
    var id = rec.recId;
    if (!blob.size) { toast('沒有錄到聲音'); updateStatus(); return; }
    var name = '會議錄音-' + stamp() + '.' + extOf(rec.mime);
    setAudio(blob, name, dur).then(function (ok) {
      if (ok) dropChunks(id);   // v4：錄音確定存進這台裝置才刪掉邊錄邊存的片段（品質檢查第 20 項）
      else toast('錄音存不進這台裝置，關掉網頁就會不見。請先按「下載錄音檔」存起來', 10000);
    });
  }
  function dropChunks(recId) {
    return idbAll('chunks').then(function (all) {
      return idb('chunks', 'readwrite', function (s) {
        all.forEach(function (x) { if (!recId || x.value.recId === recId) s.delete(x.key); });
      });
    }).catch(function () {});
  }
  // 上次錄到一半網頁就關掉：把存下來的片段接回來
  function checkLeftover() {
    idbAll('chunks').then(function (all) {
      if (!all.length || rec.on) return;
      var byRec = {};
      all.forEach(function (x) { (byRec[x.value.recId] = byRec[x.value.recId] || []).push(x.value); });
      var ids = Object.keys(byRec).sort();
      var id = ids[ids.length - 1], parts = byRec[id].sort(function (a, b) { return a.i - b.i; });
      var b = banner('上次錄到一半的錄音還在（約 ' + durText(parts.length * 10) + '，開始於 ' + new Date(parts[0].t0).toLocaleString('zh-TW', { hour12: false }) + '）。要用這段錄音嗎？<br>' +
        '<button type="button" class="primary" id="lfUse">用這段錄音</button><button type="button" id="lfDel">刪掉</button>');
      b.querySelector('#lfUse').onclick = function () {
        banner('');
        var blob = new Blob(parts.map(function (p) { return p.blob; }), { type: parts[0].mime });
        // v4：只刪這一段的片段；換會議時等它真的打開再放錄音（品質檢查第 28 項）
        var go = function () { setAudio(blob, '會議錄音-接回.' + extOf(parts[0].mime), parts.length * 10).then(function (ok) { if (ok) dropChunks(id); else toast('錄音存不進這台裝置，請先按「下載錄音檔」存起來', 10000); }); };
        if (parts[0].mid && parts[0].mid !== m.id) {
          var hist = loadJSON(LS + 'hist', []);
          if (hist.some(function (x) { return x.id === parts[0].mid; })) { openMeeting(parts[0].mid).then(go); return; }
        }
        go();
      };
      var del = b.querySelector('#lfDel');
      twice(del, '確定刪掉', function () { banner(''); dropChunks(id); });
    }).catch(function () {});
  }
  $('#recBtn').addEventListener('click', function () { if (rec.on) stopRec(); else startRec(); });
  // v4：切出網頁再回來時，錄音或轉文字中就重新讓螢幕保持亮著（品質檢查第 19 項；瀏覽器切到背景會自動放掉）
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !navigator.wakeLock) return;
    if (rec.on) navigator.wakeLock.request('screen').then(function (w) { rec.wake = w; }).catch(function () {});
    else if (asr.on) navigator.wakeLock.request('screen').then(function (w) { asr.wake = w; }).catch(function () {});
  });
  window.addEventListener('beforeunload', function (e) { if (rec.on || asr.on || gen.on) { e.preventDefault(); e.returnValue = ''; } });

  /* ---------- 錄音檔 ---------- */
  var st = { blob: null, url: '' };
  var player = $('#player');
  function confirmReplace() {
    return window.confirm('現在這段錄音還沒轉文字，要換成新的嗎？（舊的會不見，可以先按「下載錄音檔」）');
  }
  function setAudio(blob, name, dur) {
    m.audioName = name; m.audioDur = dur || 0;
    showAudio(blob, name, dur);
    save(true);
    // v4：超過 200 MB 的檔案（例如影片）不存進這台裝置，免得手機空間不夠（品質檢查第 27 項）；回傳有沒有存成功（第 20 項）
    if (blob.size > 200 * 1048576) { toast('這個檔案很大，沒有存進這台裝置。轉好文字前請不要關網頁', 8000); return Promise.resolve(false); }
    // 刪掉比較舊的錄音，只留最近 3 場，免得手機空間被吃光
    var mid = m.id;
    return idb('audio', 'readwrite', function (s) { s.put({ blob: blob, name: name, dur: dur || 0, t: Date.now() }, mid); }).then(function () {
      idbAll('audio').then(function (all) {
        all.sort(function (a, b) { return (b.value.t || 0) - (a.value.t || 0); });
        var old = all.slice(3);
        if (old.length) return idb('audio', 'readwrite', function (s) { old.forEach(function (x) { s.delete(x.key); }); });
      }).catch(function () {});
      return true;
    }, function () { return false; });
  }
  function showAudio(blob, name, dur, quiet) {
    st.blob = blob;
    if (st.url) URL.revokeObjectURL(st.url);
    st.url = URL.createObjectURL(blob);
    player.src = st.url;
    fixDur = false;
    $('#audioBox').hidden = false;
    m.audioName = name || m.audioName;
    if (dur) m.audioDur = dur;
    audioInfo();
    if (!quiet) $('#audioBox').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function audioInfo() {
    var sz = st.blob ? st.blob.size / 1048576 : 0;
    $('#audioInfo').textContent = (m.audioName || '錄音') + '・' + (m.audioDur ? durText(m.audioDur) : '長度讀取中') + '・' + (sz >= 1 ? sz.toFixed(1) + ' MB' : Math.max(1, Math.round(sz * 1024)) + ' KB');
    estimate();
  }
  var fixDur = false;
  // MediaRecorder 錄的 webm 沒寫長度，Chrome 會顯示無限長、也不能跳著聽：先跳到很後面讓它算出長度
  player.addEventListener('loadedmetadata', function () {
    if (player.duration === Infinity || isNaN(player.duration)) {
      fixDur = true;
      try { player.currentTime = 1e101; } catch (e) {}
    } else gotDur(player.duration);
  });
  player.addEventListener('durationchange', function () {
    if (fixDur && isFinite(player.duration) && player.duration > 0) { fixDur = false; gotDur(player.duration); try { player.currentTime = 0; } catch (e) {} }
  });
  function gotDur(d) {
    if (!isFinite(d) || d <= 0) return;
    if (!m.audioDur || Math.abs(m.audioDur - d) > 2) { m.audioDur = d; save(); }
    audioInfo();
  }
  $('#fileIn').addEventListener('change', function () {
    var f = this.files && this.files[0];
    this.value = '';
    if (!f) return;
    if (asr.on || rec.on) { toast('錄音或轉文字中，等一下再換檔案'); return; }   // v4：品質檢查第 16 項
    if (st.blob && !m.utts.length && !confirmReplace()) return;
    if (m.utts.length) { startNew(); }
    setAudio(f, f.name, 0);
  });
  $('#dlAudio').addEventListener('click', function () {
    if (!st.blob) return;
    var a = document.createElement('a'); a.href = st.url; a.download = m.audioName || ('會議錄音.' + extOf(st.blob.type || ''));
    document.body.appendChild(a); a.click(); a.remove();
  });
  function clearAudio(keepDb) {
    st.blob = null;
    if (st.url) URL.revokeObjectURL(st.url);
    st.url = ''; player.removeAttribute('src'); try { player.load(); } catch (e) {}
    $('#audioBox').hidden = true;
    if (!keepDb) idb('audio', 'readwrite', function (s) { s.delete(m.id); }).catch(function () {});
  }
  twice($('#dropAudio'), '確定換掉？再按一次', function () {
    clearAudio(); m.audioName = ''; m.audioDur = 0; save(); updateStatus();
  });

  /* ---------- 聽某一段 ---------- */
  var stopAt = 0;
  function playAt(s, len) {
    if (!st.blob) { toast('這場會議的錄音不在這台裝置上，不能播放'); return; }
    try { player.currentTime = Math.max(0, s - 0.3); } catch (e) {}
    stopAt = len ? s + len : 0;
    var p = player.play(); if (p && p.catch) p.catch(function () {});
  }
  player.addEventListener('timeupdate', function () { if (stopAt && player.currentTime >= stopAt) { stopAt = 0; player.pause(); } });

  /* ---------- 金鑰 ---------- */
  function skey() { return (load(SKEY, '') || '').trim(); }
  function ckey() { return (load(CKEY, '') || '').trim(); }
  function cmodel() { var x = load(LS + 'cmodel', 'claude-sonnet-5-5'); return MODELS[x] ? x : 'claude-sonnet-5-5'; }
  function keyUI(kind) {
    var input = $('#' + kind), saved = $('#' + kind + 'Saved'), getter = kind === 'skey' ? skey : ckey, lsKey = kind === 'skey' ? SKEY : CKEY;
    var paint = function () {
      var k = getter();
      input.value = ''; input.placeholder = k ? '已存好（' + mask(k) + '）' : (kind === 'skey' ? '貼上 Soniox 的金鑰' : '貼上 sk-ant- 開頭的金鑰');
      saved.textContent = k ? '已存好金鑰 ' + mask(k) + '，只存在這台裝置。' : '還沒有金鑰。';
      $('#' + kind + 'Change').hidden = !k; $('#' + kind + 'Del').hidden = !k;
      updateStatus();
    };
    var commit = function () {
      var v = input.value.trim().replace(/\s+/g, '');
      if (!v) return;
      store(lsKey, v); paint(); $('#' + kind + 'Msg').textContent = '存好了，可以按「測試金鑰」。';
      if (kind === 'ckey') client = null;
    };
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') commit(); });
    $('#' + kind + 'Change').addEventListener('click', function () { input.placeholder = '貼上新的金鑰'; input.focus(); });
    twice($('#' + kind + 'Del'), '確定刪除', function () {
      try { localStorage.removeItem(lsKey); } catch (e) {}
      if (kind === 'ckey') client = null;
      paint(); $('#' + kind + 'Msg').textContent = '已刪除（開會即時翻譯也一起刪了，因為是同一把）。';
    });
    paint();
    return paint;
  }
  Array.prototype.forEach.call(document.querySelectorAll('.show'), function (b) {
    b.addEventListener('click', function () { var i = $('#' + b.getAttribute('data-for')); var sh = i.type === 'password'; i.type = sh ? 'text' : 'password'; b.textContent = sh ? '隱藏' : '顯示'; });
  });
  $('#cmodel').value = cmodel();
  $('#cmodel').addEventListener('change', function () { store(LS + 'cmodel', $('#cmodel').value); updateStatus(); });
  $('#sides').value = sides().join('\n');
  $('#sides').addEventListener('input', function () { store(LS + 'sides', $('#sides').value); renderSpkSoon(); });
  // v4：打字時不要每個字都重建所有講者選單，停 0.4 秒再畫（第 30 項：兩小時會議在 iPhone 上會卡）
  var spkT = null;
  function renderSpkSoon() { clearTimeout(spkT); spkT = setTimeout(renderSpk, 400); }

  /* ---------- Soniox 錄音檔辨識：上傳 → 建立工作 → 等它做完 → 拿逐字稿 → 刪掉雲端的檔案 ---------- */
  var asr = { on: false, xhr: null, t0: 0, timer: null, cancel: false, pollT: null };
  function keyterms() {
    var raw = (m.terms || '').split(/[\n、,，;；]+/).concat(peopleNames());
    var seen = {}, out = [];
    raw.forEach(function (t) {
      t = t.replace(/[<>{}\[\]\\]/g, '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 50 || t.split(' ').length > 5 || seen[t.toLowerCase()]) return;
      seen[t.toLowerCase()] = 1; out.push(t);
    });
    return out.slice(0, 200);
  }
  function asrCost(sec) { return (sec || 0) / 3600 * SX_PRICE; }
  function estimate() {
    if (!st.blob) { $('#asrNote').textContent = ''; return; }
    var t = m.audioDur ? '這段 ' + durText(m.audioDur) + '，轉文字約 ' + money(asrCost(m.audioDur)) + '。' : '';
    if (m.audioDur > 300 * 60) t += 'Soniox 一個檔最長 300 分鐘，這段太長了。';
    if (m.utts.length) t += '這段已經轉好了，再按一次會重新轉、重新收費。';
    else t += '大約要等錄音長度的十分之一到五分之一，請保持網頁開著。';
    $('#asrNote').textContent = t;
  }
  function sxErr(status, body) {
    var msg = (body && (body.message || body.error_message)) || '', type = (body && body.error_type) || '';
    if (status === 0) return '連不上 Soniox，請檢查網路後再試';
    if (status === 401) return 'Soniox 金鑰不對，請到「設定」重新貼上';
    if (status === 402) return 'Soniox 帳戶餘額不夠，請到 Soniox 加值';
    if (status === 413) return '檔案太大，Soniox 收不下';
    if (status === 429) return 'Soniox 一時太忙或同時太多工作，請過一分鐘再試';
    if (status >= 500) return 'Soniox 暫時有問題，請過一下再試';
    return 'Soniox 回覆錯誤（' + status + '）' + (msg ? '：' + msg : type ? '：' + type : '');
  }
  // 送一個要求給 Soniox；上傳檔案時可以看進度
  function sxReq(method, path, body, onUp) {
    return new Promise(function (res, rej) {
      var x = new XMLHttpRequest();
      asr.xhr = x;
      x.open(method, SX_API + path);
      x.setRequestHeader('Authorization', 'Bearer ' + skey());
      if (body && !(body instanceof FormData)) { x.setRequestHeader('Content-Type', 'application/json'); body = JSON.stringify(body); }
      x.timeout = 0;
      if (onUp) {
        x.upload.onprogress = function (e) { if (e.lengthComputable) onUp(e.loaded / e.total); };
        x.upload.onload = function () { onUp(1); };
      }
      x.onload = function () {
        var b = null; try { b = JSON.parse(x.responseText); } catch (e) {}
        if (x.status >= 200 && x.status < 300) res(b || {});
        else { var er = new Error(sxErr(x.status, b)); er.status = x.status; er.body = b; rej(er); }
      };
      x.onerror = function () { var er = new Error(sxErr(0)); er.status = 0; rej(er); };
      x.onabort = function () { var er = new Error('已取消'); er.abort = true; rej(er); };
      x.send(body || null);
    });
  }
  function sxCleanup(tid, fid) {   // 做完就刪掉雲端的逐字稿和錄音（Soniox 不會自己刪，30 天後才清）
    var k = skey(), h = { Authorization: 'Bearer ' + k };
    if (tid) fetch(SX_API + '/transcriptions/' + tid, { method: 'DELETE', headers: h }).catch(function () {});
    if (fid) fetch(SX_API + '/files/' + fid, { method: 'DELETE', headers: h }).catch(function () {});
  }
  function sxConfig(fid, withTerms) {
    var cfg = { model: SX_MODEL, file_id: fid, enable_speaker_diarization: true, enable_language_identification: true,
                language_hints: m.lang ? [m.lang] : ['zh', 'ja', 'en'] };
    var kt = withTerms ? keyterms() : [];
    if (kt.length) cfg.context = { terms: kt };
    return cfg;
  }
  function runAsr() {
    if (asr.on) { asr.cancel = true; if (asr.xhr) asr.xhr.abort(); clearTimeout(asr.pollT); return; }
    if (!st.blob) { toast('先錄音或選一個錄音檔'); return; }
    if (!skey()) { openSetup(); $('#skeyMsg').textContent = '先貼上你自己的 Soniox 金鑰，才能分講者、轉文字。'; return; }
    if (rec.on) { toast('先停止錄音'); return; }
    if (m.audioDur > 300 * 60) { toast('Soniox 一個檔最長 300 分鐘，這段太長了', 5000); return; }
    asr.on = true; asr.cancel = false; asr.t0 = Date.now();
    var btn = $('#asrBtn'); btn.textContent = '取消'; btn.classList.remove('primary');
    var up = 0, stage = 'up', fid = '', tid = '';
    var show = function () {
      var s = Math.round((Date.now() - asr.t0) / 1000);
      $('#asrNote').textContent = stage === 'up' ? '上傳錄音中… ' + Math.round(up * 100) + '%'
        : 'Soniox 正在分講者、轉文字…已等 ' + durText(s) + '。請保持網頁開著、螢幕不要關。';
      updateStatus();
    };
    asr.timer = setInterval(show, 1000); show();
    asr.wake = null;
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function (x) { asr.wake = x; }).catch(function () {});
    var b = st.blob, nm = m.audioName || ('audio.' + extOf(b.type || ''));
    var fd = new FormData(); fd.append('file', b, nm);
    var create = function (withTerms) {
      return sxReq('POST', '/transcriptions', sxConfig(fid, withTerms)).catch(function (e) {
        // 專有名詞格式不被接受時，拿掉再送一次
        if (withTerms && e.status === 400 && keyterms().length) { toast('專有名詞沒被接受，先不用專有名詞再試一次', 4000); return create(false); }
        throw e;
      });
    };
    var poll = function () {
      return new Promise(function (res, rej) {
        (function tick() {
          if (asr.cancel) { var er = new Error('已取消'); er.abort = true; rej(er); return; }
          sxReq('GET', '/transcriptions/' + tid).then(function (r) {
            if (r.status === 'completed') res(r);
            else if (r.status === 'error') { var er = new Error('Soniox 轉文字失敗' + (r.error_message ? '：' + r.error_message : '')); rej(er); }
            else asr.pollT = setTimeout(tick, 3000);
          }, function (e) {
            if (e.status === 0 || e.status === 429 || e.status >= 500) asr.pollT = setTimeout(tick, 5000);   // 網路一時斷掉就再等
            else rej(e);
          });
        })();
      });
    };
    var info = null;
    sxReq('POST', '/files', fd, function (p) { up = p; show(); }).then(function (f) {
      fid = f.id; stage = 'wait'; up = 1; show();
      if (asr.cancel) { var er = new Error('已取消'); er.abort = true; throw er; }
      return create(true);
    }).then(function (t) {
      tid = t.id; return poll();
    }).then(function (r) {
      info = r; return sxReq('GET', '/transcriptions/' + tid + '/transcript');
    }).then(function (tr) {
      return gotTranscript(tr, info);
    }).catch(function (e) {
      if (!e.abort) { $('#asrNote').textContent = e.message; toast(e.message, 6000); }
      else estimate();
    }).then(function () {
      sxCleanup(tid, fid);
      clearInterval(asr.timer); clearTimeout(asr.pollT); asr.on = false; asr.xhr = null;
      if (asr.wake) { try { asr.wake.release(); } catch (e) {} asr.wake = null; }
      btn.textContent = '分出講者並轉成文字'; btn.classList.add('primary');
      updateStatus();
    });
  }
  // v4：已經轉好文字時要按兩次，會重新收費、講者名字要重填（品質檢查第 17 項）
  var asrArmed = 0;
  $('#asrBtn').addEventListener('click', function () {
    var btn = $('#asrBtn');
    if (!asr.on && m.utts.length && Date.now() - asrArmed > 4000) {
      asrArmed = Date.now(); btn.classList.add('sure'); btn.textContent = '會重新收費、講者名字要重填，再按一次';
      setTimeout(function () { if (!asr.on) { btn.classList.remove('sure'); btn.textContent = '分出講者並轉成文字'; } }, 4000);
      return;
    }
    asrArmed = 0; btn.classList.remove('sure');
    runAsr();
  });

  // Soniox 的中文是簡體：講中文的段落轉成台灣繁體，只換字形不換用詞（和「開會即時翻譯」一樣）；日文的漢字不動
  var ccP = null;
  function loadCC() {
    if (ccP) return ccP;
    ccP = new Promise(function (res) {
      if (window.OpenCC) { res(window.OpenCC); return; }
      var sc = document.createElement('script'); sc.src = '../vendor/opencc.js?v=1';
      sc.onload = function () { res(window.OpenCC || null); }; sc.onerror = function () { ccP = null; res(null); };
      document.head.appendChild(sc);
    }).then(function (O) { try { return O ? O.Converter({ from: 'cn', to: 'tw' }) : null; } catch (e) { return null; } });
    return ccP;
  }
  function gotTranscript(r, info) {
    var tokens = (r && r.tokens) || [];
    return loadCC().then(function (conv) { gotTranscript2(tokens, info, conv); });
  }
  function gotTranscript2(tokens, info, conv) {
    var utts = buildUtts(tokens);
    if (conv) utts.forEach(function (u) { if (u.lang === 'zh') u.text = conv(u.text).replace(/發佈/g, '發布'); });
    if (!utts.length) {   // v4：沒辨識到講話也照樣收費，記進費用（品質檢查第 26 項）
      var d0 = (info && info.audio_duration_ms) ? info.audio_duration_ms / 1000 : (m.audioDur || 0);
      m.cost.asr += asrCost(d0); save(true); updateStatus();
      $('#asrNote').textContent = '沒有辨識到講話的聲音。這次轉文字約 ' + money(asrCost(d0)) + '。'; return;
    }
    var dur = 0; tokens.forEach(function (t) { if (t.end_ms / 1000 > dur) dur = t.end_ms / 1000; });
    if (info && info.audio_duration_ms) dur = info.audio_duration_ms / 1000;
    if (m.audioDur && m.audioDur > dur) dur = m.audioDur;
    m.cost.asr += asrCost(dur);
    m.utts = utts;
    var lc = {}; tokens.forEach(function (t) { if (t.language) lc[t.language] = (lc[t.language] || 0) + 1; });
    m.lang_detected = Object.keys(lc).sort(function (a, b) { return lc[b] - lc[a]; })[0] || '';
    var order = [], spk = {};
    utts.forEach(function (u) { if (!spk[u.spk]) { spk[u.spk] = { name: '', side: '' }; order.push(u.spk); } });
    m.spk = spk; m.order = order;
    autoSides();
    save(true);
    $('#asrNote').textContent = '轉好了：' + order.length + ' 位講者、' + utts.length + ' 段話。這次轉文字約 ' + money(asrCost(dur)) + '。';
    renderAll();
    $('#s3').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // 把 Soniox 的一個個字接成「一個人講的一段話」（字本身帶空格，直接接起來）
  function buildUtts(tokens) {
    var out = [], cur = null;
    tokens.forEach(function (w) {
      if (!w || !w.text) return;
      var sp = 'S' + (w.speaker || '1'), s = (+w.start_ms || 0) / 1000, e = (+w.end_ms || +w.start_ms || 0) / 1000;
      var brk = !cur || cur.spk !== sp || s - cur.e > 2.5 || (cur.e - cur.s > 90 && /[。．？！.?!]\s*$/.test(cur.text));
      if (brk) { if (cur) out.push(cur); cur = { s: s, e: e, spk: sp, text: w.text.replace(/^\s+/, ''), lc: {} }; }
      else { cur.text += w.text; cur.e = e; }
      if (w.language) cur.lc[w.language] = (cur.lc[w.language] || 0) + w.text.length;
    });
    if (cur) out.push(cur);
    return out.map(function (u) { var lc = u.lc || {}; delete u.lc; u.lang = Object.keys(lc).sort(function (a, b) { return lc[b] - lc[a]; })[0] || ''; u.text = u.text.replace(/\s+/g, ' ').trim(); u.s = Math.round(u.s * 10) / 10; u.e = Math.round(u.e * 10) / 10; return u; }).filter(function (u) { return u.text; });
  }

  /* ---------- 誰是誰 ---------- */
  function spkLabel(id) { var i = m.order.indexOf(id); return '講者 ' + (i + 1); }
  function spkColor(id) { var i = m.order.indexOf(id); return COLORS[(i < 0 ? 0 : i) % COLORS.length]; }
  function who(id) {
    var sp = m.spk[id] || {};
    return { name: (sp.name || '').trim() || spkLabel(id), side: (sp.side || '').trim(), named: !!(sp.name || '').trim() };
  }
  function renderSpk() {
    var box = $('#spk');
    if (!m.utts.length) { box.innerHTML = ''; return; }
    var stats = {};
    m.utts.forEach(function (u) { var x = stats[u.spk] = stats[u.spk] || { sec: 0, n: 0, list: [] }; x.sec += Math.max(0, u.e - u.s); x.n++; x.list.push(u); });
    var sideOpts = sides();
    var dl = '<datalist id="pplList">' + peopleNames().map(function (n) { return '<option value="' + esc(n) + '">'; }).join('') + '</datalist>';
    box.innerHTML = dl + m.order.map(function (id) {
      var sp = m.spk[id], x = stats[id] || { sec: 0, n: 0, list: [] };
      var smp = x.list.slice().sort(function (a, b) { return (b.e - b.s) - (a.e - a.s); }).slice(0, 3).sort(function (a, b) { return a.s - b.s; });
      var opts = '<option value="">哪一方？</option>' + sideOpts.concat(sp.side && sideOpts.indexOf(sp.side) < 0 ? [sp.side] : []).map(function (s) {
        return '<option' + (s === sp.side ? ' selected' : '') + '>' + esc(s) + '</option>';
      }).join('');
      return '<div class="sp" data-id="' + esc(id) + '" style="--c:' + spkColor(id) + '">' +
        '<div class="top"><span class="lab">' + spkLabel(id) + '</span>' +
        '<input type="text" class="nm" list="pplList" placeholder="名字" value="' + esc(sp.name || '') + '">' +
        '<select class="sd">' + opts + '</select>' +
        '<span class="stat">講了 ' + durText(x.sec) + '・' + x.n + ' 段' + '</span></div>' +
        (sp.guess ? '<div class="guess">名字是從對話裡猜的，請確認</div>' : '') +
        '<div class="smp">' + smp.map(function (u) {
          var t = u.text.length > 90 ? u.text.slice(0, 90) + '…' : u.text;
          return '<div><button type="button" class="pl" data-s="' + u.s + '" data-l="' + Math.min(10, u.e - u.s + 0.5) + '">▶ ' + hms(u.s).replace(/^00:/, '') + '</button><span>' + esc(t) + '</span></div>';
        }).join('') + '</div></div>';
    }).join('');
  }
  $('#spk').addEventListener('input', function (e) {
    var card = e.target.closest('.sp'); if (!card) return;
    var sp = m.spk[card.getAttribute('data-id')]; if (!sp) return;
    if (e.target.classList.contains('nm')) {
      sp.name = e.target.value; sp.guess = false;
      var g = card.querySelector('.guess'); if (g) g.remove();
      var s = sideOfName(sp.name);
      if (s && (!sp.side || sp.autoSide)) { sp.side = s; sp.autoSide = true; card.querySelector('.sd').value = s; }
      save(); renderTxLabels();
    }
  });
  $('#spk').addEventListener('change', function (e) {
    var card = e.target.closest('.sp'); if (!card) return;
    var sp = m.spk[card.getAttribute('data-id')]; if (!sp) return;
    if (e.target.classList.contains('sd')) { sp.side = e.target.value; sp.autoSide = false; save(); renderTxLabels(); }
  });
  $('#spk').addEventListener('click', function (e) {
    var b = e.target.closest('.pl'); if (!b) return;
    playAt(+b.getAttribute('data-s'), +b.getAttribute('data-l'));
  });

  /* ---------- 逐字稿 ---------- */
  function spkOptions(sel) {
    return m.order.map(function (id) { var w = who(id); return '<option value="' + esc(id) + '"' + (id === sel ? ' selected' : '') + '>' + esc(w.name) + '</option>'; }).join('');
  }
  function renderTx() {
    var box = $('#tx');
    if (!m.utts.length) { box.innerHTML = ''; return; }
    box.innerHTML = m.utts.map(function (u, i) {
      return '<div class="u" data-i="' + i + '"><span class="t" data-s="' + u.s + '">' + hms(u.s) + '</span>' +
        '<select style="--c:' + spkColor(u.spk) + '">' + spkOptions(u.spk) + '</select><span class="w">' + esc(u.text) + '</span></div>';
    }).join('');
  }
  function renderTxLabels() {
    Array.prototype.forEach.call(document.querySelectorAll('#tx .u select'), function (s) {
      var i = +s.parentNode.getAttribute('data-i'); s.innerHTML = spkOptions(m.utts[i].spk);
    });
  }
  $('#tx').addEventListener('change', function (e) {
    if (e.target.tagName !== 'SELECT') return;
    var i = +e.target.parentNode.getAttribute('data-i');
    m.utts[i].spk = e.target.value; e.target.style.setProperty('--c', spkColor(e.target.value));
    save(); renderSpk();
  });
  $('#tx').addEventListener('click', function (e) {
    var t = e.target.closest('.t'); if (t) playAt(+t.getAttribute('data-s'), 0);
  });

  function transcriptText() {
    var lines = [], last = null;
    m.utts.forEach(function (u) {
      var w = who(u.spk), key = w.name + '|' + w.side;
      if (last && last.key === key && u.s - last.e < 5) { last.text += ' ' + u.text; last.e = u.e; return; }
      last = { key: key, s: u.s, e: u.e, label: w.name + (w.side ? '（' + w.side + '）' : ''), text: u.text };
      lines.push(last);
    });
    return lines.map(function (l) { return '[' + hms(l.s) + '] ' + l.label + '：' + l.text; }).join('\n');
  }

  /* ---------- Claude：整理會議紀錄 ---------- */
  var sdkP = null, client = null, clientKey = '';
  function loadSDK() {
    if (window.AnthropicSDK) return Promise.resolve(window.AnthropicSDK);
    if (sdkP) return sdkP;
    sdkP = new Promise(function (res, rej) {
      var sc = document.createElement('script');
      sc.src = '../vendor/anthropic-sdk.js?v=1';
      sc.onload = function () { window.AnthropicSDK ? res(window.AnthropicSDK) : rej(new Error('sdk-load')); };
      sc.onerror = function () { sdkP = null; rej(new Error('sdk-load')); };
      document.head.appendChild(sc);
    });
    return sdkP;
  }
  function getClient() {
    var k = ckey();
    if (!k) return Promise.reject(new Error('no-key'));
    return loadSDK().then(function (A) {
      if (!client || clientKey !== k) { client = new A({ apiKey: k, dangerouslyAllowBrowser: true, maxRetries: 1 }); clientKey = k; }
      return client;
    });
  }
  function claudeErr(e) {
    var A = window.AnthropicSDK;
    if (e && e.message === 'no-key') return '請先到「設定」貼上你的 Claude API 金鑰';
    if (e && e.message === 'sdk-load') return 'Claude 元件下載失敗，請檢查網路後重新整理';
    if (e && e.refusal) return 'Claude 沒有整理這份內容';
    var is = function (k) { return A && typeof A[k] === 'function' && e instanceof A[k]; };
    if (e && e.status === 413) return '逐字稿太長，Claude 一次收不下。可以按「複製給 Claude」分段貼到 claude.ai 整理';   // v4：第 29 項
    if (A) {
      if (is('AuthenticationError')) return 'Claude 金鑰不對，請到「設定」重新貼上';
      if (is('PermissionDeniedError')) return '這把 Claude 金鑰沒有權限使用這個模型';
      if (is('PaymentRequiredError')) return 'Anthropic 帳戶額度不足，請到 Console 加值';
      if (is('RateLimitError')) return 'Claude 一時太忙，請過一下再試';
      if (is('BadRequestError')) return /credit/i.test(e.message || '') ? 'Anthropic 帳戶額度不足，請到 Console 加值' : 'Claude 不接受這個請求：' + (e.message || '');
      if (is('APIConnectionError')) return '連不上 Claude，請檢查網路';
      if (is('APIError')) return 'Claude 暫時有問題，請過一下再試';
    }
    return '整理失敗：' + ((e && e.message) || '原因不明');
  }
  function usageCost(msg, model) {
    var u = msg && msg.usage; if (!u) return 0;
    var inT = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    var md = CLAUDE_PRICE[msg.model] ? msg.model : model;
    var pr = CLAUDE_PRICE[md] || CLAUDE_PRICE['claude-sonnet-5-5'];
    if ((md || '').indexOf('claude-haiku-5-5') === 0 && inT > 100000) pr = [0.50, 2.50];   // v4：Haiku 超過 10 萬 token 單價較高（品質檢查第 6 項）
    return (inT * pr[0] + (u.output_tokens || 0) * pr[1]) / 1e6;
  }
  function sysPrompt() {
    var sd = sides();
    return '你是台灣公司的資深會議記錄，負責把會議逐字稿整理成正式的中文會議紀錄。\n' +
      '寫紀錄的人屬於「' + sd[0] + '」，請從' + sd[0] + '的角度整理。\n' +
      '規則：\n' +
      '1. 用台灣慣用的繁體中文和台灣用語（例如：軟體、品質、專案、資訊、交期、報價），不要用簡體字或中國用語。\n' +
      '2. 逐字稿可能是日文、英文、中文或混著講，內容都翻成中文寫進紀錄；人名、公司名、產品名、型號照會議資料的寫法，沒有就保留原文。\n' +
      '3. 只寫逐字稿裡真的有講的內容，不要自己補充或編造。數字、金額、數量、日期、期限照原文寫清楚。聽不清楚或前後矛盾的地方寫「（逐字稿不清楚）」。\n' +
      '4. 逐字稿是語音辨識的結果，可能有錯字，講者也可能被分錯。用上下文判斷。講者沒有名字（例如「講者 2」）時，可以依內容和與會者名單推測是誰，推測的後面加「（推測）」。\n' +
      '5. 每個重點都要寫清楚是哪一方、誰說的，例如「客戶（田中）：希望交期提前到 3 月」。\n' +
      '6. 用純文字排版，不要用 Markdown 的 #、**、表格。段落標題用【】，項目用「・」，待辦事項用 1. 2. 3. 編號。\n' +
      '7. 長度跟會議內容成正比，不要灌水；閒聊、寒暄不用寫。\n\n' +
      '格式：\n' +
      '會議名稱：\n日期：\n會議長度：\n\n' +
      '【與會者】\n依各方列出（' + sd.join('、') + '），名字後面可以加職稱或角色（有提到才寫）。\n\n' +
      '【會議摘要】\n3～6 句話講完這場會議的目的和結論。\n\n' +
      '【討論重點】\n依議題分段，每個議題一個小標題，底下用「・哪一方（誰）：內容」寫出各方的說法、要求、提出的數字。\n\n' +
      '【決議事項】\n雙方已經講定的事。沒有就寫「無」。\n\n' +
      '【待辦事項】\n1. 要做的事｜負責：誰（哪一方）｜期限：日期，沒講就寫「未定」\n\n' +
      '【待確認／未解決】\n還沒談定、要回去確認或下次再談的事。沒有就寫「無」。';
  }
  function userMsg() {
    var unnamed = m.order.filter(function (id) { return !who(id).named; }).length;
    var info = '會議名稱：' + (m.title || '（沒填）') + '\n日期：' + (m.date || '（沒填）') + '\n會議長度：' + durText(m.audioDur || (m.utts.length ? m.utts[m.utts.length - 1].e : 0)) +
      '\n各方：' + sides().join('、') + '（' + sides()[0] + '是寫紀錄的這一方）' +
      '\n與會者名單：\n' + (m.people || '（沒填）') +
      '\n議程、專有名詞：' + (m.terms || '（沒填）') +
      (unnamed ? '\n注意：有 ' + unnamed + ' 位講者沒有標名字。' : '');
    return '<會議資料>\n' + info + '\n</會議資料>\n\n<逐字稿>\n' + transcriptText() + '\n</逐字稿>\n\n請依照格式整理成會議紀錄，只輸出紀錄本身。';
  }
  var gen = { on: false, stream: null, stop: false };
  function runGen() {
    // v4：太早按停止（Claude 元件還在下載）也停得下來（品質檢查第 23 項）
    if (gen.on) { gen.stop = true; try { if (gen.stream) gen.stream.abort(); } catch (e) {} return; }
    if (!m.utts.length) { toast('先轉成文字'); return; }
    if (!ckey()) { openSetup(); $('#ckeyMsg').textContent = '先貼上你自己的 Claude 金鑰，才能在網頁裡整理。沒有金鑰也可以關掉設定，按「複製給 Claude」。'; return; }
    var user = userMsg();
    var model = cmodel();
    gen.on = true; gen.stop = false;
    var btn = $('#genBtn'); btn.textContent = '停止'; btn.classList.remove('primary');
    var ta = $('#minutes'), old = ta.value || m.minutes || ''; ta.value = ''; var t0 = Date.now();   // v4：記住舊紀錄，停止或出錯時可以還原（第 24 項）
    $('#genNote').textContent = 'Claude（' + MODELS[model] + '）整理中…';
    getClient().then(function (c) {
      if (gen.stop) { var ab = new Error('stopped'); ab.stopped = true; throw ab; }
      var params = { model: model, max_tokens: 16000, output_config: { effort: 'medium' }, system: sysPrompt(), messages: [{ role: 'user', content: user }] };
      var s;
      if (model === 'claude-sonnet-5-5') { params.betas = ['server-side-fallback-2026-07-01']; params.fallbacks = 'default'; s = c.beta.messages.stream(params); }
      else s = c.messages.stream(params);
      gen.stream = s;
      var acc = '';
      s.on('text', function (d) {
        acc += d; ta.value = acc;
        $('#genNote').textContent = 'Claude（' + MODELS[model] + '）整理中…' + acc.length + ' 字';
      });
      return s.finalMessage().then(function (msg) {
        var cost = usageCost(msg, model); m.cost.claude += cost;
        if (msg.stop_reason === 'refusal') { var e = new Error('refusal'); e.refusal = true; throw e; }
        var out = msg.content.filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('').trim();
        out = out.replace(/^\s*#+\s*/gm, '').replace(/\*\*/g, '');
        ta.value = out; m.minutes = out; save(true);
        $('#genNote').textContent = '好了，花了 ' + durText(Math.max(1, (Date.now() - t0) / 1000)) + '，這次約 ' + money(cost) + (msg.stop_reason === 'max_tokens' ? (model === 'claude-sonnet-5-5' ? '。紀錄太長被截斷了，可以分段整理' : '。紀錄太長被截斷了，可以改用 Sonnet 或分段整理') : '') + '。可以直接在下面修改。';   // v4：已經是 Sonnet 就不提 Sonnet（第 29 項）
      });
    }).catch(function (e) {
      var A = window.AnthropicSDK;
      // v4：停止或出錯時，已經產生的費用照算（第 26 項）；舊紀錄還在，問要不要還原（第 24 項）
      try { if (gen.stream && gen.stream.currentMessage) { var cm = gen.stream.currentMessage; if (cm && cm.usage) m.cost.claude += usageCost(cm, model); } } catch (er) {}
      var restore = function () {
        if (!old) { m.minutes = ta.value; save(); return; }
        if (!ta.value.trim()) { ta.value = old; return; }
        var note = $('#genNote'), b2 = document.createElement('button');
        b2.type = 'button'; b2.textContent = '還原上一版紀錄';
        b2.onclick = function () { ta.value = old; m.minutes = old; save(true); note.textContent = '已還原上一版。'; };
        note.appendChild(document.createTextNode(' ')); note.appendChild(b2);
        m.minutes = ta.value; save();
      };
      if (e && e.stopped || (A && typeof A.APIUserAbortError === 'function' && e instanceof A.APIUserAbortError)) { $('#genNote').textContent = '已停止。'; restore(); return; }
      $('#genNote').textContent = claudeErr(e); toast(claudeErr(e), 6000);
      if (!ta.value.trim()) ta.value = old; else restore();
    }).then(function () {
      gen.on = false; gen.stream = null;
      btn.textContent = '重新整理一次'; btn.classList.add('primary');
      updateStatus();
    });
  }
  var genArmed = 0;
  $('#genBtn').addEventListener('click', function () {
    var btn = $('#genBtn');
    if (!gen.on && $('#minutes').value.trim() && Date.now() - genArmed > 4000) {
      genArmed = Date.now(); btn.classList.add('sure'); btn.textContent = '會蓋掉下面的紀錄，再按一次';
      setTimeout(function () { if (!gen.on) { btn.classList.remove('sure'); btn.textContent = '重新整理一次'; } }, 4000);
      return;
    }
    genArmed = 0; btn.classList.remove('sure');
    runGen();
  });

  /* ---------- 複製、下載 ---------- */
  function baseName() { return ((m.date || today()) + ' ' + (m.title || '會議')).replace(/[\\\/:*?"<>|]+/g, ' ').trim(); }
  function download(text, name) {
    var blob = new Blob(['\ufeff' + text.replace(/\r?\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }
  $('#copyBtn').addEventListener('click', function () {
    var t = $('#minutes').value; if (!t.trim()) { toast('還沒有紀錄'); return; }
    copyText(t, function () { toast('已複製，可以貼到 Email、LINE 或 Word'); });
  });
  function fallbackCopy(t) {
    var ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.left = '0'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select(); try { ta.setSelectionRange(0, t.length); } catch (e) {}
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove(); return ok;
  }
  function copyText(t, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, function () { if (fallbackCopy(t)) done(); else toast('複製失敗，請改用「下載逐字稿」'); });
    else if (fallbackCopy(t)) done(); else toast('複製失敗，請改用「下載逐字稿」');
  }
  // 不用 Claude 金鑰：把整理規則、會議資料和標好名字的逐字稿一起複製，貼到 claude.ai 或 Claude Duet
  function forClaude() {
    return sysPrompt() + '\n\n以下是這場會議的資料和逐字稿。\n\n' + userMsg();
  }
  $('#copyAi').addEventListener('click', function () {
    if (!m.utts.length) { toast('先轉成文字'); return; }
    var t = forClaude();
    copyText(t, function () {
      $('#genNote').textContent = '已複製（' + t.length + ' 字）。貼到 claude.ai 或 Claude Duet 送出，再把整理好的紀錄貼回下面的框框，就能修改、下載。';
      toast('已複製給 Claude，貼上送出就好', 3500);
    });
  });
  $('#dlMin').addEventListener('click', function () { var t = $('#minutes').value; if (!t.trim()) { toast('還沒有紀錄'); return; } download(t, baseName() + ' 會議紀錄.txt'); });
  $('#dlTx').addEventListener('click', function () { if (!m.utts.length) { toast('還沒有逐字稿'); return; } download(transcriptText(), baseName() + ' 逐字稿.txt'); });

  /* ---------- 設定、之前的會議 ---------- */
  function openSetup() { $('#setup').hidden = false; }
  $('#setupBtn').addEventListener('click', openSetup);
  $('#histBtn').addEventListener('click', function () { renderHist(); $('#hist').hidden = false; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
    b.addEventListener('click', function () { $('#' + b.getAttribute('data-close')).hidden = true; });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.overlay'), function (o) {
    o.addEventListener('click', function (e) { if (e.target === o) o.hidden = true; });
  });
  function renderHist() {
    var hist = loadJSON(LS + 'hist', []);
    var ul = $('#histList');
    if (!hist.length) { ul.innerHTML = '<li class="note">還沒有。</li>'; return; }
    ul.innerHTML = hist.map(function (x) {
      return '<li data-id="' + esc(x.id) + '"><span class="nm">' + esc(x.title || '（沒有名稱）') + (x.id === m.id ? '　← 現在這場' : '') +
        '<small>' + esc(x.date || '') + (x.utts && x.utts.length ? '・已轉文字' : '') + (x.minutes ? '・有紀錄' : '') + '</small></span>' +
        '<button type="button" class="del">刪除</button></li>';
    }).join('');
    Array.prototype.forEach.call(ul.querySelectorAll('li[data-id]'), function (li) {
      var id = li.getAttribute('data-id');
      li.querySelector('.nm').addEventListener('click', function () {
        if (busy()) { toast('錄音或處理中，等一下再換'); return; }
        openMeeting(id); $('#hist').hidden = true; window.scrollTo(0, 0);
      });
      twice(li.querySelector('.del'), '確定', function () {
        store(LS + 'hist', loadJSON(LS + 'hist', []).filter(function (x) { return x.id !== id; }));
        idb('audio', 'readwrite', function (s) { s.delete(id); }).catch(function () {});
        if (id === m.id) { m = newMeeting(); fillForm(); clearAudio(true); renderAll(); }
        renderHist();
      });
    });
  }
  function startNew() {
    save(true);
    m = newMeeting(); fillForm(); clearAudio(true); renderAll(); save(true);
  }
  $('#newMeet').addEventListener('click', function () {
    if (busy()) { toast('錄音或處理中，等一下再開新的'); return; }
    startNew(); $('#hist').hidden = true; window.scrollTo(0, 0); toast('開了一場新的會議');
  });

  /* ---------- 狀態列 ---------- */
  function updateStatus() {
    var parts = [];
    if (rec.on) parts.push('● 錄音中 ' + hms((Date.now() - rec.t0) / 1000));
    else if (asr.on) parts.push('轉文字中…');
    else if (gen.on) parts.push('整理紀錄中…');
    if (!skey()) parts.push('還沒填 Soniox 金鑰（按「設定」）');
    var c = m && m.cost ? m.cost : { asr: 0, claude: 0 };
    if (c.asr || c.claude) parts.push('這場：轉文字 ' + money(c.asr) + '・整理 ' + money(c.claude) + '・合計 ' + money(c.asr + c.claude));
    else if (!parts.length) parts.push('先錄音或上傳錄音檔');
    $('#status').textContent = parts.join('｜');
  }
  function renderAll() {
    var has = m.utts.length > 0;
    $('#s3').hidden = !has; $('#s4').hidden = !has;
    $('#genBtn').textContent = m.minutes ? '重新整理一次' : '整理成會議紀錄';
    $('#genNote').textContent = '';
    renderSpk(); renderTx(); estimate(); updateStatus();
  }

  /* ---------- 測試金鑰 ---------- */
  $('#skeyTest').addEventListener('click', function () {
    var msg = $('#skeyMsg');
    var typed = $('#skey').value.trim(); if (typed) { store(SKEY, typed.replace(/\s+/g, '')); paintS(); }
    if (!skey()) { msg.textContent = '先貼上金鑰。'; return; }
    msg.textContent = '測試中…（只查檔案清單，不收費）';
    fetch(SX_API + '/files?limit=1', { headers: { Authorization: 'Bearer ' + skey() } }).then(function (r) {
      msg.textContent = r.ok ? '✓ Soniox 金鑰可以用。' : '✗ ' + sxErr(r.status, null);
    }, function () { msg.textContent = '✗ ' + sxErr(0); });
  });
  $('#ckeyTest').addEventListener('click', function () {
    var msg = $('#ckeyMsg');
    var typed = $('#ckey').value.trim(); if (typed) { store(CKEY, typed.replace(/\s+/g, '')); client = null; paintC(); }
    if (!ckey()) { msg.textContent = '先貼上金鑰。'; return; }
    msg.textContent = '測試中…';
    getClient().then(function (c) {
      return c.messages.create({ model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user', content: '請回「好」' }] });
    }).then(function () { msg.textContent = '✓ Claude 金鑰可以用。'; }, function (e) { msg.textContent = '✗ ' + claudeErr(e); });
  });

  /* ---------- 開始 ---------- */
  var paintS = keyUI('skey'), paintC = keyUI('ckey');
  setSrc(srcMode);
  var curId = load(LS + 'cur', '');
  openMeeting(curId);
  if (!skey()) {
    var b = banner('第一次用：請先按右上角「設定」，貼上你自己的 <b>Soniox</b> API 金鑰（分講者、轉文字；和「開會即時翻譯」共用同一把）。' +
      (ckey() ? '<br>Claude 金鑰已經在「開會即時翻譯」存過了，會直接用同一把。' : '<br><b>Claude</b> 金鑰可填可不填：不填的話，轉好文字後按「複製給 Claude」，貼到 claude.ai 整理。') +
      '<br><button type="button" id="goSetup" class="primary">打開設定</button>');
    b.querySelector('#goSetup').onclick = function () { banner(''); openSetup(); };
  }
  checkLeftover();
  window.APP_READY = true;
  window.__mm = { get m() { return m; }, forClaude: forClaude, buildUtts: buildUtts, gotTranscript: gotTranscript, transcriptText: transcriptText, sysPrompt: sysPrompt, keyterms: keyterms, setAudio: setAudio };
})();
