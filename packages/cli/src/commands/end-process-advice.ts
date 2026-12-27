import type { DesktopProductName } from '@inkeep/openknowledge-core/constants/product';
import { LOCAL_BRAIN_SCOPE } from '@inkeep/openknowledge-server/brain-forwarding';
import { stopProcessCommand } from '@inkeep/openknowledge-server/cli-support';
import { terminalSignInAdvice } from '../brain/sign-in-advice.ts';

export function confirmBeforeEnding(pid: number): string {
  return `Before ending process ${pid} yourself, confirm that it is an OpenKnowledge server.`;
}

export function endProcessAdvice(pid: number): string {
  return `${confirmBeforeEnding(pid)} Then run: \`${stopProcessCommand(pid)}\`.`;
}

export function serverStopAdvice(pid: number, product?: DesktopProductName): string {
  const { command, selection } = terminalSignInAdvice(product);
  const advice = `If \`${command} ps\` lists this server, run \`${command} stop <brain>\` with its name from \`${command} brains\`, such as \`${LOCAL_BRAIN_SCOPE}/notes\`. Otherwise, confirm that process ${pid} is an OpenKnowledge server before ending it in your system's process manager.`;
  return [advice, selection].filter(Boolean).join(' ');
}
