import { expect, test } from 'vitest';
import { skillUnservableBadge } from './skill-unservable-reason';

test.each(['description_too_long', 'description-too-long'])(
  'the MCP badge explains the description limit for %s',
  (reason) => {
    expect(skillUnservableBadge(reason).title).toContain('the description is over 1024 characters');
  },
);
