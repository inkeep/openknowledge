import { expect, test } from 'vitest';
import { GET } from './route';

test('search returns the original table row from an included snippet on both pages', async () => {
  const response = await GET(new Request('https://example.com/api/search?query=Take+upstream'));
  expect(response.status).toBe(200);
  const results: unknown = await response.json();
  for (const page of ['team-updates', 'find-and-install']) {
    expect(results).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining(`/docs/features/skills/${page}`),
        content: expect.stringMatching(
          /The source changed since the skill was installed\..*Take upstream/,
        ),
      }),
    );
  }
});
