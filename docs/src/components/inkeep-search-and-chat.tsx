import {
  type InkeepEmbeddedSearchAndChatFunctions,
  InkeepModalSearchAndChat,
  type InkeepModalSearchAndChatProps,
} from '@inkeep/cxkit-react';
import { type RefObject, useEffect, useRef } from 'react';
import { pagePrompt, type SearchRequest } from '@/app/docs/search-intent';
import { GITHUB_URL } from '@/lib/site';

const font = 'var(--font-inter), var(--font-dm-sans), system-ui, sans-serif';

type Props = {
  apiKey: string;
  pathname: string;
  mode: SearchRequest['mode'];
  open: boolean;
  onClose: () => void;
};

export function InkeepSearchAndChat({ apiKey, pathname, mode, open, onClose }: Props) {
  const widget = useRef<InkeepEmbeddedSearchAndChatFunctions>(null);
  useEffect(() => {
    if (!open) widget.current?.setView(mode);
  }, [open, mode]);
  const config: InkeepModalSearchAndChatProps = {
    baseSettings: {
      apiKey,
      primaryBrandColor: '#D5E5FF',
      organizationDisplayName: 'OpenKnowledge',
      colorMode: {
        sync: {
          target: document.documentElement,
          attributes: ['class'],
          isDarkMode: (attrs) => attrs.class?.split(/\s+/).includes('dark') ?? false,
        },
      },
      theme: {
        disableLoadingDefaultFont: true,
        fontFamily: { body: font, heading: font },
      },
    },
    aiChatSettings: {
      prompts: pagePrompt(pathname),
      aiAssistantAvatar: '/ok-logo-96.webp',
      exampleQuestions: [
        'How do I get started with OpenKnowledge?',
        'How do I connect OpenKnowledge to Claude Code, Cursor, or Codex?',
        'How do I share my knowledge base with my team?',
      ],
      getHelpOptions: [
        {
          name: 'GitHub',
          isPinnedToToolbar: true,
          icon: { builtIn: 'FaGithub' },
          action: {
            type: 'open_link',
            url: GITHUB_URL,
          },
        },
      ],
    },
  };

  return (
    <InkeepModalSearchAndChat
      {...config}
      ref={widget as RefObject<InkeepEmbeddedSearchAndChatFunctions>}
      defaultView={mode}
      forceDefaultView
      shouldAutoFocusInput
      modalSettings={{
        shortcutKey: null,
        isOpen: open,
        onOpenChange: (isOpen) => {
          if (!isOpen) onClose();
        },
      }}
    />
  );
}
