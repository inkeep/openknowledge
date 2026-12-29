import type { SessionUpdate } from '@agentclientprotocol/sdk';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2';
import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';

const MAX_TEXT = 1024 * 1024;

class Answer {
  prompt = '';
  readonly replies = new Map<string, string>();
  private bytes = 0;
  private overflow = false;

  reset(prompt: string) {
    this.prompt = prompt;
    this.replies.clear();
    this.bytes = prompt.length;
    this.overflow = false;
  }

  add(id: string, text: string, replace: boolean) {
    if (this.overflow) return;
    this.bytes += text.length;
    if (this.bytes > MAX_TEXT || this.replies.size > 256) {
      this.overflow = true;
      this.prompt = '';
      this.replies.clear();
      return;
    }
    this.replies.set(id, replace ? text : (this.replies.get(id) ?? '') + text);
  }
}

export class PreviewReplay {
  private readonly saved = new Answer();
  private readonly replay = new Answer();
  private readonly aliases = new Map<string, string>();
  private userId: string | undefined;

  remember(events: readonly ThreadEvent[]) {
    for (const e of events) {
      if (e.kind === 'agent_started_over') this.saved.reset('');
      if (e.kind === 'user_message') this.saved.reset(e.content);
      if (e.kind !== 'session_update') continue;
      const u = e.update;
      if (u.sessionUpdate === 'agent_message_chunk' && u.messageId && u.content.type === 'text')
        this.saved.add(u.messageId, u.content.text, u._meta?.replaceMessage === true);
    }
  }

  read(u: v2.SessionUpdate) {
    if (v2.SessionUpdate.isUserMessage(u) || v2.SessionUpdate.isUserMessageChunk(u)) {
      if (u.content === undefined) return;
      const more = v2.SessionUpdate.isUserMessageChunk(u) && this.userId === u.messageId;
      const text = (Array.isArray(u.content) ? u.content : [u.content])
        .flatMap((c) => (c && v2.ContentBlock.isText(c) ? [c.text] : []))
        .join('\n\n');
      this.userId = u.messageId;
      const prompt = (more ? this.replay.prompt : '') + text;
      this.replay.reset(prompt.slice(-MAX_TEXT));
    } else if (v2.SessionUpdate.isAgentMessage(u) && u.content !== undefined) {
      this.replay.add(
        u.messageId,
        (u.content ?? []).flatMap((c) => (v2.ContentBlock.isText(c) ? [c.text] : [])).join(''),
        true,
      );
    } else if (v2.SessionUpdate.isAgentMessageChunk(u) && v2.ContentBlock.isText(u.content)) {
      this.replay.add(u.messageId, u.content.text, false);
    }
  }

  get hasAnchor() {
    return (
      Boolean(this.saved.prompt) &&
      this.saved.replies.size > 0 &&
      [...this.saved.replies.values()].every((text) => text.length > 0)
    );
  }

  complete(): SessionUpdate[] {
    try {
      return this.match();
    } finally {
      this.saved.reset('');
      this.replay.reset('');
      this.userId = undefined;
    }
  }

  private match(): SessionUpdate[] {
    if (!this.hasAnchor) return [];
    const { prompt, replies } = this.saved;
    if (!prompt || !(this.replay.prompt === prompt || this.replay.prompt.endsWith('\n\n' + prompt)))
      return [];
    const local = [...replies];
    const remote = [...this.replay.replies];
    if (
      local.length !== remote.length ||
      !local.every(([, text], i) => remote[i]?.[1].startsWith(text))
    )
      return [];
    return remote.flatMap(([id, text], i) => {
      const previous = local[i];
      if (!previous) return [];
      const messageId = previous[0];
      this.aliases.set(id, messageId);
      if (!text || previous[1] === text) return [];
      return [
        {
          sessionUpdate: 'agent_message_chunk' as const,
          messageId,
          content: { type: 'text' as const, text },
          _meta: { replaceMessage: true },
        },
      ];
    });
  }

  live(update: SessionUpdate): SessionUpdate {
    if (update.sessionUpdate !== 'agent_message_chunk' || !update.messageId) return update;
    const messageId = this.aliases.get(update.messageId);
    return messageId ? { ...update, messageId } : update;
  }
}
