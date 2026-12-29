import { assert, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

test('reading empty attributes does not allocate a Map for every node in a page', () => {
  const doc = new Y.Doc({ gc: false });
  const page = doc.getXmlFragment('default');
  const row = new Y.XmlElement('tableRow');
  const cell = new Y.XmlElement('tableCell');
  page.insert(0, [row]);
  row.insert(0, [cell]);

  const before = Y.snapshot(doc);
  expect(cell.getAttributes()).toEqual({});
  expect(cell.getAttributes(before)).toEqual({});
  expect(cell.getAttribute('align')).toBeUndefined();
  expect(cell.hasAttribute('align')).toBe(false);
  cell.removeAttribute('align');
  expect(Object.values(cell).some((value) => value instanceof Map)).toBe(false);

  cell.setAttribute('align', 'left');
  const aligned = Y.snapshot(doc);
  cell.removeAttribute('align');
  expect(cell.getAttributes()).toEqual({});
  expect(cell.getAttributes(before)).toEqual({});
  expect(cell.getAttributes(aligned)).toEqual({ align: 'left' });
  expect(row.getAttributes()).toEqual({});
  doc.destroy();
});

test('deleting a row keeps empty cells light while undo retains the row', () => {
  const doc = new Y.Doc();
  const page = doc.getXmlFragment('default');
  const row = new Y.XmlElement('tableRow');
  const empty = new Y.XmlElement('tableCell');
  const aligned = new Y.XmlElement('tableCell');
  aligned.setAttribute('align', 'right');
  row.insert(0, [empty, aligned]);
  page.insert(0, [row]);
  const undo = new Y.UndoManager(page);
  page.delete(0, 1);
  expect(Object.values(empty).some((value) => value instanceof Map)).toBe(false);
  undo.undo();
  const restored = page.get(0);
  assert(restored instanceof Y.XmlElement);
  const last = restored.get(1);
  assert(last instanceof Y.XmlElement);
  expect(last.getAttribute('align')).toBe('right');
  undo.destroy();
  doc.destroy();
});

test('collecting deleted attributes releases their map', () => {
  const doc = new Y.Doc();
  const page = doc.getXmlFragment('default');
  const cell = new Y.XmlElement('tableCell');
  cell.setAttribute('align', 'left');
  page.insert(0, [cell]);
  page.delete(0, 1);
  expect(Object.values(cell).some((value) => value instanceof Map)).toBe(false);
  doc.destroy();
});

test('late subscriptions see only their own changes and preserve ancestor events', () => {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const page = doc.getXmlFragment('default');
  const block = new Y.XmlElement('paragraph');
  const text = new Y.XmlText('Before');
  page.insert(0, [block]);
  block.insert(0, [text]);
  const peer = new Y.Doc();
  peer.clientID = 2;
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const remote = peer.getXmlFragment('default').get(0);
  assert(remote instanceof Y.XmlElement);

  const direct = vi.fn();
  const deep = vi.fn();
  const handlerCount = (type: Y.XmlFragment) =>
    Object.values(type).filter(
      (value: unknown) =>
        value !== null && typeof value === 'object' && 'l' in value && Array.isArray(value.l),
    ).length;
  expect(handlerCount(block)).toBe(0);
  expect(handlerCount(page)).toBe(0);
  block.observe(direct);
  page.observeDeep(deep);
  expect(handlerCount(block)).toBe(1);
  expect(handlerCount(page)).toBe(1);
  text.insert(6, '!');
  expect(direct).not.toHaveBeenCalled();
  expect(deep).toHaveBeenCalledOnce();
  remote.setAttribute('align', 'center');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  expect(block.getAttribute('align')).toBe('center');
  expect(direct).toHaveBeenCalledOnce();
  expect(deep).toHaveBeenCalledTimes(2);

  block.unobserve(direct);
  page.unobserveDeep(deep);
  block.removeAttribute('align');
  expect(direct).toHaveBeenCalledOnce();
  expect(deep).toHaveBeenCalledTimes(2);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  expect(peer.getXmlFragment('default').toString()).toBe(page.toString());
  peer.destroy();
  doc.destroy();
});

test('a root map first requested after replay keeps its keys and accepts writes', () => {
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  doc.clientID = 1;
  peer.clientID = 2;
  doc.getMap('properties').set('status', 'draft');
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const properties = peer.getMap('properties');
  expect(properties.get('status')).toBe('draft');
  properties.set('status', 'published');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  expect(doc.getMap('properties').get('status')).toBe('published');
  peer.destroy();
  doc.destroy();
});
