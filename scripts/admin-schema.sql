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

create table if not exists public.user_bans (
    user_id uuid primary key references auth.users(id) on delete cascade,
    reason text not null default '',
    banned_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz null
);

create table if not exists public.admin_audit_log (
    id bigint generated always as identity primary key,
    admin_id uuid references auth.users(id) on delete set null,
    action text not null,
    target text,
    details jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);
create index if not exists idx_admin_audit_created on public.admin_audit_log (created_at desc);

alter table public.admin_users enable row level security;
alter table public.user_bans enable row level security;
alter table public.admin_audit_log enable row level security;

-- admin_users has no client policies at all: only security definer functions touch it.
revoke all on table public.admin_users from anon, authenticated;
-- Bans and audit log are read-only for authenticated users and only visible to admins via RLS.
revoke all on table public.user_bans from anon;
revoke insert, update, delete, truncate on table public.user_bans from authenticated;
grant select on table public.user_bans to authenticated;
revoke all on table public.admin_audit_log from anon;
revoke insert, update, delete, truncate on table public.admin_audit_log from authenticated;
grant select on table public.admin_audit_log to authenticated;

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

create or replace function public.is_banned(p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1 from public.user_bans b
        where b.user_id = p_user and (b.expires_at is null or b.expires_at > now())
    );
$$;
revoke all on function public.is_banned(uuid) from public;
grant execute on function public.is_banned(uuid) to anon, authenticated;

create or replace function public.admin_log(p_action text, p_target text, p_details jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if not public.is_admin() then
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

-- ---------------------------------------------------------------------------
-- Row level security policies for admins
-- ---------------------------------------------------------------------------
drop policy if exists "Admins read bans" on public.user_bans;
create policy "Admins read bans" on public.user_bans
    for select to authenticated using (public.is_admin());

drop policy if exists "Admins read audit log" on public.admin_audit_log;
create policy "Admins read audit log" on public.admin_audit_log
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

create or replace function public.admin_list_users(p_search text default '', p_limit int default 100, p_offset int default 0)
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
        where v_search = ''
            or coalesce(u.email, '') ilike '%' || v_search || '%'
            or coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') ilike '%' || v_search || '%'
            or coalesce(p.display_name, u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', '') ilike '%' || v_search || '%'
            or u.id::text ilike '%' || v_search || '%'
    )
    select count(*) into v_total from filtered;

    with filtered as (
        select u.id, u.email, u.created_at, u.last_sign_in_at, u.raw_user_meta_data,
            coalesce(nullif(p.display_name, ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', split_part(coalesce(u.email, ''), '@', 1)) as display_name,
            coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') as pseudo,
            coalesce(u.raw_user_meta_data->>'avatar_url', '') as avatar_url
        from auth.users u
        left join public.profiles p on p.user_id = u.id
        where v_search = ''
            or coalesce(u.email, '') ilike '%' || v_search || '%'
            or coalesce(p.pseudo, u.raw_user_meta_data->>'pseudo', '') ilike '%' || v_search || '%'
            or coalesce(p.display_name, u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name', '') ilike '%' || v_search || '%'
            or u.id::text ilike '%' || v_search || '%'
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
            exists (select 1 from public.user_presence pr where pr.user_id = f.id::text and pr.last_ping > now() - interval '60 seconds') as online,
            coalesce((select pr.activity from public.user_presence pr where pr.user_id = f.id::text order by pr.last_ping desc limit 1), '') as activity,
            (select pr.last_ping from public.user_presence pr where pr.user_id = f.id::text order by pr.last_ping desc limit 1) as last_ping,
            exists (select 1 from public.admin_users au where au.user_id = f.id) as is_admin,
            row_number() over (order by f.last_sign_in_at desc nulls last, f.created_at desc) as rn
        from filtered f
        order by f.last_sign_in_at desc nulls last, f.created_at desc
        limit v_limit offset v_offset
    ) t;
    return jsonb_build_object('total', v_total, 'users', v_users);
end;
$$;
revoke all on function public.admin_list_users(text, int, int) from public, anon;
grant execute on function public.admin_list_users(text, int, int) to authenticated;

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
            exists (select 1 from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now())) as banned,
            coalesce((select bn.reason from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1), '') as ban_reason,
            (select bn.expires_at from public.user_bans bn where bn.user_id = u.id and (bn.expires_at is null or bn.expires_at > now()) order by bn.created_at desc limit 1) as ban_expires_at,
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
            insert into public.profiles (user_id, pseudo, email, display_name, updated_at)
            values (p_user, v_pseudo, v_email, v_name, now())
            on conflict (user_id) do update
                set pseudo = excluded.pseudo, display_name = excluded.display_name, updated_at = now();
        else
            insert into public.profiles (user_id, email, display_name, updated_at)
            values (p_user, v_email, v_name, now())
            on conflict (user_id) do update
                set display_name = excluded.display_name, updated_at = now();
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
begin
    if not public.is_admin() then
        raise exception 'Forbidden' using errcode = '42501';
    end if;
    select email into v_email from auth.users where id = p_user;
    if not found then
        raise exception 'User not found' using errcode = 'P0002';
    end if;
    if p_user = auth.uid() then
        raise exception 'You cannot ban your own account.';
    end if;
    if exists (select 1 from public.admin_users a where a.user_id = p_user) then
        raise exception 'Admin accounts cannot be banned.';
    end if;
    if coalesce(p_banned, false) then
        insert into public.user_bans (user_id, reason, banned_by, created_at, expires_at)
        values (p_user, btrim(coalesce(p_reason, '')), auth.uid(), now(), p_expires_at)
        on conflict (user_id) do update
            set reason = excluded.reason, banned_by = excluded.banned_by, created_at = now(), expires_at = excluded.expires_at;
        perform public.admin_log('ban_user', p_user::text, jsonb_build_object(
            'email', v_email, 'reason', btrim(coalesce(p_reason, '')), 'expires_at', p_expires_at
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
-- Seed the owner accounts (only these two accounts have admin access)
-- ---------------------------------------------------------------------------
insert into public.admin_users (user_id, label) values
    ('cfddd919-77b8-4c2b-8971-491945afc59e', 'noodle::alt'),
    ('66d8339e-b16b-43e8-bd08-6a06315f0b91', 'noodletag')
on conflict (user_id) do update set label = excluded.label;
