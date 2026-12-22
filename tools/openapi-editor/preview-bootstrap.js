(function () {
  'use strict';
  /*
   * openapi-editor preview iframe bootstrap.
   *
   * Embedded verbatim (Vite ?raw import) as the only inline script of the
   * preview srcdoc and allowed by its sha256 in the CSP: ANY byte change here
   * requires updating BOOTSTRAP_SHA256 in preview-doc.ts (a test pins it).
   * ASCII only, LF only, no BOM; non-ASCII text is written as \u escapes.
   * OVERRIDE_CSS must stay a JSON-compatible double-quoted literal: the test
   * extracts it to check OVERRIDE_CSS_SHA256.
   *
   * Runtime values (vendor URL, nonce, theme) arrive only through the init
   * message; nothing is interpolated into this text. Limits below mirror the
   * constants of bridge-protocol.ts (this file cannot import; a test checks).
   *
   * Order: self-check -> base target -> listeners -> first init from parent
   * -> vendor CSS + override CSS + vendor bundle -> ready{nonce} on load.
   */

  var STOP_TEXT = '\u9810\u89bd\u5df2\u505c\u7528\uff1a\u975e\u9810\u671f\u7684\u57f7\u884c\u74b0\u5883';
  var OVERRIDE_CSS = "html{background:#fff;color-scheme:light}\nbody{margin:0}\n.swagger-ui .topbar{display:none}\n.swagger-ui .scheme-container:not(:has(.schemes-server-container)){display:none}\n@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0.01ms !important;animation-iteration-count:1 !important;transition-duration:0.01ms !important;scroll-behavior:auto !important}}\n";

  var NONCE_MIN = 16;
  var NONCE_MAX = 128;
  var URL_MAX = 8192;
  var MESSAGE_MAX = 500;
  var DIRECTIVE_MAX = 100;
  var OPERATION_COUNT_MAX = 100000;
  var BLOCKED_MAX = 100000;
  var NO_RENDER_SEQ = 0;
  var VENDOR_SUFFIX = '/vendor/swagger-ui/';
  var VENDOR_CHARSET = /^[A-Za-z0-9._~%:\/-]+$/;
  var NONCE_CHARSET = /^[A-Za-z0-9_-]+$/;
  var QUIET_MS = 100;
  var POLL_MS = 10;
  var QUEUE_MAX = 100;
  var XLINK_NS = 'http://www.w3.org/1999/xlink';

  /* ---- 1. self-check: no element, no listener when it fails ---- */
  /** @param {string} reason */
  function stop(reason) {
    var root = document.documentElement;
    root.setAttribute('data-preview-selfcheck', reason);
    root.appendChild(document.createTextNode(STOP_TEXT));
  }
  if (self.origin !== 'null') { stop('origin'); return; }
  if (window.parent === window) { stop('top'); return; }

  /* ---- 2. <base target=_blank> (defence in depth only; no href) ---- */
  var base = document.createElement('base');
  base.setAttribute('target', '_blank');
  document.head.appendChild(base);

  /* ---- port (messages before init are queued, bounded) ---- */
  /** @type {MessagePort | null} */
  var port = null;
  /** @type {object[]} */
  var queue = [];
  /** @param {object} msg */
  function send(msg) {
    if (port) { port.postMessage(msg); return; }
    if (queue.length < QUEUE_MAX) { queue.push(msg); }
  }

  /**
   * @param {string} s
   * @param {number} max
   */
  function truncate(s, max) {
    if (s.length <= max) { return s; }
    var out = s.slice(0, max);
    var last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) { out = out.slice(0, -1); }
    return out;
  }
  /** @param {unknown} err */
  function errText(err) {
    var s = 'render failed';
    try {
      var m = err !== null && typeof err === 'object' && 'message' in err ? err.message : err;
      s = String(m);
    } catch (x) { /* keep default */ }
    return truncate(s, MESSAGE_MAX);
  }
  /**
   * @param {number} n
   * @param {number} max
   */
  function clampCount(n, max) {
    if (typeof n !== 'number' || !(n >= 0)) { return 0; }
    return n > max ? max : Math.floor(n);
  }

  document.addEventListener('securitypolicyviolation', function (e) {
    var d = String(e.effectiveDirective || e.violatedDirective || '');
    send({ type: 'csp-violation', directive: truncate(d, DIRECTIVE_MAX) });
  });

  /* ---- 3. links: capture interceptor (security layer) ---- */
  /**
   * @param {Node | null} node
   * @returns {Element | null}
   */
  function linkOf(node) {
    while (node && node.nodeType === 1) {
      var el = /** @type {Element} */ (node);
      if (el.localName === 'a' || el.localName === 'area') { return el; }
      node = el.parentNode;
    }
    return null;
  }
  /** @param {Element} a */
  function rawHref(a) {
    var h = a.getAttribute('href');
    if (h === null) { h = a.getAttributeNS(XLINK_NS, 'href'); }
    return h;
  }
  /** @param {string} raw */
  function scrollToFragment(raw) {
    var id = raw.slice(1);
    try { id = decodeURIComponent(id); } catch (x) { /* keep raw */ }
    if (!id) { window.scrollTo(0, 0); return; }
    /** @type {HTMLElement | null} */
    var el = document.getElementById(id);
    if (!el) {
      var named = document.getElementsByName(id);
      el = named.length ? named[0] : null;
    }
    if (el) { el.scrollIntoView(); }
  }
  /** @param {MouseEvent} e */
  function onActivate(e) {
    if (e.type === 'auxclick' && e.button !== 1) { return; }
    var t = /** @type {Node | null} */ (e.target);
    if (t && t.nodeType !== 1) { t = t.parentNode; }
    var a = linkOf(t);
    if (!a) { return; }
    var raw = rawHref(a);
    if (raw === null) { return; }
    e.preventDefault();
    if (raw.charAt(0) === '#') { scrollToFragment(raw); }
    if (raw.length <= URL_MAX) { send({ type: 'open-link', url: raw }); }
  }
  document.addEventListener('click', onActivate, true);
  document.addEventListener('auxclick', onActivate, true);

  /* ---- 3b. links: rewrite EVERY a/area (incl. SVG a) to target=_blank ---- */
  /** @param {Element} el */
  function fixTarget(el) {
    var n = el.localName;
    if ((n === 'a' || n === 'area') && el.getAttribute('target') !== '_blank') {
      el.setAttribute('target', '_blank');
    }
  }
  /** @param {Node} node */
  function sweep(node) {
    if (node.nodeType !== 1) { return; }
    var el = /** @type {Element} */ (node);
    fixTarget(el);
    var list = el.querySelectorAll('a,area');
    for (var i = 0; i < list.length; i += 1) { fixTarget(list[i]); }
  }
  var linkObserver = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i += 1) {
      var r = records[i];
      if (r.type === 'attributes') {
        fixTarget(/** @type {Element} */ (r.target));
      } else {
        for (var j = 0; j < r.addedNodes.length; j += 1) { sweep(r.addedNodes[j]); }
      }
    }
  });
  linkObserver.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['target']
  });
  sweep(document.documentElement);

  /* ---- theme ---- */
  /** @param {string} mode */
  function applyTheme(mode) {
    document.documentElement.classList.toggle('dark-mode', mode === 'dark');
  }

  /* ---- Swagger UI (created on the first render) ---- */
  function nil() { return function () { return null; }; }
  function NoAuthPlugin() {
    return {
      wrapComponents: {
        AuthorizeBtnContainer: nil,
        authorizeBtn: nil,
        authorizeOperationBtn: nil,
        authorizationPopup: nil
      }
    };
  }

  /** @type {any} */
  var ui = null;
  var specLoaded = false;
  var vendorReady = false;
  var busy = false;
  var blocked = 0;
  /** @type {{ seq: number, specJson: string } | null} */
  var next = null;

  function createUi() {
    var root = document.createElement('div');
    root.id = 'swagger-ui';
    document.body.appendChild(root);
    var bundle = /** @type {any} */ (window).SwaggerUIBundle;
    var instance = bundle({
      domNode: root,
      validatorUrl: null,
      supportedSubmitMethods: [],
      tryItOutEnabled: false,
      queryConfigEnabled: false,
      deepLinking: false,
      persistAuthorization: false,
      docExpansion: 'list',
      plugins: [NoAuthPlugin],
      requestInterceptor: function () {
        blocked += 1;
        throw new Error('request blocked by preview');
      }
    });
    instance.specActions.updateUrl('');
    instance.specActions.updateLoadingStatus('success');
    return instance;
  }

  function countOperations() {
    var total = 0;
    try {
      var tagged = ui.specSelectors.taggedOperations();
      /* sum per tag: an operation listed under two tags counts twice */
      tagged.forEach(function (/** @type {any} */ entry) {
        var ops = entry && typeof entry.get === 'function' ? entry.get('operations') : null;
        if (ops && typeof ops.size === 'number') { total += ops.size; }
      });
    } catch (x) { total = 0; }
    return clampCount(total, OPERATION_COUNT_MAX);
  }
  function hasErrors() {
    /* "Unable to render this definition" (no/ambiguous version) is not an err-store entry */
    if (document.querySelector('.swagger-ui .version-pragma') !== null) { return true; }
    try {
      var errs = ui.errSelectors.allErrors();
      if (errs && typeof errs.size === 'number') { return errs.size > 0; }
    } catch (x) { /* fall back to the DOM */ }
    return document.querySelector('.swagger-ui .errors-wrapper') !== null;
  }

  /*
   * updateJsonSpec only re-resolves path-item $refs of the NEW spec and only
   * clears resolver errors for those paths, so errors of the previous spec
   * (e.g. a removed remote $ref) would stick forever. Each render is a whole
   * new document: drop every stored error before the in-place update.
   */
  function clearStaleErrors() {
    try {
      var errs = ui.errSelectors.allErrors();
      if (errs && errs.size > 0) { ui.errActions.clearBy(function () { return false; }); }
    } catch (x) { /* best effort */ }
  }

  function drain() {
    if (next && !busy && vendorReady) {
      var m = next;
      next = null;
      render(m);
    }
  }

  /** @param {number} seq */
  function track(seq) {
    var t0 = performance.now();
    var last = t0;
    var mo = new MutationObserver(function () { last = performance.now(); });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    function poll() {
      var now = performance.now();
      if (now - last >= QUIET_MS && now - t0 >= QUIET_MS) {
        mo.disconnect();
        send({
          type: 'rendered',
          seq: seq,
          operationCount: countOperations(),
          hasErrors: hasErrors(),
          blocked: clampCount(blocked, BLOCKED_MAX)
        });
        busy = false;
        drain();
        return;
      }
      setTimeout(poll, POLL_MS);
    }
    setTimeout(poll, POLL_MS);
  }

  /** @param {{ seq: number, specJson: string }} msg */
  function render(msg) {
    if (busy || !vendorReady) { next = msg; return; }
    busy = true;
    try {
      if (!ui) { ui = createUi(); }
      blocked = 0;
      if (!specLoaded) {
        /* cold start must go through updateSpec (sets specStr) */
        ui.specActions.updateSpec(msg.specJson);
        specLoaded = true;
      } else {
        var spec = JSON.parse(msg.specJson);
        clearStaleErrors();
        ui.specActions.updateJsonSpec(spec);
      }
    } catch (err) {
      busy = false;
      send({ type: 'error', seq: msg.seq, message: errText(err) });
      drain();
      return;
    }
    track(msg.seq);
  }

  /** @param {MessageEvent} ev */
  function onPortMessage(ev) {
    var m = ev.data;
    if (!m || typeof m !== 'object') { return; }
    if (m.type === 'render') {
      if (typeof m.seq === 'number' && Number.isSafeInteger(m.seq) && m.seq >= 1 &&
          typeof m.specJson === 'string') {
        render({ seq: m.seq, specJson: m.specJson });
      }
      return;
    }
    if (m.type === 'theme' && (m.mode === 'light' || m.mode === 'dark')) {
      applyTheme(m.mode);
    }
  }

  /** @param {unknown} s */
  function isNonce(s) {
    return typeof s === 'string' && s.length >= NONCE_MIN && s.length <= NONCE_MAX &&
      NONCE_CHARSET.test(s);
  }
  /** @param {unknown} s */
  function isVendorBase(s) {
    if (typeof s !== 'string' || s.length === 0 || s.length > URL_MAX) { return false; }
    if (!VENDOR_CHARSET.test(s)) { return false; }
    var u;
    try { u = new URL(s); } catch (x) { return false; }
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      u.username === '' && u.password === '' && u.search === '' && u.hash === '' &&
      u.href === s && u.pathname.slice(-VENDOR_SUFFIX.length) === VENDOR_SUFFIX;
  }

  /**
   * @param {string} vendorBase
   * @param {string} nonce
   */
  function inject(vendorBase, nonce) {
    var failed = false;
    /** @param {string} what */
    function fail(what) {
      if (failed) { return; }
      failed = true;
      send({ type: 'error', seq: NO_RENDER_SEQ, message: what });
    }
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.onerror = function () { fail('vendor stylesheet failed to load'); };
    link.href = vendorBase + 'swagger-ui.css';
    document.head.appendChild(link);

    var style = document.createElement('style');
    style.textContent = OVERRIDE_CSS;
    document.head.appendChild(style);

    var script = document.createElement('script');
    script.onerror = function () { fail('vendor script failed to load'); };
    script.onload = function () {
      if (failed) { return; }
      if (typeof /** @type {any} */ (window).SwaggerUIBundle !== 'function') {
        fail('vendor script did not define SwaggerUIBundle');
        return;
      }
      vendorReady = true;
      send({ type: 'ready', nonce: nonce });
      drain();
    };
    script.src = vendorBase + 'swagger-ui-bundle.js';
    document.head.appendChild(script);
  }

  /* ---- 4. handshake: only the FIRST init from window.parent, with one port ---- */
  /** @param {MessageEvent} ev */
  function onInit(ev) {
    if (ev.source !== window.parent) { return; }
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.type !== 'init') { return; }
    var ports = ev.ports;
    if (!ports || ports.length !== 1) { return; }
    window.removeEventListener('message', onInit);
    port = ports[0];
    port.onmessage = onPortMessage;
    for (var i = 0; i < queue.length; i += 1) { port.postMessage(queue[i]); }
    queue = [];
    if (!isNonce(d.nonce) || !isVendorBase(d.vendorBase) ||
        (d.theme !== 'light' && d.theme !== 'dark')) {
      send({ type: 'error', seq: NO_RENDER_SEQ, message: 'invalid init' });
      return;
    }
    applyTheme(d.theme);
    /* must be set before the bundle evaluates: zenscroll reads it at load */
    /** @type {any} */ (window).noZensmooth = true;
    inject(d.vendorBase, d.nonce);
  }
  window.addEventListener('message', onInit);
})();
