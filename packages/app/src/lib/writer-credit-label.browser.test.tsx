import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { Messages } from '@lingui/core';
import { expect, onTestFinished, test } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { i18n } from '@/lib/i18n';
import arabicCatalog from '@/locales/ar/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { messageContent, messageText } from './named-message';
import { brainWriterCreditLabel, writerCreditLabel } from './writer-credit-label';

const alex: User = { id: 'usr_alex', name: 'Alex', image: null, email: 'alex@example.com' };
const unnamed: User = { ...alex, name: '' };

const direct: WriterCredit = { createdBy: alex, actor: null };
const claude: WriterCredit = { createdBy: alex, actor: { name: 'Claude' } };
const unnamedAgent: WriterCredit = { createdBy: alex, actor: { name: 'Agent' } };

test('a credit names the person, their agent as theirs, or the software that wrote alone', () => {
  const credits: Record<string, WriterCredit> = {
    Alex: direct,
    "Alex's Claude": claude,
    "Alex's agent": unnamedAgent,
    Someone: { createdBy: unnamed, actor: null },
    "Someone's agent": { createdBy: unnamed, actor: { name: 'Claude' } },
    'File System': { createdBy: null, actor: { name: 'File System' } },
    'An agent': { createdBy: null, actor: { name: 'Agent' } },
    Unknown: { createdBy: null, actor: null },
  };

  expect(Object.values(credits).map((credit) => messageText(writerCreditLabel(credit)))).toEqual(
    Object.keys(credits),
  );
});

test('a translation can put the software before the person', () => {
  onTestFinished(() => i18n.activate(FALLBACK_LOCALE));
  i18n.load('ar', arabicCatalog.messages as unknown as Messages);
  i18n.activate('ar');

  expect(messageText(writerCreditLabel(claude))).toMatch(/^Claude .+ Alex$/);
  expect(messageText(writerCreditLabel(unnamedAgent))).toMatch(/^[^A-Za-z]+ Alex$/);
});

test('the person and the software are each set apart as a name, so neither reorders the sentence', () => {
  const { container } = renderWithI18n(<p>{messageContent(writerCreditLabel(claude))}</p>);

  expect(container.textContent).toBe("Alex's Claude");
  expect(
    [...container.querySelectorAll('[data-slot="entity-name"]')].map((node) => node.textContent),
  ).toEqual(['Alex', 'Claude']);
});

test('an agent is named as its person’s only on a Cloud brain, where other people write too', () => {
  const labels = () =>
    [direct, claude, unnamedAgent].map((credit) => messageText(brainWriterCreditLabel(credit)));
  expect(labels()).toEqual(['Alex', 'Claude', 'An agent']);

  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  expect(labels()).toEqual(['Alex', "Alex's Claude", "Alex's agent"]);
});
