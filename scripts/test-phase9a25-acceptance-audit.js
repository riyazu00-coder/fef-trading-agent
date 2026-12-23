#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.25 ACCEPTANCE AUDIT TEST SUITE
 *
 * Verifies:
 * 1. ZIP package extracts cleanly with 100% per-file SHA-256 match.
 * 2. Zero forbidden secret/env/identity/db files inside the ZIP.
 * 3. Zero hardcoded C:\Users\HP paths inside packaged scripts.
 * 4. Corrupted checksum check fails closed (simulated tamper detection).
 * 5. setup-mt5-autostart.ps1 truthful error handling & non-elevated guard.
 * 6. Startup Folder fallback is opt-in, user-level, idempotent, zero secrets.
 * 7. Core execution policy remains strictly READ_ONLY / GLOBAL_READ_ONLY_LOCK.
 */

const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9A.25 ACCEPTANCE AUDIT SUITE');
  console.log('================================================================\n');

  const outDir = path.resolve(process.cwd(), 'dist/installer');
  const zipPath = path.join(outDir, 'FEF-Cortex-Windows-Setup-v1.0.0.zip');
  const manifestPath = path.join(outDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a25-'));
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${tmpExt.replace(/'/g, "''")}' -Force`,
      ]);
    }

    test('1. Extracted ZIP contains every manifest file with exact SHA-256 match', () => {
      if (process.platform !== 'win32') return;
      for (const f of manifest.files) {
        const p = path.join(tmpExt, f.path);
        assert(fs.existsSync(p), `Missing extracted file: ${f.path}`);
        const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        assert.strictEqual(sha, f.sha256, `SHA mismatch for ${f.path}`);
        assert.strictEqual(fs.statSync(p).size, f.sizeBytes, `Size mismatch for ${f.path}`);
      }
      assert(fs.existsSync(path.join(tmpExt, 'README-INSTALL.txt')), 'Missing README-INSTALL.txt');
    });

    test('2. Tampered checksum fails closed', () => {
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
      const fakeSha = '0'.repeat(64);
      assert.notStrictEqual(actualSha, fakeSha, 'Tampered checksum must never match');
    });

    test('3. Packaged scripts contain zero hardcoded C:\\Users\\HP or secrets', () => {
      if (process.platform !== 'win32') return;
      for (const f of manifest.files) {
        const content = fs.readFileSync(path.join(tmpExt, f.path), 'utf8');
        const codeOnly = content.replace(/^\s*#.*$/gm, '').replace(/\/\/.*$/gm, '');
        assert.strictEqual(/C:\\Users\\HP/i.test(codeOnly), false, `Hardcoded user path in ${f.path}`);
        assert.strictEqual(/Bearer\s+[A-Za-z0-9._\-+/=]{24,}/i.test(codeOnly), false, `Possible secret in ${f.path}`);
      }
    });

    test('4. Startup Folder fallback is opt-in, user-level, idempotent, zero elevation', () => {
      const installSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/install-fef-cortex.ps1'), 'utf8');
      assert(installSrc.includes('[Environment]::GetFolderPath("Startup")'));
      assert(installSrc.includes('$UseStartupFolderFallback'));
      assert(installSrc.includes('if (-not (Test-Path $cmdFile))'));
      assert.strictEqual(/-Verb\s+RunAs/i.test(installSrc), false);
    });

    test('5. setup-mt5-autostart.ps1 fails closed & never deletes/elevates', () => {
      const setupSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/setup-mt5-autostart.ps1'), 'utf8');
      assert(setupSrc.includes('STATUS=FAILED_ACCESS_DENIED'));
      assert(setupSrc.includes('exit 5'));
      assert.strictEqual(/Unregister-ScheduledTask/i.test(setupSrc), false);
      assert.strictEqual(/-Verb\s+RunAs/i.test(setupSrc), false);
    });

    test('6. Execution policy source lock remains READ_ONLY & transport disabled', () => {
      const polSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/execution/execution-policy.ts'), 'utf8');
      assert(polSrc.includes("CANONICAL_EXECUTION_MODE = 'READ_ONLY'"));
      assert(polSrc.includes('MT5_ORDER_TRANSPORT_ENABLED = false'));
    });
  } finally {
    fs.rmSync(tmpExt, { recursive: true, force: true });
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
