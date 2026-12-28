import {
  getWikiLinkText,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkTargetPath,
  skillLivePath,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { applyRenameMap } from './apply-managed-rename.ts';
import { matchWikiLinks } from './link-syntax.ts';
import { createWikiRenameContext, rewriteWikiLinksForRenameMap } from './managed-rename-rewrite.ts';
import { referenceRewriter } from './services/store-rename-references.ts';

function rewrite(
  content: string,
  pages: string[],
  renames: [string, string][],
  source = 'source.md',
) {
  const context = createWikiRenameContext(pages, new Map(renames));
  const result = applyRenameMap(content, source, context);
  const beforeLinks = content.split('\n').flatMap(matchWikiLinks);
  const afterLinks = result.markdown.split('\n').flatMap(matchWikiLinks);
  expect(afterLinks).toHaveLength(beforeLinks.length);
  for (const [i, before] of beforeLinks.entries()) {
    const original = resolveWikiLinkTargetPath(
      resolveSkillBundleWikiTarget(before.target, source) ?? before.target,
      context.before,
    );
    const after = afterLinks[i];
    expect(getWikiLinkText(after)).toBe(getWikiLinkText(before));
    expect(after.anchor).toBe(before.anchor);
    if (original !== undefined) {
      expect(
        resolveWikiLinkTargetPath(
          resolveSkillBundleWikiTarget(after.target, context.renames.get(source) ?? source) ??
            after.target,
          context.after,
        ),
      ).toBe(context.renames.get(original) ?? original);
    }
  }
  return result;
}

describe('managed rename preserves resolved wiki identity', () => {
  test('preserves the same slug-collision winner for reversed inventories', () => {
    for (const pages of [
      ['source.md', 'a/b.md', 'a-b.md'],
      ['a-b.md', 'a/b.md', 'source.md'],
    ]) {
      expect(rewrite('[[A B]]', pages, [['a-b.md', 'archive/winner.md']])).toEqual({
        markdown: '[[archive/winner|A B]]',
        rewrites: 1,
      });
    }
  });

  test('qualifies a moved target when its old basename would resolve to another document', () => {
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', 'notes/beta.md', 'zzz/beta.md'],
        [['notes/beta.md', 'archive/beta-old.md']],
      ),
    ).toEqual({ markdown: '[[archive/beta-old|beta]]', rewrites: 1 });
  });

  test('qualifies an unmoved target when a new path would steal its basename winner', () => {
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', 'm/beta.md', 'notes/beta.md'],
        [['notes/beta.md', 'archive/beta.md']],
      ),
    ).toEqual({ markdown: '[[m/beta|beta]]', rewrites: 1 });
  });

  test('keeps bytes for basename-preserving moves and unaffected documents', () => {
    const body = '  [[ beta # intro | Alias ]]\r\n[[BETA.mdx]]\r\n[[unresolved]]';
    expect(
      rewrite(body, ['source.md', 'notes/beta.md'], [['notes/beta.md', 'archive/beta.md']]),
    ).toEqual({
      markdown: body,
      rewrites: 0,
    });
    expect(
      rewrite('No links\n', ['source.md', 'notes/beta.md'], [['notes/beta.md', 'archive/beta.md']]),
    ).toEqual({ markdown: 'No links\n', rewrites: 0 });
  });

  test('preserves alias and heading bytes and adds a display alias only when absent', () => {
    expect(
      rewrite(
        '[[BETA# Intro | Display ]] [[beta#install]]',
        ['source.md', 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ),
    ).toEqual({
      markdown: '[[archive/new# Intro | Display ]] [[archive/new#install|beta#install]]',
      rewrites: 2,
    });
  });

  test('keeps the authored suffix as the full path and drops to it when the bare spelling resolves elsewhere', () => {
    expect(
      rewrite(
        '[[notes/beta.md]]',
        ['source.md', 'notes/beta.md', 'archive/beta.md.md'],
        [['notes/beta.md', 'archive/beta.md']],
      ),
    ).toEqual({ markdown: '[[archive/beta.md|notes/beta.md]]', rewrites: 1 });
    expect(
      rewrite(
        '[[notes/beta.mdx|Beta]]',
        ['source.md', 'notes/beta.mdx'],
        [['notes/beta.mdx', 'archive/new.mdx']],
      ),
    ).toEqual({ markdown: '[[archive/new.mdx|Beta]]', rewrites: 1 });
    expect(
      rewrite(
        '[[notes/beta]]',
        ['source.md', 'notes/beta.mdx', 'archive/beta.md'],
        [['notes/beta.mdx', 'archive/beta.mdx']],
      ),
    ).toEqual({ markdown: '[[archive/beta.mdx|notes/beta]]', rewrites: 1 });
  });

  test('uses complete pre/post batch snapshots through swaps and moved sources', () => {
    expect(
      rewrite(
        '[[a]] [[b]] [a](/notes/a.md) [b](/notes/b.md)',
        ['source.md', 'notes/a.md', 'notes/b.md'],
        [
          ['notes/a.md', 'notes/b.md'],
          ['notes/b.md', 'notes/a.md'],
        ],
      ),
    ).toEqual({
      markdown: '[[notes/b|a]] [[notes/a|b]] [a](/notes/b.md) [b](/notes/a.md)',
      rewrites: 4,
    });
    expect(
      rewrite(
        '[[beta]] [Beta](./beta.md)',
        ['notes/source.md', 'notes/beta.md'],
        [
          ['notes/source.md', 'archive/source.md'],
          ['notes/beta.md', 'archive/beta.md'],
        ],
        'notes/source.md',
      ),
    ).toEqual({ markdown: '[[beta]] [Beta](./beta.md)', rewrites: 0 });
  });

  test('ordinary fuzzy links ignore global skills while explicit and brain skill targets stay supported', () => {
    const global = skillLivePath('global', 'demo');
    const reference = `${global}/references/beta`;
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', reference, 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ).markdown,
    ).toBe('[[archive/new|beta]]');
    expect(
      rewrite(
        `[[${global}]]`,
        ['source.md', global, 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ).rewrites,
    ).toBe(0);
    const skill = '.agents/skills/demo/references/beta.md';
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', skill],
        [[skill, '.agents/skills/renamed/references/new.md']],
      ).markdown,
    ).toBe('[[.agents/skills/renamed/references/new|beta]]');
  });

  test.each(['SKILL.md', 'references/nested/guide.md'])(
    'rewrites a bundle-relative internal target from %s',
    (sourcePath) => {
      const bundle = '.agents/skills/demo';
      const source = `${bundle}/${sourcePath}`;
      const target = `${bundle}/references/beta.md`;
      expect(
        rewrite(
          '[[references/beta.md#intro| Beta ]]',
          [source, target, '.agents/skills/other/references/beta.md'],
          [[target, `${bundle}/references/renamed.md`]],
          source,
        ),
      ).toEqual({
        markdown: '[[.agents/skills/demo/references/renamed.md#intro| Beta ]]',
        rewrites: 1,
      });
    },
  );

  test('moving an entire bundle preserves relative wiki bytes from the skill and nested references', () => {
    const bundle = '.agents/skills/demo';
    const pages = [
      `${bundle}/SKILL.md`,
      `${bundle}/references/nested/guide.md`,
      `${bundle}/references/beta.md`,
    ];
    const renames: [string, string][] = pages.map((page) => [
      page,
      page.replace('/demo/', '/renamed/'),
    ]);
    const body = '  [[ references/beta.md# intro | Beta ]]\r\n[[references/beta]]\r\n';
    for (const source of pages.slice(0, 2)) {
      expect(rewrite(body, pages, renames, source)).toEqual({ markdown: body, rewrites: 0 });
    }
  });

  describe('an embed keeps the page the editor opens, the one beside it first', () => {
    const pages = [
      'East/Gate.md',
      'East/meeting.pdf.md',
      'East/plan.pdf.md',
      'North/Door.md',
      'North/Road.md',
      'Toll.md',
      'West/Blue Toll.md',
      'West/Gate.md',
      'West/Road.md',
      'West/meeting.pdf.md',
      'West/report.pdf.md',
    ];
    const files = ['East/plan.pdf', 'West/report.pdf', 'media/meeting.pdf'];
    const rename = (content: string, source: string, renames: [string, string][]) => {
      const context = createWikiRenameContext(pages, new Map(renames));
      const rewrite = referenceRewriter(context, [], [], files);
      return rewrite(content, source, context.renames.get(source) ?? source).markdown;
    };

    test.each<[string, string, string, [string, string][], string]>([
      [
        'a page of the same name elsewhere is renamed',
        '![[Gate]] ![[Gate#Toll]] ![[Gate#^b1|block]] [[Gate|link]]',
        'West/Road.md',
        [['East/Gate.md', 'East/Blue Gate.md']],
        '![[Gate]] ![[Gate#Toll]] ![[Gate#^b1|block]] [[East/Blue Gate|link]]',
      ],
      [
        'the page beside it is renamed',
        '![[Gate]] ![[./Gate#Toll]] ![[Gate#^b1|block]] [[Gate]]',
        'West/Road.md',
        [['West/Gate.md', 'West/Red Gate.md']],
        '![[West/Red Gate|Gate]] ![[West/Red Gate#Toll|./Gate#Toll]] ![[West/Red Gate#^b1|block]] [[Gate]]',
      ],
      [
        'a page beside it takes the name',
        '![[Gate]] [[Gate]]',
        'North/Road.md',
        [['North/Door.md', 'North/Gate.md']],
        '![[East/Gate|Gate]] [[Gate]]',
      ],
      [
        'the page that holds it moves away',
        '![[Gate]] [[Gate]]',
        'West/Road.md',
        [['West/Road.md', 'South/Road.md']],
        '![[West/Gate|Gate]] [[Gate]]',
      ],
      [
        'its folder is renamed',
        '![[Gate]] ![[West/Gate]] [[Gate]]',
        'West/Road.md',
        [
          ['West/Gate.md', 'Old/Gate.md'],
          ['West/Road.md', 'Old/Road.md'],
        ],
        '![[Gate]] ![[Old/Gate|West/Gate]] [[Gate]]',
      ],
      [
        'its page moves to the top folder, where the page beside it has that name',
        '![[../East/Gate|east]]',
        'West/Road.md',
        [['East/Gate.md', 'Gate.md']],
        '![[/Gate|east]]',
      ],
      [
        'its folder was moved by another program, so the page beside it is unknown',
        '![[Gate]] ![[./Gate]] ![[West/Gate]] [[Gate]]',
        'Old/Road.md',
        [
          ['West/Gate.md', 'Old/Gate.md'],
          ['West/Road.md', 'Old/Road.md'],
        ],
        '![[Gate]] ![[./Gate]] ![[Old/Gate|West/Gate]] [[Gate]]',
      ],
      [
        'its folder was moved by another program, and it spells the way to a file or a page elsewhere',
        '![[East/plan.pdf]] ![[/Toll]]',
        'Old/Road.md',
        [
          ['East/plan.pdf.md', 'East/Summary.md'],
          ['Toll.md', 'Blue Toll.md'],
          ['West/Blue Toll.md', 'Old/Blue Toll.md'],
          ['West/Road.md', 'Old/Road.md'],
        ],
        '![[East/plan.pdf]] ![[/Blue Toll|/Toll]]',
      ],
      [
        'it opens a file, and a page of that name is renamed',
        '![[meeting.pdf]] ![[./report.pdf]] ![[West/report.pdf]]',
        'West/Road.md',
        [
          ['West/meeting.pdf.md', 'West/Agenda.md'],
          ['West/report.pdf.md', 'West/Summary.md'],
        ],
        '![[meeting.pdf]] ![[./report.pdf]] ![[West/report.pdf]]',
      ],
      [
        'its page takes the name of a file',
        '![[Gate]]',
        'West/Road.md',
        [['West/Gate.md', 'media/meeting.pdf.md']],
        '![[media/meeting.pdf.md|Gate]]',
      ],
    ])('%s', (_case, content, source, renames, renamed) => {
      expect(rename(content, source, renames)).toBe(renamed);
    });

    test('a page named like a text file with a page ending is not taken for that file', () => {
      const textFile = 'A/Notes/Runbook.txt';
      const context = createWikiRenameContext(
        ['Guide.md', textFile, 'A/Pages/Runbook.txt.md', 'M/Pages/Runbook.txt.md'],
        new Map([
          [textFile, 'Z/Notes/Runbook.txt'],
          ['A/Pages/Runbook.txt.md', 'Z/Pages/Runbook.txt.md'],
        ]),
      );
      const rewrite = referenceRewriter(context, [], [], [], new Set([textFile]));
      expect(rewrite('![[Runbook.txt.md]]', 'Guide.md', 'Guide.md').markdown).toBe(
        '![[Z/Pages/Runbook.txt.md|Runbook.txt.md]]',
      );
    });

    test('a page of a skill that names one from the skill folder', () => {
      const bundle = '.agents/skills/demo/references';
      const source = `${bundle}/nested/guide.md`;
      const context = createWikiRenameContext(
        [source, `${bundle}/beta.md`],
        new Map([[`${bundle}/beta.md`, `${bundle}/new.md`]]),
      );
      expect(applyRenameMap('![[references/beta|Beta]]', source, context).markdown).toBe(
        `![[${bundle}/new|Beta]]`,
      );
    });
  });

  test('fenced code, inline code and escaped links stay byte identical', () => {
    const content = '```md\n[[beta]]\n```\n`[[beta]]` \\[[beta]]';
    const context = createWikiRenameContext(
      ['source.md', 'notes/beta.md'],
      new Map([['notes/beta.md', 'archive/new.md']]),
    );
    expect(rewriteWikiLinksForRenameMap(content, 'source.md', context)).toEqual({
      markdown: content,
      rewrites: 0,
    });
  });
});
