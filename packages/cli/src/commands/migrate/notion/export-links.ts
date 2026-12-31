import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { decodeHrefPath, encodeHrefPath, isExternalHref } from '@inkeep/openknowledge-core';
import { decodeHrefPathSegment } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { matchesStrippedPath, pathKey } from './paths.ts';
import type { Report } from './plan.ts';
import { bareFilename, NOTION_URL, PAGE_ID, relationId } from './relations.ts';
import { pageHeading } from './rows.ts';

type LinkResult =
  | { resolved: false; href: string; reason?: Report['unresolvedLinks'][number]['reason'] }
  | { resolved: true; href: string; title?: string; database?: ReadonlySet<string> };

export function exportLinks(
  paths: ReadonlyMap<string, string>,
  redirects: ReadonlyMap<string, string>,
  pages: ReadonlyMap<string, string>,
  databases: ReadonlyMap<string, ReadonlySet<string>>,
  { root, fragmentTargets }: { root: string; fragmentTargets: Set<string> },
) {
  const byCase = Map.groupBy(paths.keys(), pathKey);
  const byId = Map.groupBy(pages.keys(), (path) =>
    basename(path)
      .match(/(?:^| )([a-f0-9]{32})\.mdx?$/i)?.[1]
      .toLowerCase(),
  );
  return (source: string, report: Report) => {
    const from = paths.get(source) ?? source;
    const links = {
      resolve(
        href: string,
        line: number,
        kind: 'link' | 'property' | 'table' | 'compare' = 'link',
      ): LinkResult {
        function unresolved(reason: Report['unresolvedLinks'][number]['reason']): LinkResult {
          if (kind !== 'compare') report.unresolvedLinks.push({ path: from, line, href, reason });
          return { href, resolved: false, reason };
        }
        const base = href.split(/[?#]/, 1)[0];
        const fragment = href.indexOf('#');
        const hasFragment = fragment >= 0 && fragment + 1 < href.length;
        const rooted = base.startsWith('/') && !base.startsWith('//');
        const local = rooted ? base.slice(1) : base;
        let suffix = href.slice(base.length);
        let target: string;
        let rewrite = false;
        let caseFixed = false;
        let redirected = false;
        const notion = NOTION_URL.test(href);
        if (notion) {
          const id = base.match(PAGE_ID)?.[1].toLowerCase();
          const matches = id && byId.get(id);
          if (!matches) return unresolved('notion-missing');
          if (matches.length !== 1) return unresolved('notion-ambiguous');
          target = matches[0];
          suffix = fragment >= 0 ? href.slice(fragment) : '';
          rewrite = true;
        } else {
          if (!base && hasFragment) fragmentTargets.add(source);
          if (!local || /^[a-z][\w+.-]*:/i.test(base) || isAbsolute(local) || base.includes('\\'))
            return { href, resolved: false };
          const wanted = resolve(rooted ? root : dirname(source), decodeHrefPath(local));
          let matches = byCase.get(pathKey(wanted));
          if (!matches && !extname(wanted)) {
            matches = ['.md', '.mdx'].flatMap((ext) => byCase.get(pathKey(wanted + ext)) ?? []);
            rewrite = true;
          }
          if (!matches?.length) {
            if (kind !== 'link' && bareFilename(base)) return { href, resolved: false };
            return unresolved('missing');
          }
          if (paths.has(wanted)) target = wanted;
          else {
            if (matches.length !== 1) return unresolved('ambiguous');
            target = matches[0];
            if (!rewrite || wanted !== target.slice(0, -extname(target).length)) caseFixed = true;
            rewrite = true;
          }
          const redirect = redirects.get(target);
          if (redirect) {
            target = redirect;
            redirected = true;
            rewrite = true;
          }
        }
        const to = paths.get(target);
        if (!to) return unresolved('missing');
        if (kind === 'compare') {
          const path = encodeHrefPath(relative(dirname(from), to).split(sep).join('/'));
          return { resolved: true, href: path + suffix };
        }
        const keepProperty = kind === 'property' && !redirected && to === target && from === source;
        if (hasFragment && !(keepProperty && notion)) fragmentTargets.add(target);
        if (keepProperty) return { href, resolved: true };
        if (notion) report.notionLinksFixed++;
        if (caseFixed) report.caseFixed++;
        const parentheses = /[()]/.test(base);
        if (parentheses) report.parenthesesEncoded++;
        const directory = rooted ? root : dirname(from);
        const path =
          rewrite || from !== source || to !== target || parentheses
            ? encodeHrefPath(relative(directory, to).split(sep).join('/'))
            : local;
        if (resolve(directory, decodeHrefPath(path)) !== to)
          throw new Error('Link target changed during migration');
        return {
          resolved: true,
          href: (rooted ? '/' : '') + path + suffix,
          title: pageHeading(pages.get(target) ?? ''),
          database: databases.get(target),
        };
      },
      movedImage(path: string): string | undefined {
        if (isExternalHref(path) || path.startsWith('/') || path.includes('\\')) return undefined;
        const segments = path.split('/');
        const decoded = segments.map(decodeHrefPathSegment);
        if (segments.some((part, i) => part.includes('%') && part === decoded[i])) return undefined;
        const local = decoded.join('/');
        const wanted = resolve(dirname(source), local);
        const matches = paths.has(wanted) ? [wanted] : byCase.get(pathKey(wanted));
        if (matches?.length !== 1 || pages.has(matches[0])) return undefined;
        const to = paths.get(matches[0]);
        if (!to || resolve(dirname(from), local) === to) return undefined;
        if (matches[0] !== wanted) report.caseFixed++;
        return encodeHrefPath(relative(dirname(from), to).split(sep).join('/'));
      },
      matchesSavedLink(saved: string, href: string | null): boolean {
        const prior = links.resolve(saved, 0, 'compare');
        if (prior.resolved === false) return false;
        if (href === null) return true;
        const target = links.resolve(href, 0, 'compare');
        if (target.resolved) return prior.href === target.href;
        const priorBase = prior.href.split(/[?#]/, 1)[0];
        const priorSuffix = prior.href.slice(priorBase.length);
        if (target.reason === 'notion-missing')
          return !relationId(prior.href) && priorSuffix === (href.match(/#.*$/)?.[0] ?? '');
        const base = href.split(/[?#]/, 1)[0];
        if (target.reason !== 'missing' || priorSuffix !== href.slice(base.length)) return false;
        const directory = dirname(from);
        const page = resolve(directory, decodeHrefPath(priorBase));
        const id = relationId(href);
        const identified = id && byId.get(id);
        if (identified) return identified.length === 1 && identified[0] === page;
        const rooted = base.startsWith('/');
        const wanted = resolve(
          rooted ? root : directory,
          decodeHrefPath(rooted ? base.slice(1) : base),
        );
        return matchesStrippedPath(
          relative(root, wanted).split(sep).join('/'),
          relative(root, page).split(sep).join('/'),
        );
      },
    };
    return links;
  };
}
