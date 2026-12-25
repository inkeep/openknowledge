export const MAX_CALLOUT_DEPTH = 16;

export const NOTION_ICON =
  /<img src="(?:https?:\/\/(?:www\.notion\.so|app\.notion\.com))?\/icons\/[\w-]+\.svg"[^>\n]*\/>/
    .source;

const SHOWN_AS_EMOJI = /(?=\p{Emoji_Presentation}|.(?:\uFE0F|\u200D|\p{Emoji_Modifier}))/u.source;
const EMOJI = /\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?(?:(?!\u200D)\p{Cf})*/u.source;

export const CALLOUT_ICON = new RegExp(
  `^(?:${SHOWN_AS_EMOJI}${EMOJI}(?:\\u200D${EMOJI})*|\\p{Regional_Indicator}{2}|[\\d#*]\\uFE0F?\\u20E3|${NOTION_ICON})\\s*`,
  'u',
);
