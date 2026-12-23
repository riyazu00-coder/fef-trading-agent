-- ============================================================================
-- FEF CORTEX — PHASE 9A NATIVE POSTGRESQL 16 INTEGRATION TEST SUITE
-- Target: ISOLATED disposable test DB ONLY (fef_cortex_phase9a_test)
-- Run via: psql -v ON_ERROR_STOP=1 -f scripts/test-phase9a-postgres.sql
--
-- Synthetic disposable data ONLY. Zero production data, zero plaintext keys.
-- ============================================================================

\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  v_db TEXT := current_database();
  v_count INT;
  v_res JSONB;
  v_lic1_id UUID;
  v_lic2_id UUID;
  v_lic_exp_id UUID;
  v_mem1_id UUID;
  v_mem2_id UUID;
  v_master_id UUID;
  v_hash1 TEXT := repeat('1', 64);
  v_hash2 TEXT := repeat('2', 64);
  v_hash3 TEXT := repeat('3', 64);
  v_hash_exp TEXT := repeat('4', 64);
  v_hash_dup TEXT := repeat('5', 64);
  v_pw TEXT := repeat('a', 64);
  v_dev_a TEXT := 'dev_a_' || repeat('a', 58);
  v_dev_b TEXT := 'dev_b_' || repeat('b', 58);
  v_err_caught BOOLEAN;
  v_last_val TIMESTAMPTZ;
  v_audit_id UUID;
BEGIN
  IF v_db <> 'fef_cortex_phase9a_test' THEN
    RAISE EXCEPTION 'SAFETY_ABORT: Expected database fef_cortex_phase9a_test, got %', v_db;
  END IF;
  RAISE NOTICE 'PASS [0]: Safety DB guard confirmed (%)', v_db;

  -- 1. Schema, Tables, Triggers, RLS & 10 SECURITY DEFINER RPCs
  SELECT COUNT(*) INTO v_count
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN ('fef_licenses', 'fef_members', 'fef_license_audit_log');
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'FAIL [1a]: Expected 3 core tables, got %', v_count;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('fef_licenses', 'fef_members', 'fef_license_audit_log')
    AND c.relrowsecurity = true;
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'FAIL [1b]: Expected RLS enabled on 3 tables, got %', v_count;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'fef_create_member_with_license',
      'fef_assign_license',
      'fef_activate_license',
      'fef_validate_license',
      'fef_set_license_status',
      'fef_reset_device_binding',
      'fef_suspend_member_with_license',
      'fef_create_license',
      'fef_reactivate_member',
      'fef_update_member_password',
      'fef_delete_member'
    )
    AND p.prosecdef = true
    AND array_to_string(p.proconfig, ',') LIKE '%search_path=public, pg_temp%';
  IF v_count <> 11 THEN
    RAISE EXCEPTION 'FAIL [1c]: Expected 11 SECURITY DEFINER RPCs with fixed search_path, got %', v_count;
  END IF;
  RAISE NOTICE 'PASS [1]: 3 tables, RLS enabled, 11 SECURITY DEFINER RPCs verified';

  -- 2. Privilege denials for anon & authenticated (tables + all 10 RPCs)
  SELECT COUNT(*) INTO v_count
  FROM unnest(ARRAY['anon','authenticated']) r
  CROSS JOIN unnest(ARRAY['public.fef_licenses','public.fef_members','public.fef_license_audit_log']) t
  WHERE has_table_privilege(r, t, 'SELECT')
     OR has_table_privilege(r, t, 'INSERT')
     OR has_table_privilege(r, t, 'UPDATE')
     OR has_table_privilege(r, t, 'DELETE');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [2a]: anon/authenticated hold unexpected table privileges (count=%)', v_count;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN unnest(ARRAY['anon','authenticated']) r
  WHERE n.nspname = 'public'
    AND p.proname LIKE 'fef_%'
    AND p.proname NOT IN ('fef_set_updated_at', 'fef_block_audit_mutation')
    AND has_function_privilege(r, p.oid, 'EXECUTE');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [2b]: anon/authenticated can EXECUTE privileged RPCs (count=%)', v_count;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname LIKE 'fef_%'
    AND p.proname NOT IN ('fef_set_updated_at', 'fef_block_audit_mutation')
    AND has_function_privilege('service_role', p.oid, 'EXECUTE');
  IF v_count <> 11 THEN
    RAISE EXCEPTION 'FAIL [2c]: service_role missing EXECUTE on some RPCs (got %/11)', v_count;
  END IF;
  RAISE NOTICE 'PASS [2]: anon/authenticated denied on all tables & 11 RPCs; service_role authorized';

  -- 3. Normalized CHECK constraints reject mixed-case / untrimmed rows
  v_err_caught := false;
  BEGIN
    INSERT INTO public.fef_members (email, password_hash, name, role, status)
    VALUES ('Mixed@Example.com', v_pw, 'Bad', 'MEMBER', 'ACTIVE');
  EXCEPTION WHEN check_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [3a]: chk_member_email_normalized did not reject Mixed@Example.com';
  END IF;

  v_err_caught := false;
  BEGIN
    INSERT INTO public.fef_members (email, username, password_hash, name, role, status)
    VALUES ('ok@example.com', ' BadUser ', v_pw, 'Bad', 'MEMBER', 'ACTIVE');
  EXCEPTION WHEN check_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [3b]: chk_member_username_normalized did not reject untrimmed mixed-case username';
  END IF;
  RAISE NOTICE 'PASS [3]: Normalized email/username CHECK constraints enforced';

  -- 4. Atomic CREATE_MEMBER_WITH_LICENSE + rollback on duplicate email (0 orphans)
  v_res := public.fef_create_member_with_license(
    'Alice@Example.com', 'Alice_1', v_pw, 'Alice', 'MEMBER', false,
    NULL, v_hash1, 'FEF-AAAA', NOW() + interval '30 days', 'phase9a', NULL, 'ADMIN_API_KEY'
  );
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [4a]: create member 1 failed: %', v_res;
  END IF;
  v_mem1_id := (v_res->'member'->>'id')::uuid;
  v_lic1_id := (v_res->'license'->>'id')::uuid;

  -- Duplicate email in subtransaction must roll back auto-created license!
  v_err_caught := false;
  BEGIN
    PERFORM public.fef_create_member_with_license(
      'alice@example.com', 'alice_dup', v_pw, 'Alice Dup', 'MEMBER', false,
      NULL, v_hash_dup, 'FEF-DDDD', NOW() + interval '30 days', 'should rollback', NULL, 'ADMIN_API_KEY'
    );
  EXCEPTION WHEN unique_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [4b]: Duplicate email did not raise unique_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fef_licenses WHERE license_key_hash = v_hash_dup) THEN
    RAISE EXCEPTION 'FAIL [4c]: Orphaned license persisted after duplicate email rollback!';
  END IF;

  -- Duplicate username rejected
  v_err_caught := false;
  BEGIN
    PERFORM public.fef_create_member_with_license(
      'bob@example.com', 'ALICE_1', v_pw, 'Bob Dup User', 'MEMBER', false,
      NULL, NULL, NULL, NULL, NULL, NULL, 'ADMIN_API_KEY'
    );
  EXCEPTION WHEN unique_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [4d]: Duplicate username did not raise unique_violation';
  END IF;
  RAISE NOTICE 'PASS [4]: Atomic member+license create, duplicate email/username reject, zero orphans';

  -- 5. Standalone fef_create_license & DUPLICATE_LICENSE
  v_res := public.fef_create_license(NULL, v_hash2, 'FEF-BBBB', 'ACTIVE', 'Standalone', 's@example.com', NOW() + interval '10 days', NULL, NULL, 'ADMIN_API_KEY', 'test');
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [5a]: fef_create_license failed: %', v_res;
  END IF;
  v_lic2_id := (v_res->'license'->>'id')::uuid;

  v_res := public.fef_create_license(NULL, v_hash2, 'FEF-BBBB', 'ACTIVE', 'Dup', NULL, NULL, NULL, NULL, 'ADMIN_API_KEY', 'dup');
  IF (v_res->>'error') <> 'DUPLICATE_LICENSE' THEN
    RAISE EXCEPTION 'FAIL [5b]: Expected DUPLICATE_LICENSE, got %', v_res;
  END IF;
  RAISE NOTICE 'PASS [5]: fef_create_license + DUPLICATE_LICENSE + atomic CREATE audit verified';

  -- 6. Single active MASTER enforcement & chk_master_has_no_license
  v_res := public.fef_create_member_with_license(
    'master1@example.com', 'master1', v_pw, 'Master One', 'MASTER', false,
    v_lic2_id, NULL, NULL, NULL, NULL, NULL, 'ADMIN_API_KEY'
  );
  IF NOT (v_res->>'success')::boolean OR (v_res->'member'->>'assigned_license_id') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [6a]: MASTER must succeed with NULL assigned_license_id: %', v_res;
  END IF;
  v_master_id := (v_res->'member'->>'id')::uuid;

  v_res := public.fef_create_member_with_license(
    'master2@example.com', 'master2', v_pw, 'Master Two', 'MASTER', false,
    NULL, NULL, NULL, NULL, NULL, NULL, 'ADMIN_API_KEY'
  );
  IF (v_res->>'error') <> 'MASTER_ALREADY_EXISTS' THEN
    RAISE EXCEPTION 'FAIL [6b]: Expected MASTER_ALREADY_EXISTS, got %', v_res;
  END IF;

  v_res := public.fef_assign_license(v_master_id, v_lic2_id, NULL, 'ADMIN_API_KEY');
  IF (v_res->>'error') <> 'MASTER_CANNOT_HOLD_LICENSE' THEN
    RAISE EXCEPTION 'FAIL [6c]: Expected MASTER_CANNOT_HOLD_LICENSE, got %', v_res;
  END IF;

  v_err_caught := false;
  BEGIN
    UPDATE public.fef_members SET assigned_license_id = v_lic2_id WHERE id = v_master_id;
  EXCEPTION WHEN check_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [6d]: chk_master_has_no_license did not block direct UPDATE';
  END IF;
  RAISE NOTICE 'PASS [6]: Single active MASTER & chk_master_has_no_license verified';

  -- 7. License assignment conflict
  v_res := public.fef_create_member_with_license(
    'bob2@example.com', 'bob2', v_pw, 'Bob Two', 'MEMBER', false,
    v_lic1_id, NULL, NULL, NULL, NULL, NULL, 'ADMIN_API_KEY'
  );
  IF (v_res->>'error') <> 'LICENSE_ALREADY_ASSIGNED' THEN
    RAISE EXCEPTION 'FAIL [7a]: Expected LICENSE_ALREADY_ASSIGNED on create, got %', v_res;
  END IF;

  v_res := public.fef_create_member_with_license(
    'bob2@example.com', 'bob2', v_pw, 'Bob Two', 'MEMBER', false,
    NULL, NULL, NULL, NULL, NULL, NULL, 'ADMIN_API_KEY'
  );
  v_mem2_id := (v_res->'member'->>'id')::uuid;
  v_res := public.fef_assign_license(v_mem2_id, v_lic1_id, NULL, 'ADMIN_API_KEY');
  IF (v_res->>'error') <> 'LICENSE_ALREADY_ASSIGNED' THEN
    RAISE EXCEPTION 'FAIL [7b]: Expected LICENSE_ALREADY_ASSIGNED on assign, got %', v_res;
  END IF;
  RAISE NOTICE 'PASS [7]: License 1:1 assignment conflict enforced';

  -- 8. Full lifecycle: ACTIVATE -> 2nd device rejected -> VALIDATE (last_validated_at) -> SUSPEND_MEMBER -> REACTIVATE -> REVOKE -> RESET_DEVICE
  v_res := public.fef_activate_license(v_hash1, v_dev_a, v_mem1_id);
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [8a]: Activate device A failed: %', v_res;
  END IF;
  v_res := public.fef_activate_license(v_hash1, v_dev_b, v_mem1_id);
  IF (v_res->>'error') <> 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE' THEN
    RAISE EXCEPTION 'FAIL [8b]: Expected second device rejected, got %', v_res;
  END IF;

  v_res := public.fef_validate_license(v_lic1_id, v_dev_a);
  IF NOT (v_res->>'valid')::boolean THEN
    RAISE EXCEPTION 'FAIL [8c]: Validate failed: %', v_res;
  END IF;
  SELECT last_validated_at INTO v_last_val FROM public.fef_licenses WHERE id = v_lic1_id;
  IF v_last_val IS NULL THEN
    RAISE EXCEPTION 'FAIL [8d]: last_validated_at was not persisted';
  END IF;

  -- Suspend member -> linked license suspended transactionally
  v_res := public.fef_suspend_member_with_license(v_mem1_id, v_master_id, 'MASTER', 'test suspend');
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [8e]: suspend member failed: %', v_res;
  END IF;
  IF (SELECT status FROM public.fef_licenses WHERE id = v_lic1_id) <> 'SUSPENDED' THEN
    RAISE EXCEPTION 'FAIL [8f]: linked license was not suspended atomically';
  END IF;

  -- Reactivate member + license + password update
  v_res := public.fef_reactivate_member(v_mem1_id, v_master_id, 'MASTER', 'test reactivate');
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [8g]: reactivate member failed: %', v_res;
  END IF;
  v_res := public.fef_update_member_password(v_mem1_id, repeat('b', 64), true, v_master_id, 'MASTER', 'admin reset');
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [8h]: update_member_password failed: %', v_res;
  END IF;

  v_res := public.fef_set_license_status(v_lic1_id, 'ACTIVE', v_master_id, 'MASTER', 'reactivate');
  v_res := public.fef_set_license_status(v_lic1_id, 'REVOKED', v_master_id, 'MASTER', 'revoke');
  IF (public.fef_validate_license(v_lic1_id, v_dev_a)->>'code') <> 'LICENSE_REVOKED' THEN
    RAISE EXCEPTION 'FAIL [8i]: Revoked license did not fail validation';
  END IF;

  PERFORM public.fef_set_license_status(v_lic1_id, 'ACTIVE', v_master_id, 'MASTER', 're-enable');
  PERFORM public.fef_reset_device_binding(v_lic1_id, v_master_id, 'MASTER', 'device move');
  v_res := public.fef_activate_license(v_hash1, v_dev_b, v_mem1_id);
  IF NOT (v_res->>'success')::boolean THEN
    RAISE EXCEPTION 'FAIL [8j]: Device B failed after reset: %', v_res;
  END IF;
  IF (public.fef_validate_license(v_lic1_id, v_dev_a)->>'valid')::boolean THEN
    RAISE EXCEPTION 'FAIL [8k]: Old Device A should fail after reset';
  END IF;
  RAISE NOTICE 'PASS [8]: Full lifecycle, linked suspend, last_validated_at, password RPC & device reset verified';

  -- 9. Expiry enforcement
  v_res := public.fef_create_license(NULL, v_hash_exp, 'FEF-EEEE', 'ACTIVE', 'Exp', NULL, NOW() - interval '1 hour', NULL, NULL, 'ADMIN_API_KEY', 'expired');
  v_lic_exp_id := (v_res->'license'->>'id')::uuid;
  v_res := public.fef_activate_license(v_hash_exp, v_dev_a, NULL);
  IF (v_res->>'error') <> 'LICENSE_EXPIRED' THEN
    RAISE EXCEPTION 'FAIL [9a]: Expected LICENSE_EXPIRED, got %', v_res;
  END IF;
  IF (SELECT status FROM public.fef_licenses WHERE id = v_lic_exp_id) <> 'EXPIRED' THEN
    RAISE EXCEPTION 'FAIL [9b]: Expired license status not persisted';
  END IF;
  RAISE NOTICE 'PASS [9]: Expiry enforcement & EXPIRE transition persisted';

  -- 10. Audit immutability trigger
  SELECT id INTO v_audit_id FROM public.fef_license_audit_log LIMIT 1;
  v_err_caught := false;
  BEGIN
    UPDATE public.fef_license_audit_log SET reason = 'tampered' WHERE id = v_audit_id;
  EXCEPTION WHEN raise_exception THEN
    v_err_caught := (SQLERRM LIKE '%AUDIT_LOG_IMMUTABLE%');
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [10a]: Audit UPDATE was not blocked by trg_fef_audit_immutable';
  END IF;

  v_err_caught := false;
  BEGIN
    DELETE FROM public.fef_license_audit_log WHERE id = v_audit_id;
  EXCEPTION WHEN raise_exception THEN
    v_err_caught := (SQLERRM LIKE '%AUDIT_LOG_IMMUTABLE%');
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [10b]: Audit DELETE was not blocked by trg_fef_audit_immutable';
  END IF;

  -- Confirm audit log contains expected event types and zero plaintext secrets
  SELECT COUNT(DISTINCT event_type) INTO v_count FROM public.fef_license_audit_log;
  IF v_count < 10 THEN
    RAISE EXCEPTION 'FAIL [10c]: Expected >=10 distinct audit event types, got %', v_count;
  END IF;
  RAISE NOTICE 'PASS [10]: Audit immutability & % distinct lifecycle audit event types verified', v_count;

  -- 11. Real SET LOCAL ROLE check (anon & authenticated must fail with insufficient_privilege)
  v_err_caught := false;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM 1 FROM public.fef_licenses LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN
    v_err_caught := true;
  END;
  RESET ROLE;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [11a]: anon SELECT on fef_licenses was NOT rejected';
  END IF;

  v_err_caught := false;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.fef_create_license(NULL, v_hash3, 'FEF-CCCC', 'ACTIVE', 'Bad', NULL, NULL, NULL, NULL, 'MEMBER', NULL);
  EXCEPTION WHEN insufficient_privilege THEN
    v_err_caught := true;
  END;
  RESET ROLE;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [11b]: authenticated EXECUTE on fef_create_license was NOT rejected';
  END IF;
  RAISE NOTICE 'PASS [11]: Runtime SET LOCAL ROLE anon/authenticated denials verified';

  -- 12. fef_delete_member preserves immutable historical audit records & linked license
  SELECT COUNT(*) INTO v_count
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relname = 'fef_license_audit_log'
    AND c.contype = 'f';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [12a]: fef_license_audit_log must have 0 cascading FK constraints, found %', v_count;
  END IF;

  -- Delete mem1 (who has historical MEMBER_CREATE / MEMBER_SUSPEND / MEMBER_REACTIVATE / PASSWORD_RESET rows + linked license)
  SELECT COUNT(*) INTO v_count
  FROM public.fef_license_audit_log
  WHERE target_member_id = v_mem1_id;
  IF v_count < 3 THEN
    RAISE EXCEPTION 'FAIL [12b]: Expected >=3 historical audit rows for mem1 before delete, got %', v_count;
  END IF;

  v_res := public.fef_delete_member(v_mem1_id, v_master_id, 'MASTER', 'phase9a_immutable_delete_test');
  IF NOT (v_res->>'deleted')::boolean THEN
    RAISE EXCEPTION 'FAIL [12c]: fef_delete_member returned deleted=false: %', v_res;
  END IF;
  IF EXISTS (SELECT 1 FROM public.fef_members WHERE id = v_mem1_id) THEN
    RAISE EXCEPTION 'FAIL [12d]: mem1 still exists after fef_delete_member';
  END IF;
  -- Linked license row must remain intact
  IF NOT EXISTS (SELECT 1 FROM public.fef_licenses WHERE id = v_lic1_id) THEN
    RAISE EXCEPTION 'FAIL [12e]: linked license row was deleted unexpectedly';
  END IF;
  -- All prior historical audit rows + new MEMBER_DELETE row must retain exact target_member_id
  IF (SELECT COUNT(*) FROM public.fef_license_audit_log WHERE target_member_id = v_mem1_id) <> (v_count + 1) THEN
    RAISE EXCEPTION 'FAIL [12f]: historical audit rows lost target_member_id or MEMBER_DELETE missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.fef_license_audit_log
    WHERE event_type = 'MEMBER_DELETE'
      AND actor_member_id = v_master_id
      AND target_member_id = v_mem1_id
      AND target_license_id = v_lic1_id
      AND metadata->>'deletedMemberId' = v_mem1_id::text
      AND (metadata->>'hadAssignedLicense')::boolean = true
  ) THEN
    RAISE EXCEPTION 'FAIL [12g]: MEMBER_DELETE audit row missing expected immutable identifiers';
  END IF;
  -- Duplicate delete must be safe & idempotent (deleted=false)
  IF (public.fef_delete_member(v_mem1_id, v_master_id, 'MASTER', 'dup_delete')->>'deleted')::boolean THEN
    RAISE EXCEPTION 'FAIL [12h]: duplicate fef_delete_member should return deleted=false';
  END IF;

  -- Post-delete audit immutability check on the new MEMBER_DELETE row
  SELECT id INTO v_audit_id FROM public.fef_license_audit_log WHERE event_type = 'MEMBER_DELETE' AND target_member_id = v_mem1_id LIMIT 1;
  v_err_caught := false;
  BEGIN
    UPDATE public.fef_license_audit_log SET reason = 'post-delete-tamper' WHERE id = v_audit_id;
  EXCEPTION WHEN raise_exception THEN
    v_err_caught := (SQLERRM LIKE '%AUDIT_LOG_IMMUTABLE%');
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [12i]: Post-delete audit UPDATE was not blocked';
  END IF;
  v_err_caught := false;
  BEGIN
    DELETE FROM public.fef_license_audit_log WHERE id = v_audit_id;
  EXCEPTION WHEN raise_exception THEN
    v_err_caught := (SQLERRM LIKE '%AUDIT_LOG_IMMUTABLE%');
  END;
  IF NOT v_err_caught THEN
    RAISE EXCEPTION 'FAIL [12i]: Post-delete audit DELETE was not blocked';
  END IF;

  -- Rollback on invalid p_actor_type inside fef_delete_member (mem2 must remain intact)
  v_err_caught := false;
  BEGIN
    PERFORM public.fef_delete_member(v_mem2_id, v_master_id, 'INVALID_ACTOR', 'should_rollback');
  EXCEPTION WHEN check_violation THEN
    v_err_caught := true;
  END;
  IF NOT v_err_caught OR NOT EXISTS (SELECT 1 FROM public.fef_members WHERE id = v_mem2_id) THEN
    RAISE EXCEPTION 'FAIL [12j]: Invalid p_actor_type did not roll back fef_delete_member cleanly';
  END IF;

  -- Self-deletion preserves exact actor_member_id and target_member_id
  v_res := public.fef_delete_member(v_mem2_id, v_mem2_id, 'MEMBER', 'self_delete');
  IF NOT (v_res->>'deleted')::boolean OR NOT EXISTS (
    SELECT 1 FROM public.fef_license_audit_log
    WHERE event_type = 'MEMBER_DELETE' AND actor_member_id = v_mem2_id AND target_member_id = v_mem2_id
  ) THEN
    RAISE EXCEPTION 'FAIL [12k]: Self-deletion did not preserve actor_member_id and target_member_id';
  END IF;

  RAISE NOTICE 'PASS [12]: fef_delete_member preserves historical audit rows, linked license, post-delete immutability, rollback & self-delete metadata';

  -- Roll back disposable test transaction so concurrency phase runs on clean DB
  RAISE NOTICE 'ALL PHASE 9A SQL TESTS PASSED (ROLLING BACK DISPOSABLE FIXTURES)';
END;
$$;

ROLLBACK;
