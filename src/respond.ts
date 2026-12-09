import type { Readable } from 'node:stream';
import { endedEarlyMessage } from './shared.ts';

export interface CoreRequest {
  method: string;
  target: string;
  headers: Headers;
  ip: string | undefined;
  context: unknown;
  signal: AbortSignal;
  uncompressed: boolean;
  queuedForBrowser?: (() => number) | undefined;
  answeredElsewhere?: (() => boolean) | undefined;
}

export interface CoreResponse {
  status: number;
  headers: Headers;
  body: Buffer | Readable | null;
}

export type CoreHandler = (request: CoreRequest) => Promise<CoreResponse>;

export type Failure = readonly [status: number, message: string];

export const failures = {
  closed: [499, 'Client closed request'],
  timedOut: [504, 'Mapbox did not respond in time'],
  unexpected: [502, 'Unexpected response from Mapbox'],
  refusedToken: [502, "Mapbox refused the server's access token"],
  unreachable: [502, 'Could not reach Mapbox'],
  endedEarly: [502, endedEarlyMessage],
  internal: [500, 'Internal error'],
} as const satisfies Record<string, Failure>;

export const allowedMethods: readonly string[] = ['GET', 'HEAD'];

export const methodRefusal = [405, 'Method not allowed', { allow: allowedMethods.join(', ') }] as const;

export const jsonResponse = (status: number, message: string, headers: Record<string, string> = {}): CoreResponse => {
  const body = Buffer.from(JSON.stringify({ message }));
  return {
    status,
    body,
    headers: new Headers({
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    }),
  };
};

export const failed = ([status, message]: Failure): CoreResponse => jsonResponse(status, message);

export const internalError = (): CoreResponse => failed(failures.internal);
