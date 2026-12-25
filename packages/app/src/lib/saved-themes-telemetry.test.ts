import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test } from 'vitest';
import { recordSavedThemeAssignment } from './saved-themes-telemetry';

test('assigning a saved theme is traced by whether light and dark both use one, never by which', () => {
  const exporter = new InMemorySpanExporter();
  trace.disable();
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
  onTestFinished(() => trace.disable());

  recordSavedThemeAssignment({ light: 'saved-day', dark: 'saved-night' });
  recordSavedThemeAssignment({ light: 'saved-day', dark: 'saved-day' });
  recordSavedThemeAssignment({ light: 'saved-day', dark: 'dracula' });
  recordSavedThemeAssignment({ light: 'default', dark: 'saved-night' });

  expect(exporter.getFinishedSpans().map(({ name, attributes }) => [name, attributes])).toEqual(
    ['different', 'same', 'incomplete', 'incomplete'].map((pair) => [
      'ok.saved_themes.assignment',
      { 'saved_theme.pair': pair },
    ]),
  );
});
