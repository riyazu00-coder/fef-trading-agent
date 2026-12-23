-- ============================================================================
-- FEF CORTEX — PHASE 9A.14 TELEMETRY DEVICE ENROLLMENT & SECRET LIFECYCLE
-- Target: PostgreSQL 15+ / Supabase (server-side service_role access ONLY)
--
-- SECURITY INVARIANTS:
--   1. NO plaintext signing secrets stored anywhere (SHA-256 verifier +
--      AES-256-GCM encrypted envelope keyed by server-only master key).
--   2. RLS enabled on all tables; anon/authenticated have ZERO access.
--   3. At most ONE active PRIMARY telemetry device (partial unique index).
--   4. Revoked devices cannot rotate secrets or silently reactivate.
--   5. Append-only audit table (UPDATE / DELETE blocked by trigger).
--   6. No cascading FK deletes that could destroy audit history.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. TABLES
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.fef_telemetry_devices (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id                   TEXT NOT NULL UNIQUE,
  device_name                 TEXT NOT NULL,
  device_role                 TEXT NOT NULL DEFAULT 'SECONDARY'
                                CHECK (device_role IN ('PRIMARY', 'SECONDARY')),
  status                      TEXT NOT NULL DEFAULT 'ACTIVE'
                                CHECK (status IN ('ACTIVE', 'REVOKED')),
  secret_hash                 TEXT NOT NULL,
  secret_ciphertext           TEXT NOT NULL,
  previous_secret_hash        TEXT,
  previous_secret_ciphertext  TEXT,
  rotation_grace_expires_at   TIMESTAMPTZ,
  created_by_member_id        UUID,
  revoked_by_member_id        UUID,
  revoked_at                  TIMESTAMPTZ,
  last_seen_at                TIMESTAMPTZ,
  metadata                    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tel_dev_id_fmt CHECK (device_id ~ '^[a-z0-9._:\-]{3,64}$'),
  CONSTRAINT chk_tel_dev_id_normalized CHECK (device_id = LOWER(TRIM(device_id))),
  CONSTRAINT chk_tel_dev_name_nonempty CHECK (length(trim(device_name)) >= 2 AND length(device_name) <= 120),
  CONSTRAINT chk_tel_dev_secret_hash_hex CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_tel_dev_prev_hash_hex CHECK (previous_secret_hash IS NULL OR previous_secret_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_tel_dev_revoked_consistency CHECK (
    (status = 'REVOKED' AND revoked_at IS NOT NULL) OR
    (status = 'ACTIVE' AND revoked_at IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS public.fef_telemetry_device_audit_log (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type        TEXT NOT NULL CHECK (event_type IN (
                      'DEVICE_ENROLL',
                      'DEVICE_SECRET_ROTATE',
                      'DEVICE_REVOKE',
                      'DEVICE_ROLE_CHANGE',
                      'DEVICE_REENROLL'
                    )),
  device_id         TEXT NOT NULL,
  actor_member_id   UUID,
  actor_type        TEXT NOT NULL CHECK (actor_type IN ('MASTER', 'ADMIN_API_KEY', 'SYSTEM')),
  previous_role     TEXT,
  new_role          TEXT,
  outcome           TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (outcome IN ('SUCCESS', 'DENIED')),
  reason            TEXT,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 2. INDEXES
-- ----------------------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS uq_fef_tel_single_active_primary
  ON public.fef_telemetry_devices (device_role)
  WHERE device_role = 'PRIMARY' AND status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_fef_tel_devices_status
  ON public.fef_telemetry_devices (status);

CREATE INDEX IF NOT EXISTS idx_fef_tel_audit_created_at
  ON public.fef_telemetry_device_audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fef_tel_audit_device_created
  ON public.fef_telemetry_device_audit_log (device_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. IMMUTABILITY TRIGGER & UPDATED_AT
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fef_prevent_tel_device_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'TELEMETRY_AUDIT_IMMUTABLE: UPDATE and DELETE are prohibited on fef_telemetry_device_audit_log.';
END;
$$;

DROP TRIGGER IF EXISTS trg_fef_tel_audit_immutable ON public.fef_telemetry_device_audit_log;
CREATE TRIGGER trg_fef_tel_audit_immutable
  BEFORE UPDATE OR DELETE ON public.fef_telemetry_device_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.fef_prevent_tel_device_audit_mutation();

-- ----------------------------------------------------------------------------
-- 4. RLS & LEAST-PRIVILEGE GRANTS
-- ----------------------------------------------------------------------------

ALTER TABLE public.fef_telemetry_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fef_telemetry_device_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.fef_telemetry_devices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.fef_telemetry_device_audit_log FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE ON TABLE public.fef_telemetry_devices TO service_role;
GRANT SELECT, INSERT ON TABLE public.fef_telemetry_device_audit_log TO service_role;

-- ----------------------------------------------------------------------------
-- 5. PHASE 9A.15 — OPTIMISTIC VERSIONING & TRANSACTIONAL LIFECYCLE RPCS
-- ----------------------------------------------------------------------------

ALTER TABLE public.fef_telemetry_devices
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_tel_dev_revoked_no_prev'
      AND conrelid = 'public.fef_telemetry_devices'::regclass
  ) THEN
    ALTER TABLE public.fef_telemetry_devices
      ADD CONSTRAINT chk_tel_dev_revoked_no_prev CHECK (
        status <> 'REVOKED' OR (
          previous_secret_hash IS NULL AND
          previous_secret_ciphertext IS NULL AND
          rotation_grace_expires_at IS NULL
        )
      );
  END IF;
END;
$$;

-- 5a. Atomic device enrollment + DEVICE_ENROLL audit event
CREATE OR REPLACE FUNCTION public.fef_enroll_telemetry_device(
  p_device_id          TEXT,
  p_device_name        TEXT,
  p_device_role        TEXT,
  p_secret_hash        TEXT,
  p_secret_ciphertext  TEXT,
  p_actor_member_id    UUID DEFAULT NULL,
  p_actor_type         TEXT DEFAULT 'SYSTEM',
  p_reason             TEXT DEFAULT NULL,
  p_metadata           JSONB DEFAULT '{}'::jsonb
)
RETURNS public.fef_telemetry_devices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id  TEXT := LOWER(TRIM(COALESCE(p_device_id, '')));
  v_name       TEXT := LEFT(TRIM(COALESCE(p_device_name, '')), 120);
  v_role       TEXT := CASE WHEN p_device_role = 'PRIMARY' THEN 'PRIMARY' ELSE 'SECONDARY' END;
  v_existing   public.fef_telemetry_devices;
  v_row        public.fef_telemetry_devices;
  v_constraint TEXT;
BEGIN
  IF v_device_id !~ '^[a-z0-9._:\-]{3,64}$' THEN
    RAISE EXCEPTION 'INVALID_DEVICE_ID';
  END IF;
  IF LENGTH(v_name) < 2 THEN
    RAISE EXCEPTION 'INVALID_DEVICE_NAME';
  END IF;

  SELECT * INTO v_existing
  FROM public.fef_telemetry_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'REVOKED' THEN
      RAISE EXCEPTION 'DEVICE_REVOKED';
    END IF;
    RAISE EXCEPTION 'DEVICE_ALREADY_EXISTS';
  END IF;

  BEGIN
    INSERT INTO public.fef_telemetry_devices (
      device_id, device_name, device_role, status,
      secret_hash, secret_ciphertext,
      created_by_member_id, metadata, version
    ) VALUES (
      v_device_id, v_name, v_role, 'ACTIVE',
      p_secret_hash, p_secret_ciphertext,
      p_actor_member_id, COALESCE(p_metadata, '{}'::jsonb), 1
    )
    RETURNING * INTO v_row;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'uq_fef_tel_single_active_primary' THEN
      RAISE EXCEPTION 'PRIMARY_DEVICE_ALREADY_EXISTS';
    END IF;
    RAISE EXCEPTION 'DEVICE_ALREADY_EXISTS';
  END;

  INSERT INTO public.fef_telemetry_device_audit_log (
    event_type, device_id, actor_member_id, actor_type,
    previous_role, new_role, outcome, reason, metadata
  ) VALUES (
    'DEVICE_ENROLL', v_device_id, p_actor_member_id, p_actor_type,
    NULL, v_role, 'SUCCESS', LEFT(p_reason, 160),
    jsonb_build_object('deviceRole', v_role, 'version', v_row.version)
  );

  RETURN v_row;
END;
$$;

-- 5b. Atomic secret rotation with row lock & optional optimistic version check
CREATE OR REPLACE FUNCTION public.fef_rotate_telemetry_device_secret(
  p_device_id           TEXT,
  p_new_secret_hash     TEXT,
  p_new_ciphertext      TEXT,
  p_grace_minutes       INTEGER DEFAULT 15,
  p_expected_version    INTEGER DEFAULT NULL,
  p_actor_member_id     UUID DEFAULT NULL,
  p_actor_type          TEXT DEFAULT 'SYSTEM',
  p_reason              TEXT DEFAULT NULL
)
RETURNS public.fef_telemetry_devices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id   TEXT := LOWER(TRIM(COALESCE(p_device_id, '')));
  v_grace       INTEGER := LEAST(GREATEST(COALESCE(p_grace_minutes, 15), 0), 1440);
  v_grace_until TIMESTAMPTZ := CASE WHEN v_grace > 0 THEN NOW() + make_interval(mins => v_grace) ELSE NULL END;
  v_existing    public.fef_telemetry_devices;
  v_updated     public.fef_telemetry_devices;
BEGIN
  IF v_device_id !~ '^[a-z0-9._:\-]{3,64}$' THEN
    RAISE EXCEPTION 'INVALID_DEVICE_ID';
  END IF;

  SELECT * INTO v_existing
  FROM public.fef_telemetry_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEVICE_NOT_FOUND';
  END IF;
  IF v_existing.status = 'REVOKED' THEN
    RAISE EXCEPTION 'DEVICE_REVOKED';
  END IF;
  IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT';
  END IF;

  UPDATE public.fef_telemetry_devices
  SET
    previous_secret_hash       = CASE WHEN v_grace > 0 THEN v_existing.secret_hash ELSE NULL END,
    previous_secret_ciphertext = CASE WHEN v_grace > 0 THEN v_existing.secret_ciphertext ELSE NULL END,
    rotation_grace_expires_at  = v_grace_until,
    secret_hash                = p_new_secret_hash,
    secret_ciphertext          = p_new_ciphertext,
    version                    = v_existing.version + 1,
    updated_at                 = NOW()
  WHERE id = v_existing.id
    AND status = 'ACTIVE'
    AND version = v_existing.version
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT';
  END IF;

  INSERT INTO public.fef_telemetry_device_audit_log (
    event_type, device_id, actor_member_id, actor_type,
    previous_role, new_role, outcome, reason, metadata
  ) VALUES (
    'DEVICE_SECRET_ROTATE', v_device_id, p_actor_member_id, p_actor_type,
    v_existing.device_role, v_updated.device_role, 'SUCCESS', LEFT(p_reason, 160),
    jsonb_build_object('graceMinutes', v_grace, 'version', v_updated.version)
  );

  RETURN v_updated;
END;
$$;

-- 5c. Atomic device revocation + clearing previous grace secret + audit event
CREATE OR REPLACE FUNCTION public.fef_revoke_telemetry_device(
  p_device_id        TEXT,
  p_actor_member_id  UUID DEFAULT NULL,
  p_actor_type       TEXT DEFAULT 'SYSTEM',
  p_reason           TEXT DEFAULT NULL
)
RETURNS public.fef_telemetry_devices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id TEXT := LOWER(TRIM(COALESCE(p_device_id, '')));
  v_existing  public.fef_telemetry_devices;
  v_updated   public.fef_telemetry_devices;
BEGIN
  IF v_device_id !~ '^[a-z0-9._:\-]{3,64}$' THEN
    RAISE EXCEPTION 'INVALID_DEVICE_ID';
  END IF;

  SELECT * INTO v_existing
  FROM public.fef_telemetry_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEVICE_NOT_FOUND';
  END IF;
  IF v_existing.status = 'REVOKED' THEN
    RAISE EXCEPTION 'DEVICE_ALREADY_REVOKED';
  END IF;

  UPDATE public.fef_telemetry_devices
  SET
    status                     = 'REVOKED',
    previous_secret_hash       = NULL,
    previous_secret_ciphertext = NULL,
    rotation_grace_expires_at  = NULL,
    revoked_by_member_id       = p_actor_member_id,
    revoked_at                 = NOW(),
    version                    = v_existing.version + 1,
    updated_at                 = NOW()
  WHERE id = v_existing.id
    AND status = 'ACTIVE'
    AND version = v_existing.version
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT';
  END IF;

  INSERT INTO public.fef_telemetry_device_audit_log (
    event_type, device_id, actor_member_id, actor_type,
    previous_role, new_role, outcome, reason, metadata
  ) VALUES (
    'DEVICE_REVOKE', v_device_id, p_actor_member_id, p_actor_type,
    v_existing.device_role, NULL, 'SUCCESS', LEFT(p_reason, 160),
    jsonb_build_object('version', v_updated.version)
  );

  RETURN v_updated;
END;
$$;

-- 5d. Atomic role transition enforcing single active PRIMARY + audit event
CREATE OR REPLACE FUNCTION public.fef_update_telemetry_device_role(
  p_device_id         TEXT,
  p_new_role          TEXT,
  p_expected_version  INTEGER DEFAULT NULL,
  p_actor_member_id   UUID DEFAULT NULL,
  p_actor_type        TEXT DEFAULT 'SYSTEM',
  p_reason            TEXT DEFAULT NULL
)
RETURNS public.fef_telemetry_devices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id  TEXT := LOWER(TRIM(COALESCE(p_device_id, '')));
  v_existing   public.fef_telemetry_devices;
  v_updated    public.fef_telemetry_devices;
  v_constraint TEXT;
BEGIN
  IF v_device_id !~ '^[a-z0-9._:\-]{3,64}$' THEN
    RAISE EXCEPTION 'INVALID_DEVICE_ID';
  END IF;
  IF p_new_role NOT IN ('PRIMARY', 'SECONDARY') THEN
    RAISE EXCEPTION 'INVALID_DEVICE_ROLE';
  END IF;

  SELECT * INTO v_existing
  FROM public.fef_telemetry_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEVICE_NOT_FOUND';
  END IF;
  IF v_existing.status = 'REVOKED' THEN
    RAISE EXCEPTION 'DEVICE_REVOKED';
  END IF;
  IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT';
  END IF;
  IF v_existing.device_role = p_new_role THEN
    RETURN v_existing;
  END IF;

  BEGIN
    UPDATE public.fef_telemetry_devices
    SET
      device_role = p_new_role,
      version     = v_existing.version + 1,
      updated_at  = NOW()
    WHERE id = v_existing.id
      AND status = 'ACTIVE'
      AND version = v_existing.version
    RETURNING * INTO v_updated;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'uq_fef_tel_single_active_primary' THEN
      RAISE EXCEPTION 'PRIMARY_DEVICE_ALREADY_EXISTS';
    END IF;
    RAISE;
  END;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT';
  END IF;

  INSERT INTO public.fef_telemetry_device_audit_log (
    event_type, device_id, actor_member_id, actor_type,
    previous_role, new_role, outcome, reason, metadata
  ) VALUES (
    'DEVICE_ROLE_CHANGE', v_device_id, p_actor_member_id, p_actor_type,
    v_existing.device_role, p_new_role, 'SUCCESS', LEFT(p_reason, 160),
    jsonb_build_object('version', v_updated.version)
  );

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.fef_enroll_telemetry_device(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fef_rotate_telemetry_device_secret(TEXT, TEXT, TEXT, INTEGER, INTEGER, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fef_revoke_telemetry_device(TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fef_update_telemetry_device_role(TEXT, TEXT, INTEGER, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fef_enroll_telemetry_device(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_rotate_telemetry_device_secret(TEXT, TEXT, TEXT, INTEGER, INTEGER, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_revoke_telemetry_device(TEXT, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_update_telemetry_device_role(TEXT, TEXT, INTEGER, UUID, TEXT, TEXT) TO service_role;
