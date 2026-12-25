export interface ReportBugPrefill {
  readonly text: string;
  readonly onShown?: () => void;
}

let pendingPrefill: ReportBugPrefill | null = null;

export function setReportBugPrefill(text: string, onShown?: () => void): void {
  pendingPrefill = { text, onShown };
}

export function takeReportBugPrefill(): ReportBugPrefill | null {
  const value = pendingPrefill;
  pendingPrefill = null;
  return value;
}
