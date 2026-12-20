import { SITE_URL } from '@/lib/site';

export function searchProfile(isolated: boolean, key: string | undefined) {
  return isolated ? 'local' : key ? 'inkeep' : 'disabled';
}

export type SearchRequest = {
  mode: 'search' | 'chat';
  pathname: string;
  opener: HTMLElement | null;
};

type SearchState = {
  searchMounted: boolean;
  chatMounted: boolean;
} & (
  | { phase: 'idle'; request: null }
  | { phase: 'loading' | 'open' | 'error' | 'returning'; request: SearchRequest }
);

export const initialSearch: SearchState = {
  phase: 'idle',
  request: null,
  searchMounted: false,
  chatMounted: false,
};

export function searchIntent(
  state: SearchState,
  event:
    | { type: 'cancel' }
    | { type: 'retry'; opener: HTMLElement | null }
    | { type: 'activate' | 'ready' | 'failed' | 'dismiss'; request: SearchRequest },
): SearchState {
  if (event.type === 'cancel') return { ...state, phase: 'idle', request: null };
  if (event.type === 'retry') {
    return state.phase === 'error'
      ? { ...state, phase: 'loading', request: { ...state.request, opener: event.opener } }
      : state;
  }
  const { request } = event;
  if (event.type === 'activate') {
    if (state.phase === 'loading' && state.request.mode === request.mode) return state;
    if (state.phase === 'open') return show(state, { ...request, opener: state.request.opener });
    if (state.chatMounted || state.searchMounted) return show(state, request);
    return { ...state, phase: 'loading', request };
  }
  if (state.request !== request || state.phase === 'returning') return state;
  if (event.type === 'dismiss') return { ...state, phase: 'returning' };
  if (state.phase !== 'loading') return state;
  if (event.type === 'failed') return { ...state, phase: 'error' };
  return show(state, request);
}

function show(state: SearchState, request: SearchRequest): SearchState {
  return {
    phase: 'open',
    request,
    searchMounted: state.searchMounted || request.mode === 'search',
    chatMounted: state.chatMounted || request.mode === 'chat',
  };
}

export function pagePrompt(pathname: string) {
  const path = new URL(pathname, SITE_URL).pathname;
  return path.startsWith('/docs/')
    ? [`The user is currently viewing page ${SITE_URL}${path}.`]
    : [];
}
