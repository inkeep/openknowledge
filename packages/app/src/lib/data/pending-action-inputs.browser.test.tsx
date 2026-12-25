import { QueryClientProvider, queryOptions, useQuery } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { useLandedReadOrder } from './pending-action-inputs';
import { createQueryClient } from './query-client';

const read = queryOptions({
  queryKey: ['followed-read'],
  queryFn: async () => 'answer',
  staleTime: Number.POSITIVE_INFINITY,
});

function ReaderShownOnceLanded() {
  return <p>{useQuery(read).data}</p>;
}

function LandingFollower() {
  const landed = useLandedReadOrder(read.queryKey);
  return landed === undefined ? <p>waiting</p> : <ReaderShownOnceLanded />;
}

afterEach(cleanup);

test('a follower of a read shows its landing and its removal, and a reader that starts in the same render does not update it', async () => {
  const reported = vi.spyOn(console, 'error');
  onTestFinished(() => reported.mockRestore());
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <LandingFollower />
    </QueryClientProvider>,
  );
  expect(screen.getByText('waiting')).toBeVisible();

  await act(() => client.query(read));
  expect(screen.getByText('answer')).toBeVisible();
  expect(reported).not.toHaveBeenCalled();

  act(() => client.removeQueries(read));
  expect(screen.getByText('waiting')).toBeVisible();
});
