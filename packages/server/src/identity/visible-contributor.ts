import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type VisibleUser,
  visibleUser,
  type WriterCredit,
} from '@inkeep/openknowledge-core/public-api/schemas';

interface Reader {
  readonly id: string;
  readonly standing: 'member' | 'guest';
}
const readers = new AsyncLocalStorage<Reader>();

export function withContributorReader<T>(reader: Reader, read: () => T): T {
  return readers.run(reader, read);
}

export function visibleContributor(person: VisibleUser): VisibleUser {
  const reader = readers.getStore();
  if (!reader || reader.standing === 'member') return person;
  return visibleUser(person, reader.standing, reader.id === person.id ? 'self' : 'other');
}

export function visibleCredit(credit: WriterCredit): WriterCredit {
  return credit.createdBy ? { ...credit, createdBy: visibleContributor(credit.createdBy) } : credit;
}
