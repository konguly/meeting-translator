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
  var IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var MODELS = {
    'claude-haiku-5-5': 'Haiku 5.5（快、便宜）',
    'claude-sonnet-5-5': 'Sonnet 5.5（比較準、比較貴）'
  };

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
        gloss.push({ from: from, re: new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), to: m.slice(1).join('=').trim() });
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
  /* ---------- 翻譯引擎：Chrome 內建 / Claude ---------- */
  function engine() {
    if (!HAS_TR) return 'claude';
    return load('engine', 'chrome') === 'claude' ? 'claude' : 'chrome';
  }
  function claudeModel() { var m = load('cmodel', 'claude-haiku-5-5'); return MODELS[m] ? m : 'claude-haiku-5-5'; }
  function claudeKey() { return (load('ckey', '') || '').trim(); }

  function chromeTranslate(lang, text) {
    var src = applyGloss(text);
    return getTranslator(lang).then(function (tr) {
      var chunks = splitLong(src, 800);
      return Promise.all(chunks.map(function (c) { return tr.translate(c); })).then(function (r) {
        return applyGloss(toTW(r.join(lang === 'ja' ? '' : ' ').trim()));
      });
    });
  }

  // Claude 官方 SDK（vendor/anthropic-sdk.js，用到 Claude 時才下載）
  var sdkP = null, client = null, clientKey = '';
  function loadSDK() {
    if (window.AnthropicSDK) return Promise.resolve(window.AnthropicSDK);
    if (sdkP) return sdkP;
    sdkP = new Promise(function (res, rej) {
      var sc = document.createElement('script');
      sc.src = 'vendor/anthropic-sdk.js?v=1';
      sc.onload = function () { window.AnthropicSDK ? res(window.AnthropicSDK) : rej(new Error('sdk-load')); };
      sc.onerror = function () { sdkP = null; rej(new Error('sdk-load')); };
      document.head.appendChild(sc);
    });
    return sdkP;
  }
  function getClient() {
    var key = claudeKey();
    if (!key) return Promise.reject(new Error('no-key'));
    return loadSDK().then(function (A) {
      if (!client || clientKey !== key) {
        // 金鑰只存在這台裝置的瀏覽器裡，直接從瀏覽器呼叫 Claude
        client = new A({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 1 });
        clientKey = key;
      }
      return client;
    });
  }
  function sysPrompt(lang) {
    var p = '你是台灣商務會議的即時口譯員。使用者會給你一段語音辨識出來的' + (lang === 'ja' ? '日文' : '英文') + '（也可能混著英文或日文），請翻成台灣慣用的繁體中文。\n' +
      '規則：\n' +
      '1. 一律用繁體中文和台灣的慣用詞語，例如：軟體（不是软件）、資訊（不是信息）、影片（不是视频）、品質（不是质量）、專案（不是项目）、程式（不是程序）、網路、伺服器、資料庫、使用者、介面、品牌、行銷、預算、客戶。語氣自然，像台灣人在開會時說話。\n' +
      '2. 語音辨識可能有錯字、沒有標點，請依上下文推測原意，加上中文標點。\n' +
      '3. 只輸出譯文本身。不要解釋、不要註解、不要英文說明、不要列出其他譯法、不要寫出你的思考過程，也不要重複原文。\n' +
      '4. 不要翻「前面的內容」那一段，那只是參考。';
    if (gloss.length) {
      p += '\n5. 下面這些詞一定照這樣翻：\n' + gloss.map(function (g) { return g.from + ' = ' + g.to; }).join('\n');
    }
    return p;
  }

  // 簡體字轉台灣繁體（OpenCC，vendor/opencc.js）。只轉整句都是簡體的句子，
  // 免得把本來就是繁體的字轉錯（例如「系統」變「繫統」）。
  var cc = null;
  (function loadCC() {
    var sc = document.createElement('script');
    sc.src = 'vendor/opencc.js?v=1';
    sc.onload = function () {
      try { cc = { tw: window.OpenCC.Converter({ from: 'cn', to: 'twp' }), cn: window.OpenCC.Converter({ from: 'tw', to: 'cn' }) }; } catch (e) {}
    };
    document.head.appendChild(sc);
  })();
  function toTW(t) {
    if (!cc || !t) return t;
    return t.split(/([。！？；，、：!?;,\n]+)/).map(function (part) {
      if (!part) return part;
      var conv = cc.tw(part);
      if (cc.cn(part) === part) return conv; // 整句都是簡體
      // 簡繁混在一起：只改有簡體字的那幾個字，本來就是繁體的不動
      if (conv.length !== part.length) return part;
      var out = '', i = 0;
      while (i < part.length) {
        if (conv[i] === part[i]) { out += part[i]; i++; continue; }
        var j = i, simp = false;
        while (j < part.length && conv[j] !== part[j]) { var ch = part[j]; if (cc.cn(ch) === ch && cc.tw(ch) !== ch) simp = true; j++; }
        out += simp ? conv.slice(i, j) : part.slice(i, j);
        i = j;
      }
      return out;
    }).join('');
  }
  // 模型偶爾會把自言自語寫進譯文（wait, must be Traditional Chinese…），只留最後真正的譯文
  var META = /(\bwait\b|\bhmm+\b|\bactually\b|\bmust be\b|\blet me\b|\bi should\b|\bi need to\b|\bfinal answer\b|\btranslation\s*[:：]|\bnote\s*[:：])[^。！？.!?:：\n]*[。！？.!?:：\n]?\s*/gi;
  function fixZh(t) {
    t = String(t || '');
    var last = -1, m;
    META.lastIndex = 0;
    while ((m = META.exec(t))) last = m.index + m[0].length;
    if (last >= 0 && t.slice(last).trim()) t = t.slice(last);
    else if (last >= 0) t = t.replace(META, '');
    return toTW(t.trim());
  }
  // 譯文裡日文假名太多，或幾乎是原文照抄，就不是中文譯文
  function notZh(out, src) {
    out = String(out || ''); src = String(src || '');
    var kana = (out.match(/[\u3040-\u30ff]/g) || []).length;
    var cjk = (out.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length;
    if (cjk >= 4 && kana / cjk > 0.12) return true;
    var latin = (out.match(/[A-Za-z]/g) || []).length;
    if (latin > 20 && cjk * 4 < latin) return true; // 幾乎全是英文
    var a = out.replace(/\s+/g, ''), b = src.replace(/\s+/g, '');
    if (a.length >= 8 && b.length >= 8) {
      for (var k = 0; k + 8 <= a.length; k += 2) {
        var w = a.slice(k, k + 8);
        if ((w.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length >= 6 && b.indexOf(w) >= 0) return true;
      }
    }
    return false;
  }
  function claudeTranslate(seg, text, onText, strict) {
    return getClient().then(function (c) {
      var i = st.segs.indexOf(seg), ctx = [];
      for (var j = i - 1; !strict && j >= 0 && ctx.length < 4; j--) {
        var p = st.segs[j];
        if (p.final && p.src && p.lang === seg.lang && p.zh && !notZh(p.zh, p.src)) ctx.unshift(p.src + '\n→ ' + p.zh);
      }
      var user = (ctx.length ? '前面的內容（只供參考，不要翻）：\n' + ctx.join('\n') + '\n\n' : '') +
        '請把 <原文> 裡的內容翻成台灣慣用的繁體中文，只輸出中文譯文：\n<原文>\n' + applyGloss(text) + '\n</原文>' +
        (strict ? '\n\n注意：上一次你輸出了日文或照抄原文，這是錯的。這次輸出必須全部是繁體中文，不可以出現任何日文假名，也不可以照抄原文。' : '');
      var model = claudeModel();
      var params = {
        model: model,
        max_tokens: 2048,
        output_config: { effort: 'low' },
        system: sysPrompt(seg.lang) + '\n無論原文是什麼語言，輸出一定是繁體中文。',
        messages: [{ role: 'user', content: user }]
      };
      var stream;
      if (model === 'claude-sonnet-5-5') {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
        stream = c.beta.messages.stream(params);
      } else {
        stream = c.messages.stream(params);
      }
      var acc = '';
      stream.on('text', function (d) {
        acc += d;
        var z = applyGloss(fixZh(acc));
        if (onText && !notZh(z, text)) onText(z);
      });
      return stream.finalMessage().then(function (m) {
        if (m.stop_reason === 'refusal') { var e = new Error('refusal'); e.refusal = true; throw e; }
        var z = applyGloss(fixZh(m.content.filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('')));
        if (!notZh(z, text)) return z;
        if (!strict) return claudeTranslate(seg, text, onText, true);
        var bad = new Error('not-zh'); bad.notZh = true; throw bad;
      });
    });
  }
  function claudeErrText(e) {
    var A = window.AnthropicSDK;
    if (e && e.message === 'no-key') return '（請先按「設定與檢查」填 Claude API 金鑰）';
    if (e && e.message === 'sdk-load') return '（Claude 元件下載失敗，請檢查網路後重新整理）';
    if (e && e.refusal) return '（Claude 沒有翻這句）';
    if (e && e.notZh) return '（這段沒翻成中文，請再說一次）';
    if (A) {
      if (e instanceof A.AuthenticationError) return '（Claude 金鑰不對，請到「設定與檢查」重新填）';
      if (e instanceof A.PermissionDeniedError) return '（這把金鑰沒有權限使用這個模型）';
      if (e instanceof A.RateLimitError) return '（Claude 一時太忙，這句沒翻到）';
      if (e instanceof A.PaymentRequiredError) return '（Anthropic 帳戶額度不足，請到 Console 加值）';
      if (e instanceof A.BadRequestError) return /credit/i.test(e.message || '') ? '（Anthropic 帳戶額度不足，請到 Console 加值）' : '（Claude 不接受這個請求）';
      if (e instanceof A.APIConnectionError) return '（連不上 Claude，請檢查網路）';
      if (e instanceof A.APIError) return '（Claude 暫時有問題，這句沒翻到）';
    }
    return '（翻譯失敗）';
  }

  // 排隊翻譯。Chrome 內建：一次一句，講到一半每 0.5 秒重翻。
  // Claude：最多同時 3 句；講到一半不重翻（省錢），只有一直講不停時每 5 秒先翻一次。
  var finalsQ = [], inflight = 0;
  function maxInflight() { return engine() === 'claude' ? 3 : 1; }
  function nextJob() {
    if (finalsQ.length) { var s = finalsQ.shift(); return { seg: s, text: s.src, final: true }; }
    var c = st.cur;
    if (!c || !c.dirty || !c.src || c.src === c.zhFor || c.busy) return null;
    if (engine() === 'claude') {
      if (c.src.length < 30 || Date.now() - (c.lastAsk || c.t) < 5000) return null;
      c.lastAsk = Date.now();
    }
    c.dirty = false;
    return { seg: c, text: c.src, final: false };
  }
  function pump() {
    while (inflight < maxInflight()) {
      var job = nextJob();
      if (!job) return;
      runJob(job);
    }
  }
  function runJob(job) {
    inflight++;
    var seg = job.seg, eng = engine();
    if (!job.final) seg.busy = true;
    var ok = function () { return job.final || !seg.final; };
    var p = eng === 'claude'
      ? claudeTranslate(seg, job.text, function (partial) { if (ok() && !seg.done) { seg.zh = partial; renderSeg(seg); } })
      : chromeTranslate(seg.lang, job.text);
    p.then(function (zh) {
      if (ok()) {
        seg.zh = zh; seg.zhFor = job.text; seg.err = '';
        if (job.final) { seg.done = true; save(); }
        renderSeg(seg);
      }
    }).catch(function (e) {
      if (job.final) {
        seg.err = eng === 'claude' ? claudeErrText(e) : trErrText(seg.lang);
        seg.done = true; renderSeg(seg);
        if (eng === 'claude' && window.AnthropicSDK && e instanceof window.AnthropicSDK.AuthenticationError) toast('Claude 金鑰不對');
      }
    }).then(function () {
      inflight--;
      if (!job.final) seg.busy = false;
      pump();
    });
  }
  setInterval(pump, 500);

  function trErrText(lang) {
    if (!HAS_TR) return '（這個瀏覽器沒有內建翻譯）';
    var s = st.trState[lang];
    if (s === 'unavailable') return '（Chrome 不支援這個語言的翻譯）';
    if (s === 'downloadable') return '（翻譯模型還沒下載，請按「設定與檢查」下載）';
    if (typeof s === 'string' && s.indexOf('下載中') === 0) return '（翻譯模型下載中，好了就會開始翻）';
    return '（翻譯失敗）';
  }

  /* ---------- 字幕畫面 ---------- */
  var srcPane = $('#srcPane'), zhPane = $('#zhPane');
  function atEnd(p) { return p.scrollHeight - p.scrollTop - p.clientHeight < 80; }
  function nearBottom() { return atEnd(srcPane) && atEnd(zhPane); }
  function scrollEnd() { srcPane.scrollTop = srcPane.scrollHeight; zhPane.scrollTop = zhPane.scrollHeight; $('#toBottom').hidden = true; }
  [srcPane, zhPane].forEach(function (p) { p.addEventListener('scroll', function () { $('#toBottom').hidden = nearBottom(); }); });
  function layoutSplit() { logEl.style.paddingBottom = ($('#tools').offsetHeight + 8) + 'px'; $('#toBottom').style.bottom = ($('#tools').offsetHeight + 12) + 'px'; }
  window.addEventListener('resize', layoutSplit);
  // 中間的線可以用滑鼠或手指拖曳，調整上下兩半的大小（記在這台裝置）
  var divEl = $('#divider');
  function setSplit(r) {
    r = Math.min(0.85, Math.max(0.15, r));
    srcPane.style.flexGrow = String(r);
    zhPane.style.flexGrow = String(1 - r);
    return r;
  }
  setSplit(parseFloat(load('split', '0.5')) || 0.5);
  // 拖曳中線：按住移動超過 5px 才開始拖；點兩下（電腦或 iPhone）回到一半一半
  var lastTap = 0;
  function resetSplit() { setSplit(0.5); store('split', '0.5'); srcPane.scrollTop = srcPane.scrollHeight; zhPane.scrollTop = zhPane.scrollHeight; }
  divEl.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    var top = srcPane.getBoundingClientRect().top, bottom = zhPane.getBoundingClientRect().bottom;
    var keepS1 = atEnd(srcPane), keepS2 = atEnd(zhPane), r = null, y0 = e.clientY, dragging = false;
    try { divEl.setPointerCapture(e.pointerId); } catch (x) {}
    function move(ev) {
      if (!dragging) {
        if (Math.abs(ev.clientY - y0) < 5) return;
        dragging = true; divEl.classList.add('drag'); document.body.classList.add('dragging');
      }
      r = setSplit((ev.clientY - top) / Math.max(1, bottom - top));
      if (keepS1) srcPane.scrollTop = srcPane.scrollHeight;
      if (keepS2) zhPane.scrollTop = zhPane.scrollHeight;
    }
    function up() {
      divEl.classList.remove('drag'); document.body.classList.remove('dragging');
      divEl.removeEventListener('pointermove', move); divEl.removeEventListener('pointerup', up); divEl.removeEventListener('pointercancel', up);
      if (dragging) { if (r !== null) store('split', String(r)); lastTap = 0; return; }
      var now = Date.now();
      if (now - lastTap < 350) { lastTap = 0; resetSplit(); } else lastTap = now;
    }
    divEl.addEventListener('pointermove', move); divEl.addEventListener('pointerup', up); divEl.addEventListener('pointercancel', up);
  });

  // 不讓手機雙指縮放（iOS 不理會 user-scalable=no，要另外擋）
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (n) {
    document.addEventListener(n, function (e) { e.preventDefault(); }, { passive: false });
  });
  document.addEventListener('touchmove', function (e) { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
  $('#toBottom').addEventListener('click', scrollEnd);

  function newSeg(lang) {
    var s = { id: st.nextId++, lang: lang || st.src, t: Date.now(), src: '', zh: '', zhFor: '', final: false, dirty: false, done: false, srcEl: null, zhEl: null };
    st.segs.push(s);
    return s;
  }
  function clearEmpty() { Array.prototype.forEach.call(logEl.querySelectorAll('.empty'), function (e) { e.remove(); }); }
  function removeSeg(s) {
    if (s.srcEl) s.srcEl.remove();
    if (s.zhEl) s.zhEl.remove();
    var i = st.segs.indexOf(s); if (i >= 0) st.segs.splice(i, 1);
  }
  function renderSeg(s) {
    var s1 = atEnd(srcPane), s2 = atEnd(zhPane);
    clearEmpty();
    if (!s.srcEl) {
      s.srcEl = document.createElement('div'); s.srcEl.className = 'ln';
      s.srcEl.innerHTML = '<span class="meta"></span><span class="tx"></span>';
      srcPane.appendChild(s.srcEl);
      s.zhEl = document.createElement('div'); s.zhEl.className = 'ln';
      zhPane.appendChild(s.zhEl);
    }
    s.srcEl.classList.toggle('live', !s.final);
    s.srcEl.querySelector('.meta').textContent = hhmmss(s.t);
    s.srcEl.querySelector('.tx').textContent = s.src;
    var zh = s.zhEl, cls = 'ln';
    if (s.err) { zh.textContent = s.err; cls += ' wait'; }
    else if (s.zh) { zh.textContent = s.zh + (s.final && !s.done ? ' …' : ''); }
    else { zh.textContent = '…'; cls += ' wait'; }
    if (!s.final) cls += ' live';
    zh.className = cls;
    if (s1) srcPane.scrollTop = srcPane.scrollHeight;
    if (s2) zhPane.scrollTop = zhPane.scrollHeight;
  }
  function showEmpty() {
    srcPane.innerHTML = '<div class="pad"></div><div class="empty">選好對方說的語言（日文或英文），按「🎤 開始」。<br>聽到的原文會出現在上面這一半。</div>';
    zhPane.innerHTML = '<div class="pad"></div><div class="empty">翻好的中文會出現在下面這一半，新的字從最下面出現往上推。</div>';
  }

  var lastFinal = { text: '', at: 0 };
  function commitFinal(text) {
    text = (text || '').trim();
    if (text && text === lastFinal.text && Date.now() - lastFinal.at < 4000) { // iPhone 有時同一句會送兩次
      if (st.cur && st.cur.src === text) { removeSeg(st.cur); st.cur = null; }
      return;
    }
    if (text) lastFinal = { text: text, at: Date.now() };
    var s = st.cur;
    st.cur = null;
    if (!text) { if (s) removeSeg(s); return; }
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
      r._gotResult = true;
    };
    r.onerror = function (e) {
      if (st.rec !== r) return;
      var err = e.error;
      if (err === 'no-speech' || err === 'aborted') return;
      if (err === 'service-not-allowed' && r._local) { st.asrLocal[lang] = 'downloadable'; return; } // 本機不行就改用雲端，onend 會重開
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        stopAll(IS_IOS
          ? '麥克風或語音辨識被擋住了。請重新整理後再按開始，跳出詢問時按「允許」。若沒有詢問，到 iPhone「設定」的 Safari 設定把「麥克風」改成允許，並確認 Siri 或「聽寫」有開啟。'
          : '麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許，再按開始。');
        return;
      }
      if (err === 'audio-capture') { stopAll(IS_IOS ? '拿不到麥克風。請確認沒有其他 App 正在用麥克風（例如通話或錄音）。' : '找不到麥克風。請確認麥克風有接好，Windows 的麥克風權限有開。'); return; }
      if (err === 'network') { setStatus('語音辨識連不上網路，正在重試…'); return; }
      if (err === 'language-not-supported') { stopAll('這台電腦的 Chrome 不支援' + LANGS[lang].label + '語音辨識。'); return; }
      setStatus('語音辨識出了點問題（' + err + '），正在重試…');
    };
    r.onend = function () {
      if (st.rec !== r) return;
      flushInterim();
      if (!st.running) return;
      // Chrome 常常自己停掉，這裡自動接上；短時間內一直停就放棄
      if (!r._gotResult && Date.now() - st.lastStart < 1500) st.quickEnds++; else st.quickEnds = 0;
      if (st.quickEnds > 10) { stopAll('語音辨識一直中斷，請檢查網路和麥克風後再按開始。'); return; }
      setTimeout(function () { if (st.running && st.rec === r) startRec(); }, st.quickEnds ? 500 : 50);
    };

    st.rec = r;
    st.lastStart = Date.now();
    try { r.start(); } catch (e) { /* 已在進行中 */ }
    updateStatus();
  }

  /* ---------- iPhone 鍵盤聽寫（v19 試用） ---------- */
  // 用 iOS 鍵盤的 🎤 聽寫把字打進框裡，網頁只看框裡新出現的字，停頓或句尾就送去翻
  function inMode() { return IS_IOS && load('inmode', 'sr') === 'kb' ? 'kb' : 'sr'; }
  var dictBox = $('#dictBox');
  var dk = { sent: 0, last: '', idle: null, trim: null };
  var SENT_END = /[。．！？!?]|\.(?=\s)/g;
  function dkCommitTo(v, end) {
    var piece = v.slice(dk.sent, end).trim();
    dk.sent = end;
    if (piece) { setInterim(piece); commitFinal(piece); }
  }
  function dkShow(v) {
    var pend = v.slice(dk.sent).trim();
    if (pend) setInterim(pend);
    else if (st.cur && !st.cur.final) { removeSeg(st.cur); st.cur = null; }
  }
  function dkOnInput() {
    var v = dictBox.value, old = dk.last;
    if (v !== old) {
      // 找出這次改了哪一段：聽寫常回頭改剛剛的字
      var p = 0, n = Math.min(v.length, old.length);
      while (p < n && v.charCodeAt(p) === old.charCodeAt(p)) p++;
      var sfx = 0;
      while (sfx < n - p && v.charCodeAt(v.length - 1 - sfx) === old.charCodeAt(old.length - 1 - sfx)) sfx++;
      var oldEnd = old.length - sfx, newEnd = v.length - sfx;
      if (p >= dk.sent) { /* 改的是還沒送的字 */ }
      else if (oldEnd <= dk.sent) dk.sent += newEnd - oldEnd;             // 改的是已經送出去的字：只對齊位置，不重送
      else if (p < dk.sent) dk.sent = p + Math.min(dk.sent - p, newEnd - p); // 跨過送出的界線：保守對齊
      if (dk.sent < 0) dk.sent = 0;
      if (dk.sent > v.length) dk.sent = v.length;
      dk.last = v;
    }
    // 句尾後面已經開始講下一句，前一句就不太會再改，先送
    var pend = v.slice(dk.sent), m, cut = -1;
    SENT_END.lastIndex = 0;
    while ((m = SENT_END.exec(pend))) { if (pend.slice(m.index + 1).trim()) cut = m.index + 1; }
    if (cut > 0) dkCommitTo(v, dk.sent + cut);
    // 一直沒有句號、又很長：在逗號或空格切
    pend = v.slice(dk.sent);
    if (pend.length > 90) {
      var c = Math.max(pend.lastIndexOf('、', 80), pend.lastIndexOf('，', 80), pend.lastIndexOf(',', 80), pend.lastIndexOf(' ', 80));
      dkCommitTo(v, dk.sent + (c > 20 ? c + 1 : 80));
    }
    dkShow(v);
    clearTimeout(dk.idle); clearTimeout(dk.trim);
    dk.idle = setTimeout(function () {             // 停 1.5 秒沒新字：整段送出
      if (!st.running) return;
      var v2 = dictBox.value;
      if (v2.length > dk.sent) dkCommitTo(v2, v2.length);
      dk.trim = setTimeout(function () {           // 很久沒新字、框太長：清掉已送的字
        if (dictBox.value.length > 600 && dk.sent >= dictBox.value.length) { dictBox.value = ''; dk.sent = 0; dk.last = ''; }
      }, 4000);
    }, 1500);
    st.quickEnds = 0;
  }
  dictBox.addEventListener('input', dkOnInput);
  dictBox.addEventListener('compositionend', dkOnInput);
  function dkFit() {                                // 鍵盤打開時，把畫面縮到鍵盤上面
    var vv = window.visualViewport;
    if (!document.body.classList.contains('kb') || !vv) { document.body.style.height = ''; return; }
    var end = atEnd(zhPane);
    document.body.style.height = Math.round(vv.height) + 'px';
    window.scrollTo(0, 0);
    if (end) zhPane.scrollTop = zhPane.scrollHeight;
  }
  if (window.visualViewport) { window.visualViewport.addEventListener('resize', dkFit); window.visualViewport.addEventListener('scroll', dkFit); }
  dictBox.addEventListener('focus', function () { if (st.running) { document.body.classList.add('kb'); setTimeout(dkFit, 300); } });
  dictBox.addEventListener('blur', function () { document.body.classList.remove('kb'); dkFit(); layoutSplit(); });
  function startDict() {
    st.running = true; st.kbOn = true;
    $('#mic').classList.add('on'); $('#mic').textContent = '⏹ 停止';
    clearEmpty();
    dictBox.value = ''; dk.sent = 0; dk.last = '';
    $('#dictBar').hidden = false;
    document.body.classList.add('dictmode');
    if (engine() === 'chrome') getTranslator(st.src);
    else { loadSDK().catch(function () {}); if (!claudeKey()) askKey('還沒填金鑰，先記下原文；貼上你自己的金鑰後就會開始翻'); }
    dictBox.focus();
    setStatus('按鍵盤上的 🎤 開始聽寫' + (st.src === 'ja' ? '（鍵盤要先切到日文）' : '（鍵盤要先切到英文）'));
    keepAwake();
  }
  function stopDict(msg) {
    st.running = false; st.kbOn = false;
    clearTimeout(dk.idle); clearTimeout(dk.trim);
    var v = dictBox.value;
    if (v.length > dk.sent) dkCommitTo(v, v.length);
    flushInterim();
    dictBox.blur();
    $('#dictBar').hidden = true;
    document.body.classList.remove('dictmode');
    dictBox.value = ''; dk.sent = 0; dk.last = '';
    $('#mic').classList.remove('on'); $('#mic').textContent = '🎤 開始';
    if (st.wake) { try { st.wake.release(); } catch (e) {} st.wake = null; }
    if (msg) { setStatus(msg); toast(msg); } else updateStatus();
  }

  function startAll() {
    if (inMode() === 'kb') { startDict(); return; }
    if (!SR) { toast('這個瀏覽器沒有語音辨識，請用電腦版 Chrome'); return; }
    st.running = true;
    st.quickEnds = 0;
    $('#mic').classList.add('on'); $('#mic').textContent = '⏹ 停止';
    clearEmpty();
    if (engine() === 'chrome') getTranslator(st.src);
    else { loadSDK().catch(function () {}); if (!claudeKey()) askKey('還沒填金鑰，先記下原文；貼上你自己的金鑰後就會開始翻'); }
    checkAsrLocal(st.src).then(function () { if (st.running) startRec(); });
    keepAwake();
  }
  function stopAll(msg) {
    if (st.kbOn) { stopDict(msg); return; }
    st.running = false;
    var r = st.rec; st.rec = null;
    flushInterim();
    if (r) { try { r.stop(); } catch (e) {} }
    $('#mic').classList.remove('on'); $('#mic').textContent = '🎤 開始';
    if (st.wake) { try { st.wake.release(); } catch (e) {} st.wake = null; }
    if (msg) { setStatus(msg); toast(msg); } else updateStatus();
  }
  function restartRec() {
    if (st.kbOn) { setStatus('按鍵盤上的 🎤 開始聽寫' + (st.src === 'ja' ? '（鍵盤要先切到日文）' : '（鍵盤要先切到英文）')); return; }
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
    if (!HAS_TR) return ['bad', '這台裝置沒有（手機、平板請用 Claude 翻譯）'];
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
    if (IS_IOS) return ['ok', 'Apple 的語音辨識（需要網路；停頓時會自己停，網頁會自動接上）'];
    return ['mid', '雲端辨識（需要網路）'];
  }
  function renderChecks() {
    var html = '';
    html += li(SR ? 'ok' : 'bad', '語音辨識：' + (SR ? '支援' : '不支援，請改用電腦版 Chrome'));
    ['ja', 'en'].forEach(function (l) {
      var a = asrLabel(l); html += li(a[0], LANGS[l].label + '語音辨識：' + a[1]);
    });
    ['ja', 'en'].forEach(function (l) {
      var t = trLabel(l); html += li(t[0], 'Chrome 內建 ' + LANGS[l].label + ' → 中文：' + t[1]);
    });
    html += li(claudeKey() ? 'ok' : 'mid', 'Claude 翻譯：' + (claudeKey() ? '已填金鑰，用 ' + MODELS[claudeModel()].replace(/（.*/, '') : '還沒填金鑰'));
    html += li('ok', '現在用：' + (engine() === 'claude' ? 'Claude 翻譯' : 'Chrome 內建翻譯'));
    $('#checks').innerHTML = html;
    var need = HAS_TR && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable' || st.trState.ja === 'error' || st.trState.en === 'error');
    $('#prepTr').hidden = !HAS_TR;
    $('#prepTr').disabled = !need;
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
    if (st.running && st.kbOn) parts.push('鍵盤聽寫中（' + L + '）');
    else if (st.running) parts.push('正在聽' + L + (st.rec && st.rec._local ? '（本機辨識）' : ''));
    else parts.push('對方說' + L + '，按開始');
    if (engine() === 'claude') parts.push('翻譯：Claude ' + MODELS[claudeModel()].replace(/（.*/, '') + (claudeKey() ? '' : '（還沒填金鑰）'));
    else parts.push('翻譯：' + (t[0] === 'ok' ? 'Chrome 內建，就緒' : t[1]));
    setStatus(parts.join(' ｜ '));
  }
  function checkBrowser() {
    if (!SR) {
      banner('這個瀏覽器沒有語音辨識功能。請用電腦版 Chrome、Android 的 Chrome，或 iPhone 的 Safari（iOS 14.5 以上）打開。');
    } else if (engine() === 'claude' && !claudeKey()) {
      banner((HAS_TR ? '' : '這台裝置沒有 Chrome 內建翻譯，所以用 Claude 翻譯。') + '請先按下方「設定與檢查」，填入你的 Claude API 金鑰。');
    } else banner('');
  }

  /* ---------- 按鈕 ---------- */
  function setSrc(lang, fromUser) {
    if (!LANGS[lang]) return;
    var changed = lang !== st.src;
    st.src = lang; store('src', lang);
    Array.prototype.forEach.call(document.querySelectorAll('.lang'), function (b) { b.classList.toggle('on', b.getAttribute('data-lang') === lang); });
    if (HAS_TR && fromUser && engine() === 'chrome' && st.trState[lang] !== 'unavailable') getTranslator(lang);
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
      // 按鈕字不變（免得變長擠到下一行），改成紅色並跳提示
      b.classList.add('sure'); toast('再按一次「清除」就會全部清掉');
      clearArm = setTimeout(function () { clearArm = null; b.classList.remove('sure'); }, 3000);
      return;
    }
    clearTimeout(clearArm); clearArm = null; b.classList.remove('sure');
    st.segs = []; st.cur = null; finalsQ = [];
    store('log', []); showEmpty(); toast('已清除');
  });

  function openSetup() {
    $('#setup').hidden = false;
    Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en')]).then(renderChecks);
    renderChecks();
  }
  $('#setupBtn').addEventListener('click', openSetup);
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

  /* ---------- 翻譯引擎切換 ---------- */
  function renderEngine() {
    var e = engine();
    $('#engineBtn').textContent = '翻譯：' + (e === 'claude' ? 'Claude' : 'Chrome 內建');
    Array.prototype.forEach.call(document.querySelectorAll('input[name=engine]'), function (r) { r.checked = r.value === e; r.disabled = !HAS_TR && r.value === 'chrome'; });
    $('#engChromeNote').textContent = HAS_TR ? '免費，在這台電腦上翻，講到一半就會先翻。' : '這台裝置沒有，只有電腦版 Chrome 138 以上才有。';
    $('#claudeBox').hidden = e !== 'claude';
    updateStatus(); checkBrowser();
  }
  function askKey(msg) {
    openSetup();
    $('#keyMsg').textContent = msg || '請貼上你自己的 Claude API 金鑰';
    var k = $('#ckey'); setTimeout(function () { if (k.scrollIntoView) k.scrollIntoView({ block: 'center' }); k.focus(); }, 50);
  }
  function maskKey(k) { return k.length > 12 ? k.slice(0, 7) + '…' + k.slice(-4) : '…'; }
  function renderKeySaved() {
    var k = claudeKey();
    $('#keySaved').textContent = k ? '這台裝置已存一把金鑰：' + maskKey(k) : '這台裝置還沒存金鑰';
    $('#keyChange').hidden = !k; $('#keyDel').hidden = !k;
  }
  function setEngine(e) {
    if (e === 'chrome' && !HAS_TR) { toast('這台裝置沒有 Chrome 內建翻譯，只能用 Claude'); renderEngine(); return; }
    store('engine', e);
    if (e === 'claude') { loadSDK().catch(function () {}); if (!claudeKey()) askKey('要用 Claude 翻譯，請先貼上你自己的 Claude API 金鑰'); }
    else getTranslator(st.src);
    renderEngine(); renderChecks();
  }
  $('#engineBtn').addEventListener('click', function () {
    if (!HAS_TR) { if (claudeKey()) { openSetup(); toast('這台裝置只能用 Claude 翻譯'); } else askKey('這台裝置只能用 Claude 翻譯，請貼上你自己的 Claude API 金鑰'); return; }
    setEngine(engine() === 'claude' ? 'chrome' : 'claude');
    toast('改用' + (engine() === 'claude' ? ' Claude ' : ' Chrome 內建') + '翻譯');
  });
  Array.prototype.forEach.call(document.querySelectorAll('input[name=engine]'), function (r) {
    r.addEventListener('change', function () { if (r.checked) setEngine(r.value); });
  });
  var keyEl = $('#ckey'), modelEl = $('#cmodel');
  keyEl.value = claudeKey();
  modelEl.value = claudeModel();
  keyEl.addEventListener('input', function () { store('ckey', keyEl.value.trim()); client = null; $('#keyMsg').textContent = ''; renderKeySaved(); renderChecks(); updateStatus(); checkBrowser(); });
  $('#keyChange').addEventListener('click', function () {
    keyEl.value = ''; keyEl.type = 'password'; $('#keyShow').textContent = '顯示';
    $('#keyMsg').textContent = '貼上新的金鑰，舊的會被換掉'; keyEl.focus();
  });
  modelEl.addEventListener('change', function () { store('cmodel', modelEl.value); renderChecks(); updateStatus(); });
  $('#keyShow').addEventListener('click', function () { keyEl.type = keyEl.type === 'password' ? 'text' : 'password'; this.textContent = keyEl.type === 'password' ? '顯示' : '隱藏'; });
  $('#keyTest').addEventListener('click', function () {
    var msg = $('#keyMsg');
    if (!claudeKey()) { msg.textContent = '請先貼上金鑰'; return; }
    msg.textContent = '測試中…';
    var fake = { lang: 'en', src: 'Nice to meet you.', final: true };
    claudeTranslate(fake, 'Nice to meet you.').then(function (zh) { msg.textContent = '✓ 金鑰可以用：「Nice to meet you.」→「' + zh + '」'; })
      .catch(function (e) { msg.textContent = '✗ ' + claudeErrText(e).replace(/[（）]/g, ''); });
  });
  $('#keyDel').addEventListener('click', function () {
    if (!$('#keyDel').classList.contains('sure')) { $('#keyDel').classList.add('sure'); $('#keyDel').textContent = '再按一次確定刪除'; setTimeout(function () { $('#keyDel').classList.remove('sure'); $('#keyDel').textContent = '刪除金鑰'; }, 3000); return; }
    $('#keyDel').classList.remove('sure'); $('#keyDel').textContent = '刪除金鑰';
    store('ckey', ''); keyEl.value = ''; client = null; $('#keyMsg').textContent = '已從這台裝置刪除金鑰'; renderKeySaved(); renderChecks(); updateStatus(); checkBrowser();
  });

  var gEl = $('#glossary');
  gEl.value = load('gloss', '');
  parseGloss(gEl.value);
  gEl.addEventListener('input', function () { store('gloss', gEl.value); parseGloss(gEl.value); });

  $('#inputBox').hidden = !IS_IOS;
  Array.prototype.forEach.call(document.querySelectorAll('input[name=inmode]'), function (r) {
    r.checked = r.value === inMode();
    r.addEventListener('change', function () {
      if (!r.checked) return;
      if (st.running) stopAll();
      store('inmode', r.value);
      toast(r.value === 'kb' ? '改用鍵盤聽寫：按開始後，再按鍵盤上的 🎤' : '改用網頁語音辨識');
      updateStatus();
    });
  });

  /* ---------- 啟動 ---------- */
  layoutSplit();
  renderKeySaved();
  renderEngine();
  setSrc(st.src);
  restore();
  Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en')]).then(function () {
    renderChecks(); updateStatus();
    if (engine() === 'chrome' && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable')) {
      banner('第一次使用要先下載翻譯模型（幾 GB，只要下載一次）。請按下方「設定與檢查」→「下載翻譯模型」，或直接按「🎤 開始」也會開始下載。');
    }
  });
  window.APP_READY = true;
})();
