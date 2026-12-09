import { finished, pipeline, type Readable } from 'node:stream';
import { tap } from './redact.ts';
import type { ResponsePlan } from './response.ts';
import { callEach, endedEarly, ignore, onAbort } from './shared.ts';
import { afterPendingInput, type UpstreamResponse } from './upstream.ts';

const outflowChecksPerTimeout = 4;

type Outflow = 'taking' | 'stopped' | 'caught-up';

export const stallWatch = (timeoutMs: number, onStall: () => void) => {
  const watch: { lastProgress: number; cancel: () => void; outflow: () => Outflow } = {
    lastProgress: performance.now(),
    cancel: ignore,
    outflow: () => 'caught-up',
  };
  const arm = (delayMs: number): void => {
    watch.cancel = afterPendingInput(
      delayMs,
      () => {
        const quiet = performance.now() - watch.lastProgress;
        const browser = watch.outflow();
        if (browser === 'stopped') return onStall();
        if (quiet < timeoutMs) return arm(Math.min(timeoutMs - quiet, timeoutMs / outflowChecksPerTimeout));
        if (browser === 'caught-up') return onStall();
        arm(timeoutMs / outflowChecksPerTimeout);
      },
      { keepAlive: true },
    );
  };
  arm(timeoutMs / outflowChecksPerTimeout);
  return {
    touch: () => {
      watch.lastProgress = performance.now();
    },
    stop: () => watch.cancel(),
    watchOutflow: (outflow: () => Outflow) => {
      watch.outflow = outflow;
    },
  };
};

export const streamBody = (
  upstream: UpstreamResponse,
  plan: ResponsePlan,
  options: {
    signal: AbortSignal;
    stalledSignal: AbortSignal;
    onProgress: () => void;
    watchOutflow: (outflow: () => Outflow) => void;
    queuedForBrowser?: (() => number) | undefined;
    browserIdleAllowanceMs: number;
    finish: (bytes: number, error: unknown, committed: boolean, browserStopped: boolean) => void;
  },
): { body: Readable; streaming: Promise<boolean> } => {
  const { body: source } = upstream;
  const tally: {
    settled: boolean;
    committed: boolean;
    browserStopped: boolean;
    received: number;
    sent: number;
    error?: unknown;
  } = {
    settled: false,
    committed: false,
    browserStopped: false,
    received: 0,
    sent: 0,
  };
  const start = Promise.withResolvers<boolean>();
  const commit = () => {
    if (tally.committed) return;
    tally.committed = true;
    start.resolve(true);
  };
  const queued = () => options.queuedForBrowser?.() ?? 0;
  const owedToBrowser = () =>
    counter.readableLength > 0 || queued() > 0 || (counter.writableFinished && !counter.readableEnded);
  const stall = () => {
    tally.browserStopped = owedToBrowser();
    counter.destroy(
      tally.browserStopped
        ? new DOMException('The browser stopped reading for `timeoutMs`', 'AbortError')
        : new Error('No progress for `timeoutMs`'),
    );
  };
  const progress = tap(
    (chunk) => {
      if (!plan.compressed) options.onProgress();
      tally.received += chunk.length;
    },
    (push) => {
      const whole = upstream.complete() && (plan.expectedLength ?? tally.received) === tally.received;
      if (whole && tally.received === 0 && plan.emptyEncodedBody) push(plan.emptyEncodedBody);
      return whole ? null : endedEarly();
    },
  );
  const counter = tap((chunk) => {
    commit();
    options.onProgress();
    tally.sent += chunk.length;
  }, commit);
  const settle = () => {
    if (tally.settled) return;
    tally.settled = true;
    start.resolve(false);
    callEach(unsubscribe);
    options.finish(tally.sent - counter.readableLength, tally.error, tally.committed, tally.browserStopped);
  };
  counter
    .once('error', (error) => {
      tally.error ??= error;
    })
    .once('end', settle)
    .once('close', () => {
      if (!counter.readableEnded) tally.error ??= new Error('Response closed before it finished');
      settle();
    });
  const outflow = { taken: 0, queued: queued(), movedAt: performance.now() };
  options.watchOutflow(() => {
    const taken = tally.sent - counter.readableLength;
    const waiting = queued();
    const moved = taken > outflow.taken || waiting < outflow.queued;
    Object.assign(outflow, { taken, queued: waiting, movedAt: moved ? performance.now() : outflow.movedAt });
    if (!owedToBrowser()) return 'caught-up';
    return performance.now() - outflow.movedAt < options.browserIdleAllowanceMs ? 'taking' : 'stopped';
  });
  pipeline([progress, ...plan.transforms(options.onProgress), counter], ignore);
  finished(source, (error) => {
    if (error || !source.readableEnded) progress.destroy(error ?? endedEarly());
  });
  progress.once('close', () => {
    if (!source.readableEnded && !source.destroyed) upstream.cancel();
  });
  source.pipe(progress);
  const unsubscribe = [onAbort(options.signal, () => counter.destroy()), onAbort(options.stalledSignal, stall)];
  return { body: counter, streaming: start.promise };
};
