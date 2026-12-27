import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { EditorContent } from '../EditorContent';
import { sharedExtensions } from '../extensions/shared';

const YOUTUBE_ID = 'dQw4w9WgXcQ';
const LOOM_ID = 'abc123def456ghi789jk';
const OEMBED = 'https://vimeo.com/api/oembed.json';
const VIMEO_READY = JSON.stringify({ event: 'ready' });
const VIMEO_PLAYER = `<!doctype html><script>
addEventListener('message', (event) => {
  const command = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
  parent.postMessage({ receivedByPlayer: command, player: name }, '*');
});
parent.postMessage('${VIMEO_READY}', '*');
</script>`;

const blank = (origin: string, pathname: string) => ({
  origin,
  pathname,
  contentType: 'text/html',
  body: '<!doctype html>',
});

beforeEach(() =>
  commands.servePathBytes(
    blank('https://www.youtube.com', `/embed/${YOUTUBE_ID}`),
    blank('https://www.youtube-nocookie.com', `/embed/${YOUTUBE_ID}`),
    blank('https://www.loom.com', `/embed/${LOOM_ID}`),
    {
      origin: 'https://i.ytimg.com',
      pathname: `/vi/${YOUTUBE_ID}/hqdefault.jpg`,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    },
    {
      origin: 'https://vimeo.com',
      pathname: '/api/oembed.json',
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        html: '<iframe src="https://player.vimeo.com/video/22439234" width="400" height="225" title="The Mountain"></iframe>',
      }),
    },
    {
      origin: 'https://player.vimeo.com',
      pathname: '/video/22439234',
      contentType: 'text/html',
      body: VIMEO_PLAYER,
    },
  ),
);

const loadedFrom = new WeakMap<EventTarget, string>();
document.addEventListener(
  'load',
  ({ target }) => {
    if (target instanceof HTMLIFrameElement) loadedFrom.set(target, target.src);
  },
  true,
);

afterEach(async () => {
  await expect
    .poll(
      () => [...document.querySelectorAll('iframe')].filter((it) => loadedFrom.get(it) !== it.src),
      { message: 'every player has loaded, so none asks for its page after the answers stop' },
    )
    .toEqual([]);
  await commands.stopServingPathBytes();
});

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openVideos(...tags: string[]) {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: markdown.parse(tags.join('\n\n')),
  });
  onTestFinished(() => editor.destroy());
  const view = renderWithPersonalSettings(<EditorContent editor={editor} />);
  onTestFinished(() => view.unmount());
  const all = <T extends Element>(selector: string) =>
    Array.from(editor.view.dom.querySelectorAll<T>(selector));
  return { editor, all };
}

test('a YouTube link shows its picture, and a click opens a player with the options of the tag', async () => {
  const watch = `https://www.youtube.com/watch?v=${YOUTUBE_ID}`;
  const { all } = openVideos(
    `<video src="${watch}&t=42" title="Options" controls={false} loop playsinline muted />`,
    `<video src="https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}" title="Private" />`,
    `<video src="${watch}" />`,
    `<video src="${watch}" title="Muted autoplay" autoplay muted />`,
    `<video src="${watch}" title="Autoplay" autoplay />`,
    `<video src="${watch}" title="Sized" width={400} height={300} />`,
    `<video src="${watch}" title="Poster" poster="/custom-thumb.jpg" />`,
  );
  await expect.poll(() => all('article.yt-lite')).toHaveLength(7);
  const facade = (title: string) => {
    const found = all<HTMLElement>('article.yt-lite').find(
      (article) => article.dataset.title === title,
    );
    if (!found) throw new Error(`No player called ${title}`);
    return found;
  };
  const player = (title: string) => facade(title).querySelector('iframe');

  expect(facade('YouTube video player').style.backgroundImage).toContain(
    `i.ytimg.com/vi/${YOUTUBE_ID}/`,
  );
  expect(facade('Poster').style.backgroundImage).toContain('/custom-thumb.jpg');
  expect(facade('Sized').getBoundingClientRect()).toMatchObject({ width: 400, height: 300 });
  expect(player('Autoplay')).toBeNull();
  expect(new URL(player('Muted autoplay')?.src ?? '').searchParams.get('autoplay')).toBe('1');
  expect(new URL(player('Muted autoplay')?.src ?? '').searchParams.get('mute')).toBe('1');

  expect(player('Options')).toBeNull();
  await userEvent.click(facade('Options'));
  await expect.poll(() => player('Options')).not.toBeNull();
  const opened = new URL(player('Options')?.src ?? '');
  expect(opened.origin + opened.pathname).toBe(`https://www.youtube.com/embed/${YOUTUBE_ID}`);
  expect(Object.fromEntries(opened.searchParams)).toMatchObject({
    start: '42',
    controls: '0',
    loop: '1',
    playlist: YOUTUBE_ID,
    playsinline: '1',
    mute: '1',
  });
  expect(player('Options')?.referrerPolicy).toBe('strict-origin-when-cross-origin');
  expect(player('Options')?.allowFullscreen).toBe(true);

  await userEvent.click(facade('Private'));
  await expect
    .poll(() => player('Private')?.src)
    .toContain(`https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}`);
});

test('a Vimeo link asks for a player with the options of the tag, which follows a later mute and title', async ({
  task,
}) => {
  performance.clearResourceTimings();
  const volumes = new Map<MessageEventSource | null, unknown[]>();
  const onMessage = ({ data, source }: MessageEvent) => {
    if (data?.receivedByPlayer?.method !== 'setVolume') return;
    volumes.set(source, [...(volumes.get(source) ?? []), data.receivedByPlayer.value]);
  };
  window.addEventListener('message', onMessage);
  onTestFinished(() => window.removeEventListener('message', onMessage));

  const { editor, all } = openVideos(
    '<video src="https://vimeo.com/111111" />',
    '<video src="https://vimeo.com/222222/abc123def4" title="Vimeo options" autoplay muted loop controls={false} playsinline={false} />',
    '<video src="https://vimeo.com/333333" title="Vimeo sized" width={400} height={225} />',
  );
  const asked = (video: string) => {
    const request = performance
      .getEntriesByType('resource')
      .map(({ name }) => new URL(name))
      .findLast((url) => url.href.startsWith(OEMBED) && url.searchParams.get('url') === video);
    return request && Object.fromEntries(request.searchParams);
  };
  const frames = () => all<HTMLIFrameElement>('.ok-video-vimeo iframe');
  await expect.poll(frames, { timeout: task.timeout / 2 }).toHaveLength(3);

  expect(asked('https://vimeo.com/111111')).toMatchObject({
    controls: 'true',
    playsinline: 'true',
    responsive: 'true',
    autoplay: 'false',
    muted: 'false',
  });
  expect(asked('https://vimeo.com/222222/abc123def4')).toMatchObject({
    controls: 'false',
    playsinline: 'false',
    autoplay: 'true',
    muted: 'true',
    loop: 'true',
  });
  expect(asked('https://vimeo.com/333333')).toMatchObject({
    responsive: 'false',
    width: '400',
    height: '225',
  });
  const lastVolume = (index: number) => volumes.get(frames()[index]?.contentWindow ?? null)?.at(-1);
  await expect
    .poll(
      () => ({
        titles: frames().map(({ title }) => title),
        volumes: [lastVolume(0), lastVolume(1)],
      }),
      { timeout: task.timeout / 2 },
    )
    .toEqual({
      titles: ['Vimeo video player', 'Vimeo options', 'Vimeo sized'],
      volumes: [1, 0],
    });
  expect(all('.ok-video-vimeo')[2]?.getBoundingClientRect().width).toBe(400);

  const video = editor.state.doc.child(0);
  editor.view.dispatch(
    editor.state.tr.setNodeAttribute(0, 'props', {
      ...video.attrs.props,
      title: 'Vimeo renamed',
      muted: true,
    }),
  );
  await expect.poll(() => frames()[0]?.title).toBe('Vimeo renamed');
  await expect.poll(() => lastVolume(0)).toBe(0);
});

test('a Loom link opens its embed page with the options of the tag', async () => {
  const { all } = openVideos(
    `<video src="https://www.loom.com/share/${LOOM_ID}?t=2m30s" title="Walkthrough" autoplay muted width={400} />`,
    `<video src="https://loom.com/share/${LOOM_ID}" />`,
  );
  const frames = () => all<HTMLIFrameElement>('.ok-video-loom iframe');
  await expect.poll(frames).toHaveLength(2);

  const [walkthrough, plain] = frames();
  expect(walkthrough?.src).toBe(
    `https://www.loom.com/embed/${LOOM_ID}?t=2m30s&autoplay=true&muted=true`,
  );
  expect(walkthrough?.title).toBe('Walkthrough');
  expect(walkthrough?.referrerPolicy).toBe('strict-origin-when-cross-origin');
  expect(walkthrough?.allow).toBe('autoplay; fullscreen');
  expect(walkthrough?.parentElement?.getBoundingClientRect().width).toBe(400);
  expect(plain?.src).toBe(`https://www.loom.com/embed/${LOOM_ID}`);
  expect(plain?.title).toBe('Loom video player');
});

test('a player without a title is announced in the language of the app, also when that changes before the player is ready', async ({
  task,
}) => {
  onTestFinished(() => dynamicActivate('en'));
  const ready = Promise.withResolvers<MessageEvent>();
  const holdReady = (event: MessageEvent) => {
    if (event.origin !== 'https://player.vimeo.com' || event.data !== VIMEO_READY) return;
    event.stopImmediatePropagation();
    ready.resolve(event);
  };
  window.addEventListener('message', holdReady, true);
  onTestFinished(() => window.removeEventListener('message', holdReady, true));
  const { all } = openVideos(
    `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" />`,
    `<video src="https://loom.com/share/${LOOM_ID}" />`,
    '<video src="https://vimeo.com/22439234" />',
  );
  const { data, origin, source } = await ready.promise;
  await dynamicActivate('es');
  window.removeEventListener('message', holdReady, true);
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));

  await expect
    .poll(
      () => [
        all('.ok-video-youtube button')[0]?.getAttribute('aria-label'),
        ...all<HTMLIFrameElement>('iframe').map(({ title }) => title),
      ],
      { timeout: task.timeout / 2 },
    )
    .toEqual([
      'Ver Reproductor de video de YouTube',
      'Reproductor de video de Loom',
      'Reproductor de video de Vimeo',
    ]);
});
