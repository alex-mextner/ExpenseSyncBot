// Replace private reports atomically without exposing contents through an existing file or symlink.
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function writePrivateReport(destination: string, content: string): void {
  const output = resolve(destination);
  if (lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Private report destination must not be a symbolic link.');
  }
  const temporaryDirectory = mkdtempSync(join(dirname(output), '.finbot-report-'));
  const temporaryFile = join(temporaryDirectory, 'report.json');
  try {
    const descriptor = openSync(temporaryFile, 'wx', 0o600);
    try {
      writeFileSync(descriptor, content);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    // rename replaces a final symlink entry if raced; it never writes through its target.
    renameSync(temporaryFile, output);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
