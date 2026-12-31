import { describe, expect, test } from 'vitest';
import { reservedSkillNameError, validateSkillMdForInstall } from './skill-install-validity.ts';

describe('validateSkillMdForInstall', () => {
  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('reads frontmatter that follows a byte-order mark (%s)', (_name, eol) => {
    const raw = `\uFEFF---${eol}name: trip-log${eol}description: Use when logging.${eol}---${eol}${eol}# Steps${eol}`;

    expect(validateSkillMdForInstall(raw, 'trip-log')).toEqual({ errors: [], warnings: [] });
  });

  test('a SKILL.md without frontmatter is refused', () => {
    expect(validateSkillMdForInstall('\uFEFF# Steps\n', 'trip-log').errors).toEqual([
      'SKILL.md has no valid `---` frontmatter block (name + description required).',
    ]);
  });

  test('a SKILL.md with frontmatter over 64 KiB is refused for its size', () => {
    const raw = `---\nname: trip-log\ndescription: Use when logging.\nnotes: ${'x'.repeat(64 * 1024)}\n---\n# Steps\n`;

    expect(validateSkillMdForInstall(raw, 'trip-log').errors).toEqual([
      'SKILL.md frontmatter is over 64 KiB. Shorten it before installing.',
    ]);
  });

  test('rejects git conflict markers, mismatched frontmatter name, and XML tags', () => {
    const conflicted = validateSkillMdForInstall(
      '---\nname: conflicted\ndescription: d\n---\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> branch',
      'conflicted',
    );
    expect(conflicted.errors.some((e) => e.includes('conflict markers'))).toBe(true);

    const wrongName = validateSkillMdForInstall('---\nname: other\ndescription: d\n---\nb', 'a');
    expect(wrongName.errors.some((e) => e.includes('must equal'))).toBe(true);

    const xml = validateSkillMdForInstall(
      '---\nname: b\ndescription: Use <folder> here.\n---\nx',
      'b',
    );
    expect(xml.errors.some((e) => e.includes('XML'))).toBe(true);
  });

  test('an empty description is a non-blocking warning, not an error', () => {
    const result = validateSkillMdForInstall(
      '---\nname: nodesc\ndescription: \n---\n# x',
      'nodesc',
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => w.includes('no `description`'))).toBe(true);
  });
});

describe('reservedSkillNameError', () => {
  test.each([
    'openknowledge',
    'openknowledge-notes',
    'open-knowledge',
    'open-knowledge-notes',
    'open-knowledge-pack-something-else',
  ])('refuses a user skill named %s', (name) => {
    expect(reservedSkillNameError(name)).toBe(
      `"${name}" uses a reserved prefix (\`openknowledge*\` and \`open-knowledge*\` are reserved for OpenKnowledge's shipped skills) — choose another name.`,
    );
  });

  test('accepts an ordinary name and exact legacy pack names', () => {
    expect(reservedSkillNameError('notes')).toBeUndefined();
    expect(reservedSkillNameError('open-knowledge-pack-plain-notes')).toBeUndefined();
    expect(reservedSkillNameError('open-knowledge-pack-knowledge-base')).toBeUndefined();
  });
});
