import { expect, it } from 'vitest';
import { buildOf } from '../client/appUpdate';

it('finds the main build file in a built page, and nothing elsewhere', () => {
  const page = (n: string) =>
    `<link rel="modulepreload" href="/assets/x.js"><script>let a</script>` +
    `<script type="module" crossorigin src="/assets/index-${n}.js"></script>`;
  expect(buildOf(page('A1'))).toBe('/assets/index-A1.js');
  expect(buildOf(page('A1'))).not.toBe(buildOf(page('B2')));
  // As the browser writes it back out of the live page.
  expect(buildOf('<script type="module" crossorigin="" src="/assets/index-A1.js"></script>')).toBe(
    '/assets/index-A1.js'
  );
  expect(buildOf('<h1>Down for maintenance</h1>')).toBeNull();
});
