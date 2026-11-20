/** Jev key handoff uses synthetic files and a fake SSH transport; production is never contacted. */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../..');
setDefaultTimeout(60_000);
const importHelper = `
import contextlib, importlib.util, io, json, os, pathlib, shlex, stat, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location("jev_handoff", "scripts/provision-jev-runtime-key.py")
if spec is None or spec.loader is None:
    raise RuntimeError("missing handoff module")
handoff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(handoff)
`;

function run(code: string) {
  const result = spawnSync('python3', ['-c', importHelper + code], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

describe('Jev runtime credential handoff', () => {
  test('automatically preserves private failure diagnostics before reading a missing credential', () => {
    const directory = mkdtempSync('/tmp/esb-jev-handoff-test-');
    let logPath: string | undefined;
    try {
      const result = spawnSync(
        'python3',
        [
          join(root, 'scripts/provision-jev-runtime-key.py'),
          '--source-env',
          join(directory, 'missing.env'),
          '--host',
          'deploy.test',
        ],
        { cwd: root, encoding: 'utf8', timeout: 20_000 },
      );
      logPath = result.stderr.match(
        /^jev-runtime-key log: (\/tmp\/jev-runtime-key-[^\n]+\/execution\.log)$/m,
      )?.[1];
      if (!logPath) throw new Error('Automatic handoff log was not announced');
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.match(/^jev-runtime-key log:/gm)).toHaveLength(2);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(logPath)).mode & 0o777).toBe(0o700);
      const log = readFileSync(logPath, 'utf8');
      expect(log).toContain('stage=start');
      expect(log).toContain('stage=failure');
      expect(log).toContain('error_type=FileNotFoundError');
      expect(log).toContain('stage=finish');
      expect(log).toContain('exit_code=1');
    } finally {
      if (logPath) rmSync(dirname(logPath), { recursive: true, force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('supports the intentional alias and changes only the canonical env entry', () => {
    const result = run(`
source = "VERCEL_JEV=fixture-alias\\nJEV_API_KEY=fixture-canonical\\n"
original = "BOT_TOKEN=fixture-bot\\nVERCEL_JEV=older-alias\\nJEV_API_KEY=older-key\\nPORT=3311"
print(json.dumps({
    "resolved": handoff.credential(source),
    "alias": handoff.credential("VERCEL_JEV='fixture-alias'\\n"),
    "updated": handoff.replace_key(original, "fixture-new"),
}))
`);
    expect(result).toEqual({
      resolved: 'fixture-canonical',
      alias: 'fixture-alias',
      updated:
        'BOT_TOKEN=fixture-bot\nVERCEL_JEV=older-alias\nPORT=3311\nJEV_API_KEY=fixture-new\n',
    });
  });

  test('checks without writing and atomically protects both configured runtime files', () => {
    const result = run(`
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    production, stage, overrides = [root / name for name in ("production.env", "merged.env", "overrides.env")]
    production.write_text("BOT_TOKEN=fixture-bot\\n")
    stage.write_text("PORT=3312\\n")
    overrides.write_text("PORT=3312\\n")
    os.chmod(production, 0o600)
    os.chmod(stage, 0o664)
    before = [production.read_bytes(), stage.read_bytes()]
    check_output = io.StringIO()
    with contextlib.redirect_stdout(check_output):
        matched_before = handoff.configure("fixture-new", False, production, stage, overrides)
    unchanged = before == [production.read_bytes(), stage.read_bytes()]
    apply_output = io.StringIO()
    with contextlib.redirect_stdout(apply_output):
        matched_after = handoff.configure("fixture-new", True, production, stage, overrides)
    print(json.dumps({
        "matchedBefore": matched_before, "unchanged": unchanged, "matchedAfter": matched_after,
        "report": json.loads(apply_output.getvalue()),
        "hasKeyInReport": "fixture-new" in apply_output.getvalue(),
        "preservedBot": "BOT_TOKEN=fixture-bot" in production.read_text(),
        "preservedPort": "PORT=3312" in stage.read_text(),
        "leftoverTemps": len(list(root.glob(".jev-env-*"))),
    }))
`);
    expect(result).toMatchObject({
      matchedBefore: false,
      unchanged: true,
      matchedAfter: true,
      hasKeyInReport: false,
      preservedBot: true,
      preservedPort: true,
      leftoverTemps: 0,
      report: { applied: true, services_restarted: false },
    });
    expect(result.report.runtime_envs).toHaveLength(2);
    for (const env of result.report.runtime_envs) {
      expect(env).toMatchObject({
        canonical_key_present: true,
        matches_owner_key: true,
        mode: '0o600',
      });
    }
  });

  test('preserves a deliberately different stage credential without partially changing production', () => {
    const result = run(`
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    production, stage, overrides = [root / name for name in ("production.env", "merged.env", "overrides.env")]
    production.write_text("BOT_TOKEN=fixture-bot\\n")
    stage.write_text("PORT=3312\\n")
    overrides.write_text("JEV_API_KEY=fixture-stage\\n")
    before = [production.read_bytes(), stage.read_bytes()]
    try:
        handoff.configure("fixture-owner", True, production, stage, overrides)
    except ValueError as error:
        reason = str(error)
    else:
        raise RuntimeError("expected a stage credential conflict")
    print(json.dumps({"reason": reason, "unchanged": before == [production.read_bytes(), stage.read_bytes()]}))
`);
    expect(result).toEqual({
      reason: 'stage_credential_override_conflict',
      unchanged: true,
    });
  });

  test.each([
    'JEV_API_KEY',
    'VERCEL_JEV',
  ])('rejects an empty %s stage override and preserves the existing merged credential', (keyName) => {
    const result = run(`
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    main_dir, stage_dir = root / "main", root / "stage"
    main_dir.mkdir()
    stage_dir.mkdir()
    production, stage, overrides = main_dir / ".env", stage_dir / ".env", main_dir / ".env.stage"
    production.write_text("BOT_TOKEN=fixture-bot\\nJEV_API_KEY=fixture-owner\\n")
    overrides.write_text(${JSON.stringify(keyName)} + "=\\n")
    os.chmod(production, 0o600)
    # Execute only the actual workflow's two-line merge, never its deploy/restart commands.
    lines = pathlib.Path(".github/workflows/stage-bot.yml").read_text().splitlines()
    index = next(i for i, line in enumerate(lines) if line.strip().startswith('cat "$MAIN_DIR/.env" "$STAGE_ENV"'))
    merge = "\\n".join(line.strip() for line in lines[index:index + 2])
    assert "awk -F=" in merge and '$STAGE_CWD/.env' in merge
    def deploy_merge():
        subprocess.run(["bash", "-c", merge], check=True, capture_output=True, text=True, env={
            **os.environ, "MAIN_DIR": str(main_dir), "STAGE_ENV": str(overrides), "STAGE_CWD": str(stage_dir),
        })
    deploy_merge()
    os.chmod(stage, 0o600)
    before = [production.read_bytes(), stage.read_bytes(), overrides.read_bytes()]
    def effective_credential():
        values = handoff.entries(stage.read_text())
        return values.get("JEV_API_KEY") or values.get("VERCEL_JEV") or ""
    effective_before = effective_credential()
    attempts = []
    for apply in (False, True):
        reason = None
        with contextlib.redirect_stdout(io.StringIO()):
            try:
                handoff.configure("fixture-owner", apply, production, stage, overrides)
            except ValueError as error:
                reason = str(error)
        attempts.append({"apply": apply, "reason": reason, "unchanged": before == [
            production.read_bytes(), stage.read_bytes(), overrides.read_bytes(),
        ]})
    deploy_merge()
    print(json.dumps({
        "attempts": attempts,
        "emptyOverrideSurvivesDeployment": handoff.entries(stage.read_text()).get(${JSON.stringify(keyName)}) == "",
        "effectiveBefore": effective_before,
        "effectiveAfter": effective_credential(),
    }))
`);
    expect(result.emptyOverrideSurvivesDeployment).toBe(true);
    expect(result.attempts).toEqual([
      { apply: false, reason: 'stage_credential_override_conflict', unchanged: true },
      { apply: true, reason: 'stage_credential_override_conflict', unchanged: true },
    ]);
    // An empty alias does not erase the canonical key inherited from production.
    expect(result.effectiveBefore).toBe(keyName === 'JEV_API_KEY' ? '' : 'fixture-owner');
    expect(result.effectiveAfter).toBe(result.effectiveBefore);
  });

  test.each([false, true])('sends only the selected key on stdin with apply=%s', (apply) => {
    const result = run(`
with tempfile.TemporaryDirectory() as directory:
    source = pathlib.Path(directory) / "owner.env"
    source.write_text("VERCEL_JEV=fixture-selected-key\\nOTHER_SECRET=fixture-unrelated\\n")
    os.chmod(source, 0o600)
    captured = {}
    def fake_run(arguments, **options):
        captured.update(arguments=arguments, options=options)
        return subprocess.CompletedProcess(arguments, 0, stdout=json.dumps({
            "applied": ${apply ? 'True' : 'False'}, "runtime_envs": [], "services_restarted": False,
        }), stderr="")
    handoff.subprocess.run = fake_run
    sys.argv = [str(handoff.__file__), "--source-env", str(source), "--host", "deploy.test"] + ${apply ? '["--apply"]' : '[]'}
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        status = handoff.main()
    arguments = captured["arguments"]
    options = captured["options"]
    remote_tokens = shlex.split(shlex.split(arguments[-1])[-1])
    worker_argv = remote_tokens[remote_tokens.index("python3"):]
    print(json.dumps({
        "status": status, "onlyKeyOnStdin": options["input"] == "fixture-selected-key",
        "keyInArgv": "fixture-selected-key" in json.dumps(arguments),
        "unrelatedInArgv": "fixture-unrelated" in json.dumps(arguments),
        "applyRequested": "--apply" in worker_argv[3:],
        "modeArguments": worker_argv[3:],
        "usesDeployLock": "source /var/www/ExpenseSyncBot/scripts/odroid-deploy-lock.sh" in arguments[-1] and "odroid_deploy_lock_acquire ExpenseSyncBot-jev-runtime-key" in arguments[-1],
        "keyInOutput": "fixture-selected-key" in output.getvalue(),
    }))
`);
    expect(result).toEqual({
      status: 0,
      onlyKeyOnStdin: true,
      keyInArgv: false,
      unrelatedInArgv: false,
      applyRequested: apply,
      modeArguments: apply ? ['--remote', '--apply'] : ['--remote'],
      usesDeployLock: true,
      keyInOutput: false,
    });
  });
});

test('requires explicit source and host arguments before any credential or SSH access', () => {
  const result = run(`
def unexpected_access(*args, **kwargs):
    raise AssertionError("argument validation must precede file or network access")
handoff.Path.stat = unexpected_access
handoff.Path.read_text = unexpected_access
handoff.subprocess.run = unexpected_access
rows = []
for arguments, missing in [
    ([], ["--source-env", "--host"]),
    (["--host", "deploy.test"], ["--source-env"]),
    (["--source-env", "/synthetic/fixture.env"], ["--host"]),
]:
    sys.argv = [str(handoff.__file__), *arguments]
    error = io.StringIO()
    try:
        with contextlib.redirect_stderr(error):
            handoff.main()
    except SystemExit as failure:
        rows.append({"status": failure.code, "missingNamed": all(name in error.getvalue() for name in missing)})
    except AssertionError:
        rows.append({"status": "unexpected_access", "missingNamed": False})
    else:
        raise AssertionError("missing required arguments were accepted")
print(json.dumps(rows))
`);
  expect(result).toEqual([
    { status: 2, missingNamed: true },
    { status: 2, missingNamed: true },
    { status: 2, missingNamed: true },
  ]);
});
