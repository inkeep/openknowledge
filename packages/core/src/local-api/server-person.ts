import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { personName } from '../settings/list.ts';
import { localServer } from './admission.ts';

export const SERVER_PERSON_PATH = '/v1/local/server/person';

const person = z
  .strictObject({
    name: personName.schema.describe(
      'The name this server gives its person, or `null` for the brain’s own name for them.',
    ),
  })
  .meta({ id: 'LocalServerPerson' });

export const updateServerPerson = procedure(
  {
    method: 'PUT',
    path: SERVER_PERSON_PATH,
    operationId: 'local_server_person_replace',
    summary: 'Update the name of the person',
    description:
      'Updates the name of this brain’s own person for the current server instance and returns the new value.',
    tags: ['Server'],
  },
  {
    permission: localServer('managed-instance'),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(person)
  .output(person);
