/* 開會即時翻譯：聽打用 Chrome 內建語音辨識或 Soniox 串流辨識，翻譯用 Chrome 內建翻譯或 Soniox 串流翻譯；iPhone 一律用 Soniox。
   畫面選不到、但留著的舊程式：OpenAI 雲端辨識（startCloud…）、Claude 雲端翻譯（claudeTranslate）、sherpa-onnx（startSherpa、shLoad）、中文 Chrome 本機（zhEng、ZH_TAGS）。改程式時小心別誤改。 */
(function () {
  'use strict';

  var LANGS = {
    ja: { label: '日文', short: '日', rec: 'ja-JP' },
    en: { label: '英文', short: '英', rec: 'en-US' },
    // v61：純中文會議紀錄（只聽打不翻譯）、多語混講（Soniox 判斷每句的語言，非中文翻成中文）；兩種都用 Soniox 串流辨識
    zh: { label: '中文', short: '中', rec: 'zh-TW' },
    mix: { label: '多語混講', short: '混', rec: '' }
  };
  function soloLang(l) { return l === 'zh' || l === 'mix'; }   // 不用 Chrome 內建翻譯的語言選項
  function sxOnlyLang(l) { return l === 'mix' || l === 'zh'; }   // 只能用 Soniox 聽打的語言選項（v107：Jason 12/21「中文的部分 和 混講一樣 只保留 Soniox 串流就好」；v65–v106 中文曾可用 Chrome 內建、Google 雲端、sherpa-onnx）
  var LS = 'mt.';
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var HAS_TR = typeof self.Translator !== 'undefined';
  var IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // iPhone：聽打、翻譯固定用 Soniox（v57），畫面精簡
  if (IS_IOS) document.documentElement.classList.add('ios');
  var SET = IS_IOS ? '設定' : '設定與檢查';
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
  function setStatus(msg, one) { var e = $('#status'); e.textContent = msg; e.classList.toggle('one', !!one); }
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
    // v56：Soniox 串流翻譯只能配 Soniox 串流辨識（翻譯跟辨識走同一條連線）
    // v57：iPhone 只用 Soniox 串流辨識＋Soniox 串流翻譯（Jason 12/19）
    // v112：Jason 12/21「網頁版 英文 日文 加入 Claude 雲端翻譯」：日文、英文可以選 Claude（電腦、iPhone 都可以）
    var le = lload('engine', 'chrome');
    if (le === 'claude' && claudeOkLang()) return 'claude';
    if (IS_IOS) return 'soniox';
    if (le === 'soniox' && asrMode() === 'soniox') return 'soniox';
    // v64：Claude 雲端翻譯拿掉了（Jason 12/20），以前選它的改用 Chrome 內建；沒有 Chrome 內建翻譯的裝置只能用 Soniox
    if (!HAS_TR) return 'soniox';
    return 'chrome';
  }
  function claudeOkLang() { var l = (typeof st !== 'undefined' && st && st.src) || 'ja'; return l === 'ja' || l === 'en'; }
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
      '3. 口語、擬態詞照意思翻，不要照字面。例如「まるまる」是「整整」（まるまる船の上＝整整都待在船上），「なんと」是「竟然、足足」。\n' +
      '4. 語音是一段一段切開送來的：<原文> 可能是上一句的後半，也可能還沒講完。沒講完的就翻到原文講到的地方，不要替還沒講的部分編內容。\n' +
      '5. 輸出格式：只輸出 <譯文>譯文</譯文>，標籤外面什麼都不要寫。不要解釋、不要說你怎麼理解原意、不要寫思考過程、不要列出其他譯法、不要重複原文，也不要寫「譯文：」「整段要翻成…」這類前言。';   // v114：Jason 12/21 實測，長句時 Claude 把「我先看懂原意：…」寫進譯文
    if (gloss.length) {
      p += '\n6. 下面這些詞一定照這樣翻：\n' + gloss.map(function (g) { return g.from + ' = ' + g.to; }).join('\n');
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
      try { cc = { tw: window.OpenCC.Converter({ from: 'cn', to: 'twp' }), twc: window.OpenCC.Converter({ from: 'cn', to: 'tw' }), cn: window.OpenCC.Converter({ from: 'tw', to: 'cn' }) }; } catch (e) {}
      // v111：OpenCC 還沒載好時定稿的句子可能還是簡體，載好後補轉一次（品質檢查第 10 項）
      try {
        if (cc && typeof st !== 'undefined' && st.segs) {
          var ch = false;
          st.segs.forEach(function (g) {
            if (!g.src) return;
            var z = g.lang === 'zh' ? toTW(g.src, true) : (g.zh ? toTW(g.zh) : g.zh);
            if (z && z !== g.zh && (g.lang === 'zh' ? (!g.zh || g.zh === g.src) : true)) { g.zh = z; ch = true; renderSeg(g); }
          });
          if (ch) save();
        }
      } catch (e) {}
    };
    document.head.appendChild(sc);
  })();
  // v97：講中文的人說的話（原文是中文）只換字形，不換用詞（Jason 12/20：Soniox 的「发布」被改成「釋出」）。翻譯出來的中文才換成台灣用詞
  function toTW(t, charOnly) {
    if (!cc || !t) return t;
    if (charOnly) return toTW1(t, true).replace(/發佈/g, '發布');   // 台灣公文寫「發布」
    return toTW1(t, false);
  }
  function toTW1(t, charOnly) {
    var tw = charOnly ? cc.twc : cc.tw;
    return t.split(/([。！？；，、：!?;,\n]+)/).map(function (part) {
      if (!part) return part;
      var conv = tw(part);
      if (cc.cn(part) === part) return conv; // 整句都是簡體
      // 簡繁混在一起：只改有簡體字的那幾個字，本來就是繁體的不動
      if (conv.length !== part.length) return part;
      var out = '', i = 0;
      while (i < part.length) {
        if (conv[i] === part[i]) { out += part[i]; i++; continue; }
        var j = i, simp = false;
        while (j < part.length && conv[j] !== part[j]) { var ch = part[j]; if (cc.cn(ch) === ch && tw(ch) !== ch) simp = true; j++; }
        out += simp ? conv.slice(i, j) : part.slice(i, j);
        i = j;
      }
      return out;
    }).join('');
  }
  // 模型偶爾會把自言自語寫進譯文（wait, must be Traditional Chinese…），只留最後真正的譯文
  var META = /(\bwait\b|\bhmm+\b|\bactually\b|\bmust be\b|\blet me\b|\bi should\b|\bi need to\b|\bfinal answer\b|\btranslation\s*[:：]|\bnote\s*[:：])[^。！？.!?:：\n]*[。！？.!?:：\n]?\s*/gi;
  // v48：模型偶爾在譯文前面加說明（「接著上一句的「…」，後面的譯文是：」），冒號以前整段拿掉
  var PREFACE = /^[^。！？!?\n]{0,120}?(譯文|翻譯如下|翻譯為|翻譯是|上一句|前一句|上句|前句)[^。！？!?\n]{0,120}?[:：]\s*/;
  // v114：Claude 的譯文放在 <譯文>…</譯文> 裡，只取標籤裡的字（串流中還沒看到標籤就先不顯示）。
  // 沒有標籤時（舊模型或沒照做）：前面有「我先看懂原意」「整段要翻成」這類說明的段落拿掉，只留最後一段
  var TR_META = /(翻成|翻譯成|看懂|原意|我先|我會|整段|這段|這句|意思是|理解為|譯文是|thinking|let me)/i;
  function takeTr(t, final) {
    t = String(t || '');
    var a = t.indexOf('<譯文>');
    if (a >= 0) {
      var rest = t.slice(a + 4), b = rest.indexOf('</譯文>');
      return (b >= 0 ? rest.slice(0, b) : rest.replace(/<\/?[譯文]*$/, '')).trim();
    }
    if (!final) return /^\s*</.test(t) || !t.trim() ? '' : (t.length > 6 && !TR_META.test(t.slice(0, 40)) ? t : '');
    var paras = t.replace(/<\/?譯文>/g, '').split(/\n\s*\n|\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    while (paras.length > 1 && TR_META.test(paras[0])) paras.shift();
    return paras.join('\n');
  }
  function fixZh(t) {
    t = String(t || '');
    var pm = t.match(PREFACE);
    if (pm && t.slice(pm[0].length).trim()) t = t.slice(pm[0].length);
    else if (pm && /^\s*(接著|承接|延續)?(上一句|前一句)?.*(譯文|翻譯)[^:：]*[:：]\s*$/.test(t)) t = '';
    else if (!pm && /^\s*(接著|承接|延續)(上一句|前一句)/.test(t) && !/[:：]/.test(t)) t = ''; // 串流中，說明還沒寫到冒號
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
  function sharedStart(a, b) { var n = Math.min(a.length, b.length), i = 0; while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++; return i; }
  function claudeTranslate(seg, text, onText, strict) {
    var g0 = sum.gen;   // v112：以前這裡比對的 gen 沒有定義，Claude 翻譯每次都會出錯
    return getClient().then(function (c) {
      // v113：Jason 12/21「現在有標點符號模型…所以不用每句附上前幾句當參考，也不用講到一半先翻一次了」：每句只送這一句
      var user = '請把 <原文> 裡的內容翻成台灣慣用的繁體中文，只輸出 <譯文>中文譯文</譯文>：\n<原文>\n' + applyGloss(text) + '\n</原文>' +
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
        var z = applyGloss(fixZh(takeTr(acc, false)));
        if (z && onText && !notZh(z, text)) onText(z);
      });
      return stream.finalMessage().then(function (m) {
        addClaudeUsage(m, model);
        if (g0 !== sum.gen) return;   // 翻到一半按了「清除」
        if (m.stop_reason === 'refusal') { var e = new Error('refusal'); e.refusal = true; throw e; }
        var z = applyGloss(fixZh(takeTr(m.content.filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join(''), true)));
        if (!notZh(z, text)) return z;
        if (!strict) return claudeTranslate(seg, text, onText, true);
        var bad = new Error('not-zh'); bad.notZh = true; throw bad;
      });
    });
  }
  // Claude 費用：照每次回傳的 input／output tokens 算（價格：美元／每百萬 tokens，Anthropic 官方價格）
  var CLAUDE_PRICE = {
    'claude-haiku-5-5': [0.10, 0.50],
    'claude-sonnet-5-5': [2, 10],
    'claude-sonnet-5': [2, 10]
  };
  // v111：Haiku 5.5 送去的內容超過 10 萬 token 時，單價變成 $0.50／$2.50（品質檢查第 6 項）
  function claudePrice(model, inT) {
    var pr = CLAUDE_PRICE[model] || CLAUDE_PRICE['claude-haiku-5-5'];
    if ((model || '').indexOf('claude-haiku-5-5') === 0 && inT > 100000) pr = [0.50, 2.50];
    return pr;
  }
  var cu = { inTok: 0, outTok: 0, usd: 0, calls: 0 };
  function addClaudeUsage(m, model) {
    var u = m && m.usage; if (!u) return;
    var inT = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    var pr = claudePrice(CLAUDE_PRICE[m.model] ? m.model : model, inT);
    var outT = u.output_tokens || 0;
    cu.inTok += inT; cu.outTok += outT; cu.calls++;
    cu.usd += (inT * pr[0] + outT * pr[1]) / 1e6;
    updateStatus();
  }
  function money(usd) { return 'US$' + usd.toFixed(usd < 0.01 ? 4 : usd < 0.1 ? 3 : 2); }
  function tokText(n) { return n >= 10000 ? (n / 10000).toFixed(1) + ' 萬' : String(n); }
  function claudeCost() {
    return '已用 ' + tokText(cu.inTok + cu.outTok) + ' tokens，約 ' + money(cu.usd);
  }
  function claudeErrText(e) {
    var A = window.AnthropicSDK;
    if (e && e.message === 'no-key') return '（請先按「' + SET + '」填 Claude API 金鑰）';
    if (e && e.message === 'sdk-load') return '（Claude 元件下載失敗，請檢查網路後重新整理）';
    if (e && e.refusal) return '（Claude 沒有翻這句）';
    if (e && e.notZh) return '（這段沒翻成中文，請再說一次）';
    if (A) {
      if (e instanceof A.AuthenticationError) return '（Claude 金鑰不對，請到「' + SET + '」重新填）';
      if (e instanceof A.PermissionDeniedError) return '（這把金鑰沒有權限使用這個模型）';
      if (e instanceof A.RateLimitError) return '（Claude 一時太忙，這句沒翻到）';
      if (e instanceof A.PaymentRequiredError) return '（Anthropic 帳戶額度不足，請到 Console 加值）';
      if (e instanceof A.BadRequestError) return /credit/i.test(e.message || '') ? '（Anthropic 帳戶額度不足，請到 Console 加值）' : '（Claude 不接受這個請求）';
      if (e instanceof A.APIConnectionError) return '（連不上 Claude，請檢查網路）';
      if (e instanceof A.APIError) return '（Claude 暫時有問題，這句沒翻到）';
    }
    return '（翻譯失敗）';
  }

  // 排隊翻譯。Chrome 內建：一次一句，講到一半最快每 1.5 秒重翻（v47，以前 0.5 秒，字一直跳）。
  // Claude：最多同時 3 句；講到一半先出暫時翻譯（Haiku 每 2 秒、Sonnet 每 5 秒最多一次），定稿後再蓋掉。
  var finalsQ = [], inflight = 0;
  function maxInflight() { return engine() === 'claude' ? 3 : 1; }
  function nextJob() {
    while (finalsQ.length) { var s = finalsQ.shift(); if (s.eng !== 'soniox') return { seg: s, text: s.src, final: true }; }   // v110：要給 Soniox 翻的句子由 Soniox 送回譯文
    if (engine() === 'soniox' || engine() === 'claude') return null;   // v113：Claude 只翻定稿句，不先翻講到一半的
    var c = st.cur;
    if (!c || !c.dirty || !c.src || c.src === c.zhFor || c.busy) return null;
    // 暫時翻譯：Haiku 最快每 2 秒一次，Sonnet 比較貴，最快每 5 秒一次；Chrome 內建每 1.5 秒（v47）
    var gap = engine() !== 'claude' ? 1500 : claudeModel() === 'claude-sonnet-5-5' ? 5000 : 2000;
    if (c.src.length < (c.lang === 'en' ? 12 : 6) || Date.now() - (c.lastAsk || 0) < gap) return null;
    // v47：已經有暫時翻譯時，原文至少多了幾個字才重翻（日文 4 字、英文 8 個字元），免得一直換
    if (c.zh && c.askedLen && c.src.length - c.askedLen < (c.lang === 'en' ? 8 : 4)) return null;
    c.lastAsk = Date.now(); c.askedLen = c.src.length;
    c.dirty = false;
    return { seg: c, text: c.src, final: false };
  }
  function pump() {
    // v110：以前用 Soniox 翻譯時整個 finalsQ 直接清掉，還在等 Chrome 翻的句子永遠是「…」（品質檢查第 2 項）。現在只跳過要給 Soniox 翻的句子
    while (inflight < maxInflight()) {
      var job = nextJob();
      if (!job) return;
      runJob(job);
    }
  }
  function runJob(job) {
    inflight++;
    var seg = job.seg, eng = job.final && seg.eng ? seg.eng : engine();
    if (!job.final) seg.busy = true;
    // 定稿翻譯：這句後來又接了字（重翻）時，舊的結果不要用
    var ok = function () { return job.final ? seg.src === job.text : !seg.final; };
    var p = eng === 'claude'
      ? claudeTranslate(seg, job.text, function (partial) {
          // v45：暫時翻譯不逐字顯示，整句翻好才換掉（以前每 2 秒先縮成幾個字再長回來，字一直跳）。
          // 定稿翻譯逐字顯示，但要比畫面上已有的暫時翻譯長了才換，免得先縮短。
          if (!job.final || !ok() || seg.done) return;
          if (seg.zh && partial.length < seg.zh.length) return;
          seg.zh = partial; renderSeg(seg);
        })
      : chromeTranslate(seg.lang, job.final ? punctSrc(seg) : job.text).then(function (z) { return job.final ? punctZh(z, punctSrc(seg)) : z; });
    p.then(function (zh) {
      // v47：暫時翻譯突然短很多（Chrome 內建翻講到一半的日文，常漏掉大半句），先不換，保留原來的；4 秒後還是照新的
      if (!job.final && ok() && seg.zh && !seg.err && zh && zh.length < seg.zh.length * 0.75 && Date.now() - (seg.zhAt || 0) < 4000) return;
      if (ok()) {
        seg.zh = zh; seg.zhFor = job.text; seg.err = ''; seg.zhAt = Date.now();
        if (job.final) { seg.done = true; save(); }
        renderSeg(seg);
      }
    }).catch(function (e) {
      if (job.final && seg.src === job.text) {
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
    if (!HAS_TR) return '（這台裝置沒有 Chrome 內建翻譯）';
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
  function layoutSplit() {
    var h = $('#tools').offsetHeight, end1 = atEnd(srcPane), end2 = atEnd(zhPane);
    // 畫面比網頁高度矮時（iPhone 有時這樣），超出畫面的部分也要讓開
    var vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    var extra = Math.max(0, Math.min(200, Math.round(logEl.getBoundingClientRect().bottom - vh)));
    logEl.style.paddingBottom = (h + 8 + extra) + 'px'; $('#toBottom').style.bottom = (h + 12) + 'px';
    if (end1) srcPane.scrollTop = srcPane.scrollHeight;
    if (end2) zhPane.scrollTop = zhPane.scrollHeight;
  }
  window.addEventListener('resize', layoutSplit);
  // v52：iPhone 剛打開時，下方按鈕列的高度（含底部安全區）可能還沒算好，中文區最下面一行會被按鈕列擋住。
  // 按鈕列高度一變就重算，打開後再補算幾次
  if (window.ResizeObserver) { try { new ResizeObserver(layoutSplit).observe($('#tools')); } catch (e) {} }
  window.addEventListener('orientationchange', function () { setTimeout(layoutSplit, 300); });
  window.addEventListener('pageshow', layoutSplit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', layoutSplit);
  [300, 1000, 3000].forEach(function (ms) { setTimeout(layoutSplit, ms); });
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
    setTimeout(pipDirty, 0);
    if (s.srcEl) s.srcEl.remove();
    if (s.zhEl) s.zhEl.remove();
    var i = st.segs.indexOf(s); if (i >= 0) st.segs.splice(i, 1);
  }
  function segSp(s) {
    if (s.sp) return s.sp;
    if (!s.spc) return '';
    var bs = ''; for (var k in s.spc) if (!bs || s.spc[k] > s.spc[bs]) bs = k; return bs;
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
    // v66：Soniox 有分說話者時，前面顯示說話者（會後摘要填的名字），沒有才顯示時間（Jason 12/20）
    var sp = segSp(s);
    s.srcEl.querySelector('.meta').textContent = sp ? spName(sp) : hhmmss(s.t);
    var wait = s === st.cur && cl.pendingN > 0;
    s.srcEl.querySelector('.tx').textContent = wait ? (s.src ? s.src + ' 🎧…' : '🎧 辨識中…') : punctSrc(s);
    var zh = s.zhEl, cls = 'ln', h0 = zh.offsetHeight;
    if (s.err) { zh.textContent = s.err; cls += ' wait'; }
    else if (s.zh) { zh.textContent = s.zh + (s.final && !s.done ? ' …' : ''); }
    else { zh.textContent = '…'; cls += ' wait'; }
    if (!s.final) cls += ' live';
    // v62：中文模式只留下方的中文逐字稿，每句前面標說話者（Soniox 分的，名字在會後摘要裡改）
    if (sp) zh.setAttribute('data-sp', spName(sp)); else zh.removeAttribute('data-sp');
    // v45：還沒定稿翻好之前，中文這一行只長不縮，上面的字才不會上下跳；翻好才放開
    zh.className = cls;
    if (s.done || s.err) zh.style.minHeight = '';
    else if (h0 && zh.offsetHeight < h0) zh.style.minHeight = h0 + 'px';
    if (s1) srcPane.scrollTop = srcPane.scrollHeight;
    if (s2) zhPane.scrollTop = zhPane.scrollHeight;
    pipDirty();
  }
  function showEmpty() {
    setTimeout(pipDirty, 0);
    srcPane.innerHTML = '<div class="pad"></div><div class="empty">選好語言，按 <span class="nw">🎤 開始</span><br>原文會出現在這裡' + (asrMode() === 'browser' && !IS_IOS ? '<br><small>Chrome 內建聽打不分說話者</small>' : '') + '</div>';
    zhPane.innerHTML = '<div class="pad"></div><div class="empty">' + (st.src === 'zh' ? '按 <span class="nw">🎤 開始</span><br>繁體中文逐字稿會出現在這裡' + (asrMode() === 'browser' ? '<br><small>Chrome 內建聽打不分說話者</small>' : '') : '中文翻譯會出現在這裡') + '</div>';
  }

  /* ---------- 斷句：看句尾才定稿 ----------
     辨識給的一段字先放進「這一句」（st.cur），講到句尾（。？！、です／ます結尾、英文句號）才定稿送翻譯；
     沒有句尾的話，停頓超過 holdMs() 也會定稿。講話途中先用暫時字幕，定稿後再用完整翻譯蓋掉。
     v42：數字是拿 PBS 英文新聞訪談、首相官邸記者會問答的逐字稿，模擬辨識結果重播比較出來的。
     v44：再加 PBS 訪談、多人對談、新聞和兩場日本國會問答，分調參組、驗證組重新調（停頓用比較像真人的分布）。 */
  var HOLD_MS = 1200;          // 日文、雲端辨識：停 1.2 秒定稿
  var EN_HOLD_MS = 1200;       // Chrome 英文：v42 用 0.6 秒，換成像真人的停頓分布後，句中停頓常超過 0.6 秒，1.2 秒切錯最少
  var EN_DANGLE_MS = 2000;     // Chrome 英文：最後一個字是 the、of、and 這類沒講完的字，多等一下
  var JA_END = /([。．？！?!]|(です|ます|ました|ません|でした|ましょう|でしょう|ください|ございます|ございました|ませんでした)(か|ね|よ|よね)?)$/;
  var EN_END = /[.?!。？！]["'”’)\]]?$/;
  // 英文：Mr. Dr. e.g. 這類縮寫的點不算句尾
  // v44：加上 Sen. Rep. Gov. 和 U.N.、U.K.、E.U.、D.C. 這類單字母縮寫（新聞裡很多，以前會被當成句尾）
  var EN_ABBR = /(\b(mr|mrs|ms|dr|prof|st|vs|etc|inc|ltd|co|jr|sr|approx|sen|rep|gov|gen|lt|col|sgt|capt|dept|govt|corp)|\b([a-z]\.){1,3}[a-z])\.$/i;
  // 英文：Chrome 的英文常常沒有標點，新的一段用這些字開頭時，通常是新的一句
  var EN_START = /^(so|okay|ok|alright|all right|now|well|anyway|anyways|next|also|however|actually|basically|first|firstly|second|secondly|finally|and then|then|but|meanwhile|in addition|on the other hand|by the way|let's|let me|thank you|thanks)\b/i;
  // Chrome 英文：新的一段用這些字開頭，而這一句已經有 4 個字，通常是新的一句
  // v44：拿掉 do／does／did／is／are／can／could／would／should，這些字在句中停頓後出現的比當句首多
  var EN_OPEN = /^(i|i'm|i've|i'd|i'll|we|we're|we've|we'll|you|you're|you've|they|they're|he|she|it|it's|that's|there's|there|this|these|those|and|so|but|well|now|if|when|what|why|how|where|who|let's|let me|thank you|thanks|okay|ok|yes|no|right|look|first|second|finally|also|actually|basically|anyway)\b/i;
  // 英文：這一句最後一個字是這些時，話還沒講完，不要從這裡切
  // v44：加上 what／how／unless／like／know／mean／thank 這類（「you know what」「Thank」後面一定還有字）
  var EN_DANGLE = /\b(the|a|an|of|to|and|or|but|that|which|who|with|for|in|on|at|from|by|as|than|into|about|is|are|was|were|be|been|have|has|had|will|would|can|could|should|my|your|our|their|his|her|its|this|these|those|very|more|most|so|because|if|when|then|not|no|just|really|also|some|any|every|each|both|all|what|how|why|where|whom|whose|unless|once|whenever|until|whether|like|there|know|mean|saying|said|think|believe|hope|sure|need|want|means|whatever|whoever|whichever|thank)$/i;
  // 雲端辨識每段都會補句號，接在沒講完的字後面的句號不算句尾
  var PUNCT_DANGLE = {
    // v44：加上 what／how／unless／until／they／we／thank 這類（雲端辨識在句中停頓切段時常補一個假的句號）。
    // 不加 that、so、no、all、know、see 這類，因為「I don't know.」「No.」「That's all.」常是真的句尾
    en: /\b(the|a|an|of|to|and|or|but|which|with|for|at|from|by|as|than|into|about|is|are|was|were|be|been|have|has|had|will|would|can|could|should|my|your|our|their|his|her|its|very|more|most|because|if|when|not|just|really|some|any|every|each|both|these|those|what|how|whether|unless|once|whenever|until|who|they|we|make|run|keep|think|thank|also)[.,]$/i,
    ja: /(は|を|に|の|へ|と|も|で|や|について|として|における|による|という)[。．]$/
  };
  function endsSentence(lang, t) {
    t = (t || '').trim();
    var pd = PUNCT_DANGLE[lang === 'en' ? 'en' : 'ja'];
    if (pd.test(t)) return false;
    if (lang !== 'en') return JA_END.test(t);
    return EN_END.test(t) && !EN_ABBR.test(t.replace(/["'”’)\]]+$/, ''));
  }
  function words(t) { return (t || '').trim().split(/\s+/).filter(Boolean).length; }
  // 太長就直接定稿。英文 65 個字（沒講完的話再多 10 個字），日文 150 字（v44：國會答辯一句常超過 100 字）
  function tooLong(lang, t) {
    if (lang === 'zh' && !sx.on) return t.replace(/[、。？！，\s]/g, '').length >= 80;   // v65：Chrome 內建聽打的中文完全沒有標點，一行最多約 80 字
    if (lang !== 'en') return t.replace(/[、。？！\s]/g, '').length >= 150;
    var n = words(t);
    return n >= 65 && !(EN_DANGLE.test(t.trim()) && n < 75);
  }
  function holdMs(c) {
    if (cl.on || c.lang !== 'en') return HOLD_MS;
    return EN_DANGLE.test((c.base || '').trim()) ? EN_DANGLE_MS : EN_HOLD_MS;
  }
  // 這句是不是講到一半就被切開（翻下一句時要告訴 Claude 接著翻）
  var JA_TAIL = /(は|を|に|の|へ|と|も|で|や|が|て|ので|けど|けれども|から|ながら|し|、)$/;
  function unfinished(s) {
    var t = (s.src || '').trim();
    if (!t || s.noAsr) return false;
    if (s.lang === 'en') {
      if (endsSentence('en', t)) return false;
      return EN_DANGLE.test(t.replace(/[.,]$/, '')) || !!s.long || !!s.cloud;
    }
    if (endsSentence('ja', t)) return false;
    return !!s.long || !!s.cloud || JA_TAIL.test(t);
  }
  // 很短的一小段（英文 3 個字、日文 8 個字以內），而上一句剛剛才在講到一半時定稿：直接接回上一句重翻
  function tinyTail(lang, t) { return lang === 'en' ? words(t) <= 3 : t.replace(/[、。？！\s]/g, '').length <= 8; }
  function lastFinal() {
    for (var i = st.segs.length - 1; i >= 0; i--) {
      var s = st.segs[i];
      if (s === st.cur && !s.src) continue;
      return s.final && !s.noAsr ? s : null;
    }
    return null;
  }
  // 一段字裡面在哪裡有句尾標點（最後一個，不算段尾）；沒有就回 -1。只看標點，不看です／ます
  function lastInnerEnd(lang, base, text) {
    var re = lang === 'en' ? /[.?!]["'”’)\]]?(?=\s)/g : /[。．？！?!]/g, m, cut = -1;
    while ((m = re.exec(text))) {
      var end = m.index + m[0].length;
      if (end >= text.length) break;
      var head = joinTx(lang, base, text.slice(0, end));
      if (lang === 'en' && EN_ABBR.test(head.trim())) continue;
      if (PUNCT_DANGLE[lang === 'en' ? 'en' : 'ja'].test(head.trim())) continue;
      cut = end;
    }
    return cut;
  }
  function joinTx(lang, a, b) { if (!a) return b || ''; if (!b) return a; return lang === 'en' ? a + ' ' + b : a + b; }
  // v49：Chrome 內建辨識有時把上一段最後幾個字再聽一次，放在下一段的開頭（「…a biodiversity crisis」「But we're also living through a biodiversity crisis I'm here…」）。
  // 新的一段開頭（可先跳過 1–2 個字，例如 But）和前面的結尾一樣時，把重複的部分拿掉。英文至少 3 個字、日文至少 5 個字一樣才算。
  function normW(w) { return w.toLowerCase().replace(/[^a-z0-9']/g, ''); }
  function stripOverlap(lang, prev, text) {
    prev = (prev || '').trim(); text = (text || '').trim();
    if (!prev || !text) return text;
    if (lang === 'en') {
      var P = prev.split(/\s+/).map(normW).filter(Boolean).slice(-40), N = text.split(/\s+/), Nn = N.map(normW);
      for (var sk = 0; sk <= 2 && sk < N.length; sk++) {
        for (var k = Math.min(P.length, N.length - sk); k >= 3; k--) {
          var same = true;
          for (var i = 0; i < k; i++) if (Nn[sk + i] !== P[P.length - k + i]) { same = false; break; }
          if (same) return N.slice(sk + k).join(' ');
        }
      }
      return text;
    }
    // v84：標點（含補標點模型加的逗號）兩邊都不算，比對完再對回原文的位置（以前上一句有「，」就比不到，同一段出現兩次）
    var PUN = /[、。．？！?!，,：:；;\s「」]/;
    var pp = prev.replace(/[、。．？！?!，,：:；;\s「」]/g, '').slice(-80), tt = '', map = [];
    for (var j = 0; j < text.length; j++) if (!PUN.test(text.charAt(j))) { tt += text.charAt(j); map.push(j); }
    for (var s2 = 0; s2 <= 2 && s2 < tt.length; s2++) {
      for (var k2 = Math.min(pp.length, tt.length - s2); k2 >= 5; k2--) {
        if (tt.substr(s2, k2) === pp.slice(pp.length - k2)) {
          var e2 = s2 + k2; if (e2 >= map.length) return '';
          return text.slice(map[e2]).replace(/^[、。，,：:；;\s]+/, '').trim();
        }
      }
    }
    return text;
  }
  // 上一句：這一句還有字就是這一句，不然是 15 秒內定稿的上一句（同語言）
  function overlapRef(lang) {
    var c = st.cur;
    if (c && (c.base || '').trim()) return c.base;
    var pv = lastFinal();
    if (pv && pv.lang === lang && Date.now() - (pv.finAt || 0) < 15000) return pv.src;
    return '';
  }
  // v49：Chrome 英文每段開頭都是大寫（「Somewhere Right now A sea turtle Is dying」），接在句中時常見的字改回小寫
  var EN_COMMON = /^(a|an|the|is|are|was|were|be|it|it's|its|right|now|and|but|or|so|then|there|this|that|these|those|to|of|in|on|at|for|with|from|by|as|just|very|really|also|we|we're|you|you're|they|they're|he|she|our|your|their|my|his|her|what|when|where|why|how|who|which|do|does|did|can|could|would|should|will|have|has|had|not|no|yes|some|all|one|more|most|here|today|because|if|than|into|about|like|been|being|me|us|them|him|every|each|any|many|much|other|another|new|good|great|well|still|even|only|over|after|before|through|while|again)$/;
  function lowerJoin(text) { return text.replace(/^([A-Z][a-z']*)/, function (w) { return EN_COMMON.test(w.toLowerCase()) ? w.toLowerCase() : w; }); }

  /* ---------- v67：Chrome 內建聽打的補標點小模型（Horizon-Labs/multilingual-punctuation-truecase-small，Apache-2.0） ----------
     Chrome 內建聽打沒有標點，好幾句常擠在同一行。開啟後在這台電腦上用小模型補句號、問號、逗號，
     一行裡有好幾句時切開。模型第一次從 Hugging Face 下載約 268 MB（transformers.js 存在瀏覽器的 Cache API），
     之後從快取載入。只在電腦版、Chrome 內建聽打、日文／英文／中文時用；沒載好就照舊用停頓斷句。 */
  var PC_MODEL = 'Horizon-Labs/multilingual-punctuation-truecase-small';
  // v111：transformers.js 改放在自己的 repo（vendor/transformers，3.8.1，Apache-2.0），不再從外部 CDN 載入程式碼。
  // 外部程式在這個網頁執行時讀得到存在瀏覽器裡的金鑰（品質檢查第 5 項）。模型檔還是從 Hugging Face 下載，但那只是資料，不會執行
  var PC_LIB = './vendor/transformers/transformers.min.js';
  var PC_MB = 268;
  var pc = { state: 'off', tagger: null, pct: 0, busy: false, again: null, ms: [], cached: false, err: '' };
  // v70：不用勾選，下載過就一直自動啟用（Jason：下載一次按鈕就消失，不用開關、不用刪除）
  function pcOn() { return !IS_IOS; }
  function pcActive() { return pcOn() && pc.state === 'ready' && asrMode() === 'browser'; }
  // v74：檢查模型在不在快取，順便清掉重複的副本、算佔用大小
  function pcCheckCached() {
    if (IS_IOS || !self.caches || !caches.open) return Promise.resolve(false);
    return caches.open('transformers-cache').then(function (c) {
      return c.keys().then(function (keys) {
        var seen = {}, dels = [], mine = [];
        keys.forEach(function (r) {
          var base = r.url.split('?')[0];
          if (r.url.indexOf(PC_MODEL) < 0 || seen[base]) { dels.push(c.delete(r)); return; }   // 別的模型或同一個檔的第二份
          seen[base] = 1; mine.push(r);
        });
        pc.cached = mine.some(function (r) { return /\.onnx/.test(r.url); });
        return Promise.all(dels).then(function () {
          return Promise.all(mine.map(function (r) { return c.match(r).then(function (res) { return res ? +(res.headers.get('content-length') || 0) : 0; }); }));
        }).then(function (sizes) { pc.bytes = sizes.reduce(function (a, b) { return a + b; }, 0); return pc.cached; });
      });
    }).catch(function () { return false; });
  }
  function pcSize() { return pc.bytes ? '，佔 ' + Math.round(pc.bytes / 1048576) + ' MB' : ''; }

  function pcLoad() {
    if (pc.state === 'loading' || pc.state === 'ready') return;
    pc.dl = !pc.cached; pc.saveFail = false; pc.justDone = false;
    pc.state = 'loading'; pc.pct = 0; pc.err = ''; renderPunct();
    (self.__mtPcLib ? Promise.resolve(self.__mtPcLib) : import(PC_LIB)).then(function (m) {   // __mtPcLib：測試用
      m.env.allowLocalModels = false;
      try { m.env.backends.onnx.wasm.wasmPaths = new URL('vendor/transformers/', location.href).href; } catch (e) {}   // v111：執行用的 wasm 也用自己的
      // v84：模型改在背景執行緒跑，不卡住網頁（以前在主執行緒，慢的電腦上會擋住 Chrome 送來的字和畫面）
      try { m.env.backends.onnx.wasm.proxy = true; } catch (e) {}
      return m.pipeline('token-classification', PC_MODEL, { dtype: 'q8', device: 'wasm', progress_callback: function (p) {
        if (p && p.status === 'progress' && /onnx/.test(p.file || '')) { var v = Math.round(p.progress || 0); if (v !== pc.pct) { pc.pct = v; renderPunct(); renderChecks(); renderPcTip(); } }
      } });
    }).then(function (t) {
      pc.tagger = t; pc.state = 'ready'; pc.cached = true; store('punctDl', '1');
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}   // 請瀏覽器不要自己清掉模型
      return t('hello', { ignore_labels: [] });   // 先跑一次，第一句才不會慢
    }).then(function () { return pcCheckCached(); }).then(function () {
      if (pc.dl) {   // 剛下載完：確認瀏覽器真的存起來了
        if (!pc.cached) pc.saveFail = true;
        else { pc.justDone = true; setTimeout(function () { pc.justDone = false; renderPcTip(); }, 6000); }
      }
      pc.dl = false; renderPunct(); renderChecks(); updateStatus();
    })
      .catch(function (e) { pc.state = 'error'; pc.tagger = null; pc.err = String(e && e.message || e).slice(0, 120); pc.cached = false; renderPunct(); renderChecks(); });
  }

  var PC_CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
  // 跑模型：回傳要插入的標點（原文位置）和英文要改大寫的字
  function pcPunct(text) {
    var lower = text.toLowerCase(); if (lower.length !== text.length) lower = text;
    var t0 = performance.now();
    return pc.tagger(lower, { ignore_labels: [] }).then(function (toks) {
      var dt = performance.now() - t0; pc.ms.push(dt); if (pc.ms.length > 30) pc.ms.shift();
      if (dt > 700) asrLog('補標點花了 ' + Math.round(dt) + ' ms（' + text.length + ' 字）');
      var pos = 0, ins = [], cas = [], wStart = 0;
      toks.forEach(function (t) {
        var raw = t.word || '', w = raw.replace(/^[▁Ġ\s]+/, '').trim();
        if (!w) return;
        var i = lower.indexOf(w, pos); if (i < 0) return;
        if (i > pos || /^[▁Ġ\s]/.test(raw) || i === 0 || PC_CJK.test(w.charAt(0))) wStart = i;
        var end = i + w.length; pos = end;
        if (/[a-z0-9']/i.test(lower.charAt(end)) && /[a-z0-9']/i.test(lower.charAt(end - 1))) return;   // 英文字還沒結束
        var lab = String(t.entity || '').split('|'), mark = lab[0], kind = lab[1] || '';
        if (mark && mark !== '0' && mark !== '-') ins.push({ pos: end, mark: mark });
        if (kind === 'Cap' || kind === 'UPPER') cas.push({ start: wStart, end: end, kind: kind });
      });
      return { ins: ins, cas: cas };
    });
  }
  function pcMark(mark, prev, lang) {
    if (!PC_CJK.test(prev)) return mark;
    if (mark === ',') return lang === 'ja' ? '、' : '，';
    return { '.': '。', '?': '？', ':': '：' }[mark] || mark;
  }
  // 原文 [from, to) 加上標點和大小寫；包含落在 to 的標點
  function pcText(raw, res, lang, from, to) {
    var out = '', at = from, ch = raw.split('');
    if (lang === 'en') res.cas.forEach(function (c) {
      if (c.start < from || c.end > to) return;
      for (var k = c.start; k < c.end; k++) if (c.kind === 'UPPER' || k === c.start) ch[k] = ch[k].toUpperCase();
    });
    res.ins.forEach(function (m) {
      if (m.pos <= from || m.pos > to) return;
      if (/[.?!。？！、，,:：]/.test(raw.charAt(m.pos)) || /[.?!。？！、，,]/.test(raw.charAt(m.pos - 1))) return;   // 已經有標點
      out += ch.slice(at, m.pos).join('') + pcMark(m.mark, raw.charAt(m.pos - 1), lang); at = m.pos;
    });
    return (out + ch.slice(at, to).join('')).trim();
  }
  function pcIsEnd(m) { return m.mark === '.' || m.mark === '?'; }
  // 這一句的確定字變了：背景跑模型；回來時這一句沒再變，就把裡面的完整句子切出去定稿
  function pcCheck(c) {
    if (!pcActive() || !c || !/^(ja|en|zh)$/.test(c.lang) || !c.base) return;
    if (pc.busy) { pc.again = c; return; }
    pc.busy = true;
    var base = c.base, lang = c.lang;
    pcPunct(base).then(function (res) {
      pc.busy = false;
      if (st.cur === c && c.base === base) pcApply(c, base, res, lang);
    }, function () { pc.busy = false; }).then(function () {
      var a = pc.again; pc.again = null;
      if (a && st.cur === a) pcCheck(a);
    });
  }
  function pcApply(c, base, res, lang) {
    var cuts = [], last = 0;
    res.ins.filter(pcIsEnd).forEach(function (m) {
      if (m.pos >= base.length) return;
      var before = base.slice(last, m.pos).trim(), rest = base.slice(m.pos).trim();
      var enough = lang === 'en' ? words(before) >= 3 && words(rest) >= 2 && !EN_DANGLE.test(before) : before.replace(/\s/g, '').length >= 4 && rest.replace(/\s/g, '').length >= 3;
      if (enough) { cuts.push(m.pos); last = m.pos; }
    });
    c.pcOut = { base: base, text: pcText(base, res, lang, 0, base.length) };
    var fin = c.pcFin; c.pcFin = '';
    if (!cuts.length) {
      if (fin && !(c.live || '').trim()) { if (fin === 'long') c.long = true; finalizeCur(); }
      return;
    }
    var live = c.live, from = 0;
    c.live = '';
    cuts.forEach(function (p) {
      var cur = curSeg(lang);
      cur.base = pcText(base, res, lang, from, p); cur.live = ''; cur.pcd = true; cur.pcOut = null;
      updCur(); finalizeCur(); from = p;
    });
    var r = curSeg(lang);
    if (fin && !(live || '').trim()) {   // 這一段本來就要定稿：剩下的也定稿
      r.base = pcText(base, res, lang, from, base.length); r.live = ''; r.pcd = true; if (fin === 'long') r.long = true;
      updCur(); finalizeCur(); return;
    }
    r.base = base.slice(from).trim(); r.live = live || '';
    updCur();
    pcCheck(st.cur);
  }
  /* ---------- v69：Chrome 的暫時字一直不定稿時，也要切句 ----------
     Chrome（尤其本機辨識）一口氣講下去時，暫時字可以累積好幾百字都不給 isFinal（Jason 12/20 截圖）。
     暫時字每多 20 字（英文 8 個字），就用補標點小模型找句號，把前面講完的句子先定稿；沒開模型或一直找不到句號，
     到字數上限就整段先定稿。已經定稿的字記在 st.icut，之後 Chrome 再送同一段時從前面拿掉。 */
  // Chrome 日文、中文的本機辨識會在每個字中間加空格（「報 を 見 て」），拿掉；英文和數字之間的空格留著
  function normCJK(t) {
    return (t || '').replace(/(\S)\s+(?=(\S))/g, function (m, a, b) { return /[\x00-\x7f]/.test(a) && /[\x00-\x7f]/.test(b) ? a + ' ' : a; });
  }
  function nrm(t) { return (t || '').toLowerCase().replace(/[\s.,?!、。，？！:：;；'"「」]/g, ''); }
  // text 裡含有已經定稿的 done（可能前面多一點、大小寫或標點不同），回傳 done 後面的字
  function cutPrefix(done, text) {
    var dn = nrm(done); if (!dn) return text;
    var tn = '', map = [];
    for (var i = 0; i < text.length; i++) { var ch = nrm(text.charAt(i)); if (ch) { tn += ch; map.push(i); } }
    var p = tn.slice(0, dn.length + 40).indexOf(dn);
    if (p < 0) {   // 前面的字被 Chrome 改過：看前面有多少字一樣
      var k = 0; while (k < dn.length && k < tn.length && dn.charAt(k) === tn.charAt(k)) k++;
      if (k < dn.length * 0.8) return text;
      p = 0; dn = dn.slice(0, k);
    }
    var endN = p + dn.length; if (endN >= map.length) return '';
    return text.slice(map[endN]).trim();
  }
  function liveCheck(c) {
    if (!c || !(c.live || '').trim() || !/^(ja|en|zh)$/.test(c.lang) || IS_IOS) return;
    // v85：只有本機辨識需要（它常常一直不給定稿）。Google 雲端辨識自己會分段定稿，
    // 這裡再先切一次反而跟 Chrome 後來的定稿對不上，字會重複或不見（Jason 12/20：日英用本機沒問題，只有用雲端的中文有問題）
    if (!st.rec || !st.rec._local) return;
    var all = joinTx(c.lang, c.base, c.live).trim();
    var size = c.lang === 'en' ? words(all) : all.replace(/\s/g, '').length;
    // v81：模擬（真的模型＋英日中逐字稿）調出來的：英文每多 2 個字、中文每 6 字、日文每 10 字就找一次句號
    if (pcActive() && !pc.busy && size - (c.lcSize || 0) >= ({ en: 2, zh: 6, ja: 10 })[c.lang]) { c.lcSize = size; pcLive(c, all); return; }
    // 上限：模型沒開、或一直沒找到句號（模型開著時多給一點空間）
    var cap = c.lang === 'en' ? 65 : c.lang === 'zh' ? 60 : 150;   // v98：中文 80 → 60 字（約 13 秒）
    if (pcActive()) cap = Math.round(cap * 1.3);
    if (size >= cap && !pc.busy) { if (pcActive()) pcCap(c, all); else commitLive(c, all, all.length, null, [], true); }
  }
  // v98：到字數上限時，模型開著也要補標點再切（Jason 12/20：中文本機一行 18 秒、一百多字都沒標點）。
  // 有句號就切在最後一個句號；沒有就切在最後一個逗號；都沒有才整段切，但仍補上模型找到的標點
  function pcCap(c, all) {
    pc.busy = true;
    pcPunct(all).then(function (res) {
      pc.busy = false;
      if (st.cur !== c) return;
      var lang = c.lang, now = joinTx(lang, c.base, c.live).trim();
      if (now.slice(0, all.length) !== all) now = all;
      var len = function (t) { return lang === 'en' ? words(t) : t.replace(/\s/g, '').length; };
      var ok = function (m) { return m.pos < all.length && len(all.slice(0, m.pos)) >= 4 && len(all.slice(m.pos)) >= 3; };
      var ends = res.ins.filter(function (m) { return pcIsEnd(m) && ok(m); });
      var commas = res.ins.filter(function (m) { return m.mark === ',' && ok(m) && len(all.slice(0, m.pos)) >= 8; });
      var pick = ends.length ? ends[ends.length - 1] : commas.length ? commas[commas.length - 1] : null;
      asrLog('到字數上限（' + len(all) + '），' + (ends.length ? '切在句號' : commas.length ? '沒有句號，切在逗號' : '沒有標點，整段先出'));
      if (!pick) { commitLive(c, now, all.length, res, [], true); return; }
      var cuts = ends.filter(function (m) { return m.pos < pick.pos; }).map(function (m) { return m.pos; });
      commitLive(c, now, pick.pos, res, cuts, !ends.length);
    }, function () { pc.busy = false; commitLive(c, all, all.length, null, [], true); });
  }
  function pcLive(c, all) {
    pc.busy = true;
    pcPunct(all).then(function (res) {
      pc.busy = false;
      if (st.cur !== c) return;
      var lang = c.lang, cuts = [], last = 0;
      res.ins.filter(pcIsEnd).forEach(function (m) {
        if (m.pos >= all.length) return;
        var before = all.slice(last, m.pos).trim(), rest = all.slice(m.pos).trim();
        var ok = lang === 'en' ? words(before) >= 3 && words(rest) >= 2 && !EN_DANGLE.test(before) : before.replace(/\s/g, '').length >= 4 && rest.replace(/\s/g, '').length >= 3;   // v81：句號後面留 2 個字（中日 3 字）就切
        if (ok) { cuts.push(m.pos); last = m.pos; }
      });
      if (!cuts.length) return;
      var upto = cuts[cuts.length - 1], now = joinTx(lang, c.base, c.live).trim();
      if (now.slice(0, upto) !== all.slice(0, upto)) return;   // 前面的字被 Chrome 改了，下次再試
      commitLive(c, now, upto, res, cuts, false);
    }, function () { pc.busy = false; });
  }
  // 把 all[0, upto) 定稿（cuts：句子的切點）；剩下的字留在新的一句
  function commitLive(c, all, upto, res, cuts, long) {
    var lang = c.lang, baseLen = (c.base || '').trim() ? c.base.trim().length + (lang === 'en' ? 1 : 0) : 0;
    if (upto <= baseLen) return;
    var doneLive = all.slice(baseLen, upto).trim();
    if (lang === 'zh') asrLog('Chrome 原文（講到一半先切）：' + doneLive.slice(0, 80));   // v96：本機很少給定稿，原文多半從這裡出去
    st.icut = st.icut ? joinTx(lang, st.icut, doneLive) : doneLive;
    var rest = all.slice(upto).trim(), from = 0;
    if (!cuts.length || cuts[cuts.length - 1] !== upto) cuts = cuts.concat([upto]);
    c.base = ''; c.live = '';
    cuts.forEach(function (p, i) {
      var cur = curSeg(lang);
      cur.base = res ? pcText(all, res, lang, from, p) : all.slice(from, p).trim(); cur.live = ''; cur.pcOut = null;
      if (res) cur.pcd = true;
      if (long && i === cuts.length - 1) cur.long = true;
      updCur(); finalizeCur(); from = p;
    });
    if (rest) { var r = curSeg(lang); r.base = ''; r.live = rest; updCur(); }
  }
  // v72：還沒下載補標點小模型的人，打開網頁時給一個可以關掉的提示（下載過就不再出現）
  // v76：提示在下載時不消失，顯示進度和「先不要關掉網頁」，下載完說一聲再收起來
  function renderPcTip() {
    var t = $('#pcTip'); if (!t || typeof pc === 'undefined' || !pc) return;
    var txt = t.querySelector('span'), dl = $('#pcTipDl'), off = $('#pcTipOff');
    var base = !IS_IOS && SR && asrMode() === 'browser';
    var msg = '', btns = false;
    if (pc.state === 'loading' && pc.dl) msg = '補標點小模型下載中 ' + pc.pct + '%（約 ' + PC_MB + ' MB），下載完之前請先不要關掉網頁。';
    else if (pc.saveFail) msg = '補標點小模型下載好了，但瀏覽器沒有把它存起來，下次打開網頁還要再下載。可能是電腦空間不夠。';
    else if (pc.justDone) msg = '補標點小模型下載完成，之後打開網頁會自動啟用。';
    else if (pc.state === 'error' && pc.dl) { msg = '補標點小模型沒下載成功（' + pc.err + '），可以再試一次。'; btns = true; }
    else if (pc.state === 'off' && !pc.cached && load('pcTipOff', '0') !== '1') { msg = '建議下載「補標點小模型」（約 ' + PC_MB + ' MB，只要下載一次），Chrome 內建聽打的斷句會更準。'; btns = true; }
    t.hidden = !base || !msg;
    if (msg) txt.textContent = msg;
    dl.hidden = off.hidden = !btns;
    dl.textContent = pc.state === 'error' ? '再試一次' : '下載';
  }

  function renderPunct() {
    renderPcTip();
    var dl = $('#punctDl'), m = $('#punctMsg'); if (!dl) return;
    var msg = '';
    if (pc.state === 'loading') msg = pc.cached ? '補標點小模型載入中…' : '補標點小模型下載中 ' + pc.pct + '%（約 ' + PC_MB + ' MB，只要下載一次）';
    else if (pc.state === 'error') msg = '補標點小模型載不起來（' + pc.err + '），先用停頓斷句';
    m.textContent = msg; m.hidden = !msg;
    dl.hidden = IS_IOS || pc.cached || pc.state === 'loading' || pc.state === 'ready' || pc.state === 'checking';
  }

  // v49：Chrome 內建辨識沒有標點：定稿的句子顯示時補上句尾標點（原文不改，斷句規則照舊）
  var EN_Q = /^(what|why|how|where|when|who|whom|which|is|are|am|was|were|do|does|did|can|could|would|should|will|shall|have|has|may|might|isn't|aren't|don't|doesn't|didn't|won't|wouldn't|can't|couldn't|shouldn't|haven't|hasn't)\b/i;
  var EN_TAGQ = /\b(isn't it|aren't they|aren't you|don't you|doesn't it|didn't you|won't you|right|is it|are you|do you|can you)$/i;
  function punctSrc(s) {
    var t = (s.src || '').trim();
    if (!t || !s.final || s.cloud || s.noAsr) return t;
    if (s.lang === 'en') {
      t = t.charAt(0).toUpperCase() + t.slice(1);
      if (/[.?!…,;:]["'”’)\]]?$/.test(t)) return t;
      if (s.long || EN_DANGLE.test(t)) return t;
      return t + (EN_Q.test(t) || EN_TAGQ.test(t) ? '?' : '.');
    }
    if (/[。．？！?!、…，,]$/.test(t)) return t;
    if (s.lang === 'zh' && s.long) return t;
    if (s.lang !== 'zh' && (s.long || JA_TAIL.test(t) || /(き|ず|つつ|ば|たり|だり|けれど|のに|ため|ように|ところ|という|って)$/.test(t))) return t;
    if (s.lang === 'zh') return t + (/(嗎|呢|吧|嘛|是不是|對不對|好不好|要不要|有沒有|什麼|怎麼|為什麼|多少|哪裡|哪個)$/.test(t) ? '？' : '。');
    return t + (/(か|かな|かね|でしょうか)$/.test(t) ? '？' : '。');
  }
  // 中文譯文句尾沒有標點時補上（只補 Chrome 內建翻譯的定稿）
  function punctZh(zh, srcP) {
    zh = (zh || '').trim();
    if (!zh || /[。！？…」』）)!?，,：:；]$/.test(zh)) return zh;
    if (/[?？]$/.test(srcP)) return zh + '？';
    if (/[.!。！]$/.test(srcP)) return zh + '。';
    return zh;
  }
  function touch() { st.lastAct = Date.now(); }
  // 混講時，還不知道這句是什麼語言，先用上一句 Soniox 判斷的語言
  function srcLang() { return st.src === 'mix' ? (sx.lastLang || 'zh') : st.src; }
  function curSeg(lang) {
    if (!st.cur) { st.cur = newSeg(lang || srcLang()); st.cur.base = ''; st.cur.live = ''; }
    return st.cur;
  }
  function updCur() {
    var c = st.cur; if (!c) return;
    var t = joinTx(c.lang, c.base, c.live);
    if (t !== c.src) { c.src = t; c.dirty = true; }
    if (c.lang === 'zh') { c.zh = toTW(t, true); c.dirty = false; }
    if (!c.src && !cl.pendingN) { removeSeg(c); st.cur = null; return; }
    renderSeg(c);
  }
  var lastPiece = { text: '', at: 0 };
  // 一段確定的字：Chrome 的 isFinal、iPhone 停下來時的字、雲端辨識回來的一段
  // meta.cloud：雲端辨識的一段；meta.forced：12 秒硬切的一段（段尾的句號不可信）
  function addPiece(text, lang, meta) {
    meta = meta || {};
    text = (text || '').trim();
    var c = st.cur;
    if (!text || (!meta.sx && text === lastPiece.text && Date.now() - lastPiece.at < 4000)) { // iPhone 有時同一句會送兩次（Soniox 不會，「Yes.」講兩次是真的）
      if (c) { c.live = ''; updCur(); }
      return;
    }
    lastPiece = { text: text, at: Date.now() };
    if (!meta.cloud && !cl.on) {
      var L0 = lang || (c && c.lang) || st.src, dd = stripOverlap(L0, overlapRef(L0), text);
      if (dd !== text) { touch(); if (!dd) { if (c) { c.live = ''; updCur(); } return; } text = dd; }
    }
    // v49：確定的字一到，取代這一句的暫時字（以前先把暫時字一起定稿到上一句，下一句又出現一次，所以每行開頭重複上一行的結尾）
    if (c) c.live = '';
    if (c && lang && c.lang !== lang) { finalizeCur(); c = null; }
    var pv = lastFinal();
    // Soniox 已經判斷上一句講完了，短短的下一句（例如「Yes.」）不接回去
    if (!meta.sx && (!c || (!c.base && !c.live)) && pv && pv.lang === (lang || (c && c.lang) || st.src) &&
        Date.now() - (pv.finAt || 0) < 4000 && unfinished(pv) && tinyTail(pv.lang, text)) {
      pv.src = joinTx(pv.lang, pv.src, text); pv.long = false; pv.finAt = Date.now(); pv.done = false; pv.err = '';
      renderSeg(pv); finalsQ.push(pv); pump();
      if (c) updCur();
      return;
    }
    // 英文沒標點時：新的一段像新句子的開頭，就先把前面定稿（前面最後一個字沒講完就不切）
    if (c && c.lang === 'en' && (!lang || lang === 'en') && c.base && !EN_DANGLE.test(c.base.trim())) {
      var n = words(c.base);
      if (!meta.sx && ((n >= 8 && EN_START.test(text)) || (!meta.cloud && n >= 4 && EN_OPEN.test(text)))) { finalizeCur(); c = null; }
    }
    c = curSeg(lang);
    // 雲端：一段裡面有句號時，切在最後一個句號，後面的字留給下一句
    if (meta.cloud) {
      var cut = lastInnerEnd(c.lang, c.base, text);
      if (cut > 0) {
        c.base = joinTx(c.lang, c.base, text.slice(0, cut).trim()); c.live = '';
        updCur(); finalizeCur();
        text = text.slice(cut).trim();
        c = curSeg(lang);
      }
    }
    // 雲端：上一段結尾是接在沒講完的字後面的假句號（例如「know what.」），接下一段時把這個句號拿掉
    if (meta.cloud && c.base && c.lang === 'en' && /\.$/.test(c.base) && PUNCT_DANGLE.en.test(c.base.trim()) && /^[a-z]/.test(text)) c.base = c.base.replace(/\.$/, '');
    if (!meta.cloud && c.lang === 'en' && c.base) text = lowerJoin(text);
    if (meta.sp) { c.spc = c.spc || {}; c.spc[meta.sp] = (c.spc[meta.sp] || 0) + text.length; }
    c.base = joinTx(c.lang, c.base, text); c.live = '';
    if (!cl.on) touch();
    updCur();
    var endNow = !meta.forced && endsSentence(c.lang, c.base), longNow = !endNow && tooLong(c.lang, c.base);
    // v67：補標點小模型開著時，先讓模型看過再定稿（一段裡可能有好幾句）；模型 1.5 秒內沒回來就照舊定稿
    if ((endNow || longNow) && !meta.cloud && !meta.sx && pcActive() && /^(ja|en|zh)$/.test(c.lang)) {
      c.pcFin = longNow ? 'long' : 'end'; pcCheck(c);
      setTimeout(function () { if (st.cur === c && c.pcFin) { if (c.pcFin === 'long') c.long = true; c.pcFin = ''; finalizeCur(); } }, 1500);
      return;
    }
    if (endNow) finalizeCur();
    else if (longNow) { c.long = true; finalizeCur(); }
    if (!meta.cloud && !meta.sx && st.cur === c) pcCheck(c);
  }
  function setInterim(text) {
    text = (text || '').trim();
    if (!text && !st.cur) return;
    if (text && !cl.on && !sx.on && !sx.closing) {
      var L1 = (st.cur && st.cur.lang) || st.src, d1 = stripOverlap(L1, overlapRef(L1), text);
      if (d1 !== text) { touch(); text = d1; if (!text && !st.cur) return; }
      if (L1 === 'en' && st.cur && st.cur.base) text = lowerJoin(text);
    }
    var c = curSeg();
    if (c.live === text) return;
    c.live = text;
    if (text) touch();
    updCur();
    if (!cl.on && !sx.on && !sx.closing && st.cur === c) liveCheck(c);
  }
  function flushInterim() { if (sx.on || sx.closing) return; if (st.cur && st.cur.live) { if (st.cur.lang === 'zh') asrLog('Chrome 原文（結束時還沒定稿）：' + st.cur.live.slice(0, 80)); addPiece(st.cur.live, st.cur.lang); } }
  function finalizeCur() {
    var c = st.cur; st.cur = null;
    if (!c) return;
    var text = joinTx(c.lang, c.base, c.live).trim();
    if (!text) { removeSeg(c); return; }
    // v67：補標點小模型已經看過這一句（而且之後沒有新字），用補好標點的版本
    if (c.pcOut && c.pcOut.base === c.base && !(c.live || '').trim() && c.pcOut.text) { text = c.pcOut.text; c.pcd = true; }
    c.src = text; c.final = true; c.dirty = false; c.finAt = Date.now(); c.cloud = cl.on || sx.on || sx.closing;
    if (c.spc) { var bs = ''; for (var k in c.spc) if (!bs || c.spc[k] > c.spc[bs]) bs = k; c.sp = bs; }
    if (c.lang === 'zh') { c.zh = toTW(c.cloud ? c.src : punctSrc(c), true); c.zhFor = c.src; c.done = true; c.err = ''; renderSeg(c); save(); pump(); return; }   // 中文不用翻
    renderSeg(c);
    c.eng = sxTr() ? 'soniox' : engine() === 'claude' ? 'claude' : 'chrome';   // v110：記住這句定稿時用哪種翻譯，換語言、換翻譯方式後才不會錯
    finalsQ.push(c);
    if (c.eng === 'soniox') sx.tq.push(c);
    pump();
  }
  setInterval(function () {
    var c = st.cur;
    if (!c || cl.pendingN || sx.closing) return;
    if (!st.running) { flushInterim(); finalizeCur(); return; }
    // v80：Chrome 有時講到一半就不再送字（Jason 12/20 中文幾秒就停）：暫時字 2.5 秒都沒變，先把它定稿
    if (c.live && !cl.on && !sx.on && st.rec && st.rec._local && Date.now() - (st.lastAct || 0) >= 2500 && !(pc && pc.busy)) {
      var all = joinTx(c.lang, c.base, c.live).trim();
      if (all) { asrLog('暫時字 2.5 秒沒變，先定稿：' + all.slice(-12)); commitLive(c, all, all.length, null, [], false); return; }
    }
    if (!c.base || c.live) return;
    if (cl.on && cl.speechMs >= 250) return;   // 雲端：還在講
    if (Date.now() - (st.lastAct || 0) >= holdMs(c)) finalizeCur();
  }, 200);

  // v80/v83：Chrome 內建聽打沒有新結果（可能卡住了）就重開，前面的字已經定稿，不會不見。
  // v83：Jason 12/20 錄影，中文定稿一句後 Chrome 常常約 10 秒不再送字。定稿後 2 秒沒新結果就馬上重開
  //（安靜時重開也沒關係），講到一半沒新結果 4 秒才重開。以前 6 秒＋等 1 秒太慢。
  setInterval(function () {
    var now = Date.now(), gap = now - (st.tickAt || now); st.tickAt = now;
    if (st.running && gap > 1500) { asrLog('網頁被卡住 ' + gap + ' ms'); st.lastResult = now; return; }   // v84：網頁剛被卡住，Chrome 的字可能還在排隊，這次不算沒結果
    var r = st.rec;
    if (!st.running || !r || cl.on || sx.on || r._ended) return;
    // v88：Google 雲端辨識不主動重開。Jason 12/20 聽打紀錄：雲端常要好幾秒才回字，重開反而把正在辨識的話丟掉；
    // 雲端真的停了 Chrome 會自己結束（onend），那時再接上。只有本機辨識會一聲不響卡住，才需要這個看門狗。
    if (!r._local || r._sherpa) return;
    // v84：重開後的新辨識一直沒出字也要重開（Jason 12/20 文字檔：第二句後就完全停了，沒有接回來）
    // v84：v83 的 2 秒太急，Chrome 雲端常要 1～3 秒才回字，重開反而把正在講的話丟掉（Jason：字用跳的）
    // v94：本機模型剛啟動要一段時間才回字（Jason 12/20：cmn-Hant-TW 前三輪都在 8 秒被重開，28 秒的話全丟），出字前等 20 秒
    var wait = !r._gotResult ? 20000 : r._afterFinal ? 5000 : 6000;
    if (Date.now() - Math.max(st.lastResult || 0, st.lastStart || 0) < wait) return;
    st.lastResult = Date.now(); swapRec(r, (wait / 1000) + ' 秒沒有新結果，重開');
  }, 250);

  /* ---------- 存檔（重新整理也不會不見） ---------- */
  var saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      var data = st.segs.filter(function (s) { return s.final; }).slice(-1500).map(function (s) {
        var o = { t: s.t, l: s.lang, s: s.src, z: s.zh || '' }; if (s.sp) o.p = s.sp; return o;
      });
      store('log', data);
    }, 400);
  }
  function restore() {
    var data = [];
    try { data = JSON.parse(load('log', '[]')) || []; } catch (e) {}
    if (!data.length) { showEmpty(); return; }
    data.forEach(function (d) {
      var s = newSeg(d.l); s.t = d.t; s.src = d.s; s.zh = d.z; s.zhFor = d.s; s.final = true; s.done = true; if (d.p) s.sp = String(d.p);
      renderSeg(s);
    });
    scrollEnd();
  }

  /* ---------- 語音辨識 ---------- */
  function checkAsrLocal(lang) {
    if (!SR || typeof SR.available !== 'function') { st.asrLocal[lang] = 'none'; return Promise.resolve(); }
    // v103：現在用簡中（zh-CN）時，每次檢查也看台灣繁中能不能用了，能用就自動換回繁中（Jason：簡中不是第一優先）
    if (lang === 'zh' && recTag('zh') !== 'cmn-Hant-TW' && typeof SR.available === 'function') {
      Promise.resolve(SR.available({ langs: ['cmn-Hant-TW'], processLocally: true })).then(function (a) {
        if (a !== 'available' || recTag('zh') === 'cmn-Hant-TW') return;
        store('zhTag', 'cmn-Hant-TW'); store('zhTry', '0'); asrLog('台灣繁中可以用了，中文本機改用 cmn-Hant-TW');
        if (st.asrLocal.zh === 'available') toast('台灣繁中本機辨識可以用了，下一段開始改用繁中');
        if (st.running && st.src === 'zh' && st.rec && st.rec._local && !st.rec._sherpa) restartRec();
        renderChecks();
      }, function () {});
    }
    if (st.localOff && st.localOff[lang]) return Promise.resolve();
    return Promise.resolve(SR.available({ langs: [recTag(lang)], processLocally: true })).then(function (a) {
      // v70：Chrome 有時對已經下載過的語言也回報「可下載」。這台裝置記得下載過的，就直接再裝一次
      // （已經裝好時 Chrome 不會真的下載，也不用按按鈕）；下載過但失敗的語言不再顯示下載按鈕。
      var mem = asrMem();
      if (mem[lang] === 0 && a !== 'unavailable') a = 'unavailable';   // v79：這台電腦試過不能用（下載失敗或卡住沒出字）
      if (a === 'downloadable' && mem[lang] === 1 && typeof SR.install === 'function') {
        // v78：在背景重新接上，不要擋住開始（Chrome 會故意等幾秒，以前按開始要等 10 秒才出字）
        if (!st.asrInstalling) st.asrInstalling = {};
        if (!st.asrInstalling[lang]) {
          st.asrInstalling[lang] = true;
          Promise.resolve(SR.install({ langs: [recTag(lang)], processLocally: true })).then(function (ok) {
            st.asrInstalling[lang] = false;
            return Promise.resolve(SR.available({ langs: [recTag(lang)], processLocally: true })).then(function (a) {
              var good = ok && a === 'available';   // v90：install 回 true 之後 Chrome 也要說 available 才算
              asrLog('本機辨識重新接上 ' + recTag(lang) + '：install 回 ' + ok + '，Chrome 說 ' + a + (good ? '，下一段開始用本機' : '，先用雲端，可按「下載本機語音辨識」'));
              if (st.asrLocal[lang] === 'failed') return;
              st.asrLocal[lang] = good ? 'available' : 'downloadable';
              if (!good) asrMemSet(lang, null);
              renderChecks();
            });
          }, function (e) { st.asrInstalling[lang] = false; asrLog('本機辨識重新接上' + lang + '失敗：' + (e && e.message || e)); });
        }
        st.asrLocal[lang] = 'downloadable';
        return;
      }
      st.asrLocal[lang] = a;
      if (a === 'available') asrMemSet(lang, 1);
    }).catch(function () { st.asrLocal[lang] = 'none'; });
  }
  // v89：Chrome 本機辨識的中文不一定認得 zh-TW（Jason 12/20：裝好後一開始就 language-not-supported）。
  // 本機用的中文代碼依序試 zh-TW → cmn-Hant-TW → zh-CN（簡體再轉台灣繁體）；雲端一律用 zh-TW
  var ZH_TAGS = ['zh-TW', 'cmn-Hant-TW', 'zh-Hant-TW', 'zh-CN', 'cmn-Hans-CN', 'zh'];   // 本機中文可用的代碼
  function recTag(lang) { if (lang !== 'zh') return LANGS[lang].rec; var t = load('zhTag', 'zh-TW'); return ZH_TAGS.indexOf(t) >= 0 ? t : 'zh-TW'; }
  function asrMem() { try { return JSON.parse(load('asrInst', '{}')) || {}; } catch (e) { return {}; } }
  // v87：清掉 v79–v86 記住的「本機辨識不能用」，改回已安裝，重新打開網頁就再試本機辨識
  (function () { if (load('asrFix87', '')) return; var m = asrMem(), ch = false; Object.keys(m).forEach(function (k) { if (m[k] === 0) { m[k] = 1; ch = true; } }); if (ch) store('asrInst', JSON.stringify(m)); store('asrFix87', '1'); })();
  function asrMemSet(lang, v) { var m = asrMem(); if (v === null) delete m[lang]; else m[lang] = v; store('asrInst', JSON.stringify(m)); }

  // 本機辨識在這頁不能用：這個語言改用 Google 雲端辨識，直到重新整理
  // v82：聽打紀錄（除錯用）：最近 60 件事，設定裡看得到
  var alog = [];
  function asrLog(m) {
    var d = new Date(), t = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
    alog.push(t + ' ' + m); if (alog.length > 60) alog.shift();
    var el = $('#asrLog'); if (el) el.textContent = alog.slice().reverse().join('\n');
  }
  function localFail(lang) { asrLog('本機辨識不能用，改用 Google 雲端（' + lang + '）');   // v87：只在這次打開網頁有效，不再記住（v79 把 Jason 的中文誤判成不能用）
    st.asrLocal[lang] = 'failed'; st.localOff = st.localOff || {}; st.localOff[lang] = true; }
  // v84：重開辨識：先 abort 舊的，等它真的結束（最多 0.8 秒）再開新的。
  // 舊的還沒結束就開新的，Chrome 有時新的收不到音，連續幾次後整個停掉（Jason 12/20：只出兩句就回到「開始」）
  function swapRec(r, why) {
    if (why) asrLog('#' + r._id + ' ' + why);
    if (st.rec === r) st.rec = null;
    r._retry = true;
    var done = false;
    function go() { if (done) return; done = true; if (st.running && !st.rec) startRec(); }
    r._onEnded = go;
    try { r.abort(); } catch (e) {}
    setTimeout(go, 800);
  }
  function startRec() {
    var lang = st.src;
    // v104：中文可以選 Google 雲端辨識（Jason 要跟本機比準度），勾了就不用本機
    if (lang === 'zh' && zhEng() === 'sherpa') { startSherpa(); return; }   // v105：中文用 sherpa-onnx（瀏覽器裡跑的開源模型）
    var r = new SR();
    var local0 = st.asrLocal[lang] === 'available' && !(lang === 'zh' && zhEng() === 'cloud');
    r.lang = local0 ? recTag(lang) : LANGS[lang].rec; st.icut = '';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    var local = local0;
    if (local && 'processLocally' in r) r.processLocally = true;
    r._local = local;
    r._id = (st.recN = (st.recN || 0) + 1); r._n = 0;
    asrLog('#' + r._id + ' 開始 ' + r.lang + (local ? ' 本機' : ' 雲端') + (pcActive() ? '，補標點開' : ''));

    r.onresult = function (e) {
      if (st.rec !== r) return;
      // v87：暫時字要把「所有」還沒定稿的結果接起來，不能只看 resultIndex 後面的。
      // Chrome 雲端中文常有兩段暫時結果，只改第二段時 resultIndex 指在第二段，以前第一段就不見了；
      // 之後重開時第一段沒定稿，整段字就丟掉（Jason 12/20 錄影：下面那行一直被整段換掉）
      var interim = ''; r._fin = r._fin || {};
      for (var i = 0; i < e.results.length; i++) {
        var res = e.results[i], tr = lang === 'en' ? res[0].transcript : normCJK(res[0].transcript);
        if (lang === 'zh') tr = toTW(tr, true);   // v89：中文一律轉台灣繁體（本機可能回簡體）
        if (res.isFinal) {
          if (r._fin[i]) continue;   // 這一段已經定稿處理過
          r._fin[i] = 1;
          if (lang === 'zh') asrLog('#' + r._id + ' Chrome 原文：' + res[0].transcript.slice(0, 80));   // v95：看錯字是 Chrome 給的，還是網頁改的
          if (st.icut) { tr = cutPrefix(st.icut, tr); st.icut = ''; }   // v69：前面已經先定稿的字拿掉
          if (tr) addPiece(tr); else if (st.cur) { st.cur.live = ''; updCur(); }
        }
        else interim += tr;
      }
      if (st.icut) interim = cutPrefix(st.icut, interim);
      setInterim(interim);
      r._afterFinal = !interim;   // v83：這次結果以定稿收尾、沒有暫時字
      st.quickEnds = 0; st.retries = 0; st.hangs = 0; st.mute = 0;
      if (!r._gotResult) asrLog('#' + r._id + ' 第一次出字'); r._n++;
      r._gotResult = true; st.lastResult = Date.now();
    };
    r.onerror = function (e) {
      asrLog('#' + r._id + ' 錯誤 ' + e.error + (st.rec !== r ? '（舊的）' : ''));
      if (st.rec !== r) return;
      var err = e.error;
      if (err === 'no-speech' || err === 'aborted') return;
      if (err === 'service-not-allowed' && r._local) { localFail(lang); return; }
      if (err === 'language-not-supported' && r._local && lang === 'zh') {   // v89：換下一個中文代碼，要再按一次下載
        var nx = ZH_TAGS[ZH_TAGS.indexOf(r.lang) + 1];
        localFail(lang);
        if (nx) { store('zhTag', nx); asrMemSet('zh', null); st.asrLocal.zh = 'downloadable'; delete st.localOff.zh; asrLog('中文本機辨識不認得 ' + r.lang + '，下次試 ' + nx); toast('中文本機辨識要換一種下載，請到「設定與檢查」按「下載本機語音辨識」，現在先用 Google 雲端'); }
        else asrLog('中文本機辨識三種代碼都不行，用 Google 雲端');
        renderChecks(); return;
      } // 本機不行就改用雲端，onend 會重開
      // 剛切換或剛開始時，上一個收音可能還沒放掉麥克風：本機辨識改用 Google 雲端，其他的稍等再試，最多 3 次
      var fresh = Date.now() - Math.max(st.lastStart || 0, st.switchedAt || 0) < 6000;
      if (fresh && (err === 'audio-capture' || err === 'not-allowed' || err === 'service-not-allowed' || err === 'language-not-supported' || err === 'network')) {
        if (r._local) { localFail(lang); return; }
        if ((st.retries = (st.retries || 0) + 1) <= 3) { r._retry = true; return; }
      }
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        stopAll(IS_IOS
          ? '麥克風或語音辨識被擋住了。請重新整理後再按開始，跳出詢問時按「允許」。若沒有詢問，到 iPhone「設定」的 Safari 設定把「麥克風」改成允許，並確認 Siri 或「聽寫」有開啟。'
          : '麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許，再按開始。');
        return;
      }
      if (err === 'audio-capture') { stopAll(IS_IOS ? '拿不到麥克風。請確認沒有其他 App 正在用麥克風（例如通話或錄音）。' : '找不到麥克風。請確認麥克風有接好，Windows 的麥克風權限有開。（audio-capture）'); return; }
      if (err === 'network') { setStatus('語音辨識連不上網路，正在重試…'); return; }
      if (err === 'language-not-supported') { stopAll('這台電腦的 Chrome 不支援' + LANGS[lang].label + '語音辨識。'); return; }
      setStatus('語音辨識出了點問題（' + err + '），正在重試…');
    };
    r.onend = function () {
      r._ended = true;
      if (r._onEnded) setTimeout(r._onEnded, 50);
      asrLog('#' + r._id + ' 結束，共 ' + r._n + ' 次結果' + (st.rec !== r ? '（舊的）' : ''));
      if (st.rec !== r) return;
      flushInterim();
      if (!st.running) return;
      // Chrome 常常自己停掉，這裡自動接上；短時間內一直停就放棄
      if (!r._gotResult && Date.now() - st.lastStart < 1500) st.quickEnds++; else st.quickEnds = 0;
      // 本機辨識一開就停（常見於剛切換過來）：這個語言先改用 Google 雲端辨識
      if (r._local && st.quickEnds >= 2) localFail(lang);
      if (st.quickEnds > 10) { stopAll('語音辨識一直中斷，請檢查網路和麥克風後再按開始。'); return; }
      setTimeout(function () { if (st.running && st.rec === r) startRec(); }, (st.quickEnds || r._retry) ? 500 : 50);
    };

    r.onaudiostart = function () { r._audio = true; asrLog('#' + r._id + ' 開始收音'); };
    // v77：本機辨識聽到聲音卻一直沒出字：20 秒後（v94 從 8 秒改成 20 秒）改用 Google 雲端辨識
    // 雲端辨識不重開（v88），只記在聽打紀錄
    r.onspeechstart = function () {
      asrLog('#' + r._id + ' 聽到聲音');
      if (r._speechT) return;
      r._speechT = setTimeout(function () {
        if (st.rec !== r || !st.running || r._gotResult || r._ended) return;
        if (!r._local) { asrLog('#' + r._id + ' 聽到聲音 20 秒還沒出字（雲端，繼續等）'); return; }   // v88：雲端不重開
        asrLog('#' + r._id + ' 聽到聲音 20 秒沒出字，重開');
        if (r._local) { localFail(lang); toast(LANGS[lang].label + '的本機辨識沒有出字，改用 Google 雲端辨識'); }
        else if ((st.mute = (st.mute || 0) + 1) >= 2) toast('聽得到聲音，但 Chrome 的' + LANGS[lang].label + '語音辨識沒有出字。可以把聲音開大一點，或改用 Soniox 串流辨識。');
        swapRec(r);
      }, 20000);   // v94：8 秒太急
    };
    st.rec = r;
    st.lastStart = Date.now();
    try { r.start(); } catch (e) { /* 已在進行中 */ }
    // 看門狗：4 秒還沒開始收音（剛從雲端切回來時，Chrome 可能卡住不動），就重開一次
    setTimeout(function () {
      if (st.rec !== r || !st.running || r._audio || r._gotResult || r._ended) return;
      st.hangs = (st.hangs || 0) + 1; asrLog('#' + r._id + ' 沒開始收音，重開（第 ' + st.hangs + ' 次）');
      if (st.hangs > 15) { stopAll('內建語音辨識一直沒有開始收音，請按「開始」再試一次。'); return; }
      if (r._local) localFail(lang);   // v79：本機辨識卡住一次就改用 Google 雲端
      setStatus('正在重新接上內建語音辨識…');
      swapRec(r);
    }, r._local ? 3000 : 4000);
    updateStatus();
  }


  /* ---------- v105：sherpa-onnx 中文辨識（開源串流模型，用 WebAssembly 在瀏覽器裡跑，聲音不外傳） ---------- */
  // Jason 12/21：Chrome 本機和 Google 雲端的中文同音字常錯，想試 sherpa-onnx + OpenCC。
  // 程式：vendor/sherpaw（@sherpaw/asr 0.3.0，Apache-2.0，sherpa-onnx 的瀏覽器包裝，asr.wasm 約 14 MB）
  // 模型：k2-fsa 的 streaming zipformer multi-zh-hans（int8，約 72 MB），從 Hugging Face 下載後存在瀏覽器快取 mt-sherpa-v1
  // 模型輸出簡體、沒有標點：簡轉台灣繁體只換字（toTW 第二個參數），標點交給補標點小模型
  var ZH_ENG_NAME = { chrome: 'Chrome 本機', cloud: 'Google 雲端', sherpa: 'sherpa-onnx' };
  function zhEng() { var v = load('zhEng', ''); if (ZH_ENG_NAME[v]) return v; return load('zhCloud', '') === '1' ? 'cloud' : 'chrome'; }
  var SH_BASE = 'https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-multi-zh-hans-2023-12-12/resolve/main/';
  var SH_FILES = [['encoder.onnx', 'encoder-epoch-20-avg-1-chunk-16-left-128.int8.onnx', 70109350],
                  ['decoder.onnx', 'decoder-epoch-20-avg-1-chunk-16-left-128.int8.onnx', 1308688],
                  ['joiner.onnx', 'joiner-epoch-20-avg-1-chunk-16-left-128.int8.onnx', 1033416],
                  ['tokens.txt', 'tokens.txt', 18626]];
  var sh = { state: '', pct: 0, err: '', p: null, mod: null, rec: null };
  // v111：v107 起中文不再用 sherpa-onnx，以前下載的 72 MB 模型刪掉（品質檢查第 8 項）
  try { if (self.caches && caches.delete) caches.delete('mt-sherpa-v1').catch(function () {}); } catch (e) {}
  function shProgress(pct) {
    if (pct === sh.pct) return; sh.pct = pct;
    var e = $('#shState'); if (e) e.textContent = sh.state === 'loading' ? '下載中 ' + pct + '%' : '';
    if (st.running && st.src === 'zh' && st.rec && st.rec._sherpa && !st.rec._go) setStatus('sherpa-onnx 中文模型下載中 ' + pct + '%（只要下載一次）');
    renderChecks();
  }
  function shGet(cache, f, done, total) {
    var url = SH_BASE + f[1];
    return (cache ? cache.match(url) : Promise.resolve(null)).then(function (hit) {
      if (hit) return hit.arrayBuffer().then(function (b) { done.n += f[2]; shProgress(Math.round(done.n * 100 / total)); return new Uint8Array(b); });
      return fetch(url).then(function (res) {
        if (!res.ok) throw new Error('下載 ' + f[1] + ' 失敗（' + res.status + '）');
        var rd = res.body && res.body.getReader ? res.body.getReader() : null;
        var ready = rd ? (function pump(parts, got) {
          return rd.read().then(function (x) {
            if (x.done) return parts;
            parts.push(x.value); got += x.value.length;
            shProgress(Math.min(99, Math.round((done.n + got) * 100 / total)));
            return pump(parts, got);
          });
        })([], 0).then(function (parts) { return new Blob(parts); }) : res.blob();
        return ready.then(function (blob) {
          done.n += f[2];
          if (cache) cache.put(url, new Response(blob)).catch(function () {});
          return blob.arrayBuffer();
        }).then(function (b) { return new Uint8Array(b); });
      });
    });
  }
  function shLoad() {
    if (sh.p) return sh.p;
    sh.state = 'loading'; sh.err = ''; shProgress(0);
    var t0 = Date.now(); asrLog('sherpa-onnx：開始載入');
    var total = SH_FILES.reduce(function (a, f) { return a + f[2]; }, 0), done = { n: 0 };
    sh.p = (self.caches ? caches.open('mt-sherpa-v1').catch(function () { return null; }) : Promise.resolve(null)).then(function (cache) {
      var files = [];
      return SH_FILES.reduce(function (pr, f) {   // 一個一個下載，進度才準
        return pr.then(function () { return shGet(cache, f, done, total).then(function (u8) { files.push([f[0], u8]); }); });
      }, Promise.resolve()).then(function () {
        asrLog('sherpa-onnx：模型檔好了（' + Math.round((Date.now() - t0) / 1000) + ' 秒），啟動中');
        return import('./vendor/sherpaw/index.js');
      }).then(function (lib) {
        return lib.initASRModule().then(function (mod) {
          files.forEach(function (f) { mod.FS_createDataFile('/', f[0], f[1], true, true, true); });
          sh.mod = mod;
          sh.rec = lib.createOnlineRecognizer(mod, { modelConfig: { debug: 0 } });
          sh.state = 'ready'; sh.pct = -1; shProgress(100);   // v106：一定要更新一次，旁邊的「下載中 100%」才會拿掉
          asrLog('sherpa-onnx：可以用了（共 ' + Math.round((Date.now() - t0) / 1000) + ' 秒）');
          renderChecks();
          return sh.rec;
        });
      });
    }).catch(function (e) {
      sh.state = 'error'; sh.err = (e && e.message) || String(e); sh.p = null;
      asrLog('sherpa-onnx：載入失敗 ' + sh.err); renderChecks();
      throw e;
    });
    return sh.p;
  }
  // 做成跟 SpeechRecognition 一樣的樣子（stop／abort／_local），讓重開、停止、看門狗的程式照常運作
  function startSherpa() {
    var r = { _sherpa: true, _local: true, lang: 'sherpa-onnx', _n: 0 };
    r._id = (st.recN = (st.recN || 0) + 1);
    var ms = null, ctx = null, proc = null, stream = null, last = '';
    function end(why) {
      if (r._ended) return; r._ended = true;
      try { if (proc) { proc.onaudioprocess = null; proc.disconnect(); } } catch (e) {}
      try { if (ctx) ctx.close(); } catch (e) {}
      try { if (ms) ms.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      try { if (stream) stream.free(); } catch (e) {}
      asrLog('#' + r._id + ' 結束（' + why + '），共 ' + r._n + ' 次結果');
      if (r._onEnded) setTimeout(r._onEnded, 50);
    }
    r.stop = function () { end('停止'); };
    r.abort = function () { end('重開'); };
    st.rec = r; st.lastStart = Date.now(); st.icut = '';
    asrLog('#' + r._id + ' 開始 sherpa-onnx' + (pcActive() ? '，補標點開' : ''));
    if (sh.state !== 'ready') setStatus('sherpa-onnx 中文模型' + (sh.state === 'loading' ? '下載中 ' + sh.pct + '%' : '準備中') + '（只要下載一次）');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { stopAll('這個瀏覽器不能錄音'); return; }
    Promise.all([shLoad(), navigator.mediaDevices.getUserMedia({ audio: micConstraints() })]).then(function (x) {
      ms = x[1];
      if (r._ended || st.rec !== r || !st.running) { end('已經停了'); return; }
      var rec = x[0], AC = window.AudioContext || window.webkitAudioContext;
      stream = rec.createStream();
      ctx = new AC();
      var src = ctx.createMediaStreamSource(ms);
      proc = ctx.createScriptProcessor(4096, 1, 1);
      var mute = ctx.createGain(); mute.gain.value = 0;
      src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      r._go = true; r._audio = true; asrLog('#' + r._id + ' 開始收音（' + ctx.sampleRate + ' Hz）');
      updateStatus();
      proc.onaudioprocess = function (e) {
        if (r._ended || st.rec !== r) return;
        stream.acceptWaveform(CR, downsample(e.inputBuffer.getChannelData(0), ctx.sampleRate));
        while (rec.isReady(stream)) rec.decode(stream);
        var raw = (rec.getResult(stream).text || '').trim();
        var endp = rec.isEndpoint(stream);
        if (raw !== last) {
          last = raw;
          if (raw) {
            var tw = toTW(normCJK(raw.toLowerCase()), true);
            if (!r._gotResult) asrLog('#' + r._id + ' 第一次出字'); r._gotResult = true; r._n++;
            st.lastResult = Date.now(); st.quickEnds = 0;
            setInterim(st.icut ? cutPrefix(st.icut, tw) : tw);
          }
        }
        if (endp) {
          if (raw) {
            asrLog('#' + r._id + ' sherpa 原文：' + raw.slice(0, 80));
            var fin = toTW(normCJK(raw.toLowerCase()), true);
            if (st.icut) { fin = cutPrefix(st.icut, fin); st.icut = ''; }
            if (fin) addPiece(fin); else if (st.cur) { st.cur.live = ''; updCur(); }
          }
          rec.reset(stream); last = '';
        }
      };
    }).catch(function (e) {
      if (r._ended || st.rec !== r) return;
      var m = (e && e.name === 'NotAllowedError') ? '麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許，再按開始。'
            : 'sherpa-onnx 沒辦法啟動：' + ((e && e.message) || e) + '。可以在「設定與檢查」把中文改回 Chrome 本機或 Google 雲端。';
      end('失敗'); stopAll(m);
    });
  }

  /* ---------- OpenAI 雲端辨識：網頁自己錄音，有停頓就切一段送去轉文字 ---------- */
  var OA_MODEL = 'gpt-transcribe';
  var OA_PRICE = 0.0045;               // 美元／每分鐘聲音（OpenAI 官方價格）
  var CR = 16000;                      // 送出去的取樣率
  var HALLU = /^(ご視聴ありがとうございました|ご視聴ありがとうございます|チャンネル登録(よろしくお願いします|お願いします)?|お疲れ様でした|thank you( so much)? for watching|thanks for watching|subtitles by.*|字幕.*|\.+|…+)[。.!！\s]*$/i;
  // v57：OpenAI 雲端辨識從畫面拿掉（Jason 12/19），以前存的 openai 當 Chrome 內建；iPhone 一律 Soniox
  // v109：Jason 12/21「日文 英文 中文 混講 各自記錄自己的 聽打 和 翻譯 設定值」：存成 mt.asr.ja、mt.engine.en…，還沒存過就用舊的共用值
  function lload(k, d) { var l = (typeof st !== 'undefined' && st && st.src) || 'ja'; return load(k + '.' + l, load(k, d)); }
  function lstore(k, v) { store(k + '.' + ((st && st.src) || 'ja'), v); }
  function asrMode() { if (IS_IOS || !HAS_TR) return 'soniox'; return lload('asr', 'browser') === 'soniox' ? 'soniox' : 'browser'; }
  function oaKey() { return (load('okey', '') || '').trim(); }
  var cl = { on: false, stream: null, ctx: null, node: null, srcNode: null, buf: [], bufLen: 0, speechMs: 0, silenceMs: 0,
             noise: 0.003, q: [], inflight: 0, sentSec: 0, langField: 'languages', lang: 'ja',
             seq: 0, nextApply: 0, results: {}, pendingN: 0 };
  var FRAME_MS = 85;
  var PREROLL_MS = 1500;               // 開始講話前保留的聲音（v46）

  // v50：iPhone 回到 v36 的收音設定（開回音消除、降噪）。v40 為了電腦播的聲音關掉回音消除，
  // 但 iPhone Safari 關掉後收音可能幾乎沒聲音，Jason 12/19 在 iPhone 試一句都沒出現。電腦照舊不開。
  function micConstraints() {
    return IS_IOS ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
                  : { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 };
  }
  function startCloud() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { stopAll('這個瀏覽器不能錄音'); return; }
    var AC = window.AudioContext || window.webkitAudioContext;
    var ctx = (cl.preCtx && cl.preCtx.state !== 'closed') ? cl.preCtx : new AC();
    cl.preCtx = null;
    cl.ctx = ctx; cl.on = true; cl.lang = st.src;
    cl.frames = 0; cl.zeroMs = 0; cl.quietMs = 0; cl.hinted = false;
    if (ctx.state === 'suspended') ctx.resume();
    // 看門狗：3 秒內麥克風沒有聲音進來（拿麥克風卡住、或收到的全是 0），就重新接一次
    setTimeout(function () {
      if (!cl.on || cl.ctx !== ctx) return;
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
      if (!cl.frames) reconnectMic();
    }, 3000);
    navigator.mediaDevices.getUserMedia({ audio: micConstraints() }).then(function (stream) {
      if (!cl.on || cl.ctx !== ctx) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      cl.stream = stream; cl.gumTries = 0;
      var src = ctx.createMediaStreamSource(stream);
      var node = ctx.createScriptProcessor(4096, 1, 1);
      FRAME_MS = 4096 / ctx.sampleRate * 1000;
      node.onaudioprocess = function (e) { onAudio(e.inputBuffer.getChannelData(0), ctx.sampleRate); };
      src.connect(node); node.connect(ctx.destination);   // 要接到輸出才會跑（輸出是靜音）
      cl.srcNode = src; cl.node = node;
      resetClip();
      updateStatus();
    }).catch(function (e) {
      // 上一個收音還沒放掉麥克風：稍等再試，最多 3 次
      var busy = e && (e.name === 'NotReadableError' || e.name === 'AbortError' || e.name === 'TrackStartError');
      if (busy && cl.on && cl.ctx === ctx && (cl.gumTries = (cl.gumTries || 0) + 1) <= 3) {
        cl.preCtx = ctx; cl.on = false;
        setTimeout(function () { if (st.running && !cl.on) startCloud(); }, 500);
        return;
      }
      cl.gumTries = 0; cl.capTries = 0;
      stopAll(e && e.name === 'NotAllowedError'
        ? (IS_IOS ? '麥克風被擋住了。請到 iPhone「設定」的 Safari 設定把「麥克風」改成允許，再重新整理。' : '麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許。')
        : '拿不到麥克風，請確認沒有其他 App 正在用麥克風。（' + ((e && e.name) || '錯誤') + '）');
    });
  }
  // 麥克風沒聲音進來：拆掉重接，最多 3 次，還不行就停下來說明
  function reconnectMic() {
    if ((cl.capTries = (cl.capTries || 0) + 1) > 3) {
      cl.capTries = 0;
      stopAll('麥克風沒有聲音進來。請按「開始」再試一次；還是不行，請重新整理網頁。');
      return;
    }
    if (cl.node) { cl.node.onaudioprocess = null; try { cl.node.disconnect(); cl.srcNode.disconnect(); } catch (e) {} }
    if (cl.stream) cl.stream.getTracks().forEach(function (t) { t.stop(); });
    if (cl.ctx) { try { cl.ctx.close(); } catch (e) {} }
    cl.node = cl.srcNode = cl.stream = cl.ctx = null;
    cl.on = false; resetClip();
    setStatus('正在重新接上麥克風…');
    setTimeout(function () { if (st.running && !cl.on) startCloud(); }, 700);
  }
  function stopCloud() {
    if (!cl.on) return;
    cutClip(true);
    cl.on = false;
    if (cl.node) { cl.node.onaudioprocess = null; try { cl.node.disconnect(); cl.srcNode.disconnect(); } catch (e) {} }
    if (cl.stream) cl.stream.getTracks().forEach(function (t) { t.stop(); });
    if (cl.ctx) { try { cl.ctx.close(); } catch (e) {} }
    cl.node = cl.srcNode = cl.stream = cl.ctx = null;
  }
  function resetClip() { cl.buf = []; cl.bufLen = 0; cl.speechMs = 0; cl.silenceMs = 0; }

  // 把 48 kHz（或其他）降到 16 kHz
  function downsample(x, rate) {
    if (rate === CR) return new Float32Array(x);
    var ratio = rate / CR, n = Math.floor(x.length / ratio), out = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var a = Math.floor(i * ratio), b = Math.min(x.length, Math.floor((i + 1) * ratio)), sum = 0;
      for (var j = a; j < b; j++) sum += x[j];
      out[i] = sum / Math.max(1, b - a);
    }
    return out;
  }
  function onAudio(x, rate) {
    if (!cl.on) return;
    var sum = 0;
    for (var i = 0; i < x.length; i++) sum += x[i] * x[i];
    var rms = Math.sqrt(sum / x.length);
    cl.frames++;
    // 真的麥克風一定有一點雜音；連續 3 秒完全是 0，代表沒接到麥克風
    if (rms < 1e-7) { cl.zeroMs += FRAME_MS; if (cl.zeroMs >= 3000) { cl.zeroMs = 0; reconnectMic(); return; } }
    else { cl.zeroMs = 0; if (cl.frames > 30) cl.capTries = 0; }
    // 背景噪音：跟著最安靜的聲音走（變小很快、變大很慢）。
    // v46：以前背景噪音會被連續講話（例如喇叭播新聞、會議室殘響）慢慢拉高，門檻跟著變高，
    // 小聲一點的字被當成安靜切掉、丟掉，模擬時連續講話只送出約 40% 的字。
    if (rms < cl.noise) cl.noise = cl.noise * 0.85 + rms * 0.15; else cl.noise = cl.noise * 0.9995 + rms * 0.0005;
    // v51：iPhone 開了回音消除後，喇叭傳來的聲音比電腦小很多（Jason 12/19 整句「Strange thing, isn't it?」不見），iPhone 的最低門檻放低
    var speaking = rms > Math.max(IS_IOS ? 0.0008 : 0.003, cl.noise * 2.5);
    var quiet = !speaking && rms < Math.max(IS_IOS ? 0.0005 : 0.002, cl.noise * 1.8);   // 真的安靜；介於中間的當作小聲講話，不算停頓
    cl.buf.push({ d: downsample(x, rate), rms: rms, sp: speaking });
    cl.bufLen += FRAME_MS;
    if (speaking) { cl.speechMs += FRAME_MS; cl.silenceMs = 0; touch(); cl.quietMs = 0; if (cl.hinted) { cl.hinted = false; updateStatus(); } }
    else { cl.silenceMs += quiet ? FRAME_MS : FRAME_MS / 2; cl.quietMs += FRAME_MS; }
    // 15 秒都沒聽到講話聲：在上方提醒，免得以為在聽其實沒收到
    if (cl.quietMs >= 15000 && !cl.hinted) { cl.hinted = true; setStatus('OpenAI 雲端辨識 15 秒都沒聽到講話聲（音量 ' + rms.toFixed(4) + '）。請確認麥克風聽得到對方的聲音。'); }

    if (cl.speechMs < 250) {
      // 還沒開始講：只留最後約 1.5 秒當開頭（v46 以前 0.5 秒），小聲開頭的字才不會被切掉
      while (cl.buf.length > 1 && (cl.buf.length - 1) * FRAME_MS > PREROLL_MS) { cl.buf.shift(); cl.bufLen -= FRAME_MS; }
      if (!speaking) cl.speechMs = Math.max(0, cl.speechMs - FRAME_MS / 2);
      return;
    }
    // 停頓 0.6 秒（英文 0.8 秒）：一段講完。v44：英文在句中停頓 0.6 秒就切，雲端常在切口補假句號；0.8 秒切錯少一半，原文約慢 0.7 秒出現
    if (cl.silenceMs >= (st.src === 'en' ? 800 : 600) && cl.bufLen >= 1000) { cutClip(false); return; }
    if (cl.bufLen >= 12000) cutClip(false, true);                               // 一直講不停：12 秒切一次
  }
  // forced：在最後 3 秒裡最安靜的地方切，後面的聲音留給下一段（不重疊，所以不會重複）
  function cutClip(final, forced) {
    var frames = cl.buf;
    if (!frames.length) return;
    var keep = [];
    if (forced && !final) {
      var look = Math.min(frames.length - 1, Math.round(3000 / FRAME_MS)), best = frames.length - 1;
      for (var i = frames.length - 1; i >= frames.length - look; i--) if (frames[i].rms < frames[best].rms) best = i;
      keep = frames.slice(best + 1); frames = frames.slice(0, best + 1);
    } else if (!final) {
      // 停頓的尾巴只送 0.3 秒；剩下的不丟，留給下一段當開頭（v46：以前直接丟掉，裡面小聲的字就不見了）
      var tail = Math.max(0, Math.round((cl.silenceMs - 300) / FRAME_MS));
      tail = Math.min(tail, Math.round(PREROLL_MS / FRAME_MS));
      if (tail > 0 && tail < frames.length) { keep = frames.slice(frames.length - tail); frames = frames.slice(0, frames.length - tail); }
    }
    var speech = cl.speechMs;
    resetClip();
    keep.forEach(function (f) { cl.buf.push(f); cl.bufLen += FRAME_MS; if (f.sp) cl.speechMs += FRAME_MS; });
    if (speech < 250) return;                                   // 只有雜音，不送
    var n = 0; frames.forEach(function (f) { n += f.d.length; });
    var pcm = new Float32Array(n), o = 0;
    frames.forEach(function (f) { pcm.set(f.d, o); o += f.d.length; });
    if (st.cur && st.cur.lang !== cl.lang && !cl.pendingN) finalizeCur();
    curSeg(cl.lang);
    cl.pendingN++;
    renderSeg(st.cur);
    cl.q.push({ id: cl.seq++, wav: wavBlob(pcm), sec: n / CR, lang: cl.lang, forced: !!(forced && !final) });
    pumpCloud();
  }
  function wavBlob(f) {
    var b = new ArrayBuffer(44 + f.length * 2), v = new DataView(b);
    function w(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
    w(0, 'RIFF'); v.setUint32(4, 36 + f.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, CR, true);
    v.setUint32(28, CR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, f.length * 2, true);
    for (var i = 0; i < f.length; i++) { var x = Math.max(-1, Math.min(1, f[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
    return new Blob([b], { type: 'audio/wav' });
  }
  // 前面幾句的原文當作提示，讓接起來的字比較連貫
  function prevText(lang) {
    var out = st.cur && st.cur.lang === lang ? (st.cur.base || '') : '';
    for (var i = st.segs.length - 1; i >= 0 && out.length < 200; i--) {
      var s = st.segs[i];
      if (s.lang === lang && s.final && !s.noAsr) out = s.src + ' ' + out;
    }
    return out.trim().slice(-200);
  }
  function transcribe(job, key) {
    var fd = new FormData();
    fd.append('file', job.wav, 'clip.wav');
    fd.append('model', OA_MODEL);
    var used = cl.langField;
    if (used === 'languages') fd.append('languages[]', job.lang); else fd.append('language', job.lang);
    var p = prevText(job.lang); if (p) fd.append('prompt', p);
    fd.append('response_format', 'json');
    return fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { 'Authorization': 'Bearer ' + key }, body: fd
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = JSON.parse(t); } catch (e) {}
        if (r.ok) return (j && j.text) || '';
        var msg = (j && j.error && j.error.message) || t || ('HTTP ' + r.status);
        // 如果 OpenAI 不收 languages，就改用舊的 language 再送一次
        if (r.status === 400 && used === 'languages' && /language/i.test(msg)) { cl.langField = 'language'; return transcribe(job, key); }
        var err = new Error(msg); err.status = r.status; err.code = j && j.error && j.error.code; throw err;
      });
    });
  }
  function oaErrText(e) {
    if (e.status === 401) return 'OpenAI 金鑰不對，請到「' + SET + '」更換';
    if (e.status === 429 && /quota|billing/i.test(e.message + ' ' + (e.code || ''))) return 'OpenAI 帳戶額度用完了，請到 OpenAI 網站儲值';
    if (e.status === 429) return 'OpenAI 太忙或送太快，這段沒辨識到';
    if (!e.status) return '連不上 OpenAI，這段沒辨識到';
    return 'OpenAI 有問題（' + e.status + '），這段沒辨識到';
  }
  function pumpCloud() {
    while (cl.inflight < 3 && cl.q.length) runCloud(cl.q.shift());
  }
  function runCloud(job) {
    var key = oaKey();
    if (!key) { cl.results[job.id] = { err: '還沒填 OpenAI 金鑰，這段沒辨識', lang: job.lang }; applyCloud(); return; }
    cl.inflight++;
    transcribe(job, key).then(function (text) {
      cl.sentSec += job.sec;
      text = (text || '').trim();
      if (HALLU.test(text) && job.sec < 8) text = '';
      cl.results[job.id] = { text: text, lang: job.lang, forced: job.forced };
    }).catch(function (e) {
      var m = oaErrText(e);
      cl.results[job.id] = { err: m, lang: job.lang };
      if (e.status === 401 || (e.status === 429 && /額度/.test(m))) stopAll(m);
    }).then(function () { cl.inflight--; applyCloud(); pumpCloud(); updateStatus(); });
  }
  // 雲端辨識的結果照錄音順序接上去（同時送出好幾段，回來的順序可能不一樣）
  function applyCloud() {
    while (Object.prototype.hasOwnProperty.call(cl.results, cl.nextApply)) {
      var r = cl.results[cl.nextApply]; delete cl.results[cl.nextApply];
      cl.nextApply++; cl.pendingN = Math.max(0, cl.pendingN - 1);
      if (r.err) {
        finalizeCur();
        var e = newSeg(r.lang); e.noAsr = true; e.src = '（' + r.err + '）'; e.final = true; e.done = true; e.err = '（沒有翻譯）';
        renderSeg(e);
      } else if (r.text) {
        addPiece(r.text, r.lang, { cloud: true, forced: r.forced });
      }
    }
    updCur();
  }
  function cloudCost() {
    var min = cl.sentSec / 60, usd = min * OA_PRICE;
    return '已送 ' + (min < 10 ? min.toFixed(1) : Math.round(min)) + ' 分鐘聲音，約 ' + money(usd);
  }

  /* ---------- Soniox 串流辨識（v54）：聲音一直送到 Soniox，邊講邊回字（有標點），一句話什麼時候講完由 Soniox 判斷 ---------- */
  var SX_MODEL = 'stt-rt-v6';
  var SX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
  var SX_AUDIO_HR = 0.06;              // 聲音：每百萬 token 2 美元，一小時約 3 萬 token（連著線就算，安靜也算）
  var SX_PER_CHAR = 0.3 * 4 / 1e6;     // 輸出文字：每個字約 0.3 token，每百萬 token 4 美元
  function sxKey() { return (load('skey', '') || '').trim(); }
  var sx = { on: false, closing: false, ws: null, stream: null, ctx: null, node: null, srcNode: null, lang: 'ja',
             fin: '', nf: '', tnf: '', tq: [], lastTrAt: 0, sec: 0, chars: 0, tries: 0, pend: [], auth: 'proto', quietMs: 0, hinted: false, doneT: null };
  // v62：譯文的字（sx.trChars）另外算，費用列的「翻譯」才不會一直是 0（以前譯文也算進 sx.chars，全部記在辨識）
  function sxAsrUsd() { return sx.sec / 3600 * SX_AUDIO_HR + sx.chars * SX_PER_CHAR; }
  function sxTrUsd() { return (sx.trChars || 0) * SX_PER_CHAR; }
  function sxCost() {
    var min = sx.sec / 60, usd = sxAsrUsd();
    return '已連線 ' + (min < 10 ? min.toFixed(1) : Math.round(min)) + ' 分鐘，約 ' + money(usd);
  }
  function sxUsd() { return sxAsrUsd() + sxTrUsd(); }
  function startSoniox() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { stopAll('這個瀏覽器不能錄音'); return; }
    if (!window.WebSocket) { stopAll('這個瀏覽器不能用 Soniox 串流辨識'); return; }
    if (sx.closing) sxDone();
    var AC = window.AudioContext || window.webkitAudioContext;
    var ctx = (cl.preCtx && cl.preCtx.state !== 'closed') ? cl.preCtx : new AC();
    cl.preCtx = null;
    sx.ctx = ctx; sx.on = true; sx.lang = st.src; sx.fin = ''; sx.nf = ''; sx.pend = []; sx.tries = 0; sx.spRuns = []; sx.lnRuns = []; sx.lastLang = '';
    sx.quietMs = 0; sx.hinted = false; sx.frames = 0;
    if (ctx.state === 'suspended') ctx.resume();
    sxConnect();
    navigator.mediaDevices.getUserMedia({ audio: micConstraints() }).then(function (stream) {
      if (!sx.on || sx.ctx !== ctx) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      sx.stream = stream; sx.gumTries = 0;
      var src = ctx.createMediaStreamSource(stream);
      var node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = function (e) { sxAudio(e.inputBuffer.getChannelData(0), ctx.sampleRate); };
      src.connect(node); node.connect(ctx.destination);   // 要接到輸出才會跑（輸出是靜音）
      sx.srcNode = src; sx.node = node;
      updateStatus();
    }).catch(function (e) {
      var busy = e && (e.name === 'NotReadableError' || e.name === 'AbortError' || e.name === 'TrackStartError');
      if (busy && sx.on && sx.ctx === ctx && (sx.gumTries = (sx.gumTries || 0) + 1) <= 3) {
        sxStopMic(); sxCloseWs();
        cl.preCtx = ctx; sx.on = false;
        setTimeout(function () { if (st.running && !sx.on) startSoniox(); }, 500);
        return;
      }
      sx.gumTries = 0;
      stopAll(e && e.name === 'NotAllowedError'
        ? (IS_IOS ? '麥克風被擋住了。請到 iPhone「設定」的 Safari 設定把「麥克風」改成允許，再重新整理。' : '麥克風被擋住了。請點網址列左邊的圖示，把「麥克風」改成允許。')
        : '拿不到麥克風，請確認沒有其他 App 正在用麥克風。（' + ((e && e.name) || '錯誤') + '）');
    });
  }
  function sxConfig(lang, key) {
    var cfg = { model: SX_MODEL, audio_format: 'pcm_s16le', sample_rate: CR, num_channels: 1,
                language_hints: lang === 'mix' ? ['zh', 'ja', 'en'] : [lang], enable_endpoint_detection: true };
    if (lang === 'mix') cfg.enable_language_identification = true;
    // v60：分出說話者（每個字標第幾位），給會後摘要用；Soniox 不接受時改成不分（sx.noDiar）
    if (!sx.noDiar) cfg.enable_speaker_diarization = true;
    if (sx.auth === 'msg') cfg.api_key = key;   // 舊的做法：金鑰放在第一個訊息（2027/1/15 以後 Soniox 不收）
    var terms = gloss.map(function (g) { return g.from; }).filter(function (t, i, a) { return t && a.indexOf(t) === i; }).slice(0, 100);
    if (terms.length) cfg.context = { terms: terms };
    if (sxTr()) {
      cfg.translation = { type: 'one_way', target_language: 'zh' };
      var tt = gloss.filter(function (g) { return g.from && g.to; }).slice(0, 100).map(function (g) { return { source: g.from, target: g.to }; });
      if (tt.length) { cfg.context = cfg.context || {}; cfg.context.translation_terms = tt; }
    }
    return cfg;
  }
  function sxConnect() {
    var key = sxKey(), lang = sx.lang, ws;
    try { ws = sx.auth === 'msg' ? new WebSocket(SX_URL) : new WebSocket(SX_URL, ['soniox-api-key', key]); }
    catch (e) { if (sx.auth !== 'msg') { sx.auth = 'msg'; sxConnect(); return; } stopAll('連不上 Soniox'); return; }
    ws.binaryType = 'arraybuffer';
    sx.ws = ws; ws._lang = lang;
    ws.onopen = function () {
      if (sx.ws !== ws) return;
      ws._open = true;
      ws.send(JSON.stringify(sxConfig(lang, key)));
      ws._ready = true;
      sx.pend.forEach(function (b) { ws.send(b); sx.sec += b.byteLength / 2 / CR; }); sx.pend = [];   // v111：斷線時暫存的聲音也算進費用（品質檢查第 7 項）
      updateStatus();
    };
    ws.onmessage = function (ev) {
      if (sx.ws !== ws || typeof ev.data !== 'string') return;
      var j = null; try { j = JSON.parse(ev.data); } catch (e) { return; }
      if (j.error_code) { sxError(j, ws); return; }
      sxTokens(j.tokens || []);
      if (j.finished) { sxFlush(true, true); if (sx.closing) sxDone(); }
    };
    ws.onclose = function () {
      if (sx.ws !== ws) return;
      sx.ws = null;
      if (sx.closing) { sxDone(); return; }
      if (!sx.on || !st.running || ws._fatal) return;
      // 還沒連上就斷：可能是這個瀏覽器不收「金鑰放在 protocols」的做法，改用舊做法再試一次
      if (!ws._open && sx.auth !== 'msg') { sx.auth = 'msg'; sxConnect(); return; }
      sxRetry('Soniox 斷線了');
    };
  }
  // 斷線或出錯：已經聽到的字先定稿，再重新連（最多連續 3 次）
  function sxRetry(why) {
    sxFlush(true, true);
    if ((sx.tries = (sx.tries || 0) + 1) > 3) { stopAll(why + '，重試 3 次都連不上。請檢查網路後再按開始。'); return; }
    setStatus(why + '，正在重新連線…');
    setTimeout(function () { if (sx.on && st.running && !sx.ws) sxConnect(); }, 700 * sx.tries);
  }
  function sxError(j, ws) {
    var c = j.error_code, m;
    if (c === 400 && /no audio/i.test(j.error_message || '')) { ws._fatal = true; sx.ws = null; try { ws.close(); } catch (e) {} if (sx.closing) sxDone(); else if (sx.on && st.running) sxRetry('Soniox 沒收到聲音'); return; }   // 剛開始就按停止
    if (c === 400 && !sx.noDiar && /diari[sz]|speaker/i.test(j.error_message || '')) { sx.noDiar = true; ws._fatal = true; sx.ws = null; try { ws.close(); } catch (e) {} if (sx.on && st.running) sxRetry('Soniox 這個設定不能分說話者，改成不分'); return; }
    if (c === 401 || c === 403) m = 'Soniox 金鑰不對或沒有即時辨識的權限，請到「' + SET + '」更換';
    else if (c === 402) m = 'Soniox 帳戶額度或預算用完了，請到 Soniox Console 儲值';
    else if (c === 429) m = 'Soniox 同時連線太多或送太快（429）';
    else if (c === 400) m = 'Soniox 不接受這個設定（' + (j.error_message || '400') + '）';
    if (m) { ws._fatal = true; sx.ws = null; try { ws.close(); } catch (e) {} stopAll(m); return; }
    // 408 太久沒聲音、413 一次連線到上限、500／503：重新連
    ws._fatal = true; sx.ws = null; try { ws.close(); } catch (e) {}
    if (sx.on && st.running) sxRetry('Soniox ' + (c === 413 ? '一次連線的時間到了' : '出了點問題（' + c + '）'));
  }
  // 說話者：sx.fin 裡每一段字是誰講的（[字數, 說話者]），切出去時取講最多的那位
  function spPush(n, sp) {
    if (!n) return; sx.spRuns = sx.spRuns || [];
    var last = sx.spRuns[sx.spRuns.length - 1], v = sp == null ? '' : String(sp);
    if (last && last[1] === v) last[0] += n; else sx.spRuns.push([n, v]);
  }
  function spTake(n) {
    var cnt = {}, best = '', runs = sx.spRuns || [];
    while (n > 0 && runs.length) {
      var r = runs[0], k = Math.min(n, r[0]);
      if (r[1]) cnt[r[1]] = (cnt[r[1]] || 0) + k;
      r[0] -= k; n -= k; if (!r[0]) runs.shift();
    }
    for (var key in cnt) if (!best || cnt[key] > cnt[best]) best = key;
    return best;
  }
  // 混講：每段字是什麼語言（Soniox 的 language），切出去時取最多的；日文、中文以外的都照英文的規則（用空格接）
  function normLang(l) { l = String(l || '').toLowerCase(); return /^(zh|yue|cmn)/.test(l) ? 'zh' : l === 'ja' ? 'ja' : l ? 'en' : ''; }
  function lnPush(n, l) {
    if (sx.lang !== 'mix' || !n) return; sx.lnRuns = sx.lnRuns || [];
    var v = normLang(l), last = sx.lnRuns[sx.lnRuns.length - 1];
    if (last && last[1] === v) last[0] += n; else sx.lnRuns.push([n, v]);
  }
  function lnTake(n) {
    if (sx.lang !== 'mix') return sx.lang;
    var cnt = {}, best = '', runs = sx.lnRuns || [];
    while (n > 0 && runs.length) {
      var r = runs[0], k = Math.min(n, r[0]);
      if (r[1]) cnt[r[1]] = (cnt[r[1]] || 0) + k;
      r[0] -= k; n -= k; if (!r[0]) runs.shift();
    }
    for (var key in cnt) if (!best || cnt[key] > cnt[best]) best = key;
    best = best || sx.lastLang || 'zh'; sx.lastLang = best;
    return best;
  }
  function lnPeek() {
    if (sx.lang !== 'mix') return sx.lang;
    var r = (sx.lnRuns || []).filter(function (x) { return x[1]; })[0];
    return r ? r[1] : (sx.lastLang || 'zh');
  }
  function sxTokens(tokens) {
    if (!tokens.length) return;
    var nf = '', end = false, trFin = '', tnf = '';
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i], x = t.text || '';
      if (x === '<end>') { if (t.is_final) end = true; continue; }
      if (x === '<fin>') continue;
      if (t.translation_status === 'translation') {   // Soniox 串流翻譯的譯文
        if (t.source_language && normLang(t.source_language) === 'zh') { if (t.is_final) sx.trChars = (sx.trChars || 0) + x.length; continue; }   // 混講：中文不用翻（萬一送回來也不放）
        if (t.is_final) { trFin += x; sx.trChars = (sx.trChars || 0) + x.length; } else tnf += x;
        continue;
      }
      if (t.is_final) { sx.fin += x; sx.chars += x.length; spPush(x.length, t.speaker); lnPush(x.length, t.language); } else nf += x;
    }
    sx.nf = nf; sx.tries = 0;
    if (nf || sx.fin || end) touch();
    sxFlush(end, false);
    if (sxTr()) { sx.tnf = tnf; if (trFin || tnf) sx.lastTrAt = Date.now(); if (trFin) sxAddTr(trFin); sxShowTr(); }
  }
  /* Soniox 串流翻譯：譯文跟原文不是一句對一句送回來，照順序分給還沒翻好的句子。
     已定稿的句子遇到中文句號就換下一句；沒有句號時，譯文停 1.5 秒沒再來就算這句翻完。 */
  function sxTr() { return engine() === 'soniox' && st.src !== 'zh'; }
  var ZH_END = /[。？！?!]+[」』）)]?/;
  function sxTarget() {
    while (sx.tq.length && (sx.tq[0].done || !sx.tq[0].src)) sx.tq.shift();
    var lf = lastFinal();
    return sx.tq[0] || (st.cur && st.cur.src && st.cur.lang !== 'zh' ? st.cur : null) || (lf && lf.lang !== 'zh' ? lf : null);
  }
  function sxAddTr(text) {
    var guard = 0;
    while (text && guard++ < 50) {
      var t = sxTarget(); if (!t) return;
      var m = t.final ? ZH_END.exec(text) : null;
      if (m) { t.zhAcc = (t.zhAcc || '') + text.slice(0, m.index + m[0].length); text = text.slice(m.index + m[0].length); sxCloseTr(t); }
      else { t.zhAcc = (t.zhAcc || '') + text; text = ''; if (t.done) sxCloseTr(t); }
    }
  }
  function sxZh(t) { return applyGloss(toTW((t || '').trim())); }
  function sxCloseTr(t) {
    t.zh = sxZh(t.zhAcc); t.zhFor = t.src; t.done = true; t.err = t.zh ? '' : '（Soniox 沒有單獨翻這句）'; t.zhAt = Date.now();
    var i = sx.tq.indexOf(t); if (i >= 0) sx.tq.splice(i, 1);
    renderSeg(t); save();
  }
  function sxShowTr() {
    var t = sxTarget(); if (!t || t.done) return;
    var z = sxZh((t.zhAcc || '') + sx.tnf);
    if (z && z !== t.zh) { t.zh = z; renderSeg(t); }
  }
  // 停止或換模式時：還沒翻好的句子，有譯文就收下，沒有就標示
  function sxTrFlushAll() {
    sx.tq.slice().forEach(function (t) { if (!t.done) { if (sx.tnf && t === sx.tq[0]) t.zhAcc = (t.zhAcc || '') + sx.tnf; sxCloseTr(t); } });
    sx.tq = []; sx.tnf = '';
  }
  setInterval(function () {
    if (!sx.tq.length) return;
    var t = sxTarget(); if (!t || !t.final) return;
    var idle = Date.now() - (sx.lastTrAt || 0);
    if (t.zhAcc && !sx.tnf && idle > 1500) sxCloseTr(t);
    else if (!t.zhAcc && sx.tq.length >= 2 && Date.now() - (t.finAt || 0) > 6000) sxCloseTr(t);   // 這句一直沒有譯文，後面的句子已經在等
  }, 300);
  // end：Soniox 說這句講完了，全部定稿。沒講完時，裡面已經確定、有句尾標點的部分先送出去翻
  function sxFlush(end, withNf) {
    var lang = lnPeek();
    if (end) {
      var all = (sx.fin + (withNf ? sx.nf : '')).trim(), sp0 = spTake(sx.fin.length), ln0 = lnTake(sx.fin.length);
      sx.fin = ''; if (withNf) sx.nf = '';
      if (all) addPiece(all, ln0, { cloud: true, sx: true, sp: sp0 });
      if (st.cur && (st.cur.base || '').trim()) { st.cur.live = ''; finalizeCur(); }
    } else {
      var cut = lastInnerEnd(lang, (st.cur && st.cur.base) || '', sx.fin);
      if (cut > 0) { var head = sx.fin.slice(0, cut).trim(), sp1 = spTake(cut), ln1 = lnTake(cut); sx.fin = sx.fin.slice(cut); if (head) addPiece(head, ln1, { cloud: true, sx: true, sp: sp1 }); }
      else if (tooLong(lang, sx.fin.trim())) { var whole = sx.fin.trim(), sp2 = spTake(sx.fin.length), ln2 = lnTake(sx.fin.length); sx.fin = ''; addPiece(whole, ln2, { cloud: true, sx: true, sp: sp2 }); }   // 一直講沒有句號：太長就先切
    }
    setInterim((sx.fin + sx.nf).trim());
  }
  function sxAudio(x, rate) {
    if (!sx.on) return;
    var sum = 0;
    for (var i = 0; i < x.length; i++) sum += x[i] * x[i];
    var rms = Math.sqrt(sum / x.length), ms = x.length / rate * 1000;
    sx.frames++;
    // 15 秒都沒聽到講話聲：在上方提醒
    if (rms > (IS_IOS ? 0.0008 : 0.003)) { sx.quietMs = 0; if (sx.hinted) { sx.hinted = false; updateStatus(); } }
    else if ((sx.quietMs += ms) >= 15000 && !sx.hinted) { sx.hinted = true; setStatus('Soniox 串流辨識 15 秒都沒聽到講話聲（音量 ' + rms.toFixed(4) + '）。請確認麥克風聽得到對方的聲音。'); }
    var d = downsample(x, rate), b = new ArrayBuffer(d.length * 2), v = new DataView(b);
    for (var k = 0; k < d.length; k++) { var y = Math.max(-1, Math.min(1, d[k])); v.setInt16(k * 2, y < 0 ? y * 0x8000 : y * 0x7fff, true); }
    var ws = sx.ws;
    if (ws && ws._ready && ws.readyState === 1) { ws.send(b); sx.sec += d.length / CR; }
    else { sx.pend.push(b); if (sx.pend.length > 120) sx.pend.shift(); }   // 連線中：先存著（最多約 10 秒）
  }
  // v62：講話途中每 2 秒更新上方的費用（以前只在開始、停止時更新）；斷線重連、沒聽到聲音的提示不蓋掉
  setInterval(function () { if (sx.on && st.running && !sx.hinted && sx.ws && sx.ws._ready) updateStatus(); }, 2000);
  function sxStopMic() {
    if (sx.node) { sx.node.onaudioprocess = null; try { sx.node.disconnect(); sx.srcNode.disconnect(); } catch (e) {} }
    if (sx.stream) sx.stream.getTracks().forEach(function (t) { t.stop(); });
    if (sx.ctx) { try { sx.ctx.close(); } catch (e) {} }
    sx.node = sx.srcNode = sx.stream = sx.ctx = null;
  }
  function sxCloseWs() { var ws = sx.ws; sx.ws = null; if (ws) { ws._fatal = true; try { ws.close(); } catch (e) {} } }
  // 停止：告訴 Soniox 聲音送完了，等它把最後幾個字定稿（最多 3 秒）
  function stopSoniox() {
    if (!sx.on) return;
    sx.on = false;
    sxStopMic();
    var ws = sx.ws;
    if (ws && ws._ready && ws.readyState === 1) {
      sx.closing = true;
      try { ws.send(''); } catch (e) { sxDone(); return; }
      sx.doneT = setTimeout(sxDone, 3000);
    } else { sxCloseWs(); sxFlush(true, true); }
  }
  function sxDone() {
    clearTimeout(sx.doneT); sx.doneT = null;
    sx.closing = false;
    sxFlush(true, true);
    sxCloseWs();
    if (sx.tq.length) sxTrFlushAll();
    updateStatus();
  }
  // 換語言：把聽到的字定稿，用新語言重新連（麥克風不關）
  function sxSwitchLang() {
    sxFlush(true, true);
    var ws = sx.ws; sx.ws = null;
    if (ws) { ws._fatal = true; try { if (ws.readyState === 1) ws.send(''); ws.close(); } catch (e) {} }
    sx.lang = st.src; sx.tries = 0; sx.lnRuns = [];
    sxConnect();
  }

  function startAll() {
    var mode = asrMode(), cloudMode = mode === 'openai';
    if (cloudMode && !oaKey()) { askOKey('要用 OpenAI 雲端辨識，請先貼上你自己的 OpenAI API 金鑰'); return; }
    if (mode === 'soniox' && !sxKey()) { askSKey('要用 Soniox 串流辨識，請先貼上你自己的 Soniox API 金鑰'); return; }
    if (mode === 'browser' && !SR) { toast('這個瀏覽器沒有內建語音辨識，請用電腦版 Chrome，或在「設定與檢查」改用 Soniox 串流辨識'); return; }
    st.running = true; st.stopMsg = '';
    st.quickEnds = 0; st.retries = 0; st.hangs = 0;
    $('#mic').classList.add('on'); $('#mic').textContent = '⏹ 停止';
    clearEmpty();
    if (engine() === 'chrome') { if (st.src === 'mix') { getTranslator('ja'); getTranslator('en'); } else if (st.src !== 'zh') getTranslator(st.src); }
    else if (engine() === 'soniox') {}
    else { loadSDK().catch(function () {}); if (!claudeKey()) askKey('還沒填金鑰，先記下原文；貼上你自己的金鑰後就會開始翻'); }
    if (mode === 'soniox') startSoniox();
    else if (cloudMode) startCloud();
    else startRecSoon();
    keepAwake();
  }
  function stopAll(msg) {
    asrLog('停止' + (msg ? '：' + msg : ''));
    st.running = false;
    var r = st.rec; st.rec = null;
    stopSoniox();
    flushInterim();
    if (r) { try { r.stop(); } catch (e) {} }
    stopCloud();
    if (!cl.pendingN && !sx.closing) finalizeCur();
    $('#mic').classList.remove('on'); $('#mic').textContent = '🎤 開始';
    if (st.wake) { try { st.wake.release(); } catch (e) {} st.wake = null; }
    st.stopMsg = msg || '';
    if (msg) { setStatus(msg); toast(msg); } else updateStatus();
  }
  function restartRec() {
    if (sx.on) { sxSwitchLang(); return; }
    if (cl.on) { cutClip(true); cl.lang = st.src; return; }
    var r = st.rec; st.rec = null;
    flushInterim(); finalizeCur();
    // v111：等舊的辨識真的結束（最多 0.8 秒）再開新的，跟 swapRec 一樣（品質檢查第 4 項：換日文、英文時 Chrome 有時收不到音）
    if (!r || r._ended) { startRecSoon(); return; }
    var done = false;
    var go = function () { if (done) return; done = true; if (st.running && !st.rec) startRecSoon(); };
    r._onEnded = go;
    try { r.abort(); } catch (e) {}
    setTimeout(go, 800);
  }

  // v78：已經知道這個語言能不能本機辨識就馬上開始；還不知道最多等 0.8 秒，不然先用 Google 雲端
  function startRecSoon() {
    var lang = st.src, go = false;
    var fire = function () { if (go) return; go = true; if (st.running && !st.rec) startRec(); };
    if (st.asrLocal[lang] !== undefined && st.asrLocal[lang] !== 'downloading') { fire(); checkAsrLocal(lang); return; }
    checkAsrLocal(lang).then(fire); setTimeout(fire, 800);
  }
  function keepAwake() {
    if (!navigator.wakeLock || st.wake) return;
    navigator.wakeLock.request('screen').then(function (w) { st.wake = w; w.addEventListener('release', function () { st.wake = null; }); }).catch(function () {});
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && st.running) keepAwake(); });

  /* ---------- 狀態顯示 ---------- */
  function trLabel(lang) {
    var s = st.trState[lang];
    if (!HAS_TR) return ['bad', '這台裝置沒有（手機、平板請用 Claude 雲端翻譯）'];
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
    if (lang === 'zh' && zhEng() === 'cloud') return ['mid', 'Google 雲端（你選的，聲音會送到 Google）'];
    if (lang === 'zh' && zhEng() === 'sherpa') return sh.state === 'ready' ? ['ok', 'sherpa-onnx（在瀏覽器裡跑，聲音不外傳）'] : sh.state === 'error' ? ['bad', 'sherpa-onnx 載入失敗：' + sh.err] : ['mid', 'sherpa-onnx 模型' + (sh.state === 'loading' ? '下載中 ' + sh.pct + '%' : '還沒下載')];
    if (a === 'available') return ['ok', '本機辨識（聲音不外傳）'];
    if (a === 'downloadable') return ['mid', 'Google 雲端（可試著下載本機辨識）'];
    if (a === 'downloading') { if (lang === 'zh' && st.zhDl) return ['mid', '本機辨識下載中（' + (st.zhDl.t === 'zh-CN' ? '簡體' : '台灣繁體') + '，已等 ' + Math.round((Date.now() - st.zhDl.at) / 1000) + ' 秒；Chrome 不給進度，最多約 30 秒）']; return ['mid', 'Google 雲端（本機辨識準備中）']; }
    if (a === 'unavailable' && !IS_IOS) return ['mid', 'Google 雲端（這台電腦的本機辨識不能用）'];
    if (a === 'failed') return ['mid', 'Google 雲端（本機辨識這次不能用，重新整理後再試）'];
    if (IS_IOS) return ['ok', 'iPhone 內建語音辨識，需要網路；停頓時會自己停，網頁會自動接上'];
    return ['mid', 'Chrome 內建，透過 Google 雲端辨識（需要網路）'];
  }
  function renderChecks() {
    renderPcTip();
    var html = '';
    var NOW = '（現在用這個）';
    function sub(cls, text) { return li(cls + ' sub', text); }
    function worst(a, b) { return a === 'bad' || b === 'bad' ? 'bad' : a === 'mid' || b === 'mid' ? 'mid' : 'ok'; }
    // 聽打
    if (IS_IOS) {
      html += '<li class="grp">聽打</li>' + li(sxKey() ? 'ok' : 'mid', 'Soniox 串流辨識：' + (sxKey() ? '已填金鑰' : '還沒填金鑰'));
      html += '<li class="grp">翻譯</li>' + li(sxKey() ? 'ok' : 'mid', 'Soniox 串流翻譯：' + (sxKey() ? '可以用' : '還沒填 Soniox 金鑰') + (engine() === 'soniox' ? NOW : ''));
      html += li(claudeKey() ? 'ok' : 'mid', 'Claude 雲端翻譯（日文、英文）：' + (claudeKey() ? '已填金鑰，用 ' + MODELS[claudeModel()].replace(/（.*/, '') : '還沒填 Claude 金鑰') + (engine() === 'claude' ? NOW : ''));
      html += '<li class="grp">會後摘要</li>' + li(claudeKey() ? 'ok' : 'mid', 'Claude：' + (claudeKey() ? '已填金鑰，用 ' + MODELS[claudeModel()].replace(/（.*/, '') : '還沒填金鑰'));
      $('#checks').innerHTML = html; return;
    }
    html += '<li class="grp">聽打</li>';
    html += li(SR ? 'ok' : 'bad', (IS_IOS ? 'iPhone' : 'Chrome') + ' 內建語音辨識：' + (SR ? '支援' : '不支援，請改用電腦版 Chrome') + (SR && asrMode() === 'browser' ? NOW : ''));
    if (SR) ['ja', 'en'].forEach(function (l) {   // v107：中文只用 Soniox
      var a = asrLabel(l); a = [a[0], a[1] + '；不分說話者'];   // v68：Chrome 內建三種語言都不分說話者
      html += sub(a[0], LANGS[l].label + '：' + a[1].replace(/^(Chrome|iPhone) 內建(語音辨識)?，?/, ''));
    });
    if (SR) html += sub(pc.state === 'error' ? 'bad' : pcActive() ? 'ok' : 'mid', '補標點小模型：' + (pc.state === 'ready' ? '已開啟' + pcSize() : pc.state === 'loading' ? (pc.cached ? '載入中' : '下載中 ' + pc.pct + '%') : pc.state === 'error' ? '載不起來，用停頓斷句' : pc.state === 'checking' ? '檢查中' : '還沒下載（按下面的「下載補標點小模型」）'));
    html += li(sxKey() ? 'ok' : 'mid', 'Soniox 串流辨識：' + (sxKey() ? '已填金鑰' : '還沒填金鑰') + (asrMode() === 'soniox' ? NOW : ''));
    // 翻譯
    html += '<li class="grp">翻譯</li>';
    var tj = trLabel('ja'), te = trLabel('en');
    if (!HAS_TR) html += li('bad', 'Chrome 內建翻譯：' + tj[1]);
    else {
      html += li(worst(tj[0], te[0]), 'Chrome 內建翻譯' + (engine() === 'chrome' ? NOW : ''));
      html += sub(tj[0], '日文 → 中文：' + tj[1]);
      html += sub(te[0], '英文 → 中文：' + te[1]);
    }
    html += li(claudeKey() ? 'ok' : 'mid', 'Claude 雲端翻譯（日文、英文）：' + (claudeKey() ? '已填金鑰，用 ' + MODELS[claudeModel()].replace(/（.*/, '') : '還沒填 Claude 金鑰') + (engine() === 'claude' ? NOW : ''));
    html += li(sxKey() && asrMode() === 'soniox' ? 'ok' : 'mid', 'Soniox 串流翻譯：' + (asrMode() === 'soniox' ? (sxKey() ? '可以用' : '還沒填 Soniox 金鑰') : '要配 Soniox 串流辨識') + (engine() === 'soniox' ? NOW : ''));
    html += '<li class="grp">會後摘要</li>' + li(claudeKey() ? 'ok' : 'mid', 'Claude：' + (claudeKey() ? '已填金鑰，用 ' + MODELS[claudeModel()].replace(/（.*/, '') : '還沒填金鑰'));
    $('#checks').innerHTML = html;
    var need = HAS_TR && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable' || st.trState.ja === 'error' || st.trState.en === 'error');
    $('#prepTr').hidden = !HAS_TR;
    $('#prepTr').disabled = !need;
    $('#prepTr').textContent = need ? '下載翻譯模型（日、英）' : '翻譯模型已處理';
    // v90：按鈕一直留著（Jason：Chrome 說還要下載，網頁卻把按鈕藏起來了）
    var asrNeed = SR && typeof SR.install === 'function' && !IS_IOS;
    $('#prepAsr').hidden = !asrNeed;
  }
  function li(cls, text) { var k = cls.split(' ')[0]; return '<li class="' + cls + '">' + (k === 'ok' ? '✓ ' : k === 'bad' ? '✗ ' : '• ') + esc(text) + '</li>'; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function usd$(x) { return money(x).replace('US$', '$'); }
  function updateStatus() {
    var L = LANGS[st.src].label;
    if (IS_IOS) {   // iPhone：一行就好
      var isx = asrMode() === 'soniox';
      var miss = [sxKey() ? '' : 'Soniox', engine() === 'claude' && !claudeKey() ? 'Claude' : ''].filter(Boolean);   // v116：Soniox 聽打＋Claude 翻譯時兩把金鑰都要
      var a = cl.sentSec / 60 * OA_PRICE + sxAsrUsd(), tr = sxTrUsd() + cu.usd, s = (st.running ? '正在聽' : '') + L + '｜';
      if (miss.length) s += '還沒填 ' + miss.join('、') + ' 金鑰';
      else if (!cl.sentSec && !sx.sec && !cu.calls) s += st.running ? '等對方講話' : '按開始';
      else s += '辨識 ' + usd$(a) + '・翻譯 ' + usd$(tr) + '・合計 ' + usd$(a + tr);
      setStatus(s, true); return;
    }
    var t = trLabel(soloLang(st.src) ? 'ja' : st.src);
    var parts = [];
    if (st.running) parts.push('正在聽' + L + (sx.on ? '（Soniox 串流辨識，' + sxCost() + '）' : cl.on ? '（OpenAI 雲端辨識，' + cloudCost() + '）' : st.rec && st.src !== 'zh' ? '（' + (st.rec._local ? '本機辨識，' : '') + '不分說話者）' : st.rec && st.rec._local ? '（本機辨識）' : ''));
    else if (asrMode() === 'soniox') parts.push('對方說' + L + '，按開始（Soniox 串流辨識' + (sxKey() ? '' : '，還沒填金鑰') + (sx.sec ? '；' + sxCost() : '') + '）');
    else if (asrMode() === 'openai') parts.push('對方說' + L + '，按開始（OpenAI 雲端辨識' + (oaKey() ? '' : '，還沒填金鑰') + (cl.sentSec ? '；' + cloudCost() : '') + '）');
    else parts.push('對方說' + L + '，按開始' + (asrMode() === 'browser' && st.src !== 'zh' ? '（Chrome 內建，不分說話者）' : ''));
    if (!st.running && st.stopMsg) parts.unshift('已停止：' + st.stopMsg);   // v84：自己停掉的原因一直留著，不會被蓋掉
    if (st.src === 'zh') parts.push('中文會議：只聽打，不用翻譯' + (asrMode() === 'browser' ? '，不分說話者' : ''));
    else if (engine() === 'soniox') parts.push('翻譯：Soniox 串流翻譯' + (sx.trChars ? '（約 ' + money(sxTrUsd()) + '）' : ''));
    else if (engine() === 'claude') parts.push('翻譯：Claude 雲端翻譯（' + MODELS[claudeModel()].replace(/（.*/, '') + (claudeKey() ? (cu.calls ? '，' + claudeCost() : '') : '，還沒填金鑰') + '）');
    else parts.push('翻譯：' + (t[0] === 'ok' ? 'Chrome 內建，就緒' : t[1]) + (cu.calls ? '（Claude 雲端翻譯已花約 ' + money(cu.usd) + '）' : ''));
    var oaUsd = cl.sentSec / 60 * OA_PRICE + sxUsd();
    if ((cu.calls || sx.trChars) && (cl.sentSec || sx.sec)) parts.push('合計約 ' + money(oaUsd + cu.usd));
    setStatus(parts.join(' ｜ '));
  }
  function checkBrowser() {
    if (asrMode() === 'soniox' && !sxKey()) {
      banner(IS_IOS ? 'iPhone 用 Soniox 串流辨識和翻譯。請先按下方「設定」，填入你的 Soniox API 金鑰。' : '已選 Soniox 串流辨識。請先按下方「' + SET + '」，填入你的 Soniox API 金鑰。');
    } else if (!SR && asrMode() === 'browser') {
      banner('這個瀏覽器沒有語音辨識功能。請用電腦版 Chrome、Android 的 Chrome，或 iPhone 的 Safari（iOS 14.5 以上）打開。');
    } else if (engine() === 'claude' && !claudeKey()) {
      banner((HAS_TR || IS_IOS ? '' : '這台裝置沒有 Chrome 內建翻譯，所以用 Claude 雲端翻譯。') + '請先按下方「' + SET + '」，填入你的 Claude API 金鑰。');
    } else banner('');
  }

  /* ---------- 按鈕 ---------- */
  function setSrc(lang, fromUser) {
    if (!LANGS[lang]) return;
    var changed = lang !== st.src, asr0 = asrMode(), eng0 = engine();
    // v110：換語言前，先用舊語言的設定把講到一半的句子定稿（品質檢查第 1 項：以前先換語言才定稿，翻譯方式用錯，譯文往後錯一句）
    if (changed && st.running) {
      if (sx.on) sxFlush(true, true); else if (!cl.on) { flushInterim(); finalizeCur(); }
      // 等 Soniox 譯文的句子，連線換掉後就等不到了：有 Chrome 內建翻譯就交給它翻
      if (sx.tq.length && HAS_TR && !IS_IOS) { sx.tq.forEach(function (t) { if (!t.done) { t.zhAcc = ''; t.eng = 'chrome'; finalsQ.push(t); } }); sx.tq = []; sx.tnf = ''; pump(); }
    }
    st.src = lang; store('src', lang);
    // v109：每種語言有自己的聽打、翻譯設定；換語言時聽打方式不同，就停掉再用新的方式開始
    if (changed) {
      if (sxOnlyLang(lang) && asrMode() !== 'soniox') { lstore('asr', 'soniox'); if (fromUser) toast(LANGS[lang].label + '要用 Soniox 串流辨識，聽打一起換過去'); }   // 中文、混講只用 Soniox
      renderAsr(); renderEngine();
      var asr1 = asrMode();
      if (asr1 !== asr0 || engine() !== eng0) asrLog('換到' + LANGS[lang].label + '：聽打 ' + asrName(asr1) + '，翻譯 ' + (engine() === 'soniox' ? 'Soniox 串流翻譯' : 'Chrome 內建翻譯'));
      if (asr1 !== asr0 && st.running) {
        var oldR = st.rec, fromCloud = cl.on || sx.on;
        stopAll(); if (oldR) { try { oldR.abort(); } catch (e) {} }
        if (asr1 === 'soniox' && !sxKey()) askSKey('要用 Soniox 串流辨識，請先貼上你自己的 Soniox API 金鑰');
        else { st.switchedAt = Date.now(); st.swT = setTimeout(function () { st.swT = null; startAll(); }, fromCloud ? 800 : 500); }
        changed = false;   // 已經重新開始，不用再 restartRec
      }
    }
    // v108：Jason 12/21「改回只留下方」：中文只用 Soniox 後，中文畫面改回只留下方繁體逐字稿（v86 曾暫時改成上下兩欄）
    document.body.classList.toggle('zhonly', lang === 'zh');
    var em = zhPane.querySelector('.empty'); if (em) showEmpty();
    Array.prototype.forEach.call(document.querySelectorAll('.lang'), function (b) { b.classList.toggle('on', b.getAttribute('data-lang') === lang); });
    if (HAS_TR && fromUser && engine() === 'chrome' && !soloLang(lang) && st.trState[lang] !== 'unavailable') getTranslator(lang);
    if (HAS_TR && fromUser && engine() === 'chrome' && lang === 'mix') { getTranslator('ja'); getTranslator('en'); }
    if (/^(ja|en)$/.test(lang) && asrMode() === 'browser' && fromUser && changed) toast('Chrome 內建聽打不分說話者，要分人請改用 Soniox 串流辨識');
    if (sxOnlyLang(lang) && asrMode() !== 'soniox') {   // 混講要靠 Soniox
      if (fromUser) toast(LANGS[lang].label + '要用 Soniox 串流辨識，聽打一起換過去');
      setAsr('soniox'); updateStatus(); return;
    }
    if (changed && st.running) restartRec();
    updateStatus(); renderChecks();
  }
  Array.prototype.forEach.call(document.querySelectorAll('.lang'), function (b) {
    b.addEventListener('click', function () { setSrc(b.getAttribute('data-lang'), true); });
  });
  $('#mic').addEventListener('click', function () {
    if (st.swT) { clearTimeout(st.swT); st.swT = null; if (cl.preCtx) { try { cl.preCtx.close(); } catch (e) {} cl.preCtx = null; } return; } // 切換中按停止
    if (st.running) stopAll(); else startAll();
  });
  document.addEventListener('keydown', function (e) {
    if (e.target && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT')) return;
    if (e.key === 'j' || e.key === 'J') setSrc('ja', true);
    else if (e.key === 'e' || e.key === 'E') setSrc('en', true);
  });

  var fs = parseInt(load('fs', '26'), 10) || 26;
  function applyFs() { document.documentElement.style.setProperty('--fs', fs + 'px'); store('fs', String(fs)); if (typeof pipDirty === 'function') pipDirty(); }
  $('#fsUp').addEventListener('click', function () { fs = Math.min(64, fs + 3); applyFs(); });
  $('#fsDown').addEventListener('click', function () { fs = Math.max(14, fs - 3); applyFs(); });
  applyFs();

  var showSrc = load('showSrc', '1') === '1';
  $('#showSrc').checked = showSrc;
  document.body.classList.toggle('nosrc', !showSrc);
  $('#showSrc').addEventListener('change', function () {
    showSrc = this.checked; store('showSrc', showSrc ? '1' : '0');
    var e2 = atEnd(zhPane);
    document.body.classList.toggle('nosrc', !showSrc);
    // 版面變了以後，原本在看最新的就捲回最新一行
    setTimeout(function () { if (e2) scrollEnd(); layoutSplit(); }, 50);
  });

  function transcript() {
    return st.segs.filter(function (s) { return s.src; }).map(function (s) {
      // v111：中文句只印一次繁體；有分說話者時寫名字（品質檢查第 9 項）
      var head = '[' + hhmmss(s.t) + ' ' + (LANGS[s.lang] ? LANGS[s.lang].short : s.lang) + (s.sp ? ' ' + spName(s.sp) : '') + '] ';
      if (s.lang === 'zh') return head + (s.zh || toTW(s.src, true)) + '\n';
      return head + s.src + '\n' + (s.zh || '') + '\n';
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
    st.segs = []; st.cur = null; finalsQ = []; lastPiece = { text: '', at: 0 };
    sx.tq = []; sx.tnf = ''; st.icut = '';   // v110：Soniox 還在等譯文的舊句子也清掉，新句子才不會拿到舊句子的譯文（品質檢查第 3 項）
    store('log', []); store('spk', '{}');
    sum.gen++; sum.busy = false; sum.text = ''; sum.usd = 0; sum.at = 0; $('#sumText').textContent = ''; $('#sumBox').hidden = true;   // v64：會後摘要也一起清掉（Jason 12/20）
    showEmpty(); toast('已清除');
  });

  function openSetup() {
    $('#setup').hidden = false;
    Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en'), checkAsrLocal('zh')]).then(renderChecks);
    renderChecks();
  }
  $('#setupBtn').addEventListener('click', openSetup);
  $('#setupClose').addEventListener('click', function () { $('#setup').hidden = true; });
  $('#setup').addEventListener('click', function (e) { if (e.target === this) this.hidden = true; });
  $('#prepTr').addEventListener('click', function () {
    ['ja', 'en'].forEach(function (l) { if (st.trState[l] !== 'unavailable' && st.trState[l] !== 'available') getTranslator(l); });
    renderChecks();
  });
  // v104：中文改用 Google 雲端辨識的開關；v105 改成三選一（Chrome 本機／Google 雲端／sherpa-onnx）
  (function () {
    var rs = document.querySelectorAll('input[name="zhEng"]'); if (!rs.length) return;
    var cur = zhEng();
    for (var i = 0; i < rs.length; i++) {
      rs[i].checked = rs[i].value === cur;
      rs[i].addEventListener('change', function (e) {
        var v = e.target.value; store('zhEng', v); store('zhCloud', '');
        asrLog('中文辨識改用 ' + ZH_ENG_NAME[v]);
        if (v === 'sherpa' && sh.state !== 'ready') { toast('開始下載 sherpa-onnx 中文模型（約 86 MB，只要下載一次）'); shLoad().catch(function () { toast('sherpa-onnx 模型載入失敗：' + sh.err); }); }
        else toast('中文改用 ' + ZH_ENG_NAME[v]);
        if (st.running && st.src === 'zh' && asrMode() === 'browser') restartRec();
        renderChecks();
      });
    }
  })();
  $('#prepAsr').addEventListener('click', function () {
    if (!SR || typeof SR.install !== 'function') return;
    // v92：Chrome 一次點擊只讓一個「要下載」的 install 過（Jason 12/20：排第二以後的都說要點擊）。
    // 所以每按一次只試一種中文代碼，而且放在最前面；不行就下次按換下一種。zh-TW 已知只會空回 true，排到後面。
    if (false) {   // v107：中文只用 Soniox，不再下載中文本機辨識
      // v93：Jason 在 Chrome 裝好了台灣繁中（SODA cmn-Hant-TW），繁中排最前面，不行才用簡中
      // v102：Chrome 會把 zh-TW、zh-Hant-TW 都換成 cmn-Hant-TW，zh-CN 換成 cmn-Hans-CN（components/soda/constants.cc），所以只要試兩種：繁中、簡中
      var ZH_TRY = ['cmn-Hant-TW', 'zh-CN'];
      var k = +load('zhTry', '0') || 0; if (k >= ZH_TRY.length) k = 0;
      var t = ZH_TRY[k];
      if (st.localOff) delete st.localOff.zh;
      st.asrLocal.zh = 'downloading'; st.zhDl = { t: t, at: Date.now() }; renderChecks();
      toast('中文本機辨識（' + (k ? '簡體' : '台灣繁體') + '）下載中，最多約 30 秒…');
      asrLog('中文本機：這次試 ' + t + '（第 ' + (k + 1) + ' / ' + ZH_TRY.length + ' 種）');
      ['cmn-Hant-TW', 'zh-TW'].forEach(function (x) { Promise.resolve(SR.available({ langs: [x], processLocally: true })).then(function (a) { asrLog('（按之前）' + x + '：' + a); }, function () {}); });
      Promise.resolve(SR.install({ langs: [t], processLocally: true })).then(function (ok) { return ok; }, function (e) { asrLog('中文 ' + t + '：install 失敗 ' + (e && e.message || e)); return false; }).then(function (ok) {
        var tries = 0;
        (function check() {
          Promise.resolve(SR.available({ langs: [t], processLocally: true })).catch(function () { return 'error'; }).then(function (a) {
            asrLog('中文 ' + t + '：install 回 ' + ok + '，' + (tries * 5) + ' 秒後 Chrome 說 ' + a);
            if (a === 'available') {
              store('zhTag', t); store('zhTry', '0'); st.asrLocal.zh = 'available'; asrMemSet('zh', 1);
              asrLog('中文本機辨識可以用了，用 ' + t); toast('中文本機辨識可以用了（' + t + '），按開始就會用'); renderChecks(); return;
            }
            if (++tries <= 6) { renderChecks(); setTimeout(check, 5000); return; }   // 等 30 秒（下載可能要一點時間）
            store('zhTry', String(k + 1)); st.asrLocal.zh = 'unavailable'; asrMemSet('zh', null);
            var more = k + 1 < ZH_TRY.length;
            asrLog('中文 ' + t + ' 30 秒還沒裝好' + (more ? '，下次按「下載本機語音辨識」會試簡體 zh-CN' : ''));
            // v102：台灣繁中要先在 Chrome 的「即時字幕」加「中文（台灣）」才會下載（Jason 12/20、12/21 兩台電腦都這樣）
            toast(more ? '台灣繁中還沒裝好。Chrome 要先下載：設定 → 無障礙 → 即時字幕，語言加「中文（繁體，台灣）」，裝好後再按一次「下載本機語音辨識」。不想裝的話，再按一次會改用簡體中文。'
                       : '簡體中文也沒裝好，這台電腦先用 Google 雲端');
            if (!more) store('zhTry', '0');
            renderChecks();
          });
        })();
      });
    }
    ['ja', 'en'].forEach(function (l) {
      if (st.asrLocal[l] === 'downloading') return;
      if (st.localOff) delete st.localOff[l];
      st.asrLocal[l] = 'downloading'; renderChecks();
      asrLog('下載本機語音辨識：' + recTag(l));
      Promise.resolve(SR.install({ langs: [recTag(l)], processLocally: true })).then(function (ok) {
        asrLog('下載本機語音辨識 ' + recTag(l) + '：install 回 ' + ok);
        // v90：install 回 true 不一定真的能用，再問一次 Chrome
        return Promise.resolve(SR.available({ langs: [recTag(l)], processLocally: true })).then(function (a) {
          asrLog('本機辨識 ' + recTag(l) + ' 現在：' + a);
          var good = ok && a === 'available';
          st.asrLocal[l] = good ? 'available' : (a === 'unavailable' ? 'unavailable' : 'downloadable');
          asrMemSet(l, good ? 1 : null);
          if (!good) toast(LANGS[l].label + '本機辨識還不能用（Chrome 說：' + a + '），先用 Google 雲端');
        });
      }).catch(function (e) { asrLog('下載本機語音辨識 ' + recTag(l) + ' 失敗：' + (e && e.message || e)); st.asrLocal[l] = 'unavailable'; }).then(renderChecks);
    });
  });

  /* ---------- 翻譯引擎切換 ---------- */
  function renderEngine() {
    var e = engine();
    $('#engineBtn').textContent = '翻譯：' + (e === 'soniox' ? 'Soniox 串流翻譯' : e === 'claude' ? 'Claude 雲端翻譯' : 'Chrome 內建');
    Array.prototype.forEach.call(document.querySelectorAll('input[name=engine]'), function (r) { r.checked = r.value === e; r.disabled = (!HAS_TR && r.value === 'chrome') || (r.value === 'claude' && !claudeOkLang()); });
    $('#engChromeNote').textContent = HAS_TR ? '免費。在這台電腦上用 Chrome 翻譯，講到一半就會先翻。' : '這台裝置沒有，只有電腦版 Chrome 138 以上才有。';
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
    if (e === 'chrome' && !HAS_TR) { toast('這台裝置沒有 Chrome 內建翻譯，只能用 Soniox 串流翻譯'); renderEngine(); return; }
    if (e === 'claude' && !claudeOkLang()) { toast('Claude 雲端翻譯只有日文、英文可以用'); renderEngine(); return; }
    var wasSx = engine() === 'soniox';
    if (e === 'claude') {
      lstore('engine', 'claude');
      if (wasSx) {
        sx.tq.forEach(function (t) { if (!t.done) { t.zhAcc = ''; t.eng = 'claude'; finalsQ.push(t); } });
        sx.tq = []; sx.tnf = '';
        if (sx.on) sxSwitchLang();   // 重新連線，不再請 Soniox 翻
      }
      loadSDK().catch(function () {});
      if (!claudeKey()) askKey('要用 Claude 雲端翻譯，請先貼上你自己的 Claude API 金鑰');
      renderEngine(); renderChecks(); pump(); return;
    }
    if (e === 'soniox') {
      lstore('engine', 'soniox');
      if (asrMode() !== 'soniox') { toast('Soniox 串流翻譯要配 Soniox 串流辨識，聽打一起換過去'); setAsr('soniox'); }
      else if (sx.on && !wasSx) sxSwitchLang();   // 重新連線，這次請 Soniox 一起翻
      renderEngine(); renderChecks(); return;
    }
    e = 'chrome'; lstore('engine', e);
    if (wasSx) {
      // 還沒翻好的句子交給新的翻譯方式；重新連線，不再請 Soniox 翻（省錢）
      sx.tq.forEach(function (t) { if (!t.done) { t.zhAcc = ''; t.eng = 'chrome'; finalsQ.push(t); } });
      sx.tq = []; sx.tnf = '';
      if (sx.on) sxSwitchLang();
    }
    getTranslator(st.src);
    renderEngine(); renderChecks();
  }
  // Chrome 內建 → Claude 雲端翻譯（日文、英文，v112 加回）→ Soniox 串流翻譯
  $('#engineBtn').addEventListener('click', function () {
    var order = (HAS_TR ? ['chrome'] : []).concat(claudeOkLang() ? ['claude'] : [], ['soniox']);
    var n = order[(order.indexOf(engine()) + 1) % order.length];
    setEngine(n);
    if (engine() === n) toast('改用 ' + (n === 'soniox' ? 'Soniox 串流翻譯' : n === 'claude' ? 'Claude 雲端翻譯' : 'Chrome 內建翻譯'));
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

  /* ---------- 語音辨識方式、OpenAI 金鑰 ---------- */
  function asrName(m) { return m === 'soniox' ? 'Soniox 串流辨識' : m === 'openai' ? 'OpenAI 雲端辨識' : (IS_IOS ? 'iPhone 內建語音辨識' : 'Chrome 內建語音辨識'); }
  function asrBtnLabel(m) { return '聽打：' + (m === 'soniox' ? 'Soniox 串流辨識' : m === 'openai' ? 'OpenAI 雲端辨識' : (IS_IOS ? '內建' : 'Chrome 內建')); }
  // 切換聽打方式；正在聽的話，直接換過去繼續聽
  function setAsr(m) {
    if (m === asrMode()) { renderAsr(); return; }
    if (m === 'browser' && sxOnlyLang(st.src)) { toast(LANGS[st.src].label + '只用 Soniox 串流辨識，語言改回日文'); setSrc('ja'); }
    var was = st.running, old = st.rec, fromCloud = cl.on || sx.on;
    if (was) stopAll();
    if (old) { try { old.abort(); } catch (e) {} }
    lstore('asr', m); renderAsr(); renderEngine(); renderChecks();
    if (m === 'openai' && !oaKey()) { askOKey('要用 OpenAI 雲端辨識，請先貼上你自己的 OpenAI API 金鑰'); return; }
    if (m === 'soniox' && !sxKey()) { askSKey('要用 Soniox 串流辨識，請先貼上你自己的 Soniox API 金鑰'); return; }
    if (m === 'browser' && !SR) { toast('這個瀏覽器沒有內建語音辨識，請用電腦版 Chrome 或 iPhone'); return; }
    toast('改用 ' + asrName(m));
    if (!was) return;
    // 等上一個收音真的放掉麥克風再開（電腦的 Chrome 本機辨識也會卡住）；錄音要用的聲音元件趁這次點按先開好
    st.switchedAt = Date.now();
    if (m === 'openai' || m === 'soniox') {
      var AC = window.AudioContext || window.webkitAudioContext;
      try { cl.preCtx = new AC(); if (cl.preCtx.state === 'suspended') cl.preCtx.resume(); } catch (e) { cl.preCtx = null; }
    }
    // 舊的 Chrome 辨識真的結束（最多等 2 秒）再多等 0.3 秒，才開新的收音
    var t0 = Date.now();
    (function wait() {
      var done = !old || old._ended || Date.now() - t0 > 2000;
      st.swT = setTimeout(function () { st.swT = null; if (done) startAll(); else wait(); }, done ? (fromCloud ? 800 : 300) : 100);
    })();
  }
  function renderAsr() {
    var m = asrMode();
    $('#asrBtn').textContent = asrBtnLabel(m);
    if (zhPane.querySelector('.empty')) showEmpty();   // 中文空白說明要不要寫「不分說話者」
    Array.prototype.forEach.call(document.querySelectorAll('input[name=asr]'), function (r) { r.checked = r.value === m; });
    $('#openaiBox').hidden = m !== 'openai';
    $('#sonioxBox').hidden = m !== 'soniox';
    var sk = sxKey();
    $('#skeySaved').textContent = sk ? '這台裝置已存一把金鑰：' + maskKey(sk) : '這台裝置還沒存金鑰';
    $('#skeyChange').hidden = !sk; $('#skeyDel').hidden = !sk;
    var k = oaKey();
    $('#okeySaved').textContent = k ? '這台裝置已存一把金鑰：' + maskKey(k) : '這台裝置還沒存金鑰';
    $('#okeyChange').hidden = !k; $('#okeyDel').hidden = !k;
    updateStatus(); checkBrowser();
  }
  function askOKey(msg) {
    openSetup();
    $('#okeyMsg').textContent = msg || '請貼上你自己的 OpenAI API 金鑰';
    var k = $('#okey'); setTimeout(function () { if (k.scrollIntoView) k.scrollIntoView({ block: 'center' }); k.focus(); }, 50);
  }
  Array.prototype.forEach.call(document.querySelectorAll('input[name=asr]'), function (r) {
    r.addEventListener('change', function () { if (r.checked) setAsr(r.value); });
  });
  // 電腦：Chrome 內建 → OpenAI 雲端辨識 → Soniox 串流辨識 → Chrome 內建
  $('#asrBtn').addEventListener('click', function () { setAsr(asrMode() === 'browser' ? 'soniox' : 'browser'); });
  var okeyEl = $('#okey');
  okeyEl.value = oaKey();
  okeyEl.addEventListener('input', function () { store('okey', okeyEl.value.trim()); $('#okeyMsg').textContent = ''; renderAsr(); renderChecks(); });
  $('#okeyShow').addEventListener('click', function () { okeyEl.type = okeyEl.type === 'password' ? 'text' : 'password'; this.textContent = okeyEl.type === 'password' ? '顯示' : '隱藏'; });
  $('#okeyChange').addEventListener('click', function () {
    okeyEl.value = ''; okeyEl.type = 'password'; $('#okeyShow').textContent = '顯示';
    $('#okeyMsg').textContent = '貼上新的金鑰，舊的會被換掉'; okeyEl.focus();
  });
  $('#okeyTest').addEventListener('click', function () {
    var msg = $('#okeyMsg'), key = oaKey();
    if (!key) { msg.textContent = '請先貼上金鑰'; return; }
    msg.textContent = '測試中…';
    fetch('https://api.openai.com/v1/models/' + OA_MODEL, { headers: { 'Authorization': 'Bearer ' + key } }).then(function (r) {
      if (r.ok) { msg.textContent = '✓ 金鑰可以用，也能用 ' + OA_MODEL + '。'; return; }
      return r.text().then(function (t) {
        var e = new Error(t); e.status = r.status;
        msg.textContent = r.status === 404 ? '✗ 金鑰可以用，但這個帳戶還不能用 ' + OA_MODEL : '✗ ' + oaErrText(e).replace(/，這段沒辨識到/, '');
      });
    }).catch(function () { msg.textContent = '✗ 連不上 OpenAI'; });
  });
  $('#okeyDel').addEventListener('click', function () {
    var b = $('#okeyDel');
    if (!b.classList.contains('sure')) { b.classList.add('sure'); b.textContent = '再按一次確定刪除'; setTimeout(function () { b.classList.remove('sure'); b.textContent = '刪除金鑰'; }, 3000); return; }
    b.classList.remove('sure'); b.textContent = '刪除金鑰';
    store('okey', ''); okeyEl.value = ''; $('#okeyMsg').textContent = '已從這台裝置刪除金鑰'; renderAsr(); renderChecks();
  });

  function askSKey(msg) {
    openSetup();
    $('#skeyMsg').textContent = msg || '請貼上你自己的 Soniox API 金鑰';
    var k = $('#skey'); setTimeout(function () { if (k.scrollIntoView) k.scrollIntoView({ block: 'center' }); k.focus(); }, 50);
  }
  var skeyEl = $('#skey');
  skeyEl.value = sxKey();
  skeyEl.addEventListener('input', function () { store('skey', skeyEl.value.trim()); $('#skeyMsg').textContent = ''; renderAsr(); renderChecks(); });
  $('#skeyShow').addEventListener('click', function () { skeyEl.type = skeyEl.type === 'password' ? 'text' : 'password'; this.textContent = skeyEl.type === 'password' ? '顯示' : '隱藏'; });
  $('#skeyChange').addEventListener('click', function () {
    skeyEl.value = ''; skeyEl.type = 'password'; $('#skeyShow').textContent = '顯示';
    $('#skeyMsg').textContent = '貼上新的金鑰，舊的會被換掉'; skeyEl.focus();
  });
  // 測試：連上 Soniox、送設定、馬上說「送完了」，看它回錯誤還是正常結束（幾乎不花錢）
  $('#skeyTest').addEventListener('click', function () {
    var msg = $('#skeyMsg'), key = sxKey();
    if (!key) { msg.textContent = '請先貼上金鑰'; return; }
    msg.textContent = '測試中…';
    var done = false, ws;
    function end(t) { if (done) return; done = true; msg.textContent = t; try { ws.close(); } catch (e) {} }
    try { ws = new WebSocket(SX_URL, ['soniox-api-key', key]); } catch (e) { end('✗ 連不上 Soniox'); return; }
    var t0 = setTimeout(function () { end('✗ Soniox 10 秒都沒回應，請檢查網路'); }, 10000);
    // v55：只送設定就結束，Soniox 會回 400「No audio received」；先送 0.5 秒的安靜再結束
    ws.onopen = function () { ws.send(JSON.stringify({ model: SX_MODEL, audio_format: 'pcm_s16le', sample_rate: CR, num_channels: 1, language_hints: ['ja'] })); ws.send(new ArrayBuffer(CR)); ws.send(''); };
    ws.onmessage = function (ev) {
      var j = null; try { j = JSON.parse(ev.data); } catch (e) { return; }
      clearTimeout(t0);
      if (j.error_code === 401 || j.error_code === 403) end('✗ 金鑰不對，或這把金鑰沒有「即時語音辨識」的權限');
      else if (j.error_code === 402) end('✗ 金鑰可以用，但帳戶額度用完了，請到 Soniox Console 儲值');
      else if (j.error_code === 400 && /no audio/i.test(j.error_message || '')) end('✓ 金鑰可以用，也能用 ' + SX_MODEL + '。');   // 金鑰已通過，只是聲音太少
      else if (j.error_code) end('✗ Soniox 回覆錯誤 ' + j.error_code + '：' + (j.error_message || ''));
      else if (j.finished) end('✓ 金鑰可以用，也能用 ' + SX_MODEL + '。');
    };
    ws.onclose = function () { clearTimeout(t0); end('✗ 連不上 Soniox（連線被關掉）'); };
  });
  $('#skeyDel').addEventListener('click', function () {
    var b = $('#skeyDel');
    if (!b.classList.contains('sure')) { b.classList.add('sure'); b.textContent = '再按一次確定刪除'; setTimeout(function () { b.classList.remove('sure'); b.textContent = '刪除金鑰'; }, 3000); return; }
    b.classList.remove('sure'); b.textContent = '刪除金鑰';
    store('skey', ''); skeyEl.value = ''; $('#skeyMsg').textContent = '已從這台裝置刪除金鑰'; renderAsr(); renderChecks();
  });

  var gEl = $('#glossary');
  gEl.value = load('gloss', '');
  parseGloss(gEl.value);
  gEl.addEventListener('input', function () { store('gloss', gEl.value); parseGloss(gEl.value); });


  /* ---------- 會後摘要（v57）：最近的原文和譯文交給 Claude 產生會議紀要，可複製、下載 ---------- */
  var sum = { text: '', busy: false, usd: 0, at: 0, gen: 0 };
  var SUM_MAX = 60000;   // 最多送最近約 6 萬字（一兩個小時的會議）
  // v60：說話者（Soniox 串流辨識分出來的「1」「2」…），名字可以在摘要視窗裡改，存在這台裝置
  function spNames() { try { return JSON.parse(load('spk', '{}')) || {}; } catch (e) { return {}; } }
  function spName(id) { var n = spNames()[id]; return n && n.trim() ? n.trim() : '說話者 ' + id; }
  function sumSegs() { return st.segs.filter(function (s) { return s.final && s.src && !s.noAsr; }); }
  function hasSpk() { return sumSegs().some(function (s) { return s.sp; }); }
  function renderSpk() {
    var box = $('#spkBox'), cnt = {}, eg = {}, ids = [];
    sumSegs().forEach(function (s) { if (!s.sp) return; if (!cnt[s.sp]) { cnt[s.sp] = 0; ids.push(s.sp); } cnt[s.sp]++; if (!eg[s.sp] || eg[s.sp].length < 12) eg[s.sp] = s.lang === 'zh' ? (s.zh || toTW(s.src, true)) : s.src; });   // v101：中文例句用繁體
    if (!ids.length) { box.hidden = true; box.innerHTML = ''; return; }
    ids.sort(function (a, b) { return (+a || 0) - (+b || 0); });
    var names = spNames();
    box.innerHTML = '<div class="note">Soniox 分出 ' + ids.length + ' 位說話者，可以填上名字（例如「田中」「我們」），摘要會用這些名字：</div>' +
      ids.map(function (id) {
        return '<div class="row"><span>說話者 ' + esc(id) + '</span><input data-sp="' + esc(id) + '" placeholder="名字" value="' + esc(names[id] || '') + '"><span class="eg">' + cnt[id] + ' 句，例如「' + esc(eg[id].slice(0, 40)) + '」</span></div>';
      }).join('');
    box.hidden = false;
    Array.prototype.forEach.call(box.querySelectorAll('input'), function (inp) {
      inp.addEventListener('input', function () {
        var m = spNames(); m[inp.getAttribute('data-sp')] = inp.value; store('spk', JSON.stringify(m));
        st.segs.forEach(function (x) { if (x.sp && x.zhEl && x.zhEl.hasAttribute('data-sp')) x.zhEl.setAttribute('data-sp', spName(x.sp)); if (x.sp && x.srcEl) x.srcEl.querySelector('.meta').textContent = spName(x.sp); });   // 中文逐字稿上的名字跟著改
        pipDirty();
      });
    });
  }
  function sumSource() {
    var segs = sumSegs(), out = [], n = 0;
    for (var i = segs.length - 1; i >= 0; i--) {
      var s = segs[i], line = '[' + hhmmss(s.t) + ' ' + (LANGS[s.lang] ? LANGS[s.lang].short : s.lang) + (s.sp ? ' ' + spName(s.sp) : '') + '] ' + (s.lang === 'zh' ? (s.zh || toTW(punctSrc(s), true)) : punctSrc(s)) +   // v101：中文句只送繁體一次，不送簡體原文
        (s.zh && !s.err && s.lang !== 'zh' ? '\n→ ' + s.zh : '');
      if (n + line.length > SUM_MAX && out.length) break;
      n += line.length + 1; out.unshift(line);
    }
    return { text: out.join('\n'), count: out.length, total: segs.length };
  }
  function sumPrompt() {
    return '你是台灣商務會議的記錄。使用者會給你一場會議的逐字稿：每一行是對方說的原文（日文或英文），下一行「→」後面是即時翻譯的中文。\n' +
      '請用台灣慣用的繁體中文整理成會議紀要。\n' +
      '規則：\n' +
      '1. 逐字稿來自語音辨識和即時翻譯，可能有錯字、漏字、斷句不對。以原文為準，譯文只當參考；看得出原意的就照原意寫，看不出來的寫「（不確定）」。\n' +
      '2. 只寫逐字稿裡有的內容，不要補充或猜測。人名、公司名、數字、日期、金額照原文寫，不要改。\n' +
      '3. 用純文字，不要用 Markdown 的 #、**、表格。標題用【】，條列用「・」。\n' +
      (hasSpk() ? '每一行方括號裡的「說話者 N」或名字，是語音自動分出來的說話的人，偶爾會分錯；整理時寫出是誰說的、誰要做什麼，用方括號裡的名字，不要自己編名字。\n' : '') +
      '4. 依序寫這幾段（沒有內容的段落寫「無」）：\n' +
      '【會議摘要】三到五句話說明這場會議談了什麼、結論是什麼。\n' +
      '【討論重點】依主題條列。\n' +
      '【決定事項】已經講定的事。\n' +
      '【待辦事項】誰要做什麼、期限；逐字稿沒說是誰或期限的，寫「未提及」。\n' +
      '【待確認的問題】還沒結論、要再確認的地方。\n' +
      (gloss.length ? '5. 這些詞照這樣寫：\n' + gloss.map(function (g) { return g.from + ' = ' + g.to; }).join('\n') : '');
  }
  function sumShow(note) {
    if ($('#sumBox').hidden) renderSpk();
    $('#sumBox').hidden = false;
    $('#sumText').textContent = sum.text || '';
    $('#sumNote').textContent = note || '';
    $('#sumCopy').disabled = $('#sumDl').disabled = !sum.text || sum.busy;
    $('#sumCopy').hidden = $('#sumDl').hidden = !sum.text && !sum.busy;
    $('#sumAgain').disabled = sum.busy;
    // v99：第一次按「會後摘要」就直接產生，不用再按一次，所以沒有摘要時不顯示這顆（Jason 12/20）
    $('#sumAgain').textContent = '重新產生'; $('#sumAgain').hidden = !sum.text || sum.busy;
  }
  function runSummary() {
    if (sum.busy) { sumShow($('#sumNote').textContent); return; }
    if (!claudeKey()) { $('#sumBox').hidden = true; st.sumKey = true; renderEngine(); askKey('會後摘要用 Claude 產生，請先貼上你自己的 Claude API 金鑰'); return; }
    var src = sumSource();
    if (!src.count) { toast('還沒有內容'); return; }
    sum.busy = true; sum.text = ''; var gen = ++sum.gen;
    var model = claudeModel(), part = src.count < src.total ? '最近的 ' + src.count + ' 句（共 ' + src.total + ' 句）' : src.count + ' 句';
    sumShow('Claude 正在整理' + part + '，約十幾秒到一分鐘…');
    getClient().then(function (c) {
      var params = {
        model: model,
        max_tokens: 16000,
        output_config: { effort: 'medium' },
        system: sumPrompt(),
        messages: [{ role: 'user', content: '以下是逐字稿：\n<逐字稿>\n' + src.text + '\n</逐字稿>\n\n請整理成會議紀要。' }]
      };
      var stream;
      if (model === 'claude-sonnet-5-5') { params.betas = ['server-side-fallback-2026-07-01']; params.fallbacks = 'default'; stream = c.beta.messages.stream(params); }
      else stream = c.messages.stream(params);
      var acc = '';
      stream.on('text', function (d) { if (gen !== sum.gen) return; acc += d; sum.text = toTW(acc); $('#sumText').textContent = sum.text; });
      return stream.finalMessage().then(function (m) {
        if (m.stop_reason === 'refusal') { var e = new Error('refusal'); e.refusal = true; throw e; }
        var u = m.usage || {}, inT = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        var pr = claudePrice(CLAUDE_PRICE[m.model] ? m.model : model, inT);
        var usd = (inT * pr[0] + (u.output_tokens || 0) * pr[1]) / 1e6;
        sum.usd += usd; sum.at = Date.now();
        sum.text = toTW(m.content.filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('').trim());
        sum.busy = false;
        sumShow('整理了' + part + '，用 ' + MODELS[model].replace(/（.*/, '') + '，這次約 ' + money(usd) + '。內容來自語音辨識和即時翻譯，重要的數字和名字請再對一下。');
      });
    }).catch(function (e) {
      if (gen !== sum.gen) return;
      sum.busy = false;
      sumShow('✗ 沒有產生摘要' + (e && e.refusal ? '（Claude 沒有整理這段內容）' : claudeErrText(e)));
    });
  }
  $('#sumBtn').addEventListener('click', function () {
    if (sum.text && !sum.busy && $('#sumBox').hidden) sumShow('上一次的摘要。要包含新的內容，請按「重新產生」。');
    else runSummary();
  });
  $('#sumAgain').addEventListener('click', runSummary);
  $('#sumClose').addEventListener('click', function () { $('#sumBox').hidden = true; });
  $('#sumBox').addEventListener('click', function (e) { if (e.target === this) this.hidden = true; });
  $('#sumCopy').addEventListener('click', function () {
    if (!sum.text) return;
    navigator.clipboard.writeText(sum.text).then(function () { toast('已複製摘要'); }).catch(function () { toast('複製失敗，請改用下載'); });
  });
  $('#sumDl').addEventListener('click', function () {
    if (!sum.text) return;
    var d = new Date(sum.at || Date.now());
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + sum.text + '\n'], { type: 'text/plain;charset=utf-8' }));
    a.download = '會議紀要-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.txt';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  /* ---------- 子母畫面（v57）：Chrome 的 Document Picture-in-Picture，字幕放進小視窗浮在 Zoom 上面；沒有中線，雙語 ---------- */
  var HAS_PIP = !IS_IOS && 'documentPictureInPicture' in window;
  var pip = { win: null, t: null };
  function pipDirty() { if (pip && pip.win && !pip.t) pip.t = setTimeout(renderPip, 60); }
  function renderPip() {
    pip.t = null;
    var w = pip.win; if (!w || w.closed) { pip.win = null; return; }
    var box = w.document.getElementById('subs'); if (!box) return;
    var css = w.document.getElementById('pipcss'), ct = pipCss(); if (css && css.textContent !== ct) css.textContent = ct;
    var segs = st.segs.filter(function (s) { return s.src || s.zh; }).slice(-8), html = '';
    segs.forEach(function (s) {
      var src = s.final ? punctSrc(s) : (s.src || ''), zh = s.err ? '' : (s.zh || '');
      if (s.lang === 'zh') src = '';   // 中文句不用雙語
      if (s.sp && st.src === 'zh') zh = spName(s.sp) + '：' + zh;
      html += '<div class="ln' + (s.final ? '' : ' live') + '">' + (src ? '<div class="src">' + esc(src) + '</div>' : '') +
        (zh ? '<div class="zh' + (s.final && s.done ? '' : ' wait') + '">' + esc(zh) + '</div>' : '') + '</div>';
    });
    box.innerHTML = html || '<div class="empty">按 🎤 開始後，字幕會出現在這裡</div>';
    box.scrollTop = box.scrollHeight;
  }
  function pipFs() { return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fs')) || 22; }
  function openPip() {
    if (pip.win) { pip.win.close(); return; }
    window.documentPictureInPicture.requestWindow({ width: 560, height: 240 }).then(function (w) {
      pip.win = w;
      var d = w.document;
      d.title = '開會即時翻譯 字幕';
      var css = d.createElement('style'); css.id = 'pipcss';
      d.head.appendChild(css);
      var box = d.createElement('div'); box.id = 'subs'; d.body.appendChild(box);
      w.addEventListener('pagehide', function () { pip.win = null; $('#pipBtn').textContent = '子母畫面'; $('#pipBtn').classList.remove('on'); });
      $('#pipBtn').textContent = '關閉子母畫面'; $('#pipBtn').classList.add('on');
      renderPip();
    }).catch(function (e) { toast('開不了子母畫面' + (e && e.message ? '（' + e.message + '）' : '')); });
  }
  // 字的大小跟著主畫面的 A−／A＋
  function pipCss() {
    var f = pipFs() * 0.75;
    return 'html,body{margin:0;height:100%;background:#111;color:#fff;font-family:"Microsoft JhengHei","PingFang TC","Noto Sans TC",system-ui,sans-serif}' +
        '#subs{height:100%;overflow-y:auto;padding:8px 14px;box-sizing:border-box;display:flex;flex-direction:column}' +
        '#subs>:first-child{margin-top:auto}' +
        '.ln{margin:0 0 10px}.src{font-size:' + Math.round(f * 0.8) + 'px;color:#bbb;line-height:1.35}' +
        '.zh{font-size:' + Math.round(f) + 'px;font-weight:600;line-height:1.4}.wait,.live .src{color:#999}.live .zh{color:#ccc}' +
        '.empty{color:#999;font-size:16px;margin:auto}';
  }
  if (HAS_PIP) { $('#pipBtn').hidden = false; $('#pipBtn').addEventListener('click', openPip); }

  // v67：補標點小模型的開關（下載前要按「下載模型」才會下載）
  $('#punctDl').addEventListener('click', function () { pcLoad(); renderChecks(); });
  window.addEventListener('beforeunload', function (e) { if (pc.state === 'loading' && pc.dl) { e.preventDefault(); e.returnValue = ''; } });
  $('#pcTipDl').addEventListener('click', function () { pc.state = pc.state === 'error' ? 'off' : pc.state; pcLoad(); renderChecks(); });
  $('#pcTipOff').addEventListener('click', function () { store('pcTipOff', '1'); renderPcTip(); toast('之後想用，可以在「' + SET + '」按「下載補標點小模型」'); });
  if (!IS_IOS) { pc.state = 'checking'; pcCheckCached().then(function (hit) { if (pc.state === 'checking') pc.state = 'off'; if (hit) pcLoad(); renderPunct(); renderChecks(); }); }
  renderPunct();

  /* ---------- 啟動 ---------- */
  if (IS_IOS) {   // iPhone：短一點的字，排成一行
    $('#setupBtn').textContent = '設定'; $('#copyBtn').textContent = '複製'; $('#dlBtn').textContent = '下載'; $('#showSrcTxt').textContent = '原文'; $('#sumBtn').textContent = '摘要';
    $('#checkTitle').textContent = '這台 iPhone 能不能用'; $('#asrTitle').textContent = '語音辨識'; $('#engTitle').textContent = '翻譯';
    Array.prototype.forEach.call(document.querySelectorAll('.sumName'), function (x) { x.textContent = '「摘要」'; });
  }
  layoutSplit();
  renderKeySaved();
  renderEngine();
  renderAsr();
  setSrc(st.src);
  restore();
  Promise.all([refreshTr('ja'), refreshTr('en'), checkAsrLocal('ja'), checkAsrLocal('en'), checkAsrLocal('zh')]).then(function () {
    renderChecks(); updateStatus();
    if (engine() === 'chrome' && (st.trState.ja === 'downloadable' || st.trState.en === 'downloadable')) {
      banner('第一次使用要先下載翻譯模型（幾 GB，只要下載一次）。請按下方「設定與檢查」→「下載翻譯模型」，或直接按「🎤 開始」也會開始下載。');
    }
  });
  window.APP_READY = true;
})();
