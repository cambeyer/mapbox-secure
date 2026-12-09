import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

describe('package entry points', () => {
  it('gives browser bundles every export name of the server entry, so they reach its error instead of a missing-export one', async () => {
    const stubs = /export const \{([^}]+)\}/.exec(await read('../src/browser.ts'))?.[1] ?? '';
    assert.deepEqual(
      stubs
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
        .sort(),
      Object.keys(await import('../src/index.ts')).sort(),
    );
  });

  it('throws an error pointing browser and Edge code to the right entry', async () => {
    await assert.rejects(import('../src/browser.ts'), {
      message:
        "mapbox-secure: this is the server entry, which needs Node.js; Edge runtimes are not supported, so use the Node.js runtime. In browser code, import { secureMapbox } from 'mapbox-secure/client'.",
    });
  });

  it('resolves the server entry for Cloudflare Workers, and the error for browsers and web workers, even on a bare import', async () => {
    const manifest = JSON.parse(await read('../package.json')) as {
      exports: Record<string, Record<string, string>>;
      sideEffects: unknown;
    };
    const resolve = (conditions: string[]) =>
      Object.entries(manifest.exports['.'] ?? {}).find(([condition]) =>
        [...conditions, 'default'].includes(condition),
      )?.[1];
    assert.deepEqual(
      [resolve(['workerd', 'worker', 'browser']), resolve(['worker', 'browser']), resolve(['node'])],
      ['./dist/index.js', './dist/browser.js', './dist/index.js'],
    );
    assert.deepEqual(manifest.sideEffects, ['./dist/browser.js']);
  });
});
