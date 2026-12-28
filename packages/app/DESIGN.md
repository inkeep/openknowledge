# Design rules for the app

These rules keep the UI in `packages/app` on one design system. See [`oxlint.config.ts`](../../oxlint.config.ts) for [`@shadcn/lint`](https://github.com/shadcn-ui/lint) and [`scope.mjs`](../../lint-plugins/ok-rules/scope.mjs) for the files each OK rule checks.

## Colors

Use the [theme tokens](src/globals.css) so surfaces and text follow the user's color theme and mode.

- On hover, use `bg-card-hover` on flat cards and card-like buttons. Keep the fill of elevated cards and use `shadow-card-hover`.
- Keep status, chart, identity, avatar and workspace plan colors in their own roles. Skill preview gradients mix chart and identity colors with `decorative-accent` for purple stops.
- Text or icons on a surface with a fixed color: the `gray-50` to `gray-950` scale. This scale is the same in every theme and mode, so do not use it on a surface that follows the theme.

Do not use the raw Tailwind palette (`text-slate-700`, `bg-pink-500`) or a literal color in an SVG attribute (`fill="#4285f4"`). For an icon, use `fill="currentColor"` with a text color class.

Gates: `shadcn/no-raw-colors` in all of `src/`, and `ok/no-fixed-palette-color`, which also reads color classes in maps and helpers.

Change the color theme and mode when you test a screen. Check that all colors follow both, except the fixed grays on fixed surfaces and the approved exceptions below. To compare the UI and settings kits across themes, run `pnpm storybook` in this package and pick a theme from the toolbar.

## Classes that Tailwind cannot generate

Check for a typo or a stale token when `shadcn/no-unknown-classes` flags a utility.

A plain class name that only CSS selectors or tests read is a hook class. Give a new hook class the `ok-` prefix. The older hook names, such as `mermaid-*`, `math-*` and `tiptap`, are listed in `CSS_HOOK_CLASSES` in `oxlint.config.ts`.

## Style recalculation

- Set changing CSS custom properties only on the elements that need them because inheritance from `:root` can make the browser restyle the whole page.
- Where you can, put `:has()` in the last part of a selector, because opening an unrelated popup can make Chromium recheck every element matched by the part that follows it. When a popup in its own portal has to change something elsewhere, as in the `[data-electron-drag]` rule in `src/globals.css`, use `body:has(…)` and let the part after it match only a few elements.

## Reduced motion

Respect `prefers-reduced-motion: reduce` across CSS utilities, programmatic scrolling, and JS-driven motion:

- **Tailwind animation and smooth-scroll utilities:** prefix continuous motion utilities with `motion-safe:` (such as `motion-safe:animate-pulse`, `motion-safe:scroll-smooth`) or pair them with `motion-reduce:animate-none` / `motion-reduce:scroll-auto`. For loading spinners, use `<Spinner />` from `src/components/ui/spinner.tsx` instead of `animate-spin`.
- **Programmatic scrolling:** pass `behavior: smoothScrollBehavior()` from [`src/hooks/use-reduced-motion.ts`](src/hooks/use-reduced-motion.ts) instead of literal `behavior: 'smooth'`, so scrolling jumps immediately when reduced motion is enabled.
- **JS, canvas, timer, and stylesheet motion:** gate `requestAnimationFrame` loops, `Element.animate()`, rotating placeholder/hint timers, and canvas or graph camera/birth transitions (such as `GraphView`) with `useReducedMotion()` or `prefersReducedMotion()`, and wrap CSS `@keyframes` or non-essential transitions in `@media (prefers-reduced-motion: no-preference)` or `@media (prefers-reduced-motion: reduce)` overrides. Verify non-trivial motion with real Chromium browser tests using CDP `Emulation.setEmulatedMedia`.

Review JS, canvas, timers and stylesheets by hand. `ok/require-reduced-motion-guard` and `ok/no-hand-rolled-spinner` catch only some forms of motion.

## Buttons beside a primary

A text button in the same row as a primary button takes the primary's monospace capitals: `outline-mono` or `ghost-mono`, or `destructive` for a Delete, Remove or Revoke action. An icon-only button keeps `ghost`, and a row with no primary keeps regular type. A row whose buttons can gain a primary, such as a confirm step, uses the monospace variants all the time, so the buttons do not change width when the primary appears.

Two kinds of row need no monospace variant. A dialog footer sets every button inside it in monospace capitals itself. A primary that sets regular type on purpose, with `normal-case font-sans` as the agent permission prompts do, keeps the buttons beside it in regular type.

Check rows built from props and runtime variants by hand. `ok/primary-sibling-variant` checks production TSX and skips tests, helpers and stories. See the exceptions and review guidance in [`lint-plugins/ok-rules/README.md`](../../lint-plugins/ok-rules/README.md#primary-sibling-variant).

## Links in settings pages and dialogs

Use [`TextLink`](src/components/ui/text-link.tsx) for anchors (`<a>` or TanStack Router `<Link>` via `render`) and `TextLinkButton` for inline link-styled actions in settings pages and dialogs. Do not use `<Button variant="link">` or ad-hoc `underline` classes in settings or dialogs.

- Keep inline links underlined and in the surrounding text’s color and weight.
- Pass `underline="dotted"` on a `TextLinkButton` that explains something in a popover. Keep the solid default for an action or navigation. A standalone trigger also needs `pointer-coarse:min-h-10`. Padding plus line height is unreliable because a text size utility can override `leading-*`.
- Inside a clipping wrapper such as `overflow-hidden` or `truncate`, pass `focusRing="inset"` so the focus ring stays visible.
- In a `SettingsActionRow` action slot, keep links styled as buttons. Use `SettingsNavButton` for in-app navigation and `SettingsBrowserLink` for outside links. Follow [Buttons beside a primary](#buttons-beside-a-primary).
- On `TextLink`, pass `external` for outside HTTPS destinations so desktop hands them to the system browser. For an in-app link that deliberately opens another tab, pass `newTab` to get the arrow and screen-reader hint without that handoff. Omit both for ordinary in-app links and `mailto:`.

Review these choices by hand.

## New cloud web UI

Use the stricter rules in `src/cloud-web/`, `src/routes/` and `src/settings/`.

- Use scale values and tokens, not arbitrary values. Write `text-2xs` (11px) or `text-1sm` (13px), not `text-[11px]`. Write `p-3`, not `p-[13px]`. Gate: `shadcn/no-arbitrary-values`.
- Layout values (`w-[320px]`, `grid-cols-[...]`), arbitrary variants (`has-[...]`, `data-[...]`) and `transition-[...]` property lists are allowed.
- Style with classes, not the `style` prop. For a value known only at runtime, set a CSS custom property in the `style` prop and read it in a class: `className="w-(--panel-width)"` with `style={{ '--panel-width': panelWidth } as CSSProperties}`. Every other property goes in classes. Gate: `shadcn/no-inline-styles`.
- Change how a shared component looks through its variants, not through `className`. Layout classes, such as margin, width and position, are allowed. Gate: `shadcn/no-restyle`. Some components also take spacing, shape or elevation from the caller, such as padding on `PopoverContent` around a command list. The full list is `COMPONENT_CONTRACTS` in `oxlint.config.ts`. If no variant fits, ask for one in review, or mark an exception as described below.
- Give a shared component class strings that lint can read, not a variable or a computed value. To vary a width, put the width on a plain wrapper element. Gate: `shadcn/require-static-classes`.

Add a new top-level cloud web UI folder to `CLOUD_WEB_UI_FOLDERS` in [`scope.mjs`](../../lint-plugins/ok-rules/scope.mjs) in the same change. The shadcn rules above and several OK rules take their folders from it.

## Approved exceptions

- Icons in `src/components/icons/` are `.svg` files, imported as React components: `import GoogleIcon from '@/components/icons/google.svg?react'`. Only a vendor brand color or an SVG mask fill may stay literal in an icon file. Every other icon uses `fill="currentColor"`, as the Colors section says. oxlint does not read `.svg` files, so these colors need no directive, and review is the only check on them. Write `id`s as plain names: the svgr template in `vite.svgr.ts` gives each rendered copy its own prefix. A `title` prop can replace the file's `<title>`.
- Test files follow the same rules. A class that a test double needs only as a hook takes the `ok-` prefix.
- `src/cloud-web/ShellAvatar.tsx` builds the workspace and person avatars from the Avatar parts, so it styles those parts like a file in `src/components/ui/`. `shadcn/no-restyle` and `shadcn/require-static-classes` are off in it. The list is `CLOUD_DESIGN_SYSTEM_FILES` in `oxlint.config.ts`.

For any other exception, put a directive with a reason on the line just before the line that the lint error names. Inside a tag or a `cn()` call, use a line comment:

```tsx
<path
  d="M0 0"
  // oxlint-disable-next-line shadcn/no-raw-colors -- Partner brand color in the integrations list.
  fill="#4285f4"
/>
```

Keep the directive inside the tag when it concerns an attribute. If a palette class trips both `shadcn/no-raw-colors` and `ok/no-fixed-palette-color`, name both in one directive. Name only the rules reported at that line. Unused suppressions fail lint.

Review the reason on each directive and check literal colors in SVG files separately. To find the color and shadcn directives from the workspace root, run

```bash
git grep -nI --untracked -E 'oxlint-disable.*(shadcn/|ok/no-fixed-palette-color)' -- packages/app/src
```
