export const RUN_ID_PATTERN: RegExp;

export interface RecoveryEvent {
  runId: string;
  type: string;
  at: string | null;
  checkpoint: string | null;
  step?: string;
  resumedAt?: string | null;
}

export interface ParsedShiftLog {
  runIds: string[];
  window: { start: string | null; end: string | null };
  recoveryEvents: RecoveryEvent[];
}

export interface InventoryEntry {
  id: string | null;
  method: string;
  path: string;
  source: string | null;
  fixture: string | null;
  tested: boolean;
  control?: boolean;
  runId: string | null;
  status: string | null;
}

export interface CombinedReport {
  schemaVersion: number;
  generatedAt: string;
  sourceLog: string | null;
  sha: string | null;
  shas: string[];
  window: { start: string | null; end: string | null };
  counts: {
    runs: number;
    published: number;
    localOnly: number;
    stable: number;
    needsHuman: number;
    other: number;
    missing: number;
    discoveredRoutes: number;
    testedRoutes: number;
  };
  highlights: {
    bestRunId: string | null;
    bestRoute: string | null;
    bestP95Reduction: number | null;
    totalSqlSavedPerReq: number;
    prs: string[];
  };
  inventory: InventoryEntry[];
  recoveryEvents: RecoveryEvent[];
  missingRuns: Array<{ id: string; reason: string }>;
  runs: Array<Record<string, unknown>>;
  _logPath?: string | null;
}

export function assertValidRunId(id: string): string;
export function findLatestLog(runsRoot: string): Promise<string>;
export function parseShiftLog(text: string): ParsedShiftLog;
export function buildCombinedReport(options?: {
  runsRoot?: string;
  logPath?: string;
  runIds?: string[];
  now?: Date;
}): Promise<CombinedReport>;
export function stripInternalFields(combined: CombinedReport): Omit<CombinedReport, '_logPath'>;
export function defaultOutputPath(combined: CombinedReport, filename?: string): string | null;
