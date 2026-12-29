import { expect, test } from 'vitest';
import { acpPreviewOptions, supportsAcpPreview } from './acp-preview.ts';

test.each([null, 'stable', 'cloud'] as const)(
  'distribution %s cannot enable preview chats',
  (rawVariant) => {
    const available = supportsAcpPreview({ purpose: 'distribution', rawVariant });
    expect(acpPreviewOptions(available, '1')).toEqual({
      acpPreviewAvailable: false,
      acpPreviewDefault: false,
    });
  },
);

test.each([
  { purpose: 'distribution', rawVariant: 'beta' },
  { purpose: 'isolated-qa', rawVariant: null },
  { purpose: 'local', rawVariant: null },
  { purpose: 'local-dev', rawVariant: null },
] as const)('$purpose offers one-off chats and only defaults to v2 with the flag', (build) => {
  const available = supportsAcpPreview(build);
  for (const flag of [undefined, '0', 'true', '1']) {
    expect(acpPreviewOptions(available, flag)).toEqual({
      acpPreviewAvailable: true,
      acpPreviewDefault: flag === '1',
    });
  }
});
