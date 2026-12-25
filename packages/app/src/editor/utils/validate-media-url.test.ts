import { describe, expect, test } from 'vitest';
import {
  mediaKindForAccept,
  mediaUrlValidationMessage,
  validateMediaUrl,
} from './validate-media-url';

const LOOM = 'abc123def456ghi789jk';

describe('an address the page can play or show', () => {
  test.each([
    [
      'video',
      ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'MP4'].map((ext) => `https://a.example/x.${ext}`),
    ],
    [
      'audio',
      ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'].map(
        (ext) => `https://a.example/x.${ext}`,
      ),
    ],
    [
      'image',
      ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'].map(
        (ext) => `https://a.example/x.${ext}`,
      ),
    ],
    ['video', ['', '   ', '\t\n']],
    [
      'video',
      [
        'https://cdn.example.com/clip.mp4?token=abc&t=42',
        'https://example.com/clip.mp4#t=10',
        'https://example.com/path/to/deep/file.webm',
        'file:///Users/me/movie.mp4',
        '/assets/clip.mp4',
        './clip.mp4',
        '../media/clip.webm',
        'https://cdn.example.com/media/abc123',
      ],
    ],
    ['image', ['https://firebasestorage.googleapis.com/v0/b/x/o/uuid']],
    ['audio', ['https://example.com/']],
    [
      'video',
      [
        'https://www.youtube.com/watch?v=rekaSOwGMu0&pp=ugUHEgVlbi1H',
        'https://youtube.com/watch?v=dQw4w9WgXcQ',
        'https://youtu.be/rekaSOwGMu0',
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://www.youtube.com/embed/rekaSOwGMu0',
        'https://www.youtube.com/shorts/dQw4w9WgXcQ',
        'https://vimeo.com/76979871',
        'https://www.vimeo.com/76979871',
        'https://player.vimeo.com/video/76979871',
        'https://vimeo.com/76979871/abc123def4',
        'https://vimeo.com/channels/staffpicks/76979871',
        'https://vimeo.com/groups/motion/videos/76979871',
        `https://www.loom.com/share/${LOOM}`,
        `https://loom.com/share/${LOOM}`,
        `https://www.loom.com/embed/${LOOM}`,
        `https://www.loom.com/share/${LOOM}?t=42&sid=session`,
      ],
    ],
  ] as const)('is taken for a field of kind %s: %j', (kind, addresses) => {
    expect(addresses.filter((address) => !validateMediaUrl(address, kind).valid)).toEqual([]);
  });
});

describe('an address the page cannot play or show', () => {
  test.each([
    [
      'https://kids.youtube.com/watch?v=dQw4w9WgXcQ',
      'video',
      { provider: 'youtube' },
      'Unrecognized YouTube URL',
    ],
    [
      'https://studio.youtube.com/watch?v=dQw4w9WgXcQ',
      'video',
      { provider: 'youtube' },
      'Unrecognized YouTube URL',
    ],
    ['https://youtu.be/short', 'video', { provider: 'youtube' }, 'Unrecognized YouTube URL'],
    ['https://www.loom.com/share/abc', 'video', { provider: 'loom' }, 'Unrecognized Loom URL'],
    [
      'https://youtu.be/dQw4w9WgXcQ',
      'image',
      { provider: 'youtube' },
      'YouTube URLs are not direct image files',
    ],
    [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'audio',
      { provider: 'youtube' },
      'YouTube URLs are not direct audio files',
    ],
    [
      'https://vimeo.com/123',
      'audio',
      { provider: 'vimeo' },
      'Vimeo URLs are not direct audio files',
    ],
    [
      `https://loom.com/share/${LOOM}`,
      'image',
      { provider: 'loom' },
      'Loom URLs are not direct image files',
    ],
    [
      'https://example.com/page.html',
      'video',
      { extension: 'html' },
      'Unsupported extension .html. Accepts: .mp4',
    ],
    ['https://example.com/file.exe', 'video', { extension: 'exe' }, 'Unsupported extension .exe'],
    ['https://example.com/clip.mp4', 'image', { extension: 'mp4' }, 'Unsupported extension .mp4'],
    ['https://example.com/photo.png', 'video', { extension: 'png' }, 'Unsupported extension .png'],
    [
      '/assets/no-extension',
      'video',
      { extension: '' },
      'Missing file extension. Accepts: .mp4, .webm, .mov, .m4v, .mkv.',
    ],
    ['not a url with spaces', 'video', { extension: '' }, 'Missing file extension'],
    ['data:video/mp4;base64,AAAA', 'video', { reason: 'data-uri' }, 'Use a hosted file URL'],
    [
      'data:image/svg+xml,%3Csvg%3E%3C/svg%3E',
      'image',
      { reason: 'data-uri' },
      'Use a hosted file URL',
    ],
    ['http://exa<mple>.com/v.mp4', 'video', { reason: 'invalid-url' }, 'Not a valid URL.'],
  ] as const)('%s for a field of kind %s: %j, and says so', (address, kind, why, says) => {
    const result = validateMediaUrl(address, kind);
    expect(result).toMatchObject({ valid: false, ...why });
    expect(mediaUrlValidationMessage(result, kind)).toContain(says);
  });

  test('nothing is said about an address that is taken', () => {
    expect(mediaUrlValidationMessage({ valid: true }, 'video')).toBe('');
  });
});

test.each([
  [['video/mp4', 'video/webm'], 'video'],
  [['audio/mpeg'], 'audio'],
  [['image/png', 'image/jpeg'], 'image'],
  [['application/pdf'], undefined],
  [['*/*'], undefined],
  [[], undefined],
])('a field that accepts %j holds media of kind %s', (accept, kind) => {
  expect(mediaKindForAccept(accept)).toBe(kind);
});
