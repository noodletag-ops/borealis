'use strict';

var SUPABASE_URL = 'https://kunvpmalfcdwhtniypbe.supabase.co';
var SUPABASE_KEY = 'sb_publishable_p3gcWkFFRliWRpVA8kfbpw_4ZZb_fJB';
var AT_COOKIE = 'borealis_sb_at';
var RT_COOKIE = 'borealis_sb_rt';
var RT_MAX_AGE = 30 * 24 * 60 * 60;

var ADMIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; font-src 'self'; connect-src 'self' https://kunvpmalfcdwhtniypbe.supabase.co wss://kunvpmalfcdwhtniypbe.supabase.co; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

var ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="robots" content="noindex, nofollow, noarchive">
    <meta name="referrer" content="no-referrer">
    <meta http-equiv="Content-Security-Policy" content="${ADMIN_CSP}">
    <title>Borealis Admin</title>
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='22' fill='%23030304'/%3E%3Ctext y='.78em' x='50' text-anchor='middle' font-size='64' fill='%23e6dde0'%3E%E2%9C%A6%3C/text%3E%3C/svg%3E">
    <link rel="stylesheet" href="/admin/admin.css">
</head>
<body>
    <div id="bootView" class="boot-view">
        <div class="spinner" aria-hidden="true"></div>
        <p>Checking access…</p>
    </div>

    <div id="appView" class="app" hidden>
        <aside class="sidebar">
            <div class="side-brand">
                <span class="brand-mark" aria-hidden="true">✦</span>
                <div>
                    <div class="brand-name">Borealis</div>
                    <div class="brand-sub">Admin</div>
                </div>
            </div>
            <nav class="nav" aria-label="Admin sections">
                <button class="nav-item active" data-view="overview" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
                    <span>Overview</span>
                </button>
                <button class="nav-item" data-view="messages" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                    <span>Messages</span>
                </button>
                <button class="nav-item" data-view="reports" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                    <span>Reports</span>
                    <span class="nav-badge" id="navReportsBadge" hidden></span>
                </button>
                <button class="nav-item" data-view="people" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                    <span>People</span>
                </button>
                <button class="nav-item" data-view="presence" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
                    <span>Presence</span>
                </button>
                <button class="nav-item" data-view="rooms" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="3"/><path d="M7 12h4"/><circle cx="16" cy="10" r="1"/><circle cx="18" cy="14" r="1"/></svg>
                    <span>Game rooms</span>
                </button>
                <button class="nav-item" data-view="audit" type="button">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
                    <span>Audit log</span>
                </button>
            </nav>
            <div class="side-foot">
                <div class="who" id="who"></div>
                <button id="signOutBtn" class="btn ghost small" type="button">Sign out</button>
            </div>
        </aside>
        <div class="main-wrap">
            <header class="topbar">
                <div class="topbar-left">
                    <h1 id="viewTitle">Overview</h1>
                    <span id="viewSub" class="view-sub"></span>
                </div>
                <div class="topbar-right">
                    <button id="refreshBtn" class="btn ghost small" type="button">Refresh</button>
                </div>
            </header>
            <main id="main" class="main" tabindex="-1">
                <div id="view" class="view"></div>
            </main>
        </div>
    </div>

    <div id="modalRoot"></div>
    <div id="toastRoot" class="toast-root" aria-live="polite"></div>

    <script src="/admin/vendor/supabase.min.js"></script>
    <script src="/admin/admin.js"></script>
</body>
</html>`;

var FORBIDDEN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="robots" content="noindex, nofollow, noarchive">
    <title>403 — Borealis</title>
    <style>
        body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #030304; color: #eae6e8; font-family: Arial, Helvetica, sans-serif; }
        main { text-align: center; padding: 24px; }
        h1 { margin: 0 0 8px; font-weight: 500; font-size: 42px; letter-spacing: 0.02em; }
        p { margin: 0 0 16px; color: #a49da1; }
        a { color: #e6dde0; }
    </style>
</head>
<body>
    <main>
        <h1>403</h1>
        <p>This page is only for Borealis owners.</p>
        <a href="/">Back to Borealis</a>
    </main>
</body>
</html>`;

function parseCookies(header) {
    var out = {};
    if (!header) return out;
    String(header).split(';').forEach(function (part) {
        var i = part.indexOf('=');
        if (i < 0) return;
        var key = part.slice(0, i).trim();
        var val = part.slice(i + 1).trim();
        if (!key) return;
        try { val = decodeURIComponent(val); } catch (e) { /* keep raw */ }
        out[key] = val;
    });
    return out;
}

function cookieHeader(req, name, value, maxAge) {
    var proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    var secure = proto === 'https' ? '; Secure' : '';
    return name + '=' + encodeURIComponent(value) + '; Max-Age=' + maxAge + '; Path=/; SameSite=Lax' + secure;
}

async function checkAdmin(accessToken) {
    try {
        var res = await fetch(SUPABASE_URL + '/rest/v1/rpc/is_admin', {
            method: 'POST',
            headers: {
                apikey: SUPABASE_KEY,
                Authorization: 'Bearer ' + accessToken,
                'Content-Type': 'application/json'
            },
            body: '{}'
        });
        if (!res.ok) return { valid: false, admin: false };
        var data = await res.json();
        return { valid: true, admin: data === true };
    } catch (e) {
        return { valid: false, admin: false };
    }
}

async function refreshSession(refreshToken) {
    try {
        var res = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
            method: 'POST',
            headers: {
                apikey: SUPABASE_KEY,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ refresh_token: refreshToken })
        });
        if (!res.ok) return null;
        var data = await res.json();
        if (!data || !data.access_token || !data.refresh_token) return null;
        return data;
    } catch (e) {
        return null;
    }
}

module.exports = async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.end('Method Not Allowed');
        return;
    }

    var cookies = parseCookies(req.headers.cookie);
    var accessToken = cookies[AT_COOKIE] || '';
    var refreshToken = cookies[RT_COOKIE] || '';
    var setCookies = [];
    var admin = false;
    var accessValid = false;

    if (accessToken) {
        var check = await checkAdmin(accessToken);
        accessValid = check.valid;
        admin = check.admin;
    }

    if (!accessValid && refreshToken) {
        var refreshed = await refreshSession(refreshToken);
        if (refreshed) {
            accessToken = refreshed.access_token;
            refreshToken = refreshed.refresh_token;
            admin = await checkAdmin(accessToken);
            if (admin) {
                var expiresIn = Number(refreshed.expires_in);
                var atMaxAge = (isFinite(expiresIn) && expiresIn > 60) ? Math.floor(expiresIn) : 3600;
                setCookies.push(cookieHeader(req, AT_COOKIE, accessToken, atMaxAge));
                setCookies.push(cookieHeader(req, RT_COOKIE, refreshToken, RT_MAX_AGE));
            }
        }
    }

    res.statusCode = admin ? 200 : 403;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (setCookies.length) res.setHeader('Set-Cookie', setCookies);

    if (admin) {
        res.setHeader('Content-Security-Policy', ADMIN_CSP);
        res.end(req.method === 'HEAD' ? undefined : ADMIN_HTML);
    } else {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        res.end(req.method === 'HEAD' ? undefined : FORBIDDEN_HTML);
    }
};
