import { describe, expect, test } from 'vitest';
import { layoutRail, railBand, railPlacement, railTrackOffset } from './CommentMarginRail';

const RAIL_TOP = 100;
const RAIL_HEIGHT = 600;
const ICON_H = 30;

describe('layoutRail', () => {
  test('merges comments that would overlap into one count at the first line', () => {
    const { clusters } = layoutRail(
      [
        { id: 'a', y: 400 },
        { id: 'b', y: 405 },
        { id: 'c', y: 410 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters).toMatchObject([{ id: 'a', threadIds: ['a', 'b', 'c'] }]);
  });

  test('keeps comments with room between them as separate markers', () => {
    const { clusters } = layoutRail(
      [
        { id: 'a', y: 300 },
        { id: 'b', y: 300 + ICON_H + 4 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.threadIds)).toEqual([['a'], ['b']]);
  });

  test('orders by position on screen, not by input order', () => {
    const { clusters } = layoutRail(
      [
        { id: 'low', y: 600 },
        { id: 'high', y: 200 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.id)).toEqual(['high', 'low']);
  });

  test('counts comments outside the viewport, nearest first, without drawing them', () => {
    const { clusters, above, below } = layoutRail(
      [
        { id: 'far-above', y: -900 },
        { id: 'near-above', y: -250 },
        { id: 'in-view', y: 400 },
        { id: 'near-below', y: 900 },
        { id: 'far-below', y: 5000 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.id)).toEqual(['in-view']);
    expect(above).toEqual(['near-above', 'far-above']);
    expect(below).toEqual(['near-below', 'far-below']);
  });

  test('comments that a jump button pushes together share a count, and part where there is none', () => {
    const near = [
      { id: 'a', y: RAIL_TOP + RAIL_HEIGHT - 60 },
      { id: 'b', y: RAIL_TOP + RAIL_HEIGHT - 20 },
    ];
    const threadsOf = (targets: typeof near) =>
      layoutRail(targets, RAIL_TOP, RAIL_HEIGHT).clusters.map((cluster) => cluster.threadIds);

    expect(threadsOf([...near, { id: 'below', y: 5000 }])).toEqual([['a', 'b']]);
    expect(threadsOf(near)).toEqual([['a'], ['b']]);
  });

  test('a hundred comments in view never overlap or leave the rail', () => {
    const crowded = Array.from({ length: 100 }, (_, i) => ({
      id: `t${i}`,
      y: RAIL_TOP + (i * RAIL_HEIGHT) / 100,
    }));
    const { clusters } = layoutRail(crowded, RAIL_TOP, RAIL_HEIGHT);
    expect(clusters.flatMap((cluster) => cluster.threadIds)).toHaveLength(100);
    clusters.forEach((cluster, index) => {
      expect(cluster.top).toBeGreaterThanOrEqual(RAIL_TOP);
      expect(cluster.top).toBeLessThanOrEqual(RAIL_TOP + RAIL_HEIGHT - ICON_H);
      if (index > 0) {
        expect(cluster.top).toBeGreaterThanOrEqual(clusters[index - 1].top + ICON_H);
      }
    });
  });
});

test('a mark on the scrub track sits at its line’s share of the document, and never off the track', () => {
  expect(railTrackOffset(2500, 5000, 600)).toBe(300);
  expect(railTrackOffset(-40, 5000, 600)).toBe(0);
  expect(railTrackOffset(9000, 5000, 600)).toBe(600);
  expect(railTrackOffset(100, 0, 600)).toBe(0);
});

describe('railBand', () => {
  const scrollport = { top: 100, height: 600 };
  const TOOLBAR = 56;

  test('starts below the strip the scrollport declares as covered, down to nothing', () => {
    expect(railBand(scrollport, TOOLBAR)).toEqual({ top: 156, height: 544 });
    expect(railBand(scrollport, 0)).toEqual(scrollport);
    expect(railBand({ top: 100, height: 20 }, TOOLBAR).height).toBe(0);
  });

  test('a line hidden behind the toolbar counts as above, not as placed there', () => {
    const band = railBand(scrollport, TOOLBAR);
    const { clusters, above } = layoutRail([{ id: 'a', y: 130 }], band.top, band.height);
    expect(clusters).toEqual([]);
    expect(above).toEqual(['a']);
  });
});

describe('railPlacement', () => {
  const BASE_RAIL = 34;
  const BASE_RAIL_AND_FULL_TRACK = 44;
  const SCROLLBAR_ROOM = 16;

  test('keeps the full track beside the scrollbar room for as long as the margin holds it', () => {
    expect(railPlacement({ left: 0, right: 720 }, SCROLLBAR_ROOM, 656, 1200)).toEqual({
      left: 720 - SCROLLBAR_ROOM - BASE_RAIL_AND_FULL_TRACK,
      width: BASE_RAIL_AND_FULL_TRACK,
      track: true,
    });
    expect(railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 340, 1200)).toEqual({
      left: 340,
      width: BASE_RAIL_AND_FULL_TRACK,
      track: true,
    });
  });

  test('narrows the track to the room it has, then leaves it out and lines the markers up with the text edge', () => {
    const at = (textRight: number) =>
      railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, textRight, 1200);
    expect(at(345)).toEqual({ left: 345, width: 39, track: true });
    expect(at(350)).toEqual({ left: 350, width: BASE_RAIL, track: true });
    expect(at(351)).toEqual({ left: 351, width: BASE_RAIL, track: false });
  });

  test('fits the track to a clipping edge so its markers stay off the text', () => {
    const placement = railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 340, 375);
    expect(placement).toEqual({ left: 340, width: 35, track: true });
  });

  test('declines in a pane too narrow for a rail, or with too little of it visible', () => {
    expect(railPlacement({ left: 0, right: 200 }, SCROLLBAR_ROOM, 180, 1200)).toBeNull();
    expect(railPlacement({ left: 0, right: 900 }, SCROLLBAR_ROOM, 840, 200)).toBeNull();
  });
});
