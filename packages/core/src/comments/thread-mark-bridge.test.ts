import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { describe, expect, test } from 'vitest';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRanges,
} from '../extensions/comment-thread-mark.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { MarkdownManager } from '../markdown/index.ts';
import { carryCommentThreadMarks } from './thread-mark-bridge.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function parse(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function rangeOf(doc: PmNode, phrase: string, occurrence: number): { from: number; to: number } {
  const places: number[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || node.text === undefined) return;
    for (let at = node.text.indexOf(phrase); at !== -1; at = node.text.indexOf(phrase, at + 1))
      places.push(pos + at);
  });
  const from = places[occurrence - 1];
  if (from === undefined) throw new Error(`no occurrence ${occurrence} of ${phrase}`);
  return { from, to: from + phrase.length };
}

function withThread(doc: PmNode, range: { from: number; to: number }, threadId: string): PmNode {
  const mark = schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId });
  return new Transform(doc).addMark(range.from, range.to, mark).doc;
}

function commented(markdown: string): PmNode {
  const parts = markdown.split(/[⟦⟧]/);
  const doc = parse(parts.join(''));
  return parts.reduce((page, part, i) => {
    if (i % 2 === 0) return page;
    const before = parts.slice(0, i).join('');
    return withThread(page, rangeOf(doc, part, before.split(part).length), 'thread-1');
  }, doc);
}

function rebuilt(page: PmNode, markdown: string): PmNode {
  return carryCommentThreadMarks(page, parse(markdown.replaceAll(/[⟦⟧]/g, '')));
}

function table(...rows: readonly (readonly string[])[]): string {
  const [head, ...body] = rows.map((cells) => `| ${cells.join(' | ')} |`);
  return [head, `|${' --- |'.repeat(rows[0].length)}`, ...body].join('\n');
}

const week = (number: number, owner: string) =>
  `## Week ${number}\n\n${table(['Task', 'Owner'], ['Sharing', owner], ['Folders', 'Omar'])}`;

const members = (stateOf: (n: number) => string) =>
  table(
    ['Member', 'State'],
    ...Array.from({ length: 60 }, (_, n) => [`Member ${n % 7} of ${n}`, stateOf(n)]),
  );

describe('a comment keeps its place when', () => {
  const icons = '## Icons\n\n- Owner: Mei\n- State: starts in June';
  const login = '## Login\n\n- Owner: Mei\n- State: needs review';
  const docs = '## Docs\n\n- Owner: Mei\n- State: on hold';
  const deck = '## Sales deck\n\n- Owner: Mei\n- State: ⟦waiting for legal⟧';

  test.each([
    {
      name: 'it moves ahead of another sentence with the same opening word and final punctuation',
      before:
        'The team updated the release notes. ⟦The app collects metrics at night.⟧ Bert checks the preview. We can ship on Monday.',
      after:
        '⟦The app collects metrics at night.⟧ The team updated the release notes. Bert checks the preview. We can ship on Monday.',
    },
    {
      name: 'it ends with the space behind its sentence and another one is added in front',
      before: 'The app is slow. ⟦The team caches images. ⟧Ana will check that on Monday.',
      after:
        'The app is slow. The site is down. ⟦The team caches images. ⟧Ana will check that on Monday.',
    },
    {
      name: 'the next line of a short page changes',
      before: '1. ⟦Toss the chicken.⟧\n2. Thread onto skewers.\n3. Serve.',
      after: '1. ⟦Toss the chicken.⟧\n2. Skip the skewers.\n3. Serve.',
    },
    {
      name: 'it is one of many equal words and text is added behind them',
      before: 'ab ab ab ⟦ab⟧ ab ab',
      after: 'ab ab ab ⟦ab⟧ ab ab tail.',
    },
    {
      name: 'other words take its place',
      before: 'The ⟦quick brown⟧ fox jumps over the lazy dog.',
      after: 'The ⟦swift red⟧ fox jumps over the lazy dog.',
    },
    {
      name: 'another word takes its place at the start of a sentence',
      before: '⟦Monday⟧ is the day we ship the new site.',
      after: '⟦Friday⟧ is the day we ship the new site.',
    },
    {
      name: 'its word is doubled',
      before: 'It is ⟦very⟧ good.',
      after: 'It is ⟦very very⟧ good.',
    },
    {
      name: 'a letter is typed over the space behind it',
      before: 'Ria ⟦opens, Bram locks⟧ up.',
      after: 'Ria ⟦opens, Bram locks⟧sup.',
    },
    {
      name: 'one of its words changes and the dot behind it is not part of it',
      before: '(Ask ⟦Ana first)⟧. Then go.',
      after: '(Ask ⟦Ben first)⟧. Then go.',
    },
    {
      name: 'it begins with a space and everything in front of it goes',
      before: 'Alpha⟦ beta⟧ gamma.',
      after: '⟦beta⟧ gamma.',
    },
    {
      name: 'one of its two sentences changes',
      before: 'Intro. ⟦The first point is price. The second point is speed.⟧ The end.',
      after: 'Intro. ⟦The first point is price. The second point is size.⟧ The end.',
    },
    {
      name: 'its paragraph gets more text on both sides',
      before: 'We ship ⟦the beta⟧ soon.',
      after: 'Good news: we ship ⟦the beta⟧ this week, and Dana tells the partners.',
    },
    {
      name: 'its paragraph is wrapped again',
      before: 'We keep every backup for thirty days. ⟦Refunds are paid⟧\nwithin fourteen days.',
      after:
        'We now keep every single backup for thirty days. ⟦Refunds\nare paid⟧ within fourteen days.',
    },
    {
      name: 'its paragraph is cut into bullets',
      before: 'We ship on Monday. ⟦Dana tells the partners.⟧ Ana prints the badges.',
      after: '- We ship on Monday\n- ⟦Dana tells the partners⟧\n- Ana prints the badges',
    },
    {
      name: 'its heading is written in capitals',
      before: '## ⟦Open questions⟧\n\nWho has the keys?',
      after: '## ⟦OPEN QUESTIONS⟧\n\nNobody knows who has them.',
    },
    {
      name: 'an equal line is added above it',
      before:
        'Two people joined.\n\nThe build is slow.\n\n⟦Support is busy.⟧\n\nThe contract ends.',
      after: 'Support is busy.\n\nTwo people joined.\n\nWe met on Monday.\n\n⟦Support is busy.⟧',
    },
    {
      name: 'all of its line changes but a bold name',
      before: '- **Sharing** ⟦needs a review⟧\n- **Folders** are done',
      after: '- **Sharing** ⟦was approved yesterday⟧\n- **Folders** are done',
    },
    {
      name: 'all of its line changes but a name with a wide colon',
      before: '- 状态：⟦等待批准中⟧\n- 负责人：小王',
      after: '- 状态：⟦已经全部完成了⟧\n- 负责人：小李',
    },
    {
      name: 'all of its row changes but the first cell',
      before: table(['Room', 'State'], ['Hall', '⟦open for everyone⟧'], ['Bath', 'done']),
      after: table(
        ['Room', 'State'],
        ['Hall', '⟦closed until further notice⟧'],
        ['Bath', 'painted'],
      ),
    },
    {
      name: 'its sentence changes on both sides in a language without spaces',
      before: '我们保证⟦退款⟧会在十四天内支付。',
      after: '公司保证⟦退款⟧一定在七天内支付。',
    },
    {
      name: 'its line of code changes and so do most others',
      before: '```yaml\npreview:\n  replicas: one\n  memory: ⟦512 MB⟧\n  region: north\n```',
      after:
        '```yaml\nstaging:\n  nodes: two\n  memory: ⟦1 GB⟧\n  zone: south\n  image: small\n```',
    },
    {
      name: 'the last word of its last line of code changes',
      before: '```ts\nconst a = 1;\nconst ⟦b = 2;\nconst c = two⟧\n```',
      after: '```ts\nconst a = 1;\nconst ⟦b = 2;\nconst c = three⟧\n```',
    },
    {
      name: 'a line with the same ending is added below it and the line above changes',
      before: 'Updated Monday.\n\nShip the app by ⟦Friday⟧.\n\nQuestions go to Ana.',
      after:
        'Updated Tuesday.\n\nShip the app by ⟦Friday⟧.\n\nShip the docs by Friday.\n\nQuestions go to Ana.',
    },
    {
      name: 'it covers two lines and the code below them repeats the second',
      before: '```ts\n⟦const a = 1;\nsave();⟧\nreturn a;\n```',
      after: '```ts\n⟦const a = 1;\nsave();⟧\nconst b = 2;\nsave();\nreturn b;\n```',
    },
    {
      name: 'it covers two lines and a rewrite below them ends like the second',
      before: '```ts\n⟦start()\nfinish()⟧\nold()\n```',
      after: '```ts\n⟦start()\nfinish()⟧ // done\nrestart()\nfinish()\n```',
    },
    {
      name: 'a line that differs only in letter case is added below it and the line above changes',
      before: 'Updated Monday.\n\nShip the APP by ⟦Friday⟧.\n\nQuestions go to Ana.',
      after:
        'Updated Tuesday.\n\nShip the APP by ⟦Friday⟧.\n\nShip the app by Friday.\n\nQuestions go to Ana.',
    },
    {
      name: 'its line trades places and another word on it changes case',
      before: '⟦Open⟧ urgent billing issue.\n\nOpen overdue access issue.',
      after: 'Open overdue access issue.\n\n⟦Open⟧ Urgent billing issue.',
    },
    {
      name: 'another line repeats the old code with a lowercase identifier',
      before: '```ts\nif (⟦ADMIN⟧) allow()\n```',
      after: '```ts\nif (⟦ADMIN⟧) audit()\nif (admin) allow()\n```',
    },
    {
      name: 'its line trades places with one that begins alike',
      before: '⟦Open⟧ urgent billing issue.\n\nOpen overdue access issue.',
      after: 'Open overdue access issue.\n\n⟦Open⟧ urgent billing issue.',
    },
    {
      name: 'its line trades places with one that ends alike',
      before: 'Urgent billing issue is open\n\nOverdue access issue is ⟦open⟧',
      after: 'Overdue access issue is ⟦open⟧\n\nUrgent billing issue is open',
    },
    {
      name: 'its line of code moves',
      before: '```ts\nconst min = 1;\nconst max = ⟦5⟧;\nstart(min, max);\n```',
      after:
        '```ts\nconst max = ⟦5⟧;\nconst min = 1;\nconst step = 2;\nstart(min, max, step);\n```',
    },
    {
      name: 'its row moves to the others of its type',
      before: table(
        ['Type', 'Task', 'Owner'],
        ['Bug', 'Fix the login', 'Ana'],
        ['Idea', 'Add a map', 'Ben'],
        ['Task', 'Water the plants', 'Eve'],
        ['Bug', 'Clean the export', '⟦Cy⟧'],
      ),
      after: table(
        ['Type', 'Task', 'Owner'],
        ['Bug', 'Fix the login', 'Ana'],
        ['Bug', 'Clean the export', '⟦Cy⟧'],
        ['Idea', 'Add a map', 'Ben'],
        ['Task', 'Water the plants', 'Eve'],
      ),
    },
    {
      name: 'two weeks trade the owners of a task',
      before: `${week(47, '⟦Ana⟧')}\n\n${week(46, 'Mei')}`,
      after: `${week(47, '⟦Mei⟧')}\n\n${week(46, 'Ana')}`,
    },
    {
      name: 'its section trades places across other sections with the same owner',
      before: [icons, login, docs, deck].join('\n\n'),
      after: [deck, login, docs, icons].join('\n\n'),
    },
    {
      name: 'its state passes on to the next entry',
      before:
        '**Login**\n\n- Owner: Bob\n- State: ⟦in review⟧\n\n**Search**\n\n- Owner: Mei\n- State: open',
      after:
        '**Login**\n\n- Owner: Bob\n- State: ⟦done⟧\n\n**Search**\n\n- Owner: Mei\n- State: in review',
    },
    {
      name: 'its week is copied to the top and the old one is edited',
      before: '# Log\n\n## ⟦Week 47⟧\n\n- Update the mentions page\n- Check the icons page',
      after:
        '# Log\n\n## Week 48\n\n- Update the mentions page\n- Check the icons page\n\n## ⟦Week 47⟧\n\n- Update the mentions export\n- Check the icons page',
    },
    {
      name: 'the same fields of somebody else are added between it and its heading',
      before: 'Draft.\n\n## Alpha\n\n- State: ⟦Ready⟧\n- Owner: Ana',
      after: 'Final.\n\n## Alpha\n\n- State: Ready\n- Owner: Bob\n- State: ⟦Ready⟧\n- Owner: Ana',
    },
    {
      name: 'its week is copied above it and the preceding task changes in the original',
      before: '# Log\n\n## Week 47\n\n- Update the mentions page\n- ⟦Check the icons page⟧',
      after:
        '# Log\n\n## Week 48\n\n- Update the mentions page\n- Check the icons page\n\n## Week 47\n\n- Update the mentions export\n- ⟦Check the icons page⟧',
    },
    {
      name: 'it runs over two paragraphs and a line is added above them',
      before: 'Hello.\n\nWe ship ⟦on Monday.⟧\n\n⟦Dana tells⟧ the partners.',
      after: 'Hello.\n\nThanks.\n\nWe ship ⟦on Monday.⟧\n\n⟦Dana tells⟧ the partners, then Ana.',
    },
    {
      name: 'a word is replaced on every line of a long table',
      before: members((n) => (n === 31 ? '⟦active⟧ since May' : 'active since May')),
      after: members((n) => (n === 31 ? '⟦active⟧ since June' : 'active since June')),
    },
    {
      name: 'the sentence around it is written anew',
      before:
        '# Visitor guide\n\nTravelers are encouraged to check the ⟦ferry schedule⟧ before making plans for their return journey.\n\nCall Mina for assistance.',
      after:
        '# Visitor guide\n\nPlease check the ⟦ferry schedule⟧ before you buy tickets, as winter sailings are limited.\n\nCall Mina for assistance.',
    },
    {
      name: 'an older version of the sentence around it is restored',
      before:
        '# Visitor guide\n\nPlease check the ⟦ferry schedule⟧ before you buy tickets, as winter sailings are limited.\n\nCall Mina for assistance.',
      after:
        '# Visitor guide\n\nTravelers are encouraged to check the ⟦ferry schedule⟧ before making plans for their return journey.\n\nCall Mina for assistance.',
    },
    {
      name: 'its sentence is written anew except for the word behind it, and it ends with a blank',
      before:
        '# Rooms\n\nPlease ask for ⟦two singles ⟧near the garden when you book.\n\nBring cash.',
      after:
        '# Rooms\n\nWe keep ⟦two singles⟧ near our old staircase, so write early in summer.\n\nBring cash.',
    },
    {
      name: 'its sentence is written anew and it begins and ends inside a word',
      before:
        'Travelers are encouraged to check the f⟦erry sched⟧ule before making plans for their return journey.',
      after:
        'Please check the f⟦erry sched⟧ule before you buy tickets, as winter sailings are limited.',
    },
    {
      name: 'its sentence is written anew and a longer word with the same letters is added',
      before:
        'Travelers are encouraged to check the ⟦ferry schedule⟧ before making plans for their return journey.\n\nAsk Mina by phone.',
      after:
        'Please check the ⟦ferry schedule⟧ before you buy tickets, as winter sailings are limited.\n\nA ferry scheduler is available by phone.',
    },
    {
      name: 'its sentence between two unchanged ones is written anew except for the word in front of it',
      before:
        'Before we begin.\n\nShare the ⟦subscription⟧ with Kim at 9 a.m. on Monday.\n\nMore to follow.\n\nThanks.',
      after:
        'News for all.\n\nBefore we begin.\n\nEveryone in the office needs the ⟦subscription⟧ once the trial ends.\n\nMore to follow.',
    },
    {
      name: 'its sentence is written anew below a new one, with a third of the words near it',
      before: 'The kick-off call is on ⟦Monday⟧ at 10:30, so test your camera.',
      after: 'Hello all.\n\nWe meet on ⟦Monday⟧ at 10:30, by the main door.',
    },
    {
      name: 'its sentence is written anew below a new one, in Chinese',
      before: '新员工的安全培训将于⟦五月十六日⟧在旧码头的仓库里开始，请提前报名。',
      after: '大家好！\n\n我们把培训改到⟦五月十六日⟧在旧仓库里举行，大家别忘了带上雨伞和饮用水。',
    },
    {
      name: 'its sentence is written anew below a new one, in Korean',
      before:
        '신입 사원의 안전 교육은 창고 옆에서 ⟦오월 십육일⟧ 아침에 시작하니 미리 신청해 주세요.',
      after:
        '안녕하세요!\n\n교육은 누구나 ⟦오월 십육일⟧ 아침에 창고 옆에서 들을 수 있고 점심과 음료도 나옵니다.',
    },
    {
      name: 'its Chinese sentence is written anew and it now stands right in front of the full stop',
      before: '周一安排培训，请带⟦伞⟧来。',
      after: '明天在户外上课，须带⟦伞⟧。',
    },
    {
      name: 'it is a whole sentence and the ones around it are written anew, with one more in front',
      before:
        'Travelers are encouraged to plan their return journey early. ⟦Bring cash for the ferry.⟧ Rooms on the island are few in summer.',
      after:
        'Welcome! Winter sailings are limited, so buy tickets well ahead. ⟦Bring cash for the ferry.⟧ Breakfast is served until ten, also on Sundays.',
    },
    {
      name: 'it reaches from one sentence into the next and the ones around them are written anew',
      before:
        'Travelers are encouraged to plan their return journey early. Bring ⟦cash. The ferry⟧ to the island sails on Fridays. Rooms are few in summer.',
      after:
        'Welcome! Our little island lies in the north, where the seals come to rest. Bring ⟦cash. The ferry⟧ to the island sails on Fridays. Breakfast is served until ten, also on Sundays.',
    },
    {
      name: 'its sentence is written anew after the pattern of the unchanged paragraph above',
      before:
        'Lodging arrangements require payment in advance.\n\nPlease arrange the ⟦airport shuttle reservation⟧ with Mina before noon.\n\nBring cash. Keep receipts.',
      after:
        'Lodging arrangements require payment in advance.\n\nLodging arrangements for the ⟦airport shuttle reservation⟧ require payment in advance. Contact reception for details.\n\nSave receipts.',
    },
    {
      name: 'it is a whole little sentence and the ones around it are written anew, with one more in front',
      before:
        'Travelers are encouraged to plan their return journey early. ⟦Bring cash.⟧ Rooms on the island are few in summer.',
      after:
        'Welcome! Winter sailings are limited, so buy tickets well ahead. ⟦Bring cash.⟧ Rooms fill up in June.',
    },
    {
      name: 'its sentence is written anew after the pattern of the only unchanged one of its paragraph',
      before:
        'Travelers are encouraged to plan their return journey early. Lodging requires payment in advance. Please arrange the ⟦airport shuttle reservation⟧ with Mina before noon.',
      after:
        'Winter sailings are limited, so buy tickets well ahead of your visit. Lodging requires payment in advance. Lodging for the ⟦airport shuttle reservation⟧ requires payment in advance.',
    },
    {
      name: 'its paragraph is written anew and its sentence is joined to the longer one before it',
      before:
        'Travelers are encouraged to plan their return journey as early as they possibly can. Tickets for the winter ferry sell out early. Bring ⟦cash⟧ for the crew and the porter.',
      after:
        'Welcome to our little island in the north, where the seals come to rest. Tickets for the winter ferry sell out early, so bring ⟦cash⟧ for the crew. Breakfast is served until ten, also on Sundays.',
    },
    {
      name: 'it goes on into the next paragraph and the sentence it begins in is written anew',
      before: 'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring ID.⟧',
      after: 'Campus visits.\n\nPlease sign up by ⟦Friday.⟧\n\n⟦Bring ID.⟧\n\nMeet at reception.',
    },
    {
      name: 'it goes on into the next paragraph and no word beside its first half is left',
      before: 'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring ID.⟧',
      after: 'Please register before ⟦Friday.⟧\n\n⟦Bring ID.⟧\n\nMeet at reception.',
    },
    {
      name: 'the new sentence it begins in shares a word or two with another old one',
      before:
        'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring ID.⟧\n\nPlease leave bags at the desk.',
      after:
        'Campus visits.\n\nPlease sign up at reception by ⟦Friday.⟧\n\n⟦Bring ID.⟧\n\nSee you soon.',
    },
    {
      name: 'it ends in the next paragraph and the sentence it ends in is written anew',
      before: '⟦Bring ID.⟧\n\nAll visitors need to complete registration by ⟦Friday.⟧',
      after: 'Campus visits.\n\n⟦Bring ID.⟧\n\nPlease sign up by ⟦Friday.⟧\n\nMeet at reception.',
    },
    {
      name: 'one of its two paragraphs is written anew and another one comes between them',
      before: 'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring ID.⟧',
      after: 'Please sign up by Friday.\n\nDoors open at nine.\n\n⟦Bring ID.⟧',
    },
    {
      name: 'one of its two paragraphs is written anew below the other one',
      before: 'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring ID.⟧',
      after: '⟦Bring ID.⟧\n\nPlease sign up by Friday.\n\nMeet at reception.',
    },
    ...['Public launch is on', 'Come to the public launch on'].map((launch) => ({
      name: `its date passes to another event beside its second paragraph: ${launch}`,
      before:
        'Public launch is on 24 June.\n\nTraining for pilots starts on ⟦16 May.⟧\n\n⟦Bring ID.⟧',
      after: `Course deferred indefinitely.\n\n${launch} 16 May.\n\n⟦Bring ID.⟧\n\nMeet at reception.`,
    })),
    {
      name: 'its date stands behind its second paragraph, and both are one paragraph now',
      before:
        'All visitors need to complete registration by ⟦Friday.⟧\n\n⟦Bring identification documents for inspection⟧.',
      after:
        '⟦Bring identification documents for inspection⟧. Concert tickets go on sale Friday.\n\nMeet at reception.',
    },
    {
      name: 'its section is written anew below a new paragraph, and it begins with a blank',
      before:
        '## Arriving\n\nMost people come by bus and leave their bags at the⟦ front desk⟧.\n\nDinner is served from six until nine.\n\n## Leaving',
      after:
        '## Arriving\n\nThere is room for your car behind the house.\n\nGuests may leave bags at the ⟦front desk⟧, by the door, until ten at night.\n\nThe kitchen closes early in winter.\n\n## Leaving',
    },
  ])('$name', ({ before, after }) => {
    const page = commented(before);

    expect(findCommentThreadRanges(page)).not.toEqual([]);
    expect(findCommentThreadRanges(rebuilt(page, after))).toEqual(
      findCommentThreadRanges(commented(after)),
    );
  });

  test.each([
    { side: 'before', pageOf: (typed: string) => `Sit down, ${typed}⟦they tell you⟧ later.` },
    { side: 'after', pageOf: (typed: string) => `Sit down, ⟦they tell you⟧${typed} later.` },
  ])('someone types right $side it, letter by letter', ({ pageOf }) => {
    const text = 'in the big hall ';
    let page = commented(pageOf(''));
    for (let typed = 1; typed <= text.length; typed += 1) {
      const after = pageOf(text.slice(0, typed));
      page = rebuilt(page, after);
      expect(findCommentThreadRanges(page), after).toEqual(
        findCommentThreadRanges(commented(after)),
      );
    }
  });
});

describe('a comment is on no words when', () => {
  test.each([
    {
      name: 'a copy above the code matches its old indentation and the original is indented further',
      before: '```js\ninit()\ns⟦ave⟧()\nclose()\n```',
      after: '```js\ninit()\nsave()\nreinit()\n  save()\nclose()\n```',
    },
    {
      name: 'a copy of its first line of code is put above the block',
      before: '# Setup\n\n```js\n⟦save()⟧\nfinalize()\n```',
      after: '# Setup\n\nsave()\n\n```js\nsave()\nfinalize()\n```',
    },
    {
      name: 'its partially selected number changes but the selected digits stay at the same offset',
      before: 'Plan allows 1⟦10 users⟧ per brain. Billing is monthly.',
      after: 'Plan supports 210 users per brain. Billing is yearly.',
    },
    {
      name: 'its number survives only inside a longer number',
      before: 'Plan allows ⟦10 users⟧ per brain. Billing is monthly.',
      after: 'Plan supports 110 users per brain. Billing is yearly.',
    },
    {
      name: 'its word is deleted',
      before: 'We ship the ⟦new⟧ site on Monday.',
      after: 'We ship the site on Monday.',
    },
    {
      name: 'nothing of its page is left',
      before: 'The ⟦quick brown fox⟧ jumps over the lazy dog.',
      after: 'Entirely different prose.',
    },
    {
      name: 'its line is deleted and another one has the same words',
      before: 'First mentions the ⟦target phrase⟧ here.\n\nSecond mentions the target phrase too.',
      after: 'Second mentions the target phrase too.',
    },
    {
      name: 'its line is deleted, the next one begins alike and a later one changes',
      before: '- Call ⟦the bank⟧ about the loan\n- Call the bank about the card\n- Lunch at noon',
      after: '- Call the bank about the card\n- Lunch at one',
    },
    {
      name: 'a new paragraph separates the words around its deleted value',
      before: 'Alpha ⟦target⟧ Omega.',
      after: 'Alpha\n\nA separate announcement.\n\nOmega.',
    },
    {
      name: 'its table cell is emptied and the next one filled',
      before: '| Room | State | Owner |\n|---|---|---|\n| Hall | ⟦closed⟧ | |',
      after: '| Room | State | Owner |\n|---|---|---|\n| Hall | | Alice |',
    },
    {
      name: 'its cell and the start of the next one change',
      before: '| Room | State | Owner |\n|---|---|---|\n| Hall | ⟦closed⟧ | Bob |',
      after: '| Room | State | Owner |\n|---|---|---|\n| Hall | done | Alice Bob |',
    },
    {
      name: 'another task takes its place',
      before: '- Paint the ⟦fence⟧\n- Mow the lawn',
      after: '- Order the chairs\n- Mow the lawn',
    },
    {
      name: 'a very long text takes the place of its word',
      before: 'Alpha ⟦beta⟧ gamma.',
      after: `Alpha ${'and then something else happened '.repeat(12)}gamma.`,
    },
    {
      name: 'the first of two equal lines had it and one of them is deleted',
      before: '- ⟦hi⟧\n- hi',
      after: '- hi',
    },
    {
      name: 'the last of three equal lines had it and one of them is deleted',
      before: '- hi\n- hi\n- ⟦hi⟧',
      after: '- hi\n- hi',
    },
    {
      name: 'one new line is equally like its line and the next one',
      before: 'Notes.\n\n⟦Ask Ana for the keys.⟧\n\nAsk Ben for the keys.\n\nLunch is booked.',
      after: 'Notes.\n\nAsk Mei for the keys.\n\nLunch is booked.',
    },
    {
      name: 'its words stand in the new paragraph beside other words',
      before:
        'Colors.\n\nA palette forces its own ⟦light or dark⟧ variant wherever it sits.\n\nFonts.',
      after: 'Colors.\n\nSystem follows the light or dark setting of your computer.\n\nFonts.',
    },
    {
      name: 'its date passes to the next paragraph when both are written anew',
      before:
        'The training for new pilots begins on ⟦16 May 2027⟧ with coffee at the dock.\n\nThe public launch is on 24 May 2027.',
      after:
        'We will run the course next month.\n\nCome to the opening on 16 May 2027 with music and dancing.',
    },
    {
      name: 'its date passes to the next sentence of the paragraph when both are written anew',
      before:
        'The training begins on ⟦16 May⟧ at the dock. The public launch is on 24 May with a brass band.',
      after: 'We will run the course next month. Come to the opening on 16 May for music.',
    },
    {
      name: 'its date passes to the next sentence of the paragraph, in Chinese',
      before: '培训于⟦五月十六日⟧在码头开始。公开活动于五月二十四日举行。',
      after: '我们下个月上课。请于五月十六日来听开幕音乐。',
    },
    {
      name: 'its date passes to a new sentence that shares only little words with its own',
      before: 'We go to the sea on ⟦16 May⟧ if it is hot.',
      after: 'We stay at home.\n\nCome to the fair on 16 May with us.',
    },
    {
      name: 'its date passes to a new sentence built on the same little words',
      before: 'The training for new pilots is on ⟦16 May⟧ at the dock with coffee.',
      after: 'We stay at home.\n\nThe opening of the fair is on 16 May at the beach for all.',
    },
    {
      name: 'its date passes to a new sentence that shares only one very long word with its own',
      before: 'Mandatory internationalization training starts on ⟦16 May⟧ at headquarters.',
      after:
        'Notice!\n\nThe new internationalization teams publish a report on 16 May alongside weekly updates from satellite offices.',
    },
    {
      name: 'its date passes to a new sentence that shares only one little word and some dots with its own',
      before: 'The application should arrive by ⟦16 May⟧ ... Bring identification.',
      after: 'Everything changed. Please wait.\n\nIt is to be in by 16 May ... Show a pass.',
    },
    {
      name: 'it is a short date marked with the blanks around it, and the date passes to a new sentence',
      before: 'The orientation begins on⟦ September 26, 2026 ⟧near the west entrance.',
      after:
        'We moved the training to winter.\n\nThe concert starts on September 26, 2026 with fireworks downtown.',
    },
    {
      name: 'its date passes to the next paragraph, which gains a sentence while its own loses one',
      before:
        'Meeting notes. The training begins on ⟦16 May⟧ at the dock.\n\nPublic launch is on 24 May with a brass band.',
      after:
        'New headline.\n\nPublic launch is on 16 May with a brass band. Course resumes next month.',
    },
    {
      name: 'only three letters of a long word are marked and the word passes to another sentence',
      before: 'The guide to our ⟦int⟧ernationalization is on the second shelf.',
      after:
        'Everything has moved.\n\nAsk Mina about our internationalization budget for next year.',
    },
    {
      name: 'its date passes to a sentence that moves into its place from the paragraph above',
      before:
        'Introductory note. Public launch is on 24 June with a brass band.\n\nTraining for pilots starts on ⟦16 May⟧ at the remote dock.',
      after: 'Course deferred indefinitely.\n\nPublic launch is on 16 May with a brass band.',
    },
    {
      name: 'its date passes to one of two equal sentences and the other one stays',
      before:
        'Safety training for new pilots starts on ⟦16 May⟧ with detailed instructions at the remote headquarters.\n\nPublic launch starts on 24 June with pop music.\n\nPublic launch starts on 24 June with pop music.',
      after:
        'Course deferred indefinitely.\n\nPublic launch starts on 16 May with pop music.\n\nPublic launch starts on 24 June with pop music.',
    },
    {
      name: 'its date becomes a sentence of its own behind another question',
      before: 'When do applications close? ⟦16 May⟧ is the filing deadline.',
      after: 'Filing postponed. Concert opening night? 16 May! Tickets available now.',
    },
    {
      name: 'it is a long date and passes to a sentence that keeps all its other words',
      before:
        'The orientation begins on ⟦September 26, 2026 at noon⟧ near the west entrance.\n\nThe concert starts on October 3, 2026 with fireworks downtown.',
      after:
        'We moved the training to winter.\n\nThe concert starts on September 26, 2026 at noon with fireworks downtown.',
    },
    {
      name: 'its date passes to a sentence that moves into its place in other words',
      before:
        'Introductory note. Public launch is on 24 June with a brass band.\n\nTraining for pilots starts on ⟦16 May⟧ at the remote dock.',
      after: 'Course deferred indefinitely.\n\nCome to the public launch on 16 May.',
    },
    {
      name: 'its date passes to a sentence like its own, between other words',
      before:
        'The pilots begin training on ⟦16 May⟧ at the dock.\n\nThe cooks begin training on 24 May.',
      after: 'The pilots begin later.\n\nTraining the cooks begins 16 May.',
    },
    {
      name: 'its sentence is deleted and the next one takes its date',
      before:
        'The training begins on ⟦16 May⟧ at the dock.\n\nThe public launch is on 24 May with a brass band.\n\nBring cash.',
      after: 'The public launch is on 16 May with a brass band.\n\nBring cash.',
    },
    {
      name: 'its sentence gives way to two new ones and the first has its date',
      before: 'The training begins on ⟦16 May⟧ at the dock.',
      after: 'Come to the opening on 16 May for music.\n\nWe stay at home.',
    },
    {
      name: 'its sentence gives way to two new ones in its paragraph and the first has its date',
      before: 'The training for new pilots begins on ⟦16 May⟧ with coffee at the dock.',
      after: 'Come to the opening on 16 May for music. We stay at home.',
    },
    {
      name: 'its sentence gives way to two new ones in its paragraph and the second has its date',
      before: 'The training for new pilots begins on ⟦16 May⟧ with coffee at the dock.',
      after: 'We stay at home. Come to the opening on 16 May for music.',
    },
    {
      name: 'its amount passes to the next line, which is like its own, and a line is added above',
      before: '- Rent costs ⟦£450⟧ per month\n- Food costs £300 per month',
      after: '- Prices for May\n- Rent is now paid by the landlord\n- Food costs £450 per month',
    },
    {
      name: 'its amount passes to the next sentence, which is like its own, and one is added in front',
      before: 'Rent costs ⟦£450⟧ per month. Food costs £300 per month.',
      after: 'Prices for May. Rent is now paid by the landlord. Food costs £450 per month.',
    },
    {
      name: 'its amount passes to the line before, which is like its own, and a line is added below',
      before: '- Food costs £300 per month\n- Rent costs ⟦£450⟧ per month',
      after: '- Food costs £450 per month\n- Rent is now paid by the landlord\n- Drinks are free',
    },
    {
      name: 'its words open another sentence, with nothing in front of them in either',
      before: '# Billing rules\n\n⟦Refunds⟧ require authorization immediately.',
      after: '# Shipping rules\n\nRefunds apply exclusively to freight charges.',
    },
    {
      name: 'its line is deleted and another one has the same words in capitals',
      before:
        'Guests must check the ⟦ferry schedule⟧ before booking rooms on the island.\n\nStaff print the Ferry Schedule at noon each Friday.',
      after: 'Staff print the ferry schedule at noon each Friday.',
    },
    {
      name: 'its table row is deleted and a paragraph uses the same words',
      before: `${table(['Task', 'Note'], ['Trip', 'Consult the ⟦ferry schedule⟧ before booking any excursion'])}\n\nWelcome.`,
      after: `${table(['Task', 'Note'], ['Food', 'Order lunch'])}\n\nLocal guides print the ferry schedule for travelers who come in winter.`,
    },
    {
      name: 'its paragraph is deleted and a table row uses the same words',
      before: 'Local guides print the ⟦ferry schedule⟧ for travelers who come in winter.',
      after: table(
        ['Task', 'Note'],
        ['Trip', 'Consult the ferry schedule before booking any excursion'],
      ),
    },
    {
      name: 'its words end one new paragraph and begin the next',
      before: 'Most people leave their bags at the ⟦front desk⟧ until dinner.',
      after: 'There is a lawn at the front\n\nDesk drawers are locked at night, so ask Mina.',
    },
    {
      name: 'its words stand twice in the new paragraph',
      before: 'Travel.\n\nCheck the ⟦ferry schedule⟧ before you book a room.\n\nFood.',
      after:
        'Travel.\n\nWe print the ferry schedule every spring, and the ferry schedule online is newer.\n\nFood.',
    },
    {
      name: 'its words stood twice in the paragraphs that one new one replaces',
      before:
        'Money.\n\nAsk ⟦the bank⟧ for a loan this week.\n\nPay the bank its yearly fee.\n\nFood.',
      after: 'Money.\n\nSomebody should ask the bank whether Monday suits them.\n\nFood.',
    },
    {
      name: 'it is only a blank at the end of the page and the page changes',
      before: '```\nrun⟦ ⟧\n```',
      after: '```\nstop\n```',
    },
    {
      name: 'its state passes on to the next entry and nothing else tells the two apart',
      before: '## Login\n\n**State:** ⟦in review⟧\n\n## Search\n\n**State:** open',
      after: '## Login\n\n**State:** done\n\n## Search\n\n**State:** in review',
    },
  ])('$name', ({ before, after }) => {
    const page = commented(before);

    expect(findCommentThreadRanges(page)).not.toEqual([]);
    expect(rebuilt(page, after).toJSON()).toEqual(parse(after).toJSON());
  });
});

test.each(['Alpha ⟦beta ⟧gamma.', 'Alpha⟦ beta⟧ gamma.', 'Alpha ⟦be⟧ta gamma.', 'Alpha⟦ ⟧beta.'])(
  'a rebuild that changes nothing leaves a comment on exactly its letters: %s',
  (markdown) => {
    const page = commented(markdown);

    expect(rebuilt(page, markdown).toJSON()).toEqual(page.toJSON());
  },
);

test.each([
  { on: 'only a mention', page: 'Ask <@usr_7km2xp9qa4ls> first.', kept: [] },
  {
    on: 'three paragraphs with a mention between them',
    page: 'Alpha.\n\n<@usr_7km2xp9qa4ls>\n\nBeta.',
    kept: ['Alpha.', 'Beta.'],
  },
  {
    on: 'a mention at the top of the page and the words below it',
    page: '<@usr_7km2xp9qa4ls>\n\nAlpha.',
    kept: ['Alpha.'],
  },
])('a comment on $on leaves the page as it is when another line changes', ({ page, kept }) => {
  const doc = parse(`${page}\n\nMore.`);
  const range =
    kept.length === 0 ? { from: 5, to: 6 } : { from: 1, to: rangeOf(doc, 'More.', 1).from - 2 };
  const marked = withThread(doc, range, 'thread-1');
  expect(findCommentThreadRanges(marked)).toHaveLength(kept.length + 1);
  const next = `${page}\n\nMore of it.\n`;

  const after = rebuilt(marked, next);

  expect(mdManager.serialize(after.toJSON())).toBe(next);
  expect(findCommentThreadRanges(after).map(({ from, to }) => after.textBetween(from, to))).toEqual(
    kept,
  );
});

test('three thousand comments keep their places in a long table that gets a column', () => {
  const orders = Array.from({ length: 3_000 }, (_, n) => [
    `Order ${n}`,
    `Customer ${n * 7} wants ${n % 40} chairs and two tables by the window, paid in advance.`,
  ]);
  const tableOf = (rows: readonly (readonly string[])[]) =>
    schema.node('doc', null, [
      schema.node(
        'table',
        null,
        rows.map((cells) =>
          schema.node(
            'tableRow',
            null,
            cells.map((text) =>
              schema.node('tableCell', null, [schema.node('paragraph', null, [schema.text(text)])]),
            ),
          ),
        ),
      ),
    ]);
  const page = new Transform(tableOf(orders));
  page.doc.descendants((node, pos) => {
    if (!node.isText || !node.text?.startsWith('Customer')) return;
    const threadId = node.text.split(' ')[1];
    page.addMark(pos, pos + 8, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  });
  const customers = (doc: PmNode) =>
    findCommentThreadRanges(doc).map(({ threadId, to }) => [
      threadId,
      doc.textBetween(to, to + 1 + threadId.length),
    ]);

  const after = carryCommentThreadMarks(
    page.doc,
    tableOf(orders.map((cells) => [...cells, 'Open'])),
  );

  expect(customers(page.doc)).toHaveLength(3_000);
  expect(customers(after)).toEqual(customers(page.doc));
});

test('a comment on the next paragraph does not hold another one on a sentence written anew', () => {
  const doc = parse('All visitors need to complete registration by Friday.\n\nBring ID.');
  const page = withThread(
    withThread(doc, rangeOf(doc, 'Friday.', 1), 'thread-1'),
    rangeOf(doc, 'Bring ID.', 1),
    'thread-2',
  );

  const after = rebuilt(
    page,
    'Campus visits.\n\nPlease sign up by Friday.\n\nBring ID.\n\nMeet at reception.',
  );

  expect(findCommentThreadRanges(after).map(({ threadId }) => threadId)).toEqual(['thread-2']);
});

test('every comment of a page is carried, and none of them reaches the Markdown', () => {
  const doc = parse('Alpha beta.\n\nGamma delta.');
  const page = withThread(
    withThread(doc, rangeOf(doc, 'Alpha', 1), 'thread-1'),
    rangeOf(doc, 'delta', 1),
    'thread-2',
  );
  const next = 'Alpha beta.\n\nGamma delta.\n\nMore.\n';

  const after = rebuilt(page, next);

  expect(
    findCommentThreadRanges(after).map(({ threadId, from, to }) => [
      threadId,
      after.textBetween(from, to),
    ]),
  ).toEqual([
    ['thread-1', 'Alpha'],
    ['thread-2', 'delta'],
  ]);
  expect(mdManager.serialize(after.toJSON())).toBe(next);
});
