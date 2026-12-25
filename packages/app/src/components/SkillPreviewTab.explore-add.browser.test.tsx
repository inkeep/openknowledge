import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, within } from '@testing-library/react';
import { type ReactNode, useEffect, useReducer } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import type { AnswerAt } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { emitSkillsChanged, subscribeToSkillsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  serveBrain,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SkillBundlePreview', () => ({
  SkillBundlePreview: ({
    headerActions,
    headerLine,
  }: {
    headerActions: ReactNode;
    headerLine: ReactNode;
  }) => (
    <section>
      <p data-testid="preview-header-line">{headerLine}</p>
      {headerActions}
    </section>
  ),
}));

let skillsState: { status: 'ready'; data: readonly SkillsListEntry[] } = {
  status: 'ready',
  data: [],
};
vi.mock('@/hooks/use-skills', async () => ({
  ...(await vi.importActual<typeof import('@/hooks/use-skills')>('@/hooks/use-skills')),
  useSkills: () => {
    const [, refresh] = useReducer((n: number) => n + 1, 0);
    useEffect(() => subscribeToSkillsChanged(refresh), []);
    return skillsState;
  },
}));

const openTarget = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs: [], closeTab: vi.fn(), closeTabs: vi.fn(), openTarget }),
}));

const { SkillPreviewTab } = await import('./SkillPreviewTab');

const SOURCE = 'acme/skills';
const NAME = 'grill-me';

type Imported = AnswerAt<PublicApiClient, 'brains.skills.import'>;
type Imports = Response | Imported | Promise<Response | Imported>;

let brain: BrainStandIn;
let answerImport: () => Imports;

function landed(warnings: string[] = []): Imported {
  return {
    ...brainSkill(NAME),
    outcome: 'created',
    warnings: warnings.map((detail) => ({ code: 'skill_file_not_imported', detail })),
  };
}

const imports = () => brain.sent('brains.skills.import').map(({ body }) => body);

beforeEach(() => {
  skillsState = { status: 'ready', data: [] };
  openTarget.mockClear();
  answerImport = () => landed();
  setBrainRuntime(true);
  brain = serveBrain();
  brain.answer('brains.skills.import', () => answerImport());
});

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
});

function renderPreview(source = SOURCE, name = NAME) {
  render(<SkillPreviewTab flavor="explore" source={source} name={name} subtitle={source} />);
}

function onTheCloudWebApp() {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
}

describe('adding an Explore skill', () => {
  test('on the Cloud web app the preview offers only Add to brain', async () => {
    onTheCloudWebApp();
    renderPreview();

    expect(await screen.findByRole('button', { name: 'Add to brain' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Add to Global' })).toBeNull();
  });

  test('Add to brain makes one import and no install call, shows Adding, then Added with Open', async () => {
    onTheCloudWebApp();
    const answered = Promise.withResolvers<Imported>();
    answerImport = () => answered.promise;
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));
    const pending = await screen.findByRole('button', { name: 'Adding to brain' });
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    expect(pending).toHaveFocus();
    answered.resolve(landed());

    const added = await screen.findByRole('group', { name: 'Brain' });
    expect(within(added).getByText('Added')).toBeVisible();
    const open = within(added).getByRole('button', { name: 'Open' });
    await vi.waitFor(() => expect(open).toHaveFocus());
    expect(open).toHaveAccessibleDescription('Added');
    expect(imports()).toEqual([{ source: SOURCE, skill: NAME }]);
    expect(brain.sent('brains.skills.moveToAgents')).toEqual([]);

    await userEvent.click(within(added).getByRole('button', { name: 'Open' }));
    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: `.agents/skills/${NAME}/SKILL.md`, view: 'studio' }),
      expect.anything(),
    );
  });

  test('choosing Add to brain twice quickly sends one import', async () => {
    renderPreview();

    await userEvent.dblClick(await screen.findByRole('button', { name: 'Add to brain' }));

    await screen.findByRole('group', { name: 'Brain' });
    expect(imports()).toHaveLength(1);
  });

  test('a name taken by a skill the list gains during the add shows a warning naming the cause and adds nothing', async () => {
    answerImport = () => {
      skillsState = {
        status: 'ready',
        data: [
          {
            name: NAME,
            scope: 'project',
            path: `.agents/skills/${NAME}/SKILL.md`,
            installed: true,
            hosts: ['agents'],
            origin: { source: 'other/skills' },
          } as SkillsListEntry,
        ],
      };
      emitSkillsChanged();
      return refuse(
        'DOCUMENT_ALREADY_EXISTS',
        `A different skill named ${NAME} already exists. Nothing was written.`,
      );
    };
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      `A different skill named ${NAME} is already in this brain. Nothing was added.`,
    );
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
    expect(screen.queryByText('Added')).toBeNull();
  });

  test("a folder that blocks the add without holding a skill shows the server's cause", async () => {
    const title = `.agents/skills/${NAME} already holds files but no SKILL.md.`;
    answerImport = () => refuse('DOCUMENT_ALREADY_EXISTS', title);
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(`Couldn't add ${NAME}. ${title}`);
  });

  test("a source that cannot be fetched shows Couldn't add with the server's cause", async () => {
    answerImport = () => refuse('URL_NOT_ALLOWED', `Couldn't fetch ${SOURCE} from GitHub.`);
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      `Couldn't add ${NAME}. Couldn't fetch ${SOURCE} from GitHub.`,
    );
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
  });

  test('an add that refused some files shows Added with those warnings', async () => {
    const refused = 'Skipped bin/tool: binary files are not imported.';
    answerImport = () => landed([refused]);
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('status')).toHaveTextContent(refused);
    expect(within(screen.getByRole('group', { name: 'Brain' })).getByText('Added')).toBeVisible();
  });
});

describe('adding an Explore skill on a computer with Global skills', () => {
  test('after Add to brain, Add to Global stays available and lands in the Global skills', async () => {
    const globalImports: unknown[] = [];
    serveDeviceSkills().answerLocal('device.skills.import', async (request) => {
      globalImports.push(await request.json());
      return { ...deviceSkill(NAME), outcome: 'created' };
    });
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));
    await screen.findByRole('group', { name: 'Brain' });
    await userEvent.click(screen.getByRole('button', { name: 'Add to Global' }));

    await screen.findByRole('group', { name: 'Global' });
    expect(imports()).toEqual([{ source: SOURCE, skill: NAME }]);
    expect(globalImports).toEqual([{ source: SOURCE, skill: NAME }]);
  });

  test('a skill already in the Global skills opens as Added there and still offers Add to brain', async () => {
    skillsState = {
      status: 'ready',
      data: [
        {
          name: NAME,
          scope: 'global',
          path: `~/.agents/skills/${NAME}/SKILL.md`,
          installed: true,
          hosts: ['agents'],
          origin: { source: SOURCE },
        } as SkillsListEntry,
      ],
    };
    serveDeviceSkills();
    renderPreview();

    const global = await screen.findByRole('group', { name: 'Global' });
    expect(within(global).getByText('Added')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
  });
});

describe('Explore preview links', () => {
  test('labels a website publisher as a source without inventing a GitHub repository', async () => {
    brain.answer('skillRegistry.get', () => ({
      title: 'lark-attendance',
      description: 'Attendance tools',
      image: null,
      listingUrl: 'https://www.skills.sh/site/open.feishu.cn/lark-attendance',
    }));
    renderPreview('open.feishu.cn', 'lark-attendance');

    expect(await screen.findByRole('link', { name: 'skills.sh' })).toHaveAttribute(
      'href',
      'https://www.skills.sh/site/open.feishu.cn/lark-attendance',
    );
    expect(screen.getByRole('link', { name: 'Source' })).toHaveAttribute(
      'href',
      'https://open.feishu.cn',
    );
    expect(screen.queryByRole('link', { name: 'Repository' })).toBeNull();
  });
});
