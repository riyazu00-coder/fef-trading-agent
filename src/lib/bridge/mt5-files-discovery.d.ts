export interface Mt5FilesDiscoveryOptions {
  platform?: string;
  homeDir?: string;
  appData?: string;
  terminalId?: string;
  includeCommon?: boolean;
}

export interface Mt5ProvisionTargetOptions extends Mt5FilesDiscoveryOptions {
  targetDirectory?: string;
}

export interface Mt5ProvisionTargetResult {
  ok: boolean;
  targetDirs: string[];
  error?: string;
  candidates?: string[];
}

export const MT5_TERMINAL_HASH_REGEX: RegExp;
export const EXCLUDED_MT5_TERMINAL_DIRS: Set<string>;
export function isExistingDirectory(dirPath: string): boolean;
export function detectWindowsHashedTerminalFilesDirs(appData?: string, terminalId?: string): string[];
export function detectMt5FilesDirectories(options?: Mt5FilesDiscoveryOptions): string[];
export function resolveMt5ProvisionTargetDirectories(options?: Mt5ProvisionTargetOptions): Mt5ProvisionTargetResult;
