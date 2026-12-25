import { expect, test } from 'vitest';
import { pageEvent } from './page-event';

interface Launch {
  readonly prompt: string;
  readonly stage?: boolean;
}

test('a payload reaches every subscriber as it was sent, until each one stops', () => {
  const launch = pageEvent<Launch>('openknowledge:test-launch');
  const first: Launch[] = [];
  const second: Launch[] = [];
  const stopFirst = launch.subscribe((request) => first.push(request));
  const stopSecond = launch.subscribe((request) => second.push(request));
  const sent = { prompt: 'fix this', stage: true };

  launch.emit(sent);
  stopFirst();
  launch.emit({ prompt: 'after the first stopped' });
  stopSecond();
  launch.emit({ prompt: 'after both stopped' });

  expect(first).toEqual([sent]);
  expect(first[0]).toBe(sent);
  expect(second).toEqual([sent, { prompt: 'after the first stopped' }]);
});

test('an event sent to one target is heard on that target alone', () => {
  const launch = pageEvent<Launch>('openknowledge:test-launch');
  const target = new EventTarget();
  const onTarget: Launch[] = [];
  const onPage: Launch[] = [];
  const stopTarget = launch.subscribe((request) => onTarget.push(request), target);
  const stopPage = launch.subscribe((request) => onPage.push(request));

  launch.emit({ prompt: 'to the target' }, target);
  launch.emit({ prompt: 'to the page' });
  stopTarget();
  launch.emit({ prompt: 'after stopping' }, target);
  stopPage();

  expect(onTarget).toEqual([{ prompt: 'to the target' }]);
  expect(onPage).toEqual([{ prompt: 'to the page' }]);
});

test('sending tells whether anybody took the event, and a subscriber that answers false did not', () => {
  const launch = pageEvent<Launch>('openknowledge:test-launch');
  const target = new EventTarget();
  const send = () => launch.emit({ prompt: 'is anybody there' }, target);

  expect(send()).toBe(false);
  launch.subscribe(() => false, target);
  expect(send()).toBe(false);
  launch.subscribe(() => {}, target);
  expect(send()).toBe(true);
});

test('code that knows only the event name can send and hear it', () => {
  const launch = pageEvent<Launch>('openknowledge:test-launch');
  const target = new EventTarget();
  const subscribed: Launch[] = [];
  const byName: Launch[] = [];
  launch.subscribe((request) => subscribed.push(request), target);
  target.addEventListener('openknowledge:test-launch', (event) => {
    if (event instanceof CustomEvent) byName.push(event.detail);
  });

  launch.emit({ prompt: 'from the app' }, target);
  target.dispatchEvent(
    new CustomEvent('openknowledge:test-launch', { detail: { prompt: 'from a spec' } }),
  );

  expect(subscribed).toEqual([{ prompt: 'from the app' }, { prompt: 'from a spec' }]);
  expect(byName).toEqual(subscribed);
});
