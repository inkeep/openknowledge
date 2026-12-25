import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitSkillsChanged } from '@/lib/documents-events';
import {
  brainSkill,
  serveBrain,
  settleRequests,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { useSkills } from './use-skills';

const fetchMock = vi.fn<typeof fetch>();

const listed = (name: string) => Response.json(skillsPage([brainSkill(name)]));

function SkillNames() {
  const skills = useSkills();
  return (
    <div data-testid="skills">
      {skills.status === 'ready' ? skills.data.map((skill) => skill.name).join(',') : skills.status}
    </div>
  );
}

const skillReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === '/brain/list').length;

async function settlePendingWork(): Promise<void> {
  await act(settleRequests);
}

beforeEach(() => {
  switchBrainScope({ brainPath: '/projects/atlas' });
  fetchMock.mockReset();
  serveBrain().answer('brains.skills.list', () => fetchMock('/brain/list'));
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
});

test('a skills read started in one brain asks nothing more once the window shows another', async () => {
  const firstRead = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => firstRead.promise);
  fetchMock.mockImplementation(async () => listed('binder-skill'));
  const view = render(<SkillNames />);
  await waitFor(() => expect(skillReads()).toBe(1));

  act(() => {
    view.unmount();
    switchBrainScope({ brainPath: '/projects/binder' });
    emitSkillsChanged();
  });
  firstRead.resolve(listed('atlas-skill'));
  await settlePendingWork();

  expect(skillReads()).toBe(1);
});

test('a skills read whose skills change in the same brain asks again', async () => {
  const firstRead = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => firstRead.promise);
  fetchMock.mockImplementation(async () => listed('atlas-skill'));
  render(<SkillNames />);
  await waitFor(() => expect(skillReads()).toBe(1));

  act(() => emitSkillsChanged());
  firstRead.resolve(listed('atlas-skill'));

  await waitFor(() => expect(skillReads()).toBe(2));
});

test('a skills list opened in the next brain does not start from the earlier brain’s skills', async () => {
  fetchMock.mockImplementation(async () => listed('atlas-skill'));
  const first = render(<SkillNames />);
  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('atlas-skill'));
  first.unmount();

  switchBrainScope({ brainPath: '/projects/binder' });
  fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
  render(<SkillNames />);

  expect(screen.getByTestId('skills').textContent).not.toBe('atlas-skill');
});

test('a brain opened again after another reads its skills again, since it may have missed changes', async () => {
  const atlas = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  const binder = parseCloudBrainId('c2169a0e-0f79-4df5-99a2-13fbc7ea1bf5');
  const open = (brainId: string = expect.unreachable('the brain ids parse')) =>
    act(() => {
      switchBrainScope({ brainPath: `/projects/${brainId}` });
      setBrowserBrainId(brainId);
    });
  fetchMock.mockImplementation(async () => listed('atlas-skill'));
  open(atlas);
  render(<SkillNames />);
  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('atlas-skill'));

  fetchMock.mockImplementation(async () => listed('binder-skill'));
  open(binder);
  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('binder-skill'));

  fetchMock.mockImplementation(async () => listed('atlas-skill-added-since'));
  open(atlas);
  await waitFor(() =>
    expect(screen.getByTestId('skills').textContent).toBe('atlas-skill-added-since'),
  );
});
