import {
  contrastRatio,
  MINIMUM_CONTRAST_RATIO,
  nearestReading,
} from '@inkeep/openknowledge-core/theme/base16';
import { useEffect, useState } from 'react';
import { subscribeColorThemeEpoch } from '@/lib/color-theme-epoch';
import { cssColorToHex } from '@/lib/css-color-to-hex';
import { themeColorTransitionsActive } from '@/lib/theme-color-transitions';
import { readDocumentColorMode } from './use-app-color-mode';

export interface MermaidSurfaces {
  readonly mode: 'light' | 'dark';
  readonly background: string;
  readonly muted: string;
  readonly foreground: string;
}

export const DEFAULT_SURFACES = {
  light: { mode: 'light', background: '#ffffff', muted: '#f5f5f5', foreground: '#0a0a0a' },
  dark: { mode: 'dark', background: '#181818', muted: '#262626', foreground: '#fafafa' },
} as const satisfies Record<'light' | 'dark', MermaidSurfaces>;

const ACCENT_OUTLINES = [
  '#e879f9',
  '#2dd4bf',
  '#fb923c',
  '#22d3ee',
  '#4ade80',
  '#a78bfa',
  '#f87171',
  '#facc15',
  '#818cf8',
  '#a3e635',
  '#38bdf8',
  '#fb7185',
];

const LIGHT_VARIABLES = {
  primaryBorderColor: '#6a6fdc',
  nodeBorder: '#6a6fdc',
  labelBoxBorderColor: '#6a6fdc',
  noteBorderColor: '#facc15',
  lineColor: '#1f2240',
  actorLineColor: '#1f2240',
  signalColor: '#1f2240',
  signalTextColor: '#1f2240',
  loopTextColor: '#1f2240',
};

const DARK_VARIABLES = {
  fontFamily:
    'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  background: '#0b0b0d',
  primaryColor: '#1c1c1f',
  primaryTextColor: '#f5f5f7',
  primaryBorderColor: '#2a2a2e',
  secondaryColor: '#242427',
  secondaryTextColor: '#f5f5f7',
  secondaryBorderColor: '#2a2a2e',
  tertiaryColor: '#2c2c30',
  tertiaryTextColor: '#f5f5f7',
  tertiaryBorderColor: '#2a2a2e',
  mainBkg: '#1c1c1f',
  lineColor: '#5a5a63',
  textColor: '#f5f5f7',
  actorBkg: '#1c1c1f',
  actorBorder: '#2a2a2e',
  actorTextColor: '#f5f5f7',
  actorLineColor: '#4a4a52',
  signalColor: '#8b8b93',
  signalTextColor: '#a1a1a9',
  labelBoxBkgColor: '#1c1c1f',
  labelBoxBorderColor: '#4a4a52',
  labelTextColor: '#a1a1a9',
  loopTextColor: '#a1a1a9',
  nodeBorder: '#4a4a52',
  clusterBkg: '#141416',
  clusterBorder: '#2a2a2e',
  defaultLinkColor: '#5a5a63',
  edgeLabelBackground: '#0b0b0d',
  titleColor: '#a1a1a9',
  noteBkgColor: '#c88a1e',
  noteTextColor: '#0b0b0d',
  noteBorderColor: '#c88a1e',
  activationBkgColor: '#2c2c30',
  activationBorderColor: '#3a3a40',
};

const CANVAS_COLORS = {
  graphical: [
    'primaryBorderColor',
    'secondaryBorderColor',
    'tertiaryBorderColor',
    'nodeBorder',
    'clusterBorder',
    'actorBorder',
    'actorLineColor',
    'labelBoxBorderColor',
    'noteBorderColor',
    'activationBorderColor',
    'lineColor',
    'defaultLinkColor',
    'signalColor',
  ],
  text: ['signalTextColor', 'loopTextColor', 'titleColor'],
} as const;

const inkOn = (fill: string) =>
  contrastRatio('#ffffff', fill) > contrastRatio('#000000', fill) ? '#ffffff' : '#000000';

function themeVariablesFor({ mode, background, muted, foreground }: MermaidSurfaces) {
  const readable = (color: string, contrast: keyof typeof CANVAS_COLORS) =>
    nearestReading(color, foreground, (candidate) =>
      [background, muted].every(
        (surface) => contrastRatio(candidate, surface) >= MINIMUM_CONTRAST_RATIO[contrast],
      ),
    ) ?? foreground;
  const colors = mode === 'dark' ? DARK_VARIABLES : LIGHT_VARIABLES;
  const base: Record<string, string> = colors;
  const variables: Record<string, unknown> = {
    ...base,
    borderColorArray: ACCENT_OUTLINES.map((color) => readable(color, 'graphical')),
    sequenceNumberColor: inkOn(readable(colors.signalColor, 'graphical')),
  };
  for (const contrast of ['graphical', 'text'] as const) {
    for (const name of CANVAS_COLORS[contrast]) {
      if (base[name] !== undefined) variables[name] = readable(base[name], contrast);
    }
  }
  return variables;
}

export function mermaidConfigFor(surfaces: MermaidSurfaces): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: surfaces.mode === 'dark' ? 'dark' : 'default',
    themeVariables: themeVariablesFor(surfaces),
    suppressErrorRendering: true,
    output: { cssVariables: false },
  };
}

function ownSettings(chart: string) {
  const lines = chart.split('\n');
  const opening = lines.findIndex((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
  const isFence = (line: string | undefined) => line?.trim() === '---';
  const closing = isFence(lines[opening])
    ? lines.findIndex((line, index) => index > opening && isFence(line))
    : -1;
  const frontMatter = closing === -1 ? '' : lines.slice(opening, closing).join('\n');
  const directives = chart
    .split('%%{')
    .slice(1)
    .map((rest) => rest.split('}%%', 1)[0] ?? '');
  return {
    own: [frontMatter, ...directives].join('\n'),
    body: lines
      .slice(closing + 1)
      .join('\n')
      .replace(/%%\{[\s\S]*?\}%%|^[ \t]*%%.*$/gm, '')
      .trimStart(),
  };
}

export function configForChart(
  config: Record<string, unknown>,
  chart: string,
): Record<string, unknown> {
  const { own, body } = ownSettings(chart);
  const namesTheme = /\btheme["']?\s*:/.test(own);
  if (namesTheme && config.theme !== 'dark') return { ...config, themeVariables: undefined };
  const themeVariables = { ...(config.themeVariables as Record<string, unknown>) };
  if (namesTheme) delete themeVariables.borderColorArray;
  const [, dot] = /\bsignalColor["']?\s*:\s*["']?([^"',}\n]+)/.exec(own) ?? [];
  const fill = dot && cssColorToHex(dot.trim());
  if (fill) themeVariables.sequenceNumberColor = inkOn(fill);
  const result = { ...config, themeVariables };
  if (namesTheme || config.theme === 'dark') return result;

  const keys = own.match(/\b\w+(?=["']?\s*:)/g) ?? [];
  if (
    /^gantt\b/i.test(body) &&
    !keys.some((key) => /color|bkg|fill|background|border|scale|gradient|^git/i.test(key))
  )
    themeVariables.taskBkgColor = '#8f95e0';

  if (!/^(?:flowchart|(?:git)?graph|(?:sequence|class|state|er)Diagram)\b/i.test(body))
    return result;
  if (/^sequenceDiagram\b/i.test(body) && /(?:^|;)[ \t]*(?:box|rect)\s/im.test(body)) return result;
  const leavesUsualLook = /^gitGraph\b/i.test(body)
    ? /\bgitNodeColors["']?\s*:(?!\s*["']?true\b)/i.test(own)
    : /\bfill\s*:/i.test(body);
  if (leavesUsualLook) return result;
  if (keys.some((key) => /bkg|fill|background|colorArray|scale|palette/i.test(key))) return result;
  const [letters, repeated] = own.matchAll(
    /\bprimaryTextColor["']?\s*:\s*["']?(\w+\([^()]*\)|[^"',}\n]+)/g,
  );
  const ink = !repeated && letters?.[1] && cssColorToHex(letters[1].trim());
  if (ink && contrastRatio(ink, '#ffffff') < 3) {
    themeVariables.textColor = LIGHT_VARIABLES.signalTextColor;
    themeVariables.actorTextColor = LIGHT_VARIABLES.signalTextColor;
    themeVariables.tagLabelColor = LIGHT_VARIABLES.signalTextColor;
  }
  return result;
}

export function sameSurfaces(a: MermaidSurfaces, b: MermaidSurfaces): boolean {
  return (
    a.mode === b.mode &&
    a.background === b.background &&
    a.muted === b.muted &&
    a.foreground === b.foreground
  );
}

function readDocumentSurfaces(): MermaidSurfaces {
  const mode = readDocumentColorMode();
  const fallback = DEFAULT_SURFACES[mode];
  if (typeof document === 'undefined') return fallback;
  const style = getComputedStyle(document.documentElement);
  const read = (token: 'background' | 'muted' | 'foreground') =>
    cssColorToHex(style.getPropertyValue(`--${token}`)) ?? fallback[token];
  return {
    mode,
    background: read('background'),
    muted: read('muted'),
    foreground: read('foreground'),
  };
}

export function useMermaidSurfaces(): MermaidSurfaces {
  const [surfaces, setSurfaces] = useState(readDocumentSurfaces);
  useEffect(() => {
    const refresh = () => {
      if (themeColorTransitionsActive()) return;
      const next = readDocumentSurfaces();
      setSurfaces((previous) => (sameSurfaces(previous, next) ? previous : next));
    };
    refresh();
    return subscribeColorThemeEpoch(refresh);
  }, []);
  return surfaces;
}
