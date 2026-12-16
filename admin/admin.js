/* Borealis admin panel — all access checks happen on the server (Supabase RLS + admin RPCs). */
(function () {
    'use strict';

    var SUPABASE_URL = 'https://kunvpmalfcdwhtniypbe.supabase.co';
    var SUPABASE_KEY = 'sb_publishable_p3gcWkFFRliWRpVA8kfbpw_4ZZb_fJB';
    var AUTH_DOMAIN = 'borealisontop.vercel.app';
    var IDLE_LIMIT_MS = 20 * 60 * 1000;
    var MSG_PAGE_SIZE = 25;

    var $ = function (id) { return document.getElementById(id); };

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        $('bootView').innerHTML = '<p>Could not load the admin script.</p>';
        return;
    }

    var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
        auth: {
            storage: window.sessionStorage,
            storageKey: 'borealis-admin-auth',
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false
        }
    });

    var VIEW_META = {
        overview: { title: 'Overview' },
        messages: { title: 'Messages' },
        people: { title: 'People' },
        files: { title: 'Files' },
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
        people: { search: '' },
        presenceShowAll: false
    };

    /* ---------- HELPERS ---------- */
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function sanitizePseudo(raw) {
        return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 24);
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

    function fmtBytes(n) {
        n = Number(n) || 0;
        if (n < 1024) return n + ' B';
        var units = ['KB', 'MB', 'GB', 'TB'];
        var i = -1;
        do { n = n / 1024; i++; } while (n >= 1024 && i < units.length - 1);
        return (n >= 10 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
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
        $('who').innerHTML = '<strong>' + esc(local) + '</strong>Admin · ' + esc(email);
    }

    function showLogin(message) {
        state.admin = null;
        state.viewToken++;
        closeModal();
        $('appView').hidden = true;
        $('bootView').hidden = true;
        $('loginView').hidden = false;
        var errEl = $('loginError');
        if (message) { errEl.textContent = message; errEl.hidden = false; }
        else { errEl.textContent = ''; errEl.hidden = true; }
        $('loginPassword').value = '';
        setTimeout(function () {
            try { ($('loginId').value ? $('loginPassword') : $('loginId')).focus(); } catch (e) { /* ignore */ }
        }, 30);
    }

    function showApp() {
        $('bootView').hidden = true;
        $('loginView').hidden = true;
        $('appView').hidden = false;
        $('loginError').hidden = true;
        renderWho();
        state.users = null;
        state.usersById = new Map();
        state.msg = { page: 0, search: '', channel: '', user: '', selected: new Set() };
        state.people = { search: '' };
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

    async function signOut(message) {
        if (signingOut) return;
        signingOut = true;
        try { await sb.auth.signOut(); } catch (e) { /* ignore */ }
        signingOut = false;
        showLogin(message || '');
    }

    async function boot() {
        try {
            var sess = await sb.auth.getSession();
            if (sess && sess.data && sess.data.session) {
                var ok = await checkAdminSession();
                if (ok) { showApp(); return; }
                await sb.auth.signOut().catch(function () {});
                showLogin('This account does not have admin access.');
                return;
            }
        } catch (e) { /* fall through to login */ }
        showLogin();
    }

    async function handleLogin(e) {
        e.preventDefault();
        var idInput = $('loginId');
        var pwInput = $('loginPassword');
        var btn = $('loginBtn');
        var errEl = $('loginError');
        var rawId = idInput.value.trim();
        var password = pwInput.value;
        function fail(msg) { errEl.textContent = msg; errEl.hidden = false; }
        errEl.hidden = true;
        if (!rawId || !password) { fail('Enter your pseudo (or email) and password.'); return; }
        btn.disabled = true;
        btn.textContent = 'Signing in…';
        try {
            var isEmail = rawId.indexOf('@') !== -1;
            var key = sanitizePseudo(rawId);
            var email = isEmail ? rawId : (key + '@' + AUTH_DOMAIN);
            var signIn = await sb.auth.signInWithPassword({ email: email, password: password });
            if (signIn.error && !isEmail && /invalid login credentials/i.test(signIn.error.message || '') && key) {
                try {
                    var prof = await sb.from('profiles').select('email').eq('pseudo', key).maybeSingle();
                    if (prof && prof.data && prof.data.email && prof.data.email !== email) {
                        signIn = await sb.auth.signInWithPassword({ email: prof.data.email, password: password });
                    }
                } catch (lookupErr) { /* ignore */ }
            }
            if (signIn.error) {
                if (/invalid login credentials/i.test(signIn.error.message || '')) throw new Error('Wrong pseudo or password.');
                throw new Error(signIn.error.message || 'Sign in failed.');
            }
            var ok = false;
            try { ok = await checkAdminSession(); } catch (e) { ok = false; }
            if (!ok) {
                await sb.auth.signOut().catch(function () {});
                throw new Error('This account does not have admin access.');
            }
            pwInput.value = '';
            showApp();
        } catch (err) {
            fail(errorText(err));
        } finally {
            btn.disabled = false;
            btn.textContent = 'Sign in';
        }
    }

    function checkIdle() {
        if (!state.admin) return;
        if (Date.now() - lastActivity > IDLE_LIMIT_MS) {
            signOut('Signed out after 20 minutes of no activity.');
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
            else if (name === 'people') await loadPeople(token);
            else if (name === 'files') await loadFiles(token);
            else if (name === 'presence') await loadPresence(token);
            else if (name === 'rooms') await loadRooms(token);
            else if (name === 'audit') await loadAudit(token);
        } catch (e) {
            if (token !== state.viewToken) return;
            $('view').innerHTML = '<div class="card"><div class="empty-state"><strong>Could not load this section</strong>' + esc(errorText(e)) + '</div></div>';
        }
    }

    /* ---------- OVERVIEW ---------- */
    async function loadOverview(token) {
        var data = await rpc('admin_overview');
        if (token !== state.viewToken) return;
        setSub('Live picture of the site');
        var stats = [
            { label: 'People', value: data.users_total, hint: data.online_now + ' online now' },
            { label: 'Messages', value: data.messages_total, hint: data.messages_today + ' in last 24 h' },
            { label: 'Files', value: data.files_total, hint: fmtBytes(data.storage_bytes) + ' stored' },
            { label: 'Game rooms', value: data.rooms_active, hint: data.rooms_total + ' total' },
            { label: 'Active bans', value: data.banned_total, hint: 'Accounts blocked from writing' }
        ];
        var statsHtml = stats.map(function (s) {
            return '<div class="stat"><div class="stat-label">' + esc(s.label) + '</div><div class="stat-value">' + esc(s.value) + '</div><div class="stat-hint">' + esc(s.hint) + '</div></div>';
        }).join('');

        var recentMsgs = data.recent_messages || [];
        var msgsHtml = recentMsgs.length
            ? '<div class="list">' + recentMsgs.map(function (m) {
                return '<div class="list-row">' + avatarHtml(m.username, '', 'sm')
                    + '<div class="list-main"><div class="list-top"><span class="list-title">' + esc(m.username || 'Guest') + '</span>'
                    + '<span class="pill">#' + esc(m.channel || 'general') + '</span>'
                    + '<span class="list-meta">' + esc(timeAgo(m.created_at)) + '</span></div>'
                    + '<div class="list-text list-excerpt">' + esc(m.content) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="empty-state">No messages yet.</div>';

        var recentUsers = data.recent_users || [];
        var usersHtml = recentUsers.length
            ? '<div class="list">' + recentUsers.map(function (u) {
                return '<div class="list-row">' + avatarHtml(u.display_name, '', 'sm')
                    + '<div class="list-main"><div class="list-top"><span class="list-title">' + esc(u.display_name || '—') + '</span></div>'
                    + '<div class="list-meta">' + (u.pseudo ? '@' + esc(u.pseudo) + ' · ' : '') + 'joined ' + esc(timeAgo(u.created_at)) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="empty-state">No accounts yet.</div>';

        $('view').innerHTML = '<div class="stats-grid">' + statsHtml + '</div>'
            + '<div class="overview-grid">'
            + '<section class="card"><div class="card-head"><h2>Recent messages</h2><button class="btn ghost small" type="button" data-goto="messages">Open messages</button></div>' + msgsHtml + '</section>'
            + '<section class="card"><div class="card-head"><h2>New people</h2><button class="btn ghost small" type="button" data-goto="people">Open people</button></div>' + usersHtml + '</section>'
            + '</div>';

        $('view').querySelectorAll('[data-goto]').forEach(function (btn) {
            btn.addEventListener('click', function () { loadView(btn.dataset.goto); });
        });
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
        setSub(total + ' message' + (total === 1 ? '' : 's') + (filterActive ? ' · filtered' : ''));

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
            : '<div class="card"><div class="empty-state"><strong>No messages found</strong>' + (filterActive ? 'Try another filter.' : 'The chat is empty.') + '</div></div>';

        $('view').innerHTML = '<form id="msgFilters" class="toolbar" role="search">'
            + '<input id="msgSearch" class="input" type="search" placeholder="Search message text…" value="' + esc(m.search) + '" maxlength="200" aria-label="Search messages">'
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
                messageHtml: 'This removes the selected messages from the chat for everyone. This cannot be undone.',
                confirmLabel: 'Delete messages'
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
                    ? '<div class="mini-item mt"><div class="grow"><strong>' + esc(row.username || 'Guest') + ':</strong> ' + esc(row.content) + '</div></div><p class="mt">This removes the message from the chat for everyone. This cannot be undone.</p>'
                    : 'This cannot be undone.';
                var ok = await confirmDialog({ title: 'Delete this message?', messageHtml: preview, confirmLabel: 'Delete message' });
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
            title: 'Edit message #' + row.id,
            bodyHtml: '<div class="field"><label for="editMsgContent">Message text</label>'
                + '<textarea id="editMsgContent" class="input" maxlength="1000" rows="5">' + esc(row.content) + '</textarea>'
                + '<span class="small dim">Author: ' + esc(row.username || 'Guest') + ' · #' + esc(row.channel || 'general') + ' · ' + esc(fmtDate(row.created_at)) + '</span></div>',
            footHtml: '<button class="btn ghost" type="button" data-cancel>Cancel</button><button class="btn primary" type="button" id="editMsgSave">Save changes</button>'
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
                saveBtn.textContent = 'Save changes';
                toast(errorText(e), 'err');
            }
        });
    }

    /* ---------- PEOPLE ---------- */
    async function loadPeople(token) {
        var data = await rpc('admin_list_users', { p_search: state.people.search, p_limit: 200, p_offset: 0 });
        if (token !== state.viewToken) return;
        var users = (data && Array.isArray(data.users)) ? data.users : [];
        var total = (data && typeof data.total !== 'undefined') ? Number(data.total) : users.length;
        users.forEach(function (u) { state.usersById.set(u.user_id, u); });
        if (!state.people.search) state.users = users;
        setSub(total + ' account' + (total === 1 ? '' : 's') + (state.people.search ? ' · filtered' : ''));

        var rowsHtml = users.map(function (u) {
            var tags = [];
            if (u.is_admin) tags.push('<span class="pill accent">Admin</span>');
            if (u.banned) tags.push('<span class="pill danger">Banned</span>');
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
                + (total > users.length ? '<div class="pager"><span>Showing ' + users.length + ' of ' + total + ' accounts. Narrow the search to find more.</span></div>' : '')
            : '<div class="card"><div class="empty-state"><strong>No people found</strong>' + (state.people.search ? 'Try another search.' : 'No accounts exist yet.') + '</div></div>';

        $('view').innerHTML = '<form id="peopleSearchForm" class="toolbar" role="search">'
            + '<input id="peopleSearch" class="input" type="search" placeholder="Search name, pseudo, email or ID…" value="' + esc(state.people.search) + '" maxlength="120" aria-label="Search people">'
            + '<button class="btn" type="submit">Search</button>'
            + (state.people.search ? '<button class="btn ghost" type="button" id="peopleClear">Clear</button>' : '')
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="peopleReload">Reload</button>'
            + '</form>' + tableHtml;

        var panel = $('view');
        panel.querySelector('#peopleSearchForm').addEventListener('submit', function (e) {
            e.preventDefault();
            state.people.search = panel.querySelector('#peopleSearch').value.trim();
            loadView('people');
        });
        var clearBtn = panel.querySelector('#peopleClear');
        if (clearBtn) clearBtn.addEventListener('click', function () {
            state.people.search = '';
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
        try {
            detail = await rpc('admin_user_detail', { p_user: userId });
        } catch (e) {
            toast(errorText(e), 'err');
            return;
        }
        if (!state.admin) return;
        renderUserDetailModal(detail);
    }

    async function refreshAfterUserChange(userId) {
        if (!state.admin) return;
        state.users = null;
        await openUserDetail(userId);
        if (state.admin) loadView('people');
    }

    function renderUserDetailModal(detail) {
        var u = detail.user;
        var messages = detail.messages || [];
        var files = detail.files || [];
        var tags = [];
        if (u.is_admin) tags.push('<span class="pill accent">Admin</span>');
        if (u.banned) tags.push('<span class="pill danger">Banned</span>');
        if (u.online) tags.push('<span class="pill ok"><span class="dot"></span>Online</span>');
        if (!tags.length) tags.push('<span class="pill">User</span>');

        var msgsHtml = messages.length
            ? '<div class="mini-list mini-scroll">' + messages.map(function (m) {
                return '<div class="mini-item"><div class="grow"><div class="list-text">' + esc(m.content) + '</div>'
                    + '<div class="list-meta">#' + esc(m.channel || 'general') + ' · ' + esc(fmtDate(m.created_at)) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="small dim">No messages from this account.</div>';

        var filesHtml = files.length
            ? '<div class="mini-list">' + files.map(function (f) {
                return '<div class="mini-item"><div class="grow"><div class="list-title">' + esc(f.name) + '</div>'
                    + '<div class="list-meta">' + esc(fmtBytes(f.size)) + ' · ' + esc(fmtDate(f.created_at)) + '</div></div></div>';
            }).join('') + '</div>'
            : '<div class="small dim">No files from this account.</div>';

        var banHtml;
        if (u.is_admin) {
            banHtml = '<div class="notice">This is an admin account. Admin accounts cannot be banned or deleted from the panel.</div>';
        } else if (u.banned) {
            banHtml = '<div class="notice danger"><strong>Banned</strong>'
                + (u.ban_reason ? ' — ' + esc(u.ban_reason) : '')
                + (u.ban_expires_at ? ' · until ' + esc(fmtDate(u.ban_expires_at)) : ' · permanent')
                + '</div><div class="mt"><button class="btn small" type="button" id="udUnbanBtn">Unban account</button></div>';
        } else {
            banHtml = '<div class="form-row">'
                + '<div class="field"><label for="udBanReason">Ban reason (optional)</label><input id="udBanReason" class="input" type="text" maxlength="200" placeholder="Why is this account banned?"></div>'
                + '<div class="field"><label for="udBanUntil">Ban until (optional)</label><input id="udBanUntil" class="input" type="datetime-local"></div>'
                + '<button class="btn danger" type="button" id="udBanBtn">Ban account</button>'
                + '</div><p class="small dim mt">Banned accounts cannot send chat messages, upload files, create rooms or play games. Leave the date empty for a permanent ban.</p>';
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
            + '<div class="kv"><div class="kv-k">Files</div><div class="kv-v">' + esc(u.file_count || 0) + ' · ' + esc(fmtBytes(u.file_bytes)) + '</div></div>'
            + '<div class="kv"><div class="kv-k">Achievements</div><div class="kv-v">' + (detail.achievements ? 'Saved' : 'None') + '</div></div>'
            + '<div class="kv"><div class="kv-k">Presence</div><div class="kv-v">' + (u.online && u.presence ? esc(u.presence.activity || 'Online') : 'Offline') + '</div></div>'
            + '<div class="kv"><div class="kv-k">Sign-in method</div><div class="kv-v">' + esc(u.provider || (String(u.email || '').slice(-AUTH_DOMAIN.length - 1) === '@' + AUTH_DOMAIN ? 'pseudo' : 'email')) + '</div></div>'
            + '</div>'
            + '<div class="section-title">Profile</div>'
            + '<form id="udProfileForm">'
            + '<div class="form-grid">'
            + '<div class="field"><label for="udName">Display name</label><input id="udName" class="input" type="text" maxlength="60" value="' + esc(u.display_name || '') + '" required></div>'
            + '<div class="field"><label for="udPseudo">Pseudo</label><input id="udPseudo" class="input" type="text" maxlength="24" value="' + esc(u.pseudo || '') + '" spellcheck="false" autocapitalize="none"></div>'
            + '<div class="field span-2"><label for="udAvatarUrl">Avatar URL</label><input id="udAvatarUrl" class="input" type="text" maxlength="2048" value="' + esc(u.avatar_url || '') + '" placeholder="https://… (leave empty to use initials)" spellcheck="false"></div>'
            + '</div>'
            + '<div class="form-row mt"><button class="btn primary" type="submit" id="udProfileSave">Save profile</button><span class="small dim">Updates the profile, account metadata and existing messages.</span></div>'
            + '</form>'
            + '<div class="section-title">Moderation</div>' + banHtml
            + '<div class="section-title">Recent messages <span class="muted">' + esc(messages.length) + ' latest</span></div>' + msgsHtml
            + '<div class="section-title">Files <span class="muted">' + esc(files.length) + '</span></div>' + filesHtml
            + '<div class="section-title">Danger zone</div>'
            + '<div class="danger-zone">'
            + '<button class="btn danger small" type="button" id="udDelMsgs"' + (u.message_count ? '' : ' disabled') + '>Delete all messages (' + esc(u.message_count || 0) + ')</button>'
            + '<button class="btn danger small" type="button" id="udDelFiles"' + (files.length ? '' : ' disabled') + '>Delete all files (' + esc(files.length) + ')</button>'
            + '<button class="btn danger small" type="button" id="udClearPresence">Clear presence</button>'
            + '<button class="btn danger small" type="button" id="udDelUser"' + (u.is_admin ? ' disabled' : '') + '>Delete account</button>'
            + '</div>';

        var modal = openModal({
            title: 'Manage person',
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

        var banBtn = modal.querySelector('#udBanBtn');
        if (banBtn) banBtn.addEventListener('click', async function () {
            var reasonInput = modal.querySelector('#udBanReason');
            var untilInput = modal.querySelector('#udBanUntil');
            var iso = null;
            if (untilInput.value) {
                var d = new Date(untilInput.value);
                if (isNaN(d.getTime())) { toast('Invalid ban end date.', 'err'); return; }
                if (d.getTime() <= Date.now()) { toast('Ban end date must be in the future.', 'err'); return; }
                iso = d.toISOString();
            }
            var ok = await confirmDialog({
                title: 'Ban ' + (u.display_name || 'this account') + '?',
                messageHtml: 'This account will not be able to send chat messages, upload files, create rooms or play games.'
                    + (iso ? '<br><br>Ban ends: ' + esc(fmtDate(iso)) + '.' : '<br><br>This ban is permanent.'),
                confirmLabel: 'Ban account'
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await rpc('admin_set_ban', { p_user: u.id, p_banned: true, p_reason: reasonInput.value.trim(), p_expires_at: iso });
                toast('Account banned.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
        });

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
                title: 'Delete all messages?',
                messageHtml: 'This deletes every message from <strong>' + esc(u.display_name || 'this account') + '</strong> (' + esc(u.message_count || 0) + '). This cannot be undone.',
                confirmLabel: 'Delete messages'
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                var res = await rpc('admin_delete_messages', { p_user: u.id });
                toast('Deleted ' + ((res && res.deleted) || 0) + ' messages.', 'ok');
                refreshAfterUserChange(u.id);
            } catch (err) { toast(errorText(err), 'err'); openUserDetail(u.id); }
        });

        modal.querySelector('#udDelFiles').addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Delete all files?',
                messageHtml: 'This permanently removes ' + esc(files.length) + ' file' + (files.length === 1 ? '' : 's') + ' stored by <strong>' + esc(u.display_name || 'this account') + '</strong>.',
                confirmLabel: 'Delete files'
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await deleteUserFiles(u.id, files);
                toast('Deleted ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '.', 'ok');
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
                messageHtml: 'This permanently deletes <strong>' + esc(u.display_name || 'this account') + '</strong> and all related data: messages, files, profile, achievements, presence and game rooms. <strong>This cannot be undone.</strong>',
                confirmLabel: 'Delete account',
                requireText: targetText
            });
            if (!ok) { openUserDetail(u.id); return; }
            try {
                await deleteUserFiles(u.id, files);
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

    async function deleteUserFiles(userId, files) {
        if (!files || !files.length) return;
        var paths = files.map(function (f) { return f.storage_path; }).filter(Boolean);
        if (paths.length) {
            var rem = await sb.storage.from('user_files').remove(paths);
            if (rem.error) throw new Error(rem.error.message || 'Could not remove files from storage.');
        }
        for (var i = 0; i < files.length; i++) {
            await rpc('admin_delete_file', { p_id: files[i].id });
        }
    }

    /* ---------- FILES ---------- */
    async function loadFiles(token) {
        await ensureUsers();
        var res = await sb.from('file_storage')
            .select('id,user_id,file_uid,local_id,name,type,size,storage_path,created_at')
            .order('created_at', { ascending: false })
            .limit(500);
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var files = res.data || [];
        var totalBytes = files.reduce(function (s, f) { return s + (Number(f.size) || 0); }, 0);
        setSub(files.length + ' file' + (files.length === 1 ? '' : 's') + ' · ' + fmtBytes(totalBytes));

        var rowsHtml = files.map(function (f) {
            var u = state.usersById.get(f.user_id);
            var ownerName = u ? (u.display_name || u.pseudo || u.email) : f.user_id;
            var ownerSub = u ? (u.pseudo ? '@' + u.pseudo : (u.email || '')) : 'unknown account';
            return '<tr>'
                + '<td><div class="list-title">' + esc(f.name) + '</div><div class="cell-sub mono">' + esc(f.type || 'file') + '</div></td>'
                + '<td><div class="cell-user">' + avatarHtml(ownerName, u ? u.avatar_url : '') + '<div><div class="list-title truncate">' + esc(ownerName) + '</div><div class="cell-sub">' + esc(ownerSub) + '</div></div></div></td>'
                + '<td class="nowrap">' + esc(fmtBytes(f.size)) + '</td>'
                + '<td class="nowrap" title="' + esc(fmtDate(f.created_at)) + '">' + esc(timeAgo(f.created_at)) + '</td>'
                + '<td class="actions"><button class="btn ghost small" type="button" data-download="' + esc(f.id) + '">Download</button><button class="btn danger small" type="button" data-del-file="' + esc(f.id) + '">Delete</button></td>'
                + '</tr>';
        }).join('');

        $('view').innerHTML = files.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr><th>File</th><th>Owner</th><th>Size</th><th>Uploaded</th><th class="col-actions">Actions</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
            : '<div class="card"><div class="empty-state"><strong>No files stored</strong>Files uploaded through Borealis appear here.</div></div>';

        var panel = $('view');
        panel.querySelectorAll('[data-download]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.download);
                var f = files.find(function (x) { return Number(x.id) === id; });
                if (!f) return;
                btn.disabled = true;
                try {
                    var signed = await sb.storage.from('user_files').createSignedUrl(f.storage_path, 120);
                    if (signed.error) throw new Error(signed.error.message || 'Could not create download link.');
                    window.open(signed.data.signedUrl, '_blank', 'noopener,noreferrer');
                } catch (e) { toast(errorText(e), 'err'); }
                btn.disabled = false;
            });
        });
        panel.querySelectorAll('[data-del-file]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = Number(btn.dataset.delFile);
                var f = files.find(function (x) { return Number(x.id) === id; });
                if (!f) return;
                var ok = await confirmDialog({
                    title: 'Delete this file?',
                    messageHtml: 'This permanently deletes <strong>' + esc(f.name) + '</strong> (' + esc(fmtBytes(f.size)) + '). This cannot be undone.',
                    confirmLabel: 'Delete file'
                });
                if (!ok) return;
                try {
                    var rem = await sb.storage.from('user_files').remove([f.storage_path]);
                    if (rem.error) throw new Error(rem.error.message || 'Could not remove file from storage.');
                    await rpc('admin_delete_file', { p_id: id });
                    toast('File deleted.', 'ok');
                    loadView('files');
                } catch (e) { toast(errorText(e), 'err'); }
            });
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
        var cutoff = Date.now() - 65 * 1000;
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
            : '<div class="card"><div class="empty-state"><strong>' + (state.presenceShowAll ? 'No presence rows' : 'Nobody is online now') + '</strong>' + (state.presenceShowAll ? '' : 'Use “Show all stored” to see old rows.') + '</div></div>';

        $('view').innerHTML = '<div class="toolbar">'
            + '<span class="small dim">' + fresh.length + ' online now · ' + all.length + ' stored row' + (all.length === 1 ? '' : 's') + (state.presenceShowAll && all.length > 300 ? ' (showing first 300)' : '') + '</span>'
            + '<span class="spacer"></span>'
            + '<button class="btn ghost small" type="button" id="presenceToggle">' + (state.presenceShowAll ? 'Show online only' : 'Show all stored') + '</button>'
            + '<button class="btn danger small" type="button" id="presenceClearStale"' + (stale.length ? '' : ' disabled') + '>Remove stale rows (' + stale.length + ')</button>'
            + '</div>' + tableHtml;

        var panel = $('view');
        panel.querySelector('#presenceToggle').addEventListener('click', function () {
            state.presenceShowAll = !state.presenceShowAll;
            loadView('presence');
        });
        panel.querySelector('#presenceClearStale').addEventListener('click', async function () {
            var ok = await confirmDialog({
                title: 'Remove stale presence rows?',
                messageHtml: 'This deletes ' + stale.length + ' presence row' + (stale.length === 1 ? '' : 's') + ' with a last ping older than 60 seconds. Online users are not affected.',
                confirmLabel: 'Remove stale rows'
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
                    title: 'Clear this presence row?',
                    messageHtml: 'This removes the presence entry for <span class="mono">' + esc(uid) + '</span>. If the person is still on the site, their page will add it again.',
                    confirmLabel: 'Clear presence'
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
                : '<span class="small dim">No players in this room.</span>';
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
            : '<div class="card"><div class="empty-state"><strong>No game rooms</strong>Rooms appear here when people create them.</div></div>';

        $('view').querySelectorAll('[data-del-room]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var id = btn.dataset.delRoom;
                var room = rooms.find(function (r) { return r.id === id; });
                var ok = await confirmDialog({
                    title: 'Delete this room?',
                    messageHtml: 'This permanently removes <strong>' + esc(room ? (room.game_name || room.game_id || 'this room') : 'this room') + '</strong> (code ' + esc(room ? room.room_code : '') + '), its players and its game actions.',
                    confirmLabel: 'Delete room'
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
    async function loadAudit(token) {
        await ensureUsers();
        var res = await sb.from('admin_audit_log')
            .select('id,admin_id,action,target,details,created_at')
            .order('created_at', { ascending: false })
            .limit(150);
        if (res.error) throw res.error;
        if (token !== state.viewToken) return;
        var logs = res.data || [];
        setSub(logs.length + ' latest action' + (logs.length === 1 ? '' : 's'));

        var rowsHtml = logs.map(function (log) {
            var adminUser = log.admin_id ? state.usersById.get(log.admin_id) : null;
            var adminName = adminUser
                ? (adminUser.pseudo ? '@' + adminUser.pseudo : (adminUser.email || log.admin_id))
                : (log.admin_id || 'system');
            var detailsText = JSON.stringify(log.details || {});
            return '<tr>'
                + '<td class="nowrap" title="' + esc(fmtDate(log.created_at)) + '">' + esc(timeAgo(log.created_at)) + '</td>'
                + '<td>' + esc(adminName) + '</td>'
                + '<td><span class="pill">' + esc(log.action) + '</span></td>'
                + '<td class="mono">' + esc(log.target || '—') + '</td>'
                + '<td><span class="mono truncate" title="' + esc(detailsText) + '">' + esc(detailsText) + '</span></td>'
                + '</tr>';
        }).join('');

        $('view').innerHTML = logs.length
            ? '<div class="table-wrap"><table class="data min-w"><thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
            : '<div class="card"><div class="empty-state"><strong>No admin actions yet</strong>Actions taken in this panel are recorded here.</div></div>';
    }

    /* ---------- GLOBAL EVENTS ---------- */
    $('loginForm').addEventListener('submit', handleLogin);
    $('pwToggle').addEventListener('click', function () {
        var input = $('loginPassword');
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        $('pwToggle').textContent = show ? 'Hide' : 'Show';
        $('pwToggle').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        input.focus();
    });
    $('signOutBtn').addEventListener('click', function () { signOut(''); });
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
            showLogin('You have been signed out.');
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
