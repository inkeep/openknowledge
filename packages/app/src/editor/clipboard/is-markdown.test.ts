import { describe, expect, test } from 'vitest';
import { isMarkdown } from './is-markdown.ts';

test.each([
  '# heading',
  '**Travel plan**\n\n- Pack lunch\n- Check [tickets](trip.md)\n\n17:30 train from Berlin',
  '## Programme\n\n09:00 Registration\n10:00 **Keynote** by Ana\n12:30 Lunch',
  '# Schedule\n10:30 Budget\n11:00 Floor',
  '# 日程\n9:00–10:00 会議',
  '## Rota\n- Time: 10:30\n  Lead: Ana\n- Time: 11:00\n  Lead: Lee',
  '## Months\n\n1. January\n2. February\n3. March',
  '1. Open the folder\n\nWait for it.\n\n2. List all files',
  '# Contact\n\nName: Ana\nPhone: 555 0100\n\n- Call after ten',
  '## Contact\n\nName: Ana\nPhone: 555 0100\n\n- Call after ten',
  '## Costs\n\n- Food 30\n- Tent 45\n\nTotal = 75 €',
  '### Area\n\nA = l * w\n\nMeasure **both** sides twice.',
  '## Usage\n\nRun it like this:\n\ntool -v input.txt\n\nThen open the file.',
  '- Milk\n- Eggs\n\n\n- Screws\n- Paint',
  '# Notes\n\n  ## Next\n\n- Bring water',
  '# Garden\n\nWater early; the sun is hot at noon.',
  '# 日程\n\n午後三時集合',
  '# Contact\n\n**Name:** Ana\n**Phone:** 555 0100',
  '# Reading list\n\n[One](one.md)\n[Two](two.md)',
  '# Photos\n\n![One](one.png)\n\n![Two](two.png)',
  '# Projects\n\n[[Garden]]\n[[House]]',
  '# Garden\n\n<Callout type="note">\n\nblue\n\n</Callout>',
  '# Plan\n\n<aside>\nRest\n\n</aside>',
  '# Welcome\n\nHello world!',
  '# Shopping\n\n+ Milk\n+ Eggs',
  '### Plan\n\n- Walk north\n\nNext steps for the trip:\n\n+ Turn west',
  '## Beds[^1]\n\n[^1]: dry since May',
  '* * * Orchard\n* * * Vineyard',
  '> # Winter\n>\n> We watered the beds in the rain.',
  '# Packages\n\nStart with the `client` library.\n\n[client]: /ref\n[server]: /server',
  '**Timetable**\n\nAna\n\n10:00\n\nBo\n\n12:00\n\nKim',
  'Title\n=====',
  'Subtitle\n----',
  '- one\n- two',
  '- [x] Order\n  - Milk\n  + Bread\n- [ ] Pay',
  '  - Fruit\n- Order\n  - Milk\n  + Bread',
  '- [ ] 2027-01-04 10:00 Call Ana',
  '1. [ ] 2027-01-04 10:00 Call Ana',
  '> - [ ] 2027-01-04 10:00 Call Ana',
  '* [X] 00:01:02 Cut the intro',
  '2027-01-04 10:00 [Join planning](https://example.org/meet)',
  '[10:00] [Notes of Monday](notes/monday.md#open) and lunch',
  '2027-01-04 10:00 [Ana](mailto:ana@example.org)',
  '2027-01-04 10:00 [Plan](<My Plan.md>)',
  '2027-01-04 10:00 [Plan](plan.md "For Monday")',
  '2027-01-04 10:00 [Plan](<Team (Blue)/Plan.md>)',
  '2027-01-04 10:00 [Plan](Team/Plan(v1).md)',
  '2027-01-04 10:00 [The 00:30:00 cut](https://example.org/meet?start=2027-01-04T10:00:00Z)',
  '2027-01-04 10:00 [Join](https://example.org/a)\n2027-01-05 11:00 [Review](https://example.org/b)',
  '# Shots\n\n- [ ] 00:01:02 Cut the intro',
  '# Quick start\n\n`npm install`',
  '# Trim the clip\n\n#video\n\n``ffmpeg -ss 00:01:02 -metadata date=`date` clip.mp4``',
  '1. one\n2. two',
  '> quoted text',
  'Thank you for the update.\n> I will check\n> the time\n> and send\n> a message\n> when the\n> meeting\n> is over\n> later\n> today',
  '> 1. **Open** the menu\n> 1. **Save** the page',
  '| a | b |\n| - | - |\n| 1 | 2 |',
  '```typescript\nconst x = 1;\n```',
  '~~~js\ncode\n~~~',
  'Some text\n$$\n\\frac{a}{b}\n$$',
  'see [the docs](https://example.com)',
  'use `npm install` to add deps',
  'this is **bold** text',
  'this is __bold__ text',
  'this is ~~struck~~ text',
  "Tom's *favorite* movie",
  'text _foo_ text',
  '*favorite*',
  '_foo_',
  '<Callout type="note">body</Callout>',
  '<Image/>',
  '<img src="x.png" />',
  'Some <u>foo</u> text',
])('reads as Markdown: %j', (text) => {
  expect(isMarkdown(text)).toBe(true);
});

test.each([
  '',
  'hello world',
  'if (x > y) {',
  'compare x > y and a < b',
  '# Network\nPort 22\nPermitRootLogin no',
  '# Build the image\nFROM node:24\nCOPY package.json /app/',
  '# Build outputs\n.DS_Store\nnode_modules/',
  '# Server\nport: 8080\nhosts:\n  - a.example.org\n  - b.example.org',
  '## Services\n- name: web\n  port: 80\n- name: db\n  port: 81',
  '- Key: Name\n  Value: web\n- Key: Team\n  Value: garden',
  '# Nightly jobs\n02:30 backup.sh --all\n03:30 clean.sh',
  '# support\n16:30 I can help',
  '# Ana\n16:30 Meet me at 17:00',
  '12. April\nDruck abgeholt.\n13. April\nKisten gepackt.',
  '2025. Sold out by noon\n2026. Rain until two',
  '* * * * MON-FRI /opt/quay/open',
  '@@ -1,2 +1,2 @@\n- old\n  shared\n+ new',
  '    - old name\n    + new name',
  '[10:32] Ana: ready?\n[10:33] Ben: **yes**',
  '12:04:02 WARN disk *almost* full',
  '12:04:01 INFO start\n12:04:02 WARN disk *almost* full\n12:04:09 INFO stop',
  '    command output\n\n- one\n- two',
  '- 2026-12-30 10:00 started',
  '1. 2026-12-30 10:00 started',
  '2026-12-30 10:00 [main](Server.java:57) ready',
  '2026-12-30 10:00 [lint](README.md:12) too long',
  '2026-12-30T10:00:04Z [GET](https://api.example.org/orders/12) 404',
  '10:00:04 [GET](/orders/12) 200',
  '# Start the agent\n`ssh-agent -s`',
  '# Login setup\n\n`ssh-add -l`\n# Trim the clip\n`ffmpeg -ss 00:01:02 -i clip.mp4`\n# Finish\n\nexit 0',
  '# Restart the server\nStop-Service -Name Relay\nStart-Service -Name Relay\nCopy-Item .\\logs\\* C:\\Logs',
  'tar -cf archive.tar `find . -name data`',
  `const url = \`\${base}/orders/\${id}\`;`,
  '// Call `save()` when finished',
  '# Calculate a total\ndef add(a, b):\n    return a + b',
  '# Prepare the data\nRscript --vanilla clean.R',
  '# Distance\nreturn a**2 + b**2',
  '# Start\nhandlers[0](event)',
  '# Site\n<IfModule ssl>\nListen 443\n</IfModule>',
  '## Termine\n\n- 1. Januar Miete\n  1. Februar Miete',
  '> 1. **Januar** Miete\n> 1. **Februar** Miete',
  'this has a stray ` backtick',
  'plain <u> opener only here',
  '<u>\nfoo\n</u>',
  '<p>',
  '----',
  'hello -- world',
  'snake*case*var',
  'snake_case_var',
  '~strike~',
  '\\*not emphasis\\*',
  '\\\\foo',
  '\\n word',
  `# Clean up\n${'date\n'.repeat(10)}find . \\( -name a.log -o -name b.log \\) -delete`,
])('reads as plain words: %j', (text) => {
  expect(isMarkdown(text)).toBe(false);
});

test('a dated line with a link keeps the formatting that it is copied with', () => {
  const appointment = '2027-01-04 10:00 [Join planning](https://example.org/meet)';
  expect(isMarkdown(appointment, 'plaintext')).toBe(true);
  expect(isMarkdown(appointment, 'generic')).toBe(false);
});

const numbered = (count: number, line: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => line(i + 1)).join('\n');

test.each([
  ['**We watered the beds in the rain.**', true],
  ['we watered the beds in the rain', false],
  ['docker build .', false],
])('single-sign titles with entries like %s', (entry, expected) => {
  const diary = numbered(4, (n) => `# Day ${n}\n\n${entry}\n`);
  expect(isMarkdown(diary)).toBe(expected);
});

test.each([
  ['ten points', numbered(10, (n) => `- point ${n}`)],
  ['a quotation alone', numbered(10, () => '> Please keep this note.')],
  [
    'a quoted letter with a greeting and a gap',
    `> Dear Ana,\n>\n${numbered(9, () => '> Please keep this note.')}`,
  ],
  [
    'a guide with one number left out of a list',
    '## Set up\n\nRead [the guide](guide.md).\n\n```sh\npump open\n```\n\n1. Open the pump\n2. Wait\n4. Close it',
  ],
  [
    'a reply quoting two other writers',
    `Danke für die Nachricht.\n> Mia schrieb:\n${numbered(12, (n) => `> > Zeile ${n}`)}`,
  ],
  [
    'a diary whose days are titles with a single sign',
    ['Monday', 'Tuesday', 'Wednesday', 'Thursday']
      .map((day) => `# ${day}\n\nWe watered the beds in the rain.`)
      .join('\n\n'),
  ],
  [
    'a talk whose slides are titles with a single sign',
    numbered(6, (n) => `# Slide ${n}\n\nCheck the gate code first.\n\n---\n`),
  ],
  [
    'instructions with a shared margin',
    '   Preparing the studio\n\n   1. Set up lights\n      1. Test lamps\n      2. Check cables\n   2. Focus lens',
  ],
  [
    'two lists separated by a fence',
    '1. Save\n2. Close\n```\nstart\n```\n1. Load\n2. Read\n3. Edit\n4. Save\n5. Close',
  ],
  ['steps aligned after a tab', '1.\tStart\n   2. Wait\n3. Finish'],
  ...['```', '~~~'].map((fence) => [
    `a title above settings between ${fence}`,
    `## Configure\n\n${fence}\n${numbered(12, (n) => `PORT_${n}=${3000 + n}`)}\n${fence}`,
  ]),
  ['points that begin with a list on their own line', numbered(10, (n) => `- - - Orchard ${n}`)],
  [
    'notes with a word above each list',
    `Notes from Tuesday\n\n${['Attendees', 'Decisions', 'Actions'].map((word) => `${word}:\n\n- Ask Maria\n- Call Tom`).join('\n\n')}`,
  ],
  [
    'points with a word in front of each detail',
    numbered(4, (n) => `- City ${n}\n  - Hotel: booked\n  - Flight: booked`),
  ],
  ['points set in by one space with a star', `## Notes\n\n${numbered(10, (n) => ` * point ${n}`)}`],
  [
    'steps set in below a sentence that ends in a colon',
    `Here are the steps to follow:\n${numbered(10, (n) => `  - Open project ${n}`)}`,
  ],
  [
    'paragraphs set in below their titles',
    numbered(4, (n) => `## Pump ${n}\n\n  Open the pump first.\n  Then water the beds.\n`),
  ],
  [
    'set-in paragraphs whose last line is short',
    numbered(
      3,
      (n) =>
        `## Pump ${n}\n\n  Open the pump first and then\n  water the beds until all are\n  wet.\n`,
    ),
  ],
  [
    'a paragraph that begins with the word class',
    `## Timetable\n\nclass starts at nine in the morning\n\n${numbered(9, () => 'We watered the beds.')}`,
  ],
  ['forty numbers', numbered(40, (n) => `${n}. step`)],
  ['ten to-dos', numbered(10, (n) => `- [ ] task ${n}`)],
  [
    'a table of eight rows',
    `| Crop | Month |\n| --- | --- |\n${numbered(8, (n) => `| Bean ${n} | ${n} |`)}`,
  ],
  [
    'minutes with titles',
    `# Garden\n\nWho came: Ana, Bo.\n\n## Beds\n\n${numbered(12, (n) => `Bed ${n} is dry.`)}`,
  ],
  ['a title and twelve sentences', `# Garden\n\n${numbered(12, () => 'We watered the beds.')}`],
  [
    'a list with a path that holds a star',
    numbered(12, (n) => (n === 5 ? '- look into src/*.ts for the rest' : `- point ${n}`)),
  ],
  [
    'a letter with three points',
    `${numbered(9, () => 'We walked along the river until it got dark.')}\n\n- the bridge\n- the mill\n- the ferry`,
  ],
  [
    'an answer with bold words and code in its sentences',
    numbered(16, (n) =>
      n % 2 ? `**Step ${n}** opens the gate with \`open\` and waits for it.` : '',
    ),
  ],
  [
    'an answer copied from a terminal, with a margin',
    `Here is the plan.\n${numbered(12, (n) => `  **Step ${n}** takes a morning in the garden.`)}`,
  ],
  [
    'a title, code in a fence and sentences',
    `## Beds\n\n\`\`\`py\nfor bed in beds:\n    water(bed)\n\`\`\`\n\n${numbered(12, () => 'We watered the beds.')}`,
  ],
  [
    'a title and Markdown shown in a longer fence',
    `## Beds\n\n\`\`\`\`md\n\`\`\`py\nfor bed in beds:\n    water(bed)\n\`\`\`\n\`\`\`\`\n\n${numbered(12, () => 'We watered the beds.')}`,
  ],
  [
    'a title and commands in an indented block',
    `## Water the beds\n\nOpen the pump first:\n\n    pump open\n    if dry:\n        pump wait\n\n${numbered(9, () => 'We watered the beds.')}`,
  ],
  [
    'a title and nested HTML',
    `## Beds\n\n<p align="center">\n  <img src="beds.png">\n</p>\n\n${numbered(10, () => 'We watered the beds.')}`,
  ],
  [
    'a title and link addresses on lines of their own',
    `## Beds\n\n${numbered(10, () => 'We watered the beds.')}\n\n[plan]:\n  https://example.com/plan\n[map]:\n  https://example.com/map`,
  ],
  [
    'a title and points that go on further to the right',
    `## Beds\n\n${numbered(8, (n) => `- Bed ${n} is dry and\n    needs a lot of water.`)}`,
  ],
  [
    'a title and points set in below a sentence',
    `## Beds\n\nThese beds are dry:\n${numbered(10, (n) => `  - Bed ${n}`)}`,
  ],
  [
    'points that end in a colon, each with a sentence set in below it',
    numbered(6, (n) => `- Before bed ${n}:\n    Confirm that the pump is open.`),
  ],
  [
    'two lists in a text, the second one going on',
    '1. Open the pump\n2. Wait\n\nThen look at the beds.\n\n4. Close the pump\n5. Go home',
  ],
  [
    'steps with steps set in below them',
    '1. Open the pump\n   1. Turn the key\n   2. Wait\n2. Water the beds\n   1. Beans\n   2. Peas\n3. Close it',
  ],
  [
    'a title and points, each with steps set in below it',
    `## Beds\n\n${numbered(6, (n) => `- Bed ${n}\n   1. Open the pump.\n   2. Water it.`)}`,
  ],
  ['points with less room before some of them', '1. Open the pump\n  2. Wait\n3. Close it'],
  ['two lists below a title each', '## Beds\n1. Beans\n2. Peas\n## Water\n1. Pump\n2. Hose'],
  ['a list whose numbers are all the same', '1. Open the pump\n1. Wait\n1. Close the pump'],
  [
    'a title and a long list whose numbers are all the same',
    `## Beds\n\n${numbered(12, (n) => `1. Water bed ${n}`)}`,
  ],
  [
    'a list whose numbers are all the same, below firsts of months in a fence',
    `## Beds\n\n\`\`\`\n1. Januar\n1. Februar\n\`\`\`\n\n${numbered(12, (n) => `1. Water bed ${n}`)}`,
  ],
  [
    'a list whose numbers are all the same, with one step that begins with a month',
    `## Reports\n\n${numbered(12, (n) => (n === 8 ? '1. August report' : `1. Report ${n}`))}`,
  ],
  [
    'a letter whose set-in paragraphs are short',
    `## To Ana\n\n  "No."\n\n  Thank you.\n\n  Open the pump first; then water the beds.\n\n${numbered(9, () => 'We watered the beds.')}\n\n  Bo`,
  ],
  [
    'a Chinese story whose paragraphs begin with two wide blanks',
    `## 花园\n\n${numbered(8, (n) => (n % 2 ? '　　“好。”\n' : '　　今天我们在花园里种了豆子和番茄。\n'))}`,
  ],
  [
    'a list and years in a fence',
    `1. Open the pump\n2. Wait\n\n\`\`\`\n1992. Beans\n1995. Peas\nbeds = 2\nlitres = 3\npump = 1\n\`\`\``,
  ],
  [
    'a title and years in a fence',
    `## Beds\n\n\`\`\`\n1992. Beans\n1995. Peas\n\`\`\`\n\n${numbered(12, () => 'We watered the beds.')}`,
  ],
  [
    'a title and points with a line below',
    `## Beds\n\n${numbered(8, (n) => `- Bed ${n}\n\n  Bed ${n} is dry.`)}`,
  ],
  [
    'a Japanese text with a link',
    `${numbered(11, () => '今日は庭で豆とトマトを植えました。')}\n[地図](map.md)を見てください。今日は庭です。`,
  ],
])('Markdown of ten lines and more, also with Windows line ends: %s', (_what, text) => {
  expect(isMarkdown(text)).toBe(true);
  expect(isMarkdown(text.replaceAll('\n', '\r\n'))).toBe(true);
});

test.each([
  [
    'a program with a template string',
    numbered(14, (n) => `const bed${n} = await water(\`bed-${n}\`, { litres: ${n} });`),
  ],
  [
    'a program with comments',
    numbered(14, (n) => (n % 3 ? `    total += beds[${n}]` : `# Add bed ${n} to the total`)),
  ],
  [
    'commands whose comments stand alone',
    ['Install the video tools', 'Bring the clips together', 'Clean the folder up']
      .map(
        (title, i) =>
          `# ${title}\n\n${['brew install ffmpeg', 'npm run join clips', 'npm run clean'][i]}`,
      )
      .join('\n\n'),
  ],
  ['a file of comments with blank lines', numbered(8, (n) => `# Example ${n}\n`)],
  [
    'a program whose comments stand alone',
    numbered(5, (n) => `# Water bed ${n}\n\npump.open(beds[${n}])\n`),
  ],
  [
    'settings whose comments stand alone',
    numbered(5, (n) => `# Bed number ${n}\n\nBED_${n}_LITRES=${n}\n`),
  ],
  [
    'folders to ignore whose comments stand alone',
    numbered(5, (n) => `# Dependencies ${n}\n\nnode_modules/${n}\ndist/${n}\n`),
  ],
  [
    'a settings file with a list',
    `# When to water\nbeds:\n${numbered(6, (n) => `  - name: bed ${n}\n    litres: ${n}`)}`,
  ],
  [
    'a program with a comment that looks like a title',
    `import csv\n\n## Read the beds\n\nwith open("beds.csv") as f:\n    for bed in csv.reader(f):\n        if bed:\n            print(bed)\n\nprint("Done")`,
  ],
  [
    'a function with a long description',
    `def water(bed):\n    """Water *one* bed.\n\n${numbered(12, () => '    We watered the beds.')}\n    """\n    return pump(bed)`,
  ],
  [
    'a class with a blank line below its name',
    `class Bed:\n\n    def __init__(self):\n        self.open()\n\n${numbered(4, () => '    def water(self, gardener, pump):\n        return pump.open(self, gardener)\n')}`,
  ],
  [
    'settings with a comment that looks like a title',
    `## Water\n\non: morning\njobs:\n  water:\n    runs-on: pump\n    steps:\n      - run: open\n      - run: wait\n      - run: close`,
  ],
  [
    'settings that are a list',
    `## Water\n\n- hosts: garden\n  tasks:\n    - name: open\n      pump:\n        state: on\n${numbered(8, (n) => `    - name: bed ${n}`)}`,
  ],
  [
    'settings with commands in a list',
    `## Water\n\nsteps:\n${numbered(6, (n) => `- run: |\n    pump open ${n}\n    pump wait`)}`,
  ],
  [
    'settings under names in a list',
    `## Water\n\nsteps:\n${numbered(8, (n) => `- bed${n}:\n    litres: ${n}`)}`,
  ],
  [
    'the holidays of a year',
    '1. Januar – Neujahr\n6. Januar – Heilige Drei Könige\n1. Mai – Tag der Arbeit\n8. August – Friedensfest\n15. August – Mariä Himmelfahrt\n3. Oktober – Tag der Deutschen Einheit\n31. Oktober – Reformationstag\n1. November – Allerheiligen\n25. Dezember – Weihnachten\n26. Dezember – Zweiter Weihnachtstag',
  ],
  ['three dates', '3. oktober: Kari\n25. desember: Ola\n26. desember: Nils'],
  ['the turn of a year', '30. Dezember: Ola\n31. Dezember: Nils\n1. Januar: Kari'],
  [
    'the turn of a year with a blank line in it',
    '30. Dezember: Ola\n31. Dezember: Nils\n\n1. Januar: Kari',
  ],
  ['years marked behind the margin of the first', '1990. Beans\n  1993. Pump\n  1996. Well'],
  ['dates set in below a point', '1. Holidays\n   1. Januar\n   6. Januar\n   25. Dezember'],
  ...[' ', '  ', '\t'].map((gap) => [
    `a table of times for cron with ${JSON.stringify(gap)} before each command`,
    `${numbered(7, (n) => `* * * * *${gap}/opt/quay/job-${n}`)}\n0 8 * * *${gap}/opt/quay/open\n0 18 * * *${gap}/opt/quay/close\n0 20 * * *${gap}/opt/quay/report`,
  ]),
  ...['9-17 * * 1-5', '*/2 * * 1-5', '3 * * 1-5', '* * * MON-FRI', '* 1 jan,jul sun'].map(
    (times) => [
      `a table of times for cron at * ${times}`,
      numbered(10, (n) => `* ${times} /opt/quay/job-${n}`),
    ],
  ),
  [
    'settings with comments set in between them',
    `## Server defaults\n\n${numbered(5, (n) => `PORT_${n}=${3000 + n}\n  # Port of bed ${n}`)}`,
  ],
  [
    'a program with comments set in below a condition',
    `## Startup\n\nif ready:\n${numbered(4, (n) => `    # open pump ${n}\n    pump${n}.open()`)}`,
  ],
  [
    'settings with comments that look like titles',
    '## Service schedule\n\n# Working hours\nOPEN=07:00\nCLOSE=17:00\n\n# Trips\nMAX_TRIPS=14\n# Contact\nCONTACT=desk',
  ],
  [
    'a list of settings with a list in it',
    `- name: web\n  ports:\n${numbered(10, (n) => `    - ${9000 + n}`)}`,
  ],
  [
    'columns in a database dump',
    `\`primary_key\` text NOT NULL,\n${numbered(10, (n) => ` \`backup_${n}\` text NOT NULL,`)}`,
  ],
  [
    'indented values after blank lines',
    '## Billing\n\nlocal:\n\n  tax: 5\n  fee: 1\n\nremote:\n\n  tax: 3\n  fee: 2',
  ],
  [
    'a class with methods separated by blank lines',
    '## Counter\n\nclass Counter:\n\n    def reset(self):\n        self.n = 0\n\n    def add(self):\n        self.n += 1\n\n',
  ],
  [
    'a broken component below a title',
    `## Setup\n\n<Guide>\n${numbered(12, () => 'Read this instruction.')}\n</Steps>`,
  ],
  [
    'an outline set in below points',
    numbered(4, (n) => `- Group ${n}\n  Parent heading\n    Child heading`),
  ],
  ...['|', '|-', '|+', '>', '>-', '>+', '   >-', '|  '].map((style) => [
    `a blank line before the text of a "${style}" setting`,
    `## Notice\n\nsubject: Opening times\nbody: ${style}\n\n  We open at nine.\n\n  See you there.\n\nsend: true`,
  ]),
  [
    'a blank line before the text of a setting in a list',
    numbered(4, (n) => `- body: |\n\n    Visit room ${n}.`),
  ],
  ['scripts set in below points', numbered(4, (n) => `- run: |\n    echo ${n}\n    npm test`)],
  ...['service', '"service one"', "'service one'"].map((key) => [
    `settings set in below ${key}`,
    numbered(4, () => `- ${key}:\n    image: beds\n    port: 80`),
  ]),
  [
    'the middle of a comment above a function',
    ' * Waters the beds.\n *\n * Beds that are wet are left out.\n * Beds without a pump, too.\n *\n * Each bed gets three litres.\n * The pump stops by itself.\n * It starts again at noon.\n * Call it once a day.\n * Rain counts as water.',
  ],
  [
    'settings indented like code',
    '## Prices\n\nadult:\n\n    price: 15\n    fee: 2\n\nchild:\n\n    price: 5\n    fee: 1',
  ],
  ['repeated firsts in a schedule', numbered(12, (n) => `1. Month ${n}, rent due`)],
  ...[
    ['1. ', 'Januar', 'Februar', 'März'],
    ['1. ', 'January 2027', 'May 2027', 'October 2027'],
    ['01. ', 'Januar', 'Februar', 'März'],
    ['1.  ', 'januar', 'mai', 'oktober'],
    ['1. ', 'tammikuuta', 'helmikuuta', 'maaliskuuta'],
    ['1. ', 'ledna', 'února', 'března'],
    ['1. ', 'januar', 'februar', 'mart'],
    ['1. ', 'Jan.', 'Sept.', 'Dezember'],
    ['1. ', 'Mrz.', 'Apr.', 'Mai'],
    ['1. ', 'Maerz', 'April', 'Mai'],
    ['1. ', 'čvn', 'čvc', 'srp'],
    ['1. ', 'јан', 'феб', 'мар'],
    ['1. ', '1. 2028', '2. 2028', '12. 2028'],
  ].flatMap(([first, ...months]) =>
    ['## Rent\n\nDue in 2027:\n\n', '## Rent\n'].map((title) => [
      `firsts of months such as ${first}${months[0]} below ${JSON.stringify(title)}`,
      title + numbered(12, (n) => `${first}${months[n % 3]} – bed ${n}`),
    ]),
  ),
  [
    'firsts of months right below a line of words',
    `## Rent\n\nDue in 2027:\n${numbered(12, (n) => `1. ${['Januar', 'Mai', 'August'][n % 3]} – bed ${n}`)}`,
  ],
  [
    'a program set in by two blanks, with a blank line below each condition',
    '## Batch job\n\nif ready:\n\n  send_email()\n  mark_sent()\n\nelse:\n\n  report_error()\n  stop()',
  ],
  [
    'firsts of months above steps whose numbers are all the same',
    `## Rent\n\n${numbered(12, (n) => `1. ${['Januar', 'Mai', 'August'][n % 3]} – bed ${n}`)}\n\nWhat to do:\n\n1. Open the pump\n1. Close it`,
  ],
  [
    'a program whose calls begin with a capital letter',
    '## Batch job\n\nif ready:\n\n  Notify()\n  Save()\n\nelse:\n\n  LED.on()\n  Stop()',
  ],
  [
    'a program with a line of plain words below a condition',
    '## Batch job\n\nif empty:\n\n  return total\n\nfor bed in beds:\n\n  water(bed)\n  note(bed)\n\nclose()',
  ],
  [
    'years below an underlined title',
    `Timeline\n--\n${numbered(10, (n) => `${1990 + 2 * n}. A new store`)}`,
  ],
  ['dates inside a point with a heading', '1. # Winter\n   3. January\n   8. January\n2. Spring'],
  ['one year on each line', numbered(10, (n) => `2024. We planted bed ${n} with beans.`)],
  [
    'years that come up more than once, set in below a title',
    `## Garden\n\n${numbered(16, (n) => `  ${2000 + Math.floor(n / 2)}. We planted another bed of beans.`)}`,
  ],
  [
    'years with what happened in them',
    `# Garden\n\n${numbered(16, (n) => `${1990 + 3 * n}. We planted another bed of beans.`)}`,
  ],
  ['a log', numbered(12, (n) => `2026-04-0${n % 10} 07:00:00 INFO bed=${n} watered in 12ms`)],
  [
    'changed lines',
    numbered(12, (n) => (n % 2 ? `- water the beds at ${n}` : `+ water the beds at ${n + 1}`)),
  ],
  ['lines below a code comment', `/* Beds */\n${numbered(12, (n) => `- bed ${n}`)}`],
  ['a transcript of shell prompts', numbered(12, (n) => `> echo $${n}`)],
  [
    'an unmarked answer immediately below a quote would be taken for the other writer’s words',
    `Here is the question.\n${numbered(10, () => '> Is it approved?')}\nI have not agreed to it.`,
  ],
])('code and data of ten lines and more, also with Windows line ends: %s', (_what, text) => {
  expect(isMarkdown(text)).toBe(false);
  expect(isMarkdown(text.replaceAll('\n', '\r\n'))).toBe(false);
});

const CODE = 'const litres = beds.length * perBed;';
const code = (count: number) => numbered(count, () => CODE);

describe('a long piece of code needs more than a stray sign', () => {
  test.each([
    ['two signs in 30 lines are not enough', `> quoted\n${code(28)}\n\`code\` reference`, false],
    ['three are', `> quoted\n${code(27)}\n\`code\` reference\nand **bold** word`, true],
  ])('%s', (_what, text, markdown) => {
    expect(isMarkdown(text)).toBe(markdown);
  });
});

describe('a text of many pages is judged like a short one', () => {
  const STEP =
    'Place the microphone near the speaker and record a short sample so you can check the level before starting the next interview.';
  const TITLE = '## Recording plan\n\n**Check the room.**\n\n';

  test.each([
    [
      'an answer with a title, bold words and steps',
      TITLE + numbered(400, (n) => `${n}. ${STEP}`),
      true,
    ],
    [
      'an answer with titles and points',
      numbered(80, (n) => `## Part ${n}\n\n${STEP}\n\n- ${STEP}`),
      true,
    ],
    ['points alone', numbered(400, () => `- ${STEP}`), true],
    [
      'years below a title and bold words',
      TITLE + numbered(400, (n) => `${1200 + 2 * n}. ${STEP}`),
      false,
    ],
    [
      'settings below a title',
      `## Rooms\n\n${numbered(400, (n) => `room-${n}:\n  seats: ${n}\n`)}`,
      false,
    ],
  ])('%s', (_what, text, markdown) => {
    expect(text.length).toBeGreaterThan(8_000);
    expect(isMarkdown(text)).toBe(markdown);
  });
});

test('a text of nothing but blank lines is judged at once', { timeout: 5_000 }, () => {
  expect(isMarkdown(' \n'.repeat(120_000))).toBe(false);
});

test('a very long word below a title is judged at once', { timeout: 5_000 }, () => {
  expect(isMarkdown(`# Title\n\nA${'b'.repeat(120_000)}`)).toBe(false);
});

describe('a very long text is read at its start and end only', () => {
  const FILLER = numbered(8_000, () => 'Plain prose without markdown shape.');
  const SIGNS = '# Heading\n\n- bullet\n\n```\ncode\n```\n';

  test.each([
    ['a schedule whose numbers repeat', '1. Monthly booking\n'.repeat(16_000), false],
    ['signs at its start', SIGNS + FILLER, true],
    ['signs at its end', `${FILLER}\n${SIGNS}`, true],
    ['signs in its middle', `${FILLER}\n${SIGNS}${FILLER}`, false],
    [
      'a sign that only the cut would make',
      `${'a'.repeat(32 * 1024 - 1)}>${'b'.repeat(200 * 1024)} text${'a'.repeat(32 * 1024 - 5)}`,
      false,
    ],
  ])('%s', (_what, text, markdown) => {
    expect(isMarkdown(text)).toBe(markdown);
  });
});
