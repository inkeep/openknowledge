import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import fixture from '../../../../../test-support/fixtures/codex-legacy-warning-envelopes.json' with {
  type: 'json',
};
import {
  buildThreadRenderModel,
  type RenderedItem,
  ThreadRenderModelBuilder,
} from './thread-event-model';

const CODEX = { source: 'registry', id: fixture.agents.codexRegistry.id } as const;

const asUpdate = (value: unknown): SessionUpdate => value as SessionUpdate;

let ts = 0;
function su(update: unknown): ThreadEvent {
  ts += 1;
  return { kind: 'session_update', update: asUpdate(structuredClone(update)), ts };
}

function chunk(text: string, messageId?: string): ThreadEvent {
  return su({
    sessionUpdate: 'agent_message_chunk',
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: 'text', text },
  });
}

type AgentNotice = Extract<RenderedItem, { kind: 'agent_notice' }>;
type Message = Extract<RenderedItem, { kind: 'message' }>;

const notices = (items: readonly RenderedItem[]): AgentNotice[] =>
  items.filter((item): item is AgentNotice => item.kind === 'agent_notice');

const agentText = (items: readonly RenderedItem[]): string =>
  items
    .filter(
      (item): item is AgentNotice | Message =>
        item.kind === 'agent_notice' || (item.kind === 'message' && item.role === 'agent'),
    )
    .map((item) => item.text)
    .join('');

describe('legacy Codex warning classification', () => {
  test('the observed warning envelope becomes one runtime-status row, not agent prose', () => {
    const event = su(fixture.candidates[0].update);

    const model = buildThreadRenderModel([event], CODEX);

    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toEqual({
      kind: 'agent_notice',
      source: 'codex_legacy',
      severity: 'warning',
      text: fixture.candidates[0].update.content.text,
      seq: 0,
    });
  });

  test('an event mixing chrome with prose is classified whole, never split at the blank line', () => {
    const mixed = fixture.atomicity.multiParagraphWarning;

    const model = buildThreadRenderModel([su(mixed.update)], CODEX);

    expect(model.items).toHaveLength(1);
    expect(notices(model.items)[0].text).toBe(mixed.update.content.text);
  });

  test('a warning between no-ID neighbours stays its own row without loss or reordering', () => {
    const before = fixture.neighbors.contextCompacted.update.content.text;
    const warning = fixture.candidates[0].update.content.text;
    const after = fixture.neighbors.turnError.update.content.text;

    const model = buildThreadRenderModel(
      [
        su(fixture.neighbors.contextCompacted.update),
        su(fixture.candidates[0].update),
        su(fixture.neighbors.turnError.update),
      ],
      CODEX,
    );

    expect(model.items.map((item) => item.kind)).toEqual(['message', 'agent_notice', 'message']);
    expect(agentText(model.items)).toBe(before + warning + after);
  });
});

describe('legacy Codex warning fold properties', () => {
  const candidateTexts = fixture.candidates.map((c) => c.update.content.text);
  const proseTexts = [
    fixture.neighbors.contextCompacted.update.content.text,
    fixture.neighbors.turnError.update.content.text,
    'Warning: no terminator here',
    'warning: lowercase\n\n',
    'plain answer text',
  ];

  type ChunkSpec = { text: string; candidate: boolean; messageId?: string };
  const eventArb: fc.Arbitrary<ChunkSpec> = fc.oneof(
    fc.constantFrom(...candidateTexts).map((text) => ({ text, candidate: true })),
    fc.constantFrom(...proseTexts).map((text) => ({ text, candidate: false })),
    fc
      .tuple(fc.constantFrom(...candidateTexts, ...proseTexts), fc.string({ minLength: 1 }))
      .map(([text, id]) => ({ text, candidate: false, messageId: id })),
  );

  test('every warning is its own notice, whole and in order, and no agent bytes are lost', () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 25 }), (specs) => {
        const events = specs.map((spec) => chunk(spec.text, spec.messageId));

        const model = buildThreadRenderModel(events, CODEX);

        expect(agentText(model.items)).toBe(specs.map((spec) => spec.text).join(''));
        expect(notices(model.items).map((notice) => notice.text)).toEqual(
          specs.filter((spec) => spec.candidate).map((spec) => spec.text),
        );
      }),
      { numRuns: 200 },
    );
  });

  test('incremental delivery matches one-shot delivery', () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { maxLength: 25 }),
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 25 }),
        (specs, steps) => {
          const events = specs.map((spec) => chunk(spec.text, spec.messageId));
          const expected = buildThreadRenderModel(events, CODEX);

          const builder = new ThreadRenderModelBuilder(CODEX);
          let applied = 0;
          let model = builder.sync([]);
          let step = 0;
          while (applied < events.length) {
            applied = Math.min(applied + steps[step % steps.length], events.length);
            step += 1;
            model = builder.sync(events.slice(0, applied));
          }
          expect(model.items).toEqual(expected.items);
        },
      ),
      { numRuns: 200 },
    );
  });
});
