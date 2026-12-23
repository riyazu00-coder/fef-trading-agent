import { NextRequest } from 'next/server';
import { licenseService } from '../licensing/license-service';
import { verifySessionToken } from '../licensing/member-session-token';
import { resolveStrongSecret, timingSafeStringEqual } from '../security/env-secrets';

export async function isTelegramAdminAuthorized(req: NextRequest): Promise<{ authorized: boolean; memberId?: string }> {
  // 1. Check API Key header (fail-closed if FEF_ADMIN_API_KEY is missing, weak, or default)
  const adminKeyRes = resolveStrongSecret('FEF_ADMIN_API_KEY', { minLength: 32 });
  const authHeader = req.headers.get('authorization') || req.headers.get('x-admin-key');
  if (authHeader && adminKeyRes.ok && adminKeyRes.value) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (timingSafeStringEqual(token, adminKeyRes.value)) {
      return { authorized: true };
    }
  }

  // 2. Check Session Cookie for MASTER role
  const sessionCookie = req.cookies.get('fef_member_session')?.value;
  if (sessionCookie) {
    const verified = verifySessionToken(sessionCookie);
    if (verified.valid && verified.memberId) {
      const member = await licenseService.getMemberById(verified.memberId);
      if (member && member.role === 'MASTER' && member.status === 'ACTIVE') {
        return { authorized: true, memberId: verified.memberId };
      }
    }
  }

  return { authorized: false };
}

