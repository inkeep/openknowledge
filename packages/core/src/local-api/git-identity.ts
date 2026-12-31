import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_GIT_IDENTITY_PATH = '/v1/local/device/git-identity';

const LocalGitIdentitySchema = z
  .object({
    name: z.string().nullable().meta({
      description:
        'Your Git `user.name`, or `null` if Git is not installed, does not answer, or has no name that OpenKnowledge can show.',
    }),
  })
  .meta({
    id: 'LocalGitIdentity',
    description: 'Who you are in the Git settings on this computer.',
  });

export const getLocalGitIdentity = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_GIT_IDENTITY_PATH,
    operationId: 'local_device_gitIdentity_get',
    summary: 'Read your name in Git',
    description:
      'Reads the settings Git uses for you outside any repository. Local brains use this name when neither your account nor the device setting `person.name` gives one, except a brain whose own repository sets another.',
    tags: ['Device'],
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'read' },
).output(LocalGitIdentitySchema);
