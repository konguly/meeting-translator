// v66：瀏覽器裡的補標點小模型（1-800-BAD-CODE/punct_cap_seg_47_language，Apache-2.0）
// ONNX 模型約 233 MB，第一次從 Hugging Face 下載後存在瀏覽器快取（Cache API），之後不用再下載。
// 用 onnxruntime-web（vendor/ort，MIT）跑，單執行緒 WASM。SentencePiece 切字是自己寫的 unigram Viterbi。
(function () {
  'use strict';
  var BASE = 'https://huggingface.co/1-800-BAD-CODE/punct_cap_seg_47_language/resolve/main/';
  var FILES = { onnx: BASE + 'punct_cap_seg_47lang.onnx', spm: BASE + 'spe_unigram_64k_lowercase_47lang.model' };
  var CACHE = 'mt-punct-v1';
  var POST = ['', '.', ',', '?', '？', '，', '。', '、', '・', '।', '؟', '،', ';', '።', '፣', '፧'];
  var MAXLEN = 128;
  var HERE = (document.currentScript && document.currentScript.src) || document.baseURI;

  /* ---------- SentencePiece .model（protobuf）讀取 ---------- */
  function readSpm(buf) {
    var b = new Uint8Array(buf), p = 0;
    function varint() { var x = 0, s = 0, c; do { c = b[p++]; x += (c & 0x7f) * Math.pow(2, s); s += 7; } while (c & 0x80); return x; }
    function skip(wt) { if (wt === 0) varint(); else if (wt === 1) p += 8; else if (wt === 2) p += varint(); else if (wt === 5) p += 4; else throw new Error('wt ' + wt); }
    var dec = new TextDecoder(), pieces = [], spec = {}, norm = {};
    function sub(end, fn) { while (p < end) { var k = varint(), f = Math.floor(k / 8), wt = k & 7; fn(f, wt); } }
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    while (p < b.length) {
      var key = varint(), field = Math.floor(key / 8), wt = key & 7;
      if (field === 1 && wt === 2) {
        var len = varint(), end = p + len, pc = { piece: '', score: 0, type: 1 };
        sub(end, function (f, w) {
          if (f === 1 && w === 2) { var l = varint(); pc.piece = dec.decode(b.subarray(p, p + l)); p += l; }
          else if (f === 2 && w === 5) { pc.score = dv.getFloat32(p, true); p += 4; }
          else if (f === 3 && w === 0) pc.type = varint();
          else skip(w);
        });
        pieces.push(pc);
      } else if ((field === 2 || field === 3) && wt === 2) {
        var len2 = varint(), end2 = p + len2, o = field === 2 ? spec : norm;
        try { sub(end2, function (f, w) { if (w === 0) o[f] = varint(); else skip(w); }); } catch (e) { o.err = String(e); }
        p = end2;
      } else skip(wt);
    }
    return { pieces: pieces, spec: spec, norm: norm };
  }
  function makeTok(m) {
    var map = new Map(), maxLen = 1, minScore = 0, unk = 0, bos = -1, eos = -1;
    m.pieces.forEach(function (pc, i) {
      if (pc.type === 2) unk = i;
      else if (pc.type === 3) { if (pc.piece === '<s>') bos = i; if (pc.piece === '</s>') eos = i; }
      else if (pc.type === 1 || pc.type === 4) { map.set(pc.piece, i); var n = Array.from(pc.piece).length; if (n > maxLen) maxLen = n; if (pc.score < minScore) minScore = pc.score; }
    });
    // trainer_spec：unk_id=40、bos_id=41、eos_id=42（有寫的話以它為準）
    if (m.spec[40] !== undefined) unk = m.spec[40];
    if (m.spec[41] !== undefined) bos = m.spec[41];
    if (m.spec[42] !== undefined) eos = m.spec[42];
    var unkScore = minScore - 10;
    // 回傳 ids 和每個 id 在原文的結束位置（字元，UTF-16 index）
    function encode(text) {
      var s = '▁' + text.replace(/\s+/g, '▁'), cps = Array.from(s), n = cps.length;
      var off = []; var acc = 0; for (var i = 0; i < n; i++) { off.push(acc); acc += cps[i].length; } off.push(acc);
      var best = new Float64Array(n + 1).fill(-Infinity), from = new Int32Array(n + 1), pid = new Int32Array(n + 1);
      best[0] = 0;
      for (var a = 0; a < n; a++) {
        if (best[a] === -Infinity) continue;
        var str = '', any = false;
        for (var L = 1; L <= maxLen && a + L <= n; L++) {
          str += cps[a + L - 1];
          var id = map.get(str);
          if (id !== undefined) { any = any || L === 1; var sc = best[a] + m.pieces[id].score; if (sc > best[a + L]) { best[a + L] = sc; from[a + L] = a; pid[a + L] = id; } }
        }
        if (!any) { var sc2 = best[a] + unkScore; if (sc2 > best[a + 1]) { best[a + 1] = sc2; from[a + 1] = a; pid[a + 1] = unk; } }
      }
      var ids = [], ends = [], e = n;
      while (e > 0) { ids.push(pid[e]); ends.push(off[e] - 1); e = from[e]; }   // -1：去掉開頭的 ▁
      ids.reverse(); ends.reverse();
      return { ids: ids, ends: ends.map(function (x) { return Math.max(0, x); }) };
    }
    return { encode: encode, bos: bos, eos: eos, unk: unk, size: m.pieces.length, piece: function (i) { return m.pieces[i] ? m.pieces[i].piece : '?'; } };
  }

  /* ---------- 下載（存快取） ---------- */
  function cachedFetch(url, onProgress) {
    var cacheP = (self.caches && caches.open) ? caches.open(CACHE).catch(function () { return null; }) : Promise.resolve(null);
    return cacheP.then(function (cache) {
      return (cache ? cache.match(url) : Promise.resolve(null)).then(function (hit) {
        if (hit) return hit.arrayBuffer();
        return fetch(url).then(function (r) {
          if (!r.ok) throw new Error('下載失敗 HTTP ' + r.status);
          var total = +r.headers.get('content-length') || 0, got = 0, chunks = [];
          if (!r.body || !r.body.getReader) return r.arrayBuffer();
          var rd = r.body.getReader();
          function pump() {
            return rd.read().then(function (x) {
              if (x.done) return;
              chunks.push(x.value); got += x.value.length; if (onProgress) onProgress(got, total);
              return pump();
            });
          }
          return pump().then(function () {
            var out = new Uint8Array(got), o = 0; chunks.forEach(function (c) { out.set(c, o); o += c.length; });
            if (cache) cache.put(url, new Response(out, { headers: { 'content-type': 'application/octet-stream' } })).catch(function () {});
            return out.buffer;
          });
        });
      });
    });
  }
  function isCached() {
    if (!self.caches || !caches.open) return Promise.resolve(false);
    return caches.open(CACHE).then(function (c) { return Promise.all([c.match(FILES.onnx), c.match(FILES.spm)]); })
      .then(function (r) { return !!(r[0] && r[1]); }).catch(function () { return false; });
  }
  function clearCache() { return self.caches ? caches.delete(CACHE) : Promise.resolve(); }

  var P = { state: 'off', err: '', tok: null, sess: null, ms: [], info: null };
  function load(onProgress) {
    if (P.loading) return P.loading;
    if (!self.ort) return Promise.reject(new Error('沒有 onnxruntime'));
    P.state = 'loading';
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = new URL('vendor/ort/', HERE).href;
    P.loading = cachedFetch(FILES.spm).then(function (sb) {
      P.tok = makeTok(readSpm(sb));
      return cachedFetch(FILES.onnx, onProgress);
    }).then(function (mb) {
      return ort.InferenceSession.create(mb, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    }).then(function (s) {
      P.sess = s; P.state = 'ready';
      P.info = { inputs: s.inputNames, outputs: s.outputNames };
      return P;
    }).catch(function (e) { P.state = 'error'; P.err = String(e && e.message || e); P.loading = null; throw e; });
    return P.loading;
  }
  // 原始輸出（給測試頁看）
  function raw(text) {
    var enc = P.tok.encode(text.toLowerCase());
    var ids = [P.tok.bos].concat(enc.ids.slice(0, MAXLEN - 2), [P.tok.eos]);
    var feeds = {}; feeds[P.sess.inputNames[0]] = new ort.Tensor('int64', BigInt64Array.from(ids.map(function (x) { return BigInt(x); })), [1, ids.length]);
    var t0 = performance.now();
    return P.sess.run(feeds).then(function (out) {
      var ms = performance.now() - t0;
      var o = {}; Object.keys(out).forEach(function (k) { o[k] = { dims: out[k].dims, type: out[k].type, data: Array.from(out[k].data, function (v) { return typeof v === 'bigint' ? Number(v) : v; }) }; });
      return { ids: ids, enc: enc, out: o, ms: ms };
    });
  }
  // 補標點：回傳加了標點的文字，和每個句子的結束位置（原文 index，句尾後一格）
  // 一次最多 126 個 token；太長的話只處理前面那段
  function punctuate(text) {
    if (P.state !== 'ready') return Promise.reject(new Error('模型還沒好'));
    var lower = text.toLowerCase();
    if (lower.length !== text.length) lower = text;
    return raw(lower).then(function (r) {
      P.ms.push(r.ms); if (P.ms.length > 50) P.ms.shift();
      var post = r.out.post_preds || r.out[P.info.outputs[1]], seg = r.out.seg_preds || r.out[P.info.outputs[3]];
      var n = Math.min(r.enc.ids.length, MAXLEN - 2), out = '', last = 0, sents = [];
      for (var i = 0; i < n; i++) {
        var end = r.enc.ends[i] + 1;   // 這個 token 在原文的結束（不含）
        var lab = post ? POST[post.data[i + 1]] || '' : '';
        var sb = seg ? !!seg.data[i + 1] : false;
        // 只在 token 結束是字的邊界時加標點（英文 token 可能只是字的一部分）
        var nextCh = text.charAt(end);
        if (lab && nextCh && /[a-z0-9]/i.test(nextCh) && /[a-z0-9]/i.test(text.charAt(end - 1))) lab = '';
        out += text.slice(last, end) + lab; last = end;
        if (sb) sents.push({ end: end, out: out.length });
      }
      out += text.slice(last);
      return { text: out, sents: sents, ms: r.ms, covered: r.enc.ends[n - 1] + 1 };
    });
  }
  self.MTPunct = { load: load, punctuate: punctuate, raw: raw, isCached: isCached, clearCache: clearCache, state: P, SIZE_MB: 233 };
})();
