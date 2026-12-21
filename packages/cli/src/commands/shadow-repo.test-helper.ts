import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import {
  createGitFixture,
  type GitFixture,
} from '../../../daemon/src/git-coverage/git-fixture.test-helper.ts';

type ShadowLayout = 'local' | 'linked' | 'nested' | 'separate-git-dir' | 'submodule';

function gitLayout(fixture: GitFixture, layout: ShadowLayout) {
  if (layout === 'separate-git-dir') {
    const root = fixture.path('main');
    const gitDir = fixture.path('main.git');
    fixture.git(fixture.base, ['init', '--quiet', '--separate-git-dir', gitDir, root]);
    return { root, gitDir, commonDir: gitDir };
  }
  const repo = fixture.initRepo(fixture.path('main'));
  const commonDir = join(repo, '.git');
  if (layout === 'submodule') {
    const source = fixture.initRepo(fixture.path('sub-source'));
    fixture.git(repo, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      source,
      'sub',
    ]);
    const gitDir = join(commonDir, 'modules', 'sub');
    return { root: join(repo, 'sub'), gitDir, commonDir: gitDir };
  }
  if (layout !== 'linked') return { root: repo, gitDir: commonDir, commonDir };
  const root = fixture.path('w1');
  fixture.git(repo, ['worktree', 'add', '--quiet', '--detach', root]);
  return { root, gitDir: join(commonDir, 'worktrees', 'w1'), commonDir };
}

export function shadowFixture(layout: ShadowLayout) {
  const fixture = createGitFixture('ok-shadow-cleanup-');
  onTestFinished(fixture.cleanup);
  const { root, gitDir, commonDir } = gitLayout(fixture, layout);
  const brain = layout === 'nested' ? join(root, 'notes') : root;
  fixture.write(join(brain, 'notes.md'), '# Keep me\n');
  const shadow = join(gitDir, layout === 'nested' ? 'ok-notes' : 'ok');
  fixture.git(fixture.base, ['init', '--quiet', '--bare', shadow]);
  fixture.git(shadow, ['config', '--unset', 'core.bare']);
  fixture.git(shadow, ['config', 'core.worktree', brain]);
  return { home: fixture.home, git: fixture.git, brain, shadow, gitDir, commonDir };
}
