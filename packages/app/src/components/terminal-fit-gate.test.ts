import { expect, test } from 'vitest';
import { isRenderedContainer, shouldFitForResize } from './terminal-fit-gate';

const SHOWN = { width: 742, height: 380 };
const HIDDEN = { width: 0, height: 0 };

test.for([
  { name: 'a shown box', entries: [{ contentRect: SHOWN }], fits: true },
  {
    name: 'a shown box among hidden ones',
    entries: [{ contentRect: HIDDEN }, { contentRect: SHOWN }],
    fits: true,
  },
  { name: 'a hidden box', entries: [{ contentRect: HIDDEN }], fits: false },
  {
    name: 'a box with no width yet',
    entries: [{ contentRect: { width: 0, height: 380 } }],
    fits: false,
  },
  {
    name: 'a box dragged down to no height',
    entries: [{ contentRect: { width: 742, height: 0 } }],
    fits: false,
  },
  { name: 'nothing', entries: [], fits: false },
])('a resize of $name fits the terminal to it: $fits', ({ entries, fits }) => {
  expect(shouldFitForResize(entries)).toBe(fits);
});

test.for([
  { name: 'shown', rect: SHOWN, computed: { width: '730px', height: '380px' }, rendered: true },
  {
    name: 'only as wide as its padding',
    rect: { width: 12, height: 380 },
    computed: { width: '0px', height: '380px' },
    rendered: false,
  },
  {
    name: 'hidden, its size a percentage',
    rect: HIDDEN,
    computed: { width: '100%', height: '100%' },
    rendered: false,
  },
  {
    name: 'of no resolved size',
    rect: SHOWN,
    computed: { width: 'auto', height: 'auto' },
    rendered: false,
  },
])(
  'a container that is $name has room for a terminal: $rendered',
  ({ rect, computed, rendered }) => {
    expect(isRenderedContainer(rect, computed)).toBe(rendered);
  },
);
