// Focused file privacy regressions use synthetic content in disposable directories.
import { afterEach, describe, expect, it } from 'bun:test';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateReport } from './write-private-report';

const directories: string[] = [];
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'finbot-private-report-test-'));
  directories.push(path);
  return path;
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('private report output', () => {
  it('replaces an existing public-mode inode with a new private inode', () => {
    const dir = directory();
    const destination = join(dir, 'report.json');
    writeFileSync(destination, 'old synthetic report', { mode: 0o644 });
    const oldInode = statSync(destination).ino;
    writePrivateReport(destination, '{"synthetic":true}');
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(statSync(destination).ino).not.toBe(oldInode);
    expect(readFileSync(destination, 'utf8')).toBe('{"synthetic":true}');
    expect(readdirSync(dir)).toEqual(['report.json']);
  });

  it('rejects a destination symlink without modifying its target', () => {
    const dir = directory();
    const target = join(dir, 'target.json');
    const destination = join(dir, 'report.json');
    writeFileSync(target, 'unchanged synthetic target', { mode: 0o644 });
    symlinkSync(target, destination);
    expect(() => writePrivateReport(destination, 'private content')).toThrow('symbolic link');
    expect(readFileSync(target, 'utf8')).toBe('unchanged synthetic target');
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
  });

  it('creates a new private report with no temporary leftovers', () => {
    const dir = directory();
    const destination = join(dir, 'new.json');
    writePrivateReport(destination, '{"count":1}');
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(readFileSync(destination, 'utf8')).toBe('{"count":1}');
    expect(readdirSync(dir)).toEqual(['new.json']);
  });
});
