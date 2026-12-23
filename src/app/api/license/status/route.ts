import { NextRequest, NextResponse } from 'next/server';
import { clientLicenseController } from '@/lib/licensing/client-license-controller';
import { checkApiRateLimit } from '@/lib/security/rate-limiter';

export const dynamic = 'force-dynamic';

/**
 * GET /api/license/status
 * Returns current device licensing status (fail-closed)
 */
export async function GET() {
  try {
    const evaluation = await clientLicenseController.evaluateClientLicense();
    return NextResponse.json({
      success: evaluation.valid,
      ...evaluation,
    });
  } catch {
    console.error('[LICENSE STATUS GET ERROR]: INTERNAL_SERVER_ERROR');
    return NextResponse.json(
      {
        success: false,
        valid: false,
        status: 'ERROR',
        code: 'LICENSE_VALIDATION_UNAVAILABLE',
        message: 'Error evaluating license status.',
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/license/status
 * Action: 'ACTIVATE' or 'DEACTIVATE' (rate-limited)
 */
export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '127.0.0.1';
    const rl = await checkApiRateLimit('license-status', ip, 10, 60);
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: 'RATE_LIMITED', message: 'Too many activation attempts. Please wait 1 minute.' },
        { status: 429 }
      );
    }

    const body = await req.json();
    const action = body.action || 'ACTIVATE';

    if (action === 'ACTIVATE') {
      const licenseKey = body.licenseKey;
      if (!licenseKey) {
        return NextResponse.json(
          { success: false, error: 'MISSING_PARAM', message: 'License key is required.' },
          { status: 400 }
        );
      }

      const result = await clientLicenseController.activateClient(licenseKey);
      if (!result.success) {
        return NextResponse.json(
          { success: false, error: result.code, message: result.message },
          { status: 403 }
        );
      }

      const currentStatus = await clientLicenseController.evaluateClientLicense();
      return NextResponse.json({
        success: true,
        message: result.message,
        license: currentStatus,
      });
    }

    if (action === 'DEACTIVATE') {
      clientLicenseController.deactivateClient();
      return NextResponse.json({
        success: true,
        message: 'License removed from this computer.',
      });
    }

    return NextResponse.json(
      { success: false, error: 'UNSUPPORTED_ACTION', message: `Action ${action} not supported.` },
      { status: 400 }
    );
  } catch {
    console.error('[LICENSE STATUS POST ERROR]: INTERNAL_SERVER_ERROR');
    return NextResponse.json(
      { success: false, error: 'INTERNAL_SERVER_ERROR', message: 'Failed to process licensing action.' },
      { status: 500 }
    );
  }
}
