import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, waitForImageDecoded } from './_helpers';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

test('a scripted SVG is drawn, and opened at its own address, without running its script', async ({
  page,
  workerServer,
}) => {
  const run = randomUUID().slice(0, 8);
  const name = `scripted-${run}.svg`;
  const beacon = `/svg-script-${run}`;
  const scripted = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" onload="fetch('${beacon}/onload')">`,
    '<rect width="64" height="64" fill="#2f6fde"/>',
    `<script>fetch('${beacon}/script')</script></svg>`,
  ].join('');
  ownedContentPaths.push(join(workerServer.contentDir, name));
  writeFileSync(join(workerServer.contentDir, name), scripted);
  const beacons: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(beacon)) beacons.push(pathname);
  });

  await page.goto('/');
  await page.getByRole('treeitem', { name, exact: true }).click();
  const image = page
    .getByRole('region', { name, exact: true })
    .getByRole('img', { name, exact: true });
  await waitForImageDecoded(image);
  const address = new URL((await image.getAttribute('src')) ?? '', page.url());
  expect(address.searchParams.get('path'), 'the preview draws the stored file').toBe(name);

  await page.goto(address.href);
  await expect(page.locator('rect')).toHaveCount(1);
  expect(beacons).toEqual([]);

  const unguarded = `/unguarded-${run}.svg`;
  await page.route(
    (url) => url.pathname === unguarded,
    (route) => route.fulfill({ contentType: 'image/svg+xml', body: scripted }),
  );
  await page.goto(unguarded);
  await expect
    .poll(() => beacons.toSorted(), 'the same file without the server headers runs its script')
    .toEqual([`${beacon}/onload`, `${beacon}/script`]);
});
