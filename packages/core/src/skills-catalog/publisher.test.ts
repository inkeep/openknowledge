import { describe, expect, test } from 'vitest';
import { parseSkillsShPublisherPage } from './publisher.ts';

const OURS = 'inkeep/open-knowledge-skills';

function row(owner: string, skill: string, installs: string): string {
  return (
    `<a class="group grid" href="/${owner}/${skill}">` +
    `<div class="min-w-0"><h3 class="font-semibold truncate">${skill.split('/').pop()}</h3></div>` +
    `<div class="text-right"><span class="font-mono text-sm text-foreground">${installs}</span></div>` +
    `</a>`
  );
}

describe('parseSkillsShPublisherPage', () => {
  test('ranks a publisher’s skills by installs, most first', () => {
    const html =
      row(OURS, 'knowledge-base', '21') +
      row(OURS, 'open-knowledge-discovery', '478') +
      row(OURS, 'note-taking', '3');

    const ranked = parseSkillsShPublisherPage(html, OURS).skills;
    expect(ranked.map((r) => r.name)).toEqual([
      'open-knowledge-discovery',
      'knowledge-base',
      'note-taking',
    ]);
    expect(ranked[0]).toMatchObject({
      id: `${OURS}/open-knowledge-discovery`,
      source: OURS,
      installs: 478,
      publisher: 'inkeep',
      description: '',
    });
  });

  test('ignores rows belonging to another publisher', () => {
    const html = row(OURS, 'knowledge-base', '21') + row('acme/repo', 'their-skill', '999');
    expect(parseSkillsShPublisherPage(html, OURS).skills.map((r) => r.name)).toEqual([
      'knowledge-base',
    ]);
  });

  test('a page for the present name of a renamed repository lists its skills under that name', () => {
    const html =
      '<link rel="canonical" href="https://www.skills.sh/acme/present-kit"/>' +
      row('acme/present-kit', 'writer', '12') +
      row('other/repo', 'their-skill', '999');
    expect(parseSkillsShPublisherPage(html, 'acme/earlier-kit').skills).toMatchObject([
      { id: 'acme/present-kit/writer', source: 'acme/present-kit', installs: 12 },
    ]);
  });

  test('drops our retired pack-prefixed listings', () => {
    const html =
      row(OURS, 'open-knowledge-pack-knowledge-base', '18') + row(OURS, 'knowledge-base', '21');
    expect(parseSkillsShPublisherPage(html, OURS).skills.map((r) => r.name)).toEqual([
      'knowledge-base',
    ]);
  });

  test.each([
    ['194', 194],
    ['2,481', 2481],
    ['98.1K', 98_100],
    ['1.3M', 1_300_000],
    ['popular', null],
  ])('lists a skill whose count is printed as %s', (printed, installs) => {
    expect(parseSkillsShPublisherPage(row(OURS, 'popular', printed), OURS).skills).toMatchObject([
      { name: 'popular', installs },
    ]);
  });

  test('a row with no count is listed last without one rather than borrowing the next row’s', () => {
    const html =
      `<a class="group grid" href="/${OURS}/countless"><h3>countless</h3></a>` +
      row(OURS, 'real', '42');
    expect(parseSkillsShPublisherPage(html, OURS).skills).toEqual([
      {
        id: `${OURS}/real`,
        name: 'real',
        source: OURS,
        description: '',
        installs: 42,
        publisher: 'inkeep',
      },
      {
        id: `${OURS}/countless`,
        name: 'countless',
        source: OURS,
        description: '',
        installs: null,
        publisher: 'inkeep',
      },
    ]);
  });

  test('an unparseable page lists no skill, under the requested source', () => {
    expect(parseSkillsShPublisherPage('<html>no listing here</html>', OURS)).toEqual({
      source: OURS,
      skills: [],
    });
  });
});
