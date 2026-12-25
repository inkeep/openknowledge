import { randomUUID } from 'node:crypto';
import { Session } from 'node:inspector/promises';
import { parseDocId, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { SOCKET_EDITOR_WRITER } from './socket-context.test-helper.ts';
import { createTypingTally } from './typing-tally.ts';

const counter = new URL('./typing-tally.ts', import.meta.url).href;

function paragraphs(count: number): Y.XmlElement[] {
  return Array.from({ length: count }, () => {
    const element = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.insert(0, 'a line');
    element.insert(0, [text]);
    return element;
  });
}

function pageOf(count: number): Y.Doc {
  const page = new Y.Doc();
  page.getXmlFragment('default').insert(0, [new Y.XmlElement('list'), ...paragraphs(count)]);
  return page;
}

type Edit = (body: Y.XmlFragment) => void;

test('counting takes work in proportion to the change, never to the page, and stops at a limit', async ({
  onTestFinished,
}) => {
  const silent = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: silent,
    warn: silent,
    info: silent,
    debug: silent,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const measureWork = await startWorkProfiler(Session, (url) => url === counter);
  const workToCount = async (page: Y.Doc, edit: Edit, meanwhile: Edit = () => {}) => {
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(page));
    const before = Y.encodeStateVector(local);
    edit(local.getXmlFragment('default'));
    const update = Y.decodeUpdate(Y.encodeStateAsUpdate(local, before));
    meanwhile(page.getXmlFragment('default'));
    const tally = createTypingTally('brain');
    const doc = parseDocId(randomUUID());
    const { work } = await measureWork(() =>
      tally({ document: page, doc, writer: SOCKET_EDITOR_WRITER, update }),
    );
    return work;
  };

  const typeLetter: Edit = (body) =>
    ((body.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'x');
  await workToCount(pageOf(1), typeLetter);
  expect(await workToCount(pageOf(5_000), typeLetter)).toBe(
    await workToCount(pageOf(50), typeLetter),
  );

  const fillList =
    (count: number): Edit =>
    (body) =>
      (body.get(0) as Y.XmlElement).insert(0, paragraphs(count));
  const removeList: Edit = (body) => body.delete(0, 1);
  const small = await workToCount(pageOf(1), fillList(100), removeList);
  const large = await workToCount(pageOf(1), fillList(1_600), removeList);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((1_600 / 100) ** 1.5);

  const longList = (count: number): Y.Doc => {
    const page = pageOf(0);
    fillList(count)(page.getXmlFragment('default'));
    return page;
  };
  const longText = (count: number): Y.Doc => {
    const page = pageOf(1);
    ((page.getXmlFragment('default').get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(
      0,
      'ab'.repeat(count),
    );
    return page;
  };
  const deleteEverySecondLetter: Edit = (body) => {
    const text = (body.get(1) as Y.XmlElement).get(0) as Y.XmlText;
    text.applyDelta(
      Array.from({ length: text.length }, (_, at) =>
        at % 2 === 0 ? { retain: 1 } : { delete: 1 },
      ),
    );
  };
  const largeChanges: ((count: number) => [Y.Doc, Edit])[] = [
    (count) => [longList(count), removeList],
    (count) => [longText(count), deleteEverySecondLetter],
    (count) => [pageOf(0), fillList(count)],
  ];
  for (const change of largeChanges) {
    const pastTheLimit = await workToCount(...change(6_000));
    const farPastTheLimit = await workToCount(...change(18_000));
    expect(farPastTheLimit / pastTheLimit, `${pastTheLimit} to ${farPastTheLimit}`).toBeLessThan(
      1.1,
    );
  }
});
