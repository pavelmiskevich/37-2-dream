import { describe, expect, it } from 'vitest';
import { audioClock, performanceClock, type AudioClockSource } from './clock';

interface FakeContextState {
  currentTime: number;
  state: AudioContextState;
  stamp: AudioTimestamp | null;
}

function fakeContext(initial: FakeContextState): { context: AudioClockSource; data: FakeContextState } {
  const data = { ...initial };
  const context: AudioClockSource = {
    get currentTime() {
      return data.currentTime;
    },
    get state() {
      return data.state;
    },
    getOutputTimestamp: () => data.stamp ?? {},
  };
  return { context, data };
}

describe('performanceClock', () => {
  it('converts milliseconds to seconds with zero latency', () => {
    let ms = 1250;
    const clock = performanceClock(() => ms);
    expect(clock.now()).toBeCloseTo(1.25, 9);
    expect(clock.latency()).toBe(0);
    ms = 4000;
    expect(clock.now()).toBeCloseTo(4, 9);
  });
});

describe('audioClock', () => {
  it('interpolates between output timestamps, clamps to currentTime and reports bounded latency', () => {
    let ms = 10000;
    const { context, data } = fakeContext({
      currentTime: 10.0,
      state: 'running',
      stamp: { contextTime: 9.95, performanceTime: 9980 },
    });
    const clock = audioClock(context, () => ms);

    expect(clock.now()).toBeCloseTo(9.97, 9);
    expect(clock.latency()).toBeCloseTo(0.03, 9);

    // Extrapolation does not pass currentTime.
    ms = 10200;
    expect(clock.now()).toBeCloseTo(10.0, 9);
    expect(clock.latency()).toBe(0);

    // Latency is clamped at 0.5 s.
    data.currentTime = 11.0;
    data.stamp = { contextTime: 10.0, performanceTime: 10200 };
    expect(clock.latency()).toBe(0.5);
  });

  it('does not jump ahead or freeze after pause when getOutputTimestamp is stale on resume (#184)', () => {
    let ms = 10000;
    const { context, data } = fakeContext({
      currentTime: 10.0,
      state: 'running',
      stamp: { contextTime: 9.95, performanceTime: 9950 },
    });
    const clock = audioClock(context, () => ms);

    expect(clock.now()).toBeCloseTo(10.0, 9);

    // Pause for 30 s.
    data.state = 'suspended';
    ms = 40000;
    expect(clock.now()).toBeCloseTo(10.0, 9);

    // Resume: state is running again, getOutputTimestamp still holds the pre-pause stamp.
    data.state = 'running';
    expect(clock.now()).toBeCloseTo(10.0, 9);

    // 50 ms later a fresh timestamp arrives.
    ms = 40050;
    data.currentTime = 10.05;
    data.stamp = { contextTime: 10.0, performanceTime: 40050 };
    expect(clock.now()).toBeCloseTo(10.0, 9);
    expect(clock.latency()).toBeCloseTo(0.05, 9);

    // 10 s later the clock has advanced by the full 10 s instead of stalling.
    ms = 50050;
    data.currentTime = 20.05;
    data.stamp = { contextTime: 20.0, performanceTime: 50050 };
    expect(clock.now()).toBeCloseTo(20.0, 9);
    expect(clock.latency()).toBeCloseTo(0.05, 9);
  });

  it('clamps a stale resume timestamp to currentTime when output lags behind', () => {
    let ms = 10000;
    const { context, data } = fakeContext({
      currentTime: 10.05,
      state: 'running',
      stamp: { contextTime: 10.0, performanceTime: 10000 },
    });
    const clock = audioClock(context, () => ms);

    expect(clock.now()).toBeCloseTo(10.0, 9);

    // Pause for 30 s and resume with the stale stamp.
    data.state = 'suspended';
    ms = 40000;
    data.state = 'running';
    expect(clock.now()).toBeCloseTo(10.05, 9);

    // Once the audio graph moves on, the clock moves on immediately.
    ms = 40100;
    data.currentTime = 10.15;
    data.stamp = { contextTime: 10.1, performanceTime: 40100 };
    expect(clock.now()).toBeCloseTo(10.1, 9);
  });

  it('does not extrapolate while suspended and keeps time monotonic', () => {
    let ms = 5000;
    const { context, data } = fakeContext({
      currentTime: 5.05,
      state: 'suspended',
      stamp: { contextTime: 5.0, performanceTime: 5000 },
    });
    const clock = audioClock(context, () => ms);

    expect(clock.now()).toBeCloseTo(5.0, 9);
    expect(clock.latency()).toBeCloseTo(0.05, 9);

    ms = 25000;
    expect(clock.now()).toBeCloseTo(5.0, 9);
    expect(clock.latency()).toBeCloseTo(0.05, 9);

    // Even if stamp exceeds currentTime while suspended, it stays bounded by currentTime.
    data.stamp = { contextTime: 8.0, performanceTime: 25000 };
    expect(clock.now()).toBeCloseTo(5.05, 9);
    expect(clock.latency()).toBe(0);

    // Time never moves backwards.
    data.stamp = { contextTime: 4.5, performanceTime: 25000 };
    expect(clock.now()).toBeCloseTo(5.05, 9);
  });

  it('falls back to currentTime with zero latency when output timestamps are missing or invalid', () => {
    const noMethod: AudioClockSource = { currentTime: 3.2, state: 'running' };
    const noMethodClock = audioClock(noMethod, () => 1000);
    expect(noMethodClock.now()).toBeCloseTo(3.2, 9);
    expect(noMethodClock.latency()).toBe(0);

    const invalidStamps: AudioTimestamp[] = [
      {},
      { contextTime: 2.0, performanceTime: 0 },
      { contextTime: undefined, performanceTime: 1000 },
      { contextTime: Number.NaN, performanceTime: 1000 },
      { contextTime: 2.0, performanceTime: Number.NaN },
      { contextTime: Number.POSITIVE_INFINITY, performanceTime: 1000 },
    ];
    for (const stamp of invalidStamps) {
      const { context } = fakeContext({ currentTime: 4.5, state: 'running', stamp });
      const clock = audioClock(context, () => 5000);
      expect(clock.now()).toBeCloseTo(4.5, 9);
      expect(clock.latency()).toBe(0);
    }
  });

  it('stays monotonic on small stamp jitter and non-negative at startup while preserving latency', () => {
    let ms = 1000;
    const { context, data } = fakeContext({
      currentTime: 0.04,
      state: 'running',
      stamp: { contextTime: -0.02, performanceTime: 1000 },
    });
    const clock = audioClock(context, () => ms);

    expect(clock.now()).toBe(0);
    expect(clock.latency()).toBeCloseTo(0.06, 9);

    ms = 2000;
    data.currentTime = 1.05;
    data.stamp = { contextTime: 1.0, performanceTime: 2000 };
    expect(clock.now()).toBeCloseTo(1.0, 9);

    // Slight backward jitter in the next stamp must not pull now() back.
    data.stamp = { contextTime: 0.98, performanceTime: 2000 };
    expect(clock.now()).toBeCloseTo(1.0, 9);
  });
});
