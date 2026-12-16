#!/usr/bin/env node
/**
 * One-time backfill: give every existing account that has no pfp one random anime pfp,
 * then save the URL in Supabase so it never changes and every device shows the same one.
 *
 * Writes it to: auth user_metadata.avatar_url, profiles.avatar_url (if the column exists),
 *               chat_messages.avatar_url and user_presence.avatar_url for that account.
 *
 * Usage:
 *   SUPABASE_URL=https://xxxx.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=eyJ... \
 *   node scripts/backfill-avatars.mjs [--dry-run]
 *
 * The service role key bypasses RLS. Keep it in your shell / CI secrets, never in this repo.
 */
const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ANIME_API = 'https://any-anime-api.vercel.app/v1/anime/png';
const DRY = process.argv.includes('--dry-run');

if (!BASE || !KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(1);
}

const HEADERS = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

const isUrl = v => /^https?:\/\//i.test(String(v == null ? '' : v).trim());

async function rest(method, path, body) {
  const res = await fetch(BASE + path, { method, headers: HEADERS, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return json;
}

async function randomPfp() {
  const res = await fetch(ANIME_API);
  if (!res.ok) throw new Error(`anime api -> ${res.status}`);
  const json = await res.json();
  const img = Array.isArray(json && json.images) ? json.images.find(isUrl) : '';
  if (!img) throw new Error('anime api returned no image');
  return String(img).trim();
}

async function listUsers() {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const json = await rest('GET', `/auth/v1/admin/users?page=${page}&per_page=1000`);
    const users = (json && json.users) || [];
    out.push(...users);
    if (users.length < 1000) break;
  }
  return out;
}

// Patch a table for one account. Returns false (instead of throwing) when the table or
// the avatar_url column does not exist, so a missing optional column never stops the run.
async function patchTable(table, userId, avatarUrl) {
  try {
    await rest('PATCH', `/rest/v1/${table}?user_id=eq.${encodeURIComponent(userId)}`, { avatar_url: avatarUrl });
    return true;
  } catch (e) {
    const m = String(e.message || '');
    if (/\b404\b|42703|PGRST204|does not exist|schema cache/.test(m)) return false;
    console.warn(`  ! ${table}: ${m.slice(0, 160)}`);
    return false;
  }
}

const users = await listUsers();
console.log(`${users.length} account(s) found${DRY ? ' — dry run, nothing will be written' : ''}\n`);

let assigned = 0, skipped = 0, failed = 0;

for (const u of users) {
  const meta = (u && typeof u.user_metadata === 'object' && u.user_metadata) ? u.user_metadata : {};
  const label = (meta.pseudo || meta.display_name || u.email || u.id);
  if (isUrl(meta.avatar_url)) { skipped++; continue; }

  try {
    const img = await randomPfp();
    console.log(`${DRY ? '[dry] ' : ''}${label}  ->  ${img}`);
    if (DRY) { assigned++; continue; }

    await rest('PUT', `/auth/v1/admin/users/${u.id}`, { user_metadata: Object.assign({}, meta, { avatar_url: img }) });
    await patchTable('profiles', u.id, img);
    await patchTable('chat_messages', u.id, img);
    await patchTable('user_presence', u.id, img);
    assigned++;
  } catch (e) {
    failed++;
    console.error(`x ${label}: ${String(e.message || e).slice(0, 200)}`);
  }
}

console.log(`\ndone: assigned ${assigned}, already had one ${skipped}, failed ${failed}`);
if (!DRY && assigned) console.log('Existing accounts now show the same pfp on every device. No client change needed.');
