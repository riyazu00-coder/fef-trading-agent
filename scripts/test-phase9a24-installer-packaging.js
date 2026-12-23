#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.24 PORTABLE INSTALLER PACKAGING SUITE
 *
 * Verifies the actual built artifact under dist/installer/:
 * - ZIP exists, non-empty, SHA-256 matches .sha256 & manifest.json
 * - Zero secrets/env/identity/db files included in manifest
 * - All required runtime & Windows setup scripts included
 * - install-fef-cortex.ps1 supports FIRST_INSTALL / REPAIR / UPGRADE / VERIFY_ONLY
 * - READ_ONLY invariant preserved
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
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
  console.log('FEF CORTEX: PHASE 9A.24 PORTABLE INSTALLER PACKAGING SUITE');
  console.log('================================================================\n');

  const outDir = path.resolve(process.cwd(), 'dist/installer');
  const manifestPath = path.join(outDir, 'manifest.json');
  const zipPath = path.join(outDir, 'FEF-Cortex-Windows-Setup-v1.0.0.zip');
  const shaPath = `${zipPath}.sha256`;

  test('1. Installer ZIP, .sha256, and manifest.json exist and are non-empty', () => {
    assert(fs.existsSync(zipPath), 'Missing ZIP artifact');
    assert(fs.existsSync(shaPath), 'Missing .sha256 checksum file');
    assert(fs.existsSync(manifestPath), 'Missing manifest.json');
    assert(fs.statSync(zipPath).size > 10000, 'ZIP artifact unexpectedly small');
  });

  test('2. SHA-256 checksum matches actual ZIP bytes and manifest.json', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
    const shaFile = fs.readFileSync(shaPath, 'utf8').trim();
    assert.strictEqual(actualSha, manifest.sha256, 'Manifest SHA mismatch');
    assert(shaFile.startsWith(actualSha), '.sha256 file mismatch');
    assert.strictEqual(manifest.sizeBytes, fs.statSync(zipPath).size);
  });

  test('3. Manifest contains zero forbidden secret/env/identity/db files', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(manifest.zeroSecretsBundled, true);
    assert.strictEqual(manifest.operatingMode, 'READ_ONLY');
    for (const f of manifest.files) {
      assert.strictEqual(/\.env($|\.)|device-identity\.json|fef_bridge_token\.txt|\.db$|\.sqlite|\.pem$|\.key$/i.test(f.path), false, `Forbidden file: ${f.path}`);
      assert(/^[0-9a-f]{64}$/.test(f.sha256), `Invalid sha256 for ${f.path}`);
    }
  });

  test('4. Manifest includes all required Windows setup & core runtime scripts', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const paths = new Set(manifest.files.map((f) => f.path));
    for (const req of [
      'scripts/windows/install-fef-cortex.ps1',
      'scripts/windows/setup-mt5-autostart.ps1',
      'scripts/windows/start-cortex-api.ps1',
      'scripts/windows/start-mt5-supervisor.ps1',
      'scripts/windows/status-mt5-supervisor.ps1',
      'scripts/fef-bridge-supervisor.js',
      'scripts/mt5-http-bridge-service.js',
      'scripts/fef-local-connector-agent.js',
      'src/lib/bridge/mt5-files-discovery.js',
    ]) {
      assert(paths.has(req), `Missing ${req} in installer manifest`);
    }
  });

  test('5. install-fef-cortex.ps1 supports FIRST_INSTALL / REPAIR / UPGRADE / VERIFY_ONLY', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/install-fef-cortex.ps1'), 'utf8');
    for (const m of ['FIRST_INSTALL', 'REPAIR', 'UPGRADE', 'VERIFY_ONLY']) {
      assert(src.includes(`"${m}"`), `Missing mode ${m}`);
    }
    assert.strictEqual(/PLACE_ORDER|OrderSend/i.test(src), false);
    assert.strictEqual(/-Verb\s+RunAs/i.test(src), false);
  });

  test('6. Packager script enforces forbidden secret exclusion & READ_ONLY', () => {
    const pkgSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/build-portable-installer.ps1'), 'utf8');
    assert(pkgSrc.includes('SECURITY_ABORT'));
    assert(pkgSrc.includes('READ_ONLY'));
    assert(pkgSrc.includes('Compress-Archive'));
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
