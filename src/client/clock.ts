export interface Expiry {
  wall: number;
  monotonic: number;
  skipped: number;
}

const clockStepMs = 1_000;

export const deviceClock = { offset: Date.now() - performance.now(), skipped: 0, jumps: 0 };

export const followDeviceClock = (): void => {
  const offset = Date.now() - performance.now();
  const shift = offset - deviceClock.offset;
  if (Math.abs(shift) <= clockStepMs) return;
  Object.assign(deviceClock, {
    offset,
    skipped: deviceClock.skipped + Math.max(0, shift),
    jumps: deviceClock.jumps + 1,
  });
};

export const expiryAfter = (remainingMs: number): Expiry => ({
  wall: Date.now() + remainingMs,
  monotonic: performance.now() + remainingMs,
  skipped: deviceClock.skipped,
});

export const timeLeft = (expiry: Expiry): number => {
  followDeviceClock();
  return Math.min(
    expiry.wall - Date.now(),
    expiry.monotonic - (deviceClock.skipped - expiry.skipped) - performance.now(),
  );
};
