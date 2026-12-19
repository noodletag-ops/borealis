// Borealis Lite engine — a service-worker-free proxy that runs entirely in the
// page. It is used by the single-file build (standalone/borealis.html), where
// there is no /sw.js to register.
//
// How it works:
//   1. The page fetches the target HTML with the same Epoxy/Wisp transport the
//      normal proxy uses.
//   2. CSS, scripts, modules and style URLs are fetched through the transport
//      and inlined or turned into blob/data URLs.
//   3. The result is rendered in a sandboxed iframe with a strict CSP, so the
//      frame cannot make direct network requests. A small runtime injected in
//      the frame routes fetch, XHR, links, forms, images and dynamic resources
//      back to the parent page over postMessage.
(function () {
  'use strict';

  function resolveUrl(url, base) {
    try { return new URL(String(url), base || undefined).href; }
    catch (e) { return String(url); }
  }

  function bytesOf(body) {
    if (!body) return new Uint8Array(0);
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (typeof body === 'string') return new TextEncoder().encode(body);
    return new Uint8Array(0);
  }

  function toBase64(bytes) {
    var s = '';
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(s);
  }

  function fromBase64(b64) {
    var bin = atob(b64 || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function getHeader(headers, name) {
    name = name.toLowerCase();
    for (var i = 0; i < (headers || []).length; i++) {
      if (String(headers[i][0]).toLowerCase() === name) return String(headers[i][1]);
    }
    return null;
  }

  function decodeText(bytes, contentType) {
    var charset = 'utf-8';
    var m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType || '');
    if (m) charset = m[1];
    try { return new TextDecoder(charset).decode(bytes); }
    catch (e) { return new TextDecoder('utf-8').decode(bytes); }
  }

  function mimeOf(headers) {
    return (getHeader(headers, 'content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  }

  function isHtmlMime(mime) {
    return mime === 'text/html' || mime === 'application/xhtml+xml';
  }

  function guessMime(url, fallback) {
    var ext = '';
    try { ext = (new URL(url).pathname.match(/\.([a-z0-9]+)$/i) || [])[1] || ''; } catch (e) {}
    ext = ext.toLowerCase();
    var map = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif',
      woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
      css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
      mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav'
    };
    return map[ext] || fallback || 'application/octet-stream';
  }

  async function replaceAsync(str, regex, fn) {
    var tasks = [];
    str.replace(regex, function () {
      var args = Array.prototype.slice.call(arguments);
      var offset = args[args.length - 2];
      var whole = args[0];
      tasks.push(Promise.resolve(fn.apply(null, args)).then(function (r) {
        return { offset: offset, whole: whole, result: r };
      }));
      return whole;
    });
    if (!tasks.length) return str;
    var results = await Promise.all(tasks);
    var out = '';
    var last = 0;
    for (var i = 0; i < results.length; i++) {
      var item = results[i];
      if (item.offset < last) continue;
      out += str.slice(last, item.offset) + (item.result == null ? item.whole : item.result);
      last = item.offset + item.whole.length;
    }
    return out + str.slice(last);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---------------------------------------------------------------------------
  // Cookie jar (simple host/path jar shared by all frames)
  // ---------------------------------------------------------------------------
  function CookieJar() {
    this.hosts = new Map();
  }
  CookieJar.prototype._host = function (url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
  };
  CookieJar.prototype.setFromHeaders = function (url, headers) {
    var host = this._host(url);
    var path = '/';
    try { path = new URL(url).pathname || '/'; } catch (e) {}
    for (var i = 0; i < (headers || []).length; i++) {
      if (String(headers[i][0]).toLowerCase() !== 'set-cookie') continue;
      var raw = String(headers[i][1]);
      var parts = raw.split(';');
      var nv = parts.shift() || '';
      var eq = nv.indexOf('=');
      if (eq < 0) continue;
      var name = nv.slice(0, eq).trim();
      var value = nv.slice(eq + 1).trim();
      var domain = host;
      var cpath = path.replace(/\/[^/]*$/, '/') || '/';
      var expired = false;
      for (var j = 0; j < parts.length; j++) {
        var attr = parts[j].trim();
        var ai = attr.indexOf('=');
        var an = (ai < 0 ? attr : attr.slice(0, ai)).trim().toLowerCase();
        var av = ai < 0 ? '' : attr.slice(ai + 1).trim();
        if (an === 'domain' && av) domain = av.replace(/^\./, '').toLowerCase();
        else if (an === 'path' && av) cpath = av;
        else if (an === 'max-age' && Number(av) <= 0) expired = true;
        else if (an === 'expires') {
          var t = Date.parse(av);
          if (!isNaN(t) && t <= Date.now()) expired = true;
        }
      }
      if (!name) continue;
      if (!this.hosts.has(domain)) this.hosts.set(domain, new Map());
      var map = this.hosts.get(domain);
      var key = cpath + '\u0000' + name;
      if (expired) map.delete(key);
      else map.set(key, { name: name, value: value, path: cpath });
    }
  };
  CookieJar.prototype.header = function (url) {
    var host = this._host(url);
    var path = '/';
    try { path = new URL(url).pathname || '/'; } catch (e) {}
    var out = [];
    this.hosts.forEach(function (map, domain) {
      if (!(host === domain || host.endsWith('.' + domain))) return;
      map.forEach(function (c) {
        if (c.path && path.indexOf(c.path) !== 0) return;
        out.push(c.name + '=' + c.value);
      });
    });
    return out.join('; ');
  };

  // ---------------------------------------------------------------------------
  // Runtime injected into every proxied frame. Must be fully self-contained.
  // ---------------------------------------------------------------------------
  function liteRuntimeMain(cfg) {
    'use strict';
    var PAGE_URL = cfg.url;
    var BASE_URL = cfg.base || cfg.url;
    var rpcSeq = 0;
    var rpcPending = new Map();

    function abs(u, base) {
      try { return new URL(String(u), base || BASE_URL).href; }
      catch (e) { return String(u); }
    }
    function rpc(type, payload) {
      return new Promise(function (resolve, reject) {
        var id = ++rpcSeq;
        rpcPending.set(id, { resolve: resolve, reject: reject });
        var msg = { __borealis: 'rpc', id: id, type: type };
        if (payload) for (var k in payload) if (Object.prototype.hasOwnProperty.call(payload, k)) msg[k] = payload[k];
        try { parent.postMessage(msg, '*'); }
        catch (e) { rpcPending.delete(id); reject(e); }
      });
    }
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || d.__borealis !== 'rpc-response' || e.source !== parent) return;
      var p = rpcPending.get(d.id);
      if (!p) return;
      rpcPending.delete(d.id);
      if (d.ok) p.resolve(d.data);
      else p.reject(new Error(d.error || 'Request failed'));
    });

    function b64ToBytes(b64) {
      var bin = atob(b64 || '');
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }
    function bytesToB64(u8) {
      var s = '';
      var step = 0x8000;
      for (var i = 0; i < u8.length; i += step) s += String.fromCharCode.apply(null, u8.subarray(i, i + step));
      return btoa(s);
    }
    function headersToArray(h) {
      if (!h) return [];
      if (Array.isArray(h)) return h.map(function (p) { return [String(p[0]), String(p[1])]; });
      if (typeof Headers !== 'undefined' && h instanceof Headers) return Array.from(h.entries());
      var out = [];
      for (var k in h) if (Object.prototype.hasOwnProperty.call(h, k)) out.push([k, String(h[k])]);
      return out;
    }
    async function serializeBody(body) {
      if (body == null) return null;
      if (typeof body === 'string') return bytesToB64(new TextEncoder().encode(body));
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return bytesToB64(new TextEncoder().encode(body.toString()));
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        var sp = new URLSearchParams();
        body.forEach(function (v, k) { sp.append(k, typeof v === 'string' ? v : (v && v.name ? v.name : '')); });
        return bytesToB64(new TextEncoder().encode(sp.toString()));
      }
      if (body instanceof ArrayBuffer) return bytesToB64(new Uint8Array(body));
      if (ArrayBuffer.isView(body)) return bytesToB64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      if (typeof Blob !== 'undefined' && body instanceof Blob) return bytesToB64(new Uint8Array(await body.arrayBuffer()));
      return bytesToB64(new TextEncoder().encode(String(body)));
    }
    function headerValue(headers, name) {
      name = name.toLowerCase();
      for (var i = 0; i < headers.length; i++) if (String(headers[i][0]).toLowerCase() === name) return headers[i][1];
      return null;
    }

    // ---- fetch shim -------------------------------------------------------
    var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
    window.fetch = function (input, init) {
      init = init || {};
      var rawUrl = typeof input === 'string' ? input : (input && input.url) || String(input);
      var url = abs(rawUrl);
      if (/^(blob:|data:)/i.test(url) && nativeFetch) return nativeFetch(input, init);
      var method = String(init.method || (input && input.method) || 'GET').toUpperCase();
      var reqHeaders = init.headers || (input && input.headers) || [];
      var signal = init.signal;
      return new Promise(function (resolve, reject) {
        if (signal && signal.aborted) return reject(new DOMException('The operation was aborted.', 'AbortError'));
        serializeBody(init.body).then(function (bodyB64) {
          return rpc('fetch', { url: url, method: method, headers: headersToArray(reqHeaders), bodyB64: bodyB64 });
        }).then(function (res) {
          var bytes = res.bodyB64 ? b64ToBytes(res.bodyB64) : new Uint8Array(0);
          var hdrs = new Headers();
          (res.headers || []).forEach(function (pair) { try { hdrs.append(pair[0], pair[1]); } catch (e) {} });
          var nullBody = method === 'HEAD' || res.status === 204 || res.status === 205 || res.status === 304;
          var resp;
          try {
            resp = new Response(nullBody ? null : bytes, { status: res.status, statusText: res.statusText || '', headers: hdrs });
          } catch (e) {
            resp = new Response(nullBody ? null : bytes, { status: 200, statusText: res.statusText || '', headers: hdrs });
          }
          try { Object.defineProperty(resp, 'url', { value: res.finalUrl || res.url || url }); } catch (e) {}
          resolve(resp);
        }, reject);
      });
    };

    // ---- XMLHttpRequest shim ---------------------------------------------
    function LiteXHR() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = '';
      this.responseText = '';
      this.response = null;
      this.responseType = '';
      this.responseURL = '';
      this.timeout = 0;
      this.withCredentials = false;
      this.upload = { addEventListener: function () {}, removeEventListener: function () {} };
      this._listeners = {};
      this._reqHeaders = [];
      this._resHeaders = {};
      this._aborted = false;
    }
    LiteXHR.prototype.addEventListener = function (type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    };
    LiteXHR.prototype.removeEventListener = function (type, fn) {
      var list = this._listeners[type];
      if (!list) return;
      var i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
    LiteXHR.prototype._emit = function (type) {
      var ev = { type: type, target: this, currentTarget: this, lengthComputable: false, loaded: 0, total: 0 };
      try { if (typeof this['on' + type] === 'function') this['on' + type](ev); } catch (e) {}
      var list = (this._listeners[type] || []).slice();
      for (var i = 0; i < list.length; i++) { try { list[i].call(this, ev); } catch (e) {} }
    };
    LiteXHR.prototype.open = function (method, url) {
      this._method = String(method || 'GET').toUpperCase();
      this._url = abs(url);
      this.readyState = 1;
      this._emit('readystatechange');
    };
    LiteXHR.prototype.setRequestHeader = function (k, v) { this._reqHeaders.push([String(k), String(v)]); };
    LiteXHR.prototype.getResponseHeader = function (name) {
      var v = this._resHeaders[String(name).toLowerCase()];
      return v == null ? null : v;
    };
    LiteXHR.prototype.getAllResponseHeaders = function () {
      var lines = [];
      for (var k in this._resHeaders) if (Object.prototype.hasOwnProperty.call(this._resHeaders, k)) lines.push(k + ': ' + this._resHeaders[k]);
      return lines.join('\r\n');
    };
    LiteXHR.prototype.overrideMimeType = function () {};
    LiteXHR.prototype.abort = function () { this._aborted = true; };
    LiteXHR.prototype.send = function (body) {
      var self = this;
      if (this._aborted) return;
      this._emit('loadstart');
      serializeBody(body).then(function (bodyB64) {
        return rpc('fetch', { url: self._url, method: self._method || 'GET', headers: self._reqHeaders, bodyB64: bodyB64 });
      }).then(function (res) {
        if (self._aborted) return;
        self.status = res.status;
        self.statusText = res.statusText || '';
        self.responseURL = res.finalUrl || res.url || self._url;
        (res.headers || []).forEach(function (pair) {
          var k = String(pair[0]).toLowerCase();
          self._resHeaders[k] = self._resHeaders[k] ? self._resHeaders[k] + ', ' + pair[1] : String(pair[1]);
        });
        var bytes = res.bodyB64 ? b64ToBytes(res.bodyB64) : new Uint8Array(0);
        var mime = self._resHeaders['content-type'] || '';
        if (self.responseType === 'arraybuffer') self.response = bytes.buffer;
        else if (self.responseType === 'blob') self.response = new Blob([bytes], { type: mime });
        else if (self.responseType === 'json') { try { self.response = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { self.response = null; } }
        else {
          self.responseText = new TextDecoder().decode(bytes);
          self.response = self.responseText;
        }
        self.readyState = 4;
        self._emit('readystatechange');
        self._emit('load');
        self._emit('loadend');
      }, function (err) {
        if (self._aborted) return;
        self.readyState = 4;
        self._emit('readystatechange');
        self._emit('error');
        self._emit('loadend');
      });
    };
    try { window.XMLHttpRequest = LiteXHR; } catch (e) {}

    // ---- environment shims ------------------------------------------------
    try { Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true }); } catch (e) {}
    try { Object.defineProperty(navigator, 'sendBeacon', { value: function () { return false; }, configurable: true }); } catch (e) {}
    try {
      var cookieJar = {};
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        get: function () {
          var out = [];
          for (var k in cookieJar) if (Object.prototype.hasOwnProperty.call(cookieJar, k)) out.push(k + '=' + cookieJar[k]);
          return out.join('; ');
        },
        set: function (v) {
          var str = String(v);
          var parts = str.split(';');
          var nv = parts.shift() || '';
          var eq = nv.indexOf('=');
          if (eq < 0) return;
          var name = nv.slice(0, eq).trim();
          var val = nv.slice(eq + 1).trim();
          var expired = /max-age\s*=\s*0\b/i.test(parts.join(';'));
          for (var i = 0; i < parts.length; i++) {
            var p = parts[i].trim().toLowerCase();
            if (p.indexOf('expires=') === 0) {
              var t = Date.parse(parts[i].trim().slice(8));
              if (!isNaN(t) && t <= Date.now()) expired = true;
            }
          }
          if (expired) delete cookieJar[name]; else cookieJar[name] = val;
        }
      });
    } catch (e) {}
    function MemoryStorage() { this._data = {}; }
    MemoryStorage.prototype.getItem = function (k) { return Object.prototype.hasOwnProperty.call(this._data, k) ? this._data[k] : null; };
    MemoryStorage.prototype.setItem = function (k, v) { this._data[String(k)] = String(v); };
    MemoryStorage.prototype.removeItem = function (k) { delete this._data[String(k)]; };
    MemoryStorage.prototype.clear = function () { this._data = {}; };
    MemoryStorage.prototype.key = function (i) { return Object.keys(this._data)[i] || null; };
    Object.defineProperty(MemoryStorage.prototype, 'length', { get: function () { return Object.keys(this._data).length; } });
    try { Object.defineProperty(window, 'localStorage', { value: new MemoryStorage(), configurable: true }); } catch (e) {}
    try { Object.defineProperty(window, 'sessionStorage', { value: new MemoryStorage(), configurable: true }); } catch (e) {}

    window.open = function (url) {
      if (url) rpc('navigate', { url: abs(url) }).catch(function () {});
      return window;
    };
    ['pushState', 'replaceState'].forEach(function (name) {
      var orig = history[name];
      history[name] = function (state, title, url) {
        if (url != null) {
          PAGE_URL = abs(url);
          BASE_URL = PAGE_URL;
          rpc('urlchange', { url: PAGE_URL, method: name }).catch(function () {});
        }
        try { return orig.call(history, state, title, url == null ? undefined : PAGE_URL); }
        catch (e) {
          try { return orig.call(history, state, title); } catch (e2) {}
        }
      };
    });

    // ---- resource handling ------------------------------------------------
    var _setAttribute = Element.prototype.setAttribute;
    var _removeAttribute = Element.prototype.removeAttribute;
    var _getAttribute = Element.prototype.getAttribute;
    var _hasAttribute = Element.prototype.hasAttribute;
    var _createElement = Document.prototype.createElement;
    var _createObjectURL = URL.createObjectURL.bind(URL);

    var blobCache = new Map();
    function fetchBytes(url) {
      return rpc('fetch', { url: abs(url), method: 'GET', headers: [['accept', '*/*'], ['referer', PAGE_URL]], bodyB64: null });
    }
    function blobUrlFor(url) {
      url = abs(url);
      if (!blobCache.has(url)) {
        var p = fetchBytes(url).then(function (res) {
          if (res.status < 200 || res.status >= 400) throw new Error('HTTP ' + res.status);
          var bytes = res.bodyB64 ? b64ToBytes(res.bodyB64) : new Uint8Array(0);
          var mime = (headerValue(res.headers || [], 'content-type') || 'application/octet-stream').split(';')[0].trim();
          return _createObjectURL(new Blob([bytes], { type: mime }));
        });
        p.catch(function () { blobCache.delete(url); });
        blobCache.set(url, p);
      }
      return blobCache.get(url);
    }
    function parseSrcset(value) {
      return String(value || '').split(',').map(function (part) {
        var bits = part.trim().split(/\s+/);
        var u = bits.shift();
        return { url: u, desc: bits.join(' ') };
      }).filter(function (x) { return !!x.url; });
    }
    function rewriteSrcsetAbs(value) {
      return parseSrcset(value).map(function (x) {
        if (/^(data:|blob:)/i.test(x.url)) return x.url + (x.desc ? ' ' + x.desc : '');
        return abs(x.url) + (x.desc ? ' ' + x.desc : '');
      }).join(', ');
    }

    var queuedResources = new WeakSet();
    function queueHydrate(el) {
      if (!el || !el.tagName || queuedResources.has(el)) return;
      queuedResources.add(el);
      Promise.resolve().then(function () { hydrateElement(el); }).catch(function () {});
    }
    async function hydrateElement(el) {
      try {
        var tag = el.tagName;
        var src = _getAttribute.call(el, 'data-bl-src');
        if (src) {
          if (tag === 'SCRIPT') {
            var sres = await fetchBytes(src);
            var code = new TextDecoder().decode(b64ToBytes(sres.bodyB64 || ''));
            var surl = _createObjectURL(new Blob([code], { type: 'text/javascript' }));
            _removeAttribute.call(el, 'data-bl-src');
            _setAttribute.call(el, 'src', surl);
            return;
          }
          var burl = await blobUrlFor(src);
          _removeAttribute.call(el, 'data-bl-src');
          _setAttribute.call(el, 'src', burl);
        }
        var poster = _getAttribute.call(el, 'data-bl-poster');
        if (poster) {
          var purl = await blobUrlFor(poster);
          _removeAttribute.call(el, 'data-bl-poster');
          _setAttribute.call(el, 'poster', purl);
        }
        var srcset = _getAttribute.call(el, 'data-bl-srcset');
        if (srcset) {
          var parts = parseSrcset(srcset);
          var urls = await Promise.all(parts.map(function (x) { return /^(blob:|data:)/i.test(x.url) ? Promise.resolve(x.url) : blobUrlFor(x.url); }));
          _removeAttribute.call(el, 'data-bl-srcset');
          _setAttribute.call(el, 'srcset', urls.map(function (u, i) { return u + (parts[i].desc ? ' ' + parts[i].desc : ''); }).join(', '));
        }
        var styleHref = _getAttribute.call(el, 'data-bl-style-href');
        if (styleHref) {
          var cres = await rpc('css', { url: styleHref, base: BASE_URL });
          var styleEl = _createElement.call(document, 'style');
          styleEl.textContent = (cres && cres.css) || '';
          _removeAttribute.call(el, 'data-bl-style-href');
          if (el.parentNode) el.parentNode.insertBefore(styleEl, el.nextSibling);
          if (el.parentNode) el.parentNode.removeChild(el);
        }
        var scriptSrc = _getAttribute.call(el, 'data-bl-script-src');
        if (scriptSrc) {
          var scRes = await fetchBytes(scriptSrc);
          var scCode = new TextDecoder().decode(b64ToBytes(scRes.bodyB64 || ''));
          var scUrl = _createObjectURL(new Blob([scCode], { type: 'text/javascript' }));
          _removeAttribute.call(el, 'data-bl-script-src');
          _setAttribute.call(el, 'src', scUrl);
        }
      } catch (e) {}
    }

    function handleElement(el) {
      if (!el || el.nodeType !== 1) return;
      var tag = el.tagName;
      if (_hasAttribute.call(el, 'data-bl-src') || _hasAttribute.call(el, 'data-bl-srcset') || _hasAttribute.call(el, 'data-bl-poster') || _hasAttribute.call(el, 'data-bl-style-href') || _hasAttribute.call(el, 'data-bl-script-src')) {
        queueHydrate(el);
      }
      // Catch resources written with a plain src/href after load.
      if (tag === 'IMG' || tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'LINK' || tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE' || tag === 'TRACK' || tag === 'INPUT') {
        var src = _getAttribute.call(el, 'src');
        if (src && !/^(blob:|data:|about:)/i.test(src)) {
          if (tag === 'SCRIPT') {
            _removeAttribute.call(el, 'src');
            _setAttribute.call(el, 'data-bl-script-src', abs(src));
            queueHydrate(el);
          } else if (tag === 'IFRAME') {
            _removeAttribute.call(el, 'src');
            placeholderIframe(el);
          } else if (tag === 'LINK') {
            // handled by href below
          } else {
            _removeAttribute.call(el, 'src');
            _setAttribute.call(el, 'data-bl-src', abs(src));
            queueHydrate(el);
          }
        }
        var srcset = _getAttribute.call(el, 'srcset');
        if (srcset && !/blob:|data:/i.test(srcset)) {
          _removeAttribute.call(el, 'srcset');
          _setAttribute.call(el, 'data-bl-srcset', rewriteSrcsetAbs(srcset));
          queueHydrate(el);
        }
        var poster = _getAttribute.call(el, 'poster');
        if (poster && !/^(blob:|data:)/i.test(poster)) {
          _removeAttribute.call(el, 'poster');
          _setAttribute.call(el, 'data-bl-poster', abs(poster));
          queueHydrate(el);
        }
        if (tag === 'LINK') {
          var rel = (_getAttribute.call(el, 'rel') || '').toLowerCase();
          var href = _getAttribute.call(el, 'href');
          if (rel.indexOf('stylesheet') !== -1 && href && !/^(blob:|data:)/i.test(href)) {
            _removeAttribute.call(el, 'href');
            _setAttribute.call(el, 'data-bl-style-href', abs(href));
            queueHydrate(el);
          }
        }
      }
      var style = _getAttribute.call(el, 'style');
      if (style && /url\s*\(/i.test(style) && !/\((?:["']?)(blob:|data:)/i.test(style)) {
        var target = el;
        rpc('css', { text: style, base: BASE_URL }).then(function (res) {
          if (res && res.css) _setAttribute.call(target, 'style', res.css);
        }).catch(function () {});
      }
    }

    function placeholderIframe(el) {
      try {
        _setAttribute.call(el, 'srcdoc', '<!doctype html><body style="margin:0;padding:12px;font:13px system-ui;background:#111;color:#bbb">Embedded frames are not available in single-file mode.</body>');
      } catch (e) {}
    }

    function scan(root) {
      if (!root || root.nodeType !== 1) return;
      handleElement(root);
      if (root.querySelectorAll) {
        var list = root.querySelectorAll('img,script,iframe,link,video,audio,source,track,input,[data-bl-src],[data-bl-srcset],[data-bl-poster],[data-bl-style-href],[data-bl-script-src],[style]');
        for (var i = 0; i < list.length; i++) handleElement(list[i]);
      }
    }

    // Intercept property setters that would otherwise start a direct request.
    function interceptProp(ctor, prop, kind) {
      if (!ctor || !ctor.prototype) return;
      var d = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
      if (!d || !d.set) return;
      try {
        Object.defineProperty(ctor.prototype, prop, {
          configurable: true,
          enumerable: d.enumerable,
          get: function () { return d.get.call(this); },
          set: function (v) {
            var s = String(v);
            if (!s || /^(blob:|data:|about:)/i.test(s)) return d.set.call(this, s);
            if (kind === 'src') {
              _removeAttribute.call(this, 'src');
              _setAttribute.call(this, 'data-bl-src', abs(s));
              queueHydrate(this);
            } else if (kind === 'srcset') {
              _removeAttribute.call(this, 'srcset');
              _setAttribute.call(this, 'data-bl-srcset', rewriteSrcsetAbs(s));
              queueHydrate(this);
            } else if (kind === 'poster') {
              _removeAttribute.call(this, 'poster');
              _setAttribute.call(this, 'data-bl-poster', abs(s));
              queueHydrate(this);
            } else if (kind === 'script') {
              _removeAttribute.call(this, 'src');
              _setAttribute.call(this, 'data-bl-script-src', abs(s));
              queueHydrate(this);
            } else if (kind === 'stylesheet') {
              _removeAttribute.call(this, 'href');
              _setAttribute.call(this, 'data-bl-style-href', abs(s));
              queueHydrate(this);
            } else if (kind === 'iframe') {
              placeholderIframe(this);
            }
          }
        });
      } catch (e) {}
    }
    if (window.HTMLImageElement) {
      interceptProp(HTMLImageElement, 'src', 'src');
      interceptProp(HTMLImageElement, 'srcset', 'srcset');
    }
    if (window.HTMLScriptElement) interceptProp(HTMLScriptElement, 'src', 'script');
    if (window.HTMLIFrameElement) interceptProp(HTMLIFrameElement, 'src', 'iframe');
    if (window.HTMLMediaElement) {
      interceptProp(HTMLMediaElement, 'src', 'src');
      interceptProp(HTMLMediaElement, 'poster', 'poster');
    }
    if (window.HTMLSourceElement) interceptProp(HTMLSourceElement, 'src', 'src');
    if (window.HTMLTrackElement) interceptProp(HTMLTrackElement, 'src', 'src');
    if (window.HTMLLinkElement) interceptProp(HTMLLinkElement, 'href', 'stylesheet');

    // ---- link + form interception ----------------------------------------
    document.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var node = e.target;
      var a = null;
      while (node && node !== document) {
        if (node.tagName === 'A' || node.tagName === 'AREA') { a = node; break; }
        node = node.parentNode;
      }
      if (!a) return;
      var href = _getAttribute.call(a, 'href');
      if (href == null) return;
      var low = href.trim().toLowerCase();
      if (!low || low.charAt(0) === '#' || /^(javascript:|mailto:|tel:|data:|blob:)/i.test(low)) return;
      e.preventDefault();
      e.stopPropagation();
      if (low.indexOf('about:') === 0) return;
      rpc('navigate', { url: abs(href) }).catch(function () {});
    }, true);

    document.addEventListener('submit', function (e) {
      var form = e.target;
      if (!form || form.tagName !== 'FORM') return;
      e.preventDefault();
      e.stopPropagation();
      try {
        var method = String(_getAttribute.call(form, 'method') || 'GET').toUpperCase();
        var action = abs(_getAttribute.call(form, 'action') || PAGE_URL);
        var data = new FormData(form);
        var sp = new URLSearchParams();
        data.forEach(function (v, k) { if (typeof v === 'string') sp.append(k, v); });
        if (method === 'GET') {
          var u = new URL(action);
          sp.forEach(function (v, k) { u.searchParams.append(k, v); });
          rpc('navigate', { url: u.href }).catch(function () {});
        } else {
          var bytes = new TextEncoder().encode(sp.toString());
          rpc('submit', { url: action, method: method, contentType: 'application/x-www-form-urlencoded', bodyB64: bytesToB64(bytes) }).catch(function () {});
        }
      } catch (err) {}
    }, true);

    // ---- start ------------------------------------------------------------
    function boot() {
      scan(document.documentElement);
      if (typeof MutationObserver !== 'undefined') {
        var mo = new MutationObserver(function (mutations) {
          for (var i = 0; i < mutations.length; i++) {
            var m = mutations[i];
            if (m.type === 'childList') {
              for (var j = 0; j < m.addedNodes.length; j++) {
                if (m.addedNodes[j].nodeType === 1) scan(m.addedNodes[j]);
              }
            } else if (m.type === 'attributes') {
              handleElement(m.target);
            }
          }
        });
        mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href', 'srcset', 'poster', 'style', 'data-bl-src'] });
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }

  // ---------------------------------------------------------------------------
  // Parent-side controller
  // ---------------------------------------------------------------------------
  function Frame(controller, el) {
    this.controller = controller;
    this.el = el;
    this.url = '';
    this.title = '';
    this.token = 0;
    this.cache = { bin: new Map(), css: new Map(), modules: new Map() };
    try { el.dataset.liteEngine = '1'; } catch (e) {}
    el.__liteFrame = this;
  }

  Frame.prototype.noteUrl = function (url) {
    if (!url) return;
    var abs = resolveUrl(url, this.url || undefined);
    if (/^https?:/i.test(abs) && abs !== this.url) {
      this.url = abs;
      this.el.__liteUrl = abs;
    }
  };

  Frame.prototype.go = async function (url, opts) {
    opts = opts || {};
    var target = resolveUrl(url, this.url || undefined);
    var token = ++this.token;
    if (!/^https?:/i.test(target)) {
      this._renderMini('Unsupported address', 'This address cannot be opened in the proxy view.');
      return;
    }
    var res;
    try {
      res = await this.controller.loadPage(this, target, opts);
    } catch (err) {
      if (token !== this.token) return;
      this._renderMini('Could not load page', (err && err.message) || String(err));
      return;
    }
    if (token !== this.token) return;
    var finalUrl = res.finalUrl || target;
    this.url = finalUrl;
    this.el.__liteUrl = finalUrl;
    var mime = mimeOf(res.headers);
    var headText = decodeText(res.body.slice(0, 256), 'utf-8');
    var looksHtml = isHtmlMime(mime) || (!mime && /^\s*<(?:!doctype|html|head|body|meta|div)/i.test(headText));
    try {
      if (looksHtml) {
        var html = decodeText(res.body, getHeader(res.headers, 'content-type'));
        var out = await this.controller.buildDocument(this, html, finalUrl, res);
        if (token !== this.token) return;
        this.title = out.title || '';
        this.el.__liteTitle = this.title;
        this.el.srcdoc = out.html;
      } else {
        var page = this.controller.buildNonHtml(res, finalUrl);
        if (token !== this.token) return;
        this.title = page.title;
        this.el.__liteTitle = page.title;
        this.el.srcdoc = page.html;
      }
    } catch (err) {
      if (token !== this.token) return;
      this._renderMini('Could not prepare page', (err && err.message) || String(err));
    }
  };

  Frame.prototype.submitForm = async function (msg) {
    var body = msg.bodyB64 ? fromBase64(msg.bodyB64) : null;
    await this.go(msg.url, {
      method: msg.method || 'POST',
      body: body,
      contentType: msg.contentType || 'application/x-www-form-urlencoded'
    });
  };

  Frame.prototype.back = function () {};
  Frame.prototype.forward = function () {};
  Frame.prototype.reload = function () {
    if (this.url) this.go(this.url);
  };

  Frame.prototype._renderMini = function (title, message) {
    this.title = title || '';
    this.el.__liteTitle = this.title;
    var safe = escapeHtml(message || '');
    this.el.srcdoc = '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(title || 'Error') + '</title></head>' +
      '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#08080a;color:#e6dde0;font:15px system-ui,sans-serif;text-align:center;padding:24px">' +
      '<div><div style="font-size:17px;font-weight:600;margin-bottom:8px">' + escapeHtml(title || 'Error') + '</div>' +
      '<div style="color:#9d969a;max-width:520px;word-break:break-word">' + safe + '</div></div></body></html>';
  };

  function Controller(options) {
    options = options || {};
    this.transport = options.transport;
    this.frames = [];
    this.cookies = new CookieJar();
    this._listener = this._handleMessage.bind(this);
    window.addEventListener('message', this._listener);
    this.ready = Promise.resolve();
  }

  Controller.prototype.wait = function () { return this.ready; };

  Controller.prototype.createFrame = function (el) {
    var frame = new Frame(this, el);
    this.frames.push(frame);
    return frame;
  };

  Controller.prototype.destroy = function () {
    try { window.removeEventListener('message', this._listener); } catch (e) {}
  };

  Controller.prototype._handleMessage = function (event) {
    var data = event.data;
    if (!data || data.__borealis !== 'rpc') return;
    var frame = null;
    for (var i = 0; i < this.frames.length; i++) {
      if (this.frames[i].el && this.frames[i].el.contentWindow === event.source) { frame = this.frames[i]; break; }
    }
    if (!frame) return;
    var source = event.source;
    var id = data.id;
    var self = this;
    var reply = function (ok, payload) {
      var msg = { __borealis: 'rpc-response', id: id, ok: ok };
      if (payload) for (var k in payload) if (Object.prototype.hasOwnProperty.call(payload, k)) msg[k] = payload[k];
      try { source.postMessage(msg, '*'); } catch (e) {}
    };
    this._dispatch(frame, data).then(function (result) {
      reply(true, { data: result || {} });
    }, function (err) {
      reply(false, { error: (err && err.message) || String(err) });
    });
  };

  Controller.prototype._dispatch = async function (frame, msg) {
    switch (msg.type) {
      case 'fetch': return await this.fetchRpc(frame, msg);
      case 'navigate': await frame.go(msg.url, { referer: frame.url || undefined }); return {};
      case 'submit': await frame.submitForm(msg); return {};
      case 'css': {
        var base = msg.base || frame.url || undefined;
        if (msg.text != null) return { css: await rewriteCss(frame, msg.text, base) };
        if (msg.url) return { css: await fetchCss(frame, msg.url, base) };
        return { css: '' };
      }
      case 'urlchange': frame.noteUrl(msg.url); return {};
      default: throw new Error('Unknown action ' + msg.type);
    }
  };

  Controller.prototype.request = async function (url, opts) {
    opts = opts || {};
    var currentUrl = resolveUrl(url);
    var method = String(opts.method || 'GET').toUpperCase();
    var headers = (opts.headers || []).map(function (p) { return [String(p[0]), String(p[1])]; });
    var body = opts.body || null;
    for (var hop = 0; hop < 8; hop++) {
      var outHeaders = headers.filter(function (h) { return h[0].toLowerCase() !== 'cookie'; });
      var hasCookie = headers.some(function (h) { return h[0].toLowerCase() === 'cookie'; });
      if (!hasCookie) {
        var cookie = this.cookies.header(currentUrl);
        if (cookie) outHeaders.push(['cookie', cookie]);
      }
      var payload = null;
      if (body && body.length) {
        payload = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      }
      var res;
      try {
        res = await this.transport.request(new URL(currentUrl), method, payload, outHeaders, undefined);
      } catch (err) {
        throw new Error('Request failed: ' + ((err && err.message) || String(err)));
      }
      var resHeaders = (res.headers || []).map(function (h) { return [String(h[0]), String(h[1])]; });
      this.cookies.setFromHeaders(currentUrl, resHeaders);
      var status = res.status | 0;
      var location = getHeader(resHeaders, 'location');
      if (status >= 300 && status < 400 && status !== 304 && location) {
        var next = resolveUrl(location, currentUrl);
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET';
          body = null;
          headers = headers.filter(function (h) { return !/^content-/i.test(h[0]); });
        }
        currentUrl = next;
        continue;
      }
      var bytes;
      if (res.body && typeof res.body.getReader === 'function') {
        bytes = new Uint8Array(await new Response(res.body).arrayBuffer());
      } else {
        bytes = bytesOf(res.body);
      }
      var keptHeaders = resHeaders.filter(function (h) {
        var k = h[0].toLowerCase();
        return k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding' && k !== 'connection';
      });
      return {
        status: status,
        statusText: res.statusText || '',
        headers: keptHeaders,
        body: bytes,
        url: currentUrl,
        finalUrl: currentUrl,
        contentType: getHeader(resHeaders, 'content-type') || ''
      };
    }
    throw new Error('Too many redirects');
  };

  Controller.prototype.fetchRpc = async function (frame, msg) {
    var url = resolveUrl(msg.url, frame.url || undefined);
    if (!/^https?:/i.test(url)) throw new Error('Unsupported URL');
    if (typeof adBlockEnabled !== 'undefined' && adBlockEnabled && typeof isAdUrl === 'function' && isAdUrl(url)) {
      return { status: 204, statusText: 'No Content', headers: [['content-type', 'text/plain']], bodyB64: '', url: url, finalUrl: url };
    }
    var headers = [];
    var skip = { host: 1, 'content-length': 1, connection: 1, cookie: 1, 'user-agent': 1, 'accept-encoding': 1 };
    var hasAccept = false, hasReferer = false, hasOrigin = false;
    for (var i = 0; i < (msg.headers || []).length; i++) {
      var pair = msg.headers[i];
      var k = String(pair[0]).toLowerCase();
      if (skip[k]) continue;
      if (k === 'referer' || k === 'referrer') { hasReferer = true; headers.push(['referer', String(pair[1])]); continue; }
      if (k === 'accept') hasAccept = true;
      if (k === 'origin') hasOrigin = true;
      headers.push([String(pair[0]), String(pair[1])]);
    }
    if (!hasAccept) headers.push(['accept', '*/*']);
    if (!hasReferer && frame.url) headers.push(['referer', frame.url]);
    var method = String(msg.method || 'GET').toUpperCase();
    var body = msg.bodyB64 ? fromBase64(msg.bodyB64) : null;
    var res = await this.request(url, { method: method, headers: headers, body: body });
    return {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      bodyB64: toBase64(res.body),
      url: res.url,
      finalUrl: res.finalUrl
    };
  };

  Controller.prototype.loadPage = function (frame, url, opts) {
    var headers = [
      ['accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'],
      ['accept-language', 'en-US,en;q=0.9']
    ];
    if (opts.referer) headers.push(['referer', opts.referer]);
    if (opts.contentType) headers.push(['content-type', opts.contentType]);
    return this.request(url, { method: opts.method || 'GET', headers: headers, body: opts.body || null });
  };

  // ---------------------------------------------------------------------------
  // CSS rewriting
  // ---------------------------------------------------------------------------
  async function fetchBinary(frame, url, referer) {
    url = resolveUrl(url, referer);
    var cache = frame.cache.bin;
    if (!cache.has(url)) {
      var headers = [['accept', '*/*']];
      if (referer) headers.push(['referer', referer]);
      var p = frame.controller.request(url, { method: 'GET', headers: headers }).then(function (res) {
        if (res.status < 200 || res.status >= 400) throw new Error('HTTP ' + res.status);
        return res;
      });
      p.catch(function () { cache.delete(url); });
      cache.set(url, p);
    }
    return cache.get(url);
  }

  async function rewriteCss(frame, css, cssUrl) {
    if (!css || !/url\s*\(|@import/i.test(css)) return css;
    css = await replaceAsync(css, /@import\s+(?:url\(\s*(['"]?)([^'")]+)\1\s*\)|(['"])([^'"]+)\3)([^;]*);/gi, async function (match, q1, u1, q2, u2) {
      var u = u1 || u2;
      if (!u || /^(data:|blob:)/i.test(u)) return match;
      try {
        var abs = resolveUrl(u, cssUrl);
        var res = await fetchBinary(frame, abs, cssUrl);
        var media = match.slice(match.lastIndexOf(')') + 1).replace(/;$/, '').trim();
        var text = decodeText(res.body, res.contentType);
        text = await rewriteCss(frame, text, res.finalUrl || abs);
        return media && media !== ';' ? text : text;
      } catch (e) { return ''; }
    });
    css = await replaceAsync(css, /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, async function (match, quote, raw) {
      var u = String(raw).trim();
      if (!u || /^(data:|blob:|#|about:|javascript:)/i.test(u)) return match;
      try {
        var abs = resolveUrl(u, cssUrl);
        var res = await fetchBinary(frame, abs, cssUrl);
        var mime = mimeOf(res.headers);
        if (!mime || mime === 'application/octet-stream') mime = guessMime(abs, 'application/octet-stream');
        return 'url("data:' + mime + ';base64,' + toBase64(res.body) + '")';
      } catch (e) { return match; }
    });
    return css;
  }

  async function fetchCss(frame, url, base) {
    var abs = resolveUrl(url, base);
    var cache = frame.cache.css;
    if (!cache.has(abs)) {
      var p = (async function () {
        var res = await fetchBinary(frame, abs, base);
        var text = decodeText(res.body, res.contentType);
        return await rewriteCss(frame, text, res.finalUrl || abs);
      })();
      p.catch(function () { cache.delete(abs); });
      cache.set(abs, p);
    }
    return cache.get(abs);
  }

  // ---------------------------------------------------------------------------
  // JavaScript modules
  // ---------------------------------------------------------------------------
  async function rewriteModuleCode(frame, code, baseUrl) {
    async function mapSpec(spec) {
      if (!spec || /^(data:|blob:|javascript:)/i.test(spec)) return spec;
      if (!/^(?:https?:)?\/\//i.test(spec) && spec.charAt(0) !== '.' && spec.charAt(0) !== '/') return spec;
      try {
        var abs = resolveUrl(spec, baseUrl);
        if (!/^https?:/i.test(abs)) return spec;
        return await moduleBlobUrl(frame, abs);
      } catch (e) { return spec; }
    }
    // Static imports / re-exports: import ... from 'x', export ... from 'x', import 'x'
    var staticMatches = [];
    code.replace(/(\b(?:import|export)\s+(?:[^;'"]*?\s+from\s+)?)(['"])([^'"\n]+)\2/g, function (match, prefix, q, spec, offset) {
      staticMatches.push({ match: match, prefix: prefix, quote: q, spec: spec, offset: offset });
      return match;
    });
    // Dynamic imports: import('x')
    var dynamicMatches = [];
    code.replace(/\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g, function (match, q, spec, offset) {
      dynamicMatches.push({ match: match, quote: q, spec: spec, offset: offset });
      return match;
    });
    // Filter out matches inside dynamic imports for the static list (offset ranges overlap rarely).
    var edits = [];
    for (var i = 0; i < staticMatches.length; i++) {
      var sm = staticMatches[i];
      var mapped = await mapSpec(sm.spec);
      if (mapped !== sm.spec) {
        edits.push({ start: sm.offset, end: sm.offset + sm.match.length, text: sm.prefix + sm.quote + mapped + sm.quote });
      }
    }
    for (var j = 0; j < dynamicMatches.length; j++) {
      var dm = dynamicMatches[j];
      var dmapped = await mapSpec(dm.spec);
      if (dmapped !== dm.spec) {
        edits.push({ start: dm.offset, end: dm.offset + dm.match.length, text: 'import(' + dm.quote + dmapped + dm.quote + ')' });
      }
    }
    edits.sort(function (a, b) { return b.start - a.start; });
    var out = code;
    for (var k = 0; k < edits.length; k++) {
      if (edits[k].start < 0) continue;
      out = out.slice(0, edits[k].start) + edits[k].text + out.slice(edits[k].end);
    }
    return out;
  }

  async function moduleBlobUrl(frame, absUrl) {
    var cache = frame.cache.modules;
    if (!cache.has(absUrl)) {
      var p = (async function () {
        var res = await fetchBinary(frame, absUrl, frame.url);
        var code = decodeText(res.body, res.contentType || 'text/javascript');
        var rewritten = await rewriteModuleCode(frame, code, res.finalUrl || absUrl);
        return URL.createObjectURL(new Blob([rewritten], { type: 'text/javascript' }));
      })();
      p.catch(function () { cache.delete(absUrl); });
      cache.set(absUrl, p);
    }
    return cache.get(absUrl);
  }

  // ---------------------------------------------------------------------------
  // HTML rewriting
  // ---------------------------------------------------------------------------
  function resolveAttrValue(value, baseUrl) {
    var v = String(value || '').trim();
    if (!v || /^(data:|blob:|about:|javascript:|#|mailto:|tel:)/i.test(v)) return null;
    return resolveUrl(v, baseUrl);
  }

  function rewriteSrcset(value, baseUrl) {
    return String(value || '').split(',').map(function (part) {
      var bits = part.trim().split(/\s+/);
      var u = bits.shift();
      if (!u) return '';
      if (/^(data:|blob:)/i.test(u)) return part.trim();
      return resolveUrl(u, baseUrl) + (bits.length ? ' ' + bits.join(' ') : '');
    }).filter(Boolean).join(', ');
  }

  Controller.prototype.buildDocument = async function (frame, html, pageUrl, res) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    if (!doc.head) doc.documentElement.insertBefore(doc.createElement('head'), doc.documentElement.firstChild);
    if (!doc.body) doc.documentElement.appendChild(doc.createElement('body'));

    var baseUrl = pageUrl;
    var baseEl = doc.querySelector('base[href]');
    if (baseEl) {
      try { baseUrl = resolveUrl(baseEl.getAttribute('href'), pageUrl); } catch (e) {}
      baseEl.remove();
    }

    doc.querySelectorAll('meta[http-equiv]').forEach(function (m) {
      var v = (m.getAttribute('http-equiv') || '').toLowerCase();
      if (v === 'content-security-policy' || v === 'content-security-policy-report-only' || v === 'refresh' || v === 'permissions-policy' || v === 'referrer') m.remove();
    });
    doc.querySelectorAll('meta[charset]').forEach(function (m) { m.remove(); });

    // Drop resource hints and favicons: they would hit the target directly.
    doc.querySelectorAll('link').forEach(function (link) {
      var rel = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (rel.indexOf('stylesheet') !== -1) return;
      if (rel.indexOf('preload') !== -1 || rel.indexOf('modulepreload') !== -1 || rel.indexOf('prefetch') !== -1 || rel.indexOf('preconnect') !== -1 || rel.indexOf('dns-prefetch') !== -1 || rel.indexOf('manifest') !== -1 || rel.indexOf('icon') !== -1 || rel.indexOf('apple-touch-icon') !== -1 || rel.indexOf('alternate') !== -1) {
        link.remove();
      }
    });

    // ---- stylesheets ------------------------------------------------------
    var linkNodes = Array.prototype.slice.call(doc.querySelectorAll('link[rel]'));
    var cssTasks = [];
    linkNodes.forEach(function (link) {
      var rel = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (rel.indexOf('stylesheet') === -1) return;
      var href = link.getAttribute('href');
      if (!href) { link.remove(); return; }
      if (/^data:/i.test(href)) return;
      var abs = resolveUrl(href, baseUrl);
      var style = doc.createElement('style');
      var media = link.getAttribute('media');
      if (media) style.setAttribute('media', media);
      link.replaceWith(style);
      cssTasks.push((async function () {
        try {
          style.textContent = await fetchCss(frame, abs, pageUrl);
        } catch (e) { style.remove(); }
      })());
    });

    var styleEls = Array.prototype.slice.call(doc.querySelectorAll('style'));
    styleEls.forEach(function (style) {
      var text = style.textContent;
      if (!text || !/url\s*\(|@import/i.test(text)) return;
      cssTasks.push((async function () {
        try { style.textContent = await rewriteCss(frame, text, baseUrl); } catch (e) {}
      })());
    });

    // Inline style attributes that use url(...)
    var styledEls = Array.prototype.slice.call(doc.querySelectorAll('[style]'));
    styledEls.forEach(function (el) {
      var val = el.getAttribute('style');
      if (!val || !/url\s*\(/i.test(val)) return;
      cssTasks.push((async function () {
        try { el.setAttribute('style', await rewriteCss(frame, val, baseUrl)); } catch (e) {}
      })());
    });

    // ---- scripts ----------------------------------------------------------
    var scriptEls = Array.prototype.slice.call(doc.querySelectorAll('script'));
    for (var si = 0; si < scriptEls.length; si++) {
      var sc = scriptEls[si];
      var type = (sc.getAttribute('type') || '').trim().toLowerCase();
      var isModule = type === 'module';
      var isJs = !type || /javascript|ecmascript/.test(type);
      if (!isJs && !isModule) continue;
      var src = sc.getAttribute('src');
      if (src) {
        var absSrc = resolveUrl(src, baseUrl);
        try {
          var sres = await fetchBinary(frame, absSrc, pageUrl);
          var code = decodeText(sres.body, sres.contentType || 'text/javascript');
          if (isModule) {
            var blobUrl = await moduleBlobUrl(frame, absSrc);
            sc.setAttribute('src', blobUrl);
            sc.removeAttribute('integrity');
            sc.removeAttribute('crossorigin');
            sc.removeAttribute('referrerpolicy');
          } else {
            var inline = doc.createElement('script');
            var attrs = sc.attributes;
            for (var ai = 0; ai < attrs.length; ai++) {
              var an = attrs[ai].name.toLowerCase();
              if (an === 'src' || an === 'integrity' || an === 'defer' || an === 'async' || an === 'crossorigin' || an === 'referrerpolicy' || an === 'nonce') continue;
              inline.setAttribute(attrs[ai].name, attrs[ai].value);
            }
            inline.textContent = code.replace(/<\/script/gi, '<\\/script');
            sc.replaceWith(inline);
          }
        } catch (e) {
          sc.remove();
        }
      } else if (isModule) {
        try { sc.textContent = await rewriteModuleCode(frame, sc.textContent, baseUrl); } catch (e) {}
      }
    }

    // ---- subresources -----------------------------------------------------
    function deferAttr(el, attr, dataAttr) {
      var val = el.getAttribute(attr);
      if (val == null) return;
      var abs = resolveAttrValue(val, baseUrl);
      if (!abs) {
        if (/^(data:|blob:|about:|#)/i.test(val.trim())) return;
        el.removeAttribute(attr);
        return;
      }
      el.setAttribute(dataAttr, abs);
      el.removeAttribute(attr);
    }
    function deferSrcset(el, attr, dataAttr) {
      var val = el.getAttribute(attr);
      if (!val) return;
      el.setAttribute(dataAttr, rewriteSrcset(val, baseUrl));
      el.removeAttribute(attr);
    }

    doc.querySelectorAll('img').forEach(function (el) {
      deferAttr(el, 'src', 'data-bl-src');
      deferSrcset(el, 'srcset', 'data-bl-srcset');
      deferAttr(el, 'longdesc', 'data-bl-longdesc');
    });
    doc.querySelectorAll('source').forEach(function (el) {
      deferAttr(el, 'src', 'data-bl-src');
      deferSrcset(el, 'srcset', 'data-bl-srcset');
    });
    doc.querySelectorAll('video, audio').forEach(function (el) {
      deferAttr(el, 'src', 'data-bl-src');
      deferAttr(el, 'poster', 'data-bl-poster');
    });
    doc.querySelectorAll('track').forEach(function (el) { deferAttr(el, 'src', 'data-bl-src'); });
    doc.querySelectorAll('input[type="image"]').forEach(function (el) { deferAttr(el, 'src', 'data-bl-src'); });
    doc.querySelectorAll('svg image').forEach(function (el) {
      deferAttr(el, 'href', 'data-bl-src');
      deferAttr(el, 'xlink:href', 'data-bl-src');
    });
    doc.querySelectorAll('iframe').forEach(function (el) {
      var src = el.getAttribute('src');
      if (src && resolveAttrValue(src, baseUrl)) {
        el.removeAttribute('src');
        el.setAttribute('data-bl-iframe', resolveUrl(src, baseUrl));
      }
    });
    doc.querySelectorAll('object, embed, applet').forEach(function (el) {
      el.remove();
    });
    doc.querySelectorAll('script[integrity], link[integrity]').forEach(function (el) { el.removeAttribute('integrity'); });

    await Promise.all(cssTasks);

    // ---- CSP + runtime ----------------------------------------------------
    var csp = doc.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src blob: data:; media-src blob: data:; font-src blob: data:; connect-src blob: data:; frame-src blob: data: about:; worker-src blob: data:; child-src blob: data: about:; object-src 'none'; form-action 'none'; base-uri 'none'");
    doc.head.insertBefore(csp, doc.head.firstChild);

    var runtime = doc.createElement('script');
    runtime.setAttribute('data-borealis-runtime', '');
    runtime.textContent = '(' + liteRuntimeMain.toString() + ')(' + JSON.stringify({ url: pageUrl, base: baseUrl }).replace(/<\//g, '<\\/') + ');';
    doc.head.insertBefore(runtime, doc.head.childNodes[1] || null);

    var title = (doc.title || '').trim() || (function () { try { return new URL(pageUrl).hostname; } catch (e) { return 'Page'; } })();
    try {
      var icon = doc.querySelector('link[rel~="icon"]'); if (icon) icon.remove();
    } catch (e) {}

    return { html: '<!DOCTYPE html>\n' + doc.documentElement.outerHTML, title: title };
  };

  Controller.prototype.buildNonHtml = function (res, finalUrl) {
    var mime = mimeOf(res.headers);
    var dataUrl = 'data:' + (mime || 'application/octet-stream') + ';base64,' + toBase64(res.body);
    var title = '';
    try { title = new URL(finalUrl).hostname + new URL(finalUrl).pathname; } catch (e) { title = finalUrl; }
    var body;
    if (/^image\//i.test(mime)) {
      body = '<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0c"><img src="' + dataUrl + '" style="max-width:100%;max-height:100vh"></div>';
    } else if (/^text\/|json|xml|javascript/i.test(mime)) {
      var text = decodeText(res.body, res.contentType);
      body = '<pre style="margin:0;padding:16px;white-space:pre-wrap;word-break:break-word;background:#0a0a0c;color:#e6dde0;font:13px/1.5 ui-monospace,monospace;min-height:100vh;box-sizing:border-box">' + escapeHtml(text) + '</pre>';
    } else {
      body = '<div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:#0a0a0c;color:#e6dde0;font:15px system-ui,sans-serif"><div>This file cannot be shown here (' + escapeHtml(mime || 'unknown type') + ')</div><a href="' + dataUrl + '" download="file" style="color:#b9abb1">Download file</a></div>';
    }
    return {
      title: title,
      html: '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title></head><body style="margin:0">' + body + '</body></html>'
    };
  };

  window.BorealisLite = { Controller: Controller };
})();
