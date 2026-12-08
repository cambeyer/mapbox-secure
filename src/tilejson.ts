import { Transform } from 'node:stream';
import { withoutParameters } from './shared.ts';

const maximumHeldBytes = 1024 * 1024;
const stringLiteral = /"(?:[^"\\]|\\.)*"/g;
const absoluteThreeDTiles = /^"https?:\/\/[a-z\d.-]*\.mapbox\.(?:com|cn)\/3dtiles\/v1\/([^"?\s]*)(?:\?([^"\s]*))?"$/i;

export const isTileJsonPath = (path: string): boolean => /^\/v4\/[^/]+\.json$/i.test(path);

const mapboxUrl = (_match: string, path: string, query: string | undefined) => {
  const kept = withoutParameters(query ?? '', ['access_token']);
  return `"mapbox://3dtiles/${path}${kept ? `?${kept}` : ''}"`;
};

const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const rewritten = (text: string) =>
  isJson(text) ? text.replace(stringLiteral, (literal) => literal.replace(absoluteThreeDTiles, mapboxUrl)) : text;

export const rewriteThreeDTileUrls = (): Transform => {
  const held: { chunks: Buffer[]; bytes: number; passing: boolean } = { chunks: [], bytes: 0, passing: false };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (held.passing) return callback(null, chunk);
      held.chunks.push(chunk);
      held.bytes += chunk.length;
      if (held.bytes <= maximumHeldBytes) return callback();
      held.passing = true;
      callback(null, Buffer.concat(held.chunks.splice(0)));
    },
    flush(callback) {
      if (held.passing) return callback();
      const text = Buffer.concat(held.chunks.splice(0)).toString('latin1');
      callback(null, Buffer.from(rewritten(text), 'latin1'));
    },
  });
};
