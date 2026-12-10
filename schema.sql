-- Hide & Seek multiplayer backend for Supabase
-- Run this whole file in Supabase Dashboard > SQL Editor > New query.
-- All private game/player tables deny direct client access. Clients use the
-- SECURITY DEFINER RPC functions below, which only return role-allowed locations.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.hs_games (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique,
  host_user_id uuid not null,
  status text not null default 'lobby' check (status in ('lobby','running','paused','ended')),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  ends_at timestamptz,
  paused_at timestamptz,
  duration_minutes integer not null default 240 check (duration_minutes between 15 and 720),
  seeker_count integer not null default 1 check (seeker_count between 1 and 20),
  visibility_interval_minutes integer not null default 10 check (visibility_interval_minutes between 2 and 60),
  visibility_window_seconds integer not null default 30 check (visibility_window_seconds between 10 and 120),
  boundary jsonb,
  updated_at timestamptz not null default now()
);

-- Timed, server-authoritative border shrink (20 minutes by default).
alter table public.hs_games add column if not exists shrink_started_at timestamptz;
alter table public.hs_games add column if not exists shrink_duration_seconds integer not null default 1200;
alter table public.hs_games add column if not exists shrink_start_boundary jsonb;
alter table public.hs_games add column if not exists shrink_final_scale double precision;

create table if not exists public.hs_players (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.hs_games(id) on delete cascade,
  user_id uuid not null,
  display_name text not null check (char_length(display_name) between 2 and 20),
  role text not null default 'hider' check (role in ('hider','seeker')),
  selected_seeker boolean not null default false,
  is_host boolean not null default false,
  joined_at timestamptz not null default now(),
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  last_seen_at timestamptz,
  outside_since timestamptz,
  unique (game_id, user_id)
);

-- Safe migration for projects that already created hs_players before seeker selection.
alter table public.hs_players add column if not exists selected_seeker boolean not null default false;

create index if not exists hs_players_game_idx on public.hs_players(game_id);
create index if not exists hs_players_user_idx on public.hs_players(user_id);

alter table public.hs_games enable row level security;
alter table public.hs_players enable row level security;

-- Do not allow direct reads/writes. The functions below are the only client API.
grant usage on schema public to authenticated;
revoke all on table public.hs_games from anon, authenticated;
revoke all on table public.hs_players from anon, authenticated;

-- A small helper used only by the trusted RPC functions.
create or replace function public.hs_point_in_polygon(
  p_lat double precision,
  p_lng double precision,
  p_polygon jsonb
) returns boolean
language plpgsql immutable
set search_path = public, pg_temp
as $$
declare
  n integer;
  i integer;
  j integer;
  xi double precision;
  yi double precision;
  xj double precision;
  yj double precision;
  inside_flag boolean := false;
begin
  if p_polygon is null or jsonb_typeof(p_polygon) <> 'array' then
    return true;
  end if;
  n := jsonb_array_length(p_polygon);
  if n < 4 then return true; end if;

  for i in 0..(n - 1) loop
    j := case when i = 0 then n - 1 else i - 1 end;
    yi := (p_polygon -> i ->> 0)::double precision;
    xi := (p_polygon -> i ->> 1)::double precision;
    yj := (p_polygon -> j ->> 0)::double precision;
    xj := (p_polygon -> j ->> 1)::double precision;

    if ((yi > p_lat) <> (yj > p_lat)) then
      if p_lng < ((xj - xi) * (p_lat - yi) / nullif((yj - yi), 0) + xi) then
        inside_flag := not inside_flag;
      end if;
    end if;
  end loop;
  return inside_flag;
end;
$$;
revoke all on function public.hs_point_in_polygon(double precision,double precision,jsonb) from public, anon, authenticated;

-- Create a private room and make the creator its host.
create or replace function public.hs_create_game(
  p_display_name text,
  p_seeker_count integer default 1,
  p_duration_minutes integer default 240,
  p_visibility_interval_minutes integer default 10,
  p_visibility_window_seconds integer default 30
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_game_id uuid;
  v_code text;
  v_name text := btrim(p_display_name);
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  if v_name is null or char_length(v_name) < 2 or char_length(v_name) > 20 then
    raise exception 'Name must be 2–20 characters.';
  end if;
  if p_seeker_count < 1 or p_seeker_count > 20 then raise exception 'Choose 1–20 seekers.'; end if;
  if p_duration_minutes < 15 or p_duration_minutes > 720 then raise exception 'Game duration must be 15 minutes to 12 hours.'; end if;
  if p_visibility_interval_minutes < 2 or p_visibility_interval_minutes > 60 then raise exception 'Visibility interval must be 2–60 minutes.'; end if;
  if p_visibility_window_seconds < 10 or p_visibility_window_seconds > 120 then raise exception 'Visibility window must be 10–120 seconds.'; end if;

  v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
  insert into public.hs_games(room_code, host_user_id, duration_minutes, seeker_count,
      visibility_interval_minutes, visibility_window_seconds)
    values (v_code, v_uid, p_duration_minutes, p_seeker_count,
      p_visibility_interval_minutes, p_visibility_window_seconds)
    returning id into v_game_id;

  insert into public.hs_players(game_id, user_id, display_name, role, is_host)
    values (v_game_id, v_uid, v_name, 'hider', true);

  return jsonb_build_object('game_id', v_game_id, 'room_code', v_code);
end;
$$;

-- Join is only allowed while a game is in its lobby.
create or replace function public.hs_join_game(
  p_room_code text,
  p_display_name text
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_game public.hs_games%rowtype;
  v_name text := btrim(p_display_name);
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  if v_name is null or char_length(v_name) < 2 or char_length(v_name) > 20 then
    raise exception 'Name must be 2–20 characters.';
  end if;
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code));
  if not found then raise exception 'Room not found. Check the code.'; end if;

  if exists(select 1 from public.hs_players where game_id = v_game.id and user_id = v_uid) then
    return jsonb_build_object('game_id', v_game.id, 'room_code', v_game.room_code);
  end if;
  if v_game.status <> 'lobby' then raise exception 'This game has already started.'; end if;

  insert into public.hs_players(game_id, user_id, display_name, role, is_host)
    values (v_game.id, v_uid, v_name, 'hider', false);
  return jsonb_build_object('game_id', v_game.id, 'room_code', v_game.room_code);
end;
$$;

-- Only the host can choose the exact players who will be seekers in the lobby.
create or replace function public.hs_set_seekers(
  p_room_code text,
  p_seeker_user_ids uuid[]
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_game public.hs_games%rowtype;
  v_selected_count integer;
  v_valid_count integer;
  v_player_count integer;
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  select * into v_game from public.hs_games
    where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> v_uid then raise exception 'Only the host can choose seekers.'; end if;
  if v_game.status <> 'lobby' then raise exception 'Seekers can only be chosen in the lobby.'; end if;
  if p_seeker_user_ids is null then raise exception 'Choose the required number of seekers.'; end if;

  v_selected_count := cardinality(p_seeker_user_ids);
  if array_position(p_seeker_user_ids, null::uuid) is not null then
    raise exception 'Invalid seeker selection.';
  end if;
  if (select count(distinct chosen.user_id) from unnest(p_seeker_user_ids) as chosen(user_id)) <> v_selected_count then
    raise exception 'A player cannot be selected more than once.';
  end if;
  if v_selected_count <> v_game.seeker_count then
    raise exception 'Select exactly % seeker(s).', v_game.seeker_count;
  end if;

  select count(*) into v_player_count from public.hs_players where game_id = v_game.id;
  if v_selected_count >= v_player_count then
    raise exception 'You need at least one hider.';
  end if;
  select count(*) into v_valid_count from public.hs_players
    where game_id = v_game.id and user_id = any(p_seeker_user_ids);
  if v_valid_count <> v_selected_count then
    raise exception 'One or more selected players are no longer in this room.';
  end if;

  update public.hs_players
    set selected_seeker = (user_id = any(p_seeker_user_ids))
    where game_id = v_game.id;
  return jsonb_build_object('ok', true, 'selected_count', v_selected_count);
end;
$$;

-- Host starts the game using the exact seeker selection saved above.
create or replace function public.hs_start_game(p_room_code text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_game public.hs_games%rowtype;
  v_count integer;
begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> v_uid then raise exception 'Only the host can start the game.'; end if;
  if v_game.status <> 'lobby' then raise exception 'The game is not in the lobby.'; end if;
  select count(*) into v_count from public.hs_players where game_id = v_game.id;
  if v_count < 2 then raise exception 'At least 2 players are needed.'; end if;
  if v_game.seeker_count >= v_count then raise exception 'You need at least one hider. Lower the seeker count.'; end if;

  if (select count(*) from public.hs_players
      where game_id = v_game.id and selected_seeker) <> v_game.seeker_count then
    raise exception 'The host must select exactly % seeker(s) before starting.', v_game.seeker_count;
  end if;

  update public.hs_players
    set role = case when selected_seeker then 'seeker' else 'hider' end,
        latitude = null, longitude = null, accuracy_m = null, last_seen_at = null, outside_since = null
    where game_id = v_game.id;

  update public.hs_games
    set status = 'running', started_at = now(), ends_at = now() + make_interval(mins => duration_minutes),
        paused_at = null, updated_at = now()
    where id = v_game.id;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.hs_save_boundary(p_room_code text, p_polygon jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.hs_games%rowtype;
  v_uid uuid := auth.uid();
  v_point jsonb;
  v_lat double precision;
  v_lng double precision;
begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> v_uid then raise exception 'Only the host can draw the boundary.'; end if;
  if v_game.shrink_started_at is not null then raise exception 'The boundary cannot be edited after shrinking has started.'; end if;
  if v_game.status not in ('lobby','paused') then raise exception 'Pause the game before changing its boundary.'; end if;
  if jsonb_typeof(p_polygon) <> 'array' or jsonb_array_length(p_polygon) < 4 or jsonb_array_length(p_polygon) > 100 then
    raise exception 'Draw a boundary with at least 3 corners.';
  end if;
  for v_point in select value from jsonb_array_elements(p_polygon) loop
    if jsonb_typeof(v_point) <> 'array' or jsonb_array_length(v_point) <> 2 then
      raise exception 'Invalid boundary coordinates.';
    end if;
    v_lat := (v_point ->> 0)::double precision;
    v_lng := (v_point ->> 1)::double precision;
    if v_lat < -90 or v_lat > 90 or v_lng < -180 or v_lng > 180 then
      raise exception 'Boundary coordinates are out of range.';
    end if;
  end loop;
  update public.hs_games set boundary = p_polygon, updated_at = now() where id = v_game.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Scale a polygon inward around its centroid. The exact same calculation is used
-- by the map and by server-side GPS checks, so the visible border is authoritative.
create or replace function public.hs_scale_polygon(p_polygon jsonb, p_scale double precision)
returns jsonb language sql immutable set search_path = public, pg_temp as $$
  with points as (
    select ordinality, (value ->> 0)::double precision as lat,
           (value ->> 1)::double precision as lng
    from jsonb_array_elements(p_polygon) with ordinality
  ), center as (
    select avg(lat) as lat, avg(lng) as lng from points
  )
  select coalesce(jsonb_agg(jsonb_build_array(
    c.lat + (p.lat - c.lat) * p_scale,
    c.lng + (p.lng - c.lng) * p_scale
  ) order by p.ordinality), '[]'::jsonb)
  from points p cross join center c;
$$;

create or replace function public.hs_effective_boundary(p_game_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_game public.hs_games%rowtype;
  v_progress double precision := 0;
  v_scale double precision := 1;
  v_clock timestamptz;
begin
  select * into v_game from public.hs_games where id = p_game_id;
  if not found or v_game.boundary is null then return null; end if;
  if v_game.shrink_started_at is null or v_game.shrink_start_boundary is null or v_game.shrink_final_scale is null then
    return v_game.boundary;
  end if;
  v_clock := case when v_game.status = 'paused' and v_game.paused_at is not null then v_game.paused_at else now() end;
  v_progress := least(1, greatest(0,
    extract(epoch from (v_clock - v_game.shrink_started_at)) / greatest(1, v_game.shrink_duration_seconds)));
  v_scale := 1 - (1 - v_game.shrink_final_scale) * v_progress;
  return public.hs_scale_polygon(v_game.shrink_start_boundary, v_scale);
end;
$$;


-- Save only the caller's own GPS point. An inaccurate GPS fix cannot trigger an out-of-area warning.
create or replace function public.hs_update_location(
  p_room_code text,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy_m double precision
) returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.hs_games%rowtype;
  v_uid uuid := auth.uid();
  v_player public.hs_players%rowtype;
  v_outside boolean := false;
  v_seconds_left integer := 30;
  v_gps_reliable boolean := false;
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  if p_latitude is null or p_longitude is null or p_latitude < -90 or p_latitude > 90 or p_longitude < -180 or p_longitude > 180 then
    raise exception 'Invalid GPS coordinates.';
  end if;
  if p_accuracy_m is null or p_accuracy_m < 0 or p_accuracy_m > 1000 then
    raise exception 'GPS accuracy is not available yet.';
  end if;
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code));
  if not found then raise exception 'Room not found.'; end if;
  if v_game.status <> 'running' then return jsonb_build_object('running', false); end if;
  select * into v_player from public.hs_players where game_id = v_game.id and user_id = v_uid for update;
  if not found then raise exception 'You are not in this game.'; end if;

  v_gps_reliable := p_accuracy_m <= 60;
  if v_game.boundary is not null and v_gps_reliable then
    v_outside := not public.hs_point_in_polygon(p_latitude, p_longitude, public.hs_effective_boundary(v_game.id));
  else
    v_outside := v_player.outside_since is not null;
  end if;

  update public.hs_players
    set latitude = p_latitude,
        longitude = p_longitude,
        accuracy_m = p_accuracy_m,
        last_seen_at = now(),
        outside_since = case
          when v_game.boundary is null then null
          when not v_gps_reliable then outside_since
          when v_outside then coalesce(outside_since, now())
          else null
        end
    where id = v_player.id
    returning * into v_player;

  if v_player.outside_since is not null then
    v_seconds_left := greatest(0, 30 - floor(extract(epoch from (now() - v_player.outside_since)))::integer);
    v_outside := true;
  else
    v_outside := false;
  end if;
  return jsonb_build_object('running', true, 'outside', v_outside, 'seconds_left', v_seconds_left,
    'gps_accuracy_m', p_accuracy_m, 'boundary_monitoring', v_game.boundary is not null and v_gps_reliable);
end;
$$;

-- Return only names/roles for the roster and only the location points the caller's role may see.
create or replace function public.hs_get_game_state(p_room_code text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.hs_games%rowtype;
  v_me public.hs_players%rowtype;
  v_uid uuid := auth.uid();
  v_roster jsonb;
  v_visible jsonb;
  v_alerts jsonb := '[]'::jsonb;
  v_remaining integer;
  v_elapsed numeric;
  v_interval_seconds integer;
  v_pulse boolean := false;
  v_final_hour boolean := false;
  v_next_pulse integer := 0;
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code));
  if not found then raise exception 'Room not found.'; end if;

  select * into v_me from public.hs_players where game_id = v_game.id and user_id = v_uid;
  if not found then raise exception 'You are not in this game.'; end if;

  if v_game.status = 'running' and v_game.ends_at <= now() then
    update public.hs_games set status = 'ended', updated_at = now() where id = v_game.id;
    v_game.status := 'ended';
  end if;

  if v_game.status = 'running' and v_game.ends_at is not null then
    v_remaining := greatest(0, floor(extract(epoch from (v_game.ends_at - now())))::integer);
    v_final_hour := v_remaining <= 3600;
    v_interval_seconds := v_game.visibility_interval_minutes * 60;
    v_elapsed := greatest(0, extract(epoch from (now() - v_game.started_at)));
    if v_elapsed >= v_interval_seconds then
      v_pulse := mod(v_elapsed::bigint, v_interval_seconds) < v_game.visibility_window_seconds;
    end if;
    v_next_pulse := greatest(0, v_interval_seconds - mod(v_elapsed::bigint, v_interval_seconds)::integer);

    select coalesce(jsonb_agg(jsonb_build_object(
        'user_id', p.user_id, 'name', p.display_name, 'role', p.role,
        'latitude', p.latitude, 'longitude', p.longitude,
        'accuracy_m', p.accuracy_m, 'last_seen_at', p.last_seen_at
      ) order by p.display_name), '[]'::jsonb)
      into v_visible
      from public.hs_players p
      where p.game_id = v_game.id
        and p.user_id <> v_uid
        and p.latitude is not null and p.longitude is not null
        and p.last_seen_at > now() - interval '90 seconds'
        and (
          (v_me.role = 'seeker' and p.role = 'hider')
          or
          (v_me.role = 'hider' and not v_final_hour and p.role = 'hider')
          or
          (v_me.role = 'hider' and not v_final_hour and v_pulse and p.role = 'seeker')
        );
  else
    v_remaining := null;
    v_visible := '[]'::jsonb;
  end if;

  if v_game.status = 'paused' and v_game.ends_at is not null and v_game.paused_at is not null then
    v_remaining := greatest(0, floor(extract(epoch from (v_game.ends_at - v_game.paused_at)))::integer);
  elsif v_game.status = 'ended' then
    v_remaining := 0;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', p.user_id,
      'name', p.display_name,
      'role', case
        when p.user_id = v_uid then p.role
        when v_game.status = 'lobby' then 'pending'
        when v_final_hour then 'unknown'
        when v_me.role = 'seeker' and p.role = 'hider' then 'hider'
        when v_me.role = 'hider' and p.role = 'hider' then 'hider'
        when v_me.role = 'hider' and p.role = 'seeker' and v_pulse then 'seeker'
        else 'unknown'
      end,
      'is_host', p.is_host,
      'selected_for_seeker', case when v_game.status = 'lobby' then p.selected_seeker else false end,
      'online', p.last_seen_at > now() - interval '90 seconds'
    ) order by p.joined_at), '[]'::jsonb)
    into v_roster
    from public.hs_players p where p.game_id = v_game.id;


  if v_me.is_host then
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', p.user_id, 'name', p.display_name,
      'seconds_outside', greatest(0, floor(extract(epoch from (now() - p.outside_since)))::integer),
      'overdue', p.outside_since <= now() - interval '30 seconds'
    ) order by p.display_name), '[]'::jsonb)
      into v_alerts
      from public.hs_players p
      where p.game_id = v_game.id and p.outside_since is not null;
  end if;

  return jsonb_build_object(
    'game', jsonb_build_object(
      'room_code', v_game.room_code, 'status', v_game.status,
      'duration_minutes', v_game.duration_minutes, 'seeker_count', v_game.seeker_count,
      'visibility_interval_minutes', v_game.visibility_interval_minutes,
      'visibility_window_seconds', v_game.visibility_window_seconds,
      'boundary', public.hs_effective_boundary(v_game.id), 'started_at', v_game.started_at,
      'shrink_started_at', v_game.shrink_started_at,
      'shrink_duration_seconds', v_game.shrink_duration_seconds,
      'shrink_start_boundary', v_game.shrink_start_boundary,
      'shrink_final_scale', v_game.shrink_final_scale,
      'shrink_progress', case when v_game.shrink_started_at is null then 0 else least(1, greatest(0, extract(epoch from ((case when v_game.status = 'paused' and v_game.paused_at is not null then v_game.paused_at else now() end) - v_game.shrink_started_at)) / greatest(1, v_game.shrink_duration_seconds))) end,
      'paused_at', v_game.paused_at,
      'ends_at', v_game.ends_at, 'remaining_seconds', v_remaining,
      'final_hour', v_final_hour, 'seekers_visible_now', v_pulse,
      'seconds_until_visibility', v_next_pulse
    ),
    'me', jsonb_build_object(
      'user_id', v_me.user_id, 'name', v_me.display_name,
      'role', v_me.role, 'is_host', v_me.is_host,
      'outside_since', v_me.outside_since
    ),
    'roster', v_roster,
    'visible_players', coalesce(v_visible, '[]'::jsonb),
    'host_alerts', coalesce(v_alerts, '[]'::jsonb)
  );
end;
$$;

create or replace function public.hs_pause_game(p_room_code text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.hs_games%rowtype; begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> auth.uid() then raise exception 'Only the host can pause.'; end if;
  if v_game.status <> 'running' then raise exception 'The game is not running.'; end if;
  update public.hs_games set status='paused', paused_at=now(), updated_at=now() where id=v_game.id;
  return jsonb_build_object('ok',true);
end; $$;

create or replace function public.hs_resume_game(p_room_code text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.hs_games%rowtype; v_pause interval; begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> auth.uid() then raise exception 'Only the host can resume.'; end if;
  if v_game.status <> 'paused' or v_game.paused_at is null then raise exception 'The game is not paused.'; end if;
  v_pause := now() - v_game.paused_at;
  update public.hs_games set status='running', ends_at=ends_at+v_pause,
    started_at=started_at+v_pause,
    shrink_started_at=case when shrink_started_at is null then null else shrink_started_at+v_pause end,
    paused_at=null, updated_at=now() where id=v_game.id;
  return jsonb_build_object('ok',true);
end; $$;

create or replace function public.hs_end_game(p_room_code text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.hs_games%rowtype; begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> auth.uid() then raise exception 'Only the host can end the game.'; end if;
  update public.hs_games set status='ended', updated_at=now() where id=v_game.id;
  return jsonb_build_object('ok',true);
end; $$;

create or replace function public.hs_kick_player(p_room_code text, p_target_user_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.hs_games%rowtype; begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code));
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> auth.uid() then raise exception 'Only the host can remove players.'; end if;
  if p_target_user_id = auth.uid() then raise exception 'You cannot remove yourself.'; end if;
  delete from public.hs_players where game_id=v_game.id and user_id=p_target_user_id;
  return jsonb_build_object('ok',true);
end; $$;



create or replace function public.hs_leave_game(p_room_code text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_game public.hs_games%rowtype;
  v_uid uuid := auth.uid();
  v_next_host uuid;
begin
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then return jsonb_build_object('ok', true); end if;
  delete from public.hs_players where game_id = v_game.id and user_id = v_uid;
  if v_game.host_user_id = v_uid then
    select user_id into v_next_host from public.hs_players
      where game_id = v_game.id order by joined_at limit 1;
    if v_next_host is null then
      delete from public.hs_games where id = v_game.id;
    else
      update public.hs_games set host_user_id = v_next_host, updated_at = now() where id = v_game.id;
      update public.hs_players set is_host = (user_id = v_next_host) where game_id = v_game.id;
    end if;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.hs_start_boundary_shrink(p_room_code text, p_final_scale double precision)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.hs_games%rowtype;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  if p_final_scale is null or p_final_scale < 0.20 or p_final_scale > 0.80 then
    raise exception 'Choose a final border size between 20 percent and 80 percent.';
  end if;
  select * into v_game from public.hs_games where room_code = upper(btrim(p_room_code)) for update;
  if not found then raise exception 'Room not found.'; end if;
  if v_game.host_user_id <> auth.uid() then raise exception 'Only the host can start the border shrink.'; end if;
  if v_game.status <> 'running' then raise exception 'The game must be running to shrink the border.'; end if;
  if v_game.boundary is null then raise exception 'Draw a play-area boundary first.'; end if;
  if v_game.shrink_started_at is not null then raise exception 'The border shrink has already started.'; end if;
  update public.hs_games set
    shrink_started_at = now(), shrink_duration_seconds = 1200,
    shrink_start_boundary = v_game.boundary, shrink_final_scale = p_final_scale,
    updated_at = now()
  where id = v_game.id;
  return jsonb_build_object('ok', true, 'started_at', now(), 'duration_seconds', 1200, 'final_scale', p_final_scale);
end;
$$;

revoke all on function public.hs_scale_polygon(jsonb,double precision) from public, anon, authenticated;
revoke all on function public.hs_effective_boundary(uuid) from public, anon, authenticated;

-- Grant only the intended callable API to authenticated (including anonymous-authenticated) players.
revoke all on function public.hs_create_game(text,integer,integer,integer,integer) from public, anon;
revoke all on function public.hs_join_game(text,text) from public, anon;
revoke all on function public.hs_set_seekers(text,uuid[]) from public, anon;
revoke all on function public.hs_start_game(text) from public, anon;
revoke all on function public.hs_save_boundary(text,jsonb) from public, anon;
revoke all on function public.hs_start_boundary_shrink(text,double precision) from public, anon;
revoke all on function public.hs_update_location(text,double precision,double precision,double precision) from public, anon;
revoke all on function public.hs_get_game_state(text) from public, anon;
revoke all on function public.hs_pause_game(text) from public, anon;
revoke all on function public.hs_resume_game(text) from public, anon;
revoke all on function public.hs_end_game(text) from public, anon;
revoke all on function public.hs_kick_player(text,uuid) from public, anon;
revoke all on function public.hs_leave_game(text) from public, anon;

grant execute on function public.hs_create_game(text,integer,integer,integer,integer) to authenticated;
grant execute on function public.hs_join_game(text,text) to authenticated;
grant execute on function public.hs_set_seekers(text,uuid[]) to authenticated;
grant execute on function public.hs_start_game(text) to authenticated;
grant execute on function public.hs_save_boundary(text,jsonb) to authenticated;
grant execute on function public.hs_start_boundary_shrink(text,double precision) to authenticated;
grant execute on function public.hs_update_location(text,double precision,double precision,double precision) to authenticated;
grant execute on function public.hs_get_game_state(text) to authenticated;
grant execute on function public.hs_pause_game(text) to authenticated;
grant execute on function public.hs_resume_game(text) to authenticated;
grant execute on function public.hs_end_game(text) to authenticated;
grant execute on function public.hs_kick_player(text,uuid) to authenticated;
grant execute on function public.hs_leave_game(text) to authenticated;
