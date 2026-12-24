import { useRef } from 'react';

export function useRowChoice() {
  const reachedByPerson = useRef(false);
  return {
    onQueryTyped: () => {
      reachedByPerson.current = false;
    },
    onInputKeyDown: ({ key }: { readonly key: string }) => {
      if (key === 'ArrowDown' || key === 'ArrowUp') reachedByPerson.current = true;
    },
    onRowMouseMove: () => {
      reachedByPerson.current = true;
    },
    isChosen: (query: string, event: Event) =>
      !(event instanceof KeyboardEvent) || query.trim() !== '' || reachedByPerson.current,
  };
}
