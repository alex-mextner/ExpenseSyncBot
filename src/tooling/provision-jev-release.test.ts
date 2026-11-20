/** Real handoff and shared deploy lock with synthetic files; no SSH or production access. */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
setDefaultTimeout(60_000);
const imports = `
import contextlib, importlib.util, io, json, os, pathlib, shlex, stat, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location("jev_handoff", "scripts/provision-jev-runtime-key.py")
if spec is None or spec.loader is None:
    raise RuntimeError("missing handoff module")
handoff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(handoff)
`;
function run(code: string) {
  const result = spawnSync('python3', ['-c', imports + code], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

describe('runtime key service ownership', () => {
  test.each([
    'production',
    'stage',
  ])('rejects a differently owned %s target before either replacement', (wrongTarget) => {
    const result = run(
      `
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    class WrongOwnerPath(type(root)):
        def lstat(self, *args, **kwargs):
            metadata = super().lstat(*args, **kwargs)
            values = list(metadata)
            values[4] = metadata.st_uid + 1
            return os.stat_result(values)
    production, stage, overrides = [root / name for name in ("production.env", "stage.env", "override.env")]
    for item in (production, stage, overrides):
        item.write_text("PORT=3311\\n")
    before = [production.read_bytes(), stage.read_bytes()]
    if OWNER_TARGET_JSON == "production":
        production = WrongOwnerPath(production)
    else:
        stage = WrongOwnerPath(stage)
    writes = []
    def refuse_write(path, content):
        writes.append(path.name)
        raise AssertionError("replacement_before_owner_validation")
    handoff.protected_replace = refuse_write
    reason = None
    try:
        handoff.configure("fixture-owner", True, production, stage, overrides)
    except (ValueError, AssertionError) as error:
        reason = str(error)
    print(json.dumps({
        "reason": reason, "writes": writes,
        "unchanged": before == [production.read_bytes(), stage.read_bytes()],
    }))
`.replace('OWNER_TARGET_JSON', JSON.stringify(wrongTarget)),
    );
    expect(result).toEqual({
      reason: 'runtime_env_requires_service_owner',
      writes: [],
      unchanged: true,
    });
  });

  test('uses the service identity and real shared lock lifecycle without placing the key in argv', () => {
    const result = run(`
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    source = root / "owner.env"
    source.write_text("JEV_API_KEY=fixture-selected-key\\nOTHER_SECRET=fixture-unrelated\\n")
    source.chmod(0o600)
    lock = root / "deploy.lock"
    proof = root / "proof.json"
    bindir = root / "bin"
    bindir.mkdir()
    worker = bindir / "python3"
    worker.write_text("#!" + sys.executable + "\\n" + """
import json, os, pathlib, stat, subprocess, sys
lock = pathlib.Path(os.environ["ODROID_DEPLOY_LOCK_FILE"])
probe = subprocess.run(["flock", "-n", str(lock), "true"], capture_output=True)
proof = {
    "lockHeld": probe.returncode != 0,
    "lockMode": oct(stat.S_IMODE(lock.stat().st_mode)),
    "ownerPresent": "repo=ExpenseSyncBot-jev-runtime-key" in pathlib.Path(str(lock) + ".owner").read_text(),
    "selectedStdin": sys.stdin.read() == "fixture-selected-key",
}
pathlib.Path(os.environ["FIXTURE_PROOF"]).write_text(json.dumps(proof))
print(json.dumps({"applied": False, "runtime_envs": [], "services_restarted": False}))
""")
    worker.chmod(0o700)
    real_run = subprocess.run
    captured = {}
    def fake_ssh(arguments, **options):
        command = arguments[-1]
        captured["keyInArgv"] = "fixture-selected-key" in command
        parts = shlex.split(command)
        captured["serviceIdentity"] = parts[:6] == ["runuser", "-u", "www-data", "--", "bash", "-c"]
        shared = "/var/www/ExpenseSyncBot/scripts/odroid-deploy-lock.sh"
        captured["sharedLibrary"] = shared in command
        if not captured["serviceIdentity"] or not captured["sharedLibrary"]:
            return subprocess.CompletedProcess(arguments, 0, stdout=json.dumps({
                "applied": False, "runtime_envs": [], "services_restarted": False,
            }), stderr="")
        script = parts[6].replace(shared, str(pathlib.Path("scripts/odroid-deploy-lock.sh").resolve()))
        return real_run(["bash", "-c", script], input=options["input"], text=True, capture_output=True, env={
            **os.environ, "PATH": str(bindir) + ":" + os.environ["PATH"],
            "ODROID_DEPLOY_LOCK_FILE": str(lock), "FIXTURE_PROOF": str(proof),
        }, timeout=15)
    handoff.subprocess.run = fake_ssh
    sys.argv = [str(handoff.__file__), "--source-env", str(source), "--host", "deploy.test"]
    with contextlib.redirect_stdout(io.StringIO()):
        status = handoff.main()
    print(json.dumps({
        "status": status, **captured,
        "proof": json.loads(proof.read_text()) if proof.exists() else None,
        "released": lock.exists() and real_run(["flock", "-n", str(lock), "true"], capture_output=True).returncode == 0,
        "ownerCleared": pathlib.Path(str(lock) + ".owner").exists() and pathlib.Path(str(lock) + ".owner").read_text() == "",
    }))
`);
    expect(result).toEqual({
      status: 0,
      keyInArgv: false,
      serviceIdentity: true,
      sharedLibrary: true,
      proof: { lockHeld: true, lockMode: '0o666', ownerPresent: true, selectedStdin: true },
      released: true,
      ownerCleared: true,
    });
  });
});
