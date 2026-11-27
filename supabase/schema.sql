-- Wiki schema — the single authoritative definition. Re-runnable: run the whole
-- file in the Supabase SQL editor whenever it changes.
--
-- THIS FILE IS THE ONLY PLACE THE ACCESS MODEL LIVES. Do not apply access SQL
-- from anywhere else: an older copy of this file re-created is_private-only read
-- policies over the access model and silently exposed every hidden page.
--
-- ---------------------------------------------------------------------------
-- Access model
-- ---------------------------------------------------------------------------
-- Every project, folder and page carries one access level:
--
--   public  — anyone may see and read it.
--   locked  — anyone may see that it exists; the body is withheld until the
--             password is entered (server-side, via unlock_page).
--   hidden  — off the public wiki, but every admin sees it. The normal way to
--             keep working notes out of a visitor's way.
--   private — only its owner, the emails granted on it, and the wiki owner.
--             Another admin does not see it at all.
--
-- Access INHERITS DOWN and the most restrictive level wins: a page inside a
-- hidden folder is hidden even if the page itself says public. Nothing is
-- stamped onto descendant rows — wiki_effective_access() walks the hierarchy —
-- so moving a page between folders can never leave a stale permission behind.
--
-- Grants (access_grants) are per email and also inherit down: an email granted
-- on a project or folder can see everything beneath it.
--
-- ---------------------------------------------------------------------------
-- Who is who
-- ---------------------------------------------------------------------------
--   visitor  — anonymous, or signed in but not listed anywhere. Sees public and
--              locked items only.
--   admin    — listed in wiki_admins. May WRITE anything they can SEE. Being an
--              admin grants no visibility over another admin's hidden work.
--   owner    — listed in wiki_owners. Sees everything.
--
-- HIDDEN keeps something off the public wiki; PRIVATE keeps it from colleagues
-- too. Hidden is the everyday setting — working notes an admin should still be
-- able to find and edit. Private is per owner: every row records the email that
-- created it, and a private item is visible to that owner, the emails granted
-- on it, and the wiki owner. To any other admin it does not exist.
--
-- Neither is a secrecy boundary: the wiki owner reads everything here, and
-- anyone with database access reads everything regardless. Nothing genuinely
-- confidential belongs in a wiki page.
--
-- Being signed in is NOT authority, and neither is being an admin. Admin is a
-- writing right; visibility is decided by ownership and grants.
--
-- WRITE POLICIES ARE PER COMMAND, NEVER `for all`. A `for all` policy also
-- applies to SELECT and, since permissive policies are OR-ed, an admin would
-- read every row straight through the write policy — defeating all of the above.
--
-- Every policy below calls a SECURITY DEFINER function, which runs as the table
-- owner and therefore does not re-enter RLS — that is what stops a policy on
-- `pages` from recursing when it reads `pages`. Never enable FORCE ROW LEVEL
-- SECURITY on these tables; it would break that.

create table if not exists projects (
  slug        text primary key,
  title       text not null default '',
  lede        text not null default '',
  is_private  boolean not null default false,
  sort_order  int not null default 0,
  updated_at  timestamptz not null default now()
);

create table if not exists folders (
  id           uuid primary key default gen_random_uuid(),
  project_slug text not null references projects(slug) on delete cascade,
  rel          text not null,
  is_private   boolean not null default false,
  sort_order   int not null default 0,
  unique (project_slug, rel)
);

create table if not exists pages (
  id           uuid primary key default gen_random_uuid(),
  project_slug text not null references projects(slug) on delete cascade,
  rel          text not null,
  title        text not null default '',
  header       text not null default '',
  eyebrow      text not null default '',
  lede         text not null default '',
  tags         text[] not null default '{}',
  blocks       jsonb not null default '[]',
  is_private   boolean not null default false,
  sort_order   int not null default 0,
  updated_at   timestamptz not null default now(),
  unique (project_slug, rel)
);

-- Added after initial launch; `if not exists` keeps re-runs safe on a live table.
alter table pages add column if not exists header text not null default '';

create index if not exists pages_project_idx on pages (project_slug);
create index if not exists folders_project_idx on folders (project_slug);

-- Access lives on every scope. `is_private` is kept only so image uploads can
-- pick the right storage bucket; it is derived from access by a trigger below
-- and is NOT used for permission checks any more.
alter table projects add column if not exists access text not null default 'public';
alter table folders  add column if not exists access text not null default 'public';
alter table pages    add column if not exists access text not null default 'public';

/*
 * An earlier revision made `access` an enum (access_level). `add column if not
 * exists` above then does nothing, and the column keeps a type that rejects any
 * level added later — "invalid input value for enum access_level".
 *
 * Convert it to text. Everything here compares access as text anyway, and a
 * plain text column means a new level is a change to this file rather than a
 * migration of a type. The default has to go first: Postgres will not cast an
 * existing default across types on its own.
 */

-- Everything attached to the column comes off first: a view holding it blocks
-- the type change outright, and a check constraint would have to be rebuilt
-- mid-conversion. Both are recreated below.
drop view if exists pages_public cascade;
alter table projects drop constraint if exists projects_access_ck;
alter table folders  drop constraint if exists folders_access_ck;
alter table pages    drop constraint if exists pages_access_ck;

do $$
declare tbl text;
begin
  foreach tbl in array array['projects', 'folders', 'pages'] loop
    if exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = tbl
         and column_name = 'access' and data_type = 'USER-DEFINED'
    ) then
      execute format('alter table %I alter column access drop default', tbl);
      execute format('alter table %I alter column access type text using access::text', tbl);
      execute format('alter table %I alter column access set default ''public''', tbl);
      execute format('alter table %I alter column access set not null', tbl);
      raise notice '%.access converted from enum to text', tbl;
    end if;
  end loop;
end $$;

-- Nothing references the old type once the columns are text; if something still
-- does, leave it alone rather than failing the run.
do $$ begin
  drop type if exists access_level;
exception when others then
  raise notice 'access_level type kept (%)', sqlerrm;
end $$;

-- Rebuilt every run (dropped just above), never "add if missing": an earlier run
-- created these with a shorter list of levels, and a plain "add constraint"
-- would leave that stale version in place — rejecting a level this file allows.
alter table projects add constraint projects_access_ck
  check (access::text in ('public','locked','hidden','private'));
alter table folders add constraint folders_access_ck
  check (access::text in ('public','locked','hidden','private'));
alter table pages add constraint pages_access_ck
  check (access::text in ('public','locked','hidden','private'));

-- Who may WRITE. An account not named here is a visitor, even when signed in.
-- Add the users you create in the Supabase Auth dashboard (signup stays off).
-- Being listed here does NOT reveal another admin's hidden work.
create table if not exists wiki_admins (email text primary key);
insert into wiki_admins (email) values ('hetland.th@gmail.com') on conflict do nothing;

-- Who owns the wiki: sees everything, hidden or not. This is a convenience for
-- whoever runs the place — they can read the database directly anyway — not a
-- security boundary anyone else should rely on.
create table if not exists wiki_owners (email text primary key);
insert into wiki_owners (email) values ('hetland.th@gmail.com') on conflict do nothing;

-- Who created a row. Set from the JWT by a trigger, never by the client, so it
-- cannot be forged; it decides who a `hidden` item stays visible to.
alter table projects add column if not exists owner_email text;
alter table folders  add column if not exists owner_email text;
alter table pages    add column if not exists owner_email text;

-- Everything that predates ownership belongs to the wiki owner.
update projects set owner_email = 'hetland.th@gmail.com' where owner_email is null;
update folders  set owner_email = 'hetland.th@gmail.com' where owner_email is null;
update pages    set owner_email = 'hetland.th@gmail.com' where owner_email is null;

-- Byline: who last saved a page, and when it first appeared. owner_email is the
-- creator, so "created by" needs no column of its own.
alter table pages add column if not exists updated_by text;
alter table pages add column if not exists created_at timestamptz;
update pages set created_at = coalesce(updated_at, now()) where created_at is null;
alter table pages alter column created_at set default now();

-- Bylines are credited from the account's own Display Name in Authentication →
-- Users; see wiki_display_name() below. The wiki keeps no copy of it, so there
-- is no names table here to drift out of date.

-- An earlier revision of this schema keyed grants by auth user id, which cannot
-- carry a per-email allow-list. Rebuild the table on email, resolving each id
-- through auth.users; the original rows are kept in access_grants_legacy so
-- nothing is destroyed by a schema run.
do $$ begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'access_grants' and column_name = 'user_id'
  ) then
    execute 'create table if not exists access_grants_legacy as select * from access_grants';
    execute 'drop table access_grants cascade';
  end if;
end $$;

-- Per-email access to a hidden project, folder or page. `key` is the project
-- slug, or "slug/rel" for a folder or page. A grant covers everything beneath.
create table if not exists access_grants (
  scope text not null check (scope in ('project','folder','page')),
  key   text not null,
  email text not null,
  primary key (scope, key, email)
);

do $$ begin
  if to_regclass('public.access_grants_legacy') is not null then
    execute $mig$
      insert into access_grants (scope, key, email)
      select l.scope, l.key, lower(u.email)
        from access_grants_legacy l
        join auth.users u on u.id = l.user_id
      on conflict do nothing
    $mig$;
  end if;
exception when others then
  raise notice 'legacy grants not migrated (%). Re-add them in the interface.', sqlerrm;
end $$;

-- The backup copy holds the same grant data, so it must not be readable either.
-- RLS with no policy means no client can read a row of it.
do $$ begin
  if to_regclass('public.access_grants_legacy') is not null then
    execute 'alter table access_grants_legacy enable row level security';
  end if;
end $$;

-- Password hashes for locked scopes. Never selectable by a client: the only way
-- in is unlock_page, which compares server-side.
create extension if not exists pgcrypto;
create table if not exists access_passwords (
  scope text not null check (scope in ('project','folder','page')),
  key   text not null,
  hash  text not null,
  primary key (scope, key)
);

-- Passwords set before this file existed lived in access_locks. Move them over
-- so nothing has to be re-entered; if the old table's shape doesn't match, the
-- passwords simply need setting again.
do $$ begin
  if to_regclass('public.access_locks') is not null then
    execute $mig$
      insert into access_passwords (scope, key, hash)
      select scope, key, hash from access_locks
      on conflict (scope, key) do nothing
    $mig$;
  end if;
exception when others then
  raise notice 'access_locks not migrated (%). Re-set any lock passwords.', sqlerrm;
end $$;

-- Superseded by wiki_effective_access / wiki_granted below. pages_public was
-- already dropped above (for the type conversion), so nothing depends on these.
drop function if exists page_effective_access(text, text);
drop function if exists has_grant(text, text);

alter table projects         enable row level security;
alter table folders          enable row level security;
alter table pages            enable row level security;
alter table wiki_admins      enable row level security;
alter table wiki_owners      enable row level security;
alter table access_grants    enable row level security;
alter table access_passwords enable row level security;

-- No policies on the three tables above: with RLS on and no policy, a client can
-- read nothing. They are reached only through the SECURITY DEFINER functions.

/* -------------------------------------------------------------------------- */
/* Access functions                                                           */
/* -------------------------------------------------------------------------- */

-- The signed-in user's email, lowercased; '' when anonymous.
create or replace function wiki_email() returns text
language sql stable as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

-- Writing right. The wiki owner is implicitly an admin.
create or replace function wiki_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_email() <> '' and (
    exists (select 1 from wiki_admins a where lower(a.email) = wiki_email())
    or exists (select 1 from wiki_owners o where lower(o.email) = wiki_email())
  );
$$;

create or replace function wiki_is_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_email() <> '' and exists (
    select 1 from wiki_owners o where lower(o.email) = wiki_email()
  );
$$;

create or replace function wiki_owns(p_owner text) returns boolean
language sql stable as $$
  select wiki_email() <> '' and lower(coalesce(p_owner, '')) = wiki_email();
$$;

/*
 * How to credit an email in a byline: the account's Display Name from the Auth
 * dashboard, then the older metadata keys other providers use, then the part of
 * the address before the @ so a byline never comes out blank.
 *
 * SECURITY DEFINER because auth.users is not readable by a client — which is
 * the point: the name comes back, the address never does.
 */
create or replace function wiki_display_name(p_email text) returns text
language sql stable security definer set search_path = public, auth as $$
  select coalesce(
    nullif((
      select coalesce(
        u.raw_user_meta_data ->> 'display_name',
        u.raw_user_meta_data ->> 'full_name',
        u.raw_user_meta_data ->> 'name'
      )
      from auth.users u where lower(u.email) = lower(p_email)
      limit 1
    ), ''),
    nullif(split_part(coalesce(p_email, ''), '@', 1), ''),
    ''
  );
$$;

/*
 * Every level that governs an item — its project, every folder above it, every
 * page above it, and the item itself — with the level and who owns it.
 *
 * One walk, used by both the "how restricted is this" question and the "may I
 * see it" one, so the two can never disagree.
 */
create or replace function wiki_access_chain(p_slug text, p_rel text)
returns table (lvl text, owner_mail text)
language sql stable security definer set search_path = public as $$
  -- ::text throughout. The columns are text by the time this runs, but the cast
  -- costs nothing and keeps the union valid if a database somewhere still has
  -- the old enum column that the conversion above could not rewrite.
  select coalesce(pr.access::text, 'public'), pr.owner_email
    from projects pr
   where lower(pr.slug) = lower(p_slug)
  union all
  -- The folder itself and every folder above it.
  select coalesce(f.access::text, 'public'), f.owner_email
    from folders f
   where lower(f.project_slug) = lower(p_slug)
     and (lower(p_rel) = lower(f.rel) or lower(p_rel) like lower(f.rel) || '/%')
  union all
  -- The page itself, and any page it is nested under (a page may hold pages).
  select coalesce(pg.access::text, 'public'), pg.owner_email
    from pages pg
   where lower(pg.project_slug) = lower(p_slug)
     and (lower(pg.rel) = lower(p_rel) or lower(p_rel) like lower(pg.rel) || '/%');
$$;

-- The access level in force for a project ("" rel), folder or page: the most
-- restrictive anywhere in its chain. Ownership plays no part here — this is how
-- restricted the item IS, not who may see it.
create or replace function wiki_effective_access(p_slug text, p_rel text) returns text
language sql stable security definer set search_path = public as $$
  select case
    when bool_or(lvl = 'private') then 'private'
    when bool_or(lvl = 'hidden') then 'hidden'
    when bool_or(lvl = 'locked') then 'locked'
    else 'public'
  end
  from wiki_access_chain(p_slug, p_rel);
$$;

-- True when the viewer's email is granted on this item or anything above it.
create or replace function wiki_granted(p_slug text, p_rel text) returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_email() <> '' and exists (
    select 1 from access_grants g
     where lower(g.email) = wiki_email()
       and (
         (g.scope = 'project' and lower(g.key) = lower(p_slug))
         or (
           g.scope in ('folder','page')
           and p_rel <> ''
           and (
             lower(g.key) = lower(p_slug || '/' || p_rel)
             or lower(p_slug || '/' || p_rel) like lower(g.key) || '/%'
           )
         )
       )
  );
$$;

/*
 * The one visibility test.
 *
 * Locked items stay visible (only their body is withheld), so a row is hidden
 * from someone only when its chain holds a level they fail:
 *
 *   hidden  — passed by any admin. Off the public wiki, open to the team.
 *   private — passed only by the person who owns that level. Being an admin is
 *             not enough: user1's private draft is not user2's business.
 *
 * A grant anywhere covering the item clears the whole chain, which is what
 * makes "share one page out of a private folder" work, and lets a read-only
 * account be let into a hidden one. The wiki owner is above all of it.
 */
create or replace function wiki_can_see(p_slug text, p_rel text) returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_is_owner()
      or wiki_granted(p_slug, p_rel)
      or not exists (
        select 1 from wiki_access_chain(p_slug, p_rel) c
         where (c.lvl = 'private' and not wiki_owns(c.owner_mail))
            or (c.lvl = 'hidden' and not wiki_is_admin())
      );
$$;

/*
 * Stamps the creator onto a new row, and keeps is_private in step with the
 * access hierarchy (is_private only decides which storage bucket an image goes
 * to — it is not a permission check).
 *
 * Ownership is taken from the JWT, never from the client, and never changes
 * once set: coalesce prefers the existing owner, so an update cannot quietly
 * reassign a row and a backfilled null can still be filled in.
 */
create or replace function wiki_stamp_row() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.owner_email := coalesce(old.owner_email, new.owner_email, nullif(wiki_email(), ''));
  -- The row's own new level is OR-ed in: this runs BEFORE the write, so the
  -- hierarchy lookup would otherwise still see the level being replaced.
  new.is_private := new.access::text <> 'public'
    or wiki_effective_access(new.project_slug, new.rel) <> 'public';
  if tg_table_name = 'pages' then
    new.created_at := coalesce(old.created_at, new.created_at, now());
    new.updated_by := coalesce(nullif(wiki_email(), ''), old.updated_by);
  end if;
  return new;
end;
$$;

-- Projects are keyed by slug alone, so they get their own stamp without the
-- project_slug/rel lookup.
create or replace function wiki_stamp_project() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.owner_email := coalesce(old.owner_email, new.owner_email, nullif(wiki_email(), ''));
  new.is_private := new.access::text <> 'public';
  return new;
end;
$$;

drop trigger if exists pages_sync_is_private on pages;
drop trigger if exists folders_sync_is_private on folders;
drop trigger if exists pages_stamp on pages;
create trigger pages_stamp before insert or update on pages
  for each row execute function wiki_stamp_row();
drop trigger if exists folders_stamp on folders;
create trigger folders_stamp before insert or update on folders
  for each row execute function wiki_stamp_row();
drop trigger if exists projects_stamp on projects;
create trigger projects_stamp before insert or update on projects
  for each row execute function wiki_stamp_project();
drop function if exists wiki_sync_is_private();

/* -------------------------------------------------------------------------- */
/* Policies                                                                   */
/* -------------------------------------------------------------------------- */
-- `drop ... if exists` before each create keeps this file re-runnable on a live
-- database: without it, re-running aborts with "policy already exists".
drop policy if exists projects_read on projects;
create policy projects_read on projects for select using (wiki_can_see(slug, ''));
drop policy if exists folders_read on folders;
create policy folders_read on folders for select using (wiki_can_see(project_slug, rel));
drop policy if exists pages_read on pages;
create policy pages_read on pages for select using (wiki_can_see(project_slug, rel));

-- Writes: admins only, and PER COMMAND. `for all` would also apply to SELECT,
-- and because permissive policies are OR-ed that would hand every admin a read
-- of every hidden row — the exact thing the read policy is there to prevent.
--
-- An admin may change anything they can see; a row they cannot see is a row
-- they cannot touch, so ownership needs no separate rule for writing.
drop policy if exists projects_write on projects;
drop policy if exists projects_insert on projects;
create policy projects_insert on projects for insert with check (wiki_is_admin());
drop policy if exists projects_update on projects;
create policy projects_update on projects for update
  using (wiki_is_admin() and wiki_can_see(slug, '')) with check (wiki_is_admin());
drop policy if exists projects_delete on projects;
create policy projects_delete on projects for delete
  using (wiki_is_admin() and wiki_can_see(slug, ''));

drop policy if exists folders_write on folders;
drop policy if exists folders_insert on folders;
create policy folders_insert on folders for insert with check (wiki_is_admin());
drop policy if exists folders_update on folders;
create policy folders_update on folders for update
  using (wiki_is_admin() and wiki_can_see(project_slug, rel)) with check (wiki_is_admin());
drop policy if exists folders_delete on folders;
create policy folders_delete on folders for delete
  using (wiki_is_admin() and wiki_can_see(project_slug, rel));

drop policy if exists pages_write on pages;
drop policy if exists pages_insert on pages;
create policy pages_insert on pages for insert with check (wiki_is_admin());
drop policy if exists pages_update on pages;
create policy pages_update on pages for update
  using (wiki_is_admin() and wiki_can_see(project_slug, rel)) with check (wiki_is_admin());
drop policy if exists pages_delete on pages;
create policy pages_delete on pages for delete
  using (wiki_is_admin() and wiki_can_see(project_slug, rel));

/* -------------------------------------------------------------------------- */
/* pages_public — what a client actually reads                                */
/* -------------------------------------------------------------------------- */
-- security_invoker: the view is filtered by the pages policy above, so hidden
-- pages never reach it. On top of that it blanks the body of a locked page, so
-- a locked page's content is not merely un-rendered — it is never sent.
drop view if exists pages_public cascade;
create view pages_public with (security_invoker = on) as
select
  p.project_slug,
  p.rel,
  p.title,
  p.eyebrow,
  p.tags,
  p.sort_order,
  p.updated_at,
  p.created_at,
  -- Bylines are resolved to names here so no email is ever sent to a client.
  wiki_display_name(p.owner_email) as created_by,
  wiki_display_name(coalesce(p.updated_by, p.owner_email)) as updated_by,
  e.level as access,
  -- The level set ON THIS PAGE, next to the inherited one, so the index can say
  -- whether a page is restricted in its own right or by the folder holding it.
  coalesce(p.access::text, 'public') as own_access,
  (e.level = 'locked' and not wiki_is_admin()) as is_locked,
  case when e.level = 'locked' and not wiki_is_admin() then '' else p.header end as header,
  case when e.level = 'locked' and not wiki_is_admin() then '' else p.lede end as lede,
  case when e.level = 'locked' and not wiki_is_admin() then '[]'::jsonb else p.blocks end as blocks
from pages p
cross join lateral (select wiki_effective_access(p.project_slug, p.rel) as level) e;

grant select on pages_public to anon, authenticated;

/* -------------------------------------------------------------------------- */
/* Access RPCs — the only way in or out of the grant and password tables       */
/* -------------------------------------------------------------------------- */

-- Can the caller see the thing a scope/key pair names? The key is free text, so
-- without this an admin could name another admin's hidden page and grant
-- themselves into it.
create or replace function wiki_key_visible(p_scope text, p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when p_scope = 'project' then wiki_can_see(p_key, '')
    else wiki_can_see(split_part(p_key, '/', 1), substr(p_key, strpos(p_key, '/') + 1))
  end;
$$;

-- Unlocks a locked page and returns the withheld body. The password may be the
-- page's own, or one set on a folder above it, or the project's.
drop function if exists unlock_page(text, text, text);
create function unlock_page(p_slug text, p_rel text, p_password text)
returns table (header text, lede text, blocks jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  -- A hidden page stays hidden: a password is not a way around an allow-list.
  if not wiki_can_see(p_slug, p_rel) then
    raise exception 'wrong password' using errcode = '28000';
  end if;

  if not exists (
    select 1 from access_passwords ap
     where ap.hash = crypt(p_password, ap.hash)
       and (
         (ap.scope = 'project' and lower(ap.key) = lower(p_slug))
         or (
           ap.scope in ('folder','page')
           and (
             lower(ap.key) = lower(p_slug || '/' || p_rel)
             or lower(p_slug || '/' || p_rel) like lower(ap.key) || '/%'
           )
         )
       )
  ) then
    raise exception 'wrong password' using errcode = '28000';
  end if;

  return query
    select p.header, p.lede, p.blocks
      from pages p
     where lower(p.project_slug) = lower(p_slug)
       and lower(p.rel) = lower(p_rel);
end;
$$;

drop function if exists set_access_password(text, text, text);
create function set_access_password(p_scope text, p_key text, p_password text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (wiki_is_admin() and wiki_key_visible(p_scope, p_key)) then
    raise exception 'not allowed';
  end if;
  if coalesce(p_password, '') = '' then
    delete from access_passwords where scope = p_scope and lower(key) = lower(p_key);
    return;
  end if;
  insert into access_passwords (scope, key, hash)
  values (p_scope, p_key, crypt(p_password, gen_salt('bf')))
  on conflict (scope, key) do update set hash = excluded.hash;
end;
$$;

drop function if exists list_grants(text, text);
create function list_grants(p_scope text, p_key text)
returns setof text
language plpgsql stable security definer set search_path = public as $$
begin
  if not (wiki_is_admin() and wiki_key_visible(p_scope, p_key)) then
    raise exception 'not allowed';
  end if;
  return query
    select g.email from access_grants g
     where g.scope = p_scope and lower(g.key) = lower(p_key)
     order by g.email;
end;
$$;

drop function if exists grant_access(text, text, text);
create function grant_access(p_scope text, p_key text, p_email text)
returns void
language plpgsql security definer set search_path = public, auth as $$
begin
  if not (wiki_is_admin() and wiki_key_visible(p_scope, p_key)) then
    raise exception 'not allowed';
  end if;
  -- Granting an address that can never sign in is a silent no-op otherwise.
  if not exists (select 1 from auth.users u where lower(u.email) = lower(p_email)) then
    raise exception 'no such user';
  end if;
  insert into access_grants (scope, key, email)
  values (p_scope, p_key, lower(p_email))
  on conflict do nothing;
end;
$$;

drop function if exists revoke_access(text, text, text);
create function revoke_access(p_scope text, p_key text, p_email text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (wiki_is_admin() and wiki_key_visible(p_scope, p_key)) then
    raise exception 'not allowed';
  end if;
  delete from access_grants
   where scope = p_scope and lower(key) = lower(p_key) and lower(email) = lower(p_email);
end;
$$;

/* -------------------------------------------------------------------------- */
/* Page history                                                                */
/* -------------------------------------------------------------------------- */
/*
 * A snapshot per save. `pages` only ever holds the current text, so without
 * this there is nothing to compare and "what did they change" cannot be
 * answered at all — not even approximately.
 *
 * The snapshot is taken AFTER the write, so the newest revision always matches
 * the live page and a diff is simply one revision against the one before it.
 * History therefore starts the day this runs; everything older is a single
 * "created" point.
 */
create table if not exists page_revisions (
  id           bigserial primary key,
  project_slug text not null,
  rel          text not null,
  title        text not null default '',
  header       text not null default '',
  lede         text not null default '',
  blocks       jsonb not null default '[]',
  edited_by    text,
  edited_at    timestamptz not null default now()
);

create index if not exists page_revisions_page_idx
  on page_revisions (project_slug, rel, edited_at desc);
create index if not exists page_revisions_author_idx
  on page_revisions (lower(edited_by), edited_at desc);

alter table page_revisions enable row level security;

-- Readable exactly as far as the page is: history must not become a way to read
-- a hidden page's text.
drop policy if exists page_revisions_read on page_revisions;
create policy page_revisions_read on page_revisions for select
  using (wiki_can_see(project_slug, rel));

-- Written only by the trigger below, which runs as its owner. No client writes.
create or replace function wiki_record_revision() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- A move renames the page; its history has to follow it, or the past would
  -- belong to a path that no longer exists.
  if tg_op = 'UPDATE' and (old.rel <> new.rel or old.project_slug <> new.project_slug) then
    update page_revisions
       set project_slug = new.project_slug, rel = new.rel
     where project_slug = old.project_slug and rel = old.rel;
  end if;

  -- Only content changes are worth a revision; reordering the index is not.
  if tg_op = 'UPDATE'
     and old.title = new.title and old.header = new.header
     and old.lede = new.lede and old.blocks = new.blocks then
    return null;
  end if;
  insert into page_revisions (project_slug, rel, title, header, lede, blocks, edited_by, edited_at)
  values (new.project_slug, new.rel, new.title, new.header, new.lede, new.blocks,
          coalesce(new.updated_by, new.owner_email), coalesce(new.updated_at, now()));
  return null;
end;
$$;

drop trigger if exists pages_record_revision on pages;
create trigger pages_record_revision after insert or update on pages
  for each row execute function wiki_record_revision();

-- Seed one revision per existing page so today's text has a starting point to
-- diff against, instead of the first edit appearing as if it wrote everything.
insert into page_revisions (project_slug, rel, title, header, lede, blocks, edited_by, edited_at)
select p.project_slug, p.rel, p.title, p.header, p.lede, p.blocks, p.owner_email, coalesce(p.created_at, now())
  from pages p
 where not exists (
   select 1 from page_revisions r
    where r.project_slug = p.project_slug and r.rel = p.rel
 );

/* -------------------------------------------------------------------------- */
/* User administration — owner only                                            */
/* -------------------------------------------------------------------------- */
-- Accounts are created in the Supabase Auth dashboard; there is no signup form,
-- so nothing here creates a user. These only read the roster and move rights
-- around, and every one of them refuses anybody but the wiki owner.
--
-- auth.users is readable here because the function runs as its owner. Nothing
-- grants a CLIENT access to that schema: the dashboard's advice to grant
-- `authenticated` rights on auth.users would publish every account's address.

-- Lets the client find out whether to offer the user-management screen at all.
create or replace function wiki_am_i_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_is_owner();
$$;

-- Lets the client hide the editing controls from an account that may only read.
-- The policies refuse the write either way; this just stops offering it.
create or replace function wiki_am_i_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select wiki_is_admin();
$$;

drop function if exists wiki_list_users();
create function wiki_list_users()
returns table (
  email          text,
  display_name   text,
  created_at     timestamptz,
  last_sign_in_at timestamptz,
  is_admin       boolean,
  is_owner       boolean
)
language plpgsql stable security definer set search_path = public, auth as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  return query
    select
      lower(u.email),
      wiki_display_name(u.email),
      u.created_at,
      u.last_sign_in_at,
      exists (select 1 from wiki_admins a where lower(a.email) = lower(u.email)),
      exists (select 1 from wiki_owners o where lower(o.email) = lower(u.email))
    from auth.users u
   where u.email is not null
   order by lower(u.email);
end;
$$;

-- Grants write access, or takes it away. An owner keeps it either way — the
-- roster should never be able to lock out the person who runs the wiki.
drop function if exists wiki_set_admin(text, boolean);
create function wiki_set_admin(p_email text, p_admin boolean)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  if p_admin then
    insert into wiki_admins (email) values (lower(p_email)) on conflict do nothing;
  else
    delete from wiki_admins where lower(email) = lower(p_email);
  end if;
end;
$$;

-- Every grant handed out, so the owner can see and undo them in one place
-- instead of opening each item's popover.
drop function if exists wiki_list_all_grants();
create function wiki_list_all_grants()
returns table (scope text, key text, email text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  return query
    select g.scope, g.key, g.email from access_grants g order by g.email, g.scope, g.key;
end;
$$;

/*
 * Deletes an account outright, with everything the wiki holds about it.
 *
 * Pages they wrote are NOT deleted — that would take the wiki's content with
 * the person. Those rows keep their owner_email, so a hidden page of theirs
 * stays hidden and their byline falls back to the name in the address.
 */
drop function if exists wiki_delete_user(text);
create function wiki_delete_user(p_email text)
returns void
language plpgsql security definer set search_path = public, auth as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  if exists (select 1 from wiki_owners o where lower(o.email) = lower(p_email)) then
    raise exception 'cannot delete the wiki owner';
  end if;
  delete from access_grants where lower(email) = lower(p_email);
  delete from wiki_admins  where lower(email) = lower(p_email);
  delete from auth.users   where lower(email) = lower(p_email);
end;
$$;

-- A revision as one block of text, so a diff is a plain line comparison rather
-- than a structural walk of the blocks array.
create or replace function wiki_revision_text(p_title text, p_header text, p_lede text, p_blocks jsonb)
returns text
language sql immutable as $$
  select concat_ws(
    E'\n',
    nullif(p_title, ''),
    nullif(p_header, ''),
    nullif(p_lede, ''),
    (
      select string_agg(b.value ->> 'text', E'\n' order by b.ord)
        from jsonb_array_elements(p_blocks) with ordinality b(value, ord)
    )
  );
$$;

-- What one person has done: the pages they started, and every edit they made.
drop function if exists wiki_user_activity(text);
create function wiki_user_activity(p_email text)
returns table (
  id           bigint,
  project_slug text,
  rel          text,
  title        text,
  edited_at    timestamptz,
  is_create    boolean,
  added        int,
  removed      int
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  return query
    with mine as (
      select r.*,
             lag(r.id) over (partition by r.project_slug, r.rel order by r.edited_at, r.id) as prev_id
        from page_revisions r
    ),
    scored as (
      select m.id, m.project_slug, m.rel, m.title, m.edited_at, m.prev_id is null as is_create,
             wiki_revision_text(m.title, m.header, m.lede, m.blocks) as cur_text,
             (select wiki_revision_text(p.title, p.header, p.lede, p.blocks)
                from page_revisions p where p.id = m.prev_id) as prev_text
        from mine m
       where lower(coalesce(m.edited_by, '')) = lower(p_email)
    )
    select s.id, s.project_slug, s.rel, s.title, s.edited_at, s.is_create,
           -- Line counts only: enough for an "+12 −3" summary in a list without
           -- shipping both full texts for every row.
           (select count(*)::int from unnest(string_to_array(coalesce(s.cur_text, ''), E'\n')) l
             where l <> all (string_to_array(coalesce(s.prev_text, ''), E'\n'))),
           (select count(*)::int from unnest(string_to_array(coalesce(s.prev_text, ''), E'\n')) l
             where l <> all (string_to_array(coalesce(s.cur_text, ''), E'\n')))
      from scored s
     order by s.edited_at desc
     limit 200;
end;
$$;

-- The two texts behind one revision, for the side-by-side +/- view.
drop function if exists wiki_revision_diff(bigint);
create function wiki_revision_diff(p_id bigint)
returns table (project_slug text, rel text, edited_at timestamptz, prev_text text, cur_text text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not wiki_is_owner() then
    raise exception 'not allowed';
  end if;
  return query
    select r.project_slug, r.rel, r.edited_at,
           coalesce((
             select wiki_revision_text(p.title, p.header, p.lede, p.blocks)
               from page_revisions p
              where p.project_slug = r.project_slug and p.rel = r.rel
                and (p.edited_at, p.id) < (r.edited_at, r.id)
              order by p.edited_at desc, p.id desc
              limit 1
           ), ''),
           wiki_revision_text(r.title, r.header, r.lede, r.blocks)
      from page_revisions r
     where r.id = p_id;
end;
$$;

revoke all on function wiki_am_i_owner() from public;
revoke all on function wiki_am_i_admin() from public;
revoke all on function wiki_user_activity(text) from public;
revoke all on function wiki_revision_diff(bigint) from public;
grant execute on function wiki_am_i_admin() to authenticated;
grant execute on function wiki_user_activity(text) to authenticated;
grant execute on function wiki_revision_diff(bigint) to authenticated;
revoke all on function wiki_list_users() from public;
revoke all on function wiki_set_admin(text, boolean) from public;
revoke all on function wiki_list_all_grants() from public;
revoke all on function wiki_delete_user(text) from public;
grant execute on function wiki_am_i_owner() to authenticated;
grant execute on function wiki_list_users() to authenticated;
grant execute on function wiki_set_admin(text, boolean) to authenticated;
grant execute on function wiki_list_all_grants() to authenticated;
grant execute on function wiki_delete_user(text) to authenticated;

revoke all on function unlock_page(text, text, text) from public;
revoke all on function set_access_password(text, text, text) from public;
revoke all on function list_grants(text, text) from public;
revoke all on function grant_access(text, text, text) from public;
revoke all on function revoke_access(text, text, text) from public;
grant execute on function unlock_page(text, text, text) to anon, authenticated;
grant execute on function set_access_password(text, text, text) to authenticated;
grant execute on function list_grants(text, text) to authenticated;
grant execute on function grant_access(text, text, text) to authenticated;
grant execute on function revoke_access(text, text, text) to authenticated;

/* -------------------------------------------------------------------------- */
/* Embedded editors — a :::roadmap board and a :::cells sheet store their data  */
/* outside the page body, so they need the same visibility rule applied again.  */
/* -------------------------------------------------------------------------- */
create table if not exists boards (
  project_slug text not null references projects(slug) on delete cascade,
  rel          text not null,
  board_key    text not null,
  data         jsonb not null default '{}',
  is_private   boolean not null default false,
  updated_at   timestamptz not null default now(),
  primary key (project_slug, rel, board_key)
);

create table if not exists sheets (
  project_slug text not null references projects(slug) on delete cascade,
  rel          text not null,
  sheet_key    text not null,
  data         jsonb not null default '{}',
  is_private   boolean not null default false,
  updated_at   timestamptz not null default now(),
  primary key (project_slug, rel, sheet_key)
);

alter table boards enable row level security;
alter table sheets enable row level security;

-- Same per-command split as the page tables, for the same reason.
drop policy if exists boards_read on boards;
create policy boards_read on boards for select using (wiki_can_see(project_slug, rel));
drop policy if exists boards_write on boards;
drop policy if exists boards_insert on boards;
create policy boards_insert on boards for insert
  with check (wiki_is_admin() and wiki_can_see(project_slug, rel));
drop policy if exists boards_update on boards;
create policy boards_update on boards for update
  using (wiki_is_admin() and wiki_can_see(project_slug, rel)) with check (wiki_is_admin());
drop policy if exists boards_delete on boards;
create policy boards_delete on boards for delete
  using (wiki_is_admin() and wiki_can_see(project_slug, rel));

drop policy if exists sheets_read on sheets;
create policy sheets_read on sheets for select using (wiki_can_see(project_slug, rel));
drop policy if exists sheets_write on sheets;
drop policy if exists sheets_insert on sheets;
create policy sheets_insert on sheets for insert
  with check (wiki_is_admin() and wiki_can_see(project_slug, rel));
drop policy if exists sheets_update on sheets;
create policy sheets_update on sheets for update
  using (wiki_is_admin() and wiki_can_see(project_slug, rel)) with check (wiki_is_admin());
drop policy if exists sheets_delete on sheets;
create policy sheets_delete on sheets for delete
  using (wiki_is_admin() and wiki_can_see(project_slug, rel));

-- Global variable and term definitions, readable project-wide even when the page
-- that defines them is hidden or password-locked.
--
-- A `global:` definition is shared vocabulary: any page in the project may name
-- it, and a name with no value behind it is worse than useless. Restricting the
-- page that happens to hold the definition shouldn't blank it out everywhere.
--
-- Only the definition TOKENS are exposed, and not the rel they came from: a
-- restricted page gives up its shared vocabulary and nothing else — not its
-- body, not its title, not even its existence. Definitions read this way are
-- shown but not clickable, since there is no page the viewer could open.
-- Page-local definitions are not exposed at all; they are only ever read on
-- their own page, which already requires access to it.
--
-- security_invoker is left OFF (the default), so this view reads `pages` with
-- the view owner's rights and is not filtered by the pages RLS policy — that is
-- the whole point, and it is safe because the projection is just the tokens.
create or replace view global_defs as
select distinct
  p.project_slug,
  m.token[1] as token
from pages p
cross join lateral jsonb_array_elements(p.blocks) as b
cross join lateral regexp_matches(b.value ->> 'text', '(\{\{(?:var|term):global:[^}]*\}\})', 'g') as m(token);

grant select on global_defs to anon, authenticated;

-- Image storage is split in two because one bucket cannot serve both cases:
-- a private bucket needs a signed URL, and an anonymous visitor can neither
-- read it nor sign one — so images on public pages would break for them.
--
-- wiki-public  — plain, permanent, cacheable URLs. Readable by anyone.
-- wiki-private — signed URLs only, 1h expiry. Readable only when signed in.
--
-- Uploads pick the bucket from the page's is_private, and locking or unlocking
-- a page moves its objects between buckets so storage always matches the lock.
insert into storage.buckets (id, name, public)
values ('wiki-public', 'wiki-public', true), ('wiki-private', 'wiki-private', false)
on conflict (id) do nothing;

drop policy if exists wiki_public_read on storage.objects;
create policy wiki_public_read on storage.objects for select
  using (bucket_id = 'wiki-public');
drop policy if exists wiki_public_write on storage.objects;
create policy wiki_public_write on storage.objects for all
  using (bucket_id = 'wiki-public' and auth.role() = 'authenticated')
  with check (bucket_id = 'wiki-public' and auth.role() = 'authenticated');

drop policy if exists wiki_private_read on storage.objects;
create policy wiki_private_read on storage.objects for select
  using (bucket_id = 'wiki-private' and auth.role() = 'authenticated');
drop policy if exists wiki_private_write on storage.objects;
create policy wiki_private_write on storage.objects for all
  using (bucket_id = 'wiki-private' and auth.role() = 'authenticated')
  with check (bucket_id = 'wiki-private' and auth.role() = 'authenticated');
