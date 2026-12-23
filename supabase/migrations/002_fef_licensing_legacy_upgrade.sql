-- ============================================================================
-- FEF CORTEX — PHASE 9A.2 LEGACY MIGRATION COMPATIBILITY UPGRADE
-- Target: PostgreSQL 15+ / Supabase (runs AFTER 001_fef_licensing.sql)
--
-- PURPOSE:
--   Safely upgrades ALREADY-MIGRATED Phase 8B / 8D databases where
--   CREATE TABLE IF NOT EXISTS in 001_fef_licensing.sql skipped updating:
--     1. Legacy ON DELETE SET NULL foreign keys on fef_license_audit_log
--     2. Legacy fef_license_audit_log_event_type_check missing 'MEMBER_DELETE'
--     3. Missing normalized CHECK constraints on fef_members (email/username)
--
-- SAFETY GUARANTEES:
--   - Wrapped in a single transaction (BEGIN ... COMMIT).
--   - NEVER silently deletes, rewrites, or normalizes historical rows.
--   - Validates existing data FIRST; aborts loudly on violating legacy data.
--   - Fully idempotent on both fresh DBs and previously upgraded DBs.
--   - Preserves trg_fef_audit_immutable, RLS, REVOKE/GRANT, and all 11 RPCs.
-- ============================================================================

BEGIN;

-- 1. Validate existing audit event types BEFORE replacing CHECK constraint
DO $$
DECLARE
  v_bad_count INTEGER;
  v_sample    TEXT;
BEGIN
  IF to_regclass('public.fef_license_audit_log') IS NULL THEN
    RAISE EXCEPTION 'MIGRATION_ORDER_ERROR: public.fef_license_audit_log does not exist. Apply 001_fef_licensing.sql first.';
  END IF;

  SELECT COUNT(*), STRING_AGG(DISTINCT event_type, ', ')
  INTO v_bad_count, v_sample
  FROM public.fef_license_audit_log
  WHERE event_type NOT IN (
    'CREATE',
    'ASSIGN_LICENSE',
    'ACTIVATE',
    'VALIDATE',
    'EXPIRE',
    'SUSPEND',
    'REACTIVATE',
    'REVOKE',
    'DEVICE_RESET',
    'MEMBER_CREATE',
    'MEMBER_SUSPEND',
    'MEMBER_REACTIVATE',
    'MEMBER_DELETE',
    'PASSWORD_RESET',
    'PASSWORD_CHANGE'
  );

  IF v_bad_count > 0 THEN
    RAISE EXCEPTION 'LEGACY_DATA_INVALID_EVENT_TYPE: Found % audit row(s) with unsupported event_type (%). Resolve manually before upgrading; no rows were modified.',
      v_bad_count, COALESCE(v_sample, 'unknown');
  END IF;
END;
$$;

-- 2. Remove legacy cascading FKs on immutable audit log if still present
ALTER TABLE public.fef_license_audit_log
  DROP CONSTRAINT IF EXISTS fef_license_audit_log_actor_member_id_fkey;
ALTER TABLE public.fef_license_audit_log
  DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_member_id_fkey;
ALTER TABLE public.fef_license_audit_log
  DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_license_id_fkey;

-- 3. Idempotently replace event_type CHECK constraint with full canonical 15-event set
--    (includes 'MEMBER_DELETE'). Drops any auto-named or legacy event_type CHECK first.
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'fef_license_audit_log'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%event_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.fef_license_audit_log DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.fef_license_audit_log
    ADD CONSTRAINT fef_license_audit_log_event_type_check
    CHECK (event_type IN (
      'CREATE',
      'ASSIGN_LICENSE',
      'ACTIVATE',
      'VALIDATE',
      'EXPIRE',
      'SUSPEND',
      'REACTIVATE',
      'REVOKE',
      'DEVICE_RESET',
      'MEMBER_CREATE',
      'MEMBER_SUSPEND',
      'MEMBER_REACTIVATE',
      'MEMBER_DELETE',
      'PASSWORD_RESET',
      'PASSWORD_CHANGE'
    ));
END;
$$;

-- 4. Validate existing fef_members normalization BEFORE adding CHECK constraints
DO $$
DECLARE
  v_bad_email    INTEGER;
  v_bad_username INTEGER;
BEGIN
  IF to_regclass('public.fef_members') IS NULL THEN
    RAISE EXCEPTION 'MIGRATION_ORDER_ERROR: public.fef_members does not exist. Apply 001_fef_licensing.sql first.';
  END IF;

  SELECT COUNT(*) INTO v_bad_email
  FROM public.fef_members
  WHERE email <> LOWER(TRIM(email));

  SELECT COUNT(*) INTO v_bad_username
  FROM public.fef_members
  WHERE username IS NOT NULL AND username <> LOWER(TRIM(username));

  IF v_bad_email > 0 OR v_bad_username > 0 THEN
    RAISE EXCEPTION 'LEGACY_DATA_NOT_NORMALIZED: Found % non-normalized email(s) and % non-normalized username(s) in fef_members. Resolve manually before upgrading; no rows were modified.',
      v_bad_email, v_bad_username;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'fef_members' AND c.conname = 'chk_member_email_normalized'
  ) THEN
    ALTER TABLE public.fef_members
      ADD CONSTRAINT chk_member_email_normalized CHECK (email = LOWER(TRIM(email)));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'fef_members' AND c.conname = 'chk_member_username_normalized'
  ) THEN
    ALTER TABLE public.fef_members
      ADD CONSTRAINT chk_member_username_normalized CHECK (username IS NULL OR username = LOWER(TRIM(username)));
  END IF;
END;
$$;

-- 5. Confirm RLS & audit immutability remain strictly enabled (defense-in-depth)
ALTER TABLE public.fef_licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fef_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fef_license_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.fef_licenses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.fef_members FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.fef_license_audit_log FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.fef_licenses TO service_role;
GRANT ALL ON TABLE public.fef_members TO service_role;
GRANT SELECT, INSERT ON TABLE public.fef_license_audit_log TO service_role;

COMMIT;
