export interface PreviewEmbedStarter {
  readonly id: 'chart' | 'stat-cards' | 'custom-svg';
  readonly title: string;
  readonly html: string;
}

const CHART_HTML = `<div style="font-family:system-ui,sans-serif;padding:20px;color:var(--foreground)">
  <h3 style="margin:0 0 14px;font-size:15px;font-weight:600">Revenue by region</h3>
  <div id="bars" style="display:flex;gap:14px"></div>
  <script>
    var data = [['North', 42], ['South', 58], ['East', 71], ['West', 64], ['Central', 80]];
    var values = data.map(function (d) { return d[1]; });
    var highest = Math.max.apply(null, values.concat(0));
    var lowest = Math.min.apply(null, values.concat(0));
    if (highest === lowest) highest = 1;
    var share = function (value) { return value / (highest - lowest) * 100 + '%'; };
    document.getElementById('bars').innerHTML = data.map(function (d, i) {
      var value = d[1];
      return '<div style="flex:1;text-align:center;font-size:12px">' +
        '<div style="position:relative;height:130px;margin:22px 0 6px">' +
        '<div style="position:absolute;width:100%;height:' + share(Math.abs(value)) + ';' +
        'bottom:' + share(Math.min(value, 0) - lowest) + ';' +
        'background:var(--chart-' + (i % 5 + 1) + ');' +
        'outline:1px solid transparent;outline-offset:-1px;border-radius:' +
        (value < 0 ? '0 0 var(--radius) var(--radius)' : 'var(--radius) var(--radius) 0 0') +
        '"></div>' +
        '<div style="position:relative;transform:translateY(-100%);font-weight:600;' +
        'top:calc(' + share(highest - Math.max(value, 0)) + ' - 6px)">' + value + '</div>' +
        '</div>' +
        '<span style="color:var(--muted-foreground)">' + d[0] + '</span>' +
        '</div>';
    }).join('');
  </script>
</div>`;

const STAT_CARDS_HTML = `<div style="font-family:system-ui,sans-serif;padding:20px">
  <div id="cards" style="display:flex;gap:14px;flex-wrap:wrap"></div>
  <script>
    var stats = [
      ['Active users', '12,480', '+8.2% MoM', 'var(--chart-2)'],
      ['Revenue', '$48.2k', '+3.1% MoM', 'var(--chart-1)'],
      ['Churn', '2.4%', '-0.5% MoM', 'var(--chart-5)']
    ];
    document.getElementById('cards').innerHTML = stats.map(function (s) {
      return '<div style="flex:1;min-width:150px;padding:16px;background:var(--card);' +
        'color:var(--card-foreground);border:1px solid var(--border);' +
        'border-radius:var(--radius)">' +
        '<div style="font-size:13px;color:var(--muted-foreground)">' + s[0] + '</div>' +
        '<div style="font-size:26px;font-weight:700;margin-top:4px">' + s[1] + '</div>' +
        '<div style="font-size:12px;font-weight:600;margin-top:4px;color:' + s[3] + '">' +
        s[2] + '</div>' +
        '</div>';
    }).join('');
  </script>
</div>`;

const CUSTOM_SVG_HTML = `<div style="font-family:system-ui,sans-serif;padding:20px;display:flex;align-items:center;gap:20px;color:var(--foreground)">
  <svg width="120" height="120" viewBox="0 0 120 120" role="img" aria-label="70 percent complete">
    <circle cx="60" cy="60" r="46" stroke-width="14" style="fill: none; stroke: var(--border)" />
    <circle cx="60" cy="60" r="46" stroke-width="14"
      stroke-linecap="round" stroke-dasharray="289" stroke-dashoffset="87"
      transform="rotate(-90 60 60)" style="fill: none; stroke: var(--chart-1)" />
    <text x="60" y="67" text-anchor="middle" font-size="22" font-weight="700"
      style="fill: var(--foreground)">70%</text>
  </svg>
  <div>
    <div style="font-weight:600;font-size:15px">Onboarding progress</div>
    <div style="font-size:13px;color:var(--muted-foreground);margin-top:2px">7 of 10 steps complete</div>
  </div>
</div>`;

export const PREVIEW_EMBED_STARTERS: readonly PreviewEmbedStarter[] = [
  {
    id: 'chart',
    title: 'Chart',
    html: CHART_HTML,
  },
  {
    id: 'stat-cards',
    title: 'Stat cards',
    html: STAT_CARDS_HTML,
  },
  {
    id: 'custom-svg',
    title: 'Custom SVG',
    html: CUSTOM_SVG_HTML,
  },
];

export function previewEmbedFence(starter: PreviewEmbedStarter): string {
  return ['```html preview', starter.html, '```'].join('\n');
}
