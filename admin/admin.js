/* Borealis admin panel — all access checks happen on the server (Supabase RLS + admin RPCs). */
(function () {
    'use strict';

    var SUPABASE_URL = 'https://kunvpmalfcdwhtniypbe.supabase.co';
    var SUPABASE_KEY = 'sb_publishable_p3gcWkFFRliWRpVA8kfbpw_4ZZb_fJB';
    var IDLE_LIMIT_MS = 20 * 60 * 1000;
    var MSG_PAGE_SIZE = 25;

    var $ = function (id) { return document.getElementById(id); };

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        $('bootView').innerHTML = '<p>Could not load the admin script.</p>';
        return;
    }

    var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

    var VIEW_META = {
        overview: { title: 'Overview' },
        messages: { title: 'Messages' },
        reports: { title: 'Reports' },
        people: { title: 'People' },
        presence: { title: 'Presence' },
        rooms: { title: 'Game rooms' },
        audit: { title: 'Audit log' }
    };

    var state = {
        admin: null,
        view: 'overview',
        viewToken: 0,
        users: null,
        usersById: new Map(),
        msg: { page: 0, search: '', channel: '', user: '', selected: new Set() },
        reports: { status: 'open' },
        people: { search: '', filter: '' },
        audit: { action: '' },
        moderation: { mutes_enabled: true, bans_enabled: true },
        presenceShowAll: false
    };

    /* ---------- HELPERS ---------- */
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function isSafeAvatar(url) {
        return typeof url === 'string' && (/^https?:\/\/[^\s]+$/i.test(url) || /^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(url));
    }

    function initials(name) {
        var parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return '?';
        if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
        return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
    }

    function avatarHtml(name, url, cls) {
        var c = 'avatar' + (cls ? ' ' + cls : '');
        var ini = esc(initials(name));
        if (url && isSafeAvatar(url)) {
            return '<span class="' + c + '" aria-hidden="true">' + ini + '<img src="' + esc(url) + '" alt="" loading="lazy" referrerpolicy="no-referrer"></span>';
        }
        return '<span class="' + c + '" aria-hidden="true">' + ini + '</span>';
    }

    function fmtDate(v) {
        if (!v) return '—';
        var d = new Date(v);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function timeAgo(v) {
        if (!v) return '—';
        var t = new Date(v).getTime();
        if (!isFinite(t)) return '—';
        var s = Math.round((Date.now() - t) / 1000);
        if (s < 0) s = 0;
        if (s < 45) return 'just now';
        if (s < 3600) return Math.round(s / 60) + ' min ago';
        if (s < 86400) return Math.round(s / 3600) + ' h ago';
        if (s < 86400 * 30) return Math.round(s / 86400) + ' d ago';
        if (s < 86400 * 365) return Math.round(s / (86400 * 30)) + ' mo ago';
        return Math.round(s / (86400 * 365)) + ' y ago';
    }

    function fmtNum(v) {
        if (v === null || typeof v === 'undefined' || v === '') return '—';
        var n = Number(v);
        if (!isFinite(n)) return String(v);
        return n.toLocaleString();
    }

    function formatBytes(v) {
        var n = Number(v);
        if (!isFinite(n) || n <= 0) return '0 B';
        var units = ['B', 'KB', 'MB', 'GB', 'TB'];
        var i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
        var num = n / Math.pow(1024, i);
        return (i === 0 || num >= 100 ? Math.round(num) : num.toFixed(1)) + ' ' + units[i];
    }

    function staffName(id) {
        if (!id) return 'System';
        var actor = state.usersById.get(id);
        if (actor) return actor.pseudo ? '@' + actor.pseudo : (actor.display_name || actor.email || 'Staff');
        return 'Staff';
    }

    function setReportsBadge(count) {
        var el = $('navReportsBadge');
        if (!el) return;
        var n = (count === null || typeof count === 'undefined' || count === '') ? NaN : Number(count);
        if (!isFinite(n) || n <= 0) {
            el.hidden = true;
            el.textContent = '';
            return;
        }
        el.textContent = n > 99 ? '99+' : String(n);
        el.hidden = false;
    }

    async function refreshReportsBadge() {
        try {
            var res = await sb.from('chat_reports').select('id', { count: 'exact', head: true }).eq('status', 'open');
            if (!res.error) setReportsBadge(typeof res.count === 'number' ? res.count : null);
        } catch (e) { /* the badge is optional */ }
    }

    function mutedTagTitle(u) {
        var parts = [u.muted_until ? 'Until ' + fmtDate(u.muted_until) : 'Permanent'];
        if (u.muted_reason) parts.push('Reason: ' + u.muted_reason);
        if (u.muted_by_name) parts.push('By ' + u.muted_by_name);
        return parts.join(' · ');
    }

    function bannedTagTitle(u) {
        var parts = [u.ban_expires_at ? 'Until ' + fmtDate(u.ban_expires_at) : 'Permanent'];
        if (u.ban_reason) parts.push('Reason: ' + u.ban_reason);
        if (u.banned_by_name) parts.push('By ' + u.banned_by_name);
        return parts.join(' · ');
    }

    function localDatetimeValue(date) {
        function p(n) { return String(n).padStart(2, '0'); }
        return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate()) + 'T' + p(date.getHours()) + ':' + p(date.getMinutes());
    }

    function errorText(e) {
        return (e && e.message) ? e.message : String(e || 'Something went wrong.');
    }

    async function rpc(name, args) {
        var res = await sb.rpc(name, args || {});
        if (res.error) throw new Error(res.error.message || 'Request failed.');
        return res.data;
    }

    function toast(message, kind) {
        var el = document.createElement('div');
        el.className = 'toast' + (kind ? ' ' + kind : '');
        el.textContent = message;
        $('toastRoot').appendChild(el);
        setTimeout(function () { el.remove(); }, 3800);
    }

    var activeModal = null;

    function onModalKeydown(e) {
        if (e.key === 'Escape' && activeModal) {
            e.preventDefault();
            closeModal();
        }
    }

    function closeModal() {
        if (!activeModal) return;
        var cb = activeModal.onClose;
        activeModal = null;
        document.removeEventListener('keydown', onModalKeydown);
        $('modalRoot').innerHTML = '';
        if (cb) { try { cb(); } catch (e) { /* ignore */ } }
    }

    function openModal(opts) {
        closeModal();
        var root = $('modalRoot');
        root.innerHTML = '<div class="modal-overlay"><div class="modal' + (opts.narrow ? ' narrow' : '') + '" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">'
            + '<div class="modal-head"><h2 class="modal-title">' + esc(opts.title) + '</h2><button class="icon-btn" type="button" data-close aria-label="Close dialog">✕</button></div>'
            + '<div class="modal-body">' + (opts.bodyHtml || '') + '</div>'
            + (opts.footHtml ? '<div class="modal-foot">' + opts.footHtml + '</div>' : '')
            + '</div></div>';
        var overlay = root.firstElementChild;
        var modal = overlay.querySelector('.modal');
        activeModal = { onClose: opts.onClose || null };
        overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) closeModal(); });
        overlay.querySelectorAll('[data-close]').forEach(function (b) {
            b.addEventListener('click', function () { closeModal(); });
        });
        document.addEventListener('keydown', onModalKeydown);
        if (typeof opts.onMount === 'function') opts.onMount(modal);
        var focusTarget = modal.querySelector('input:not([type="hidden"]), textarea, select, button.danger, button.primary');
        if (focusTarget) { try { focusTarget.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
        return modal;
    }

    function confirmDialog(opts) {
        return new Promise(function (resolve) {
            var settled = false;
            function finish(val) {
                if (settled) return;
                settled = true;
                resolve(val);
                closeModal();
            }
            var body = '<div class="modal-text">' + (opts.messageHtml || '') + '</div>'
                + (opts.requireText ? '<div class="field mt"><label for="confirmTextInput">Type <span class="mono">' + esc(opts.requireText) + '</span> to confirm</label><input id="confirmTextInput" class="input" type="text" autocomplete="off" spellcheck="false"></div>' : '');
            var modal = openModal({
                title: opts.title,
                narrow: true,
                bodyHtml: body,
                footHtml: '<button class="btn ghost" type="button" data-cancel>Cancel</button>'
                    + '<button class="btn ' + (opts.danger === false ? 'primary' : 'danger') + '" type="button" id="confirmActionBtn"' + (opts.requireText ? ' disabled' : '') + '>' + esc(opts.confirmLabel || 'Confirm') + '</button>',
                onClose: function () { if (!settled) { settled = true; resolve(false); } }
            });
            var actionBtn = modal.querySelector('#confirmActionBtn');
            modal.querySelector('[data-cancel]').addEventListener('click', function () { finish(false); });
            if (opts.requireText) {
                var inp = modal.querySelector('#confirmTextInput');
                inp.addEventListener('input', function () { actionBtn.disabled = inp.value.trim() !== opts.requireText; });
                inp.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter' && !actionBtn.disabled) { e.preventDefault(); finish(true); }
                });
            }
            actionBtn.addEventListener('click', function () { if (!actionBtn.disabled) finish(true); });
        });
    }

    /* ---------- SESSION ---------- */
    var lastActivity = Date.now();
    var lastTouch = 0;
    var signingOut = false;

    function setSub(text) { $('viewSub').textContent = text || ''; }

    function ensureUsers(force) {
        if (state.users && !force) return Promise.resolve(state.users);
        return rpc('admin_list_users', { p_search: '', p_limit: 200, p_offset: 0 }).then(function (data) {
            state.users = (data && Array.isArray(data.users)) ? data.users : [];
            state.usersById = new Map(state.users.map(function (u) { return [u.user_id, u]; }));
            return state.users;
        });
    }

    function renderWho() {
        if (!state.admin) return;
        var email = state.admin.email || '';
        var local = email ? email.split('@')[0] : 'Admin';
        $('who').innerHTML = '<strong>' + esc(local) + '</strong>';
    }

    var SESSION_AT_COOKIE = 'borealis_sb_at';
    var SESSION_RT_COOKIE = 'borealis_sb_rt';

    function cookieGet(name) {
        var parts = document.cookie.split(';');
        for (var i = 0; i < parts.length; i++) {
            var c = parts[i].trim();
            if (c.indexOf(name + '=') === 0) {
                try { return decodeURIComponent(c.slice(name.length + 1)); } catch (e) { return c.slice(name.length + 1); }
            }
        }
        return '';
    }

    function clearSessionCookies() {
        var secure = location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = SESSION_AT_COOKIE + '=; Max-Age=0; Path=/; SameSite=Lax' + secure;
        document.cookie = SESSION_RT_COOKIE + '=; Max-Age=0; Path=/; SameSite=Lax' + secure;
    }

    function showForbidden() {
        state.admin = null;
        state.viewToken++;
        setReportsBadge(null);
        closeModal();
        $('appView').hidden = true;
        var boot = $('bootView');
        boot.hidden = false;
        boot.className = 'forbidden-view';
        boot.innerHTML = '<div class="forbidden-card">'
            + '<div class="brand-row"><span class="brand-mark" aria-hidden="true">✦</span><span class="brand-name">Borealis</span><span class="brand-tag">Admin</span></div>'
            + '<h1 class="forbidden-title">403</h1>'
            + '<p class="forbidden-text">You do not have admin access. Log in as an owner account on Borealis first.</p>'
            + '<p><a href="/">Back to Borealis</a></p>'
            + '</div>';
    }

    function showApp() {
        $('bootView').hidden = true;
        $('appView').hidden = false;
        renderWho();
        state.users = null;
        state.usersById = new Map();
        state.msg = { page: 0, search: '', channel: '', user: '', selected: new Set() };
        state.reports = { status: 'open' };
        state.people = { search: '', filter: '' };
        state.audit = { action: '' };
        state.moderation = { mutes_enabled: true, bans_enabled: true };
        state.presenceShowAll = false;
        lastActivity = Date.now();
        loadView('overview');
    }

    async function checkAdminSession() {
        var res = await sb.rpc('admin_whoami');
        if (res.error) throw new Error(res.error.message || 'Could not verify admin access.');
        if (res.data && res.data.is_admin === true) {
            state.admin = res.data;
            return true;
        }
        return false;
    }

    async function signOut() {
        if (signingOut) return;
        signingOut = true;
        clearSessionCookies();
        try { await sb.auth.signOut(); } catch (e) { /* ignore */ }
        signingOut = false;
        window.location.replace('/');
    }

    async function boot() {
        try {
            var at = cookieGet(SESSION_AT_COOKIE);
            var rt = cookieGet(SESSION_RT_COOKIE);
            if (at && rt) {
                try { await sb.auth.setSession({ access_token: at, refresh_token: rt }); } catch (e) { /* ignore */ }
            }
            var sess = await sb.auth.getSession();
            if (sess && sess.data && sess.data.session) {
                var ok = false;
                try { ok = await checkAdminSession(); } catch (e) { ok = false; }
                if (ok) { showApp(); return; }
            }
        } catch (e) { /* ignore */ }
        showForbidden();
    }

    function checkIdle() {
        if (!state.admin) return;
        if (Date.now() - lastActivity > IDLE_LIMIT_MS) {
            signOut();
        }
    }

    /* ---------- VIEW LOADER ---------- */
    async function loadView(name) {
        if (!state.admin) return;
        state.view = name;
        var token = ++state.viewToken;
        document.querySelectorAll('.nav-item').forEach(function (btn) {
            btn.classList.toggle('active', btn.dataset.view === name);
        });
        $('viewTitle').textContent = VIEW_META[name] ? VIEW_META[name].title : 'Admin';
        setSub('');
        $('view').innerHTML = '<div class="card"><div class="empty-state">Loading…</div></div>';
        try {
            if (name === 'overview') await loadOverview(token);
            else if (name === 'messages') await loadMessages(token);
            else if (name === 'reports') await loadReports(token);
            else if (name === 'people') await loadPeople(token);
            else if (name === 'presence') await loadPresence(token);
            else if (name === 'rooms') await loadRooms(token);
            else if (name === 'audit') await loadAudit(token);
        } catch (e) {
            if (token !== state.viewToken) return;
            $('view').innerHTML = '<div class="card"><div class="empty-state"><strong>Could not load this section</strong>' + esc(errorText(e)) + '</div></div>';
        }
    }

    /* ---------- OVERVIEW ---------- */
    function moderationCardHtml(data) {
        var mutesOn = data.mutes_enabled !== false;
        var bansOn = data.bans_enabled !== false;
        var mutedTotal = Number(data.muted_total) || 0;
        var bannedTotal = Number(data.banned_total) || 0;
        var pillClass = (mutesOn && bansOn) ? 'ok' : ((mutesOn || bansOn) ? 'warn' : 'danger');
        var pillText = (mutesOn && bansOn) ? 'All on' : ((mutesOn || bansOn) ? 'Partly on' : 'All off');
        return '<section class="card mod-card" id="modControlsCard">'
            + '<div class="card-head"><h2>Moderation controls</h2><span class="pill ' + pillClass + '">' + pillText + '</span></div>'
            + '<div class="mod-switch-row"><div class="mod-switch-text"><div class="list-title">Chat mutes</div>'
            + '<div class="small dim">Muted people cannot send chat messages.</div></div>'
            + '<button type="button" class="switch' + (mutesOn ? ' on' : '') + '" id="modMutesSwitch" role="switch" aria-checked="' + (mutesOn ? 'true' : 'false') + '" aria-label="Chat mutes"><span class="switch-knob"></span></button></div>'
            + '<div class="mod-switch-row"><div class="mod-switch-text"><div class="list-title">Account bans</div>'
            + '<div class="small dim">Banned people cannot chat, upload files or play games.</div></div>'
            + '<button type="button" class="switch' + (bansOn ? ' on' : '') + '" id="modBansSwitch" role="switch" aria-checked="' + (bansOn ? 'true' : 'false') + '" aria-label="Account bans"><span class="switch-knob"></span></button></div>'
            + '<div class="mod-card-foot"><span class="small dim">Changes save right away and go to the audit log.</span>'
            + '<span class="small dim">' + mutedTotal + ' active mute' + (mutedTotal === 1 ? '' : 's') + ' · ' + bannedTotal + ' active ban' + (bannedTotal === 1 ? '' : 's') + '</span></div>'
            + '</section>';
    }

    async function applyModerationSettings(data, nextMutes, nextBans, buttons) {
        var turningMutesOff = (data.mutes_enabled !== false) && !nextMutes;
        var turningBansOff = (data.bans_enabled !== false) && !nextBans;
        if (turningMutesOff || turningBansOff) {
            var lines = [];
            var mt = Number(data.muted_total) || 0;
            var bt = Number(data.banned_total) || 0;
            if (turningMutesOff) lines.push('This removes <strong>' + mt + '</strong> active mute' + (mt === 1 ? '' : 's') + '.');
            if (turningBansOff) lines.push('This removes <strong>' + bt + '</strong> active ban' + (bt === 1 ? '' : 's') + '.');
            var ok = await confirmDialog({
                title: turningMutesOff ? 'Turn off chat mutes?' : 'Turn off account bans?',
                messageHtml: lines.join(' ') + '<div class="small dim mt">People affected can chat or use the site again right away. You can turn the switch back on later.</div>',
                confirmLabel: 'Turn off'
            });
            if (!ok) return false;
        }
        (buttons || []).forEach(function (b) { if (b) b.disabled = true; });
        try {
            var res = await rpc('admin_set_moderation_settings', { p_mutes_enabled: nextMutes, p_bans_enabled: nextBans });
            var msg = 'Moderation settings saved.';
            if (res && Number(res.cleared_mutes) > 0) msg += ' Removed ' + res.cleared_mutes + ' mute' + (Number(res.cleared_mutes) === 1 ? '' : 's') + '.';
            if (res && Number(res.cleared_bans) > 0) msg += ' Removed ' + res.cleared_bans + ' ban' + (Number(res.cleared_bans) === 1 ? '' : 's') + '.';
            toast(msg, 'ok');
            state.users = null;
            if (state.admin) loadView('overview');
            return true;
        } catch (e) {
            (buttons || []).forEach(function (b) { if (b) b.disabled = false; });
            toast(errorText(e), 'err');
            if (state.admin) loadView('overview');
            return false;
        }
    }

    function bindModerationSwitches(data) {
        var mutesBtn = $('modMutesSwitch');
        var bansBtn = $('modBansSwitch');
        if (!mutesBtn || !bansBtn) return;
        mutesBtn.addEventListener('click', function () {
            applyModerationSettings(data, data.mutes_enabled === false, data.bans_enabled !== false, [mutesBtn, bansBtn]);
        });
        bansBtn.addEventListener('click', function () {
            applyModerationSettings(data, data.mutes_enabled !== false, data.bans_enabled === false, [mutesBtn, bansBtn]);
        });
    }

    function statTileHtml(s) {
        var cls = 'stat' + (s.tone ? ' tone-' + s.tone : '') + (s.href ? ' stat-link' : '');
        var inner = '<div class="stat-top"><span class="stat-label">' + esc(s.label) + '</span>'
            + (s.href ? '<span class="stat-go" aria-hidden="true">→</span>' : '')
            + '</div>'
            + '<div class="stat-value">' + esc(s.value) + '</div>'
            + '<div class="stat-hint">' + esc(s.hint) + '</div>';
        if (s.href) {
            return '<button type="button" class="' + cls + '" data-goto="' + esc(s.href) + '"'
                + (s.filter ? ' data-goto-filter="' + esc(s.filter) + '"' : '') + '>' + inner + '</button>';
        }
        return '<div class="' + cls + '">' + inner + '</div>';
    }

    function attentionHtml(alerts) {
        if (!alerts.length) {
            return '<div class="attention-bar ok"><span class="attention-mark" aria-hidden="true">✓</span>'
                + '<div class="attention-copy"><strong>All clear</strong><span>No open reports. Chat mutes and account bans are on.</span></div></div>';
        }
        return '<div class="attention-list">' + alerts.map(function (a) {
            return '<div class="attention-bar ' + a.kind + '">'
                + '<span class="attention-mark" aria-hidden="true">!</span>'
                + '<div class="attention-copy"><strong>' + esc(a.title) + '</strong><span>' + esc(a.text) + '</span></div>'
                + '<button class="btn small' + (a.kind === 'danger' ? ' danger' : '') + '" type="button" data-attention="' + esc(a.act) + '">' + esc(a.btn) + '</button>'
                + '</div>';
        }).join('') + '</div>';
    }

    function weekDayBuckets() {
        var now = new Date();
        var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        var out = [];
        for (var i = 6; i >= 0; i--) {
            var start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
            var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
            out.push({
                start: start,
                end: end,
                day: start.toLocaleDateString(undefined, { weekday: 'short' }),
                full: start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
                isToday: i === 0
            });
        }
        return out;
    }

    function weekSeriesHtml(series) {
        var head = '<div class="week-chart-head"><span class="week-series-label">' + esc(series.label) + '</span>'
            + '<span class="week-series-total">' + (series.counts ? esc(series.total) : '—') + '</span></div>';
        if (!series.counts) {
            return '<div class="week-chart ' + series.cls + '">' + head
                + '<div class="empty-note bad"><span class="dot"></span>' + esc(series.failText || 'Could not load.') + '</div></div>';
        }
        var max = 1;
        for (var i = 0; i < series.counts.length; i++) {
            if (series.counts[i] > max) max = series.counts[i];
        }
        var summary = [];
        var cols = series.counts.map(function (n, idx) {
            var d = series.days[idx];
            var unit = n === 1 ? series.unit[0] : series.unit[1];
            summary.push(d.day + ' ' + n);
            var tip = d.full + (d.isToday ? ' (today)' : '') + ': ' + fmtNum(n) + ' ' + unit;
            var barH = n > 0 ? Math.max(6, Math.round((n / max) * 64)) : 2;
            var barY = 64 - barH;
            return '<div class="week-col' + (d.isToday ? ' is-today' : '') + '" title="' + esc(tip) + '">'
                + '<span class="week-val' + (n ? '' : ' is-zero') + '">' + esc(fmtNum(n)) + '</span>'
                + '<div class="week-track"><svg class="week-bar" viewBox="0 0 24 64" preserveAspectRatio="none" aria-hidden="true">'
                + '<rect class="week-rect' + (n ? '' : ' is-empty') + '" x="0" y="' + barY + '" width="24" height="' + barH + '" rx="4"></rect>'
                + '</svg></div>'
                + '<span class="week-day">' + esc(d.day) + '</span>'
                + '</div>';
        }).join('');
        return '<div class="week-chart ' + series.cls + '">' + head
            + '<div class="week-bars" role="img" aria-label="' + esc(series.label + ' per day: ' + summary.join(', ')) + '">' + cols + '</div>'
            + (series.note ? '<div class="week-note">' + esc(series.note) + '</div>' : '')
            + '</div>';
    }

    function weekChartCardHtml(days, messages, signups, signupsNote) {
        var msgTotal = messages ? messages.reduce(function (a, b) { return a + b; }, 0) : null;
        var signupTotal = signups ? signups.reduce(function (a, b) { return a + b; }, 0) : null;
        var pillParts = [
            msgTotal === null ? 'messages unavailable' : fmtNum(msgTotal) + ' message' + (msgTotal === 1 ? '' : 's'),
            signupTotal === null ? 'new people unavailable' : fmtNum(signupTotal) + ' new ' + (signupTotal === 1 ? 'person' : 'people')
        ];
        return '<section class="card week-card">'
            + '<div class="card-head"><h2>Last 7 days</h2><span class="pill">' + esc(pillParts.join(' · ')) + '</span></div>'
            + '<div class="week-charts">'
            + weekSeriesHtml({ cls: 'messages', label: 'Messages sent', total: msgTotal, counts: messages, days: days, unit: ['message', 'messages'], failText: 'Could not load messages.' })
            + weekSeriesHtml({ cls: 'signups', label: 'New people', total: signupTotal, counts: signups, days: days, unit: ['new person', 'new people'], failText: 'Could not load people.', note: signupsNote || '' })
            + '</div></section>';
    }

    async function loadOverview(token) {
        var days = weekDayBuckets();
        var overviewPromises = [
            rpc('admin_overview'),
            ensureUsers().catch(function () { return []; }),
            sb.from('chat_reports')
                .select('id,message_id,message_user_id,message_username,message_content,channel,reporter_name,reason,created_at', { count: 'exact' })
                .eq('status', 'open')
                .order('created_at', { ascending: false })
                .limit(4)
                .then(function (r) { return r.error ? { error: r.error } : r; }, function (e) { return { error: e }; }),
            sb.from('admin_audit_log')
                .select('id,admin_id,action,target,details,created_at')
                .order('created_at', { ascending: false })
                .limit(6)
                .then(function (r) { return r.error ? { error: r.error } : r; }, function (e) { return { error: e }; })
        ];
        days.forEach(function (d) {
            overviewPromises.push(
                sb.from('chat_messages')
                    .select('id', { count: 'exact', head: true })
                    .gte('created_at', d.start.toISOString())
                    .lt('created_at', d.end.toISOString())
                    .then(function (r) { return (r && !r.error && typeof r.count === 'number') ? r.count : null; },
                          function () { return null; })
            );
        });
        var results = await Promise.all(overviewPromises);
        if (token !== state.viewToken) return;
        var data = results[0] || {};
        var reportsRes = results[2] || {};
        var auditRes = results[3] || {};
        var dayCounts = results.slice(4, 11);
        var messagesWeek = (dayCounts.length === days.length && dayCounts.indexOf(null) === -1) ? dayCounts : null;
        var reports = [];
        var openReports = null;
        if (!reportsRes.error) {
            reports = Array.isArray(reportsRes.data) ? reportsRes.data : [];
            openReports = (typeof reportsRes.count === 'number') ? reportsRes.count : reports.length;
        }
        var auditLogs = (!auditRes.error && Array.isArray(auditRes.data)) ? auditRes.data : [];
        setReportsBadge(openReports);
        state.moderation.mutes_enabled = data.mutes_enabled !== false;
        state.moderation.bans_enabled = data.bans_enabled !== false;
        var mutesOn = data.mutes_enabled !== false;
        var bansOn = data.bans_enabled !== false;
        var mutedTotal = Number(data.muted_total) || 0;
        var bannedTotal = Number(data.banned_total) || 0;
        var usersTotal = Number(data.users_total) || 0;
        var roomsTotal = Number(data.rooms_total) || 0;
        var usersWeek = (Array.isArray(results[1]) && results[1].length) ? results[1] : [];
        var signupsWeek = null;
        if (usersWeek.length || usersTotal === 0) {
            signupsWeek = days.map(function (d) {
                var from = d.start.getTime(), to = d.end.getTime();
                var c = 0;
                for (var ui = 0; ui < usersWeek.length; ui++) {
                    var t = Date.parse(usersWeek[ui] && usersWeek[ui].created_at);
                    if (isFinite(t) && t >= from && t < to) c++;
                }
                return c;
            });
        }
        var signupsNote = (signupsWeek && usersTotal > usersWeek.length)
            ? 'Counts the newest ' + usersWeek.length + ' accounts only.'
            : '';
        setSub('Updated ' + new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));

        var stats = [
            {
                label: 'Open reports',
                value: openReports === null ? '—' : fmtNum(openReports),
                hint: openReports === null ? 'could not load' : (openReports > 0 ? 'waiting for review' : 'nothing waiting'),
                tone: openReports === null ? '' : (openReports > 0 ? 'warn' : 'ok'),
                href: 'reports'
            },
            { label: 'Online now', value: fmtNum(data.online_now), hint: fmtNum(usersTotal) + (usersTotal === 1 ? ' person' : ' people') + ' total', href: 'presence' },
            { label: 'Muted', value: fmtNum(mutedTotal), hint: mutesOn ? 'mutes are on' : 'mutes are off', tone: mutesOn ? '' : 'danger', href: 'people', filter: 'muted' },
            { label: 'Banned', value: fmtNum(bannedTotal), hint: bansOn ? 'bans are on' : 'bans are off', tone: bansOn ? '' : 'danger', href: 'people', filter: 'banned' },
            { label: 'Messages', value: fmtNum(data.messages_total), hint: fmtNum(data.messages_today) + ' in the last 24 h', href: 'messages' },
            { label: 'Active rooms', value: fmtNum(data.rooms_active == null ? 0 : data.rooms_active), hint: fmtNum(roomsTotal) + ' room' + (roomsTotal === 1 ? '' : 's') + ' in total', href: 'rooms' },
            { label: 'Files', value: fmtNum(data.files_total == null ? 0 : data.files_total), hint: 'stored uploads' },
            { label: 'Storage', value: formatBytes(data.storage_bytes), hint: 'used by files' }
        ];
        var statsHtml = stats.map(statTileHtml).join('');

        var alerts = [];
        if (openReports === null) {
            alerts.push({ kind: 'warn', title: 'Open reports could not be checked', text: 'Open the reports page to see if anything is waiting.', btn: 'Open reports', act: 'goto-reports' });
        } else if (openReports > 0) {
            alerts.push({
                kind: 'warn',
                title: openReports + ' open report' + (openReports === 1 ? '' : 's') + (openReports === 1 ? ' needs' : ' need') + ' review',
                text: 'People reported chat messages. Check them before they pile up.',
                btn: 'Review reports',
                act: 'goto-reports'
            });
        }
        if (!mutesOn) {
            alerts.push({ kind: 'danger', title: 'Chat mutes are turned off', text: 'Muted people can send chat messages again while this is off.', btn: 'Turn mutes on', act: 'mutes-on' });
        }
        if (!bansOn) {
            alerts.push({ kind: 'danger', title: 'Account bans are turned off', text: 'Banned accounts can use Borealis again while this is off.', btn: 'Turn bans on', act: 'bans-on' });
        }

        var reportsCardHtml;
        if (openReports === null) {
            reportsCardHtml = '<section class="card compact"><div class="card-head"><h2>Open reports</h2><button class="btn ghost small" type="button" data-goto="reports">All reports</button></div>'
                + '<div class="empty-note bad"><span class="dot"></span>Could not load open reports.</div></section>';
        } else if (!openReports) {
            reportsCardHtml = '<section class="card compact"><div class="card-head"><h2>Open reports <span class="pill ok">0 open</span></h2><button class="btn ghost small" type="button" data-goto="reports">All reports</button></div>'
                + '<div class="empty-note"><span class="dot"></span>No open reports. Reported messages show up here.</div></section>';
        } else {
            var reportRowsHtml = reports.map(function (r) {
                var author = r.message_username || 'Guest';
                var meta = [];
                if (r.reporter_name) meta.push('by ' + r.reporter_name);
                if (r.reason) meta.push('reason: ' + r.reason);
                return '<div class="list-row report-row">' + avatarHtml(author, '', 'sm')
                    + '<div class="list-main">'
                    + '<div class="list-top"><span class="list-title">' + esc(author) + '</span>'
                    + '<span class="pill">#' + esc(r.channel || 'general') + '</span>'
                    + '<span class="list-meta">' + esc(timeAgo(r.created_at)) + '</span></div>'
                    + '<div class="list-text report-quote">' + esc(r.message_content || '(message no longer available)') + '</div>'
                    + (meta.length ? '<div class="list-meta">Reported ' + esc(meta.join(' · ')) + '</div>' : '')
                    + '<div class="report-actions">'
                    + '<button class="btn ghost small" type="button" data-ov-dismiss="' + esc(r.id) + '">Dismiss</button>'
                    + '<button class="btn danger small" type="button" data-ov-delete="' + esc(r.id) + '">Delete message</button>'
                    + '</div></div></div>';
            }).join('');
            reportsCardHtml = '<section class="card">'
                + '<div class="card-head"><h2>Open reports <span class="pill warn">' + esc(fmtNum(openReports)) + ' open</span></h2>'
                + '<button class="btn ghost small" type="button" data-goto="reports">All reports</button></div>'
                + '<div class="list">' + reportRowsHtml + '</div>'
                + (openReports > reports.length ? '<div class="small dim mt">Showing ' + reports.length + ' of ' + esc(fmtNum(openReports)) + '. Open reports to see the rest.</div>' : '')
                + '</section>';
        }

        var recentMsgs = data.recent_messages || [];
        var msgsHtml = recentMsgs.length
            ? '<div class="list">' + recentMsgs.map(function (m) {
                return '<div class="list-row">' + avatarHtml(m.username, '', 'sm')
                    + '<div class="list-main"><div class="list-top"><span class="list-title">' + esc(m.username || 'Guest') + '</span>'
                    + '<span class="pill">#' + esc(m.channel || 'general') + '</span>'
                    + '<span class="list-meta">' + esc(timeAgo(m.created_at)) + '</span></div>'
                    + '<div class="list-text list-excerpt">' + esc(m.content) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="empty-state">No messages.</div>';

        var recentUsers = data.recent_users || [];
        var usersHtml = recentUsers.length
            ? '<div class="list">' + recentUsers.map(function (u) {
                return '<div class="list-row">' + avatarHtml(u.display_name, '', 'sm')
                    + '<div class="list-main"><div class="list-top"><span class="list-title">' + esc(u.display_name || '—') + '</span></div>'
                    + '<div class="list-meta">' + (u.pseudo ? '@' + esc(u.pseudo) + ' · ' : '') + 'joined ' + esc(timeAgo(u.created_at)) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="empty-state">No accounts.</div>';

        var auditHtml = auditLogs.length
            ? '<div class="act-list">' + auditLogs.map(function (log) {
                var details = auditDetailsText(log);
                if (details === '{}') details = '';
                return '<div class="act-row"><span class="act-dot" aria-hidden="true"></span><div class="act-main">'
                    + '<div class="act-top"><span class="act-title">' + esc(AUDIT_ACTIONS[log.action] || log.action) + '</span>'
                    + '<span class="act-time">' + esc(timeAgo(log.created_at)) + '</span></div>'
                    + '<div class="act-sub">' + esc(auditTargetText(log)) + ' · by ' + esc(staffName(log.admin_id)) + '</div>'
                    + (details ? '<div class="act-detail">' + esc(details) + '</div>' : '')
                    + '</div></div>';
            }).join('') + '</div>'
            : '<div class="empty-note' + (auditRes.error ? ' bad' : '') + '"><span class="dot"></span>' + (auditRes.error ? 'Could not load recent staff actions.' : 'No staff actions yet.') + '</div>';

        $('view').innerHTML = attentionHtml(alerts)
            + '<div class="stats-grid kpi-grid">' + statsHtml + '</div>'
            + weekChartCardHtml(days, messagesWeek, signupsWeek, signupsNote)
            + '<div class="overview-grid">'
            + '<div class="overview-col">'
            + reportsCardHtml
            + '<section class="card"><div class="card-head"><h2>Recent messages</h2><button class="btn ghost small" type="button" data-goto="messages">All messages</button></div>' + msgsHtml + '</section>'
            + '</div>'
            + '<div class="overview-col">'
            + moderationCardHtml(data)
            + '<section class="card"><div class="card-head"><h2>New people</h2><button class="btn ghost small" type="button" data-goto="people">All people</button></div>' + usersHtml + '</section>'
            + '<section class="card"><div class="card-head"><h2>Recent staff actions</h2><button class="btn ghost small" type="button" data-goto="audit">Audit log</button></div>' + auditHtml + '</section>'
            + '</div>'
            + '</div>';

        var view = $('view');
        view.querySelectorAll('[data-goto]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var target = btn.dataset.goto;
                if (target === 'people' && btn.dataset.gotoFilter) {
                    state.people.search = '';
                    state.people.filter = btn.dataset.gotoFilter;
                }
                loadView(target);
            });
        });
        view.querySelectorAll('[data-attention]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var act = btn.dataset.attention;
                if (act === 'goto-reports') loadView('reports');
                else if (act === 'mutes-on') applyModerationSettings(data, true, bansOn, []);
                else if (act === 'bans-on') applyModerationSettings(data, mutesOn, true, []);
            });
        });
        view.querySelectorAll('[data-ov-dismiss]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.ovDismiss);
                var ok = await confirmDialog({
                    title: 'Dismiss this report?',
                    messageHtml: 'The message stays in chat.',
                    confirmLabel: 'Dismiss',
                    danger: false
                });
                if (!ok) return;
                btn.disabled = true;
                try {
                    await rpc('admin_resolve_report', { p_id: id, p_action: 'dismiss' });
                    toast('Report dismissed.', 'ok');
                    refreshReportsBadge();
                    if (state.admin && state.view === 'overview') loadView('overview');
                } catch (e) {
                    btn.disabled = false;
                    toast(errorText(e), 'err');
                }
            });
        });
        view.querySelectorAll('[data-ov-delete]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.ovDelete);
                var row = reports.find(function (r) { return Number(r.id) === id; });
                var preview = row
                    ? '<div class="mini-item mt"><div class="grow"><strong>' + esc(row.message_username || 'Guest') + ':</strong> ' + esc(row.message_content || '') + '</div></div>'
                    : 'Cannot be undone.';
                var ok = await confirmDialog({
                    title: 'Delete the reported message?',
                    messageHtml: preview + '<div class="small dim mt">Also resolves every open report for this message.</div>',
                    confirmLabel: 'Delete message'
                });
                if (!ok) return;
                btn.disabled = true;
                try {
                    await rpc('admin_resolve_report', { p_id: id, p_action: 'delete' });
                    toast('Reported message deleted.', 'ok');
                    refreshReportsBadge();
                    if (state.admin && state.view === 'overview') loadView('overview');
                } catch (e) {
                    btn.disabled = false;
                    toast(errorText(e), 'err');
                }
            });
        });
        bindModerationSwitches(data);
    }

    /* ---------- MESSAGES ---------- */
    async function loadMessages(token) {
        await ensureUsers();
        if (token !== state.viewToken) return;
        var m = state.msg;
        var channelSet = new Set();
        var chRes = await sb.from('chat_messages').select('channel').limit(1000);
        if (!chRes.error && chRes.data) {
            chRes.data.forEach(function (r) { if (r.channel) channelSet.add(r.channel); });
        }
        if (m.channel) channelSet.add(m.channel);
        var channels = Array.from(channelSet).sort();

        var from = m.page * MSG_PAGE_SIZE;
        var to = from + MSG_PAGE_SIZE - 1;
        var q = sb.from('chat_messages').select('id,user_id,username,avatar_url,content,channel,created_at', { count: 'exact' });
        if (m.search) q = q.ilike('content', '%' + m.search + '%');
        if (m.channel) q = q.eq('channel', m.channel);
        if (m.user) {
            if (m.user === '__anon__') q = q.is('user_id', null);
            else q = q.eq('user_id', m.user);
        }
        var res = await q.order('created_at', { ascending: false }).range(from, to);
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var rows = res.data || [];
        var total = res.count || 0;
        if (from >= total && m.page > 0) {
            m.page = 0;
            return loadMessages(token);
        }

        var visibleIds = new Set(rows.map(function (r) { return String(r.id); }));
        Array.from(m.selected).forEach(function (id) { if (!visibleIds.has(id)) m.selected.delete(id); });

        var filterActive = !!(m.search || m.channel || m.user);
        setSub(total + (total === 1 ? ' message' : ' messages'));

        var userOptions = state.users.slice().sort(function (a, b) {
            return String(a.display_name || '').localeCompare(String(b.display_name || ''));
        }).map(function (u) {
            return '<option value="' + esc(u.user_id) + '"' + (m.user === u.user_id ? ' selected' : '') + '>'
                + esc(u.display_name || u.pseudo || u.email || 'User') + (u.pseudo ? ' (@' + esc(u.pseudo) + ')' : '') + '</option>';
        }).join('');
        var channelOptions = '<option value="">All channels</option>' + channels.map(function (c) {
            return '<option value="' + esc(c) + '"' + (m.channel === c ? ' selected' : '') + '>#' + esc(c) + '</option>';
        }).join('');

        var rowsHtml = rows.map(function (row) {
            var u = row.user_id ? state.usersById.get(row.user_id) : null;
            var person = u ? (u.pseudo ? '@' + u.pseudo : (u.email || '')) : (row.user_id ? 'unknown account' : 'guest / deleted');
            var checked = m.selected.has(String(row.id));
            return '<tr class="' + (checked ? 'selected' : '') + '" data-row-id="' + esc(row.id) + '">'
                + '<td class="col-check"><input class="msg-check" type="checkbox" data-id="' + esc(row.id) + '" aria-label="Select message ' + esc(row.id) + '"' + (checked ? ' checked' : '') + '></td>'
                + '<td><div class="cell-user">' + avatarHtml(row.username, row.avatar_url) + '<div><div class="list-title">' + esc(row.username || 'Guest') + '</div><div class="cell-sub">' + esc(person) + '</div></div></div></td>'
                + '<td><div class="msg-content">' + esc(row.content) + '</div></td>'
                + '<td><span class="pill">#' + esc(row.channel || 'general') + '</span></td>'
                + '<td class="nowrap"><span title="' + esc(fmtDate(row.created_at)) + '">' + esc(timeAgo(row.created_at)) + '</span><div class="cell-sub">' + esc(fmtDate(row.created_at)) + '</div></td>'
                + '<td class="actions"><button class="btn ghost small" type="button" data-edit="' + esc(row.id) + '">Edit</button><button class="btn danger small" type="button" data-del="' + esc(row.id) + '">Delete</button></td>'
                + '</tr>';
        }).join('');

        var pageCount = Math.max(1, Math.ceil(total / MSG_PAGE_SIZE));
        var tableHtml = rows.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr>'
                + '<th class="col-check"><input type="checkbox" id="msgCheckAll" aria-label="Select all messages on this page"></th>'
                + '<th>Author</th><th>Message</th><th>Channel</th><th>Sent</th><th class="col-actions">Actions</th>'
                + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
                + '<div class="pager"><span>Showing ' + (from + 1) + '–' + Math.min(from + rows.length, total) + ' of ' + total + '</span>'
                + '<div class="pager-btns"><button class="btn ghost small" type="button" id="msgPrev"' + (m.page <= 0 ? ' disabled' : '') + '>Previous</button>'
                + '<button class="btn ghost small" type="button" id="msgNext"' + ((m.page + 1) >= pageCount ? ' disabled' : '') + '>Next</button></div></div>'
            : '<div class="card"><div class="empty-state">No messages.</div></div>';

        $('view').innerHTML = '<form id="msgFilters" class="toolbar" role="search">'
            + '<input id="msgSearch" class="input" type="search" placeholder="Search messages" value="' + esc(m.search) + '" maxlength="200" aria-label="Search messages">'
            + '<select id="msgChannel" class="input" aria-label="Filter by channel">' + channelOptions + '</select>'
            + '<select id="msgUser" class="input" aria-label="Filter by person"><option value="">All people</option><option value="__anon__"' + (m.user === '__anon__' ? ' selected' : '') + '>Guest / deleted</option>' + userOptions + '</select>'
            + '<button class="btn" type="submit">Filter</button>'
            + (filterActive ? '<button class="btn ghost" type="button" id="msgClear">Clear</button>' : '')
            + '<span class="spacer"></span>'
            + '<button class="btn danger small" type="button" id="msgDeleteSelected"' + (m.selected.size ? '' : ' disabled') + '>Delete selected' + (m.selected.size ? ' (' + m.selected.size + ')' : '') + '</button>'
            + '</form>' + tableHtml;

        bindMessageHandlers(rows);
    }

    function bindMessageHandlers(rows) {
        var m = state.msg;
        var panel = $('view');
        var form = panel.querySelector('#msgFilters');
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            m.search = panel.querySelector('#msgSearch').value.trim();
            m.channel = panel.querySelector('#msgChannel').value;
            m.user = panel.querySelector('#msgUser').value;
            m.page = 0;
            m.selected.clear();
            loadView('messages');
        });
        var clearBtn = panel.querySelector('#msgClear');
        if (clearBtn) clearBtn.addEventListener('click', function () {
            m.search = ''; m.channel = ''; m.user = ''; m.page = 0; m.selected.clear();
            loadView('messages');
        });
        panel.querySelector('#msgChannel').addEventListener('change', function () { form.requestSubmit(); });
        panel.querySelector('#msgUser').addEventListener('change', function () { form.requestSubmit(); });

        var delSelBtn = panel.querySelector('#msgDeleteSelected');
        var checkAll = panel.querySelector('#msgCheckAll');
        function updateSelectionUi() {
            delSelBtn.disabled = m.selected.size === 0;
            delSelBtn.textContent = m.selected.size ? 'Delete selected (' + m.selected.size + ')' : 'Delete selected';
            if (checkAll) {
                checkAll.checked = rows.length > 0 && m.selected.size === rows.length;
                checkAll.indeterminate = m.selected.size > 0 && m.selected.size < rows.length;
            }
        }
        function applyCheck(cb, on) {
            var id = String(cb.dataset.id);
            if (on) m.selected.add(id); else m.selected.delete(id);
            var tr = cb.closest('tr');
            if (tr) tr.classList.toggle('selected', on);
        }
        panel.querySelectorAll('.msg-check').forEach(function (cb) {
            cb.addEventListener('change', function () { applyCheck(cb, cb.checked); updateSelectionUi(); });
        });
        if (checkAll) checkAll.addEventListener('change', function () {
            panel.querySelectorAll('.msg-check').forEach(function (cb) { cb.checked = checkAll.checked; applyCheck(cb, checkAll.checked); });
            updateSelectionUi();
        });
        updateSelectionUi();

        delSelBtn.addEventListener('click', async function () {
            if (!m.selected.size) return;
            var ids = Array.from(m.selected).map(Number).filter(function (n) { return isFinite(n); });
            if (!ids.length) return;
            var ok = await confirmDialog({
                title: 'Delete ' + ids.length + ' message' + (ids.length === 1 ? '' : 's') + '?',
                messageHtml: 'Cannot be undone.',
                confirmLabel: 'Delete'
            });
            if (!ok) return;
            try {
                var res = await rpc('admin_delete_messages', { p_ids: ids });
                m.selected.clear();
                var count = (res && typeof res.deleted !== 'undefined') ? res.deleted : ids.length;
                toast('Deleted ' + count + ' message' + (Number(count) === 1 ? '' : 's') + '.', 'ok');
                loadView('messages');
            } catch (e) { toast(errorText(e), 'err'); }
        });

        panel.querySelectorAll('[data-del]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.del);
                var row = rows.find(function (r) { return Number(r.id) === id; });
                var preview = row
                    ? '<div class="mini-item mt"><div class="grow"><strong>' + esc(row.username || 'Guest') + ':</strong> ' + esc(row.content) + '</div></div>'
                    : 'Cannot be undone.';
                var ok = await confirmDialog({ title: 'Delete this message?', messageHtml: preview, confirmLabel: 'Delete' });
                if (!ok) return;
                try {
                    await rpc('admin_delete_message', { p_id: id });
                    toast('Message deleted.', 'ok');
                    loadView('messages');
                } catch (e) { toast(errorText(e), 'err'); }
            });
        });

        panel.querySelectorAll('[data-edit]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var id = Number(btn.dataset.edit);
                var row = rows.find(function (r) { return Number(r.id) === id; });
                if (row) openEditMessageModal(row);
            });
        });

        var prev = panel.querySelector('#msgPrev');
        var next = panel.querySelector('#msgNext');
        if (prev) prev.addEventListener('click', function () {
            if (m.page > 0) { m.page--; m.selected.clear(); loadView('messages'); }
        });
        if (next) next.addEventListener('click', function () {
            m.page++; m.selected.clear(); loadView('messages');
        });
    }

    function openEditMessageModal(row) {
        var modal = openModal({
            title: 'Edit message',
            bodyHtml: '<div class="field"><label for="editMsgContent">Message text</label>'
                + '<textarea id="editMsgContent" class="input" maxlength="1000" rows="5">' + esc(row.content) + '</textarea></div>',
            footHtml: '<button class="btn ghost" type="button" data-cancel>Cancel</button><button class="btn primary" type="button" id="editMsgSave">Save</button>'
        });
        modal.querySelector('[data-cancel]').addEventListener('click', closeModal);
        var saveBtn = modal.querySelector('#editMsgSave');
        saveBtn.addEventListener('click', async function () {
            var content = modal.querySelector('#editMsgContent').value.trim();
            if (!content) { toast('Message cannot be empty.', 'err'); return; }
                            saveBtn.disabled = true;
                saveBtn.textContent = 'Saving…';
                try {
                    await rpc('admin_update_message', { p_id: Number(row.id), p_content: content });
                    closeModal();
                    toast('Message updated.', 'ok');
                    loadView('messages');
                } catch (e) {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Save';
                    toast(errorText(e), 'err');
                }
        });
    }

    /* ---------- REPORTS ---------- */
    async function loadReports(token) {
        await ensureUsers();
        if (token !== state.viewToken) return;
        var filter = state.reports.status || 'open';
        var q = sb.from('chat_reports')
            .select('id,message_id,message_user_id,message_username,message_content,channel,reporter_id,reporter_name,reason,status,created_at,reviewed_by,reviewed_at', { count: 'exact' })
            .order('created_at', { ascending: false })
            .limit(200);
        if (filter !== 'all') q = q.eq('status', filter);
        var res = await q;
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var reports = res.data || [];
        if (filter === 'open') setReportsBadge(typeof res.count === 'number' ? res.count : reports.length);
        setSub(reports.length + (reports.length === 1 ? ' report' : ' reports'));

        var rowsHtml = reports.map(function (r) {
            var reporter = state.usersById.get(r.reporter_id);
            var reporterName = r.reporter_name || (reporter ? (reporter.pseudo ? '@' + reporter.pseudo : (reporter.display_name || reporter.email)) : '') || 'Unknown';
            var author = state.usersById.get(r.message_user_id);
            var authorName = r.message_username || (author ? author.display_name : '') || 'Guest';
            var statusPill = r.status === 'open' ? '<span class="pill warn">Open</span>'
                : (r.status === 'deleted' ? '<span class="pill danger">Message deleted</span>' : '<span class="pill">Dismissed</span>');
            var actions = r.status === 'open'
                ? '<button class="btn small" type="button" data-dismiss="' + esc(r.id) + '">Dismiss</button>'
                    + '<button class="btn danger small" type="button" data-delete-report="' + esc(r.id) + '">Delete message</button>'
                : '<span class="small dim">' + esc(r.reviewed_at ? timeAgo(r.reviewed_at) : '—') + '</span>';
            return '<tr data-report-id="' + esc(r.id) + '">'
                + '<td class="nowrap"><span title="' + esc(fmtDate(r.created_at)) + '">' + esc(timeAgo(r.created_at)) + '</span><div class="cell-sub">' + esc(fmtDate(r.created_at)) + '</div></td>'
                + '<td>' + esc(reporterName) + '</td>'
                + '<td><div class="list-title">' + esc(authorName) + ' <span class="pill">#' + esc(r.channel || 'general') + '</span></div>'
                + '<div class="msg-content report-msg">' + esc(r.message_content || '(message no longer available)') + '</div>'
                + (r.reason ? '<div class="cell-sub">Reason: ' + esc(r.reason) + '</div>' : '') + '</td>'
                + '<td>' + statusPill + '</td>'
                + '<td class="actions">' + actions + '</td>'
                + '</tr>';
        }).join('');

        var options = [['open', 'Open'], ['dismissed', 'Dismissed'], ['deleted', 'Message deleted'], ['all', 'All']].map(function (o) {
            return '<option value="' + o[0] + '"' + (filter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
        }).join('');

        var tableHtml = reports.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr>'
                + '<th>Reported</th><th>Reporter</th><th>Message</th><th>Status</th><th class="col-actions">Actions</th>'
                + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
            : '<div class="card"><div class="empty-state">No ' + (filter === 'all' ? '' : filter + ' ') + 'reports.</div></div>';

        $('view').innerHTML = '<div class="toolbar" role="search">'
            + '<select id="reportStatus" class="input" aria-label="Filter reports by status">' + options + '</select>'
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="reportsReload">Reload</button>'
            + '</div>' + tableHtml;

        var panel = $('view');
        panel.querySelector('#reportStatus').addEventListener('change', function () {
            state.reports.status = panel.querySelector('#reportStatus').value;
            loadView('reports');
        });
        panel.querySelector('#reportsReload').addEventListener('click', function () { loadView('reports'); });
        panel.querySelectorAll('[data-dismiss]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.dismiss);
                var ok = await confirmDialog({
                    title: 'Dismiss this report?',
                    messageHtml: 'The message stays in chat.',
                    confirmLabel: 'Dismiss',
                    danger: false
                });
                if (!ok) return;
                try {
                    await rpc('admin_resolve_report', { p_id: id, p_action: 'dismiss' });
                    toast('Report dismissed.', 'ok');
                    refreshReportsBadge();
                    loadView('reports');
                } catch (e) { toast(errorText(e), 'err'); }
            });
        });
        panel.querySelectorAll('[data-delete-report]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.deleteReport);
                var row = reports.find(function (r) { return Number(r.id) === id; });
                var preview = row
                    ? '<div class="mini-item mt"><div class="grow"><strong>' + esc(row.message_username || 'Guest') + ':</strong> ' + esc(row.message_content || '') + '</div></div>'
                    : 'Cannot be undone.';
                var ok = await confirmDialog({
                    title: 'Delete the reported message?',
                    messageHtml: preview + '<div class="small dim mt">Also resolves every open report for this message.</div>',
                    confirmLabel: 'Delete message'
                });
                if (!ok) return;
                try {
                    await rpc('admin_resolve_report', { p_id: id, p_action: 'delete' });
                    toast('Reported message deleted.', 'ok');
                    refreshReportsBadge();
                    loadView('reports');
                } catch (e) { toast(errorText(e), 'err'); }
            });
        });
    }

    /* ---------- PEOPLE ---------- */
    async function loadPeople(token) {
        var data = await rpc('admin_list_users', { p_search: state.people.search, p_limit: 200, p_offset: 0, p_filter: state.people.filter });
        if (token !== state.viewToken) return;
        var users = (data && Array.isArray(data.users)) ? data.users : [];
        var total = (data && typeof data.total !== 'undefined') ? Number(data.total) : users.length;
        users.forEach(function (u) { state.usersById.set(u.user_id, u); });
        if (!state.people.search && !state.people.filter) state.users = users;
        setSub(total + (total === 1 ? ' account' : ' accounts'));

        var rowsHtml = users.map(function (u) {
            var tags = [];
            if (u.is_admin) tags.push('<span class="pill accent">Admin</span>');
            if (u.is_moderator) tags.push('<span class="pill">Moderator</span>');
            if (u.muted === true || (u.muted === undefined && u.muted_until && new Date(u.muted_until).getTime() > Date.now())) tags.push('<span class="pill danger" title="' + esc(mutedTagTitle(u)) + '">Muted</span>');
            if (u.banned) tags.push('<span class="pill danger" title="' + esc(bannedTagTitle(u)) + '">Banned</span>');
            if (u.online) tags.push('<span class="pill ok"><span class="dot"></span>' + esc(u.activity || 'Online') + '</span>');
            return '<tr>'
                + '<td><div class="cell-user">' + avatarHtml(u.display_name, u.avatar_url)
                + '<div><div class="list-title">' + esc(u.display_name || '—') + '</div>'
                + '<div class="cell-sub">' + (u.pseudo ? '@' + esc(u.pseudo) : 'no pseudo') + ' · ' + esc(u.email || 'no email') + '</div></div></div></td>'
                + '<td><div class="pill-row">' + (tags.join(' ') || '<span class="dim small">—</span>') + '</div></td>'
                + '<td class="nowrap">' + esc(u.message_count == null ? 0 : u.message_count) + '</td>'
                + '<td class="nowrap" title="' + esc(fmtDate(u.last_sign_in_at)) + '">' + esc(u.last_sign_in_at ? timeAgo(u.last_sign_in_at) : 'Never') + '</td>'
                + '<td class="nowrap" title="' + esc(fmtDate(u.created_at)) + '">' + esc(fmtDate(u.created_at)) + '</td>'
                + '<td class="actions"><button class="btn small" type="button" data-manage="' + esc(u.user_id) + '">Manage</button></td>'
                + '</tr>';
        }).join('');

        var tableHtml = users.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr>'
                + '<th>Person</th><th>Status</th><th>Messages</th><th>Last sign-in</th><th>Joined</th><th class="col-actions">Actions</th>'
                + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
                + (total > users.length ? '<div class="pager"><span>Showing ' + users.length + ' of ' + total + '</span></div>' : '')
            : '<div class="card"><div class="empty-state">No people match this search or filter.</div></div>';

        var filterOptions = [['', 'All statuses'], ['muted', 'Muted'], ['banned', 'Banned'], ['moderators', 'Moderators'], ['staff', 'Staff'], ['online', 'Online now']].map(function (o) {
            return '<option value="' + o[0] + '"' + (state.people.filter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
        }).join('');
        var hasPeopleFilter = !!(state.people.search || state.people.filter);
        $('view').innerHTML = '<form id="peopleSearchForm" class="toolbar" role="search">'
            + '<input id="peopleSearch" class="input" type="search" placeholder="Search people" value="' + esc(state.people.search) + '" maxlength="120" aria-label="Search people">'
            + '<select id="peopleFilter" class="input" aria-label="Filter people by status">' + filterOptions + '</select>'
            + '<button class="btn" type="submit">Search</button>'
            + (hasPeopleFilter ? '<button class="btn ghost" type="button" id="peopleClear">Clear</button>' : '')
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="peopleReload">Reload</button>'
            + '</form>' + tableHtml;

        var panel = $('view');
        panel.querySelector('#peopleSearchForm').addEventListener('submit', function (e) {
            e.preventDefault();
            state.people.search = panel.querySelector('#peopleSearch').value.trim();
            state.people.filter = panel.querySelector('#peopleFilter').value;
            loadView('people');
        });
        panel.querySelector('#peopleFilter').addEventListener('change', function () {
            state.people.filter = panel.querySelector('#peopleFilter').value;
            loadView('people');
        });
        var clearBtn = panel.querySelector('#peopleClear');
        if (clearBtn) clearBtn.addEventListener('click', function () {
            state.people.search = '';
            state.people.filter = '';
            loadView('people');
        });
        panel.querySelector('#peopleReload').addEventListener('click', function () {
            state.users = null;
            loadView('people');
        });
        panel.querySelectorAll('[data-manage]').forEach(function (btn) {
            btn.addEventListener('click', function () { openUserDetail(btn.dataset.manage); });
        });
    }

    async function openUserDetail(userId) {
        if (!state.admin) return;
        var detail;
        var settings = { mutes_enabled: state.moderation.mutes_enabled, bans_enabled: state.moderation.bans_enabled };
        try {
            var results = await Promise.all([
                rpc('admin_user_detail', { p_user: userId }),
                rpc('moderation_settings').catch(function () { return null; })
            ]);
            detail = results[0];
            if (results[1]) settings = results[1];
        } catch (e) {
            toast(errorText(e), 'err');
            return;
        }
        if (!state.admin) return;
        state.moderation.mutes_enabled = settings.mutes_enabled !== false;
        state.moderation.bans_enabled = settings.bans_enabled !== false;
        renderUserDetailModal(detail, settings);
    }

    async function refreshAfterUserChange(userId) {
        if (!state.admin) return;
        state.users = null;
        await openUserDetail(userId);
        if (state.admin) loadView('people');
    }

    function renderUserDetailModal(detail, settings) {
        var u = detail.user;
        var messages = detail.messages || [];
        settings = settings || { mutes_enabled: state.moderation.mutes_enabled, bans_enabled: state.moderation.bans_enabled };
        var mutesOn = settings.mutes_enabled !== false;
        var bansOn = settings.bans_enabled !== false;
        var tags = [];
        if (u.is_admin) tags.push('<span class="pill accent">Admin</span>');
        if (u.is_moderator) tags.push('<span class="pill">Moderator</span>');
        if (u.muted === true || (u.muted === undefined && u.muted_until && new Date(u.muted_until).getTime() > Date.now())) tags.push('<span class="pill danger" title="' + esc(mutedTagTitle(u)) + '">Muted</span>');
        if (u.banned) tags.push('<span class="pill danger" title="' + esc(bannedTagTitle(u)) + '">Banned</span>');
        if (u.online) tags.push('<span class="pill ok"><span class="dot"></span>Online</span>');
        if (!tags.length) tags.push('<span class="pill">User</span>');

        var msgsHtml = messages.length
            ? '<div class="mini-list mini-scroll">' + messages.map(function (m) {
                return '<div class="mini-item"><div class="grow"><div class="list-text">' + esc(m.content) + '</div>'
                    + '<div class="list-meta">#' + esc(m.channel || 'general') + ' · ' + esc(fmtDate(m.created_at)) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="small dim">No messages from this account.</div>';

        var banHtml;
        if (u.is_admin) {
            banHtml = '<div class="notice">Admin accounts cannot be banned or deleted.</div>';
        } else if (u.banned) {
            banHtml = '<div class="notice danger"><strong>Banned</strong>'
                + (u.ban_reason ? ' — ' + esc(u.ban_reason) : '')
                + (u.ban_expires_at ? ' · until ' + esc(fmtDate(u.ban_expires_at)) : ' · permanent')
                + (u.banned_by_name ? ' · by ' + esc(u.banned_by_name) : '')
                + (u.banned_at ? ' · since ' + esc(fmtDate(u.banned_at)) : '')
                + '</div><div class="mt"><button class="btn small" type="button" id="udUnbanBtn">Unban account</button></div>';
        } else if (!bansOn) {
            banHtml = '<div class="notice">Account bans are turned off. Turn them on in <strong>Overview → Moderation controls</strong> to ban accounts.</div>';
        } else {
            banHtml = '<div class="quick-picks" role="group" aria-label="Ban length">'
                + '<button type="button" class="pick-btn" data-ban-min="60">1 hour</button>'
                + '<button type="button" class="pick-btn" data-ban-min="1440">1 day</button>'
                + '<button type="button" class="pick-btn" data-ban-min="10080">7 days</button>'
                + '<button type="button" class="pick-btn" data-ban-min="43200">30 days</button>'
                + '<button type="button" class="pick-btn" data-ban-min="0">Permanent</button>'
                + '</div>'
                + '<div class="form-row mt">'
                + '<div class="field"><label for="udBanReason">Reason (optional)</label><input id="udBanReason" class="input" type="text" maxlength="200"></div>'
                + '<div class="field"><label for="udBanUntil">End date (optional)</label><input id="udBanUntil" class="input" type="datetime-local"></div>'
                + '<button class="btn danger" type="button" id="udBanBtn">Ban</button>'
                + '</div>'
                + '<div class="small dim mt">Pick a length to fill the end date. Leave it empty for a permanent ban. Bans also block new sign-ups from this device.</div>';
        }

        var modHtml;
        if (u.is_admin) {
            modHtml = '<div class="notice">Admin accounts already have moderator powers.</div>';
        } else if (u.is_moderator) {
            modHtml = '<div class="notice">Moderator — can mute people in chat for up to 30 minutes and delete up to 5 messages per day.</div>'
                + '<div class="mt"><button class="btn small" type="button" id="udRemoveModBtn">Remove moderator</button></div>';
        } else {
            modHtml = '<div class="form-row">'
                + '<div class="field"><label>Moderator role</label><div class="small dim">Moderators can mute people in chat for up to 30 minutes and delete up to 5 messages per day.</div></div>'
                + '<button class="btn" type="button" id="udMakeModBtn">Make moderator</button>'
                + '</div>';
        }

        var isMuted = u.muted === true || (u.muted === undefined && !!(u.muted_until && new Date(u.muted_until).getTime() > Date.now()));
        var muteHtml;
        if (u.is_admin) {
            muteHtml = '<div class="notice">Admin accounts cannot be muted.</div>';
        } else if (isMuted) {
            muteHtml = '<div class="notice danger"><strong>Muted</strong> — '
                + (u.muted_until ? 'until ' + esc(fmtDate(u.muted_until)) : 'permanent')
                + (u.muted_at ? ' · since ' + esc(fmtDate(u.muted_at)) : '')
                + (u.muted_by_name ? ' · by ' + esc(u.muted_by_name) : '')
                + (u.muted_reason ? '<div class="mt">Reason: ' + esc(u.muted_reason) + '</div>' : '')
                + '</div><div class="mt"><button class="btn small" type="button" id="udUnmuteBtn">Unmute</button></div>';
        } else if (!mutesOn) {
            muteHtml = '<div class="notice">Chat mutes are turned off. Turn them on in <strong>Overview → Moderation controls</strong> to mute people.</div>';
        } else {
            muteHtml = '<div class="quick-picks" role="group" aria-label="Mute length">'
                + '<button type="button" class="pick-btn active" data-mute-min="30">30 min</button>'
                + '<button type="button" class="pick-btn" data-mute-min="60">1 hour</button>'
                + '<button type="button" class="pick-btn" data-mute-min="1440">1 day</button>'
                + '<button type="button" class="pick-btn" data-mute-min="10080">7 days</button>'
                + '<button type="button" class="pick-btn" data-mute-min="0">Permanent</button>'
                + '</div>'
                + '<div class="form-row mt">'
                + '<div class="field"><label for="udMuteMinutes">Minutes</label><input id="udMuteMinutes" class="input" type="number" min="1" max="525600" step="1" value="30"></div>'
                + '<div class="field"><label for="udMuteReason">Reason (optional)</label><input id="udMuteReason" class="input" type="text" maxlength="200"></div>'
                + '<button class="btn danger" type="button" id="udMuteBtn">Mute</button>'
                + '</div>'
                + '<div class="small dim mt">Leave minutes blank for a permanent mute. Muted people cannot send chat messages.</div>';
        }

        var bodyHtml = '<div class="detail-hero">'
            + '<div id="udAvatarWrap">' + avatarHtml(u.display_name, u.avatar_url, 'xl') + '</div>'
            + '<div class="grow"><div class="detail-name">' + esc(u.display_name || '—') + '</div>'
            + '<div class="detail-sub">' + (u.pseudo ? '@' + esc(u.pseudo) + ' · ' : '') + esc(u.email || 'no email') + '</div>'
            + '<div class="detail-tags">' + tags.join(' ') + '</div></div></div>'
            + '<div class="detail-grid">'
            + '<div class="kv"><div class="kv-k">User ID</div><div class="kv-v"><code>' + esc(u.id) + '</code></div></div>'
            + '<div class="kv"><div class="kv-k">Joined</div><div class="kv-v">' + esc(fmtDate(u.created_at)) + '</div></div>'
            + '<div class="kv"><div class="kv-k">Last sign-in</div><div class="kv-v">' + esc(u.last_sign_in_at ? fmtDate(u.last_sign_in_at) : 'Never') + '</div></div>'
            + '<div class="kv"><div class="kv-k">Messages</div><div class="kv-v">' + esc(u.message_count || 0) + '</div></div>'
            + '<div class="kv"><div class="kv-k">Presence</div><div class="kv-v">' + (u.online && u.presence ? esc(u.presence.activity || 'Online') : 'Offline') + '</div></div>'
            + '</div>'
            + '<div class="section-title">Profile</div>'
            + '<form id="udProfileForm">'
            + '<div class="form-grid">'
            + '<div class="field"><label for="udName">Display name</label><input id="udName" class="input" type="text" maxlength="60" value="' + esc(u.display_name || '') + '" required></div>'
            + '<div class="field"><label for="udPseudo">Pseudo</label><input id="udPseudo" class="input" type="text" maxlength="24" value="' + esc(u.pseudo || '') + '" spellcheck="false" autocapitalize="none"></div>'
            + '<div class="field span-2"><label for="udAvatarUrl">Avatar URL</label><input id="udAvatarUrl" class="input" type="text" maxlength="2048" value="' + esc(u.avatar_url || '') + '" placeholder="https://…" spellcheck="false"></div>'
            + '</div>'
            + '<div class="form-row mt"><button class="btn primary" type="submit" id="udProfileSave">Save profile</button></div>'
            + '</form>'
            + '<div class="section-title">Moderation</div>'
            + '<div class="field-label">Moderator role</div>' + modHtml
            + '<div class="field-label mt">Chat mute</div>' + muteHtml
            + '<div class="field-label mt">Ban</div>' + banHtml
            + '<div class="section-title">Messages <span class="muted">' + esc(messages.length) + '</span></div>' + msgsHtml
            + '<div class="section-title">Actions</div>'
            + '<div class="danger-zone">'
            + '<button class="btn danger small" type="button" id="udDelMsgs"' + (u.message_count ? '' : ' disabled') + '>Delete messages (' + esc(u.message_count || 0) + ')</button>'
            + '<button class="btn danger small" type="button" id="udClearPresence">Clear presence</button>'
            + '<button class="btn danger small" type="button" id="udDelUser"' + (u.is_admin ? ' disabled' : '') + '>Delete account</button>'
            + '</div>';

        var modal = openModal({
            title: 'Person',
            bodyHtml: bodyHtml,
            footHtml: '<button class="btn ghost" type="button" data-cancel>Close</button>'
        });
        modal.querySelector('[data-cancel]').addEventListener('click', closeModal);

        var nameInput = modal.querySelector('#udName');
        var pseudoInput = modal.querySelector('#udPseudo');
        var avatarInput = modal.querySelector('#udAvatarUrl');
        var avatarWrap = modal.querySelector('#udAvatarWrap');
        function refreshAvatarPreview() {
            avatarWrap.innerHTML = avatarHtml(nameInput.value || u.display_name, avatarInput.value.trim(), 'xl');
        }
        nameInput.addEventListener('input', refreshAvatarPreview);
        avatarInput.addEventListener('input', refreshAvatarPreview);

        var profileForm = modal.querySelector('#udProfileForm');
        profileForm.addEventListener('submit', async function (e) {
            e.preventDefault();
            var name = nameInput.value.trim();
            var pseudo = pseudoInput.value.trim();
            var avatar = avatarInput.value.trim();
            if (!name) { toast('Display name cannot be empty.', 'err'); return; }
            if (avatar && !isSafeAvatar(avatar)) { toast('Avatar must be an http(s) image URL or empty.', 'err'); return; }
            var saveBtn = modal.querySelector('#udProfileSave');
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
            try {
                await rpc('admin_update_user', { p_user: u.id, p_display_name: name, p_pseudo: pseudo, p_avatar_url: avatar });
                toast('Profile updated.', 'ok');
                if (!state.admin) return;
                await refreshAfterUserChange(u.id);
            } catch (err) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save profile';
                toast(errorText(err), 'err');
            }
        });

        var makeModBtn = modal.querySelector('#udMakeModBtn');
        if (makeModBtn) makeModBtn.addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Make ' + (u.display_name || 'this account') + ' a moderator?',
                messageHtml: 'They can mute people in chat for up to 30 minutes and delete up to 5 messages per day.',
                confirmLabel: 'Make moderator',
                danger: false
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await rpc('admin_set_moderator', { p_user: u.id, p_moderator: true });
                toast('Moderator role assigned.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
        });

        var removeModBtn = modal.querySelector('#udRemoveModBtn');
        if (removeModBtn) removeModBtn.addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Remove moderator role?',
                messageHtml: 'Removes the moderator role from <strong>' + esc(u.display_name || 'this account') + '</strong>.',
                confirmLabel: 'Remove'
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await rpc('admin_set_moderator', { p_user: u.id, p_moderator: false });
                toast('Moderator role removed.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
        });

        var muteBtn = modal.querySelector('#udMuteBtn');
        if (muteBtn) {
            var muteMinutesInput = modal.querySelector('#udMuteMinutes');
            var mutePickBtns = modal.querySelectorAll('.pick-btn[data-mute-min]');
            var markMutePick = function () {
                var val = muteMinutesInput.value.trim();
                mutePickBtns.forEach(function (b) {
                    var min = b.dataset.muteMin;
                    var match = (min === '0') ? (val === '') : (val !== '' && Number(val) === Number(min));
                    b.classList.toggle('active', match);
                });
            };
            mutePickBtns.forEach(function (b) {
                b.addEventListener('click', function () {
                    muteMinutesInput.value = b.dataset.muteMin === '0' ? '' : b.dataset.muteMin;
                    markMutePick();
                });
            });
            muteMinutesInput.addEventListener('input', markMutePick);
            markMutePick();
            muteBtn.addEventListener('click', async function () {
                var raw = muteMinutesInput.value.trim();
                var minutes = raw === '' ? null : Number(raw);
                if (minutes !== null && (!isFinite(minutes) || Math.floor(minutes) !== minutes || minutes < 1 || minutes > 525600)) {
                    toast('Enter 1 to 525600 minutes, or leave blank for permanent.', 'err');
                    return;
                }
                var reasonEl = modal.querySelector('#udMuteReason');
                var reason = reasonEl ? reasonEl.value.trim().slice(0, 200) : '';
                var ok = await confirmDialog({
                    title: minutes === null
                        ? 'Mute ' + (u.display_name || 'this account') + ' permanently?'
                        : 'Mute ' + (u.display_name || 'this account') + ' for ' + minutes + ' minute' + (minutes === 1 ? '' : 's') + '?',
                    messageHtml: 'Muted people cannot send chat messages.' + (reason ? '<div class="small dim mt">Reason: ' + esc(reason) + '</div>' : ''),
                    confirmLabel: 'Mute'
                });
                if (!ok) { openUserDetail(u.id); return; }
                try {
                    await rpc('mod_mute_user', { p_user: u.id, p_minutes: minutes, p_reason: reason });
                    toast(minutes === null ? 'Account muted permanently.' : 'Account muted.', 'ok');
                    refreshAfterUserChange(u.id);
                } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
            });
        }

        var unmuteBtn = modal.querySelector('#udUnmuteBtn');
        if (unmuteBtn) unmuteBtn.addEventListener('click', async function () {
            unmuteBtn.disabled = true;
            try {
                await rpc('mod_unmute_user', { p_user: u.id });
                toast('Account unmuted.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { unmuteBtn.disabled = false; toast(errorText(err), 'err'); }
        });

        var banBtn = modal.querySelector('#udBanBtn');
        if (banBtn) {
            var untilInput = modal.querySelector('#udBanUntil');
            var banPickBtns = modal.querySelectorAll('.pick-btn[data-ban-min]');
            banPickBtns.forEach(function (b) {
                b.addEventListener('click', function () {
                    var mins = Number(b.dataset.banMin);
                    if (!mins) {
                        untilInput.value = '';
                    } else {
                        untilInput.value = localDatetimeValue(new Date(Date.now() + mins * 60000));
                    }
                    banPickBtns.forEach(function (x) { x.classList.toggle('active', x === b); });
                });
            });
            untilInput.addEventListener('input', function () {
                banPickBtns.forEach(function (x) { x.classList.remove('active'); });
            });
            banBtn.addEventListener('click', async function () {
                var reasonInput = modal.querySelector('#udBanReason');
                var iso = null;
                if (untilInput.value) {
                    var d = new Date(untilInput.value);
                    if (isNaN(d.getTime())) { toast('Invalid ban end date.', 'err'); return; }
                    if (d.getTime() <= Date.now()) { toast('Ban end date must be in the future.', 'err'); return; }
                    iso = d.toISOString();
                }
                var reason = reasonInput ? reasonInput.value.trim().slice(0, 200) : '';
                var ok = await confirmDialog({
                    title: 'Ban ' + (u.display_name || 'this account') + '?',
                    messageHtml: (iso ? 'Until ' + esc(fmtDate(iso)) + '. ' : 'Permanent. ') + 'Blocks chat, uploads, games and new sign-ups on this device.' + (reason ? '<div class="small dim mt">Reason: ' + esc(reason) + '</div>' : ''),
                    confirmLabel: 'Ban'
                });
                if (!ok) { openUserDetail(u.id); return; }
                try {
                    await rpc('admin_set_ban', { p_user: u.id, p_banned: true, p_reason: reason, p_expires_at: iso });
                    toast('Account banned.', 'ok');
                    refreshAfterUserChange(u.id);
                } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
            });
        }

        var unbanBtn = modal.querySelector('#udUnbanBtn');
        if (unbanBtn) unbanBtn.addEventListener('click', async function () {
            unbanBtn.disabled = true;
            try {
                await rpc('admin_set_ban', { p_user: u.id, p_banned: false, p_reason: '', p_expires_at: null });
                toast('Account unbanned.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { unbanBtn.disabled = false; toast(errorText(err), 'err'); }
        });

        modal.querySelector('#udDelMsgs').addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Delete messages?',
                messageHtml: 'Deletes ' + esc(u.message_count || 0) + ' messages from <strong>' + esc(u.display_name || 'this account') + '</strong>.',
                confirmLabel: 'Delete'
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                var res = await rpc('admin_delete_messages', { p_user: u.id });
                toast('Deleted ' + ((res && res.deleted) || 0) + ' messages.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
        });

        modal.querySelector('#udClearPresence').addEventListener('click', async function () {
            try {
                var res = await rpc('admin_clear_presence', { p_user: u.id, p_only_stale: false });
                toast('Cleared ' + ((res && res.deleted) || 0) + ' presence row' + ((res && res.deleted) === 1 ? '' : 's') + '.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); }
        });

        modal.querySelector('#udDelUser').addEventListener('click', async function () {
            if (u.is_admin) return;
            var targetText = u.pseudo || u.email || u.id;
            var ok = await confirmDialog({
                title: 'Delete this account?',
                messageHtml: 'Deletes <strong>' + esc(u.display_name || 'this account') + '</strong> and all data. Cannot be undone.',
                confirmLabel: 'Delete account',
                requireText: targetText
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await rpc('admin_delete_user', { p_user: u.id });
                state.users = null;
                toast('Account deleted.', 'ok');
                loadView('people');
            } catch (err) {
                toast(errorText(err), 'err');
                openUserDetail(u.id);
            }
        });
    }

    /* ---------- PRESENCE ---------- */
    async function loadPresence(token) {
        var res = await sb.from('user_presence')
            .select('user_id,username,avatar_url,activity,last_ping,activity_started_at')
            .order('last_ping', { ascending: false })
            .limit(1000);
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var all = res.data || [];
        var cutoff = Date.now() - 60 * 1000;
        var fresh = [];
        var stale = [];
        all.forEach(function (r) {
            var t = new Date(r.last_ping).getTime();
            if (isFinite(t) && t >= cutoff) fresh.push(r); else stale.push(r);
        });
        setSub(fresh.length + ' online · ' + stale.length + ' stale row' + (stale.length === 1 ? '' : 's'));
        var shown = state.presenceShowAll ? all.slice(0, 300) : fresh;

        var rowsHtml = shown.map(function (r) {
            var t = new Date(r.last_ping).getTime();
            var isFresh = isFinite(t) && t >= cutoff;
            var pill = isFresh
                ? '<span class="pill ok"><span class="dot"></span>' + esc(r.activity || 'Online') + '</span>'
                : '<span class="muted">' + esc(r.activity || '—') + '</span>';
            return '<tr>'
                + '<td><div class="cell-user">' + avatarHtml(r.username, r.avatar_url, 'sm') + '<div><div class="list-title">' + esc(r.username || 'Guest') + '</div><div class="cell-sub mono">' + esc(r.user_id) + '</div></div></div></td>'
                + '<td>' + pill + '</td>'
                + '<td class="nowrap"><span title="' + esc(fmtDate(r.last_ping)) + '">' + esc(timeAgo(r.last_ping)) + '</span><div class="cell-sub">' + esc(fmtDate(r.last_ping)) + '</div></td>'
                + '<td class="actions"><button class="btn ghost small" type="button" data-clear-presence="' + esc(r.user_id) + '">Clear</button></td>'
                + '</tr>';
        }).join('');

        var tableHtml = shown.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr><th>Person</th><th>Activity</th><th>Last ping</th><th class="col-actions">Actions</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
            : '<div class="card"><div class="empty-state">' + (state.presenceShowAll ? 'No presence rows.' : 'Nobody online.') + '</div></div>';

        $('view').innerHTML = '<div class="toolbar">'
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="presenceToggle">' + (state.presenceShowAll ? 'Online' : 'All') + '</button>'
            + '<button class="btn danger small" type="button" id="presenceClearStale"' + (stale.length ? '' : ' disabled') + '>Remove stale (' + stale.length + ')</button>'
            + '</div>' + tableHtml;

        var panel = $('view');
        panel.querySelector('#presenceToggle').addEventListener('click', function () {
            state.presenceShowAll = !state.presenceShowAll;
            loadView('presence');
        });
        panel.querySelector('#presenceClearStale').addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Remove stale rows?',
                messageHtml: 'Deletes ' + stale.length + ' stale rows.',
                confirmLabel: 'Remove'
            });
            if (!ok) return;
            try {
                var r = await rpc('admin_clear_presence', { p_user: null, p_only_stale: true });
                toast('Removed ' + ((r && r.deleted) || 0) + ' stale rows.', 'ok');
                loadView('presence');
            } catch (e) { toast(errorText(e), 'err'); }
        });
        panel.querySelectorAll('[data-clear-presence]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var uid = btn.dataset.clearPresence;
                var ok = await confirmDialog({
                    title: 'Clear presence?',
                    messageHtml: '<span class="mono">' + esc(uid) + '</span>',
                    confirmLabel: 'Clear'
                });
                if (!ok) return;
                try {
                    await rpc('admin_clear_presence', { p_user: uid, p_only_stale: false });
                    toast('Presence cleared.', 'ok');
                    loadView('presence');
                } catch (e) { toast(errorText(e), 'err'); }
            });
        });
    }

    /* ---------- GAME ROOMS ---------- */
    async function loadRooms(token) {
        await ensureUsers();
        var res = await sb.from('game_rooms')
            .select('id,room_code,game_id,game_name,host_user_id,status,game_state,max_players,created_at,updated_at')
            .order('created_at', { ascending: false })
            .limit(200);
        if (res.error) throw res.error;
        var rooms = res.data || [];
        var ids = rooms.map(function (r) { return r.id; });
        var players = [];
        if (ids.length) {
            var plRes = await sb.from('game_room_players')
                .select('id,room_id,user_id,username,avatar_url,is_ready,joined_at')
                .in('room_id', ids);
            if (plRes.error) throw plRes.error;
            players = plRes.data || [];
        }
        if (token !== state.viewToken) return;
        var byRoom = new Map();
        players.forEach(function (p) {
            if (!byRoom.has(p.room_id)) byRoom.set(p.room_id, []);
            byRoom.get(p.room_id).push(p);
        });
        setSub(rooms.length + ' room' + (rooms.length === 1 ? '' : 's'));

        var cardsHtml = rooms.map(function (r) {
            var pls = byRoom.get(r.id) || [];
            var statusClass = r.status === 'playing' ? 'ok' : (r.status === 'waiting' ? 'warn' : '');
            var hostPlayer = pls.find(function (p) { return p.user_id === r.host_user_id; });
            var hostUser = r.host_user_id ? state.usersById.get(r.host_user_id) : null;
            var hostName = hostPlayer ? hostPlayer.username : (hostUser ? hostUser.display_name : '—');
            var chips = pls.length
                ? '<div class="player-chips">' + pls.map(function (p) {
                    return '<span class="player-chip">' + avatarHtml(p.username, p.avatar_url, 'sm') + '<span>' + esc(p.username || 'Player') + '</span></span>';
                }).join('') + '</div>'
                : '<span class="small dim">No players.</span>';
            return '<div class="room-card">'
                + '<div class="room-head"><div><div class="room-title">' + esc(r.game_name || r.game_id || 'Game') + '</div>'
                + '<div class="room-code">code ' + esc(r.room_code || '—') + ' · max ' + esc(r.max_players == null ? '—' : r.max_players) + '</div></div>'
                + '<span class="pill ' + statusClass + '">' + esc(r.status || 'unknown') + '</span></div>'
                + chips
                + '<div class="small dim">Host: ' + esc(hostName) + ' · Created ' + esc(fmtDate(r.created_at)) + '</div>'
                + '<div class="room-foot"><span class="small dim">Updated ' + esc(timeAgo(r.updated_at)) + '</span>'
                + '<button class="btn danger small" type="button" data-del-room="' + esc(r.id) + '">Delete room</button></div>'
                + '</div>';
        }).join('');

        $('view').innerHTML = rooms.length
            ? '<div class="rooms-grid">' + cardsHtml + '</div>'
            : '<div class="card"><div class="empty-state">No game rooms.</div></div>';

        $('view').querySelectorAll('[data-del-room]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = btn.dataset.delRoom;
                var room = rooms.find(function (r) { return r.id === id; });
                var ok = await confirmDialog({
                    title: 'Delete this room?',
                    messageHtml: 'Deletes <strong>' + esc(room ? (room.game_name || room.game_id || 'this room') : 'this room') + '</strong> (' + esc(room ? room.room_code : '') + ').',
                    confirmLabel: 'Delete'
                });
                if (!ok) return;
                try {
                    await rpc('admin_delete_room', { p_room: id });
                    toast('Room deleted.', 'ok');
                    loadView('rooms');
                } catch (e) { toast(errorText(e), 'err'); }
            });
        });
    }

    /* ---------- AUDIT LOG ---------- */
    var AUDIT_ACTIONS = {
        mute_user: 'Muted user',
        unmute_user: 'Unmuted user',
        update_moderation_settings: 'Changed moderation settings',
        delete_message: 'Deleted message',
        mod_delete_message: 'Deleted message (moderator)',
        edit_message: 'Edited message',
        delete_messages: 'Deleted messages (bulk)',
        resolve_report: 'Handled report',
        assign_moderator: 'Made moderator',
        remove_moderator: 'Removed moderator',
        ban_user: 'Banned account',
        unban_user: 'Unbanned account',
        update_user: 'Edited profile',
        delete_room: 'Deleted room',
        delete_file: 'Deleted file',
        delete_user: 'Deleted account',
        clear_presence: 'Cleared presence',
        clear_stale_presence: 'Cleared stale presence'
    };
    var AUDIT_FILTERS = {
        mute: ['mute_user', 'unmute_user'],
        delete: ['delete_message', 'mod_delete_message', 'delete_messages', 'delete_file'],
        report: ['resolve_report'],
        moderation: ['assign_moderator', 'remove_moderator', 'ban_user', 'unban_user', 'delete_user', 'update_moderation_settings'],
        settings: ['update_moderation_settings']
    };

    function auditTargetText(log) {
        var targetText = log.target || '—';
        var targetUser = log.target ? state.usersById.get(log.target) : null;
        if (targetUser) {
            targetText = targetUser.pseudo ? '@' + targetUser.pseudo + ' · ' + (targetUser.display_name || '') : (targetUser.display_name || targetUser.email || log.target);
        } else if (log.action === 'delete_message' || log.action === 'mod_delete_message' || log.action === 'edit_message') {
            targetText = 'message #' + log.target;
        } else if (log.action === 'resolve_report') {
            targetText = 'report #' + log.target;
        } else if (log.action === 'update_moderation_settings') {
            targetText = 'Moderation settings';
        }
        return targetText;
    }

    function auditDetailsText(log) {
        var d = log.details || {};
        var parts = [];
        if (d.email) parts.push(d.email);
        if (Object.prototype.hasOwnProperty.call(d, 'minutes') || Object.prototype.hasOwnProperty.call(d, 'indefinite')) {
            if (d.indefinite === true || d.minutes === null) parts.push('permanent');
            else if (d.minutes !== undefined && d.minutes !== null) parts.push(d.minutes + ' min');
        }
        if (Object.prototype.hasOwnProperty.call(d, 'mutes_enabled') || Object.prototype.hasOwnProperty.call(d, 'bans_enabled')) {
            if (Object.prototype.hasOwnProperty.call(d, 'mutes_enabled')) parts.push('mutes ' + (d.mutes_enabled ? 'on' : 'off'));
            if (Object.prototype.hasOwnProperty.call(d, 'bans_enabled')) parts.push('bans ' + (d.bans_enabled ? 'on' : 'off'));
        }
        if (d.cleared_mutes) parts.push('removed ' + d.cleared_mutes + ' mute' + (Number(d.cleared_mutes) === 1 ? '' : 's'));
        if (d.cleared_bans) parts.push('removed ' + d.cleared_bans + ' ban' + (Number(d.cleared_bans) === 1 ? '' : 's'));
        if (d.expires_at) parts.push('until ' + fmtDate(d.expires_at));
        if (d.username) parts.push('author ' + d.username);
        if (d.content) parts.push('"' + String(d.content) + '"');
        if (d.display_name) parts.push('name ' + d.display_name);
        if (d.reason) parts.push('reason: ' + d.reason);
        if (d.action) parts.push('action: ' + d.action);
        if (d.count !== undefined && d.count !== null) parts.push(d.count + (Number(d.count) === 1 ? ' item' : ' items'));
        if (d.deleted_message === true) parts.push('message deleted');
        if (d.channel) parts.push('#' + d.channel);
        return parts.length ? parts.join(' · ') : JSON.stringify(d);
    }

    async function loadAudit(token) {
        await ensureUsers();
        var filter = state.audit.action || '';
        var q = sb.from('admin_audit_log')
            .select('id,admin_id,action,target,details,created_at');
        if (AUDIT_FILTERS[filter]) q = q.in('action', AUDIT_FILTERS[filter]);
        var res = await q.order('created_at', { ascending: false }).limit(150);
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var logs = res.data || [];
        setSub(logs.length + (logs.length === 1 ? ' action' : ' actions'));

        var rowsHtml = logs.map(function (log) {
            var actorName = staffName(log.admin_id);
            var targetText = auditTargetText(log);
            var detailsText = auditDetailsText(log);
            var detailsJson = JSON.stringify(log.details || {});
            return '<tr>'
                + '<td class="nowrap" title="' + esc(fmtDate(log.created_at)) + '">' + esc(timeAgo(log.created_at)) + '<div class="cell-sub">' + esc(fmtDate(log.created_at)) + '</div></td>'
                + '<td>' + esc(actorName) + '</td>'
                + '<td><span class="pill">' + esc(AUDIT_ACTIONS[log.action] || log.action) + '</span></td>'
                + '<td>' + esc(targetText) + '</td>'
                + '<td><span class="truncate" title="' + esc(detailsJson) + '">' + esc(detailsText) + '</span></td>'
                + '</tr>';
        }).join('');

        var filterOptions = [['', 'All actions'], ['mute', 'Mutes and unmutes'], ['delete', 'Deletes'], ['report', 'Reports'], ['moderation', 'Moderation'], ['settings', 'Moderation settings']].map(function (o) {
            return '<option value="' + o[0] + '"' + (filter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
        }).join('');

        $('view').innerHTML = '<div class="toolbar" role="search">'
            + '<select id="auditAction" class="input" aria-label="Filter actions">' + filterOptions + '</select>'
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="auditReload">Reload</button>'
            + '</div>'
            + (logs.length
                ? '<div class="table-wrap"><table class="data min-w"><thead><tr><th>When</th><th>By</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
                : '<div class="card"><div class="empty-state">No actions.</div></div>');

        var panel = $('view');
        panel.querySelector('#auditAction').addEventListener('change', function () {
            state.audit.action = panel.querySelector('#auditAction').value;
            loadView('audit');
        });
        panel.querySelector('#auditReload').addEventListener('click', function () { loadView('audit'); });
    }

    /* ---------- GLOBAL EVENTS ---------- */
    $('signOutBtn').addEventListener('click', function () { signOut(); });
    $('refreshBtn').addEventListener('click', async function () {
        if (!state.admin) return;
        var btn = $('refreshBtn');
        btn.disabled = true;
        btn.textContent = 'Refreshing…';
        state.users = null;
        try { await loadView(state.view); }
        finally { btn.disabled = false; btn.textContent = 'Refresh'; }
    });
    document.querySelectorAll('.nav-item').forEach(function (btn) {
        btn.addEventListener('click', function () {
            if (!state.admin) return;
            loadView(btn.dataset.view);
        });
    });

    document.addEventListener('error', function (e) {
        var t = e.target;
        if (t && t.tagName === 'IMG' && t.parentElement && t.parentElement.classList.contains('avatar')) {
            t.hidden = true;
        }
    }, true);

    sb.auth.onAuthStateChange(function (event) {
        if (event === 'SIGNED_OUT' && state.admin) {
            showForbidden();
        }
    });

    ['mousemove', 'mousedown', 'keydown', 'touchstart', 'click', 'scroll'].forEach(function (evt) {
        window.addEventListener(evt, function () {
            if (!state.admin) return;
            var now = Date.now();
            if (now - lastTouch > 1000) { lastTouch = now; lastActivity = now; }
        }, { passive: true });
    });
    setInterval(checkIdle, 15000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) checkIdle(); });
    window.addEventListener('focus', checkIdle);

    boot();
})();
