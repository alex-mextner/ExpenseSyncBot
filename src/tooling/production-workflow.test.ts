import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Step {
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
}
interface Job {
  'runs-on'?: string | string[];
  needs?: string;
  steps?: Step[];
}
interface Workflow {
  on: { push?: { branches?: string[] } };
  jobs: Record<string, Job>;
}
const root = join(import.meta.dir, '../..');
const directory = join(root, '.github/workflows');
const definitions = readdirSync(directory)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => {
    const source = readFileSync(join(directory, name), 'utf8');
    return { name, source, workflow: Bun.YAML.parse(source) as Workflow };
  });

describe('trusted host production controller boundary', () => {
  test('repository workflows use only hosted runners', () => {
    expect(definitions.length).toBeGreaterThan(1);
    for (const { workflow } of definitions) {
      for (const job of Object.values(workflow.jobs)) {
        expect(job['runs-on']).toMatch(/^ubuntu-(latest|24\.04(?:-arm)?)$/);
      }
    }
  });

  test('workflows neither receive repository credentials nor deploy over SSH', () => {
    for (const { source } of definitions) {
      const expressions = [...source.matchAll(/\$\{\{[\s\S]*?\}\}/g)]
        .map(([expression]) => expression)
        .join('\n');
      const secrets = [
        ...expressions.matchAll(
          /\bsecrets\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([^'"]+))?/g,
        ),
      ].map((match) => match[1] ?? match[2] ?? '<all secrets>');
      expect(secrets.every((name) => name === 'GITHUB_TOKEN')).toBe(true);
      expect(source).not.toMatch(/appleboy\/ssh-action@/);
    }
  });

  test('the main producer retains the checks required by the fixed host adapter', () => {
    const workflow = definitions.find((item) => item.name === 'deploy.yml')?.workflow;
    expect(workflow?.on.push?.branches).toEqual(['main']);
    expect(Object.keys(workflow?.jobs ?? {})).toEqual(['check']);
    const commands = workflow?.jobs['check']?.steps?.map((step) => step.run) ?? [];
    for (const command of ['bun run type-check', 'bun run lint', 'bun run test'])
      expect(commands).toContain(command);
  });
});
