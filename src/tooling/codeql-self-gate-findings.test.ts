// Pins CodeQL remediation: PR checkout stays on hosted CI and receipt test files use random temp directories.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

describe('the stage checkout no longer needs an untrusted host-checkout suppression', () => {
  test('the inline persistent-host deployment workflow is absent', () => {
    expect(existsSync(join(ROOT, '.github/workflows/stage-bot.yml'))).toBe(false);
  });

  test('the hosted artifact workflow does not suppress unsafe checkout findings', () => {
    const source = read('.github/workflows/rig-stage-build.yml');
    expect(source).not.toContain('codeql[actions/untrusted-checkout/medium]');
    expect(source).not.toContain('self-hosted');
    expect(source).toContain('persist-credentials: false');
  });
});

describe('receipt.repository.test.ts temp files', () => {
  const source = read('src/database/repositories/receipt.repository.test.ts');

  test('creates the image directory with mkdtempSync', () => {
    expect(source).toContain('mkdtempSync(');
  });

  test('does not build a predictable temp directory name', () => {
    expect(source).not.toContain('mkdirSync');
  });
});
