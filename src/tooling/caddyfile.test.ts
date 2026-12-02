// The repo Caddyfile imports /etc/caddy/conf.d/*.caddy so other services on the host can add a route
// without replacing /etc/caddy/Caddyfile. Real caddy (CADDY_BIN, default `caddy`) validates, adapts and
// serves the shipped file with only its absolute host paths (site root, logs, conf.d) redirected into a temp dir; nothing is mocked.
// The tests skip when no caddy binary is available.
import { afterAll, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_CADDYFILE = join(import.meta.dir, '../../Caddyfile');
const CADDY = process.env['CADDY_BIN'] ?? 'caddy';
const HAVE_CADDY = spawnSync(CADDY, ['version']).status === 0;
const IMPORT_LINE = 'import /etc/caddy/conf.d/*.caddy';
const SNIPPET = 'http://extra.test {\n\trespond /generate_204 204\n\trespond 404\n}\n';
const TEST_TIMEOUT_MS = 30_000;

const shipped = readFileSync(REPO_CADDYFILE, 'utf8');
const shippedHosts = [...shipped.matchAll(/^http:\/\/(\S+) \{$/gm)].map((m) => m[1] ?? '');

interface Sandbox {
  dir: string;
  confD: string;
  /** The shipped Caddyfile with its absolute paths redirected into `dir`. */
  repoFile: string;
  etcFile: string;
  env: Record<string, string>;
}

const created: string[] = [];
const running: ChildProcess[] = [];

afterAll(() => {
  for (const child of running) child.kill();
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function sandbox(globalOptions = ''): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'caddyfile-'));
  created.push(dir);
  const confD = join(dir, 'conf.d');
  mkdirSync(confD);
  mkdirSync(join(dir, 'www/public'), { recursive: true });
  mkdirSync(join(dir, 'log'));
  writeFileSync(join(dir, 'www/public/privacy-policy.html'), 'privacy page');
  mkdirSync(join(dir, 'repo'));
  mkdirSync(join(dir, 'etc'));
  const repoFile = join(dir, 'repo/Caddyfile');
  const redirected = shipped
    .replaceAll('/etc/caddy/conf.d/', `${confD}/`)
    .replaceAll('/var/www/ExpenseSyncBot/', `${join(dir, 'www')}/`)
    .replaceAll('/var/log/caddy/', `${join(dir, 'log')}/`);
  writeFileSync(repoFile, globalOptions + redirected);
  const etcFile = join(dir, 'etc/Caddyfile');
  symlinkSync(repoFile, etcFile);
  return {
    dir,
    confD,
    repoFile,
    etcFile,
    env: {
      ...Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (v ? [[k, v]] : []))),
      XDG_DATA_HOME: join(dir, 'xdg-data'),
      XDG_CONFIG_HOME: join(dir, 'xdg-config'),
    },
  };
}

function adaptedHosts(box: Sandbox): string[] {
  const out = spawnSync(CADDY, ['adapt', '--config', box.etcFile, '--adapter', 'caddyfile'], {
    env: box.env,
    encoding: 'utf8',
  });
  expect(out.status).toBe(0);
  const servers = JSON.parse(out.stdout).apps.http.servers as Record<
    string,
    { routes: { match?: { host?: string[] }[] }[] }
  >;
  return Object.values(servers)
    .flatMap((server) => server.routes)
    .flatMap((route) => route.match?.[0]?.host ?? [])
    .sort();
}

/** Distinct free loopback ports: all probes stay open until every port is known, so none repeats. */
async function freePorts(count: number): Promise<number[]> {
  const probes = await Promise.all(
    Array.from({ length: count }, () => {
      const { promise, resolve, reject } = Promise.withResolvers<Server>();
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => resolve(probe));
      return promise;
    }),
  );
  const ports = probes.map((probe) => {
    const address = probe.address();
    return typeof address === 'object' && address ? address.port : 0;
  });
  await Promise.all(
    probes.map((probe) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      probe.close(() => resolve());
      return promise;
    }),
  );
  return ports;
}

/** Resolves when caddy logs that the initial configuration is being served (its readiness signal). */
function serving(child: ChildProcess): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  child.once('exit', (code) => reject(new Error(`caddy exited early with ${code}`)));
  child.stderr?.on('data', (chunk) => {
    if (String(chunk).includes('serving initial configuration')) resolve();
  });
  return promise;
}

function get(port: number, host: string, path: string): Promise<{ status: number; body: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
  const req = request(
    { host: '127.0.0.1', port, path, headers: { Host: host }, agent: false },
    (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    },
  );
  req.on('error', reject);
  req.end();
  return promise;
}

describe('Caddyfile extension point', () => {
  test('caddy is installed on GitHub Actions, so the behaviour tests cannot skip silently there', () => {
    if (process.env['GITHUB_ACTIONS']) expect(HAVE_CADDY).toBe(true);
  });

  test('imports /etc/caddy/conf.d/*.caddy exactly once, before the first site', () => {
    expect(shipped.split(IMPORT_LINE).length - 1).toBe(1);
    expect(shipped.indexOf(IMPORT_LINE)).toBeLessThan(shipped.indexOf('http://'));
    expect(shippedHosts.length).toBeGreaterThan(0);
  });

  describe.skipIf(!HAVE_CADDY)('with caddy', () => {
    test('the shipped file validates with its host paths redirected (conf.d empty)', () => {
      const box = sandbox();
      const out = spawnSync(
        CADDY,
        ['validate', '--config', box.etcFile, '--adapter', 'caddyfile'],
        {
          env: box.env,
          encoding: 'utf8',
        },
      );
      expect(out.status).toBe(0);
    });

    test('with an empty conf.d every original site is still routed', () => {
      expect(adaptedHosts(sandbox())).toEqual([...shippedHosts].sort());
    });

    test('with a missing conf.d directory the file still validates', () => {
      const box = sandbox();
      rmSync(box.confD, { recursive: true });
      expect(adaptedHosts(box)).toEqual([...shippedHosts].sort());
    });

    test('a snippet in conf.d adds its route and keeps the original sites', () => {
      const box = sandbox();
      writeFileSync(join(box.confD, 'extra.caddy'), SNIPPET);
      expect(adaptedHosts(box)).toEqual([...shippedHosts, 'extra.test'].sort());
    });

    test(
      'serves the snippet and an original site, and a redeploy re-link plus reload keeps the route',
      async () => {
        const [http = 0, admin = 0] = await freePorts(2);
        const box = sandbox(`{\n\tadmin 127.0.0.1:${admin}\n\thttp_port ${http}\n}\n`);
        writeFileSync(join(box.confD, 'extra.caddy'), SNIPPET);
        const caddy = spawn(CADDY, ['run', '--config', box.etcFile, '--adapter', 'caddyfile'], {
          env: box.env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        running.push(caddy);
        await serving(caddy);

        expect((await get(http, 'extra.test', '/generate_204')).status).toBe(204);
        expect((await get(http, 'extra.test', '/other')).status).toBe(404);
        const privacy = await get(http, shippedHosts[0] ?? '', '/privacy');
        expect(privacy.status).toBe(200);
        expect(privacy.body).toBe('privacy page');

        // What the install step in DEPLOY.md does on a redeploy: ln -sf the repo file over /etc/caddy/Caddyfile,
        // then the deploy reloads Caddy with that path.
        rmSync(box.etcFile);
        symlinkSync(box.repoFile, box.etcFile);
        const reload = spawnSync(
          CADDY,
          [
            'reload',
            '--config',
            box.etcFile,
            '--adapter',
            'caddyfile',
            '--address',
            `127.0.0.1:${admin}`,
            '--force',
          ],
          { env: box.env, encoding: 'utf8' },
        );
        expect(reload.status).toBe(0);

        expect((await get(http, 'extra.test', '/generate_204')).status).toBe(204);
        expect((await get(http, shippedHosts[0] ?? '', '/privacy')).status).toBe(200);
      },
      TEST_TIMEOUT_MS,
    );
  });
});
