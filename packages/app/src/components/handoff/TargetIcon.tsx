import type { TargetData } from '@inkeep/openknowledge-core/handoff';
import { iconFromClientName } from '@inkeep/openknowledge-core/utils/identity';
import type { ReactNode, SVGProps } from 'react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import AntigravityIcon from '@/components/icons/antigravity.svg?react';

export function TargetIcon({
  id,
  ...props
}: { id: TargetData['id'] } & SVGProps<SVGSVGElement>): ReactNode {
  if (id === 'antigravity') return <AntigravityIcon {...props} />;
  return <NamedAgentIcon agentName={id} {...props} />;
}

export function targetIconMark(id: string): string {
  if (id === 'antigravity') return id;
  const icon = iconFromClientName(id);
  return icon === 'bot' ? id : icon;
}
