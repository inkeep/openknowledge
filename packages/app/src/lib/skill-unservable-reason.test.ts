import { expect, test } from 'vitest';
import { skillUnservableBadge } from './skill-unservable-reason';

test.each(['description_xml_tags', 'description-xml-tags'])(
  'the MCP badge explains which field contains XML tags for %s',
  (reason) => {
    expect(skillUnservableBadge(reason).title).toContain('the description contains XML tags');
  },
);
