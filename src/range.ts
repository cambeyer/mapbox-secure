import { Transform } from 'node:stream';

export type ByteRange = { first: number; last?: number } | { suffix: number };

export interface RangeWindow {
  skip: number;
  take: number;
  span: number;
  contentRange: string;
}

export const parseRange = (header: string | null): ByteRange | undefined => {
  const [, first = '', last = ''] = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header?.trim() ?? '') ?? [];
  if (first === '') return Number(last) > 0 ? { suffix: Number(last) } : undefined;
  if (last !== '' && Number(last) < Number(first)) return undefined;
  return { first: Number(first), ...(last === '' ? {} : { last: Number(last) }) };
};

export const widenRange = (range: ByteRange, margin: number): string =>
  'suffix' in range
    ? `bytes=-${range.suffix + margin}`
    : `bytes=${Math.max(0, range.first - margin)}-${range.last === undefined ? '' : range.last + margin}`;

export const narrowRange = (
  range: ByteRange,
  contentRange: string | undefined,
  margin: number,
): RangeWindow | undefined => {
  const [, start = '', end = '', total = ''] =
    /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(contentRange?.trim() ?? '') ?? [];
  const [from, to, size] = [Number(start), Number(end), Number(total)];
  if (start === '' || to < from || to >= size) return undefined;
  const [first, last] =
    'suffix' in range
      ? [Math.max(0, size - range.suffix), size - 1]
      : [range.first, Math.min(range.last ?? size - 1, size - 1)];
  const span = to - from + 1;
  if (first > last) return { skip: 0, take: 0, span, contentRange: `bytes */${size}` };
  const covered = from <= Math.max(0, first - margin) && to >= Math.min(last + margin, size - 1);
  return covered
    ? { skip: first - from, take: last - first + 1, span, contentRange: `bytes ${first}-${last}/${size}` }
    : undefined;
};

export const sliceBody = ({ skip, take }: RangeWindow): Transform => {
  const position = { offset: 0 };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const from = Math.max(0, skip - position.offset);
      const to = Math.min(chunk.length, skip + take - position.offset);
      position.offset += chunk.length;
      callback(null, from < to ? chunk.subarray(from, to) : undefined);
    },
  });
};
