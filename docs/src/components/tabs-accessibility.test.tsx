import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Tab, Tabs } from './tabs';

test('each tab controls its own labelled panel and keeps its deep link', () => {
  const html = renderToStaticMarkup(
    <Tabs groupId="ok-install" items={['Desktop app', 'Web app']}>
      <Tab>Desktop instructions</Tab>
      <Tab id="browser">Web instructions</Tab>
    </Tabs>,
  );
  const triggers = html.match(/<button\b[^>]*role="tab"[^>]*>/g);
  const panels = html.match(/<div\b[^>]*role="tabpanel"[^>]*>/g);
  expect.assert(triggers);
  expect.assert(panels);
  expect(triggers).toHaveLength(2);
  expect(panels).toHaveLength(2);
  expect(html).toContain('Desktop instructions');
  expect(html).toContain('Web instructions');

  for (const [index, anchor] of ['ok-install-desktop-app', 'browser'].entries()) {
    const triggerId = triggers[index].match(/ id="([^"]+)"/);
    const panelId = panels[index].match(/ id="([^"]+)"/);
    expect.assert(triggerId);
    expect.assert(panelId);
    expect(triggerId[1]).toBe(`${anchor}-tab`);
    expect(triggers[index]).toContain(`aria-controls="${panelId[1]}"`);
    expect(panels[index]).toContain(`aria-labelledby="${triggerId[1]}"`);
    expect(panelId[1]).toBe(anchor);
  }
});
