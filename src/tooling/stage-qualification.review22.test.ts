import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('Stage qualification validates authentic synthetic CI evidence offline', () => {
  const result = spawnSync('python3', [join(import.meta.dir, 'stage-qualification.test.py')], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], PYTHONDONTWRITEBYTECODE: '1' },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
