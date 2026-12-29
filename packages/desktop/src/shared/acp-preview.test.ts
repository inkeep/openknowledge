import { expect, test } from 'vitest';
import { acpPreviewPolicy, offersAcpPreview } from './acp-preview.ts';

test.each([null, 'stable', 'cloud'] as const)(
  'distribution %s cannot enable preview chats',
  (rawVariant) => {
    const policy = acpPreviewPolicy({ purpose: 'distribution', rawVariant });
    expect(offersAcpPreview(policy, '1')).toBe(false);
  },
);

test('Beta requires opt-in at launch', () => {
  const policy = acpPreviewPolicy({ purpose: 'distribution', rawVariant: 'beta' });
  expect(offersAcpPreview(policy, undefined)).toBe(false);
  expect(offersAcpPreview(policy, '0')).toBe(false);
  expect(offersAcpPreview(policy, '1')).toBe(true);
});

test('QA offers the action while local builds can opt in at launch', () => {
  const build = { purpose: 'local', rawVariant: null } as const;
  expect(offersAcpPreview(acpPreviewPolicy({ ...build, purpose: 'isolated-qa' }), undefined)).toBe(
    true,
  );
  expect(offersAcpPreview(acpPreviewPolicy(build), undefined)).toBe(false);
  expect(offersAcpPreview(acpPreviewPolicy(build), '1')).toBe(true);
});
