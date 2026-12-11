import { expect, it, vi } from 'vitest';
import { FakeBoundaryReader } from './fake-reader';

it('emits each repeated word at its own offset after resuming', async () => {
  vi.useFakeTimers();
  try {
    const onBoundary = vi.fn();
    const speech = new FakeBoundaryReader().speak('Skip. Red fox. Red fox.', {
      resumeFromChar: 6,
      onBoundary,
    });

    await vi.advanceTimersByTimeAsync(250);
    await speech;

    expect(onBoundary.mock.calls.map(([event]) => event.charIndex)).toEqual([6, 10, 15, 19]);
  } finally {
    vi.useRealTimers();
  }
});
