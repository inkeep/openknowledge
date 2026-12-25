import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test } from 'vitest';
import { recordTerminalOpened } from './terminal-telemetry';

test('opening the terminal is traced as ok.desktop.terminalOpened', () => {
  const exporter = new InMemorySpanExporter();
  trace.disable();
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
  onTestFinished(() => trace.disable());

  recordTerminalOpened();

  expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual([
    'ok.desktop.terminalOpened',
  ]);
});
