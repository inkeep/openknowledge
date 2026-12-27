import { Fragment } from 'react';
import { EntityName } from '@/components/entity-name';

interface FailedSkillNamesProps {
  skills: readonly { readonly requested: string; readonly error?: string }[];
}

export function FailedSkillNames({ skills }: FailedSkillNamesProps) {
  const withReasonsFirst = [
    ...skills.filter(({ error }) => error),
    ...skills.filter(({ error }) => !error),
  ];
  return withReasonsFirst.map(({ requested, error }, index) => (
    <Fragment key={requested}>
      <span>{index === 0 ? '' : ', '}</span>
      <EntityName>{requested}</EntityName>
      {error && error !== withReasonsFirst[index + 1]?.error ? (
        <span>
          {' '}
          (<bdi>{error}</bdi>)
        </span>
      ) : null}
    </Fragment>
  ));
}
