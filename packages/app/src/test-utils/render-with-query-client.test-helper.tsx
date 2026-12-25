import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { type ReactElement, useEffect } from 'react';
import { createQueryClient } from '@/lib/data/query-client';

export function renderWithQueryClient(ui: ReactElement, client = createQueryClient()) {
  return render(ui, {
    wrapper: function QueryClientWrapper({ children }) {
      useEffect(() => () => client.clear(), []);
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    },
  });
}
