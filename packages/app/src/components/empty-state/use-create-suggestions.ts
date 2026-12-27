import type { CreateScenario } from '@inkeep/openknowledge-core/handoff';
import { useLingui } from '@lingui/react/macro';
import { BookOpen, ListTree, Network, SearchCheck, Table2, UsersRound } from 'lucide-react';
import type { ComponentType } from 'react';

export type { CreateScenario };

export interface CreateSuggestion {
  readonly id: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly label: string;
  readonly prompt: string;
}

export function useCreateSuggestions(scenario: CreateScenario): readonly CreateSuggestion[] {
  const { t } = useLingui();
  if (scenario === 'existing-repo')
    return [
      {
        id: 'write-overview',
        icon: ListTree,
        label: t`Write an overview`,
        prompt: t`Read the pages in this brain and write an overview page that explains what is here, groups the pages by topic, and links to each one.`,
      },
      {
        id: 'find-missing',
        icon: SearchCheck,
        label: t`Find what's missing`,
        prompt: t`Review the pages in this brain and write a page that lists what is missing, unclear or out of date, with a link to each page it is about.`,
      },
      {
        id: 'link-pages',
        icon: Network,
        label: t`Link related pages`,
        prompt: t`Find pages in this brain that cover related topics and add links between them where a reader would want to jump.`,
      },
    ];
  const onHome = scenario === 'home';
  return [
    {
      id: 'build-wiki',
      icon: BookOpen,
      label: t`Build a wiki`,
      prompt: onHome
        ? t`Create a new private brain called Flightless birds and build a wiki in it: an overview page that links to a page for each major group, where they live, and how they lost the ability to fly.`
        : t`Build a wiki about flightless birds: an overview page that links to a page for each major group, where they live, and how they lost the ability to fly.`,
    },
    {
      id: 'compare-tools',
      icon: Table2,
      label: t`Compare tools`,
      prompt: onHome
        ? t`Create a new private brain called Project management tools and compare five popular ones in it: a page for each covering what it does, who it is for and what it costs, linked from a comparison page. Take the facts from each tool's own website and link to it.`
        : t`Compare five popular project management tools: a page for each covering what it does, who it is for and what it costs, linked from a comparison page. Take the facts from each tool's own website and link to it.`,
    },
    {
      id: 'team-handbook',
      icon: UsersRound,
      label: t`Write a handbook`,
      prompt: onHome
        ? t`Create a new private brain called Team handbook with a starter handbook for a small remote team: a home page that links to pages on how we communicate, run meetings and make decisions, with practical advice on each.`
        : t`Write a starter handbook for a small remote team: a home page that links to pages on how we communicate, run meetings and make decisions, with practical advice on each.`,
    },
  ];
}
