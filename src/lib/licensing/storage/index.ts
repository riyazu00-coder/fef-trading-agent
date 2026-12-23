import { LicenseRepository } from './types';
import { JsonLicenseRepository } from './json-repository';
import { SupabaseLicenseRepository } from './supabase-repository';

let cachedRepo: LicenseRepository | null = null;
let cachedModeKey = '';

function resolveConfiguredMode(): 'supabase' | 'json' {
  const explicit = (process.env.FEF_LICENSE_STORAGE_MODE || '').trim().toLowerCase();
  const isProdOrServerless = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';

  if (explicit === 'supabase') {
    return 'supabase';
  }
  if (explicit === 'json') {
    if (process.env.VERCEL === '1' && process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST !== 'true') {
      throw new Error(
        'STORAGE_CONFIG_INVALID: Local JSON license store is strictly prohibited on Vercel serverless runtime. Configure FEF_LICENSE_STORAGE_MODE=supabase.'
      );
    }
    return 'json';
  }

  // Default: fail closed to supabase in production/serverless; explicit json only for local dev/test
  if (isProdOrServerless) {
    return 'supabase';
  }
  return 'json';
}

/**
 * Returns the configured durable LicenseRepository.
 * ZERO dual-write and ZERO silent fallback from Supabase to JSON/RAM.
 */
export function getLicenseRepository(): LicenseRepository {
  const mode = resolveConfiguredMode();
  const key =
    mode === 'supabase'
      ? `supabase:${process.env.SUPABASE_URL || ''}`
      : `json:${process.env.FEF_LICENSES_STORE_FILE || ''}:${process.env.FEF_MEMBERS_STORE_FILE || ''}`;

  if (cachedRepo && cachedModeKey === key) {
    return cachedRepo;
  }

  const repo: LicenseRepository =
    mode === 'supabase' ? new SupabaseLicenseRepository() : new JsonLicenseRepository();

  cachedRepo = repo;
  cachedModeKey = key;
  return repo;
}

export function resetLicenseRepositoryCache(): void {
  cachedRepo = null;
  cachedModeKey = '';
}

export * from './types';
