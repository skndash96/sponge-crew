import type { CombinedReport } from './shift-report.mjs';

export function renderReport(report: Record<string, unknown>, options?: { icon?: string }): string;
export function renderCombinedReport(combined: CombinedReport, options?: { icon?: string }): string;
