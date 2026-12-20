import { expect, test } from 'vitest';
import { brainOpenFailureMessage } from '@/cloud-web/desktop-window/brain-open-failure-copy';
import { dynamicActivate } from './activate-locale';
import { restartServerFailureMessage } from './restart-collab-server';

test('opening and restarting use the active Spanish catalog for lock removal', async ({
  onTestFinished,
}) => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const lockPath = '/Notas de José/{draft}/server.lock';
  const refusal = {
    message: 'Cannot remove the server lock (EACCES)',
    lockRefusal: { reason: 'remove-error', lockPath },
  } as const;
  const opening = brainOpenFailureMessage({ kind: 'cannot-open', ...refusal });
  const restarting = restartServerFailureMessage({
    ok: false,
    reason: 'project-open-refused',
    ...refusal,
  });
  expect(opening).toContain(
    `No se pudo eliminar el archivo de bloqueo del servidor en ${lockPath}`,
  );
  expect(opening).toContain('permisos');
  expect(restarting).toBe(opening);
});
