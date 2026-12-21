-- Borealis admin panel schema
-- Run in the Supabase SQL editor (or via the Supabase Management API) as the project owner.
-- Security model:
--   * Admin access is stored in public.admin_users and checked by public.is_admin().
--   * Every admin function is SECURITY DEFINER and refuses callers that are not in admin_users.
--   * Admin RPCs are executable only by authenticated users; anon is denied.
--   * Row level security policies on the data tables also check is_admin().
--   * Admins cannot be banned or deleted from the panel; only SQL can change the admin list.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.admin_users (
    user_id uuid primary key references auth.users(id) on delete cascade,
    label text not null default '',
    created_at timestamptz not null default now()
);

create table if not exists public.moderators (
    user_id uuid primary key references auth.users(id) on delete cascade,
    added_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now()
);

create table if not exists public.user_mutes (
    user_id uuid primary key references auth.users(id) on delete cascade,
    muted_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz null,
    reason text not null default ''
);
create index if not exists idx_user_mutes_expires on public.user_mutes (expires_at);

create table if not exists public.user_bans (
    user_id uuid primary key references auth.users(id) on delete cascade,
    reason text not null default '',
    banned_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz null
);

-- Device trace: links accounts to the browser cookie that created them.
create table if not exists public.user_devices (
    user_id uuid not null references auth.users(id) on delete cascade,
    device_id text not null check (device_id ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at timestamptz not null default now(),
    last_seen timestamptz not null default now(),
    primary key (user_id, device_id)
);
create index if not exists idx_user_devices_device on public.user_devices (device_id);
create index if not exists idx_user_devices_device_created on public.user_devices (device_id, created_at desc);

create table if not exists public.admin_audit_log (
    id bigint generated always as identity primary key,
    admin_id uuid references auth.users(id) on delete set null,
    action text not null,
    target text,
    details jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);
create index if not exists idx_admin_audit_created on public.admin_audit_log (created_at desc);

-- Mutes can be permanent (expires_at is null) when an admin sets them.
alter table public.user_mutes alter column expires_at drop not null;
alter table public.user_mutes add column if not exists reason text not null default '';

-- Chat message reports, created only through public.report_message().
create table if not exists public.chat_reports (
    id bigint generated always as identity primary key,
    message_id bigint,
    message_user_id uuid references auth.users(id) on delete set null,
    message_username text not null default '',
    message_content text not null default '',
    channel text not null default 'general',
    reporter_id uuid references auth.users(id) on delete set null,
    reporter_name text not null default '',
    reason text not null default '',
    status text not null default 'open' check (status in ('open', 'dismissed', 'deleted')),
    created_at timestamptz not null default now(),
    reviewed_by uuid references auth.users(id) on delete set null,
    reviewed_at timestamptz
);
create index if not exists idx_chat_reports_status_created on public.chat_reports (status, created_at desc);
create index if not exists idx_chat_reports_message on public.chat_reports (message_id);

-- Moderation switches, changed by admins from the panel. Row id is always 1.
create table if not exists public.moderation_settings (
    id smallint primary key default 1 check (id = 1),
    mutes_enabled boolean not null default true,
    bans_enabled boolean not null default true,
    updated_by uuid references auth.users(id) on delete set null,
    updated_at timestamptz not null default now()
);
insert into public.moderation_settings (id) values (1) on conflict (id) do nothing;

-- Reply snapshots on chat messages. reply_to is the parent id; author/content are kept
-- so the quote still renders after the parent message is deleted.
alter table public.chat_messages add column if not exists reply_to bigint;
alter table public.chat_messages add column if not exists reply_author text not null default '';
alter table public.chat_messages add column if not exists reply_content text not null default '';

-- Profile avatar cache column (used by the chat avatar lookup).
alter table public.profiles add column if not exists avatar_url text not null default '';

alter table public.admin_users enable row level security;
alter table public.moderators enable row level security;
alter table public.user_mutes enable row level security;
alter table public.user_bans enable row level security;
alter table public.user_devices enable row level security;
alter table public.admin_audit_log enable row level security;
alter table public.chat_reports enable row level security;
alter table public.moderation_settings enable row level security;

-- admin_users, moderators and user_mutes have no client policies: only security definer functions touch them.
revoke all on table public.admin_users from anon, authenticated;
revoke all on table public.moderators from anon, authenticated;
revoke all on table public.user_mutes from anon, authenticated;
-- Bans and audit log are read-only for authenticated users and only visible to admins via RLS.
revoke all on table public.user_bans from anon;
revoke insert, update, delete, truncate on table public.user_bans from authenticated;
grant select on table public.user_bans to authenticated;
-- Device links are touched only by security definer functions.
revoke all on table public.user_devices from anon, authenticated;
revoke all on table public.admin_audit_log from anon;
revoke insert, update, delete, truncate on table public.admin_audit_log from authenticated;
grant select on table public.admin_audit_log to authenticated;
-- Reports are written only through report_message() and read by admins via RLS.
revoke all on table public.chat_reports from anon;
revoke insert, update, delete, truncate, references, trigger on table public.chat_reports from authenticated;
grant select on table public.chat_reports to authenticated;
-- Moderation switches are read through moderation_settings() and changed by admins only.
revoke all on table public.moderation_settings from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Helper functions
-- ---------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (select 1 from public.admin_users a where a.user_id = auth.uid());
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;

create or replace function public.is_moderator()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (select 1 from public.moderators m where m.user_id = auth.uid());
$$;
revoke all on function public.is_moderator() from public;
grant execute on function public.is_moderator() to anon, authenticated;

create or replace function public.can_moderate()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select public.is_admin() or public.is_moderator();
$$;
revoke all on function public.can_moderate() from public;
grant execute on function public.can_moderate() to anon, authenticated;

create or replace function public.is_banned(p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select coalesce((select s.bans_enabled from public.moderation_settings s where s.id = 1), true)
       and exists (
            select 1 from public.user_bans b
            where b.user_id = p_user and (b.expires_at is null or b.expires_at > now())
       );
$$;
revoke all on function public.is_banned(uuid) from public;
grant execute on function public.is_banned(uuid) to anon, authenticated;

-- Public moderation switches (read-only).
create or replace function public.moderation_settings()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select jsonb_build_object(
        'mutes_enabled', coalesce((select s.mutes_enabled from public.moderation_settings s where s.id = 1), true),
        'bans_enabled', coalesce((select s.bans_enabled from public.moderation_settings s where s.id = 1), true),
        'updated_at', (select s.updated_at from public.moderation_settings s where s.id = 1)
    );
$$;
revoke all on function public.moderation_settings() from public;
grant execute on function public.moderation_settings() to anon, authenticated;

create or replace function public.admin_log(p_action text, p_target text, p_details jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if not public.can_moderate() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    insert into public.admin_audit_log (admin_id, action, target, details)
    values (auth.uid(), p_action, p_target, coalesce(p_details, '{}'::jsonb));
end;
$$;
revoke all on function public.admin_log(text, text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Bans: block writes from banned accounts at the database level
-- ---------------------------------------------------------------------------
create or replace function public.prevent_banned_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if new.user_id is not null and public.is_banned(new.user_id) then
        raise exception 'This account is banned.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;

create or replace function public.prevent_banned_host()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if new.host_user_id is not null and public.is_banned(new.host_user_id) then
        raise exception 'This account is banned.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;

drop trigger if exists prevent_banned_chat_trigger on public.chat_messages;
create trigger prevent_banned_chat_trigger before insert on public.chat_messages
    for each row execute function public.prevent_banned_user();

drop trigger if exists prevent_banned_file_trigger on public.file_storage;
create trigger prevent_banned_file_trigger before insert on public.file_storage
    for each row execute function public.prevent_banned_user();

drop trigger if exists prevent_banned_action_trigger on public.game_actions;
create trigger prevent_banned_action_trigger before insert on public.game_actions
    for each row execute function public.prevent_banned_user();

drop trigger if exists prevent_banned_player_trigger on public.game_room_players;
create trigger prevent_banned_player_trigger before insert on public.game_room_players
    for each row execute function public.prevent_banned_user();

drop trigger if exists prevent_banned_room_trigger on public.game_rooms;
create trigger prevent_banned_room_trigger before insert on public.game_rooms
    for each row execute function public.prevent_banned_host();

-- Mutes block chat writes at the database level while mutes are enabled.
create or replace function public.prevent_muted_chat()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_expires timestamptz;
    v_found boolean := false;
begin
    if new.user_id is null then return new; end if;
    if not coalesce((select s.mutes_enabled from public.moderation_settings s where s.id = 1), true) then
        return new;
    end if;
    select m.expires_at into v_expires
    from public.user_mutes m
    where m.user_id = new.user_id and (m.expires_at is null or m.expires_at > now())
    limit 1;
    v_found := found;
    if v_found then
        if v_expires is null then
            raise exception 'You are muted permanently.' using errcode = 'P0001';
        end if;
        raise exception 'You are muted for % more minute(s).',
            greatest(1, ceil(extract(epoch from (v_expires - now())) / 60.0)) using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.prevent_muted_chat() from public, anon, authenticated;

drop trigger if exists prevent_muted_chat_trigger on public.chat_messages;
create trigger prevent_muted_chat_trigger before insert on public.chat_messages
    for each row execute function public.prevent_muted_chat();

-- Announcements are read-only for everyone except admins.
create or replace function public.prevent_non_admin_announcements()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if lower(btrim(coalesce(new.channel, ''))) = 'announcements' and not public.is_admin() then
        raise exception 'Only admins can post in #announcements.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.prevent_non_admin_announcements() from public, anon, authenticated;

drop trigger if exists prevent_non_admin_announcements_trigger on public.chat_messages;
create trigger prevent_non_admin_announcements_trigger before insert or update of channel on public.chat_messages
    for each row execute function public.prevent_non_admin_announcements();

-- ---------------------------------------------------------------------------
-- Ban trace: device cookie links and signup guard
-- ---------------------------------------------------------------------------
create or replace function public.device_ban_check(p_device text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_device text := btrim(coalesce(p_device, ''));
    v_expires timestamptz;
    v_found boolean;
begin
    if v_device !~ '^[A-Za-z0-9_-]{16,64}$' then
        return jsonb_build_object('banned', false);
    end if;
    select true, ub.expires_at into v_found, v_expires
    from public.user_devices ud
    join public.user_bans ub on ub.user_id = ud.user_id
    where ud.device_id = v_device
      and (ub.expires_at is null or ub.expires_at > now())
    order by (ub.expires_at is null) desc, ub.created_at desc
    limit 1;
    return jsonb_build_object('banned', coalesce(v_found, false), 'expires_at', v_expires);
end;
$$;
revoke all on function public.device_ban_check(text) from public;
grant execute on function public.device_ban_check(text) to anon, authenticated;

create or replace function public.register_device(p_device text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_device text := btrim(coalesce(p_device, ''));
    v_uid uuid := auth.uid();
    v_expires timestamptz;
    v_found boolean;
begin
    if v_uid is null then
        raise exception 'Not signed in.' using errcode = '42501';
    end if;
    if v_device !~ '^[A-Za-z0-9_-]{16,64}$' then
        return jsonb_build_object('banned', false);
    end if;
    insert into public.user_devices (user_id, device_id, last_seen)
    values (v_uid, v_device, now())
    on conflict (user_id, device_id) do update set last_seen = now();
    select true, ub.expires_at into v_found, v_expires
    from public.user_devices ud
    join public.user_bans ub on ub.user_id = ud.user_id
    where ud.device_id = v_device
      and (ub.expires_at is null or ub.expires_at > now())
    order by (ub.expires_at is null) desc, ub.created_at desc
    limit 1;
    return jsonb_build_object('banned', coalesce(v_found, false), 'expires_at', v_expires);
end;
$$;
revoke all on function public.register_device(text) from public, anon;
grant execute on function public.register_device(text) to authenticated;

create or replace function public.guard_auth_user_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_device text := nullif(btrim(coalesce(new.raw_user_meta_data->>'device_id', '')), '');
    v_recent int;
    v_total int;
begin
    if v_device is not null and v_device !~ '^[A-Za-z0-9_-]{16,64}$' then
        v_device := null;
    end if;
    if v_device is not null then
        if exists (
            select 1 from public.user_devices ud
            join public.user_bans ub on ub.user_id = ud.user_id
            where ud.device_id = v_device
              and (ub.expires_at is null or ub.expires_at > now())
        ) then
            raise exception 'This device is blocked because an account on it is banned.' using errcode = 'P0001';
        end if;
        select count(*) into v_recent from public.user_devices
        where device_id = v_device and created_at > now() - interval '20 seconds';
        if v_recent >= 1 then
            raise exception 'Wait a moment before creating another account from this device.' using errcode = 'P0001';
        end if;
        select count(distinct user_id) into v_total from public.user_devices
        where device_id = v_device and created_at > now() - interval '24 hours';
        if v_total >= 3 then
            raise exception 'Too many accounts created from this device. Try again later.' using errcode = 'P0001';
        end if;
    end if;
    return new;
end;
$$;
revoke all on function public.guard_auth_user_insert() from public, anon, authenticated;

drop trigger if exists guard_auth_user_insert_trigger on auth.users;
create trigger guard_auth_user_insert_trigger before insert on auth.users
    for each row execute function public.guard_auth_user_insert();

create or replace function public.capture_auth_user_device()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_device text := nullif(btrim(coalesce(new.raw_user_meta_data->>'device_id', '')), '');
begin
    if v_device is not null and v_device ~ '^[A-Za-z0-9_-]{16,64}$' then
        insert into public.user_devices (user_id, device_id)
        values (new.id, v_device)
        on conflict (user_id, device_id) do update set last_seen = now();
    end if;
    return new;
end;
$$;
revoke all on function public.capture_auth_user_device() from public, anon, authenticated;

drop trigger if exists capture_auth_user_device_trigger on auth.users;
create trigger capture_auth_user_device_trigger after insert on auth.users
    for each row execute function public.capture_auth_user_device();

-- Keep stored display names in sync when an account changes its display name.
create or replace function public.sync_user_display_name()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_old text;
    v_new text;
begin
    v_old := btrim(coalesce(old.raw_user_meta_data->>'display_name', old.raw_user_meta_data->>'full_name', old.raw_user_meta_data->>'preferred_username', old.raw_user_meta_data->>'pseudo', ''));
    v_new := btrim(coalesce(new.raw_user_meta_data->>'display_name', new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'preferred_username', new.raw_user_meta_data->>'pseudo', ''));
    if v_new = '' or v_new is not distinct from v_old then
        return new;
    end if;
    update public.chat_messages set username = v_new where user_id = new.id;
    update public.user_presence set username = v_new where user_id = new.id::text;
    update public.game_room_players set username = v_new where user_id = new.id;
    update public.profiles set display_name = v_new, updated_at = now() where user_id = new.id;
    return new;
end;
$$;
revoke all on function public.sync_user_display_name() from public, anon, authenticated;

drop trigger if exists sync_user_display_name_trigger on auth.users;
create trigger sync_user_display_name_trigger after update of raw_user_meta_data on auth.users
    for each row execute function public.sync_user_display_name();

-- Keep the stored profile avatar in sync with auth metadata and backfill old rows.
create or replace function public.sync_user_avatar()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_new text := btrim(coalesce(new.raw_user_meta_data->>'avatar_url', ''));
    v_old text := btrim(coalesce(old.raw_user_meta_data->>'avatar_url', ''));
begin
    if v_new = v_old or v_new = '' then
        return new;
    end if;
    update public.profiles set avatar_url = v_new, updated_at = now() where user_id = new.id;
    return new;
end;
$$;
revoke all on function public.sync_user_avatar() from public, anon, authenticated;

drop trigger if exists sync_user_avatar_trigger on auth.users;
create trigger sync_user_avatar_trigger after update of raw_user_meta_data on auth.users
    for each row execute function public.sync_user_avatar();

update public.profiles p
set avatar_url = coalesce(u.raw_user_meta_data->>'avatar_url', ''), updated_at = now()
from auth.users u
where u.id = p.user_id
  and coalesce(p.avatar_url, '') = ''
  and coalesce(u.raw_user_meta_data->>'avatar_url', '') <> '';

-- Make every stored display name match the auth display name for existing accounts
-- (auth metadata is what the account sees and sends as its name).
update public.profiles p
set display_name = btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', '')),
    updated_at = now()
from auth.users u
where u.id = p.user_id
  and btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', '')) <> ''
  and coalesce(p.display_name, '') is distinct from btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', ''));

update public.chat_messages m
set username = btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', ''))
from auth.users u
where u.id = m.user_id
  and btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', '')) <> ''
  and m.username is distinct from btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', ''));

update public.user_presence pr
set username = btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', ''))
from auth.users u
where u.id::text = pr.user_id
  and btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', '')) <> ''
  and pr.username is distinct from btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'preferred_username', u.raw_user_meta_data->>'pseudo', ''));

-- ---------------------------------------------------------------------------
-- Rate limits on sensitive writes
-- ---------------------------------------------------------------------------
create or replace function public.prevent_chat_spam()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_burst int;
    v_minute int;
begin
    select count(*) into v_burst from public.chat_messages
    where user_id = new.user_id and created_at > now() - interval '5 seconds';
    if v_burst >= 5 then
        raise exception 'Rate limit exceeded — slow down.' using errcode = 'P0001';
    end if;
    select count(*) into v_minute from public.chat_messages
    where user_id = new.user_id and created_at > now() - interval '60 seconds';
    if v_minute >= 20 then
        raise exception 'Rate limit exceeded — wait a minute.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.prevent_chat_spam() from public, anon, authenticated;

drop trigger if exists prevent_chat_spam_trigger on public.chat_messages;
create trigger prevent_chat_spam_trigger before insert on public.chat_messages
    for each row execute function public.prevent_chat_spam();

create or replace function public.rate_limit_game_rooms()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_recent int;
    v_active int;
begin
    if new.host_user_id is null then return new; end if;
    select count(*) into v_recent from public.game_rooms
    where host_user_id = new.host_user_id and created_at > now() - interval '10 minutes';
    if v_recent >= 5 then
        raise exception 'Rate limit exceeded — too many rooms created.' using errcode = 'P0001';
    end if;
    select count(*) into v_active from public.game_rooms
    where host_user_id = new.host_user_id and status in ('waiting', 'playing');
    if v_active >= 3 then
        raise exception 'Rate limit exceeded — close an open room first.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.rate_limit_game_rooms() from public, anon, authenticated;

drop trigger if exists rate_limit_game_rooms_trigger on public.game_rooms;
create trigger rate_limit_game_rooms_trigger before insert on public.game_rooms
    for each row execute function public.rate_limit_game_rooms();

create or replace function public.rate_limit_game_actions()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_ten int;
    v_minute int;
begin
    if new.user_id is null then return new; end if;
    select count(*) into v_ten from public.game_actions
    where user_id = new.user_id and created_at > now() - interval '10 seconds';
    if v_ten >= 20 then
        raise exception 'Rate limit exceeded — slow down.' using errcode = 'P0001';
    end if;
    select count(*) into v_minute from public.game_actions
    where user_id = new.user_id and created_at > now() - interval '60 seconds';
    if v_minute >= 90 then
        raise exception 'Rate limit exceeded — wait a minute.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.rate_limit_game_actions() from public, anon, authenticated;

drop trigger if exists rate_limit_game_actions_trigger on public.game_actions;
create trigger rate_limit_game_actions_trigger before insert on public.game_actions
    for each row execute function public.rate_limit_game_actions();

create or replace function public.rate_limit_game_joins()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_recent int;
begin
    if new.user_id is null then return new; end if;
    select count(*) into v_recent from public.game_room_players
    where user_id = new.user_id and joined_at > now() - interval '5 minutes';
    if v_recent >= 10 then
        raise exception 'Rate limit exceeded — too many room joins.' using errcode = 'P0001';
    end if;
    return new;
end;
$$;
revoke all on function public.rate_limit_game_joins() from public, anon, authenticated;

drop trigger if exists rate_limit_game_joins_trigger on public.game_room_players;
create trigger rate_limit_game_joins_trigger before insert on public.game_room_players
    for each row execute function public.rate_limit_game_joins();

-- ---------------------------------------------------------------------------
-- Row level security policies for admins
-- ---------------------------------------------------------------------------
drop policy if exists "Admins read bans" on public.user_bans;
create policy "Admins read bans" on public.user_bans
    for select to authenticated using (public.is_admin());

drop policy if exists "Admins read audit log" on public.admin_audit_log;
create policy "Admins read audit log" on public.admin_audit_log
    for select to authenticated using (public.is_admin());

drop policy if exists "Admins read reports" on public.chat_reports;
create policy "Admins read reports" on public.chat_reports
    for select to authenticated using (public.is_admin());

drop policy if exists "Admins manage chat_messages" on public.chat_messages;
create policy "Admins manage chat_messages" on public.chat_messages
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "Admins manage profiles" on public.profiles;
create policy "Admins manage profiles" on public.profiles
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "Admins manage achievements" on public.achievements;
create policy "Admins manage achievements" on public.achievements
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "Admins manage file_storage" on public.file_storage;
create policy "Admins manage file_storage" on public.file_storage
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "Admins manage user_presence" on public.user_presence;
create policy "Admins manage user_presence" on public.user_presence
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "Admins manage user files" on storage.objects;
create policy "Admins manage user files" on storage.objects
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Chat is for signed-in accounts only. Anonymous inserts were an unused spam path.
drop policy if exists "anon_insert_chat_messages" on public.chat_messages;

-- ---------------------------------------------------------------------------
-- Admin read functions
-- ---------------------------------------------------------------------------
create or replace function public.admin_whoami()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_email text;
begin
    if not public.is_admin() then
        return jsonb_build_object('is_admin', false);
    end if;
    select email into v_email from auth.users where id = auth.uid();
    return jsonb_build_object('is_admin', true, 'user_id', auth.uid(), 'email', v_email);
end;
$$;
revoke all on function public.admin_whoami() from public, anon;
grant execute on function public.admin_whoami() to authenticated;

create or replace function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v jsonb;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select jsonb_build_object(
        'users_total', (select count(*) from auth.users),
        'profiles_total', (select count(*) from public.profiles),
        'online_now', (select count(*) from public.user_presence where last_ping > now() - interval '60 seconds'),
        'messages_total', (select count(*) from public.chat_messages),
        'messages_today', (select count(*) from public.chat_messages where created_at > now() - interval '24 hours'),
        'files_total', (select count(*) from public.file_storage),
        'storage_bytes', coalesce((select sum(size) from public.file_storage), 0),
        'banned_total', (select count(*) from public.user_bans where expires_at is null or expires_at > now()),
        'muted_total', (select count(*) from public.user_mutes where expires_at is null or expires_at > now()),
        'mutes_enabled', coalesce((select s.mutes_enabled from public.moderation_settings s where s.id = 1), true),
        'bans_enabled', coalesce((select s.bans_enabled from public.moderation_settings s where s.id = 1), true),
        'rooms_total', (select count(*) from public.game_rooms),
        'rooms_active', (select count(*) from public.game_rooms where status in ('waiting', 'playing')),
        'recent_messages', coalesce((
            select jsonb_agg(to_jsonb(x)) from (
                select m.id, m.user_id, m.username, m.content, m.channel, m.created_at
                from public.chat_messages m order by m.created_at desc limit 8
            ) x
        ), '[]'::jsonb),
        'recent_users', coalesce((
            select jsonb_agg(to_jsonb(y)) from (
                select u.id, u.email,
                    coalesce(nullif(p.display_name, ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', split_part(coalesce(u.email, ''), '@', 1)) as display_name,
                    coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') as pseudo,
                    u.created_at, u.last_sign_in_at
                from auth.users u
                left join public.profiles p on p.user_id = u.id
                order by u.created_at desc limit 6
            ) y
        ), '[]'::jsonb)
    ) into v;
    return v;
end;
$$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

drop function if exists public.admin_list_users(text, int, int);
create or replace function public.admin_list_users(p_search text default '', p_limit int default 100, p_offset int default 0, p_filter text default '')
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_limit int := greatest(1, least(coalesce(p_limit, 100), 200));
    v_offset int := greatest(0, coalesce(p_offset, 0));
    v_search text := btrim(coalesce(p_search, ''));
    v_filter text := lower(btrim(coalesce(p_filter, '')));
    v_total bigint;
    v_users jsonb;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    with filtered as (
        select u.id, u.email, u.created_at, u.last_sign_in_at, u.raw_user_meta_data,
            coalesce(nullif(p.display_name, ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', split_part(coalesce(u.email, ''), '@', 1)) as display_name,
            coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') as pseudo,
            coalesce(u.raw_user_meta_data->>'avatar_url', '') as avatar_url
        from auth.users u
        left join public.profiles p on p.user_id = u.id
        where (v_search = ''
            or coalesce(u.email, '') ilike '%' || v_search || '%'
            or coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') ilike '%' || v_search || '%'
            or coalesce(p.display_name, u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', '') ilike '%' || v_search || '%'
            or u.id::text ilike '%' || v_search || '%')
          and (v_filter = ''
            or (v_filter = 'muted' and exists (select 1 from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now())))
            or (v_filter = 'banned' and exists (select 1 from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now())))
            or (v_filter = 'moderators' and exists (select 1 from public.moderators md where md.user_id = u.id))
            or (v_filter = 'staff' and (exists (select 1 from public.admin_users a where a.user_id = u.id) or exists (select 1 from public.moderators md where md.user_id = u.id)))
            or (v_filter = 'online' and exists (select 1 from public.user_presence pr where pr.user_id = u.id::text and pr.last_ping > now() - interval '60 seconds')))
    )
    select count(*) into v_total from filtered;

    with filtered as (
        select u.id, u.email, u.created_at, u.last_sign_in_at, u.raw_user_meta_data,
            coalesce(nullif(p.display_name, ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', split_part(coalesce(u.email, ''), '@', 1)) as display_name,
            coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') as pseudo,
            coalesce(u.raw_user_meta_data->>'avatar_url', '') as avatar_url
        from auth.users u
        left join public.profiles p on p.user_id = u.id
        where (v_search = ''
            or coalesce(u.email, '') ilike '%' || v_search || '%'
            or coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') ilike '%' || v_search || '%'
            or coalesce(p.display_name, u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', '') ilike '%' || v_search || '%'
            or u.id::text ilike '%' || v_search || '%')
          and (v_filter = ''
            or (v_filter = 'muted' and exists (select 1 from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now())))
            or (v_filter = 'banned' and exists (select 1 from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now())))
            or (v_filter = 'moderators' and exists (select 1 from public.moderators md where md.user_id = u.id))
            or (v_filter = 'staff' and (exists (select 1 from public.admin_users a where a.user_id = u.id) or exists (select 1 from public.moderators md where md.user_id = u.id)))
            or (v_filter = 'online' and exists (select 1 from public.user_presence pr where pr.user_id = u.id::text and pr.last_ping > now() - interval '60 seconds')))
    )
    select coalesce(jsonb_agg(to_jsonb(t) order by t.rn), '[]'::jsonb) into v_users
    from (
        select f.id as user_id, f.email, f.display_name, f.pseudo, f.avatar_url, f.created_at, f.last_sign_in_at,
            (select count(*) from public.chat_messages m where m.user_id = f.id) as message_count,
            (select count(*) from public.file_storage fs where fs.user_id = f.id) as file_count,
            coalesce((select sum(fs.size) from public.file_storage fs where fs.user_id = f.id), 0) as file_bytes,
            (select count(*) from public.achievements a where a.user_id = f.id) as achievement_count,
            exists (select 1 from public.user_bans bn where bn.user_id = f.id and (bn.expires_at is null or bn.expires_at > now())) as banned,
            coalesce((select bn.reason from public.user_bans bn where bn.user_id = f.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1), '') as ban_reason,
            (select bn.expires_at from public.user_bans bn where bn.user_id = f.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as ban_expires_at,
            (select bn.created_at from public.user_bans bn where bn.user_id = f.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as banned_at,
            (select coalesce(nullif(btrim(coalesce(u2.raw_user_meta_data->>'display_name', u2.raw_user_meta_data->>'full_name', u2.raw_user_meta_data->>'pseudo', '')), ''), '')
                from public.user_bans bn join auth.users u2 on u2.id = bn.banned_by
                where bn.user_id = f.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as banned_by_name,
            exists (select 1 from public.user_presence pr where pr.user_id = f.id::text and pr.last_ping > now() - interval '60 seconds') as online,
            coalesce((select pr.activity from public.user_presence pr where pr.user_id = f.id::text order by pr.last_ping desc limit 1), '') as activity,
            (select pr.last_ping from public.user_presence pr where pr.user_id = f.id::text order by pr.last_ping desc limit 1) as last_ping,
            exists (select 1 from public.admin_users au where au.user_id = f.id) as is_admin,
            exists (select 1 from public.moderators md where md.user_id = f.id) as is_moderator,
            exists (select 1 from public.user_mutes mu where mu.user_id = f.id and (mu.expires_at is null or mu.expires_at > now())) as muted,
            (select mu.expires_at from public.user_mutes mu where mu.user_id = f.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_until,
            (select mu.created_at from public.user_mutes mu where mu.user_id = f.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_at,
            (select coalesce(mu.reason, '') from public.user_mutes mu where mu.user_id = f.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_reason,
            (select coalesce(nullif(btrim(coalesce(u2.raw_user_meta_data->>'display_name', u2.raw_user_meta_data->>'full_name', u2.raw_user_meta_data->>'pseudo', '')), ''), '')
                from public.user_mutes mu join auth.users u2 on u2.id = mu.muted_by
                where mu.user_id = f.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_by_name,
            row_number() over (order by f.last_sign_in_at desc nulls last, f.created_at desc) as rn
        from filtered f
        order by f.last_sign_in_at desc nulls last, f.created_at desc
        limit v_limit offset v_offset
    ) t;
    return jsonb_build_object('total', v_total, 'users', v_users);
end;
$$;
revoke all on function public.admin_list_users(text, int, int, text) from public, anon;
grant execute on function public.admin_list_users(text, int, int, text) to authenticated;

create or replace function public.admin_user_detail(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_user jsonb;
    v_msgs jsonb;
    v_files jsonb;
    v_ach jsonb;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select to_jsonb(x) into v_user from (
        select u.id, u.email, u.created_at, u.last_sign_in_at,
            nullif(u.raw_user_meta_data->>'provider', '') as provider,
            coalesce(nullif(p.display_name, ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', split_part(coalesce(u.email, ''), '@', 1)) as display_name,
            coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') as pseudo,
            coalesce(u.raw_user_meta_data->>'avatar_url', '') as avatar_url,
            exists (select 1 from public.admin_users au where au.user_id = u.id) as is_admin,
            exists (select 1 from public.moderators md where md.user_id = u.id) as is_moderator,
            exists (select 1 from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now())) as muted,
            (select mu.expires_at from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_until,
            (select mu.created_at from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_at,
            (select coalesce(mu.reason, '') from public.user_mutes mu where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_reason,
            (select coalesce(nullif(btrim(coalesce(u2.raw_user_meta_data->>'display_name', u2.raw_user_meta_data->>'full_name', u2.raw_user_meta_data->>'pseudo', '')), ''), '')
                from public.user_mutes mu join auth.users u2 on u2.id = mu.muted_by
                where mu.user_id = u.id and (mu.expires_at is null or mu.expires_at > now()) limit 1) as muted_by_name,
            exists (select 1 from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now())) as banned,
            coalesce((select bn.reason from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1), '') as ban_reason,
            (select bn.expires_at from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as ban_expires_at,
            (select bn.created_at from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as banned_at,
            (select coalesce(nullif(btrim(coalesce(u2.raw_user_meta_data->>'display_name', u2.raw_user_meta_data->>'full_name', u2.raw_user_meta_data->>'pseudo', '')), ''), '')
                from public.user_bans bn join auth.users u2 on u2.id = bn.banned_by
                where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as banned_by_name,
            (select count(*) from public.chat_messages m where m.user_id = u.id) as message_count,
            (select count(*) from public.file_storage fs where fs.user_id = u.id) as file_count,
            coalesce((select sum(fs.size) from public.file_storage fs where fs.user_id = u.id), 0) as file_bytes,
            exists (select 1 from public.user_presence pr where pr.user_id = u.id::text and pr.last_ping > now() - interval '60 seconds') as online,
            (select to_jsonb(pr) from public.user_presence pr where pr.user_id = u.id::text limit 1) as presence
        from auth.users u
        left join public.profiles p on p.user_id = u.id
        where u.id = p_user
    ) x;
    if v_user is null then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    select coalesce(jsonb_agg(to_jsonb(m) order by m.created_at desc), '[]'::jsonb) into v_msgs from (
        select id, username, avatar_url, content, channel, created_at
        from public.chat_messages where user_id = p_user order by created_at desc limit 30
    ) m;
    select coalesce(jsonb_agg(to_jsonb(f) order by f.created_at desc), '[]'::jsonb) into v_files from (
        select id, name, type, size, storage_path, created_at
        from public.file_storage where user_id = p_user order by created_at desc
    ) f;
    select coalesce((select to_jsonb(a) from public.achievements a where a.user_id = p_user limit 1), 'null'::jsonb) into v_ach;
    return jsonb_build_object('user', v_user, 'messages', v_msgs, 'files', v_files, 'achievements', v_ach);
end;
$$;
revoke all on function public.admin_user_detail(uuid) from public, anon;
grant execute on function public.admin_user_detail(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Moderator functions
-- ---------------------------------------------------------------------------
create or replace function public.admin_set_moderator(p_user uuid, p_moderator boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_email text;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select email into v_email from auth.users where id = p_user;
    if not found then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    if exists (select 1 from public.admin_users a where a.user_id = p_user) then
        raise exception 'Admin accounts already have moderation powers.';
    end if;
    if coalesce(p_moderator, false) then
        insert into public.moderators (user_id, added_by)
        values (p_user, auth.uid())
        on conflict (user_id) do update set added_by = excluded.added_by;
        perform public.admin_log('assign_moderator', p_user::text, jsonb_build_object('email', v_email));
    else
        delete from public.moderators where user_id = p_user;
        perform public.admin_log('remove_moderator', p_user::text, jsonb_build_object('email', v_email));
    end if;
    return jsonb_build_object('ok', true, 'is_moderator', coalesce(p_moderator, false));
end;
$$;
revoke all on function public.admin_set_moderator(uuid, boolean) from public, anon;
grant execute on function public.admin_set_moderator(uuid, boolean) to authenticated;

create or replace function public.moderator_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_uid uuid := auth.uid();
    v_admin boolean := public.is_admin();
    v_mod boolean := public.is_moderator();
    v_used int := 0;
    v_mutes_on boolean := true;
    v_bans_on boolean := true;
    v_muted timestamptz;
    v_mute_reason text := '';
    v_mute_by text := '';
    v_muted_found boolean := false;
    v_ban_reason text := '';
    v_ban_expires timestamptz;
    v_banned_found boolean := false;
begin
    select coalesce(s.mutes_enabled, true), coalesce(s.bans_enabled, true)
      into v_mutes_on, v_bans_on
      from (select 1) x
      left join public.moderation_settings s on s.id = 1;
    if v_uid is null then
        return jsonb_build_object(
            'is_admin', false, 'is_moderator', false, 'can_moderate', false,
            'mutes_enabled', v_mutes_on, 'bans_enabled', v_bans_on,
            'is_muted', false, 'muted_until', null, 'muted_indefinite', false,
            'muted_reason', '', 'muted_by_name', '',
            'is_banned', false, 'ban_reason', '', 'ban_expires_at', null
        );
    end if;
    if not v_admin and v_mod then
        select count(*) into v_used from public.admin_audit_log l
        where l.admin_id = v_uid
          and l.action = 'mod_delete_message'
          and l.created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
    end if;
    if v_mutes_on then
        select m.expires_at, coalesce(m.reason, ''),
               coalesce((select nullif(btrim(coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'pseudo', '')), '') from auth.users u where u.id = m.muted_by), '')
          into v_muted, v_mute_reason, v_mute_by
        from public.user_mutes m
        where m.user_id = v_uid and (m.expires_at is null or m.expires_at > now())
        limit 1;
        v_muted_found := found;
    end if;
    if v_bans_on then
        select coalesce(b.reason, ''), b.expires_at into v_ban_reason, v_ban_expires
        from public.user_bans b
        where b.user_id = v_uid and (b.expires_at is null or b.expires_at > now())
        order by b.created_at desc limit 1;
        v_banned_found := found;
    end if;
    return jsonb_build_object(
        'is_admin', v_admin,
        'is_moderator', v_mod,
        'can_moderate', v_admin or v_mod,
        'delete_limit', 5,
        'deletes_used', v_used,
        'deletes_remaining', case when v_admin then null else greatest(0, 5 - v_used) end,
        'mutes_enabled', v_mutes_on,
        'bans_enabled', v_bans_on,
        'is_muted', v_muted_found,
        'muted_until', case when v_muted_found then v_muted else null end,
        'muted_indefinite', v_muted_found and v_muted is null,
        'muted_reason', case when v_muted_found then coalesce(v_mute_reason, '') else '' end,
        'muted_by_name', case when v_muted_found then coalesce(v_mute_by, '') else '' end,
        'is_banned', v_banned_found,
        'ban_reason', case when v_banned_found then coalesce(v_ban_reason, '') else '' end,
        'ban_expires_at', case when v_banned_found then v_ban_expires else null end
    );
end;
$$;
revoke all on function public.moderator_status() from public, anon;
grant execute on function public.moderator_status() to authenticated;

-- Public role lookup for chat badges and mute buttons (only exposes role/mute flags, not table access).
create or replace function public.chat_roles()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select coalesce(jsonb_object_agg(ids.user_id::text, jsonb_build_object(
        'is_admin', exists (select 1 from public.admin_users a where a.user_id = ids.user_id),
        'is_moderator', exists (select 1 from public.moderators m where m.user_id = ids.user_id),
        'is_muted', exists (select 1 from public.user_mutes mu where mu.user_id = ids.user_id and (mu.expires_at is null or mu.expires_at > now())),
        'muted_until', (select mu.expires_at from public.user_mutes mu where mu.user_id = ids.user_id and (mu.expires_at is null or mu.expires_at > now()) limit 1),
        'muted_by', (select mu.muted_by from public.user_mutes mu where mu.user_id = ids.user_id and (mu.expires_at is null or mu.expires_at > now()) limit 1)
    )), '{}'::jsonb)
    from (
        select user_id from public.admin_users
        union
        select user_id from public.moderators
        union
        select user_id from public.user_mutes where expires_at is null or expires_at > now()
    ) ids;
$$;
revoke all on function public.chat_roles() from public;
grant execute on function public.chat_roles() to anon, authenticated;

drop function if exists public.mod_mute_user(uuid, integer);
create or replace function public.mod_mute_user(p_user uuid, p_minutes integer default 30, p_reason text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_admin boolean := public.is_admin();
    v_minutes integer := p_minutes;
    v_until timestamptz := null;
    v_reason text := left(btrim(coalesce(p_reason, '')), 200);
    v_old_reason text := '';
    v_old_until timestamptz;
    v_had boolean := false;
begin
    if not public.can_moderate() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    if not coalesce((select s.mutes_enabled from public.moderation_settings s where s.id = 1), true) then
        raise exception 'Mutes are turned off by the admins.' using errcode = 'P0001';
    end if;
    if p_user is null then
        raise exception 'User not found.' using errcode = 'P0002';
    end if;
    if p_user = auth.uid() then
        raise exception 'You cannot mute yourself.' using errcode = 'P0001';
    end if;
    if not exists (select 1 from auth.users where id = p_user) then
        raise exception 'User not found.' using errcode = 'P0002';
    end if;
    if exists (select 1 from public.admin_users a where a.user_id = p_user) then
        raise exception 'Admin accounts cannot be muted.' using errcode = 'P0001';
    end if;
    if not v_admin and exists (select 1 from public.moderators m where m.user_id = p_user) then
        raise exception 'Moderators cannot mute other moderators.' using errcode = 'P0001';
    end if;
    if v_minutes is null then
        if not v_admin then
            raise exception 'Moderators can mute for 30 minutes at most.' using errcode = 'P0001';
        end if;
        v_until := null;
    else
        if not v_admin and (v_minutes < 1 or v_minutes > 30) then
            raise exception 'Moderators can mute for 30 minutes at most.' using errcode = 'P0001';
        end if;
        if v_admin and (v_minutes < 1 or v_minutes > 525600) then
            raise exception 'Mute duration must be 1 to 525600 minutes.' using errcode = 'P0001';
        end if;
        v_until := now() + make_interval(mins => v_minutes);
    end if;
    perform pg_advisory_xact_lock(hashtext('mute:' || p_user::text));
    select coalesce(m.reason, ''), m.expires_at into v_old_reason, v_old_until
    from public.user_mutes m
    where m.user_id = p_user and (m.expires_at is null or m.expires_at > now())
    limit 1;
    v_had := found;
    insert into public.user_mutes (user_id, muted_by, created_at, expires_at, reason)
    values (p_user, auth.uid(), now(), v_until, v_reason)
    on conflict (user_id) do update
        set muted_by = excluded.muted_by, created_at = now(), expires_at = excluded.expires_at, reason = excluded.reason;
    perform public.admin_log('mute_user', p_user::text, jsonb_build_object(
        'expires_at', v_until, 'minutes', v_minutes, 'indefinite', v_until is null,
        'reason', v_reason, 'updated_existing', v_had,
        'previous_expires_at', case when v_had then v_old_until else null end
    ));
    return jsonb_build_object('ok', true, 'muted_until', v_until, 'minutes', v_minutes, 'indefinite', v_until is null, 'reason', v_reason);
end;
$$;
revoke all on function public.mod_mute_user(uuid, integer, text) from public, anon;
grant execute on function public.mod_mute_user(uuid, integer, text) to authenticated;

create or replace function public.mod_unmute_user(p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_admin boolean := public.is_admin();
    v_by uuid;
    v_until timestamptz;
    v_count int := 0;
begin
    if not public.can_moderate() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    if p_user is null then
        raise exception 'User not found.' using errcode = 'P0002';
    end if;
    perform pg_advisory_xact_lock(hashtext('mute:' || p_user::text));
    select m.muted_by, m.expires_at into v_by, v_until
    from public.user_mutes m
    where m.user_id = p_user and (m.expires_at is null or m.expires_at > now())
    limit 1;
    if not found then
        delete from public.user_mutes where user_id = p_user;
        get diagnostics v_count = row_count;
        return jsonb_build_object('ok', true, 'unmuted', false);
    end if;
    if not v_admin and (v_by is null or v_by <> auth.uid()) then
        raise exception 'Only an admin or the moderator who set this mute can unmute this user.' using errcode = '42501';
    end if;
    delete from public.user_mutes where user_id = p_user;
    get diagnostics v_count = row_count;
    perform public.admin_log('unmute_user', p_user::text, jsonb_build_object(
        'removed', v_count, 'previous_expires_at', v_until, 'previous_muted_by', v_by
    ));
    return jsonb_build_object('ok', true, 'unmuted', v_count > 0);
end;
$$;
revoke all on function public.mod_unmute_user(uuid) from public, anon;
grant execute on function public.mod_unmute_user(uuid) to authenticated;

create or replace function public.mod_delete_message(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_row public.chat_messages%rowtype;
    v_admin boolean := public.is_admin();
    v_used int := 0;
begin
    if not public.can_moderate() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select * into v_row from public.chat_messages where id = p_id;
    if not found then
        return jsonb_build_object('ok', false);
    end if;
    if not v_admin then
        if v_row.user_id is not null and exists (select 1 from public.admin_users a where a.user_id = v_row.user_id) then
            raise exception 'Cannot delete messages from admin accounts.';
        end if;
        perform pg_advisory_xact_lock(hashtext('mod_delete:' || auth.uid()::text));
        select count(*) into v_used from public.admin_audit_log l
        where l.admin_id = auth.uid()
          and l.action = 'mod_delete_message'
          and l.created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
        if v_used >= 5 then
            raise exception 'Daily delete limit reached. Moderators can delete 5 messages per day.';
        end if;
    end if;
    delete from public.chat_messages where id = p_id;
    perform public.admin_log(case when v_admin then 'delete_message' else 'mod_delete_message' end,
        p_id::text, jsonb_build_object(
            'user_id', v_row.user_id, 'username', v_row.username,
            'channel', v_row.channel, 'content', left(v_row.content, 200)
        ));
    if v_admin then
        return jsonb_build_object('ok', true, 'id', p_id);
    end if;
    v_used := v_used + 1;
    return jsonb_build_object('ok', true, 'id', p_id,
        'deletes_used', v_used, 'deletes_remaining', greatest(0, 5 - v_used));
end;
$$;
revoke all on function public.mod_delete_message(bigint) from public, anon;
grant execute on function public.mod_delete_message(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- Chat reports
-- ---------------------------------------------------------------------------
create or replace function public.report_message(p_message_id bigint, p_reason text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_uid uuid := auth.uid();
    v_row public.chat_messages%rowtype;
    v_reason text := left(btrim(coalesce(p_reason, '')), 300);
    v_reporter text := '';
    v_existing bigint;
    v_id bigint;
    v_recent int := 0;
begin
    if v_uid is null then
        raise exception 'Sign in to report messages.' using errcode = '42501';
    end if;
    select * into v_row from public.chat_messages where id = p_message_id;
    if not found then
        raise exception 'Message not found.' using errcode = 'P0002';
    end if;
    if v_row.user_id is not null and v_row.user_id = v_uid then
        raise exception 'You cannot report your own message.';
    end if;
    select r.id into v_existing from public.chat_reports r
    where r.message_id = p_message_id and r.reporter_id = v_uid and r.status = 'open'
    order by r.created_at desc limit 1;
    if v_existing is not null then
        return jsonb_build_object('ok', true, 'id', v_existing, 'duplicate', true);
    end if;
    select count(*) into v_recent from public.chat_reports r
    where r.reporter_id = v_uid and r.created_at > now() - interval '1 hour';
    if v_recent >= 30 then
        raise exception 'Too many reports — try again later.';
    end if;
    select coalesce(nullif(btrim(coalesce(raw_user_meta_data->>'display_name', raw_user_meta_data->>'pseudo', '')), ''), '') into v_reporter
    from auth.users where id = v_uid;
    insert into public.chat_reports (
        message_id, message_user_id, message_username, message_content, channel,
        reporter_id, reporter_name, reason
    ) values (
        p_message_id, v_row.user_id, coalesce(v_row.username, ''), left(coalesce(v_row.content, ''), 1000), coalesce(v_row.channel, 'general'),
        v_uid, coalesce(v_reporter, ''), v_reason
    ) returning id into v_id;
    return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;
revoke all on function public.report_message(bigint, text) from public, anon;
grant execute on function public.report_message(bigint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Admin write functions
-- ---------------------------------------------------------------------------
create or replace function public.admin_update_user(p_user uuid, p_display_name text, p_pseudo text, p_avatar_url text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_name text;
    v_pseudo text;
    v_avatar text;
    v_email text;
    v_meta jsonb;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select email, coalesce(raw_user_meta_data, '{}'::jsonb) into v_email, v_meta from auth.users where id = p_user;
    if not found then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    v_name := btrim(coalesce(p_display_name, ''));
    if length(v_name) < 1 or length(v_name) > 60 then
        raise exception 'Display name must be 1 to 60 characters.';
    end if;
    v_pseudo := lower(btrim(coalesce(p_pseudo, '')));
    if v_pseudo <> '' and v_pseudo !~ '^[a-z0-9_.-]{3,24}$' then
        raise exception 'Pseudo must be 3 to 24 characters: letters, numbers, dot, dash or underscore.';
    end if;
    v_avatar := btrim(coalesce(p_avatar_url, ''));
    if length(v_avatar) > 2048 then
        raise exception 'Avatar URL is too long.';
    end if;
    if v_avatar <> '' and v_avatar !~* '^(https?://[^\s]+|data:image/[a-z0-9.+-]+[;,])' then
        raise exception 'Avatar must be an http(s) image URL or image data URL.';
    end if;
    begin
        if v_pseudo <> '' then
            insert into public.profiles (user_id, pseudo, email, display_name, avatar_url, updated_at)
            values (p_user, v_pseudo, v_email, v_name, v_avatar, now())
            on conflict (user_id) do update
                set pseudo = excluded.pseudo, display_name = excluded.display_name, avatar_url = excluded.avatar_url, updated_at = now();
        else
            insert into public.profiles (user_id, email, display_name, avatar_url, updated_at)
            values (p_user, v_email, v_name, v_avatar, now())
            on conflict (user_id) do update
                set display_name = excluded.display_name, avatar_url = excluded.avatar_url, updated_at = now();
        end if;
    exception when unique_violation then
        raise exception 'That pseudo is already taken.';
    end;
    update auth.users
        set raw_user_meta_data = v_meta
                || jsonb_build_object('display_name', v_name)
                || case when v_pseudo <> '' then jsonb_build_object('pseudo', v_pseudo) else '{}'::jsonb end
                || jsonb_build_object('avatar_url', v_avatar),
            updated_at = now()
        where id = p_user;
    update public.chat_messages set username = v_name, avatar_url = v_avatar where user_id = p_user;
    update public.user_presence set username = v_name, avatar_url = v_avatar where user_id = p_user::text;
    update public.game_room_players set username = v_name, avatar_url = v_avatar where user_id = p_user;
    perform public.admin_log('update_user', p_user::text, jsonb_build_object(
        'display_name', v_name, 'pseudo', v_pseudo,
        'avatar_changed', v_avatar is distinct from coalesce(v_meta->>'avatar_url', '')
    ));
    return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.admin_update_user(uuid, text, text, text) from public, anon;
grant execute on function public.admin_update_user(uuid, text, text, text) to authenticated;

create or replace function public.admin_set_ban(p_user uuid, p_banned boolean, p_reason text default '', p_expires_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_email text;
    v_device text;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select email, nullif(btrim(coalesce(raw_user_meta_data->>'device_id', '')), '') into v_email, v_device
    from auth.users where id = p_user;
    if not found then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    if p_user = auth.uid() then
        raise exception 'You cannot ban your own account.';
    end if;
    if exists (select 1 from public.admin_users a where a.user_id = p_user) then
        raise exception 'Admin accounts cannot be banned.';
    end if;
    perform pg_advisory_xact_lock(hashtext('ban:' || p_user::text));
    if coalesce(p_banned, false) then
        if not coalesce((select s.bans_enabled from public.moderation_settings s where s.id = 1), true) then
            raise exception 'Bans are turned off by the admins.' using errcode = 'P0001';
        end if;
        if p_expires_at is not null and p_expires_at <= now() then
            raise exception 'Ban end date must be in the future.' using errcode = 'P0001';
        end if;
        insert into public.user_bans (user_id, reason, banned_by, created_at, expires_at)
        values (p_user, left(btrim(coalesce(p_reason, '')), 200), auth.uid(), now(), p_expires_at)
        on conflict (user_id) do update
            set reason = excluded.reason, banned_by = excluded.banned_by, created_at = now(), expires_at = excluded.expires_at;
        if v_device is not null and v_device ~ '^[A-Za-z0-9_-]{16,64}$' then
            insert into public.user_devices (user_id, device_id, last_seen)
            values (p_user, v_device, now())
            on conflict (user_id, device_id) do update set last_seen = now();
        end if;
        perform public.admin_log('ban_user', p_user::text, jsonb_build_object(
            'email', v_email, 'reason', left(btrim(coalesce(p_reason, '')), 200), 'expires_at', p_expires_at
        ));
    else
        delete from public.user_bans where user_id = p_user;
        perform public.admin_log('unban_user', p_user::text, jsonb_build_object('email', v_email));
    end if;
    return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.admin_set_ban(uuid, boolean, text, timestamptz) from public, anon;
grant execute on function public.admin_set_ban(uuid, boolean, text, timestamptz) to authenticated;

create or replace function public.admin_set_moderation_settings(p_mutes_enabled boolean, p_bans_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_old public.moderation_settings%rowtype;
    v_mutes boolean := coalesce(p_mutes_enabled, true);
    v_bans boolean := coalesce(p_bans_enabled, true);
    v_cleared_mutes bigint := 0;
    v_cleared_bans bigint := 0;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    perform pg_advisory_xact_lock(hashtext('moderation_settings'));
    insert into public.moderation_settings (id) values (1) on conflict (id) do nothing;
    select * into v_old from public.moderation_settings where id = 1 for update;
    if not v_mutes then
        delete from public.user_mutes;
        get diagnostics v_cleared_mutes = row_count;
    end if;
    if not v_bans then
        delete from public.user_bans;
        get diagnostics v_cleared_bans = row_count;
    end if;
    update public.moderation_settings
    set mutes_enabled = v_mutes, bans_enabled = v_bans, updated_by = auth.uid(), updated_at = now()
    where id = 1;
    perform public.admin_log('update_moderation_settings', 'settings', jsonb_build_object(
        'mutes_enabled', v_mutes, 'bans_enabled', v_bans,
        'mutes_was_enabled', v_old.mutes_enabled, 'bans_was_enabled', v_old.bans_enabled,
        'cleared_mutes', v_cleared_mutes, 'cleared_bans', v_cleared_bans
    ));
    return jsonb_build_object('ok', true, 'mutes_enabled', v_mutes, 'bans_enabled', v_bans,
        'cleared_mutes', v_cleared_mutes, 'cleared_bans', v_cleared_bans);
end;
$$;
revoke all on function public.admin_set_moderation_settings(boolean, boolean) from public, anon;
grant execute on function public.admin_set_moderation_settings(boolean, boolean) to authenticated;

create or replace function public.admin_delete_message(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_row public.chat_messages%rowtype;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    delete from public.chat_messages where id = p_id returning * into v_row;
    if not found then
        return jsonb_build_object('ok', false);
    end if;
    perform public.admin_log('delete_message', p_id::text, jsonb_build_object(
        'user_id', v_row.user_id, 'username', v_row.username, 'channel', v_row.channel, 'content', left(v_row.content, 200)
    ));
    return jsonb_build_object('ok', true, 'id', p_id);
end;
$$;
revoke all on function public.admin_delete_message(bigint) from public, anon;
grant execute on function public.admin_delete_message(bigint) to authenticated;

create or replace function public.admin_resolve_report(p_id bigint, p_action text default 'dismiss')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_report public.chat_reports%rowtype;
    v_msg public.chat_messages%rowtype;
    v_action text := lower(btrim(coalesce(p_action, 'dismiss')));
    v_deleted boolean := false;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select * into v_report from public.chat_reports where id = p_id for update;
    if not found then
        raise exception 'Report not found' using errcode = 'P0002';
    end if;
    if v_report.status <> 'open' then
        return jsonb_build_object('ok', true, 'status', v_report.status, 'already_resolved', true);
    end if;
    if v_action = 'delete' then
        if v_report.message_id is not null then
            delete from public.chat_messages where id = v_report.message_id returning * into v_msg;
            v_deleted := found;
            if v_deleted then
                perform public.admin_log('delete_message', v_report.message_id::text, jsonb_build_object(
                    'user_id', v_msg.user_id, 'username', v_msg.username, 'channel', v_msg.channel,
                    'content', left(v_msg.content, 200), 'report_id', p_id
                ));
            end if;
            update public.chat_reports
            set status = 'deleted', reviewed_by = auth.uid(), reviewed_at = now()
            where status = 'open' and (id = p_id or (message_id = v_report.message_id and v_report.message_id is not null));
        else
            update public.chat_reports set status = 'deleted', reviewed_by = auth.uid(), reviewed_at = now() where id = p_id;
        end if;
        perform public.admin_log('resolve_report', p_id::text, jsonb_build_object('action', 'delete_message', 'message_id', v_report.message_id, 'deleted_message', v_deleted));
        return jsonb_build_object('ok', true, 'status', 'deleted', 'deleted_message', v_deleted);
    elsif v_action in ('dismiss', 'dismissed') then
        update public.chat_reports set status = 'dismissed', reviewed_by = auth.uid(), reviewed_at = now() where id = p_id;
        perform public.admin_log('resolve_report', p_id::text, jsonb_build_object('action', 'dismiss', 'message_id', v_report.message_id));
        return jsonb_build_object('ok', true, 'status', 'dismissed');
    end if;
    raise exception 'Unknown report action.';
end;
$$;
revoke all on function public.admin_resolve_report(bigint, text) from public, anon;
grant execute on function public.admin_resolve_report(bigint, text) to authenticated;

create or replace function public.admin_update_message(p_id bigint, p_content text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_old text;
    v_new text;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    v_new := btrim(coalesce(p_content, ''));
    if length(v_new) < 1 or length(v_new) > 1000 then
        raise exception 'Message must be 1 to 1000 characters.';
    end if;
    select content into v_old from public.chat_messages where id = p_id;
    if not found then
        raise exception 'Message not found' using errcode = 'P0002';
    end if;
    update public.chat_messages set content = v_new where id = p_id;
    perform public.admin_log('edit_message', p_id::text, jsonb_build_object('old', left(v_old, 200), 'new', left(v_new, 200)));
    return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.admin_update_message(bigint, text) from public, anon;
grant execute on function public.admin_update_message(bigint, text) to authenticated;

create or replace function public.admin_delete_messages(
    p_ids bigint[] default null,
    p_user uuid default null,
    p_channel text default null,
    p_search text default null,
    p_before timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_count bigint;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    if p_ids is null and p_user is null and p_channel is null and p_search is null and p_before is null then
        raise exception 'At least one filter is required.';
    end if;
    delete from public.chat_messages m
    where (p_ids is null or m.id = any(p_ids))
        and (p_user is null or m.user_id = p_user)
        and (p_channel is null or m.channel = p_channel)
        and (p_search is null or m.content ilike '%' || p_search || '%')
        and (p_before is null or m.created_at < p_before);
    get diagnostics v_count = row_count;
    perform public.admin_log('delete_messages', coalesce(p_user::text, p_channel, 'filter'), jsonb_build_object(
        'count', v_count, 'ids', p_ids, 'channel', p_channel, 'search', p_search, 'before', p_before
    ));
    return jsonb_build_object('ok', true, 'deleted', v_count);
end;
$$;
revoke all on function public.admin_delete_messages(bigint[], uuid, text, text, timestamptz) from public, anon;
grant execute on function public.admin_delete_messages(bigint[], uuid, text, text, timestamptz) to authenticated;

create or replace function public.admin_clear_presence(p_user text default null, p_only_stale boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_count bigint;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    delete from public.user_presence pr
    where (
        p_only_stale
        and pr.last_ping < now() - interval '60 seconds'
        and (p_user is null or pr.user_id = p_user)
    ) or (
        not p_only_stale
        and (p_user is null or pr.user_id = p_user)
    );
    get diagnostics v_count = row_count;
    perform public.admin_log(CASE WHEN p_only_stale THEN 'clear_stale_presence' ELSE 'clear_presence' END,
        coalesce(p_user, 'all'), jsonb_build_object('count', v_count));
    return jsonb_build_object('ok', true, 'deleted', v_count);
end;
$$;
revoke all on function public.admin_clear_presence(text, boolean) from public, anon;
grant execute on function public.admin_clear_presence(text, boolean) to authenticated;

create or replace function public.admin_delete_room(p_room uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_count int;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    delete from public.game_rooms where id = p_room;
    get diagnostics v_count = row_count;
    if v_count = 0 then
        return jsonb_build_object('ok', false);
    end if;
    perform public.admin_log('delete_room', p_room::text, '{}'::jsonb);
    return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.admin_delete_room(uuid) from public, anon;
grant execute on function public.admin_delete_room(uuid) to authenticated;

create or replace function public.admin_delete_file(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_row public.file_storage%rowtype;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    delete from public.file_storage where id = p_id returning * into v_row;
    if not found then
        return jsonb_build_object('ok', false);
    end if;
    perform public.admin_log('delete_file', p_id::text, jsonb_build_object(
        'user_id', v_row.user_id, 'name', v_row.name, 'size', v_row.size, 'path', v_row.storage_path
    ));
    return jsonb_build_object('ok', true, 'storage_path', v_row.storage_path);
end;
$$;
revoke all on function public.admin_delete_file(bigint) from public, anon;
grant execute on function public.admin_delete_file(bigint) to authenticated;

create or replace function public.admin_delete_user(p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_email text;
    v_msgs bigint;
    v_files bigint;
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    if p_user = auth.uid() then
        raise exception 'You cannot delete your own account here.';
    end if;
    if exists (select 1 from public.admin_users a where a.user_id = p_user) then
        raise exception 'Admin accounts cannot be deleted from the panel.';
    end if;
    select email into v_email from auth.users where id = p_user;
    if not found then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    select count(*) into v_msgs from public.chat_messages where user_id = p_user;
    select count(*) into v_files from public.file_storage where user_id = p_user;
    delete from public.chat_messages where user_id = p_user;
    delete from public.user_presence where user_id = p_user::text;
    delete from public.game_actions where user_id = p_user;
    delete from public.game_room_players where user_id = p_user;
    delete from public.game_rooms where host_user_id = p_user;
    delete from public.file_storage where user_id = p_user;
    delete from public.achievements where user_id = p_user;
    delete from public.user_bans where user_id = p_user;
    delete from public.moderators where user_id = p_user;
    delete from public.user_mutes where user_id = p_user;
    delete from public.chat_reports where reporter_id = p_user or message_user_id = p_user;
    delete from public.profiles where user_id = p_user;
    -- The panel removes storage objects through the Storage API before calling this function.
    delete from auth.users where id = p_user;
    perform public.admin_log('delete_user', p_user::text, jsonb_build_object(
        'email', v_email, 'messages', v_msgs, 'files', v_files
    ));
    return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.admin_delete_user(uuid) from public, anon;
grant execute on function public.admin_delete_user(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Seed the owner account (only this account has admin access)
-- ---------------------------------------------------------------------------
delete from public.admin_users
where user_id = 'cfddd919-77b8-4c2b-8971-491945afc59e';
insert into public.admin_users (user_id, label) values
    ('66d8339e-b16b-43e8-bd08-6a06315f0b91', 'noodletag')
on conflict (user_id) do update set label = excluded.label;

-- ---------------------------------------------------------------------------
-- Game saves: per-account cloud saves for browser games
-- ---------------------------------------------------------------------------
create table if not exists public.game_saves (
    user_id uuid not null references auth.users(id) on delete cascade,
    game_key text not null,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (user_id, game_key)
);
create index if not exists idx_game_saves_user_updated on public.game_saves (user_id, updated_at desc);

alter table public.game_saves enable row level security;
revoke all on table public.game_saves from anon, authenticated;
grant select, insert, update, delete on table public.game_saves to authenticated;

drop policy if exists "Users read own game saves" on public.game_saves;
create policy "Users read own game saves" on public.game_saves
    for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "Users insert own game saves" on public.game_saves;
create policy "Users insert own game saves" on public.game_saves
    for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "Users update own game saves" on public.game_saves;
create policy "Users update own game saves" on public.game_saves
    for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "Users delete own game saves" on public.game_saves;
create policy "Users delete own game saves" on public.game_saves
    for delete to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "Admins manage game saves" on public.game_saves;
create policy "Admins manage game saves" on public.game_saves
    for all to authenticated using (public.is_admin()) with check (public.is_admin());

create or replace function public.game_saves_touch()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists prevent_banned_game_save_trigger on public.game_saves;
create trigger prevent_banned_game_save_trigger before insert or update on public.game_saves
    for each row execute function public.prevent_banned_user();

drop trigger if exists game_saves_touch_trigger on public.game_saves;
create trigger game_saves_touch_trigger before insert or update on public.game_saves
    for each row execute function public.game_saves_touch();
