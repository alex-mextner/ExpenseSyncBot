// The fixed Rig production adapter owns deployment orchestration. Its checkout,
// health, host and runtime tests cover activation. Keep this repository's PM2
// configuration aligned with the two applications and log root it authenticates.
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../..');
const ecosystem: unknown = createRequire(import.meta.url)(join(root, 'ecosystem.config.cjs'));

function field(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Reflect.get(value, name);
}

const apps = field(ecosystem, 'apps');
if (!Array.isArray(apps)) throw new Error('ecosystem.config.cjs has no apps list');

describe('PM2 contract of the fixed production receiver', () => {
  test('only the two authenticated production applications are declared', () => {
    const names = apps.map((app) => field(app, 'name'));
    expect(names.toSorted()).toEqual(['bank-sync', 'expensesyncbot']);
  });

  test('every app logs under the root preserved by release evidence and retention', () => {
    for (const app of apps) {
      for (const key of ['out_file', 'error_file']) {
        const path = field(app, key);
        expect(typeof path).toBe('string');
        if (typeof path === 'string') expect(dirname(path)).toBe('/var/www/ExpenseSyncBot/logs');
      }
    }
  });
});
