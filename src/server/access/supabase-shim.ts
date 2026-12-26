import { Sandbox } from "../sandbox/client";

/**
 * The parts of a hosted Supabase project that migrations take for granted: the API roles, the
 * auth and storage schemas, and the helper functions that access rules call. PGlite is a bare
 * PostgreSQL, so they are recreated here before a project's own migrations run.
 */

export const PEOPLE = {
  owner: { id: "a11ce000-0000-4000-8000-00000000000a", email: "alice@example.com", name: "Alice Tan" },
  stranger: { id: "5a4a4000-0000-4000-8000-00000000000b", email: "sam@example.com", name: "Sam Reed" },
  teammate: { id: "7ea44a7e-0000-4000-8000-00000000000c", email: "tess@example.com", name: "Tess Moor" },
  /** Owns the rows of admin and staff tables, so neither Alice nor Sam is an administrator. */
  admin: { id: "ad414000-0000-4000-8000-00000000000d", email: "admin@example.com", name: "Ada Boss" },
} as const;

const SHIM = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE authenticator NOINHERIT;
CREATE ROLE supabase_admin SUPERUSER;
CREATE ROLE supabase_auth_admin;
CREATE ROLE supabase_storage_admin;
CREATE ROLE supabase_functions_admin;
CREATE ROLE supabase_realtime_admin;
CREATE ROLE supabase_read_only_user;
CREATE ROLE dashboard_user;
GRANT anon, authenticated, service_role TO authenticator;

CREATE SCHEMA auth;
CREATE SCHEMA storage;
CREATE SCHEMA extensions;
CREATE SCHEMA realtime;
CREATE SCHEMA vault;
CREATE SCHEMA cron;
CREATE SCHEMA net;
CREATE SCHEMA graphql;
CREATE SCHEMA graphql_public;
CREATE SCHEMA supabase_functions;
CREATE SCHEMA supabase_migrations;
CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;

CREATE TABLE auth.users (
  instance_id uuid, id uuid PRIMARY KEY DEFAULT gen_random_uuid(), aud text, role text, email text UNIQUE,
  encrypted_password text, email_confirmed_at timestamptz, invited_at timestamptz, confirmation_token text,
  confirmation_sent_at timestamptz, recovery_token text, recovery_sent_at timestamptz, last_sign_in_at timestamptz,
  raw_app_meta_data jsonb DEFAULT '{}', raw_user_meta_data jsonb DEFAULT '{}', is_super_admin boolean,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), phone text, phone_confirmed_at timestamptz,
  confirmed_at timestamptz, email_change text, email_change_token_new text, banned_until timestamptz, deleted_at timestamptz,
  is_sso_user boolean DEFAULT false, is_anonymous boolean DEFAULT false
);
CREATE TABLE auth.identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id text, user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  identity_data jsonb, provider text, email text, last_sign_in_at timestamptz, created_at timestamptz, updated_at timestamptz
);
CREATE TABLE auth.sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE, created_at timestamptz, updated_at timestamptz, aal text);
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt() ->> 'role' $$;
CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt() ->> 'email' $$;

CREATE TABLE storage.buckets (
  id text PRIMARY KEY, name text, owner uuid, owner_id text, public boolean DEFAULT false, avif_autodetection boolean DEFAULT false,
  file_size_limit bigint, allowed_mime_types text[], type text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets(id), name text, owner uuid, owner_id text,
  metadata jsonb, user_metadata jsonb, path_tokens text[] GENERATED ALWAYS AS (string_to_array(name, '/')) STORED, version text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), last_accessed_at timestamptz DEFAULT now()
);
ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
CREATE FUNCTION storage.filename(name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
CREATE FUNCTION storage.extension(name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT reverse(split_part(reverse(name), '.', 1)) $$;

CREATE TABLE realtime.messages (id uuid DEFAULT gen_random_uuid(), topic text, extension text, payload jsonb, event text, private boolean, inserted_at timestamptz DEFAULT now(), updated_at timestamptz);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('realtime.topic', true), '') $$;
CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION realtime.broadcast_changes(topic_name text, event_name text, operation text, table_name text, table_schema text, new record, old record, level text DEFAULT 'ROW') RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE PUBLICATION supabase_realtime;

CREATE TABLE vault.secrets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, description text, secret text, created_at timestamptz DEFAULT now());
CREATE VIEW vault.decrypted_secrets AS SELECT *, secret AS decrypted_secret FROM vault.secrets;
CREATE FUNCTION vault.create_secret(new_secret text, new_name text DEFAULT NULL, new_description text DEFAULT '') RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, schedule text, command text, jobname text, active boolean DEFAULT true);
CREATE FUNCTION cron.schedule(job_name text, schedule text, command text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION cron.schedule(schedule text, command text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION cron.unschedule(job_name text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION net.http_post(url text, body jsonb DEFAULT '{}', params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}', timeout_milliseconds integer DEFAULT 5000) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION net.http_get(url text, params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}', timeout_milliseconds integer DEFAULT 5000) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION supabase_functions.http_request() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN coalesce(NEW, OLD); END $$;
CREATE FUNCTION extensions.moddatetime() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;

GRANT USAGE ON SCHEMA public, auth, storage, extensions, realtime TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth, storage, extensions, realtime TO anon, authenticated, service_role;
GRANT ALL ON storage.buckets, storage.objects, realtime.messages TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA auth TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

-- Runs every probe in its own subtransaction as the given role and undoes it, all in one call.
CREATE SCHEMA sp_probe;
-- A rule that calls itself through a function has to fail with an error, as it does on a real
-- server. WebAssembly runs out of stack long before PostgreSQL's own default limit.
CREATE FUNCTION sp_probe.run(probes jsonb) RETURNS jsonb LANGUAGE plpgsql SET max_stack_depth = '100kB' AS $$
DECLARE
  p jsonb; out jsonb := '[]'; n bigint; had bigint; err text; st text; sample jsonb; endless text[] := '{}'; was jsonb; now_ jsonb;
BEGIN
  FOR p IN SELECT * FROM jsonb_array_elements(probes) LOOP
    n := NULL; err := NULL; st := NULL; sample := NULL; was := NULL; now_ := NULL;
    -- Finding a row runs the read rules again, so there is no need to run into the same wall twice.
    IF p ->> 'finds' = ANY (endless) THEN
      out := out || jsonb_build_object('rows', 0, 'error', 'stack depth limit exceeded', 'state', '54001', 'sample', NULL);
      CONTINUE;
    END IF;
    BEGIN
      IF p ->> 'check' IS NOT NULL THEN EXECUTE p ->> 'check' INTO had; END IF;
      IF p ->> 'watch' IS NOT NULL THEN EXECUTE p ->> 'watch' INTO was; END IF;
      PERFORM set_config('request.jwt.claims', p ->> 'claims', true),
              set_config('request.jwt.claim.sub', coalesce((p ->> 'claims')::jsonb ->> 'sub', ''), true),
              set_config('request.jwt.claim.role', coalesce((p ->> 'claims')::jsonb ->> 'role', ''), true);
      EXECUTE format('SET LOCAL ROLE %I', p ->> 'role');
      IF (p ->> 'read')::boolean THEN
        EXECUTE p ->> 'sql' INTO sample;
        n := coalesce(jsonb_array_length(sample), 0);
      ELSE
        EXECUTE p ->> 'sql';
        GET DIAGNOSTICS n = ROW_COUNT;
      END IF;
      IF p ->> 'check' IS NOT NULL THEN
        SET LOCAL ROLE NONE;
        EXECUTE p ->> 'check' INTO n;
        n := greatest(n - had, 0);
      END IF;
      IF p ->> 'watch' IS NOT NULL THEN
        SET LOCAL ROLE NONE;
        EXECUTE p ->> 'watch' INTO now_;
        IF now_ IS NOT DISTINCT FROM was THEN was := NULL; now_ := NULL; END IF;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'SPUND', MESSAGE = 'undo';
    EXCEPTION WHEN OTHERS THEN
      IF SQLSTATE <> 'SPUND' THEN err := SQLERRM; st := SQLSTATE; n := 0; sample := NULL; was := NULL; now_ := NULL; END IF;
      IF st = '54001' AND (p ->> 'read')::boolean THEN endless := endless || (p ->> 'finds'); END IF;
    END;
    out := out || jsonb_build_object('rows', n, 'error', err, 'state', st, 'sample', sample, 'was', was, 'now', now_);
  END LOOP;
  RETURN out;
END $$;
`;

/** Session settings every connection needs; they are not part of the snapshot. */
const SESSION = `SET search_path = public, extensions; SET check_function_bodies = off;`;

/**
 * From this date Supabase no longer opens a new table to the API by itself: the migration has
 * to grant it. Tables created earlier keep the grants they got.
 */
export const EXPLICIT_GRANTS_SINCE = "20261030";

export const REVOKE_DEFAULT_GRANTS = `
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;`;

const g = globalThis as unknown as { __accessShim?: Promise<Uint8Array> };

/** A fresh, empty Supabase-like database. The prepared image is built once per process. */
export async function createSupabaseSandbox(): Promise<Sandbox> {
  g.__accessShim ??= (async () => {
    const sb = await Sandbox.create();
    try {
      await sb.exec(SHIM);
      return await sb.dump();
    } finally {
      sb.close();
    }
  })();
  let image: Uint8Array;
  try {
    image = await g.__accessShim;
  } catch (e) {
    g.__accessShim = undefined;
    throw e;
  }
  const sb = await Sandbox.create({ dataDir: image });
  await sb.exec(SESSION);
  return sb;
}
