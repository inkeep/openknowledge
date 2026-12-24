import { readFile } from 'node:fs/promises';
import {
  PUBLISH_CARD,
  PUBLISH_CARD_FONT_WEIGHTS,
  type PublishCardFontWeight,
  publishCardTitleSize,
} from '@inkeep/openknowledge-core/publish-card';
import type { ReactNode } from 'react';
import { OK_WORDMARK_DATA_URL } from './ok-wordmark.data';
import { SITE_HEADLINE } from './site';

const {
  width,
  height,
  dots,
  padding,
  eyebrow,
  description: descriptionStyle,
  fontFamily,
} = PUBLISH_CARD;

export const OG_SIZE = { width, height } as const;
export const OG_CONTENT_TYPE = 'image/png';
export const OG_RESPONSE_HEADERS = {
  'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
  'X-Robots-Tag': 'noindex',
} as const;

const MASK_INNER = 0.7;
const MASK_OUTER = 1.3;
const TITLE_STYLE = {
  fontWeight: PUBLISH_CARD.title.fontWeight,
  lineHeight: PUBLISH_CARD.title.lineHeight,
  letterSpacing: `${PUBLISH_CARD.title.letterSpacingEm}em`,
  margin: 0,
};

const WORDMARK_NATURAL_W = 1307;
const WORDMARK_NATURAL_H = 252;
const WORDMARK_HEIGHT = PUBLISH_CARD.wordmark.markSize;
const WORDMARK_WIDTH = Math.round((WORDMARK_HEIGHT * WORDMARK_NATURAL_W) / WORDMARK_NATURAL_H);

interface MaskEllipse {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
}

function DotGrid({ masks }: { masks: MaskEllipse[] }) {
  const cols = Math.ceil(width / dots.spacing);
  const rows = Math.ceil(height / dots.spacing);
  const circles = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cx = c * dots.spacing + dots.spacing / 2;
      const cy = r * dots.spacing + dots.spacing / 2;
      let nearest = Infinity;
      for (const m of masks) {
        const d = Math.hypot((cx - m.cx) / m.rx, (cy - m.cy) / m.ry);
        if (d < nearest) nearest = d;
      }
      const opacity = Math.min(1, Math.max(0, (nearest - MASK_INNER) / (MASK_OUTER - MASK_INNER)));
      if (opacity < 0.03) continue;
      circles.push(
        <circle
          key={`${r}-${c}`}
          cx={cx}
          cy={cy}
          r={dots.radius}
          fill={dots.color}
          fillOpacity={opacity.toFixed(3)}
        />,
      );
    }
  }
  return (
    <div
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width,
        height,
        display: 'flex',
      }}
    >
      <svg aria-hidden="true" width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {circles}
      </svg>
    </div>
  );
}

function Wordmark() {
  return (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      {/* biome-ignore lint/performance/noImgElement: satori rasterizes this element; next/image only works in a browser. */}
      <img
        src={OK_WORDMARK_DATA_URL}
        width={WORDMARK_WIDTH}
        height={WORDMARK_HEIGHT}
        alt={PUBLISH_CARD.wordmark.text}
      />
    </div>
  );
}

function Eyebrow({ label }: { label: string }) {
  return (
    <span
      style={{
        fontSize: eyebrow.fontSize,
        fontWeight: eyebrow.fontWeight,
        letterSpacing: `${eyebrow.letterSpacingEm}em`,
        textTransform: 'uppercase',
        color: eyebrow.color,
        marginBottom: eyebrow.marginBottom,
      }}
    >
      {label}
    </span>
  );
}

function DocTitle({ title }: { title: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <h1
        style={{
          ...TITLE_STYLE,
          fontSize: publishCardTitleSize(title),
          color: PUBLISH_CARD.ink,
          overflowWrap: 'break-word',
        }}
      >
        {title}
      </h1>
    </div>
  );
}

function CardFrame({ masks, children }: { masks: MaskEllipse[]; children: ReactNode }) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        position: 'relative',
        backgroundColor: PUBLISH_CARD.background,
        fontFamily,
        color: PUBLISH_CARD.ink,
      }}
    >
      <DotGrid masks={masks} />
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          padding: `${padding.top}px ${padding.side}px ${padding.bottom}px`,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        {children}
      </div>
    </div>
  );
}

const LOGO_MASK: MaskEllipse = { cx: 200, cy: 86, rx: 260, ry: 70 };
const BODY_MASK: MaskEllipse = { cx: 400, cy: 420, rx: 650, ry: 220 };

export function BrandCard() {
  return (
    <CardFrame masks={[LOGO_MASK, BODY_MASK]}>
      <Wordmark />
      <div
        style={{ display: 'flex', flexDirection: 'column', maxWidth: PUBLISH_CARD.body.maxWidth }}
      >
        <Eyebrow label="Open source" />
        <h1
          style={{
            ...TITLE_STYLE,
            fontSize: 76,
            whiteSpace: 'pre-line',
          }}
        >
          {SITE_HEADLINE}
        </h1>
      </div>
    </CardFrame>
  );
}

export function DocPageCard({
  title,
  description,
}: {
  title: string;
  description?: string | null;
}) {
  return (
    <CardFrame masks={[LOGO_MASK, BODY_MASK]}>
      <Wordmark />
      <div
        style={{ display: 'flex', flexDirection: 'column', maxWidth: PUBLISH_CARD.body.maxWidth }}
      >
        <Eyebrow label="Docs" />
        <DocTitle title={title} />
        {description ? (
          <div
            style={{
              display: 'flex',
              fontSize: descriptionStyle.fontSize,
              fontWeight: descriptionStyle.fontWeight,
              color: descriptionStyle.color,
              marginTop: descriptionStyle.marginTop,
              maxWidth: descriptionStyle.maxWidth,
              lineHeight: descriptionStyle.lineHeight,
            }}
          >
            <span>{description}</span>
          </div>
        ) : null}
      </div>
    </CardFrame>
  );
}

type CardFonts = Readonly<Record<PublishCardFontWeight, ArrayBuffer>>;

export async function loadDmSans(): Promise<CardFonts> {
  const [light, medium] = await Promise.all([
    readFile(
      new URL('../../../packages/core/src/publish-card/fonts/dm-sans-300.woff', import.meta.url),
    ),
    readFile(
      new URL('../../../packages/core/src/publish-card/fonts/dm-sans-500.woff', import.meta.url),
    ),
  ]);
  return { 300: new Uint8Array(light).buffer, 500: new Uint8Array(medium).buffer };
}

export function dmSansFontsArg(fonts: CardFonts) {
  return PUBLISH_CARD_FONT_WEIGHTS.map((weight) => ({
    name: fontFamily,
    data: fonts[weight],
    weight,
    style: 'normal' as const,
  }));
}
