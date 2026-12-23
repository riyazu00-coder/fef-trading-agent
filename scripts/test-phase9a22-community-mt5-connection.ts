/**
 * FEF CORTEX — PHASE 9A.22 COMMUNITY MT5 AUTO-DISCOVERY & CONNECTION SUITE
 *
 * Isolated unit/mock tests covering all 13 truthful connection states,
 * multi-terminal discovery (standard/custom/portable), EA hash verification,
 * zero credential exposure, no false CONNECTED reporting, and READ_ONLY lock.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  discoverCommunityMt5Terminals,
  evaluateMt5ConnectionState,
} from '../src/lib/bridge/community-mt5-discovery';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

function makeHashedTerminal(appData: string, hash: string, originDir: string, eaBytes?: Buffer) {
  const dataDir = path.join(appData, 'MetaQuotes', 'Terminal', hash);
  const expDir = path.join(dataDir, 'MQL5', 'Experts');
  const filesDir = path.join(dataDir, 'MQL5', 'Files');
  fs.mkdirSync(expDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'origin.txt'), Buffer.from('\ufeff' + originDir, 'utf16le'));
  if (eaBytes) {
    fs.writeFileSync(path.join(expDir, 'FEF_HTTP_Bridge.ex5'), eaBytes);
  }
  return { dataDir, expDir, filesDir };
}

function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9A.22 COMMUNITY MT5 CONNECTION SUITE');
  console.log('================================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a22-'));
  const fakeAppData = path.join(tmpRoot, 'AppData', 'Roaming');
  const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const fakeEa = Buffer.from('FAKE_EA_RELEASE_BYTES_9A22');
  const fakeEaSha = crypto.createHash('sha256').update(fakeEa).digest('hex');

  try {
    // Prepare excluded Common & Community dirs (must be ignored)
    fs.mkdirSync(path.join(fakeAppData, 'MetaQuotes', 'Terminal', 'Common', 'MQL5', 'Experts'), { recursive: true });
    fs.mkdirSync(path.join(fakeAppData, 'MetaQuotes', 'Terminal', 'Community', 'MQL5', 'Experts'), { recursive: true });

    // Custom terminal A with verified EA
    makeHashedTerminal(fakeAppData, hashA, 'D:\\CustomMT5\\TerminalA', fakeEa);

    // Custom terminal B without EA
    makeHashedTerminal(fakeAppData, hashB, 'E:\\OtherBrokerMT5\\TerminalB');

    // Portable terminal C
    const portableDir = path.join(tmpRoot, 'PortableMT5');
    fs.mkdirSync(path.join(portableDir, 'MQL5', 'Experts'), { recursive: true });
    fs.writeFileSync(path.join(portableDir, 'terminal64.exe'), 'stub');
    fs.writeFileSync(path.join(portableDir, 'MQL5', 'Experts', 'FEF_HTTP_Bridge.ex5'), Buffer.from('CUSTOM_MODIFIED_EA'));

    test('1. Discovers hashed custom + portable terminals and excludes Common/Community', () => {
      const res = discoverCommunityMt5Terminals({
        platform: 'win32',
        appData: fakeAppData,
        customInstallDirs: [portableDir],
        expectedEaSha256: fakeEaSha,
      });
      assert.strictEqual(res.terminals.length, 3);
      assert.strictEqual(res.selectionAmbiguous, true);
      assert.strictEqual(res.selectedTerminalId, null);
      const tA = res.terminals.find((t) => t.terminalId === hashA.toUpperCase())!;
      assert.strictEqual(tA.eaInstalled, true);
      assert.strictEqual(tA.eaMatchesRelease, true);
      assert.strictEqual(tA.eaStatus, 'VERIFIED_RELEASE');
      const tB = res.terminals.find((t) => t.terminalId === hashB.toUpperCase())!;
      assert.strictEqual(tB.eaInstalled, false);
      assert.strictEqual(tB.eaStatus, 'NOT_INSTALLED');
      const tP = res.terminals.find((t) => t.installType === 'PORTABLE')!;
      assert.strictEqual(tP.eaInstalled, true);
      assert.strictEqual(tP.eaMatchesRelease, false);
      assert.strictEqual(tP.eaStatus, 'INSTALLED_CUSTOM_OR_MODIFIED');
    });

    test('2. Explicit terminal selection resolves multi-terminal ambiguity safely', () => {
      const res = discoverCommunityMt5Terminals({
        platform: 'win32',
        appData: fakeAppData,
        selectedTerminalId: hashA,
        expectedEaSha256: fakeEaSha,
      });
      assert.strictEqual(res.selectionAmbiguous, false);
      assert.strictEqual(res.selectedTerminalId, hashA.toUpperCase());
    });

    test('3. Empty discovery reports MT5_NOT_INSTALLED (never CONNECTED)', () => {
      const ev = evaluateMt5ConnectionState({ terminals: [] });
      assert.strictEqual(ev.state, 'MT5_NOT_INSTALLED');
      assert.strictEqual(ev.connected, false);
      assert.strictEqual(ev.operatingMode, 'READ_ONLY');
    });

    test('4. Multiple terminals without selection reports MULTIPLE_TERMINALS_DETECTED', () => {
      const disc = discoverCommunityMt5Terminals({ platform: 'win32', appData: fakeAppData, expectedEaSha256: fakeEaSha });
      const ev = evaluateMt5ConnectionState({ terminals: disc.terminals });
      assert.strictEqual(ev.state, 'MULTIPLE_TERMINALS_DETECTED');
      assert.strictEqual(ev.connected, false);
    });

    test('5. Missing EA reports BRIDGE_NOT_INSTALLED', () => {
      const disc = discoverCommunityMt5Terminals({ platform: 'win32', appData: fakeAppData, selectedTerminalId: hashB, expectedEaSha256: fakeEaSha });
      const ev = evaluateMt5ConnectionState({ terminals: disc.terminals, selectedTerminalId: hashB });
      assert.strictEqual(ev.state, 'BRIDGE_NOT_INSTALLED');
      assert.strictEqual(ev.connected, false);
    });

    test('6. Offline / missing layers accurately report truthful states', () => {
      const disc = discoverCommunityMt5Terminals({ platform: 'win32', appData: fakeAppData, selectedTerminalId: hashA, expectedEaSha256: fakeEaSha });
      const base = { terminals: disc.terminals, selectedTerminalId: hashA };

      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: false }).state, 'MT5_NOT_RUNNING');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: false }).state, 'BRIDGE_OFFLINE');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: true, brokerConnected: false }).state, 'MT5_NOT_LOGGED_IN');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: true, brokerConnected: true, eaHeartbeatFresh: false }).state, 'EA_NOT_ATTACHED');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: true, brokerConnected: true, eaHeartbeatFresh: true, connectorOnline: false }).state, 'CONNECTOR_OFFLINE');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: true, brokerConnected: true, eaHeartbeatFresh: true, connectorOnline: true, cortexApiOnline: false }).state, 'CORTEX_API_OFFLINE');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, terminalProcessRunning: true, bridgeOnline: true, brokerConnected: true, eaHeartbeatFresh: true, connectorOnline: true, cortexApiOnline: true, liveQuotesAvailable: true, quoteAgeMs: 25000 }).state, 'TELEMETRY_STALE');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, configRequired: true }).state, 'CONNECTION_CONFIG_REQUIRED');
      assert.strictEqual(evaluateMt5ConnectionState({ ...base, recovering: true }).state, 'RECOVERING');
    });

    test('7. CONNECTED reported ONLY when every required layer is healthy & fresh', () => {
      const disc = discoverCommunityMt5Terminals({ platform: 'win32', appData: fakeAppData, selectedTerminalId: hashA, expectedEaSha256: fakeEaSha });
      const ev = evaluateMt5ConnectionState({
        terminals: disc.terminals,
        selectedTerminalId: hashA,
        terminalProcessRunning: true,
        brokerConnected: true,
        eaHeartbeatFresh: true,
        bridgeOnline: true,
        connectorOnline: true,
        cortexApiOnline: true,
        liveQuotesAvailable: true,
        quoteAgeMs: 1200,
      });
      assert.strictEqual(ev.state, 'CONNECTED');
      assert.strictEqual(ev.connected, true);
      assert.strictEqual(ev.operatingMode, 'READ_ONLY');
      assert.strictEqual(ev.isExecutable, false);
      assert.strictEqual(ev.steps.length, 10);
      assert(ev.steps.every((s) => s.status === 'COMPLETE'));
    });

    test('8. Unknown selectedTerminalId fails safely to CONNECTION_CONFIG_REQUIRED', () => {
      const disc = discoverCommunityMt5Terminals({ platform: 'win32', appData: fakeAppData, expectedEaSha256: fakeEaSha });
      const ev = evaluateMt5ConnectionState({ terminals: disc.terminals, selectedTerminalId: 'NONEXISTENT-999' });
      assert.strictEqual(ev.state, 'CONNECTION_CONFIG_REQUIRED');
      assert.strictEqual(ev.connected, false);
    });

    test('9. No credential leakage in API route & GLOBAL_READ_ONLY_LOCK active', () => {
      const routeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/bridge/discovery/route.ts'), 'utf8');
      const codeOnly = routeSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      assert.strictEqual(/password|brokerPass|accountLogin/i.test(codeOnly), false);
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
