-- ============================================================================
-- FEF CORTEX — PHASE 8B DURABLE LICENSING & MEMBER STORAGE MIGRATION
-- Target: PostgreSQL 15+ / Supabase (server-side service_role access ONLY)
--
-- SECURITY INVARIANTS:
--   1. NO plaintext passwords or plaintext license keys stored anywhere.
--   2. RLS enabled on all tables; anon/authenticated have ZERO access.
--   3. All mutating lifecycle operations run atomically inside row-locked
--      SECURITY DEFINER RPC functions with fixed search_path.
--   4. Single active MASTER account enforced at DB level via partial unique index.
--   5. MASTER accounts CANNOT hold a customer license (CHECK constraint).
--   6. Append-only audit log (UPDATE / DELETE blocked by trigger).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. TABLES
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.fef_licenses (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  license_key_hash       TEXT NOT NULL UNIQUE,
  license_key_prefix     TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'ACTIVE'
                           CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED')),
  max_devices            INTEGER NOT NULL DEFAULT 1
                           CHECK (max_devices = 1),
  activated_device_hash  TEXT,
  activated_at           TIMESTAMPTZ,
  last_validated_at      TIMESTAMPTZ,
  customer_name          TEXT,
  customer_email         TEXT,
  expires_at             TIMESTAMPTZ,
  notes                  TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_license_key_hash_hex CHECK (license_key_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_license_prefix_fmt CHECK (license_key_prefix ~ '^FEF-[A-Z0-9]{4}$')
);

CREATE TABLE IF NOT EXISTS public.fef_members (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email                  TEXT NOT NULL,
  username               TEXT,
  password_hash          TEXT NOT NULL,
  name                   TEXT NOT NULL,
  role                   TEXT NOT NULL DEFAULT 'MEMBER'
                           CHECK (role IN ('MASTER', 'MEMBER')),
  status                 TEXT NOT NULL DEFAULT 'ACTIVE'
                           CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  must_change_password   BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_license_id    UUID REFERENCES public.fef_licenses (id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at          TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_member_email_nonempty CHECK (length(trim(email)) > 3 AND position('@' IN email) > 1),
  CONSTRAINT chk_member_email_normalized CHECK (email = LOWER(TRIM(email))),
  CONSTRAINT chk_member_username_normalized CHECK (username IS NULL OR username = LOWER(TRIM(username))),
  CONSTRAINT chk_member_password_hash_nonempty CHECK (length(password_hash) >= 64),
  -- MASTER BYPASS strictly separated from normal customer licensing
  CONSTRAINT chk_master_has_no_license CHECK (role <> 'MASTER' OR assigned_license_id IS NULL)
);

CREATE TABLE IF NOT EXISTS public.fef_license_audit_log (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type         TEXT NOT NULL CHECK (event_type IN (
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
                     )),
  -- Immutable historical UUIDs: NO ON DELETE SET NULL/CASCADE foreign keys, so
  -- member/license deletions never trigger implicit UPDATEs against trg_fef_audit_immutable.
  actor_member_id    UUID,
  actor_type         TEXT NOT NULL CHECK (actor_type IN ('MASTER', 'ADMIN_API_KEY', 'MEMBER', 'SYSTEM')),
  target_member_id   UUID,
  target_license_id  UUID,
  device_hash_prefix TEXT CHECK (device_hash_prefix IS NULL OR length(device_hash_prefix) <= 16),
  reason             TEXT,
  metadata           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent upgrade for databases that previously applied legacy ON DELETE SET NULL FKs
DO $$
BEGIN
  ALTER TABLE public.fef_license_audit_log DROP CONSTRAINT IF EXISTS fef_license_audit_log_actor_member_id_fkey;
  ALTER TABLE public.fef_license_audit_log DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_member_id_fkey;
  ALTER TABLE public.fef_license_audit_log DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_license_id_fkey;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. INDEXES & UNIQUENESS CONSTRAINTS
-- ----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_fef_licenses_status
  ON public.fef_licenses (status);

CREATE INDEX IF NOT EXISTS idx_fef_licenses_activated_device
  ON public.fef_licenses (activated_device_hash)
  WHERE activated_device_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fef_licenses_expires_at
  ON public.fef_licenses (expires_at)
  WHERE expires_at IS NOT NULL;

-- Normalized case-insensitive unique email & username
CREATE UNIQUE INDEX IF NOT EXISTS uq_fef_members_email_lower
  ON public.fef_members (LOWER(TRIM(email)));

CREATE UNIQUE INDEX IF NOT EXISTS uq_fef_members_username_lower
  ON public.fef_members (LOWER(TRIM(username)))
  WHERE username IS NOT NULL;

-- Enforce SINGLE active MASTER account at database level
CREATE UNIQUE INDEX IF NOT EXISTS uq_fef_members_single_active_master
  ON public.fef_members (role)
  WHERE role = 'MASTER' AND status = 'ACTIVE';

-- Enforce 1:1 license-to-member binding
CREATE UNIQUE INDEX IF NOT EXISTS uq_fef_members_assigned_license
  ON public.fef_members (assigned_license_id)
  WHERE assigned_license_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fef_audit_created_at
  ON public.fef_license_audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fef_audit_target_license
  ON public.fef_license_audit_log (target_license_id)
  WHERE target_license_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fef_audit_target_member
  ON public.fef_license_audit_log (target_member_id)
  WHERE target_member_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. TRIGGERS (updated_at + append-only audit log)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fef_set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_fef_licenses_updated_at ON public.fef_licenses;
CREATE TRIGGER trg_fef_licenses_updated_at
  BEFORE UPDATE ON public.fef_licenses
  FOR EACH ROW EXECUTE FUNCTION public.fef_set_updated_at();

DROP TRIGGER IF EXISTS trg_fef_members_updated_at ON public.fef_members;
CREATE TRIGGER trg_fef_members_updated_at
  BEFORE UPDATE ON public.fef_members
  FOR EACH ROW EXECUTE FUNCTION public.fef_set_updated_at();

CREATE OR REPLACE FUNCTION public.fef_block_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_LOG_IMMUTABLE: UPDATE and DELETE are prohibited on fef_license_audit_log.';
END;
$$;

DROP TRIGGER IF EXISTS trg_fef_audit_immutable ON public.fef_license_audit_log;
CREATE TRIGGER trg_fef_audit_immutable
  BEFORE UPDATE OR DELETE ON public.fef_license_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.fef_block_audit_mutation();

-- ----------------------------------------------------------------------------
-- 4. ROW LEVEL SECURITY (DENY ALL TO BROWSER ROLES)
-- ----------------------------------------------------------------------------

ALTER TABLE public.fef_licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fef_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fef_license_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.fef_licenses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.fef_members FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.fef_license_audit_log FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.fef_licenses TO service_role;
GRANT ALL ON TABLE public.fef_members TO service_role;
GRANT SELECT, INSERT ON TABLE public.fef_license_audit_log TO service_role;

-- ----------------------------------------------------------------------------
-- 5. ATOMIC TRANSACTIONAL RPC FUNCTIONS (service_role ONLY)
-- ----------------------------------------------------------------------------

-- 5.1 CREATE_MEMBER_WITH_LICENSE (atomic, zero orphaned licenses)
CREATE OR REPLACE FUNCTION public.fef_create_member_with_license(
  p_email                 TEXT,
  p_username              TEXT,
  p_password_hash         TEXT,
  p_name                  TEXT,
  p_role                  TEXT,
  p_must_change_password  BOOLEAN,
  p_assign_license_id     UUID,
  p_new_license_key_hash  TEXT,
  p_new_license_prefix    TEXT,
  p_new_license_expires   TIMESTAMPTZ,
  p_new_license_notes     TEXT,
  p_actor_member_id       UUID,
  p_actor_type            TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email       TEXT := LOWER(TRIM(p_email));
  v_username    TEXT := CASE WHEN p_username IS NULL OR TRIM(p_username) = '' THEN NULL ELSE LOWER(TRIM(p_username)) END;
  v_license_id  UUID := p_assign_license_id;
  v_license_row public.fef_licenses%ROWTYPE;
  v_member_row  public.fef_members%ROWTYPE;
BEGIN
  IF p_role NOT IN ('MASTER', 'MEMBER') THEN
    RAISE EXCEPTION 'INVALID_ROLE';
  END IF;

  IF p_role = 'MASTER' THEN
    -- Single active MASTER enforcement
    IF EXISTS (SELECT 1 FROM public.fef_members WHERE role = 'MASTER' AND status = 'ACTIVE') THEN
      RETURN jsonb_build_object('success', false, 'error', 'MASTER_ALREADY_EXISTS');
    END IF;
    v_license_id := NULL;
  END IF;

  IF p_role = 'MEMBER' AND v_license_id IS NULL AND p_new_license_key_hash IS NOT NULL THEN
    INSERT INTO public.fef_licenses (
      license_key_hash,
      license_key_prefix,
      status,
      max_devices,
      customer_name,
      customer_email,
      expires_at,
      notes
    ) VALUES (
      p_new_license_key_hash,
      p_new_license_prefix,
      'ACTIVE',
      1,
      TRIM(p_name),
      v_email,
      p_new_license_expires,
      p_new_license_notes
    )
    RETURNING * INTO v_license_row;
    v_license_id := v_license_row.id;

    INSERT INTO public.fef_license_audit_log (
      event_type, actor_member_id, actor_type, target_license_id, reason
    ) VALUES (
      'CREATE', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), v_license_id, 'AUTO_CREATED_WITH_MEMBER'
    );
  ELSIF v_license_id IS NOT NULL THEN
    SELECT * INTO v_license_row FROM public.fef_licenses WHERE id = v_license_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'LICENSE_NOT_FOUND');
    END IF;
    IF EXISTS (SELECT 1 FROM public.fef_members WHERE assigned_license_id = v_license_id) THEN
      RETURN jsonb_build_object('success', false, 'error', 'LICENSE_ALREADY_ASSIGNED');
    END IF;
  END IF;

  INSERT INTO public.fef_members (
    email, username, password_hash, name, role, status, must_change_password, assigned_license_id
  ) VALUES (
    v_email, v_username, p_password_hash, TRIM(p_name), p_role, 'ACTIVE', COALESCE(p_must_change_password, FALSE), v_license_id
  )
  RETURNING * INTO v_member_row;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason
  ) VALUES (
    'MEMBER_CREATE', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), v_member_row.id, v_license_id, p_role
  );

  RETURN jsonb_build_object(
    'success', true,
    'member', to_jsonb(v_member_row),
    'license', CASE WHEN v_license_id IS NULL THEN NULL ELSE to_jsonb(v_license_row) END
  );
EXCEPTION
  WHEN unique_violation THEN
    RAISE;
END;
$$;

-- 5.2 ASSIGN_LICENSE (atomic, blocks assigning to MASTER)
CREATE OR REPLACE FUNCTION public.fef_assign_license(
  p_member_id       UUID,
  p_license_id      UUID,
  p_actor_member_id UUID,
  p_actor_type      TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member  public.fef_members%ROWTYPE;
  v_license public.fef_licenses%ROWTYPE;
BEGIN
  SELECT * INTO v_member FROM public.fef_members WHERE id = p_member_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'MEMBER_NOT_FOUND');
  END IF;

  IF v_member.role = 'MASTER' AND p_license_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'MASTER_CANNOT_HOLD_LICENSE');
  END IF;

  IF p_license_id IS NOT NULL THEN
    SELECT * INTO v_license FROM public.fef_licenses WHERE id = p_license_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'LICENSE_NOT_FOUND');
    END IF;
    IF EXISTS (SELECT 1 FROM public.fef_members WHERE assigned_license_id = p_license_id AND id <> p_member_id) THEN
      RETURN jsonb_build_object('success', false, 'error', 'LICENSE_ALREADY_ASSIGNED');
    END IF;
  END IF;

  UPDATE public.fef_members
  SET assigned_license_id = p_license_id
  WHERE id = p_member_id
  RETURNING * INTO v_member;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason
  ) VALUES (
    'ASSIGN_LICENSE', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_member_id, p_license_id,
    CASE WHEN p_license_id IS NULL THEN 'UNASSIGNED' ELSE 'ASSIGNED' END
  );

  RETURN jsonb_build_object('success', true, 'member', to_jsonb(v_member));
END;
$$;

-- 5.3 ACTIVATE_LICENSE (row-locked, 1/1 device binding, expiry enforcement)
CREATE OR REPLACE FUNCTION public.fef_activate_license(
  p_license_key_hash   TEXT,
  p_device_fingerprint TEXT,
  p_actor_member_id    UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec public.fef_licenses%ROWTYPE;
BEGIN
  IF p_device_fingerprint IS NULL OR length(trim(p_device_fingerprint)) < 16 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_DEVICE_FINGERPRINT');
  END IF;

  SELECT * INTO v_rec
  FROM public.fef_licenses
  WHERE license_key_hash = p_license_key_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_INVALID');
  END IF;

  IF v_rec.status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_' || v_rec.status, 'license', to_jsonb(v_rec));
  END IF;

  IF v_rec.expires_at IS NOT NULL AND NOW() >= v_rec.expires_at THEN
    UPDATE public.fef_licenses SET status = 'EXPIRED' WHERE id = v_rec.id RETURNING * INTO v_rec;
    INSERT INTO public.fef_license_audit_log (
      event_type, actor_member_id, actor_type, target_license_id, device_hash_prefix, reason
    ) VALUES (
      'EXPIRE', p_actor_member_id, 'SYSTEM', v_rec.id, LEFT(p_device_fingerprint, 8), 'EXPIRED_ON_ACTIVATE'
    );
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_EXPIRED', 'license', to_jsonb(v_rec));
  END IF;

  IF v_rec.activated_device_hash IS NOT NULL AND v_rec.activated_device_hash <> p_device_fingerprint THEN
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE', 'license', to_jsonb(v_rec));
  END IF;

  IF v_rec.activated_device_hash IS NULL THEN
    UPDATE public.fef_licenses
    SET activated_device_hash = p_device_fingerprint,
        activated_at = NOW(),
        last_validated_at = NOW()
    WHERE id = v_rec.id
    RETURNING * INTO v_rec;
  ELSE
    UPDATE public.fef_licenses
    SET last_validated_at = NOW()
    WHERE id = v_rec.id
    RETURNING * INTO v_rec;
  END IF;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_license_id, device_hash_prefix, reason
  ) VALUES (
    'ACTIVATE', p_actor_member_id, 'MEMBER', v_rec.id, LEFT(p_device_fingerprint, 8), 'DEVICE_BOUND'
  );

  RETURN jsonb_build_object('success', true, 'license', to_jsonb(v_rec));
END;
$$;

-- 5.4 VALIDATE_LICENSE (persists last_validated_at atomically)
CREATE OR REPLACE FUNCTION public.fef_validate_license(
  p_license_id         UUID,
  p_device_fingerprint TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec public.fef_licenses%ROWTYPE;
BEGIN
  SELECT * INTO v_rec FROM public.fef_licenses WHERE id = p_license_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'status', 'UNLICENSED', 'code', 'LICENSE_INVALID');
  END IF;

  IF v_rec.activated_device_hash IS NULL OR v_rec.activated_device_hash <> p_device_fingerprint THEN
    RETURN jsonb_build_object('valid', false, 'status', v_rec.status, 'code', 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE');
  END IF;

  IF v_rec.status = 'REVOKED' THEN
    RETURN jsonb_build_object('valid', false, 'status', 'REVOKED', 'code', 'LICENSE_REVOKED');
  END IF;

  IF v_rec.status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('valid', false, 'status', 'SUSPENDED', 'code', 'LICENSE_SUSPENDED');
  END IF;

  IF v_rec.expires_at IS NOT NULL AND NOW() >= v_rec.expires_at THEN
    UPDATE public.fef_licenses SET status = 'EXPIRED' WHERE id = v_rec.id RETURNING * INTO v_rec;
    INSERT INTO public.fef_license_audit_log (
      event_type, actor_type, target_license_id, device_hash_prefix, reason
    ) VALUES (
      'EXPIRE', 'SYSTEM', v_rec.id, LEFT(p_device_fingerprint, 8), 'EXPIRED_ON_VALIDATE'
    );
    RETURN jsonb_build_object('valid', false, 'status', 'EXPIRED', 'code', 'LICENSE_EXPIRED');
  END IF;

  UPDATE public.fef_licenses SET last_validated_at = NOW() WHERE id = v_rec.id RETURNING * INTO v_rec;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_type, target_license_id, device_hash_prefix, reason
  ) VALUES (
    'VALIDATE', 'SYSTEM', v_rec.id, LEFT(p_device_fingerprint, 8), 'VALIDATED'
  );

  RETURN jsonb_build_object('valid', true, 'status', 'ACTIVE', 'code', 'LICENSE_VALID', 'license', to_jsonb(v_rec));
END;
$$;

-- 5.5 SUSPEND_LICENSE / REACTIVATE_LICENSE / REVOKE_LICENSE
CREATE OR REPLACE FUNCTION public.fef_set_license_status(
  p_license_id      UUID,
  p_new_status      TEXT,
  p_actor_member_id UUID,
  p_actor_type      TEXT,
  p_reason          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec   public.fef_licenses%ROWTYPE;
  v_event TEXT;
BEGIN
  IF p_new_status NOT IN ('ACTIVE', 'SUSPENDED', 'REVOKED') THEN
    RAISE EXCEPTION 'INVALID_LICENSE_STATUS';
  END IF;

  UPDATE public.fef_licenses
  SET status = p_new_status
  WHERE id = p_license_id
  RETURNING * INTO v_rec;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_NOT_FOUND');
  END IF;

  v_event := CASE p_new_status
    WHEN 'SUSPENDED' THEN 'SUSPEND'
    WHEN 'REVOKED' THEN 'REVOKE'
    ELSE 'REACTIVATE'
  END;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_license_id, reason
  ) VALUES (
    v_event, p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_license_id, p_reason
  );

  RETURN jsonb_build_object('success', true, 'license', to_jsonb(v_rec));
END;
$$;

-- 5.6 RESET_DEVICE_BINDING
CREATE OR REPLACE FUNCTION public.fef_reset_device_binding(
  p_license_id      UUID,
  p_actor_member_id UUID,
  p_actor_type      TEXT,
  p_reason          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec public.fef_licenses%ROWTYPE;
  v_old_prefix TEXT;
BEGIN
  SELECT * INTO v_rec FROM public.fef_licenses WHERE id = p_license_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'LICENSE_NOT_FOUND');
  END IF;

  v_old_prefix := CASE WHEN v_rec.activated_device_hash IS NULL THEN NULL ELSE LEFT(v_rec.activated_device_hash, 8) END;

  UPDATE public.fef_licenses
  SET activated_device_hash = NULL,
      activated_at = NULL,
      last_validated_at = NOW()
  WHERE id = p_license_id
  RETURNING * INTO v_rec;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_license_id, device_hash_prefix, reason
  ) VALUES (
    'DEVICE_RESET', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_license_id, v_old_prefix, COALESCE(p_reason, 'ADMIN_RESET')
  );

  RETURN jsonb_build_object('success', true, 'license', to_jsonb(v_rec));
END;
$$;

-- 5.7 SUSPEND_MEMBER_WITH_LICENSE (transactionally suspends linked license)
CREATE OR REPLACE FUNCTION public.fef_suspend_member_with_license(
  p_member_id       UUID,
  p_actor_member_id UUID,
  p_actor_type      TEXT,
  p_reason          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member  public.fef_members%ROWTYPE;
  v_license public.fef_licenses%ROWTYPE;
BEGIN
  SELECT * INTO v_member FROM public.fef_members WHERE id = p_member_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'MEMBER_NOT_FOUND');
  END IF;

  UPDATE public.fef_members SET status = 'SUSPENDED' WHERE id = p_member_id RETURNING * INTO v_member;

  IF v_member.assigned_license_id IS NOT NULL THEN
    UPDATE public.fef_licenses
    SET status = 'SUSPENDED'
    WHERE id = v_member.assigned_license_id AND status = 'ACTIVE'
    RETURNING * INTO v_license;

    IF FOUND THEN
      INSERT INTO public.fef_license_audit_log (
        event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason
      ) VALUES (
        'SUSPEND', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_member_id, v_license.id, 'LINKED_MEMBER_SUSPENDED'
      );
    END IF;
  END IF;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason
  ) VALUES (
    'MEMBER_SUSPEND', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_member_id, v_member.assigned_license_id, p_reason
  );

  RETURN jsonb_build_object('success', true, 'member', to_jsonb(v_member));
END;
$$;

-- 5.8 CREATE_LICENSE (atomic insert + CREATE audit event)
CREATE OR REPLACE FUNCTION public.fef_create_license(
  p_id               UUID,
  p_license_key_hash TEXT,
  p_license_prefix   TEXT,
  p_status           TEXT,
  p_customer_name    TEXT,
  p_customer_email   TEXT,
  p_expires_at       TIMESTAMPTZ,
  p_notes            TEXT,
  p_actor_member_id  UUID,
  p_actor_type       TEXT,
  p_reason           TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.fef_licenses%ROWTYPE;
BEGIN
  IF p_status NOT IN ('ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED') THEN
    RAISE EXCEPTION 'INVALID_LICENSE_STATUS';
  END IF;

  INSERT INTO public.fef_licenses (
    id, license_key_hash, license_key_prefix, status, max_devices,
    customer_name, customer_email, expires_at, notes
  ) VALUES (
    COALESCE(p_id, gen_random_uuid()),
    p_license_key_hash,
    p_license_prefix,
    p_status,
    1,
    NULLIF(TRIM(p_customer_name), ''),
    CASE WHEN p_customer_email IS NULL OR TRIM(p_customer_email) = '' THEN NULL ELSE LOWER(TRIM(p_customer_email)) END,
    p_expires_at,
    p_notes
  )
  RETURNING * INTO v_row;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_license_id, reason
  ) VALUES (
    'CREATE', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), v_row.id, p_reason
  );

  RETURN jsonb_build_object('success', true, 'license', to_jsonb(v_row));
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('success', false, 'error', 'DUPLICATE_LICENSE');
END;
$$;

-- 5.9 REACTIVATE_MEMBER (atomic update + MEMBER_REACTIVATE audit event)
CREATE OR REPLACE FUNCTION public.fef_reactivate_member(
  p_member_id       UUID,
  p_actor_member_id UUID,
  p_actor_type      TEXT,
  p_reason          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member public.fef_members%ROWTYPE;
BEGIN
  SELECT * INTO v_member FROM public.fef_members WHERE id = p_member_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'MEMBER_NOT_FOUND');
  END IF;

  IF v_member.role = 'MASTER' THEN
    IF EXISTS (
      SELECT 1 FROM public.fef_members
      WHERE role = 'MASTER' AND status = 'ACTIVE' AND id <> p_member_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'MASTER_ALREADY_EXISTS');
    END IF;
  END IF;

  UPDATE public.fef_members
  SET status = 'ACTIVE'
  WHERE id = p_member_id
  RETURNING * INTO v_member;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason
  ) VALUES (
    'MEMBER_REACTIVATE', p_actor_member_id, COALESCE(p_actor_type, 'ADMIN_API_KEY'), p_member_id, v_member.assigned_license_id, p_reason
  );

  RETURN jsonb_build_object('success', true, 'member', to_jsonb(v_member));
END;
$$;

-- 5.10 UPDATE_MEMBER_PASSWORD (atomic password hash update + audit event)
CREATE OR REPLACE FUNCTION public.fef_update_member_password(
  p_member_id            UUID,
  p_password_hash        TEXT,
  p_must_change_password BOOLEAN,
  p_actor_member_id      UUID,
  p_actor_type           TEXT,
  p_reason               TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member public.fef_members%ROWTYPE;
  v_event  TEXT;
BEGIN
  UPDATE public.fef_members
  SET password_hash = p_password_hash,
      must_change_password = COALESCE(p_must_change_password, FALSE)
  WHERE id = p_member_id
  RETURNING * INTO v_member;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'MEMBER_NOT_FOUND');
  END IF;

  v_event := CASE WHEN COALESCE(p_must_change_password, FALSE) THEN 'PASSWORD_RESET' ELSE 'PASSWORD_CHANGE' END;

  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, reason
  ) VALUES (
    v_event, p_actor_member_id, COALESCE(p_actor_type, 'MEMBER'), p_member_id, p_reason
  );

  RETURN jsonb_build_object('success', true, 'member', to_jsonb(v_member));
END;
$$;

-- 5.11 DELETE_MEMBER (atomic delete + immutable MEMBER_DELETE audit event)
CREATE OR REPLACE FUNCTION public.fef_delete_member(
  p_member_id       UUID,
  p_actor_member_id UUID,
  p_actor_type      TEXT,
  p_reason          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member public.fef_members%ROWTYPE;
BEGIN
  SELECT * INTO v_member FROM public.fef_members WHERE id = p_member_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true, 'deleted', false);
  END IF;

  -- Record immutable MEMBER_DELETE audit event BEFORE delete.
  -- Audit log preserves historical actor_member_id, target_member_id, and target_license_id
  -- without cascading FK updates. Linked fef_licenses row remains intact (never deleted).
  INSERT INTO public.fef_license_audit_log (
    event_type, actor_member_id, actor_type, target_member_id, target_license_id, reason, metadata
  ) VALUES (
    'MEMBER_DELETE',
    p_actor_member_id,
    COALESCE(p_actor_type, 'ADMIN_API_KEY'),
    v_member.id,
    v_member.assigned_license_id,
    p_reason,
    jsonb_build_object(
      'deletedMemberId', v_member.id,
      'role', v_member.role,
      'hadAssignedLicense', (v_member.assigned_license_id IS NOT NULL)
    )
  );

  DELETE FROM public.fef_members WHERE id = p_member_id;

  RETURN jsonb_build_object('success', true, 'deleted', true);
END;
$$;

-- Restrict RPC execution strictly to service_role
REVOKE EXECUTE ON FUNCTION public.fef_create_member_with_license(TEXT,TEXT,TEXT,TEXT,TEXT,BOOLEAN,UUID,TEXT,TEXT,TIMESTAMPTZ,TEXT,UUID,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_assign_license(UUID,UUID,UUID,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_activate_license(TEXT,TEXT,UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_validate_license(UUID,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_set_license_status(UUID,TEXT,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_reset_device_binding(UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_suspend_member_with_license(UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_create_license(UUID,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_reactivate_member(UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_update_member_password(UUID,TEXT,BOOLEAN,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fef_delete_member(UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fef_create_member_with_license(TEXT,TEXT,TEXT,TEXT,TEXT,BOOLEAN,UUID,TEXT,TEXT,TIMESTAMPTZ,TEXT,UUID,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_assign_license(UUID,UUID,UUID,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_activate_license(TEXT,TEXT,UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_validate_license(UUID,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_set_license_status(UUID,TEXT,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_reset_device_binding(UUID,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_suspend_member_with_license(UUID,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_create_license(UUID,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_reactivate_member(UUID,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_update_member_password(UUID,TEXT,BOOLEAN,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fef_delete_member(UUID,UUID,TEXT,TEXT) TO service_role;
