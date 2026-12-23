/**
 * FEF TRADING SOLUTIONS — SHARED MT5 FILES DIRECTORY DISCOVERY
 *
 * Single source of truth used by both JavaScript scripts (scripts/fef-device-identity.js)
 * and TypeScript server modules (src/lib/bridge/device-identity.ts).
 *
 * Guarantees:
 * - Detects Windows MT5 terminal-specific hashed directories under:
 *   %APPDATA%\MetaQuotes\Terminal\<32-hex-hash>\MQL5\Files
 * - Explicitly excludes Common and Community directories from hashed discovery.
 * - Preserves macOS Wine and Windows Program Files / Common\Files supported paths.
 * - Deterministic sorted ordering and case-insensitive Windows deduplication.
 * - Fails closed on ambiguous multi-terminal Windows hosts unless explicitly pinned.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MT5_TERMINAL_HASH_REGEX = /^[0-9a-f]{32}$/i;
const EXCLUDED_MT5_TERMINAL_DIRS = new Set(['common', 'community']);

/**
 * Checks whether a path exists and is a directory.
 * @param {string} dirPath
 * @returns {boolean}
 */
function isExistingDirectory(dirPath) {
  try {
    return Boolean(dirPath && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory());
  } catch {
    return false;
  }
}

/**
 * Detects Windows MT5 terminal-specific hashed MQL5/Files directories under
 * %APPDATA%\MetaQuotes\Terminal\*\MQL5\Files, excluding Common and Community.
 *
 * @param {string} [appData]
 * @param {string} [terminalId] - Optional specific 32-hex MT5 terminal hash filter
 * @returns {string[]}
 */
function detectWindowsHashedTerminalFilesDirs(appData, terminalId) {
  if (!appData) return [];

  const terminalRoot = path.join(appData, 'MetaQuotes', 'Terminal');
  if (!isExistingDirectory(terminalRoot)) {
    return [];
  }

  const normalizedFilter = typeof terminalId === 'string' && terminalId.trim()
    ? terminalId.trim().toLowerCase()
    : null;

  let entries = [];
  try {
    entries = fs.readdirSync(terminalRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const name = entry.name;
    const lowerName = name.toLowerCase();

    if (EXCLUDED_MT5_TERMINAL_DIRS.has(lowerName)) continue;
    if (!MT5_TERMINAL_HASH_REGEX.test(name)) continue;
    if (normalizedFilter && lowerName !== normalizedFilter) continue;

    const mql5FilesDir = path.join(terminalRoot, name, 'MQL5', 'Files');
    if (isExistingDirectory(mql5FilesDir)) {
      matches.push(path.resolve(mql5FilesDir));
    }
  }

  matches.sort((a, b) => a.localeCompare(b));
  return matches;
}

/**
 * Detects known MetaTrader 5 MQL5/Files directories on the host workstation.
 *
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {string} [options.homeDir]
 * @param {string} [options.appData]
 * @param {string} [options.terminalId]
 * @param {boolean} [options.includeCommon]
 * @returns {string[]}
 */
function detectMt5FilesDirectories(options = {}) {
  const dirs = [];
  const seen = new Set();
  const platform = options.platform || process.platform;
  const home = options.homeDir || os.homedir();
  const appData = options.appData !== undefined ? options.appData : process.env.APPDATA;
  const terminalId = (options.terminalId || process.env.FEF_MT5_TERMINAL_ID || '').trim();
  const includeCommon = options.includeCommon !== false;

  const addDir = (candidate) => {
    if (!candidate || !isExistingDirectory(candidate)) return;
    const resolved = path.resolve(candidate);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(resolved);
    }
  };

  // 1. macOS Wine prefix standard installation paths
  if (!options.platform || platform === 'darwin') {
    const macWineFiles = path.join(
      home,
      'Library/Application Support/net.metaquotes.wine.metatrader5/drive_c/Program Files/MetaTrader 5/MQL5/Files'
    );
    addDir(macWineFiles);

    if (includeCommon) {
      const macWineCommonFiles = path.join(
        home,
        'Library/Application Support/net.metaquotes.wine.metatrader5/drive_c/users/user/AppData/Roaming/MetaQuotes/Terminal/Common/Files'
      );
      addDir(macWineCommonFiles);
    }
  }

  // 2. Native Windows standard paths
  if (platform === 'win32') {
    const hashedDirs = detectWindowsHashedTerminalFilesDirs(appData, terminalId);
    for (const dir of hashedDirs) {
      addDir(dir);
    }

    if (!terminalId) {
      const winProgFiles = 'C:\\Program Files\\MetaTrader 5\\MQL5\\Files';
      addDir(winProgFiles);
    }

    if (includeCommon && !terminalId && appData) {
      const winCommon = path.join(appData, 'MetaQuotes', 'Terminal', 'Common', 'Files');
      addDir(winCommon);
    }
  }

  return dirs;
}

/**
 * Resolves exact provisioning target directories safely, avoiding unrelated terminals.
 *
 * @param {object} [options]
 * @param {string} [options.targetDirectory]
 * @param {string} [options.terminalId]
 * @param {string} [options.platform]
 * @param {string} [options.appData]
 * @param {string} [options.homeDir]
 * @returns {{ ok: boolean, targetDirs: string[], error?: string, candidates?: string[] }}
 */
function resolveMt5ProvisionTargetDirectories(options = {}) {
  if (options.targetDirectory) {
    return { ok: true, targetDirs: [path.resolve(options.targetDirectory)] };
  }

  const platform = options.platform || process.platform;
  const appData = options.appData !== undefined ? options.appData : process.env.APPDATA;
  const terminalId = (options.terminalId || process.env.FEF_MT5_TERMINAL_ID || '').trim();

  if (platform === 'win32') {
    const hashedDirs = detectWindowsHashedTerminalFilesDirs(appData, terminalId);

    if (terminalId) {
      if (hashedDirs.length === 0) {
        return {
          ok: false,
          targetDirs: [],
          error: `TERMINAL_NOT_FOUND: No MQL5/Files directory found for terminal ID '${terminalId}'.`,
        };
      }
      return { ok: true, targetDirs: hashedDirs };
    }

    if (hashedDirs.length > 1) {
      return {
        ok: false,
        targetDirs: [],
        candidates: hashedDirs,
        error: `AMBIGUOUS_MT5_TERMINALS: Found ${hashedDirs.length} MT5 terminal directories. Specify targetDirectory or FEF_MT5_TERMINAL_ID to avoid writing credentials into unrelated terminals.`,
      };
    }

    if (hashedDirs.length === 1) {
      // Strictly isolate provisioning into the single detected terminal sandbox
      return { ok: true, targetDirs: hashedDirs };
    }

    const fallbackDirs = detectMt5FilesDirectories({
      platform,
      homeDir: options.homeDir,
      appData,
      includeCommon: true,
    });
    if (fallbackDirs.length === 0) {
      return {
        ok: false,
        targetDirs: [],
        error: 'NO_MT5_FILES_FOUND: Could not detect any MQL5/Files directory.',
      };
    }
    return { ok: true, targetDirs: fallbackDirs };
  }

  const detectedDirs = detectMt5FilesDirectories({
    platform,
    homeDir: options.homeDir,
    appData,
    terminalId,
    includeCommon: true,
  });

  if (detectedDirs.length === 0) {
    return {
      ok: false,
      targetDirs: [],
      error: 'NO_MT5_FILES_FOUND: Could not detect any MQL5/Files directory.',
    };
  }

  return { ok: true, targetDirs: detectedDirs };
}

module.exports = {
  MT5_TERMINAL_HASH_REGEX,
  EXCLUDED_MT5_TERMINAL_DIRS,
  isExistingDirectory,
  detectWindowsHashedTerminalFilesDirs,
  detectMt5FilesDirectories,
  resolveMt5ProvisionTargetDirectories,
};
