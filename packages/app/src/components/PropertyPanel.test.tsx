import { HocuspocusProvider } from '@hocuspocus/provider';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, test } from 'vitest';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

function renderPanel(provider: HocuspocusProvider): string {
  return renderToString(
    <PropertyProvider>
      <PropertyPanel provider={provider} />
    </PropertyProvider>,
  );
}

const DUMMY_WS = 'ws://localhost:1/collab';

const providers: HocuspocusProvider[] = [];
function makeProvider(documentPath: string): HocuspocusProvider {
  const p = new HocuspocusProvider({ url: DUMMY_WS, name: documentPath });
  providers.push(p);
  return p;
}

afterEach(() => {
  for (const p of providers.splice(0)) {
    try {
      p.destroy();
    } catch {}
  }
});

function seedYTextFm(provider: HocuspocusProvider, fenced: string): void {
  const ytext = provider.document.getText('source');
  provider.document.transact(() => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, fenced);
  });
}

describe('PropertyPanel', () => {
  test('renders nothing when the doc has no frontmatter', () => {
    const provider = makeProvider('empty-doc');
    const html = renderPanel(provider);
    expect(html).toBe('');
  });

  test('renders Properties header + one row per FM property', () => {
    const provider = makeProvider('populated-doc');
    seedYTextFm(provider, '---\ntitle: Hello\ndraft: false\nversion: 3\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('>Properties<');
    expect(html).toContain('data-testid="property-panel"');
    expect(html).toContain('data-key="title"');
    expect(html).toContain('data-key="draft"');
    expect(html).toContain('data-key="version"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('data-testid="property-error"');
  });
});

describe('PropertyPanel widget routing', () => {
  test('text-shape value renders TextWidget', () => {
    const provider = makeProvider('text-doc');
    seedYTextFm(provider, '---\ntitle: My Title\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-widget-type="text"');
    expect(html).toContain('data-testid="text-widget"');
    expect(html).toContain('>My Title</textarea>');
  });

  test('number-shape value renders NumberWidget', () => {
    const provider = makeProvider('number-doc');
    seedYTextFm(provider, '---\nversion: 7\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-widget-type="number"');
    expect(html).toContain('data-testid="number-widget"');
    expect(html).toContain('role="spinbutton"');
  });

  test('boolean-shape value renders BooleanWidget (Switch)', () => {
    const provider = makeProvider('boolean-doc');
    seedYTextFm(provider, '---\ndraft: false\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-widget-type="boolean"');
    expect(html).toContain('data-testid="boolean-widget"');
  });

  test('ISO date string renders DateWidget', () => {
    const provider = makeProvider('date-doc');
    seedYTextFm(provider, '---\npublished: 2026-04-24\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-widget-type="date"');
    expect(html).toContain('data-testid="date-widget"');
    expect(html).toContain('Apr 24, 2026');
  });

  test('list-shape value renders ListWidget with chips', () => {
    const provider = makeProvider('list-doc');
    seedYTextFm(provider, '---\ntags:\n  - docs\n  - crdt\n  - mcp\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-widget-type="list"');
    expect(html).toContain('data-testid="list-widget"');
    expect(html).toContain('data-index="0"');
    expect(html).toContain('data-index="1"');
    expect(html).toContain('data-index="2"');
    expect(html).toContain('docs');
    expect(html).toContain('crdt');
    expect(html).toContain('mcp');
    expect(html).not.toContain('data-testid="property-placeholder-name"');
  });

  test('type icon button is per-row + matches inferred type', () => {
    const provider = makeProvider('type-icon-doc');
    seedYTextFm(provider, '---\ntitle: Hello\ncount: 5\n---\n');
    const html = renderPanel(provider);
    const iconMatches = html.match(/data-testid="type-icon-button"/g) ?? [];
    expect(iconMatches.length).toBe(2);
    expect(html).toContain('data-key="title"');
    expect(html).toContain('aria-label="title type: Text. Click to change."');
    expect(html).toContain('aria-label="count type: Number. Click to change."');
  });
});

describe('PropertyPanel tags placeholder row', () => {
  test('renders the placeholder row when `tags` key is absent from YAML', () => {
    const provider = makeProvider('tags-absent-doc');
    seedYTextFm(provider, '---\ntitle: Hello\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-testid="property-placeholder-name"');
    expect(html).toContain('data-testid="property-placeholder-icon"');
    expect(html).toContain('data-key="tags"');
    const placeholderName = html.match(
      /data-testid="property-placeholder-name"[^>]*data-key="tags"/,
    );
    expect(placeholderName).not.toBeNull();
  });

  test('does NOT render the placeholder when `tags: []` is in YAML (explicit empty)', () => {
    const provider = makeProvider('tags-empty-array-doc');
    seedYTextFm(provider, '---\ntags: []\n---\n');
    const html = renderPanel(provider);
    expect(html).not.toContain('data-testid="property-placeholder-name"');
    expect(html).toContain('data-widget-type="list"');
    expect(html).toContain('data-key="tags"');
  });
});

describe('PropertyPanel malformed YAML banner (FR9)', () => {
  test('renders an inline banner when the YAML region is unparseable', () => {
    const provider = makeProvider('malformed-yaml-doc');
    seedYTextFm(provider, '---\n: : : invalid\n---\n');
    const html = renderPanel(provider);
    expect(html).toContain('data-testid="property-panel-yaml-error"');
    expect(html).toContain('properties block at the top of this doc has a formatting error');
  });

  test('does not show YAML-malformed banner when array contains non-string scalars', () => {
    const provider = makeProvider('mixed-scalar-array-doc');
    seedYTextFm(provider, '---\ntags: [travel, spain, 2026]\n---\n');
    const html = renderPanel(provider);
    expect(html).not.toContain('data-testid="property-panel-yaml-error"');
    expect(html).toContain('data-widget-type="list"');
    expect(html).toContain('data-index="0"');
    expect(html).toContain('data-index="1"');
    expect(html).toContain('data-index="2"');
    expect(html).toContain('travel');
    expect(html).toContain('spain');
    expect(html).toContain('2026');
  });
});

describe('PropertyPanel nested-value rendering', () => {
  test('nested values show as lists of rows and items beside scalar siblings, with no banner', () => {
    const provider = makeProvider('nested-skill-doc');
    seedYTextFm(
      provider,
      '---\nname: my-skill\ndescription: A skill\nmetadata:\n  version: "1.0"\n  author: Inkeep\n  repository: github.com/inkeep/x\nplugins:\n  - name: a\n    version: 1\n  - name: b\n    version: 2\n---\n',
    );
    const html = renderPanel(provider);
    expect(html).not.toContain('data-testid="property-panel-yaml-error"');
    expect(html).toContain('data-key="name"');
    expect(html).toContain('data-key="description"');
    expect(html).toContain('data-testid="text-widget"');
    expect(html).toContain('aria-label="name type: Text. Click to change."');
    expect(html).toContain('aria-label="description type: Text. Click to change."');
    expect(html).toContain('aria-label="Collapse metadata"');
    expect(html).toMatch(/data-testid="array-of-objects-widget"[^>]*data-key="plugins"/);
    expect(html).toContain('2 items');
    expect(html).toMatch(/data-testid="object-widget"[^>]*data-key="metadata"/);
    expect(html).toMatch(
      /data-testid="type-icon-static"[^>]*data-key="metadata"[^>]*data-type="object"/,
    );
    expect(html).not.toMatch(/data-testid="type-icon-button"[^>]*data-key="metadata"/);
  });
});

describe('PropertyPanel ObjectWidget recursive rendering', () => {
  test('scalar leaves at depth 1 render via the existing scalar widgets per inferType', () => {
    const provider = makeProvider('object-widget-scalar-leaves-doc');
    seedYTextFm(provider, '---\nmetadata:\n  version: "1.0"\n  count: 42\n  active: true\n---\n');
    const html = renderPanel(provider);
    expect(html).toMatch(/data-testid="text-widget"[^>]*data-key="version"/);
    expect(html).toMatch(/data-testid="number-widget"[^>]*data-key="count"/);
    expect(html).toMatch(/data-testid="boolean-widget"[^>]*data-key="active"/);
    expect(html).toMatch(
      /data-testid="type-icon-button"[^>]*data-key="version"[^>]*data-type="text"/,
    );
    expect(html).toMatch(
      /data-testid="type-icon-button"[^>]*data-key="count"[^>]*data-type="number"/,
    );
    expect(html).toMatch(
      /data-testid="type-icon-button"[^>]*data-key="active"[^>]*data-type="boolean"/,
    );
  });
});

test('a file view reader sees list items as chips with no add or remove controls', () => {
  const provider = makeProvider('shared');
  seedYTextFm(provider, '---\ntags: [alpha, beta]\ncounts: [1, 2]\n---\n');
  markReadOnlyDocumentProvider(provider);
  const html = renderPanel(provider);
  expect(html).toContain('data-testid="property-panel"');
  expect(html.match(/data-testid="list-chip"/g)).toHaveLength(4);
  expect(html).toContain('#alpha');
  expect(html).not.toContain('&quot;alpha&quot;');
  expect(html).not.toContain('data-testid="list-chip-input"');
  expect(html).not.toContain('aria-label="Remove alpha"');
  expect(html).not.toContain('data-testid="add-property-trigger"');
});

test('a file view reader of frontmatter that does not parse sees no properties panel', () => {
  const provider = makeProvider('shared-malformed');
  seedYTextFm(provider, '---\n: : : invalid\n---\n');
  markReadOnlyDocumentProvider(provider);
  expect(renderPanel(provider)).toBe('');
});
