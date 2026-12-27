import { localStorage as importedStore } from './fake-storage';

declare const reasonFromElsewhere: string;
declare const brain: { host: 'device'; brainId: string };
declare function onChange(event: Event): void;

export function webStorageGlobals() {
  localStorage.getItem('ok-a-v1');
  sessionStorage.setItem('ok-a-v1', '1');
  return typeof localStorage === 'undefined';
}

export function webStorageMembers() {
  window.localStorage.getItem('ok-a-v1');
  globalThis.sessionStorage.removeItem('ok-a-v1');
  window?.localStorage?.setItem('ok-a-v1', '1');
  window['localStorage'].clear();
  window[`sessionStorage`].clear();
  parent.localStorage.key(0);
  const w = window;
  return w.localStorage.length;
}

export function webStorageHandedOn() {
  const { localStorage: store } = window;
  const { sessionStorage } = globalThis;
  const handles = { localStorage: store };
  return [sessionStorage, handles];
}

export function webStorageNamedAsStrings() {
  const area = 'localStorage';
  const present = 'sessionStorage' in window;
  return [window[area], present, Reflect.get(window, `localStorage`)];
}

export function webStorageEvents() {
  window.addEventListener('storage', onChange);
  window.removeEventListener('storage', onChange);
  window.onstorage = onChange;
  addEventListener('storage', onChange);
}

export const missingReason = { per: 'app' };
export const emptyReason = { per: 'app', because: '' };
export const blankReason = { per: 'app', because: '   ' };
export const computedReason = { per: 'app', because: reasonFromElsewhere };

export function localNamesThatShadowTheGlobals(localStorage: Storage) {
  localStorage.getItem('ok-a-v1');
  const sessionStorage = new Map<string, string>();
  sessionStorage.set('ok-a-v1', '1');
  return importedStore.getItem('ok-a-v1');
}

type StorageType = typeof localStorage;
interface StorageHolder {
  localStorage: StorageType;
  area: 'localStorage' | 'sessionStorage';
}

export function storageKindsNotYetInTheRule(holder: StorageHolder) {
  indexedDB.open('ok-db');
  caches.open('ok-cache');
  document.cookie = 'ok=1';
  navigator.storage.estimate();
  return holder;
}

export function adjacentShapesThatAreNotStorage() {
  const label = 'local';
  console.warn('localStorage is unavailable in this window');
  window.addEventListener('resize', onChange);
  window.sessionId.toString();
  const settings = { storage: 'disk', sessionStorageKey: 'x' };
  return [label, settings];
}

export const scopedName = { per: 'brain', brain };
export const statedReason = { per: 'app', because: 'one look for every brain and account' };

export function cursorsThatSafariRefuses(store: IDBObjectStore) {
  return [store.openCursor(null, 'nextunique'), store.openKeyCursor(null, 'prevunique')];
}

export function cursorsThatOpenEverywhere(store: IDBObjectStore) {
  const refused: IDBCursorDirection | 'nextunique' = 'prev';
  console.warn('a nextunique cursor does not open in Safari 26');
  return [store.openCursor(null, 'next'), store.openKeyCursor(null, refused)];
}
