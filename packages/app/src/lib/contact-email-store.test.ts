import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import {
  CONTACT_EMAIL_MAX_LENGTH,
  commitContactEmail,
  createContactEmailStore,
  DEFAULT_CONTACT_EMAIL_STATE,
} from './contact-email-store';

const ADDRESS_WHILE_SIGNED_OUT = 'ok-contact-email-v1';
const STORED = JSON.stringify({ email: 'me@example.com' });

beforeEach(() => {
  installWebStorageInNode();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the remembered contact address while signed out', () => {
  test('a ticked box keeps the trimmed address alone under the app-wide name, and an unticked one forgets it', () => {
    const store = createContactEmailStore();
    commitContactEmail(true, '  me@example.com  ', store);
    expect(store.getSnapshot().email).toBe('me@example.com');
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem(ADDRESS_WHILE_SIGNED_OUT)).toBe(STORED);

    commitContactEmail(false, 'me@example.com', store);
    expect(store.getSnapshot().email).toBeNull();
    expect(createContactEmailStore().getSnapshot()).toEqual(DEFAULT_CONTACT_EMAIL_STATE);
  });

  test('blank and over-long addresses are not kept', () => {
    const store = createContactEmailStore();
    for (const email of ['   ', 'x'.repeat(CONTACT_EMAIL_MAX_LENGTH + 1)]) store.remember(email);
    expect(store.getSnapshot().email).toBeNull();
  });

  test('a stored value that holds no address, or is not JSON, reads as no address', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const stored of [JSON.stringify({ email: 42 }), 'null', '{not json']) {
      localStorage.setItem(ADDRESS_WHILE_SIGNED_OUT, stored);
      expect(createContactEmailStore().getSnapshot()).toEqual(DEFAULT_CONTACT_EMAIL_STATE);
    }
  });

  test('is kept in memory when the browser refuses to store it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    const store = createContactEmailStore();
    store.remember('me@example.com');
    expect(store.getSnapshot().email).toBe('me@example.com');
    expect(localStorage.getItem(ADDRESS_WHILE_SIGNED_OUT)).toBeNull();
  });

  test('subscribers hear real changes only', () => {
    const store = createContactEmailStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls++;
    });
    store.remember('me@example.com');
    store.remember('me@example.com');
    store.forget();
    store.forget();
    unsubscribe();
    store.remember('other@example.com');
    expect(calls).toBe(2);
  });
});
