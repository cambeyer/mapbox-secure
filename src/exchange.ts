import { type CoreResponse, type Failure, failed, failures, internalError, jsonResponse } from './respond.ts';
import { failure, onAbort, prefixed } from './shared.ts';
import type {
  AuthorizedRequestInfo,
  Awaitable,
  CancelStage,
  DenyReason,
  MapboxEvent,
  ReportedRequestInfo,
} from './types.ts';

interface ExchangeOptions<Principal> {
  emit: (event: MapboxEvent<Principal>) => void;
  reportable: (error: unknown) => unknown;
  log: ((line: string) => void) | undefined;
}

const messageOf = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

export const createExchange = <Principal>(
  request: ReportedRequestInfo<Principal>,
  { emit, reportable, log }: ExchangeOptions<Principal>,
) => {
  const started = performance.now();
  const halt = failure('answered');
  const state: {
    request: ReportedRequestInfo<Principal>;
    rule?: string | null;
    emitted: boolean;
    response?: CoreResponse;
  } = { request, emitted: false };
  const durationMs = () => Math.round(performance.now() - started);
  const allowlist = () => (state.rule === undefined ? {} : { rule: state.rule, allowlisted: state.rule !== null });
  const once = (event: MapboxEvent<Principal>, outcome?: string) => {
    if (state.emitted) return;
    state.emitted = true;
    if (outcome !== undefined) log?.(prefixed(`${request.method} ${request.path} → ${outcome}`));
    emit(event);
  };
  const answer = (response: CoreResponse): never => {
    state.response = response;
    throw halt;
  };
  const report = (error: unknown, status: number) => {
    const copy = reportable(error);
    once(
      { type: 'error', request: state.request, error: copy, status, durationMs: durationMs(), ...allowlist() },
      `${status}${status < 400 ? ', then cut off' : ''} (${messageOf(copy)})`,
    );
  };
  const cancelled = (stage: CancelStage, bytes = 0) =>
    once({ type: 'cancelled', request: state.request, stage, bytes, durationMs: durationMs(), ...allowlist() });
  const cancel = (stage: CancelStage) => {
    cancelled(stage);
    return answer(failed(failures.closed));
  };
  const fail = (error: unknown, reply: Failure) => {
    report(error, reply[0]);
    return answer(failed(reply));
  };
  return {
    authorized: (principal: Principal): AuthorizedRequestInfo<Principal> => {
      const authorized = { ...request, principal };
      state.request = authorized;
      return authorized;
    },
    matched: (rule: string | null) => {
      state.rule = rule;
    },
    deny: (reason: DenyReason, status: number, message: string, headers?: Record<string, string>) => {
      once(
        { type: 'denied', request: state.request, reason, status, durationMs: durationMs() },
        `${status} ${message}`,
      );
      return jsonResponse(status, message, headers);
    },
    report,
    fail,
    cancelled,
    cancel,
    complete: (authorized: AuthorizedRequestInfo<Principal>, status: number, bytes: number) =>
      once({
        type: 'completed',
        request: authorized,
        rule: null,
        allowlisted: false,
        ...allowlist(),
        status,
        bytes,
        durationMs: durationMs(),
      }),
    whileConnected: <Value>(work: () => Awaitable<Value>, message: string): Promise<Value> =>
      new Promise<Value>((resolve, reject) => {
        const stop = onAbort(request.signal, () => reject(halt));
        if (request.signal.aborted) return;
        void Promise.resolve().then(work).finally(stop).then(resolve, reject);
      }).catch((error: unknown) => (error === halt ? cancel('authorizing') : fail(error, [500, message]))),
    settle: (error: unknown): CoreResponse => {
      if (error === halt && state.response) return state.response;
      report(error, 500);
      return internalError();
    },
  };
};

export type Exchange<Principal> = ReturnType<typeof createExchange<Principal>>;
