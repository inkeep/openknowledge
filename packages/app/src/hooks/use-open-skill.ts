import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { CancelledError } from '@tanstack/react-query';
import { createElement, Fragment } from 'react';
import { renderEntityName } from '@/components/entity-name';
import {
  docNavigationTarget,
  hashFromDocNavigationTarget,
  type SkillFileView,
  skillFileNavigationTarget,
} from '@/components/navigation-targets';
import { useDocumentContext } from '@/editor/DocumentContext';
import type { TabOpenDisposition } from '@/editor/editor-panes';
import { globalSkillFileHost } from '@/hooks/use-reconcile-skill-tabs';
import { useSkills, whenSkillsListContains } from '@/hooks/use-skills';
import { currentRoute } from '@/lib/app-route';
import { readFailureText } from '@/lib/brain-call-failure';
import { readSkillList } from '@/lib/data/skill-lists';
import {
  hashFromSkillFile,
  pushHashWithoutNavigation,
  replaceHashWithoutNavigation,
} from '@/lib/doc-hash';
import { beginSkillWrite, endSkillWrite } from '@/lib/documents-events';
import { skillEntryLivePath } from '@/lib/managed-artifact-doc-name';
import { openSkillPreviewTab } from '@/lib/open-managed-artifact-tab';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { globalSkillCopy, globalSkillPathHost } from '@/lib/skill-scope';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { toast } from '@/lib/toast';

export function useOpenSkill(): (
  scope: SkillScope,
  name: string,
  opts?: {
    replaceActive?: boolean;
    path?: string | undefined;
    replaceHistory?: boolean;
    host?: string;
    initialView?: SkillFileView;
  },
) => void {
  const { openTarget, openTabs } = useDocumentContext();
  const skillsState = useSkills();
  return (scope, name, opts) => {
    const skillName = renderEntityName(name);
    const open = (documentPath: string) => {
      const listed =
        skillsState.status === 'ready' &&
        skillsState.data.some((sk) => sk.scope === scope && sk.name === name);
      if (!listed) {
        beginSkillWrite(scope, name);
        void whenSkillsListContains(scope, name).then(() => endSkillWrite(scope, name));
      }
      const disposition: TabOpenDisposition = opts?.replaceActive ? 'preview' : 'permanent';
      const target = docNavigationTarget(documentPath, 'studio');
      openTarget(target, { disposition });
      const hash = hashFromDocNavigationTarget(target);
      if (opts?.replaceHistory) replaceHashWithoutNavigation(hash, disposition);
      else pushHashWithoutNavigation(hash, disposition);
    };
    const openGlobalFile = (host: string | undefined) => {
      const target = {
        scope,
        name,
        path: SKILL_MD_PATH,
        ...(host === undefined ? {} : { host }),
        ...(opts?.initialView === undefined ? {} : { initialView: opts.initialView }),
      };
      const disposition: TabOpenDisposition = opts?.replaceActive ? 'preview' : 'permanent';
      openTarget(skillFileNavigationTarget(target), { disposition });
      const hash = hashFromSkillFile(target);
      if (opts?.replaceHistory) replaceHashWithoutNavigation(hash, disposition);
      else pushHashWithoutNavigation(hash, disposition);
    };
    const listed = skillsState.status === 'ready' ? skillsState.data : [];
    const sameSkill = (sk: SkillsListEntry) => sk.scope === scope && sk.name === name;
    const entry =
      listed.find((sk) => sameSkill(sk) && opts?.path !== undefined && sk.path === opts.path) ??
      listed.find(
        (sk) =>
          sameSkill(sk) &&
          (opts?.host === undefined
            ? sk.hostQualifier === undefined
            : sk.hostQualifier === opts.host),
      );
    const bundleDirOf = (absolutePath: string): string => {
      const cut = Math.max(absolutePath.lastIndexOf('/'), absolutePath.lastIndexOf('\\'));
      return cut > 0 ? absolutePath.slice(0, cut) : absolutePath;
    };
    if (entry?.managed === true) {
      openSkillPreviewTab({
        flavor: 'builtin',
        source: bundleDirOf(entry.absolutePath ?? entry.path),
        name: entry.name,
        subtitle: '',
        level: entry.scope,
      });
      return;
    }
    if (
      entry &&
      entry.scope === 'project' &&
      entry.canonicalPath !== undefined &&
      entry.absolutePath !== undefined
    ) {
      openSkillPreviewTab({
        flavor: 'linked',
        source: bundleDirOf(entry.absolutePath),
        name: entry.name,
        subtitle: '',
        level: entry.scope,
      });
      return;
    }
    if (scope === 'global') {
      if (opts?.host === undefined && entry)
        return openGlobalFile(globalSkillFileHost(openTabs, entry, SKILL_MD_PATH));
      const host = opts?.host ?? globalSkillPathHost(opts?.path ?? '');
      if (host !== undefined) return openGlobalFile(host);
      const openedFrom = currentRoute();
      void readSkillList('global', { fresh: true })
        .then(
          ({ skills }) => {
            const copy = globalSkillCopy(skills, { name, host });
            return copy && globalSkillFileHost(openTabs, copy, SKILL_MD_PATH);
          },
          () => undefined,
        )
        .then((listedHost) => {
          if (currentRoute() === openedFrom) openGlobalFile(listedHost);
        });
      return;
    }
    if (entry) return open(skillEntryLivePath(entry));
    if (scope === 'project' && opts?.path) return open(opts.path);
    void (async () => {
      try {
        const { skills } = await readSkillList('project', { fresh: true });
        const fresh = skills.find((sk) => sk.scope === scope && sk.name === name);
        if (!fresh) {
          toast.show({
            title: renderLocalizedMessage(
              msg({ message: "Couldn't open {name} — it isn't in the brain's skills yet." }),
              { name: skillName },
            ),
            tone: 'error',
          });
          return;
        }
        open(skillEntryLivePath(fresh));
      } catch (err) {
        if (err instanceof CancelledError) return;
        toast.show({
          title: renderLocalizedMessage(msg({ message: "Couldn't open {name}: {0}" }), {
            name: skillName,
            0: createElement(Fragment, null, readFailureText(err)),
          }),
          tone: 'error',
        });
      }
    })();
  };
}
