import { refusalData } from '@inkeep/openknowledge-core/public-api';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { useNotificationArrivals } from '@/cloud-web/use-notification-arrivals';
import { Button } from '@/components/ui/base-button';
import { recordNoticeAttachments, shownNotices } from '@/components/ui/base-toast.test-helper';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFailure,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys, workspaceReads } from '@/lib/data/settings-keys';
import { AUTHORIZED_LIST_FRESH_MS, workspaceListReadOptions } from '@/lib/data/settings-reads';
import {
  mountSettingsSection,
  type SettingsSectionHarnessOptions,
} from '@/lib/data/settings-section-harness.test-helper';
import type { OfferedPlan } from '@/lib/plan-offers';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  PLAN_IDS,
  TEAMS_PRO_PLAN,
  withoutBilling,
} from '@/lib/plan-offers.test-helper';
import { notificationKeys } from '@/notifications/notification-queries';
import { inboxRow, personCredit } from '@/notifications/notifications-api.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import type { BillingArrival } from './billing-view';
import { WorkspaceBillingSection } from './WorkspaceBillingSection';

reduceMotionInThisFile();

const TRIAL_END = '2027-01-01T12:00:00.000Z';
const RUNNING_TRIAL = { status: 'active', endsAt: TRIAL_END } as const;
const TRIAL_PLAN = { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: RUNNING_TRIAL };
const DURING_TRIAL = new Date('2026-11-02T09:30:00.000Z');

interface BillingSeed {
  readonly plan?: NonNullable<SettingsApiWorkspaceSeed['plan']>;
  readonly billing?: SettingsApiWorkspaceSeed['billing'];
  readonly members?: number;
  readonly removedMembers?: number;
}

const DATES = { readOnlyAt: '2027-01-31T12:00:00.000Z' };
const UNPAID: BillingSeed = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
};

function acme(
  role: 'owner' | 'admin' | 'member' = 'owner',
  kind: 'team' | 'personal' = 'team',
  access?: SettingsApiWorkspaceSeed['access'],
): SettingsApiWorkspaceSeed {
  return {
    workspaceId: 'ws_acme',
    name: 'Acme',
    alias: 'acme',
    role,
    kind,
    plan: TRIAL_PLAN,
    ...(access === undefined ? {} : { access }),
  };
}

const USAGE_BRAIN_ID = '8b3e1f6a-2c4d-4e9b-a7f0-3d5c1b2e4f6a';

const SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: 'ws_acme',
};

function ownPrice(interval: 'month' | 'year', perSeat: boolean) {
  return {
    interval,
    unitAmount: interval === 'month' ? 1000 : 12000,
    currency: 'usd',
    perSeat,
  };
}

const CARD_ADDED = {
  plan: TRIAL_PLAN,
  billing: {
    status: 'trialing',
    cancelAt: null,
    price: ownPrice('month', true),
    nextCharge: { dueAt: TRIAL_END, amount: 3000, currency: 'usd' },
  },
  members: 3,
} satisfies BillingSeed;

const MAX_TRIAL = { id: PLAN_IDS.max, name: 'Max', trial: RUNNING_TRIAL };

const MAX_PAID = {
  plan: { id: PLAN_IDS.max, name: 'Max', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('month', false),
    nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 1000, currency: 'usd' },
  },
} satisfies BillingSeed;

const TEAM_PAID = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('month', true),
    nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 3000, currency: 'usd' },
  },
  members: 3,
} satisfies BillingSeed;

const TEAM_YEARLY = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('year', true),
    nextCharge: { dueAt: '2027-11-02T12:00:00.000Z', amount: 4000, currency: 'usd' },
  },
  members: 4,
  removedMembers: 3,
} satisfies BillingSeed;

const ON_CREATOR = {
  plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null },
  billing: null,
} satisfies BillingSeed;

const LEFT_EARLY = {
  plan: {
    id: PLAN_IDS.creator,
    name: 'Creator',
    trial: { status: 'ended_early', endsAt: TRIAL_END },
  },
  billing: null,
} satisfies BillingSeed;

const PAYMENT_FAILED = { status: 'past_due', cancelAt: null, nextCharge: null } as const;

function ending(at: string) {
  return { status: 'trialing', cancelAt: at, nextCharge: null } as const;
}

function trialRefusal(reason: 'trial_ended' | 'paid_subscription') {
  return { ...refusalData({ reason }), reasons: [reason] };
}

function paidBy(seed: BillingSeed): Pick<BillingSeed, 'plan' | 'billing'> {
  return { plan: seed.plan, billing: seed.billing };
}

const MAX_NOT_SOLD: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  withoutBilling(MAX_PLAN),
  TEAMS_PRO_PLAN,
];
const TEAMS_PRO_NOT_SOLD: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  MAX_PLAN,
  withoutBilling(TEAMS_PRO_PLAN),
];

function activeMembers(
  count: number,
  removed = 0,
): NonNullable<SettingsApiWorkspaceSeed['members']> {
  const active = Array.from({ length: count }, (_, index) => ({
    userId: index === 0 ? SETTINGS_API_ACCOUNT.id : `user_seat_${index}`,
    name: index === 0 ? SETTINGS_API_ACCOUNT.name : `Person ${index}`,
    email: index === 0 ? SETTINGS_API_ACCOUNT.email : `person${index}@acme.test`,
    role: index === 0 ? 'owner' : 'member',
    status: 'active',
    removedAt: null,
  }));
  const gone = Array.from({ length: removed }, (_, index) => ({
    userId: `user_gone_${index}`,
    name: `Former ${index}`,
    email: `former${index}@acme.test`,
    role: 'member',
    status: 'removed',
    removedAt: '2026-10-01T12:00:00.000Z',
  }));
  return [...active, ...gone];
}

const NEXT_BILL = 'Next billJanuary 1, 2027$30';
const OWNERS_ONLY = 'Only owners can manage billing.';
const SEATS_INFO = 'How seats are billed';
const STRIPE_CLOSED = "Couldn't open Stripe. Try again.";

function nextBill(text: string) {
  return (_: string, element: Element | null) => element?.textContent === text;
}

function Leaveable({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const [shown, setShown] = useState(true);
  if (!enabled) return children;
  return (
    <>
      {shown ? children : null}
      <Button onClick={() => setShown(false)}>Leave</Button>
    </>
  );
}

function mountBilling({
  role = 'owner',
  kind = 'team',
  billing,
  returned = null,
  storageRow = <span>Storage row</span>,
  access,
  assetUsage = 0,
  neighboringControl,
  plans,
  browserBillingUrl = null,
  leaveable = false,
}: {
  readonly role?: 'owner' | 'admin' | 'member';
  readonly kind?: 'team' | 'personal';
  readonly access?: SettingsApiWorkspaceSeed['access'];
  readonly billing?: BillingSeed;
  readonly returned?: BillingArrival | null;
  readonly storageRow?: ReactNode;
  readonly assetUsage?: number;
  readonly neighboringControl?: ReactNode;
  readonly plans?: SettingsSectionHarnessOptions['plans'];
  readonly browserBillingUrl?: string | null;
  readonly leaveable?: boolean;
} = {}) {
  const leave = vi.fn<(url: string) => void>();
  const clearReturn = vi.fn<() => void>();
  const h = mountSettingsSection(
    ({ host }) => (
      <Leaveable enabled={leaveable}>
        {neighboringControl}
        <WorkspaceBillingSection
          host={host}
          scope={SCOPE}
          returned={returned}
          clearReturn={clearReturn}
          browserBillingUrl={browserBillingUrl}
          leave={leave}
          storageRow={storageRow}
          membersLink={<a href="#members">Manage</a>}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Retry</Button>
            </div>
          )}
        />
      </Leaveable>
    ),
    {
      workspaces: [
        {
          ...acme(role, kind, access),
          ...(billing?.plan === undefined ? {} : { plan: billing.plan }),
          ...(billing?.billing === undefined ? {} : { billing: billing.billing }),
          members: activeMembers(billing?.members ?? 1, billing?.removedMembers),
          usageLimits: { assetStorage: 100 },
        },
      ],
      privateBrains: [
        {
          brainId: USAGE_BRAIN_ID,
          workspaceId: SCOPE.workspaceId,
          storedBytes: { files: assetUsage },
        },
      ],
      ...(plans === undefined ? {} : { plans }),
    },
  );
  return { ...h, leave, clearReturn };
}

function controlTimers() {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now: DURING_TRIAL,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function reads(h: { readonly fake: SettingsApiFake }) {
  return h.fake.requests.filter(
    (request) =>
      request.operation === 'workspaces.get' && request.params.includeUsage === undefined,
  ).length;
}

async function anotherRead(h: { readonly fake: SettingsApiFake }) {
  const before = reads(h);
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(500);
    expect(reads(h)).toBeGreaterThan(before);
  });
}

async function nextReadHeld(h: { readonly fake: SettingsApiFake }) {
  const held = h.fake.hold('workspaces.get', { phase: 'request' });
  await vi.advanceTimersByTimeAsync(2_000);
  await held.reached;
  return held;
}

function listedAcme(h: ReturnType<typeof mountBilling>) {
  return h.queries
    .getQueryData(workspaceListReadOptions(h.host, SCOPE).queryKey)
    ?.items.find((item) => item.id === SCOPE.workspaceId);
}

function calls(fake: SettingsApiFake, operation: Parameters<SettingsApiFake['hold']>[0]) {
  return fake.requests.filter((request) => request.operation === operation).length;
}

function checkoutBodies(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'workspaces.billing.openCheckout')
    .map((request) => request.body);
}

const TEAMS_PRO_MONTHLY_ONLY: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  MAX_PLAN,
  {
    ...TEAMS_PRO_PLAN,
    prices: TEAMS_PRO_PLAN.prices.filter(({ interval }) => interval === 'month'),
  },
];

function yearlyOnly(plan: OfferedPlan): OfferedPlan {
  return { ...plan, prices: plan.prices.filter(({ interval }) => interval === 'year') };
}

const SOLD_YEARLY_ONLY: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  yearlyOnly(MAX_PLAN),
  yearlyOnly(TEAMS_PRO_PLAN),
];

function withYearlyAmount(plan: OfferedPlan, unitAmount: number | null): OfferedPlan {
  return {
    ...plan,
    prices: plan.prices.map((price) =>
      price.interval === 'year' ? { ...price, unitAmount } : price,
    ),
  };
}

function toastTitles(): string[] {
  return shownNotices().map(({ title }) => title ?? '');
}

function passTime(ms: number) {
  return act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function openMinuteBefore(moment: number) {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['Date', 'setInterval', 'clearInterval'],
    now: new Date(moment - 60_000),
  });
}

function planCard() {
  return screen.findByTestId('billing-plan-card');
}

function planItem(where: HTMLElement, name: string): HTMLElement {
  const item = within(where).getByText(name).closest('li');
  if (item === null) throw new Error(`${name} is not in the list of plans`);
  return item;
}

async function openChangePlan(h: ReturnType<typeof mountBilling>) {
  await h.user.click(within(await planCard()).getByRole('button', { name: 'Change plan' }));
  const dialog = await screen.findByRole('dialog', { name: 'Change plan' });
  const creator = planItem(dialog, 'Creator');
  return {
    dialog,
    creator,
    switchToCreator: within(creator).getByRole('button', { name: 'Switch to Creator' }),
  };
}

async function seatExplanation(h: ReturnType<typeof mountBilling>) {
  await h.user.click(await screen.findByRole('button', { name: SEATS_INFO }));
  return screen.findByRole('dialog', { name: SEATS_INFO });
}

function rereadBilling(h: ReturnType<typeof mountBilling>) {
  return h.queries.refetchQueries({
    queryKey: settingsKeys(SCOPE.accountId).workspaceUsage(SCOPE.workspaceId),
  });
}

function refusedCheckout(reason: string): SettingsApiFailure {
  return { status: 409, data: { reason, retryable: false, reasons: [reason] } };
}

async function expectOnlyInTray(message: string) {
  await vi.waitFor(() => expect(toastTitles()).toEqual([message]));
  const tray = screen.getByRole('region', { name: 'Notifications' });
  expect(within(tray).getByRole('dialog')).toHaveAccessibleName(message);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: DURING_TRIAL });
  onTestFinished(() => {
    vi.useRealTimers();
  });
});

describe('a trial without a card', () => {
  test('an owner sees both prices, what follows the trial and that nothing is charged yet, and adds a card through Checkout', async () => {
    const h = mountBilling();

    const card = within(await planCard());
    expect(card.getByText('Trial')).toBeVisible();
    expect(
      card.getByText(
        'Free until January 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      ),
    ).toBeVisible();
    expect(card.getByText('Seats are free until January 1, 2027')).toBeVisible();
    const period = card.getByRole('radiogroup', { name: 'Billing period' });
    expect(period).toHaveAccessibleDescription('Nothing is charged until your trial ends.');
    const monthly = within(period).getByRole('radio', { name: 'Monthly' });
    expect(monthly).toBeChecked();
    expect(monthly).toHaveAccessibleDescription('$10 per seat a month');
    expect(within(period).getByRole('radio', { name: 'Yearly' })).toHaveAccessibleDescription(
      '$120 per seat a year',
    );
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Manage billing' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();

    const add = card.getByRole('button', { name: 'Continue with monthly' });
    await h.user.click(add);
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'month' }]);
    expect(add).toHaveAttribute('aria-disabled', 'true');
  });

  test('on the last trial day an owner can choose yearly billing, still charged only once the trial ends', async () => {
    vi.setSystemTime(Date.parse(TRIAL_END) - 24 * 60 * 60 * 1000);
    const h = mountBilling();

    const card = within(await planCard());
    await h.user.click(card.getByRole('radio', { name: 'Yearly' }));
    expect(card.getByText('Nothing is charged until your trial ends.')).toBeVisible();
    await h.user.click(await card.findByRole('button', { name: 'Continue with yearly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'year' }]);
  });

  test.each([
    { yearly: 10000, shown: '$100 per seat a year Save 17%' },
    { yearly: 11925, shown: '$119.25 per seat a year' },
    { yearly: 0, shown: '$0 per seat a year' },
    { yearly: 50, shown: '$0.50 per seat a year Save 99%' },
    { yearly: null, shown: 'Price unavailable' },
  ])('a yearly price of $yearly cents reads "$shown"', async ({ yearly, shown }) => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, withYearlyAmount(TEAMS_PRO_PLAN, yearly)] });

    expect(await screen.findByRole('radio', { name: 'Yearly' })).toHaveAccessibleDescription(shown);
    expect(screen.getByRole('radio', { name: 'Monthly' })).toHaveAccessibleDescription(
      '$10 per seat a month',
    );
  });

  test('a plan sold monthly only offers no choice of period', async () => {
    mountBilling({ plans: TEAMS_PRO_MONTHLY_ONLY });

    const card = within(await planCard());
    expect(card.getByText('$10 per seat a month after the trial')).toBeVisible();
    expect(card.queryByRole('radiogroup')).toBeNull();
    expect(card.getByRole('button', { name: 'Add a card' })).toBeVisible();
  });

  test.each([
    {
      who: 'a team on its trial',
      seed: {},
      button: 'Add a card',
      price: '$120 per seat a year after the trial',
      sentence:
        'Free until January 1, 2027. After that, the workspace is read-only until an owner subscribes.',
    },
    {
      who: 'a read-only team',
      seed: { billing: UNPAID, access: { state: 'read_only', ...DATES } },
      button: 'Add a card',
      price: '$120 per seat a year',
      sentence: 'No one can edit this workspace until an owner subscribes.',
    },
    {
      who: 'a personal workspace on its trial',
      seed: { kind: 'personal', billing: { plan: MAX_TRIAL } },
      button: 'Add a card',
      price: '$120 a year after the trial',
      sentence:
        'Free until January 1, 2027. After that, this workspace moves to Creator (free) unless you add a card.',
    },
    {
      who: 'a personal workspace on the free plan',
      seed: { kind: 'personal', billing: ON_CREATOR },
      button: 'Upgrade to Max',
      price: '$120 a year',
      sentence:
        'Acme is on Creator, the free plan, which allows 3 brains. Upgrade for unlimited brains and more storage.',
    },
  ] as const)(
    'the owner of $who whose plan is sold only by the year sees the yearly price and buys the year',
    async ({ seed, button, price, sentence }) => {
      const h = mountBilling({ ...seed, plans: SOLD_YEARLY_ONLY });

      const purchase = await screen.findByRole('button', { name: button });
      expect(document.body).toMatchTextContent(price);
      expect(document.body).toMatchTextContent(sentence);
      expect(screen.queryByText(/can't be bought on this deployment/)).toBeNull();
      expect(screen.queryByRole('radiogroup', { name: 'Billing period' })).toBeNull();
      await h.user.click(purchase);

      await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
      expect(checkoutBodies(h.fake)).toEqual([{ interval: 'year' }]);
    },
  );

  test.each([
    {
      who: 'who left the trial early',
      billing: LEFT_EARLY,
      compared: () => screen.findByRole('region', { name: 'Plans' }),
    },
    {
      who: 'who opens Change plan on the trial',
      billing: { plan: MAX_TRIAL },
      compared: async (h: ReturnType<typeof mountBilling>) => (await openChangePlan(h)).dialog,
    },
  ])(
    'a personal owner $who sees the yearly price when Max is sold only by the year',
    async ({ billing, compared }) => {
      const h = mountBilling({ kind: 'personal', billing, plans: SOLD_YEARLY_ONLY });

      expect(planItem(await compared(h), 'Max')).toMatchTextContent('$120 a year');
      expect(screen.queryByText('Price unavailable')).toBeNull();
    },
  );

  test('Checkout is offered when Stripe has a price without a fixed amount', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: MAX_TRIAL },
      plans: [
        CREATOR_PLAN,
        {
          ...MAX_PLAN,
          prices: [{ interval: 'month', unitAmount: null, currency: 'usd', perSeat: false }],
        },
        TEAMS_PRO_PLAN,
      ],
    });

    await h.user.click(await screen.findByRole('button', { name: 'Add a card' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test.each([
    {
      kind: 'team',
      plan: TRIAL_PLAN,
      plans: TEAMS_PRO_NOT_SOLD,
      notice: "Teams Pro can't be bought on this deployment yet.",
      after: 'Free until January 1, 2027. After that, the workspace is read-only.',
    },
    {
      kind: 'personal',
      plan: MAX_TRIAL,
      plans: MAX_NOT_SOLD,
      notice: "Max can't be bought on this deployment yet.",
      after: 'Free until January 1, 2027, then Creator (free).',
    },
  ] as const)(
    'a $kind plan that cannot be bought here says so and what follows the trial, asks for no card, and can still be left for a free plan if there is one',
    async ({ kind, plan, plans, notice, after }) => {
      const h = mountBilling({ kind, billing: { plan }, plans });

      const card = within(await planCard());
      expect(screen.getByText(notice)).toBeVisible();
      expect(card.getByText(after)).toBeVisible();
      expect(card.queryByRole('button', { name: /^(Add a card|Continue with)/ })).toBeNull();
      expect(card.queryByRole('button', { name: 'Change plan' }) !== null).toBe(
        kind === 'personal',
      );
      if (kind === 'team') return;
      const { dialog, switchToCreator } = await openChangePlan(h);
      expect(within(planItem(dialog, 'Max')).getByText('Price unavailable')).toBeVisible();
      expect(switchToCreator).toBeEnabled();
    },
  );
});

describe('a personal trial', () => {
  test('an owner is told the free plan follows and switches to it from Change plan, which stays open until the switch is done', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });

    const card = within(await planCard());
    expect(card.getByText(/^Free until January 1, 2027/)).toHaveTextContent(
      'Free until January 1, 2027. After that, this workspace moves to Creator (free) unless you add a card.',
    );
    const compare = card.getByRole('link', { name: 'Creator (free), compare plans' });
    expect(compare).toHaveAttribute('href', 'https://openknowledge.com/pricing');
    expect(compare).toHaveAccessibleDescription('Opens in a new tab');
    const { dialog, creator, switchToCreator } = await openChangePlan(h);
    expect(within(dialog).getByText('This workspace is on Max.')).toBeVisible();
    expect(within(planItem(dialog, 'Max')).getByText('Trial')).toBeVisible();
    expect(
      within(planItem(dialog, 'Max')).getByRole('button', { name: 'Current plan' }),
    ).toBeDisabled();
    expect(within(creator).getByText('Brains').closest('li')).toHaveTextContent('Brains3');
    expect(
      within(dialog).getByText(
        "Creator starts as soon as you switch. Existing brains stay accessible, but you can't create a new one once you reach 3 brains. You can go back to the Max trial until January 1, 2027, without a card.",
      ),
    ).toBeVisible();

    const switching = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    onTestFinished(switching.release);
    await h.user.click(switchToCreator);
    await switching.reached;
    await expect.element(switchToCreator).toHaveAttribute('aria-busy', 'true');
    expect(switchToCreator).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(
      card.getByRole('button', { name: 'Continue with monthly', hidden: true }),
    ).toBeDisabled();
    expect(card.getByRole('button', { name: 'Change plan', hidden: true })).toBeDisabled();
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Change plan' })).toBe(dialog);
    switching.release();

    const heading = await screen.findByRole('heading', { name: 'Creator' });
    await h.settled();
    await expect.element(heading).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'Change plan' })).toBeNull();
    expect(screen.getByText('Switched to Creator.')).toHaveAttribute('role', 'status');
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Back to Max trial' })).toBeEnabled();
  });

  test('a switch to Creator that fails keeps the dialog open and says so under Creator and in a toast, until it is opened again', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
    const { dialog, creator, switchToCreator } = await openChangePlan(h);
    const before = calls(h.fake, 'workspaces.list');
    h.fake.failNext('workspaces.trial.update', { status: 503 });
    await h.user.click(switchToCreator);

    const message = "Couldn't switch to Creator. Try again.";
    expect(await within(creator).findByRole('alert')).toHaveTextContent(message);
    await vi.waitFor(() => expect(toastTitles()).toContain(message));
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.list')).toBeGreaterThan(before));
    expect(screen.getByRole('dialog', { name: 'Change plan' })).toBe(dialog);
    expect(screen.getByRole('heading', { name: 'Max', hidden: true })).toBeTruthy();

    await h.user.keyboard('{Escape}');
    await expect.element(await screen.findByRole('button', { name: 'Change plan' })).toHaveFocus();
    const reopened = await openChangePlan(h);
    expect(within(reopened.dialog).queryByRole('alert')).toBeNull();
  });

  test.each([
    {
      what: 'the trial has already ended',
      now: { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null } },
      failure: { status: 409, data: trialRefusal('trial_ended') },
      message: 'The Max trial has ended, so this workspace is already on Creator.',
      planName: 'Creator',
    },
    {
      what: 'a paid plan has started',
      now: { ...paidBy(CARD_ADDED), plan: MAX_TRIAL },
      failure: { status: 409, data: trialRefusal('paid_subscription') },
      message: 'This workspace now has a paid plan.',
      planName: 'Max',
    },
    {
      what: 'the switch went through but its answer was lost',
      failure: { answer: 'none', applied: true },
      message: "Couldn't switch to Creator. Try again.",
      planName: 'Creator',
    },
  ] satisfies ReadonlyArray<{
    readonly what: string;
    readonly now?: Pick<BillingSeed, 'plan' | 'billing'>;
    readonly failure: SettingsApiFailure;
    readonly message: string;
    readonly planName: string;
  }>)(
    'when a switch to Creator fails and $what, the dialog gives way to the page as it now is and the failure stays in a toast',
    async ({ now, failure, message, planName }) => {
      const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
      const { dialog, switchToCreator } = await openChangePlan(h);
      if (now !== undefined) h.fake.setBilling('ws_acme', now);
      h.fake.failNext('workspaces.trial.update', failure);
      await h.user.click(switchToCreator);

      await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
      await expect.element(screen.getByRole('heading', { name: planName })).toHaveFocus();
      await vi.waitFor(() => expect(toastTitles()).toContain(message));
      expect(screen.queryByText('Switched to Creator.')).toBeNull();
    },
  );
});

describe('a trial left early', () => {
  test('an owner goes back to the Max trial from the Creator screen without a card', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });

    const max = planItem(await screen.findByRole('region', { name: 'Plans' }), 'Max');
    expect(max).toMatchTextContent('Free trial until January 1, 2027');
    expect(within(max).getByText('$0')).toBeVisible();
    expect(within(max).getByText('$10')).toBeVisible();
    expect(within(max).queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
    const back = within(max).getByRole('button', { name: 'Back to Max trial' });
    expect(back).toHaveAccessibleDescription('No card needed');
    const rejoining = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    onTestFinished(rejoining.release);
    await h.user.click(back);
    await rejoining.reached;
    await expect.element(back).toHaveAttribute('aria-busy', 'true');
    expect(back).toHaveFocus();
    rejoining.release();

    const heading = await screen.findByRole('heading', { name: 'Max' });
    await h.settled();
    await expect.element(heading).toHaveFocus();
    expect(screen.getByText('Back on the Max trial until January 1, 2027.')).toHaveAttribute(
      'role',
      'status',
    );
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Continue with monthly' })).toBeEnabled();
  });

  test('an owner who moves focus elsewhere while going back to the trial keeps it there', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: LEFT_EARLY,
      neighboringControl: <Button>Workspace settings</Button>,
    });
    const rejoining = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    onTestFinished(rejoining.release);
    await h.user.click(await screen.findByRole('button', { name: 'Back to Max trial' }));
    await rejoining.reached;
    const settings = screen.getByRole('button', { name: 'Workspace settings' });
    settings.focus();
    rejoining.release();

    expect(await screen.findByRole('heading', { name: 'Max' })).toBeVisible();
    await h.settled();
    expect(settings).toHaveFocus();
  });

  test('going back to the trial that fails says so at the button and reads billing again', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const before = calls(h.fake, 'workspaces.list');
    h.fake.failNext('workspaces.trial.update', { status: 503 });
    await h.user.click(back);

    const failure = await screen.findByRole('alert');
    expect(failure).toHaveTextContent("Couldn't go back to the Max trial. Try again.");
    expect(failure.closest('li')).toBe(back.closest('li'));
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.list')).toBeGreaterThan(before));
    await h.settled();
    expect(back).toBeInTheDocument();
    expect(back).not.toHaveAttribute('aria-busy');
    expect(back).toHaveFocus();
    expect(screen.queryByText(/Back on the Max trial/)).toBeNull();
  });

  test('going back to a trial that has ended says so beside the upgrade, moves focus to the plan, and a later Checkout failure replaces the message', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    h.fake.setBilling('ws_acme', { plan: { ...LEFT_EARLY.plan, trial: null } });
    h.fake.failNext('workspaces.trial.update', { status: 409, data: trialRefusal('trial_ended') });
    await h.user.click(back);

    const upgrade = await screen.findByRole('button', { name: 'Upgrade to Max' });
    expect(back).not.toBeInTheDocument();
    const failure = screen.getByRole('alert');
    expect(failure).toHaveTextContent('The Max trial has ended.');
    expect(failure.closest('li')).toBe(upgrade.closest('li'));
    await expect.element(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();

    h.fake.failNext('workspaces.billing.openCheckout', { status: 503 });
    await h.user.click(upgrade);
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(STRIPE_CLOSED));
  });

  test('where Max cannot be bought the trial is still offered back, and one that has ended says why on the Max card', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY, plans: MAX_NOT_SOLD });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const max = back.closest('li') as HTMLElement;
    h.fake.setBilling('ws_acme', { plan: { ...LEFT_EARLY.plan, trial: null } });
    h.fake.failNext('workspaces.trial.update', { status: 409, data: trialRefusal('trial_ended') });
    await h.user.click(back);

    await vi.waitFor(() => expect(back).not.toBeInTheDocument());
    expect(within(max).getByRole('alert')).toHaveTextContent('The Max trial has ended.');
    expect(screen.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
  });

  test('a refusal that arrives once a paid plan has replaced the plans is told in the tray', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const operation = 'workspaces.trial.update';
    const reply = h.fake.hold(operation, { phase: 'answer' });
    onTestFinished(reply.release);
    h.fake.failNext(operation, { status: 409, data: trialRefusal('paid_subscription') });
    await h.user.click(back);
    await reply.reached;
    h.fake.setBilling('ws_acme', MAX_PAID);
    await rereadBilling(h);
    await vi.waitFor(() => expect(back).not.toBeInTheDocument());
    reply.release();
    await h.settled();
    await expectOnlyInTray('This workspace now has a paid plan.');
  });

  test('a team whose own free plan is retired and cannot be read shows Billing as unavailable, and once Retry reads it goes back to its trial', async () => {
    const teamsFree = {
      ...CREATOR_PLAN,
      id: 'plan_00000000000000000teamsfr33',
      name: 'Teams Free',
      workspaceKind: 'team' as const,
      offered: false,
    };
    const h = mountBilling({
      plans: [CREATOR_PLAN, MAX_PLAN, teamsFree, TEAMS_PRO_PLAN],
      billing: {
        plan: {
          id: teamsFree.id,
          name: teamsFree.name,
          basePlanId: teamsFree.id,
          trial: { status: 'ended_early', endsAt: TRIAL_END },
        },
        billing: null,
      },
    });
    const restore = h.fake.failEvery('plans.get', { status: 404 });
    onTestFinished(restore);
    const alert = await screen.findByRole('alert');
    expect(alert).toMatchTextContent('unavailable');
    restore();
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));

    await h.user.click(await screen.findByRole('button', { name: 'Back to Teams Pro trial' }));
    expect(
      await screen.findByText('Back on the Teams Pro trial until January 1, 2027.'),
    ).toBeInTheDocument();
  });
});

describe('a page that stays open while the trial ends', () => {
  test('a subscribed owner loses the switch to annual two days before the end, and the free seats once it has passed', async () => {
    openMinuteBefore(Date.parse(TRIAL_END) - 48 * 60 * 60 * 1000);
    mountBilling({ billing: CARD_ADDED });
    const card = within(await planCard());
    const free = 'Seats are free until January 1, 2027';
    expect(card.getByText(free)).toBeVisible();
    const annual = card.getByRole('button', { name: 'Switch to annual' });
    annual.focus();
    await passTime(120_000);
    await vi.waitFor(() => expect(annual).not.toBeInTheDocument());
    expect(card.getByRole('button', { name: 'Manage billing' })).toBeVisible();
    expect(card.getByRole('heading', { name: 'Teams Pro' })).toHaveFocus();
    expect(card.getByText(free)).toBeVisible();

    vi.setSystemTime(Date.parse(TRIAL_END) + 1);
    await passTime(60_000);
    expect(card.queryByText(free)).toBeNull();
    expect(card.getByText('Seats in use')).toBeVisible();
  });

  test('a personal owner lands on Creator and can upgrade to Max', async () => {
    openMinuteBefore(Date.parse(TRIAL_END));
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
    (await screen.findByRole('button', { name: 'Continue with monthly' })).focus();
    await passTime(120_000);

    const plans = await screen.findByRole('region', { name: 'Plans' });
    expect(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();
    expect(
      within(planItem(plans, 'Creator')).getByRole('button', { name: 'Current plan' }),
    ).toBeVisible();
    await h.user.click(within(plans).getByRole('button', { name: 'Upgrade to Max' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('a trial left early can no longer be resumed', async () => {
    openMinuteBefore(Date.parse(TRIAL_END));
    mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    back.focus();
    await passTime(120_000);

    expect(back).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upgrade to Max' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();
  });

  test.each([
    { role: 'link', name: 'Continue with monthly', billing: { plan: MAX_TRIAL } },
    { role: 'radio', name: 'Monthly', billing: { plan: MAX_TRIAL } },
    { role: 'radio', name: 'Yearly', billing: { plan: MAX_TRIAL } },
    { role: 'link', name: 'Creator (free), compare plans', billing: { plan: MAX_TRIAL } },
    { role: 'link', name: 'Change plan', billing: { plan: MAX_TRIAL } },
    { role: 'button', name: 'Change plan', billing: { plan: MAX_TRIAL } },
    { role: 'link', name: 'Back to Max trial', billing: LEFT_EARLY },
  ])('focus moves to Creator when the $name $role goes', async ({ role, name, billing }) => {
    openMinuteBefore(Date.parse(TRIAL_END));
    mountBilling({
      kind: 'personal',
      billing,
      browserBillingUrl: role === 'link' ? 'https://app.example.test/billing' : null,
    });
    const action = await screen.findByRole(role, { name });
    action.focus();
    expect(action).toHaveFocus();
    await passTime(120_000);

    expect(action).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();
  });
});

describe('a page that stays open while the plan changes elsewhere', () => {
  const UPGRADED = {
    why: 'the upgrade was paid',
    kind: 'personal',
    before: ON_CREATOR,
    after: MAX_PAID,
    plan: 'Max',
  } as const;
  const SETTLED = {
    why: 'the failed payment was settled',
    kind: 'team',
    before: { ...TEAM_PAID, billing: PAYMENT_FAILED },
    after: paidBy(TEAM_PAID),
    plan: 'Teams Pro',
  } as const;
  const CANCELLED = {
    why: 'the plan was cancelled',
    kind: 'team',
    before: TEAM_PAID,
    after: { billing: ending(TRIAL_END) },
    plan: 'Teams Pro',
  } as const;
  test.each([
    { role: 'radio', name: 'Yearly', ...UPGRADED },
    { role: 'button', name: 'Upgrade to Max', ...UPGRADED },
    { role: 'link', name: 'Upgrade to Max', ...UPGRADED },
    { role: 'button', name: 'Update card', ...SETTLED },
    { role: 'link', name: 'Update card', ...SETTLED },
    { role: 'button', name: 'Cancel plan', ...CANCELLED },
  ])(
    'focus moves to the plan when the $name $role goes because $why',
    async ({ role, name, kind, before, after, plan }) => {
      const h = mountBilling({
        kind,
        billing: before,
        browserBillingUrl: role === 'link' ? 'https://app.example.test/billing' : null,
      });
      const control = await screen.findByRole(role, { name });
      control.focus();
      expect(control).toHaveFocus();
      h.fake.setBilling('ws_acme', after);
      await rereadBilling(h);

      await vi.waitFor(() => expect(control).not.toBeInTheDocument());
      expect(screen.getByRole('heading', { name: plan })).toHaveFocus();
    },
  );

  test('focus moves to the plan when it is cancelled while the cancel confirmation is open', async () => {
    const h = mountBilling({ billing: TEAM_PAID });
    await h.user.click(await screen.findByRole('button', { name: 'Cancel plan' }));
    const confirm = await screen.findByRole('alertdialog');
    await vi.waitFor(() => expect(confirm).toContainElement(document.activeElement as HTMLElement));

    h.fake.setBilling('ws_acme', CANCELLED.after);
    await rereadBilling(h);

    await vi.waitFor(() => expect(confirm).not.toBeInTheDocument());
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Teams Pro' })).toHaveFocus(),
    );
  });

  test('focus moves to the plan when Talk to sales goes because the plan is no longer sold', async () => {
    const h = mountBilling({ assetUsage: 95, billing: TEAM_PAID });
    const link = await screen.findByRole('link', { name: 'Talk to sales' });
    link.focus();
    expect(link).toHaveFocus();

    h.fake.plans = [...TEAMS_PRO_NOT_SOLD];
    await act(() => h.queries.invalidateQueries());

    await vi.waitFor(() => expect(link).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Teams Pro' })).toHaveFocus();
  });
});

describe('without a subscription', () => {
  test('a team that is not paying is read-only, never on a free plan, and adds a card to edit again', async () => {
    const h = mountBilling({ billing: UNPAID, access: { state: 'read_only', ...DATES } });

    const element = await planCard();
    const card = within(element);
    expect(card.getByRole('heading', { name: 'Teams Pro' })).toBeVisible();
    expect(card.getByText('Read-only')).toBeVisible();
    expect(
      card.getByText('No one can edit this workspace until an owner subscribes.'),
    ).toBeVisible();
    expect(element).not.toMatchTextContent(/Nothing is charged|free plan/);
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    await h.user.click(card.getByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('a team whose trial passed before its access was read again shows no subscription and lets an owner add a card', async () => {
    vi.setSystemTime(new Date(Date.parse(TRIAL_END) + 60_000));
    mountBilling();

    const element = await planCard();
    const card = within(element);
    expect(card.getByRole('heading', { name: 'Teams Pro' })).toBeVisible();
    expect(card.getByText('No subscription')).toBeVisible();
    expect(card.getByRole('button', { name: 'Continue with monthly' })).toBeVisible();
    expect(element).not.toMatchTextContent(/Nothing is charged|free plan/);
  });

  test('a personal owner on the free plan compares both plans, chooses yearly Max and upgrades through Checkout', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null }, billing: null },
    });

    const plans = await screen.findByRole('region', { name: 'Plans' });
    const creator = planItem(plans, 'Creator');
    const max = planItem(plans, 'Max');
    const limit = (plan: HTMLElement, name: string) =>
      within(plan).getByText(name).closest('li')?.textContent;
    expect(within(creator).getByRole('button', { name: 'Current plan' })).toBeVisible();
    expect(within(creator).getByText('Free')).toBeVisible();
    expect(limit(creator, 'Brains')).toBe('Brains3');
    expect(limit(max, 'Brains')).toBe('BrainsUnlimited');
    expect(limit(max, 'Documents')).toBe('Documents10 GB');
    expect(limit(max, 'Assets')).toBe('Assets50 GB');
    expect(within(max).getByText('a month', { exact: false })).toHaveTextContent('$10 a month');
    const period = within(within(max).getByRole('radiogroup', { name: 'Billing period' }));
    await h.user.click(period.getByRole('radio', { name: 'Yearly' }));
    expect(await within(max).findByText('a year', { exact: false })).toHaveTextContent(
      '$120 a year',
    );
    await h.user.click(within(max).getByRole('button', { name: 'Upgrade to Max' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'year' }]);
  });

  test('a personal workspace whose own free plan is Max shows Max, with nothing to upgrade to', async () => {
    mountBilling({
      kind: 'personal',
      billing: {
        plan: { id: PLAN_IDS.max, name: 'Max', basePlanId: PLAN_IDS.max, trial: null },
        billing: null,
      },
    });

    expect(await screen.findByRole('heading', { name: 'Max' })).toBeVisible();
    expect(screen.queryByText('Creator')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
  });
});

function ArrivingNotices() {
  useNotificationArrivals({
    accountId: SCOPE.accountId,
    workspaceId: SCOPE.workspaceId,
    openBrain: null,
    onArrival: () => {},
  });
  return null;
}

describe('a subscription', () => {
  test('an open page counts the seat and the next bill of a person whose joining is announced', async () => {
    const h = mountBilling({ billing: TEAM_PAID, neighboringControl: <ArrivingNotices /> });
    const card = within(await planCard());
    const seats = () => card.getByRole('link', { name: 'Manage' }).parentElement;
    expect(await card.findByText(nextBill('Next billFebruary 1, 2027$30'))).toBeVisible();
    expect(seats()).toMatchTextContent('3Manage');
    const queryKey = notificationKeys(SCOPE.accountId).arrivals;
    await vi.waitFor(() => expect(h.queries.getQueryState(queryKey)?.status).toBe('success'));

    h.fake.members.set(SCOPE.workspaceId, [...activeMembers(4)]);
    h.fake.setBilling(SCOPE.workspaceId, {
      billing: {
        ...TEAM_PAID.billing,
        nextCharge: { ...TEAM_PAID.billing.nextCharge, amount: 4000 },
      },
    });
    h.notifications.items = inboxRow({
      eventName: 'membership_joined',
      subject: { kind: 'member', id: 'user_seat_3' },
      actors: [personCredit({ userId: 'user_seat_3', name: 'Person 3' })],
      unreadCount: 1,
      workspaceId: SCOPE.workspaceId,
      brainId: null,
    });
    const readAt = h.queries.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
    await vi.waitUntil(() => Date.now() > readAt);
    await h.queries.refetchQueries({ queryKey });

    expect(await card.findByText(nextBill('Next billFebruary 1, 2027$40'))).toBeVisible();
    await vi.waitFor(() => expect(seats()).toMatchTextContent('4Manage'));
  });

  test('an open page follows the seats and the next bill of a team when nothing is announced', async () => {
    controlTimers();
    const h = mountBilling({ billing: TEAM_PAID });
    const card = within(await planCard());
    expect(await card.findByText(nextBill('Next billFebruary 1, 2027$30'))).toBeVisible();
    h.fake.members.set(SCOPE.workspaceId, [...activeMembers(4)]);
    h.fake.setBilling(SCOPE.workspaceId, {
      billing: {
        ...TEAM_PAID.billing,
        nextCharge: { ...TEAM_PAID.billing.nextCharge, amount: 4000 },
      },
    });

    await passTime(AUTHORIZED_LIST_FRESH_MS);

    expect(await card.findByText(nextBill('Next billFebruary 1, 2027$40'))).toBeVisible();
    const seats = card.getByRole('link', { name: 'Manage' }).parentElement;
    await vi.waitFor(() => expect(seats).toMatchTextContent('4Manage'));
  });

  test.each<[string, Parameters<typeof mountBilling>[0]]>([
    ['for somebody without a team', { kind: 'personal', billing: MAX_PAID }],
    [
      'while it tells how a checkout ended',
      { billing: UNPAID, returned: { kind: 'checkout-cancelled', pricedSeats: 1 } },
    ],
  ])('an open page reads nothing again each minute %s', async (_when, seed) => {
    controlTimers();
    const h = mountBilling(seed);
    await planCard();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    const before = h.fake.requests.length;

    await passTime(AUTHORIZED_LIST_FRESH_MS);
    await passTime(AUTHORIZED_LIST_FRESH_MS);

    expect(h.fake.requests.slice(before)).toEqual([]);
  });

  test('a team owner who added a card sees the next bill without trial wording, can think again about cancelling, and cancels in the portal', async () => {
    const h = mountBilling({ billing: CARD_ADDED });

    const element = await planCard();
    const card = within(element);
    expect(await card.findByText(nextBill(NEXT_BILL))).toBeVisible();
    expect(screen.queryByText('Next bill is unavailable.')).toBeNull();
    expect(card.getByText('Active')).toBeVisible();
    expect(card.getByText('$10 per seat a month')).toBeVisible();
    expect(element).not.toMatchTextContent(/trial/i);
    expect(card.queryByRole('button', { name: 'Change plan' })).toBeNull();
    expect(card.getByRole('button', { name: 'Manage billing' })).toBeVisible();

    const zone = within(screen.getByRole('region', { name: 'Subscription' }));
    expect(zone.getByText('Cancel Teams Pro')).toBeVisible();
    expect(zone.getByText('Stays active until January 1, 2027')).toBeVisible();
    const cancelPlan = zone.getByRole('button', { name: 'Cancel plan' });
    await h.user.click(cancelPlan);
    const confirm = within(
      await screen.findByRole('alertdialog', {
        name: 'Cancel Teams Pro?',
        description:
          "Nothing changes today, and you can keep Teams Pro until it ends. You'll finish in Stripe.",
      }),
    );
    expect(confirm.getByRole('listitem')).toHaveTextContent(
      'January 1, 2027Teams Pro ends and the workspace becomes read-only unless an owner subscribes.',
    );
    await h.user.click(confirm.getByRole('button', { name: 'Keep Teams Pro' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() => expect(cancelPlan).toHaveFocus());
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(0);

    await h.user.click(cancelPlan);
    await h.user.click(await screen.findByRole('button', { name: 'Cancel in Stripe' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(1);
  });

  test('an owner paying yearly who moves to monthly at renewal sees the yearly price, the monthly bill and how seats are billed', async () => {
    const h = mountBilling({ billing: TEAM_YEARLY });

    const element = await planCard();
    const card = within(element);
    expect(card.getByText('Active')).toBeVisible();
    expect(card.getByText('$120 per seat a year')).toBeVisible();
    expect(await card.findByText(nextBill('Next billNovember 2, 2027$40'))).toBeVisible();
    expect(card.getByText('4')).toBeVisible();
    expect(card.queryByRole('radiogroup')).toBeNull();
    expect(card.queryByRole('button', { name: 'Switch to annual' })).toBeNull();
    const seats = await seatExplanation(h);
    expect(seats).toMatchTextContent('charged when they join for the rest of the billing period');
    expect(seats).toMatchTextContent('At each renewal, every seat is billed');
    expect(seats).not.toMatchTextContent(/month|After the trial/);
  });

  test('an owner whose yearly subscription is in its trial sees the first bill at the trial end and how seats are billed after it', async () => {
    const h = mountBilling({
      billing: {
        ...CARD_ADDED,
        billing: {
          ...CARD_ADDED.billing,
          price: ownPrice('year', true),
          nextCharge: { dueAt: TRIAL_END, amount: 36000, currency: 'usd' },
        },
      },
    });

    const card = within(await planCard());
    expect(card.getByText('$120 per seat a year')).toBeVisible();
    expect(await card.findByText(nextBill('Next billJanuary 1, 2027$360'))).toBeVisible();
    const seats = await seatExplanation(h);
    expect(seats).toMatchTextContent('After the trial, each added seat is charged');
    expect(seats).toMatchTextContent("if that payment fails, they aren't added");
  });

  test.each([
    {
      who: 'a team with a card at 89%',
      billing: CARD_ADDED,
      usage: 89,
      limits: false,
      sales: false,
    },
    { who: 'a team with a card at 90%', billing: CARD_ADDED, usage: 90, limits: true, sales: true },
    {
      who: 'a team with a card over its limit',
      billing: CARD_ADDED,
      usage: 101,
      limits: true,
      sales: true,
    },
    { who: 'a team without a card', billing: undefined, usage: 95, limits: false, sales: false },
    { who: 'a personal owner of Max', billing: MAX_PAID, usage: 95, limits: true, sales: false },
  ])(
    'plan limits show and sales can be asked near the storage limit and over it: $who',
    async ({ billing, usage, limits, sales }) => {
      mountBilling({
        kind: billing === MAX_PAID ? 'personal' : 'team',
        billing,
        assetUsage: usage,
        storageRow: <span>Assets {usage} B of 100 B</span>,
      });

      await planCard();
      const region = screen.queryByRole('region', { name: 'Plan limits' });
      expect(region !== null).toBe(limits);
      if (region !== null) {
        expect(within(region).getByText('Unlimited')).toBeVisible();
        expect(within(region).getByText(`Assets ${usage} B of 100 B`)).toBeVisible();
      }
      const salesLink = screen.queryByRole('link', { name: 'Talk to sales' });
      expect(salesLink?.getAttribute('href')?.startsWith('mailto:') ?? false).toBe(sales);
    },
  );

  test.each([
    {
      kind: 'team',
      billing: {
        ...TEAM_PAID,
        billing: {
          status: 'active',
          cancelAt: '2027-03-01T00:00:00.000Z',
          nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 3000, currency: 'usd' },
        },
      },
      ends: 'Ends on March 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      bill: 'Next billFebruary 1, 2027$30',
      keep: 'Keep Teams Pro',
    },
    {
      kind: 'personal',
      billing: { plan: MAX_TRIAL, billing: ending(TRIAL_END) },
      ends: 'Max ends on January 1, 2027. After that, this workspace moves to Creator, the free plan, which allows 3 brains. Nothing is deleted.',
      bill: null,
      keep: 'Keep Max',
    },
  ] as const)(
    'a $kind owner whose plan ends is told what follows and any bill before it, and keeps the plan in the portal',
    async ({ kind, billing, ends, bill, keep }) => {
      const h = mountBilling({ kind, billing });

      const card = within(await planCard());
      expect(card.getByText('Ending')).toBeVisible();
      expect(card.getByText(ends)).toBeVisible();
      if (bill === null) expect(card.queryByText('Next bill')).toBeNull();
      else expect(card.getByText(nextBill(bill))).toBeVisible();
      for (const name of ['Change plan', 'Cancel plan', 'Switch to annual'])
        expect(screen.queryByRole('button', { name })).toBeNull();
      await h.user.click(card.getByRole('button', { name: keep }));

      await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    },
  );

  test.each([
    {
      kind: 'team',
      billing: { ...TEAM_PAID, billing: PAYMENT_FAILED },
      told: 'Stripe will retry the card. Update it to keep Teams Pro. If every retry fails, the subscription ends and the workspace becomes read-only unless an owner subscribes.',
      manage: 'Manage billing',
    },
    {
      kind: 'personal',
      billing: { ...MAX_PAID, billing: PAYMENT_FAILED },
      told: 'Stripe will retry the card. If every retry fails, this workspace moves to Creator, the free plan. Nothing is deleted.',
      manage: 'Manage billing',
    },
    {
      kind: 'team',
      billing: {
        ...TEAM_PAID,
        billing: { ...PAYMENT_FAILED, cancelAt: '2027-02-01T12:00:00.000Z' },
      },
      told: 'Ends on February 1, 2027. After that, the workspace is read-only until an owner subscribes. Updating the card pays what is owed but does not keep Teams Pro after that date.',
      manage: 'Keep Teams Pro',
    },
  ] as const)(
    'a $kind owner whose payment failed is told what happens next, can $manage, and keeps the keyboard on Update card while Stripe opens',
    async ({ kind, billing, told, manage }) => {
      const h = mountBilling({ kind, billing });

      expect(await screen.findByText("Your last payment didn't go through.")).toBeVisible();
      expect(screen.getByText(told)).toBeVisible();
      for (const name of ['Change plan', 'Cancel plan', 'Switch to annual'])
        expect(screen.queryByRole('button', { name })).toBeNull();
      expect(within(await planCard()).getByRole('button', { name: manage })).toBeVisible();
      const update = screen.getByRole('button', { name: 'Update card' });
      const opening = h.fake.hold('workspaces.billing.openPortal', { phase: 'request' });
      onTestFinished(opening.release);
      await h.user.click(update);
      await opening.reached;
      expect(update).toHaveFocus();
      opening.release();

      await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    },
  );

  test.each([
    { when: 'after its trial', seed: TEAM_PAID },
    { when: 'during its trial', seed: CARD_ADDED },
  ])(
    'an owner whose subscription lacks its next bill $when is told where to see it, with no date guessed from the trial',
    async ({ seed }) => {
      mountBilling({ billing: { ...seed, billing: { ...seed.billing, nextCharge: null } } });

      const card = await planCard();
      expect(screen.getByText('Next bill is unavailable.')).toBeVisible();
      expect(
        screen.getByText(
          'Your plan is shown without its next bill. Manage billing shows it in Stripe.',
        ),
      ).toBeVisible();
      expect(card).not.toMatchTextContent('Next bill');
    },
  );

  test('a personal owner with a card sees the price they pay in Change plan and switches to Creator in the portal', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: {
        plan: MAX_TRIAL,
        billing: {
          ...CARD_ADDED.billing,
          price: ownPrice('year', false),
          nextCharge: { dueAt: TRIAL_END, amount: 12000, currency: 'usd' },
        },
      },
    });

    expect(within(await planCard()).getByText('$120 a year')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    const { dialog, switchToCreator } = await openChangePlan(h);
    await expect.element(dialog).toHaveFocus();
    const max = planItem(dialog, 'Max');
    expect(max).toMatchTextContent('$120 a year');
    expect(max).toMatchTextContent('BrainsUnlimited');
    expect(within(max).getByRole('button', { name: 'Current plan' })).toBeDisabled();
    expect(
      within(dialog).getByText(
        "If you switch, you won't be charged. Max stays until January 1, 2027, then this workspace moves to Creator. You'll finish the change in Stripe.",
      ),
    ).toBeVisible();
    await h.user.click(switchToCreator);

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(1);
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(0);
  });

  test('an owner paying monthly opens the Stripe page that confirms the switch to annual, or is told why it cannot', async () => {
    const h = mountBilling({ billing: TEAM_PAID });
    const card = within(await planCard());
    expect(card.getByText('$10 per seat a month')).toBeVisible();
    const annual = card.getByRole('button', { name: 'Switch to annual' });

    for (const { refusal, message } of [
      {
        refusal: refusalData({ reason: 'not_switchable' }),
        message: "This subscription can't switch to annual billing right now.",
      },
      {
        refusal: refusalData({ reason: 'switch_after_trial', retryAt: '2027-02-01T00:00:00.000Z' }),
        message: 'You can switch to annual billing when your trial ends.',
      },
    ]) {
      h.fake.failNext('workspaces.billing.openPortal', {
        status: 409,
        data: { ...refusal, reasons: [refusal.reason] },
      });
      await h.user.click(annual);
      await vi.waitFor(() => expect(card.getByRole('alert')).toHaveTextContent(message));
      expect(annual.parentElement).toContainElement(card.getByRole('alert'));
    }
    expect(h.leave).not.toHaveBeenCalled();

    await h.user.click(annual);
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(card.queryByRole('alert')).toBeNull();
    expect(
      h.fake.requests
        .filter(({ operation }) => operation === 'workspaces.billing.openPortal')
        .map(({ body }) => body),
    ).toEqual([{ switchTo: 'year' }, { switchTo: 'year' }, { switchTo: 'year' }]);
  });

  test('an owner of a plan sold monthly only is not offered the switch to annual', async () => {
    mountBilling({ billing: TEAM_PAID, plans: TEAMS_PRO_MONTHLY_ONLY });

    const card = within(await planCard());
    expect(card.getByText('$10 per seat a month')).toBeVisible();
    expect(card.queryByRole('button', { name: 'Switch to annual' })).toBeNull();
  });
});

describe('a Stripe page that cannot be opened', () => {
  test('is told once, where it was asked for: on the card, and then in Change plan beside Switch to Creator', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });
    const card = within(await planCard());
    h.fake.failNext('workspaces.billing.openPortal', { status: 503 });
    await h.user.click(card.getByRole('button', { name: 'Manage billing' }));
    expect(await card.findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);

    const { dialog, creator, switchToCreator } = await openChangePlan(h);
    expect(
      within(dialog).getByText(
        "If you switch, Max stays until February 1, 2027, then this workspace moves to Creator. You'll finish the change in Stripe.",
      ),
    ).toBeVisible();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    h.fake.failNext('workspaces.billing.openPortal', { status: 503 });
    await h.user.click(switchToCreator);

    expect(await within(creator).findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(2);
    expect(dialog).toBeInTheDocument();
    expect(card.queryByRole('alert', { hidden: true })).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('is told at once with no connection, and the page stays put once it is back', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });
    const card = within(await planCard());
    act(() => onlineManager.setOnline(false));
    h.fake.failNext('workspaces.billing.openPortal', { answer: 'none', applied: false });
    await h.user.click(card.getByRole('button', { name: 'Manage billing' }));

    expect(await card.findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);
    act(() => onlineManager.setOnline(true));
    await h.settled();
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('is told by a notice once Change plan has been closed', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });
    const { dialog, switchToCreator } = await openChangePlan(h);
    const operation = 'workspaces.billing.openPortal';
    const reply = h.fake.hold(operation, { phase: 'answer' });
    onTestFinished(reply.release);
    h.fake.failNext(operation, { status: 503 });
    await h.user.click(switchToCreator);
    await reply.reached;
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    reply.release();
    await h.settled();
    await expectOnlyInTray(STRIPE_CLOSED);
  });

  test('is told in the cancel confirmation, with one notice for each try, although the answer is the same', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const operation = 'workspaces.billing.openPortal';
    h.fake.failNext(operation, { status: 503 });
    const card = within(await planCard());
    await h.user.click(card.getByRole('button', { name: 'Manage billing' }));
    expect(await card.findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);

    await h.user.click(screen.getByRole('button', { name: 'Cancel plan' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog);
    expect(confirm.queryByRole('alert')).toBeNull();
    const notices = recordNoticeAttachments();
    for (const tries of [1, 2]) {
      const reply = h.fake.hold(operation, { phase: 'answer' });
      onTestFinished(reply.release);
      h.fake.failNext(operation, { status: 503 });
      await h.user.click(confirm.getByRole('button', { name: 'Cancel in Stripe' }));
      await reply.reached;
      await confirm.findByRole('button', { name: 'Opening Stripe' });
      expect(confirm.queryByRole('alert')).toBeNull();
      reply.release();
      expect(await confirm.findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);
      await h.settled();
      await expect.poll(notices).toEqual(Array.from({ length: tries }, () => STRIPE_CLOSED));
    }
    expect(dialog).toBeInTheDocument();
    expect(card.queryByRole('alert', { hidden: true })).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
  });

  test.each(['before', 'after'] as const)(
    'gets one notice when the plan turns out to be ending %s the refusal',
    async (refresh) => {
      const h = mountBilling({ billing: CARD_ADDED });
      await h.user.click(await screen.findByRole('button', { name: 'Cancel plan' }));
      const dialog = await screen.findByRole('alertdialog');
      const operation = 'workspaces.billing.openPortal';
      const notices = recordNoticeAttachments();
      const reply = h.fake.hold(operation, { phase: 'answer' });
      onTestFinished(reply.release);
      h.fake.failNext(operation, { status: 503 });
      await h.user.click(within(dialog).getByRole('button', { name: 'Cancel in Stripe' }));
      await reply.reached;
      if (refresh === 'after') {
        reply.release();
        expect(await within(dialog).findByRole('alert')).toHaveTextContent(STRIPE_CLOSED);
        await h.settled();
        await expect.poll(notices).toEqual([STRIPE_CLOSED]);
      }

      h.fake.setBilling('ws_acme', { billing: ending(TRIAL_END) });
      await rereadBilling(h);
      await within(await planCard()).findByText('Ending');
      expect(dialog).not.toBeInTheDocument();
      if (refresh === 'before') reply.release();
      await h.settled();

      await expect.poll(notices).toEqual([STRIPE_CLOSED]);
      const tray = screen.getByRole('region', { name: 'Notifications' });
      expect(within(tray).getByRole('dialog')).toHaveAccessibleName(
        refresh === 'before' ? STRIPE_CLOSED : 'There was a problem',
      );
    },
  );

  test.each<[string, SettingsApiFailure]>([
    ['loses its connection', { answer: 'none', applied: false }],
    ['fails on the server', { status: 500 }],
  ])('leaves the cancel confirmation open when a refresh of Billing %s', async (_why, failure) => {
    const h = mountBilling({ billing: TEAM_PAID });
    retryReadsAtOnce(h.queries);
    await h.user.click(await screen.findByRole('button', { name: 'Cancel plan' }));
    const dialog = await screen.findByRole('alertdialog');
    const restore = h.fake.failEvery('workspaces.get', failure);
    onTestFinished(restore);
    await rereadBilling(h);
    await h.settled();
    restore();

    expect(dialog).toBeVisible();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel in Stripe' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test('takes the cancel confirmation away when a refresh of Billing is refused', async () => {
    const h = mountBilling({ billing: TEAM_PAID });
    await h.user.click(await screen.findByRole('button', { name: 'Cancel plan' }));
    const dialog = await screen.findByRole('alertdialog');
    h.fake.failNext('workspaces.get', { status: 404 });
    await rereadBilling(h);

    expect(await screen.findByRole('alert')).toMatchTextContent('unavailable');
    expect(dialog).not.toBeInTheDocument();
  });

  test('says at Manage billing that only owners can, or that a card comes first, and lets the owner try again', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const card = within(await planCard());
    const manage = card.getByRole('button', { name: 'Manage billing' });
    for (const { failure, message } of [
      { failure: { status: 403 }, message: OWNERS_ONLY },
      {
        failure: { status: 409, data: { reason: 'no_billing_account', retryable: false } },
        message: 'Add a card first.',
      },
    ] satisfies { failure: SettingsApiFailure; message: string }[]) {
      h.fake.failNext('workspaces.billing.openPortal', failure);
      await h.user.click(manage);
      await vi.waitFor(() => expect(card.getByRole('alert')).toHaveTextContent(message));
      await vi.waitFor(() => expect(toastTitles()).toContain(message));
    }
    expect(h.leave).not.toHaveBeenCalled();
    expect(manage).toBeEnabled();
  });

  test('a yearly Checkout refused because the plan has no yearly price any more says so until the other period is chosen', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('interval_not_offered'));
    const card = within(await planCard());
    await h.user.click(card.getByRole('radio', { name: 'Yearly' }));
    await h.user.click(card.getByRole('button', { name: 'Continue with yearly' }));

    const message = "This billing period can't be bought right now. Choose the other one.";
    expect(await card.findByRole('alert')).toHaveTextContent(message);
    await vi.waitFor(() => expect(toastTitles()).toContain(message));
    expect(h.leave).not.toHaveBeenCalled();

    await h.user.click(card.getByRole('radio', { name: 'Monthly' }));
    expect(card.getByRole('button', { name: 'Continue with monthly' })).toBeEnabled();
    expect(card.queryByRole('alert')).toBeNull();
    await vi.waitFor(() => expect(toastTitles()).not.toContain(message));
  });

  test.each([
    {
      listed: 'only by the month',
      offered: { plans: TEAMS_PRO_MONTHLY_ONLY },
      button: 'Add a card',
    },
    { listed: 'by the month and by the year', offered: {}, button: 'Continue with monthly' },
  ])(
    'a monthly Checkout refused for a plan listed $listed and now sold only by the year shows the yearly price and lets the owner buy it',
    async ({ offered, button }) => {
      const h = mountBilling(offered);
      const card = within(await planCard());
      const purchase = await card.findByRole('button', { name: button });
      h.fake.plans = [...SOLD_YEARLY_ONLY];
      h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('interval_not_offered'));

      await h.user.click(purchase);

      const message = 'The price has changed. Check it, then try again.';
      await vi.waitFor(() => expect(card.getByRole('alert').textContent).toBe(message));
      await vi.waitFor(() => expect(toastTitles()).toEqual([message]));
      expect(card.getByText('$120 per seat a year after the trial')).toBeVisible();
      expect(card.queryByRole('radiogroup', { name: 'Billing period' })).toBeNull();

      await h.user.click(card.getByRole('button', { name: 'Add a card' }));

      await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
      expect(checkoutBodies(h.fake)).toEqual([{ interval: 'month' }, { interval: 'year' }]);
    },
  );

  test('a Checkout refused because the plan is not sold at all stays reported after the owner changes period', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('billing_not_configured'));
    const card = within(await planCard());
    await h.user.click(card.getByRole('button', { name: 'Continue with monthly' }));
    const message = "This plan can't be bought on this deployment.";
    expect(await card.findByRole('alert')).toHaveTextContent(message);
    await vi.waitFor(() => expect(toastTitles()).toContain(message));

    await h.user.click(card.getByRole('radio', { name: 'Yearly' }));
    expect(card.getByRole('button', { name: 'Continue with yearly' })).toBeEnabled();
    expect(card.getByRole('alert')).toHaveTextContent(message);
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('Checkout for a workspace that already has a subscription opens the portal instead, or says why the portal stays closed', async () => {
    const h = mountBilling();
    const card = within(await planCard());
    const add = card.getByRole('button', { name: 'Continue with monthly' });
    for (const { status, message } of [
      { status: 403, message: OWNERS_ONLY },
      { status: 503, message: STRIPE_CLOSED },
    ]) {
      h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('already_subscribed'));
      h.fake.failNext('workspaces.billing.openPortal', { status });
      await h.user.click(add);
      await vi.waitFor(() => expect(card.getByRole('alert')).toHaveTextContent(message));
      expect(add).toBeEnabled();
    }
    expect(h.leave).not.toHaveBeenCalled();

    h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('already_subscribed'));
    await h.user.click(add);
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(card.queryByRole('alert')).toBeNull();
    expect(calls(h.fake, 'workspaces.billing.openCheckout')).toBe(3);
    expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(3);
  });

  test.each([
    { answer: 'its page', refused: false },
    { answer: 'that the workspace already has a subscription', refused: true },
  ])(
    'leaving Billing before Checkout answers $answer opens nothing in Stripe',
    async ({ refused }) => {
      const h = mountBilling({ leaveable: true });
      const reply = h.fake.hold('workspaces.billing.openCheckout', { phase: 'answer' });
      onTestFinished(reply.release);
      if (refused)
        h.fake.failNext('workspaces.billing.openCheckout', refusedCheckout('already_subscribed'));
      const add = await screen.findByRole('button', { name: 'Continue with monthly' });
      await h.user.click(add);
      await reply.reached;
      await h.user.click(screen.getByRole('button', { name: 'Leave' }));
      expect(add).not.toBeInTheDocument();
      reply.release();
      await h.settled();

      expect(calls(h.fake, 'workspaces.billing.openPortal')).toBe(0);
      expect(h.leave).not.toHaveBeenCalled();
    },
  );

  test('an owner who comes back from Stripe through a back-forward restore can use the billing buttons again', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const manage = await screen.findByRole('button', { name: 'Manage billing' });
    const cancelPlan = screen.getByRole('button', { name: 'Cancel plan' });
    await h.user.click(manage);
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(manage).toHaveAttribute('aria-busy', 'true');
    expect(cancelPlan).toBeDisabled();

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    await h.settled();
    expect(manage).toHaveAttribute('aria-busy', 'true');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

    await vi.waitFor(() => expect(cancelPlan).toBeEnabled());
    expect(manage).toBeEnabled();
    expect(manage).not.toHaveAttribute('aria-busy');
  });
});

describe('an owner sent to Checkout from elsewhere', () => {
  test('who goes back to the Max trial instead stays on Billing', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountBilling({
      kind: 'personal',
      billing: LEFT_EARLY,
      returned: { kind: 'checkout-start', interval: 'month' },
    });
    await h.user.click(await screen.findByRole('button', { name: 'Back to Max trial' }));

    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeVisible();
    await h.settled();
    expect(checkoutBodies(h.fake)).toEqual([]);
    expect(navigations.urls()).toEqual([]);
  });

  test('for a period that was not sold stays on Billing when it loads again after a failure and the period is sold', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountBilling({
      plans: SOLD_YEARLY_ONLY,
      returned: { kind: 'checkout-start', interval: 'month' },
    });
    expect(await screen.findByRole('button', { name: 'Add a card' })).toBeVisible();

    h.fake.plans = [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN];
    h.fake.failNext('workspaces.get', { status: 403 });
    await act(() => h.queries.invalidateQueries());
    await h.user.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('radiogroup', { name: 'Billing period' })).toBeVisible();
    await h.settled();
    expect(checkoutBodies(h.fake)).toEqual([]);
    expect(navigations.urls()).toEqual([]);
  });
});

describe('coming back from Stripe', () => {
  test('the page shows the subscription of its own read while the cached workspace list still shows the trial', async () => {
    const h = mountBilling();
    const read = h.fake.hold('workspaces.get', { phase: 'request' });
    onTestFinished(read.release);
    await read.reached;
    expect(listedAcme(h)?.billing).toBeNull();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    read.release();

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    expect(listedAcme(h)?.billing).toBeNull();
  });

  test('after Checkout the page goes on confirming although its first read of Billing failed', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });
    const restore = h.fake.failEvery('workspaces.get', { status: 500 });
    onTestFinished(restore);
    expect(await screen.findByText('unavailable')).toBeVisible();
    await anotherRead(h);

    restore();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
  });

  test('after Checkout the page reads until the subscription shows, announces the card, stops, and stays confirmed when the workspace list still lacks it', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeVisible();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await anotherRead(h);
    const listRefresh = h.fake.hold('workspaces.list', { phase: 'request' });
    onTestFinished(listRefresh.release);
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);
    await listRefresh.reached;

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    await vi.waitFor(() =>
      expect(toastTitles()).toContain('Card added. Your next bill is on January 1, 2027.'),
    );
    h.fake.setBilling('ws_acme', { billing: null });
    listRefresh.release();
    await vi.waitFor(() => expect(listedAcme(h)?.billing).toBeNull());
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    const settled = reads(h);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reads(h)).toBe(settled);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
    expect(screen.getByText(nextBill(NEXT_BILL))).toBeVisible();
  });

  test('once the workspace list has shown the confirmed subscription, a later read without it shows the workspace unsubscribed again', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeVisible();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);
    await vi.waitFor(() => expect(listedAcme(h)?.billing).not.toBeNull());
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();

    h.fake.setBilling('ws_acme', { billing: null });
    for (const queryKey of workspaceReads(SCOPE.accountId))
      void h.queries.invalidateQueries({ queryKey });
    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeVisible();
    expect(screen.queryByText(nextBill(NEXT_BILL))).toBeNull();
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a confirmation that outlasts its window reads billing again at once on Try again and confirms', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeVisible();
    await vi.advanceTimersByTimeAsync(31_000);
    const late = await screen.findByText("Our records don't show your payment yet.");
    const poll = await nextReadHeld(h);
    onTestFinished(poll.release);
    const before = reads(h);
    const retry = h.fake.hold('workspaces.get', { phase: 'request' });
    onTestFinished(retry.release);

    await h.user.click(screen.getByRole('button', { name: 'Try again' }));
    await retry.reached;
    expect(reads(h)).toBe(before + 1);
    expect(screen.getByRole('heading', { name: 'Teams Pro' })).toHaveFocus();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    retry.release();

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    await vi.waitFor(() => expect(late).not.toBeInTheDocument());
  });

  test('an owner on the trial is offered no change of plan until the page stops reading billing 60 seconds after Checkout', async () => {
    controlTimers();
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: MAX_TRIAL },
      returned: { kind: 'checkout-success' },
    });

    const card = within(await planCard());
    expect(screen.getByText('Confirming your payment')).toBeVisible();
    expect(card.queryByRole('button', { name: 'Change plan' })).toBeNull();
    for (let elapsed = 0; elapsed < 54_000; elapsed += 2_000)
      await vi.advanceTimersByTimeAsync(2_000);
    await anotherRead(h);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(card.queryByRole('button', { name: 'Change plan' })).toBeNull();
    for (let elapsed = 0; elapsed < 10_000; elapsed += 2_000)
      await vi.advanceTimersByTimeAsync(2_000);

    expect(await card.findByRole('button', { name: 'Change plan' })).toBeVisible();
    const last = reads(h);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads(h)).toBe(last);
  });

  test('an owner who left the trial early is offered neither it nor an upgrade while Checkout is confirming, the trial again once the page stops reading billing, and Change plan once the card shows', async () => {
    controlTimers();
    const h = mountBilling({
      kind: 'personal',
      billing: LEFT_EARLY,
      returned: { kind: 'checkout-success' },
    });

    const plans = await screen.findByRole('region', { name: 'Plans' });
    expect(screen.getByText('Confirming your payment')).toBeVisible();
    expect(planItem(plans, 'Max')).toBeVisible();
    expect(
      within(plans)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Current plan']);
    for (let elapsed = 0; elapsed < 62_000; elapsed += 2_000)
      await vi.advanceTimersByTimeAsync(2_000);
    const back = await within(plans).findByRole('button', { name: 'Back to Max trial' });
    await h.user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(back).not.toBeInTheDocument());
    const held = await nextReadHeld(h);
    h.fake.setBilling('ws_acme', paidBy(MAX_PAID));
    held.release();

    expect(await screen.findByRole('button', { name: 'Change plan' })).toBeVisible();
    await vi.waitFor(() => expect(screen.queryByText('Confirming your payment')).toBeNull());
  });

  test('a return that is no finished Checkout reads billing once and confirms nothing', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'portal-return' }, billing: CARD_ADDED });

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls(h.fake, 'workspaces.list')).toBe(1);
    expect(calls(h.fake, 'workspaces.get')).toBe(1);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a cancelled Checkout priced for fewer seats than the team now has says nothing was charged and how many seats to add a card for', async () => {
    const h = mountBilling({
      returned: { kind: 'checkout-cancelled', pricedSeats: 2 },
      billing: { members: 3 },
    });

    const title = await screen.findByText(
      'Nothing was charged. Someone joined or left this workspace while you were paying.',
    );
    expect(title.closest('[role="status"]')).toMatchTextContent('Add a card to pay for 3 seats.');
    expect(screen.queryByText('Confirming your payment')).toBeNull();
    await h.user.click(screen.getByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('a cancelled Checkout says nothing about seats to a team that already pays', async () => {
    mountBilling({
      returned: { kind: 'checkout-cancelled', pricedSeats: 2 },
      billing: TEAM_PAID,
    });

    expect(await screen.findByRole('button', { name: 'Manage billing' })).toBeVisible();
    expect(screen.queryByText(/Nothing was charged/)).toBeNull();
  });
});

test.each([
  { what: 'a team on its trial', seed: {}, buttons: [SEATS_INFO], priced: true },
  {
    what: 'a team with a card, near its storage limit',
    seed: { billing: CARD_ADDED, assetUsage: 95 },
    buttons: [SEATS_INFO],
    priced: false,
  },
  {
    what: 'a team paying yearly',
    seed: { billing: TEAM_YEARLY },
    buttons: [SEATS_INFO],
    priced: false,
  },
  {
    what: 'a team whose next bill is missing',
    seed: { billing: { ...TEAM_PAID, billing: { ...TEAM_PAID.billing, nextCharge: null } } },
    buttons: [SEATS_INFO],
    priced: false,
  },
  {
    what: 'a personal workspace on its trial',
    seed: { kind: 'personal', billing: { plan: MAX_TRIAL } },
    buttons: [],
    priced: true,
  },
  {
    what: 'a personal workspace that left its trial',
    seed: { kind: 'personal', billing: LEFT_EARLY },
    buttons: ['Current plan'],
    priced: false,
  },
] satisfies ReadonlyArray<{
  readonly what: string;
  readonly seed: Parameters<typeof mountBilling>[0];
  readonly buttons: readonly string[];
  readonly priced: boolean;
}>)(
  'an administrator reads the plan of $what, is told only owners manage billing, and gets no bill and no billing action',
  async ({ seed, buttons, priced }) => {
    mountBilling({ ...seed, role: 'admin' });

    const card = await planCard();
    expect(screen.getByText(OWNERS_ONLY)).toBeVisible();
    expect(within(card).getByRole('heading', { level: 3 })).toBeVisible();
    expect(
      screen
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent),
    ).toEqual(buttons);
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
    expect(screen.queryByText(/Next bill/)).toBeNull();
    expect(card.textContent?.includes('$')).toBe(priced);
    if (!priced) expect(within(card).queryByText('Price')).toBeNull();
  },
);
