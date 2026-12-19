#!/usr/bin/env node
// Builds standalone/borealis.html — ONE HTML file that runs on any static host
// (GitHub Pages, Netlify, Cloudflare Pages, Vercel, a USB stick, file://).
//
// There is no service worker in this build. The proxy uses the service-worker
// free Borealis Lite engine (scripts/lite-engine.js) over the same Epoxy/Wisp
// transport. Everything else (UI, CSS, font, Supabase client, Epoxy transport)
// is inlined so the single HTML file is all you deploy.
//
// Run: node scripts/build-html.mjs
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

let html = read('index.html');
const count = (haystack, needle) => haystack.split(needle).length - 1;

// 0. Wire the Lite engine into the copy only. The normal index.html is never
// changed: these hooks exist only in the generated standalone file.
const liteHooks = [
  [
    "        function proxyLiveFrameUrl(tab) {\n            if (!tab || !tab.proxy || !tab.proxy.frameEl) return null;\n            var el = tab.proxy.frameEl;\n            try {",
    "        function proxyLiveFrameUrl(tab) {\n            if (!tab || !tab.proxy || !tab.proxy.frameEl) return null;\n            var el = tab.proxy.frameEl;\n            if (el.__liteUrl) return el.__liteUrl;\n            try {"
  ],
  [
    "        function proxyFrameTitle(tab) {\n            if (!tab || !tab.proxy || !tab.proxy.frameEl) return '';\n            try {\n                var doc = tab.proxy.frameEl.contentDocument;",
    "        function proxyFrameTitle(tab) {\n            if (!tab || !tab.proxy || !tab.proxy.frameEl) return '';\n            if (tab.proxy.frameEl.__liteTitle !== undefined) return tab.proxy.frameEl.__liteTitle;\n            try {\n                var doc = tab.proxy.frameEl.contentDocument;"
  ],
  [
    "            var src = el.src || '';\n            if (src === '' || src === 'about:blank' || src.indexOf('/~/sj/') === -1) return;",
    "            if (el.dataset && el.dataset.liteEngine === '1') {\n                var liteDoc = null;\n                try { liteDoc = el.contentDocument; } catch (e) {}\n                if (liteDoc && liteDoc.readyState === 'complete') proxyFrameLoaded(tab);\n                return;\n            }\n            var src = el.src || '';\n            if (src === '' || src === 'about:blank' || src.indexOf('/~/sj/') === -1) return;"
  ],
  [
    "            try {\n                await proxyWithTimeout(window._proxyReady, 20000, 'Proxy engine did not load');\n                if (typeof $scramjet === 'undefined' || typeof $scramjetController === 'undefined') {\n                    throw new Error('Scramjet libraries not loaded');\n                }\n                var EpoxyTransport = window.EpoxyTransport;\n                if (!EpoxyTransport) throw new Error('Proxy transport did not load. Reload the page.');\n\n                if (!('serviceWorker' in navigator)) throw new Error('Service workers unsupported');\n                var swRegPromise = navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });\n                // Do not leave an unhandled rejection if the server fails first.\n                swRegPromise.catch(function() {});",
    "            try {\n                var liteMode = !!(window.__BOREALIS_LITE__ && window.BorealisLite);\n                await proxyWithTimeout(window._proxyReady, 20000, 'Proxy engine did not load');\n                if (liteMode) {\n                    if (!window.BorealisLite || typeof window.BorealisLite.Controller !== 'function') {\n                        throw new Error('Proxy engine did not load');\n                    }\n                } else if (typeof $scramjet === 'undefined' || typeof $scramjetController === 'undefined') {\n                    throw new Error('Scramjet libraries not loaded');\n                }\n                var EpoxyTransport = window.EpoxyTransport;\n                if (!EpoxyTransport) throw new Error('Proxy transport did not load. Reload the page.');\n\n                var swRegPromise = null;\n                if (!liteMode) {\n                    if (!('serviceWorker' in navigator)) throw new Error('Service workers unsupported');\n                    swRegPromise = navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });\n                    // Do not leave an unhandled rejection if the server fails first.\n                    swRegPromise.catch(function() {});\n                }"
  ],
  [
    "                await proxyWithTimeout(swRegPromise, 12000, 'Service worker did not start');\n                var swReg = await proxyWithTimeout(navigator.serviceWorker.ready, 12000, 'Service worker did not activate');\n                var sw = navigator.serviceWorker.controller || swReg.active;\n\n                sjController = new $scramjetController.Controller({\n                    serviceworker: sw,\n                    transport: proxyTransport,\n                    scramjetConfig: $scramjet.defaultConfig\n                });\n                await sjController.wait();",
    "                if (liteMode) {\n                    sjController = new window.BorealisLite.Controller({ transport: proxyTransport });\n                } else {\n                    await proxyWithTimeout(swRegPromise, 12000, 'Service worker did not start');\n                    var swReg = await proxyWithTimeout(navigator.serviceWorker.ready, 12000, 'Service worker did not activate');\n                    var sw = navigator.serviceWorker.controller || swReg.active;\n\n                    sjController = new $scramjetController.Controller({\n                        serviceworker: sw,\n                        transport: proxyTransport,\n                        scramjetConfig: $scramjet.defaultConfig\n                    });\n                }\n                await sjController.wait();"
  ]
];
for (const [from, to] of liteHooks) {
  if (count(html, from) !== 1) throw new Error('lite hook anchor not found exactly once: ' + from.slice(0, 70));
  html = html.replace(from, to);
}

// 1. Font -> data URL
const fontB64 = readFileSync(join(root, 'vendor/fonts/space-grotesk-500-latin.woff2')).toString('base64');
const fontUrl = "url('/vendor/fonts/space-grotesk-500-latin.woff2')";
if (count(html, fontUrl) !== 1) throw new Error('font url not found exactly once');
html = html.replace(fontUrl, "url('data:font/woff2;base64," + fontB64 + "')");

// 2. EpoxyTransport is an ES module (it uses import.meta), so keep it as module
// source in a text/plain script block and import it through a blob URL.
const epoxy = read('vendor/epoxy-transport-3.0.2.js');
if (/<\/script/i.test(epoxy)) throw new Error('epoxy source contains </script');
const epoxyTag = '    <script type="text/plain" id="borealis-epoxy-source">\n' + epoxy + '\n    </script>\n';

// 3. Replace the module script's dynamic Epoxy import with the inline source
const importBlock = `            try {
                try {
                    window.EpoxyTransport = (await import('/vendor/epoxy-transport-3.0.2.js')).default;
                } catch (localErr) {
                    window.EpoxyTransport = (await import('https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@3.0.2/dist/index.mjs')).default;
                }
            } catch (e) {
                window.EpoxyTransport = null;
            }`;
if (count(html, importBlock) !== 1) throw new Error('epoxy import block not found exactly once');
const inlineImport = `            try {
                try {
                    var epoxySrc = document.getElementById('borealis-epoxy-source').textContent;
                    var epoxyBlob = URL.createObjectURL(new Blob([epoxySrc], { type: 'text/javascript' }));
                    window.EpoxyTransport = (await import(epoxyBlob)).default;
                } catch (localErr) {
                    window.EpoxyTransport = (await import('https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@3.0.2/dist/index.mjs')).default;
                }
            } catch (e) {
                window.EpoxyTransport = null;
            }`;
html = html.replace(importBlock, inlineImport);

// 4. Inline Supabase and swap Scramjet/controller script tags for the lite flag
const scramjetTags = `    <!-- Scramjet (proxy engine): classic scripts only, do NOT convert to modules.
         Served locally so the app works offline of CDNs for the core engine. -->
    <script src="/scramjet/scramjet.js"></script>
    <script src="/controller/controller.api.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.min.js"></script>`;
if (count(html, scramjetTags) !== 1) throw new Error('scramjet script tags not found exactly once');
const supabase = read('admin/vendor/supabase.min.js');
const replacement = '    <!-- Single-file build: no Scramjet and no service worker. -->\n' +
  '    <script>window.__BOREALIS_LITE__ = true;</script>\n' +
  '    <script data-borealis-supabase>\n' + supabase + '\n    </script>';
html = html.replace(scramjetTags, replacement);

// 5. Put the Epoxy source block before the module script
const moduleMarker = '    <script type="module">\n        // Load the proxy transport from this origin first';
if (count(html, moduleMarker) !== 1) throw new Error('module script marker not found exactly once');
html = html.replace(moduleMarker, epoxyTag + moduleMarker);

// 6. Inline the Borealis Lite engine before </body>
const engine = read('scripts/lite-engine.js').replace(/<\/script/gi, '<\\/script');
const bodyEnd = '</body></html>';
if (!html.trimEnd().endsWith(bodyEnd)) throw new Error('body end not found at the end');
const cut = html.lastIndexOf(bodyEnd);
html = html.slice(0, cut) + '    <script data-borealis-lite>\n' + engine + '\n    </script>\n' + html.slice(cut);

// 7. Header comment
html = html.replace('<!DOCTYPE html>', '<!DOCTYPE html>\n<!-- Borealis single-file build. Generated by scripts/build-html.mjs. Deploy this one file anywhere. -->');

mkdirSync(join(root, 'standalone'), { recursive: true });
const outFile = join(root, 'standalone', 'borealis.html');
writeFileSync(outFile, html);
console.log(`Wrote standalone/borealis.html (${statSync(outFile).size} bytes)`);
