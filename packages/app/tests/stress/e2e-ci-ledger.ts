interface E2eCiLedgerEntry {
  file: string;
  reason: string;
  evidence: string;
  permanent?: true;
}

export const E2E_CI_EXCLUSIONS: readonly E2eCiLedgerEntry[] = [];
