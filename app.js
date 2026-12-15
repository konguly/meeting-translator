/* 開會即時翻譯：Chrome 內建語音辨識（Web Speech API）＋ Chrome 內建翻譯（Translator API） */
(function () {
  'use strict';

  var LANGS = {
    ja: { label: '日文', short: '日', rec: 'ja-JP' },
    en: { label: '英文', short: '英', rec: 'en-US' }
  };
  var LS = 'mt.';
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var HAS_TR = typeof self.Translator !== 'undefined';

  function $(s) { return document.querySelector(s); }
  function store(k, v) { try { localStorage.setItem(LS + k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) {} }
  function load(k, d) { try { var v = localStorage.getItem(LS + k); return v == null ? d : v; } catch (e) { return d; } }

  var st = {
    src: load('src', 'ja'),
    running: false,
    rec: null,
    segs: [],
    cur: null,
    nextId: 1,
    translators: {},   // lang -> Promise<Translator>
    trState: {},       // lang -> 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'error' | '下載中 xx%'
    target: {},        // lang -> 'zh-Hant' | 'zh'
    asrLocal: {},      // lang -> 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'none'
    quickEnds: 0,
    lastStart: 0,
    wake: null
  };
  if (!LANGS[st.src]) st.src = 'ja';

  var logEl = $('#log');

  /* ---------- 版本檢查：拿到新版就重新整理一次 ---------- */
  fetch('version.txt', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (v) {
    v = (v || '').trim(); if (!v) return;
    var old = load('ver', '');
    store('ver', v);
    if (old && old !== v && !st.running) location.reload();
  }).catch(function () {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});

  /* ---------- 小工具 ---------- */
  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 2500);
  }
  function setStatus(msg) { $('#status').textContent = msg; }
  function banner(html) { var b = $('#banner'); if (!html) { b.hidden = true; return; } b.innerHTML = html; b.hidden = false; }
  function hhmmss(t) { var d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  /* ---------- 詞彙表 ---------- */
  var gloss = [];
  function parseGloss(txt) {
    gloss = [];
    (txt || '').split(/\r?\n/).forEach(function (line) {
      var m = line.split(/\s*[=＝]\s*/);
      if (m.length >= 2 && m[0].trim() && m[1].trim()) {
        var from = m[0].trim();
        gloss.push({ re: new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), to: m.slice(1).join('=').trim() });
      }
    });
  }
  function applyGloss(s) { for (var i = 0; i < gloss.length; i++) s = s.replace(gloss[i].re, gloss[i].to); return s; }

  /* ---------- 翻譯 ---------- */
  function pickTarget(lang) {
    return self.Translator.availability({ sourceLanguage: lang, targetLanguage: 'zh-Hant' }).then(function (a) {
      if (a !== 'unavailable') { st.target[lang] = 'zh-Hant'; return a; }
      return self.Translator.availability({ sourceLanguage: lang, targetLanguage: 'zh' }).then(function (b) {
        st.target[lang] = 'zh'; return b;
      });
    });
  }
  function refreshTr(lang) {
    if (!HAS_TR) { st.trState[lang] = 'unavailable'; return Promise.resolve(); }
    return pickTarget(lang).then(function (a) {
      if (typeof st.trState[lang] === 'string' && st.trState[lang].indexOf('下載中') === 0 && a !== 'available') return;
      st.trState[lang] = a;
    }).catch(function () { st.trState[lang] = 'error'; });
  }
  // 要在點擊裡呼叫：模型需要下載時，Chrome 規定要有使用者操作
  function getTranslator(lang) {
    if (!HAS_TR) return Promise.reject(new Error('no-api'));
    if (st.translators[lang]) return st.translators[lang];
    var p = pickTarget(lang).then(function (a) {
      if (a === 'unavailable') throw new Error('unavailable');
      return self.Translator.create({
        sourceLanguage: lang,
        targetLanguage: st.target[lang],
        monitor: function (m) {
          m.addEventListener('downloadprogress', function (e) {
            var pct = Math.round((e.loaded || 0) * 100);
            st.trState[lang] = pct >= 100 ? '解壓縮中' : '下載中 ' + pct + '%';
            renderChecks(); updateStatus();
          });
        }
      });
    }).then(function (tr) {
      st.trState[lang] = 'available'; renderChecks(); updateStatus();
      return tr;
    });
    p.catch(function (e) {
      delete st.translators[lang];
      st.trState[lang] = (e && e.message === 'unavailable') ? 'unavailable' : 'error';
      renderChecks(); updateStatus();
    });
    st.translators[lang] = p;
    return p;
  }
  function splitLong(s, max) {
    if (s.length <= max) return [s];
    var parts = s.match(/[^。！？!?.]+[。！？!?.]*/g) || [s], out = [], buf = '';
    parts.forEach(function (p) {
      if ((buf + p).length > max && buf) { out.push(buf); buf = ''; }
      while (p.length > max) { out.push(p.slice(0, max)); p = p.slice(max); }
      buf += p;
    });
    if (buf) out.push(buf);
    return out;
  }
  function translateText(lang, text) {
    var src = applyGloss(text);
    return getTranslator(lang).then(function (tr) {
      var chunks = splitLong(src, 800);
      return Promise.all(chunks.map(function (c) { return tr.translate(c); })).then(function (r) {
        return applyGloss(r.join(lang === 'ja' ? '' : ' ').trim());
      });
    });
  }

  // 一次只送一個翻譯：句子講完的優先；講到一半的每 0.5 秒最多翻一次
  var finalsQ = [], busy = false;
  function pump() {
    if (busy) return;
    var job = null;
    if (finalsQ.length) {
      var s = finalsQ.shift();
      job = { seg: s, text: s.src, final: true };
    } else if (st.cur && st.cur.dirty && st.cur.src && st.cur.src !== st.cur.zhFor) {
      st.cur.dirty = false;
      job = { seg: st.cur, text: st.cur.src, final: false };
    }
    if (!job) return;
    busy = true;
    translateText(job.seg.lang, job.text).then(function (zh) {
      if (job.final || !job.seg.final) {
        job.seg.zh = zh; job.seg.zhFor = job.text;
        if (job.final) { job.seg.done = true; save(); }
        renderSeg(job.seg);
      }
    }).catch(function (e) {
      if (job.final) { job.seg.zh = ''; job.seg.err = trErrText(job.seg.lang); job.seg.done = true; renderSeg(job.seg); }
    }).then(function () { busy = false; pump(); });
  }
  setInterval(function () { if (st.cur && st.cur.dirty) pump(); }, 500);

  function trErrText(lang) {
    if (!HAS_TR) return '（這個瀏覽器沒有內建翻譯）';
    var s = st.trState[lang];
    if (s === 'unavailable') return '（Chrome 不支援這個語言的翻譯）';
    if (s === 'downloadable') return '（翻譯模型還沒下載，請按「設定與檢查」下載）';
    if (typeof s === 'string' && s.indexOf('下載中') === 0) return '（翻譯模型下載中，好了就會開始翻）';
    return '（翻譯失敗）';
  }

  /* ---------- 字幕畫面 ---------- */
  function nearBottom() { return window.innerHeight + window.scrollY >= document.body.scrollHeight - 140; }
  function scrollEnd() { window.scrollTo(0, document.body.scrollHeight); }
  window.addEventListener('scroll', function () { $('#toBottom').hidden = nearBottom(); });
  $('#toBottom').addEventListener('click', scrollEnd);

  function newSeg(lang) {
    var s = { id: st.nextId++, lang: lang || st.src, t: Date.now(), src: '', zh: '', zhFor: '', final: false, dirty: false, done: false, el: null };
    st.segs.push(s);
    return s;
  }
  function renderSeg(s) {
    var stick = nearBottom();
    var empty = logEl.querySelector('.empty'); if (empty) empty.remove();
    if (!s.el) {
      s.el = document.createElement('div'); s.el.className = 'seg';
      s.el.innerHTML = '<div class="meta"></div><div class="src"></div><div class="zh"></div>';
      logEl.appendChild(s.el);
    }
    s.el.classList.toggle('live', !s.final);
    s.el.querySelector('.meta').textContent = hhmmss(s.t) + ' · ' + (LANGS[s.lang] ? LANGS[s.lang].short : s.lang);
    s.el.querySelector('.src').textContent = s.src;
    var zh = s.el.querySelector('.zh');
    if (s.err) { zh.textContent = s.err; zh.className = 'zh wait'; }
    else if (s.zh) { zh.textContent = s.zh + (s.final && !s.done ? ' …' : ''); zh.className = 'zh'; }
    else { zh.textContent = '…'; zh.className = 'zh wait'; }
    if (stick) scrollEnd();
  }
  function showEmpty() {
    logEl.innerHTML = '<div class="empty">選好對方說的語言（日文或英文），按「🎤 開始」。<br>對方說話時，原文和中文會一句一句出現在這裡。</div>';
  }

  function commitFinal(text) {
    text = (text || '').trim();
    var s = st.cur;
    st.cur = null;
    if (!text) { if (s && s.el) { s.el.remove(); st.segs.splice(st.segs.indexOf(s), 1); } return; }
    if (!s) s = newSeg();
    s.src = text; s.final = true; s.dirty = false;
    renderSeg(s);
    finalsQ.push(s);
    pump();
  }
  function setInterim(text) {
    text = (text || '').trim();
    if (!text) return;
    if (!st.cur) st.cur = newSeg();
    if (st.cur.src === text) return;
    st.cur.src = text; st.cur.dirty = true;
    renderSeg(st.cur);
  }
  function flushInterim() { if (st.cur && st.cur.src) commitFinal(st.cur.src); else st.cur = null; }

  /* ---------- 存檔（重新整理也不會不見） ---------- */
  var saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      var data = st.segs.filter(function (s) { return s.final; }).slice(-1500).map(function (s) {
        return { t: s.t, l: s.lang, s: s.src, z: s.zh || '' };
      });
      store('log', data);
    }, 400);
  }
  function restore() {
    var data = [];
    try { data = JSON.parse(load('log', '[]')) || []; } catch (e) {}
    if (!data.length) { showEmpty(); return; }
    data.forEach(function (d) {
      var s = newSeg(d.l); s.t = d.t; s.src = d.s; s.zh = d.z; s.zhFor = d.s; s.final = true; s.done = true;
      renderSeg(s);
    });
    scrollEnd();
  }

  /* ---------- 語音辨識 ---------- */
  function checkAsrLocal(lang) {
    if (!SR || typeof SR.available !== 'function') { st.asrLocal[lang] = 'none'; return Promise.resolve(); }
    return Promise.resolve(SR.available({ langs: [LANGS[lang].rec], processLocally: true })).then(function (a) {
      st.asrLocal[lang] = a;
    }).catch(function () { st.asrLocal[lang] = 'none'; });
  }

  function startRec() {
    var lang = st.src;
    var r = new SR();
    r.lang = LANGS[lang].rec;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    var local = st.asrLocal[lang] === 'available';
    if (local && 'processLocally' in r) r.processLocally = true;
    r._local = local;

    r.onresult = function (e) {
      if (st.rec !== r) return;
      var interim = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        var res = e.results[i];
        if (res.isFinal) commitFinal(res[0].transcript);
        else interim += res[0].transcript;
      }
      setInterim(interim);
      st.quickEnds = 0;
    };
    r.onerror = function (e) {
      if (st.rec !== r) return;
      var err = e.error;
      if (err === 'no-speech' || err === 'aborted') return;
      if (err === 'service-not-allowed' && r._local) { st.asrLocal[lang] = 'downloadable'; return; } // 本機不行就改用雲端，onend 會重開
      if (err === 'not-allowed' || err === 'service-not-allowed') { stopAll('麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許，再按開始。'); return; }
      if (err === 'audio-capture') { stopAll('找不到麥克風。請確認麥克風有接好，Windows 的麥克風權限有開。'); return; }
      if (err === 'network') { setStatus('語音辨識連不上網路，正在重試…'); return; }
      if (err === 'language-not-supported') { stopAll('這台電腦的 Chrome 不支援' + LANGS[lang].label + '語音辨識。'); return; }
      setStatus('語音辨識出了點問題（' + err + '），正在重試…');
    };
    r.onend = function () {
      if (st.rec !== r) return;
      flushInterim();
      if (!st.running) return;
      // Chrome 常常自己停掉，這裡自動接上；短時間內一直停就放棄
      if (Date.now() - st.lastStart < 1500) st.quickEnds++; else st.quickEnds = 0;
      if (st.quickEnds > 6) { stopAll('語音辨識一直中斷，請檢查網路和麥克風後再按開始。'); return; }
      setTimeout(function () { if (st.running && st.rec === r) startRec(); }, st.quickEnds ? 400 : 100);
    };

    st.rec = r;
    st.lastStart = Date.now();
    try { r.start(); } catch (e) { /* 已在進行中 */ }
    updateStatus();
  }

  function startAll() {
    if (!SR) { toast('這個瀏覽器沒有語音辨識，請用電腦版 Chrome'); return; }
    st.running = true;
    st.quickEnds = 0;
    $('#mic').classList.add('on'); $('#mic').textContent = '⏹ 停止';
    var empty = logEl.querySelector('.empty'); if (empty) empty.remove();
    if (HAS_TR) getTranslator(st.src);
    checkAsrLocal(st.src).then(function () { if (st.running) startRec(); });
    keepAwake();
  }
  function stopAll(msg) {
    st.running = false;
    var r = st.rec; st.rec = null;
    flushInterim();
    if (r) { try { r.stop(); } catch (e) {} }
    $('#mic').classList.remove('on'); $('#mic').textContent = '🎤 開始';
    if (st.wake) { try { st.wake.release(); } catch (e) {} st.wake = null; }
    if (msg) { setStatus(msg); toast(msg); } else updateStatus();
  }
  function restartRec() {
    var r = st.rec; st.rec = null;
    flushInterim();
    if (r) { try { r.abort(); } catch (e) {} }
    checkAsrLocal(st.src).then(function () { if (st.running) startRec(); });
  }

  function keepAwake() {
    if (!navigator.wakeLock || st.wake) return;
    navigator.wakeLock.request('screen').then(function (w) { st.wake = w; w.addEventListener('release', function () { st.wake = null; }); }).catch(function () {});
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && st.running) keepAwake(); });

  /* ---------- 狀態顯示 ---------- */
  function trLabel(lang) {
    var s = st.trState[lang];
    if (!HAS_TR) return ['bad', '不支援（需要電腦版 Chrome 138 以上）'];
    if (s === 'available') return ['ok', '已就緒' + (st.target[lang] === 'zh' ? '（只能翻成簡體中文）' : '')];
    if (s === 'downloadable') return ['mid', '還沒下載，請按下面的「下載翻譯模型」'];
    if (s === 'downloading') return ['mid', '下載中'];
    if (s === 'unavailable') return ['bad', '這台電腦不支援（Chrome 需要約 16 GB 記憶體、22 GB 空間）'];
    if (s === 'error') return ['bad', '無法啟動翻譯模型'];
    if (s) return ['mid', s];
    return ['mid', '檢查中…'];
  }
  function asrLabel(lang) {
    var a = st.asrLocal[lang];
    if (!SR) return ['bad', '不支援'];
    if (a === 'available') return ['ok', '本機辨識（聲音不外傳）'];
    if (a === 'downloadable') return ['mid', 'Google 雲端（可試著下載本機辨識）'];
    if (a === 'downloading') return ['mid', 'Google 雲端（本機辨識下載中）'];
    return ['mid', 'Google 雲端（需要網路）'];
  }
  function renderChecks() {
    var html = '';
    html += li(SR ? 'ok' : 'bad', '語音辨識：' + (SR ? '支援' : '不支援，請改用電腦版 Chrome'));
    ['ja', 'en'].forEach(function (l) {
      var a = asrLabel(l); html += li(a[0], LANGS[l].label + '語音辨識：' + a[1]);
    });
    ['ja', 'en'].forEach(function (l) {
      var t = trLabel(l); html += li(t[0], LANGS[l].label + ' → 中文翻譯：' + t[1]);
    });
    $('#checks').innerHTML = html;
    var need = HAS_TR && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable' || st.trState.ja === 'error' || st.trState.en === 'error');
    $('#prepTr').disabled = !HAS_TR || !need;
    $('#prepTr').textContent = need ? '下載翻譯模型（日、英）' : '翻譯模型已處理';
    var asrNeed = SR && typeof SR.install === 'function' && (st.asrLocal.ja === 'downloadable' || st.asrLocal.en === 'downloadable');
    $('#prepAsr').hidden = !asrNeed;
  }
  function li(cls, text) { return '<li class="' + cls + '">' + (cls === 'ok' ? '✓ ' : cls === 'bad' ? '✗ ' : '• ') + esc(text) + '</li>'; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function updateStatus() {
    var L = LANGS[st.src].label;
    var t = trLabel(st.src);
    var parts = [];
    if (st.running) parts.push('正在聽' + L + (st.rec && st.rec._local ? '（本機辨識）' : ''));
    else parts.push('對方說' + L + '，按開始');
    parts.push('翻譯：' + (t[0] === 'ok' ? '就緒' : t[1]));
    setStatus(parts.join(' ｜ '));
  }
  function checkBrowser() {
    var msgs = [];
    if (!SR) msgs.push('這個瀏覽器沒有語音辨識功能。');
    if (!HAS_TR) msgs.push('這個瀏覽器沒有內建翻譯功能（Translator API）。');
    if (msgs.length) {
      banner(esc(msgs.join('')) + '<br>請用 <b>Windows 或 Mac 電腦上的 Chrome（138 版以上）</b>打開這個網頁。手機、平板目前都不支援。');
    } else banner('');
  }

  /* ---------- 按鈕 ---------- */
  function setSrc(lang, fromUser) {
    if (!LANGS[lang]) return;
    var changed = lang !== st.src;
    st.src = lang; store('src', lang);
    Array.prototype.forEach.call(document.querySelectorAll('.lang'), function (b) { b.classList.toggle('on', b.getAttribute('data-lang') === lang); });
    if (HAS_TR && fromUser && st.trState[lang] !== 'unavailable') getTranslator(lang);
    if (changed && st.running) restartRec();
    updateStatus();
  }
  Array.prototype.forEach.call(document.querySelectorAll('.lang'), function (b) {
    b.addEventListener('click', function () { setSrc(b.getAttribute('data-lang'), true); });
  });
  $('#mic').addEventListener('click', function () { if (st.running) stopAll(); else startAll(); });
  document.addEventListener('keydown', function (e) {
    if (e.target && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT')) return;
    if (e.key === 'j' || e.key === 'J') setSrc('ja', true);
    else if (e.key === 'e' || e.key === 'E') setSrc('en', true);
  });

  var fs = parseInt(load('fs', '26'), 10) || 26;
  function applyFs() { document.documentElement.style.setProperty('--fs', fs + 'px'); store('fs', String(fs)); }
  $('#fsUp').addEventListener('click', function () { fs = Math.min(64, fs + 3); applyFs(); });
  $('#fsDown').addEventListener('click', function () { fs = Math.max(14, fs - 3); applyFs(); });
  applyFs();

  var showSrc = load('showSrc', '1') === '1';
  $('#showSrc').checked = showSrc;
  document.body.classList.toggle('nosrc', !showSrc);
  $('#showSrc').addEventListener('change', function () {
    showSrc = this.checked; store('showSrc', showSrc ? '1' : '0');
    document.body.classList.toggle('nosrc', !showSrc);
  });

  function transcript() {
    return st.segs.filter(function (s) { return s.src; }).map(function (s) {
      return '[' + hhmmss(s.t) + ' ' + (LANGS[s.lang] ? LANGS[s.lang].short : s.lang) + '] ' + s.src + '\n' + (s.zh || '') + '\n';
    }).join('\n');
  }
  $('#copyBtn').addEventListener('click', function () {
    var txt = transcript(); if (!txt) { toast('還沒有內容'); return; }
    navigator.clipboard.writeText(txt).then(function () { toast('已複製'); }).catch(function () { toast('複製失敗，請改用下載'); });
  });
  $('#dlBtn').addEventListener('click', function () {
    var txt = transcript(); if (!txt) { toast('還沒有內容'); return; }
    var d = new Date();
    var name = '會議翻譯-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.txt';
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + txt], { type: 'text/plain;charset=utf-8' }));
    a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });
  var clearArm = null;
  $('#clearBtn').addEventListener('click', function () {
    var b = this;
    if (!clearArm) {
      b.textContent = '再按一次清除'; clearArm = setTimeout(function () { clearArm = null; b.textContent = '清除'; }, 3000);
      return;
    }
    clearTimeout(clearArm); clearArm = null; b.textContent = '清除';
    st.segs = []; st.cur = null; finalsQ = [];
    store('log', []); showEmpty(); toast('已清除');
  });

  $('#setupBtn').addEventListener('click', function () {
    $('#setup').hidden = false;
    Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en')]).then(renderChecks);
    renderChecks();
  });
  $('#setupClose').addEventListener('click', function () { $('#setup').hidden = true; });
  $('#setup').addEventListener('click', function (e) { if (e.target === this) this.hidden = true; });
  $('#prepTr').addEventListener('click', function () {
    ['ja', 'en'].forEach(function (l) { if (st.trState[l] !== 'unavailable' && st.trState[l] !== 'available') getTranslator(l); });
    renderChecks();
  });
  $('#prepAsr').addEventListener('click', function () {
    if (!SR || typeof SR.install !== 'function') return;
    ['ja', 'en'].forEach(function (l) {
      if (st.asrLocal[l] !== 'downloadable') return;
      st.asrLocal[l] = 'downloading'; renderChecks();
      Promise.resolve(SR.install({ langs: [LANGS[l].rec], processLocally: true })).then(function (ok) {
        st.asrLocal[l] = ok ? 'available' : 'unavailable';
        if (!ok) toast(LANGS[l].label + '本機辨識無法下載，會繼續用 Google 雲端');
      }).catch(function () { st.asrLocal[l] = 'unavailable'; }).then(renderChecks);
    });
  });

  var gEl = $('#glossary');
  gEl.value = load('gloss', '');
  parseGloss(gEl.value);
  gEl.addEventListener('input', function () { store('gloss', gEl.value); parseGloss(gEl.value); });

  /* ---------- 啟動 ---------- */
  checkBrowser();
  setSrc(st.src);
  restore();
  Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en')]).then(function () {
    renderChecks(); updateStatus();
    if (HAS_TR && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable')) {
      banner('第一次使用要先下載翻譯模型（幾 GB，只要下載一次）。請按下方「設定與檢查」→「下載翻譯模型」，或直接按「🎤 開始」也會開始下載。');
    }
  });
  window.APP_READY = true;
})();
