import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";
import { readSampleActions } from "./sample-actions.js";

function cleanup(root) {
  // Git marks loose objects read-only, which Windows rmSync may not remove.
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) cleanup(path);
    else if (!entry.isSymbolicLink()) chmodSync(path, 0o600);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dsh-statusline-host-"));
  t.after(() => cleanup(root));
  const config = join(root, "global.gitconfig");
  writeFileSync(config, "");
  const saved = {};
  // Do not read/write the user's Git global config or inherit a checkout override.
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_")) { saved[key] = value; delete process.env[key]; }
  }
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  t.after(() => {
    delete process.env.GIT_CONFIG_GLOBAL;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    Object.assign(process.env, saved);
  });
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const identity = (cwd) => {
    git(cwd, "config", "user.name", "Test");
    git(cwd, "config", "user.email", "test@example.invalid");
    return cwd;
  };
  const repo = (name) => {
    const cwd = join(root, name);
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "main");
    identity(cwd);
    git(cwd, "commit", "--allow-empty", "-qm", "initial");
    return cwd;
  };
  const clone = (name, remote) => {
    const cwd = join(root, name);
    git(root, "clone", "--quiet", remote, cwd);
    return identity(cwd);
  };
  const commit = (cwd, name) => {
    writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
    git(cwd, "add", "--", `${name}.txt`);
    git(cwd, "commit", "-qm", name);
    return git(cwd, "rev-parse", "HEAD");
  };
  const source = (cwd) => {
    const remote = join(root, "source.git");
    git(root, "clone", "--bare", cwd, remote);
    git(cwd, "remote", "add", "origin", remote);
    return remote;
  };
  return { root, git, repo, source, clone, commit };
}

const action = (id, command) => ({ id, label: id, command });
const composite = (id, steps, timeoutMs) => ({ id, label: id, steps, timeoutMs });
const node = (script) => [process.execPath, "-e", script];
const sync = composite("sync", [["git", "fetch", "--prune"], ["git", "merge", "--ff-only", "@{upstream}"]]);

function routes(actions) {
  const handlers = new Map();
  apply({ effect: (fn) => fn(), connection: { fetch: { register: (route) => { handlers.set(route.path, route.fetch); } } } }, { actions });
  const request = async (path, options) => {
    const response = await handlers.get(path.split("?")[0])(new Request(`http://localhost${path}`, options));
    return { status: response.status, body: await response.json() };
  };
  return {
    get: async (cwd) => (await request(`/api/statusline/git?cwd=${encodeURIComponent(cwd)}`)).body,
    post: (cwd, id) => request("/api/statusline/action", { method: "POST", body: JSON.stringify({ cwd, id }) }),
  };
}

function summaries(state) {
  return Object.fromEntries(state.actions.map(({ id, disabledReason }) => [id, disabledReason]));
}

test("real sample keeps all five normalized actions and exact safety flags", async (t) => {
  const expected = [
    { id: "fetch", label: "fetch", command: ["git", "fetch", "--prune"], timeoutMs: 300000 },
    { id: "pull", label: "pull", command: ["git", "pull", "--rebase"], timeoutMs: 300000 },
    { id: "rebase-main", label: "rebase main", steps: [["git", "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], ["git", "rebase", "origin/main"]], timeoutMs: 300000 },
    { id: "push", label: "push", command: ["git", "push"], timeoutMs: 300000 },
    { id: "push-force", label: "push force", command: ["git", "push", "--force-with-lease"], timeoutMs: 300000 },
  ];
  const actions = readSampleActions();
  assert.deepEqual(actions, expected);
  const { repo } = fixture(t);
  const state = await routes(actions).get(repo("checkout"));
  assert.deepEqual(state.actions.map(({ id, label }) => ({ id, label })), expected.map(({ id, label }) => ({ id, label })));
  const reason = summaries(state);
  assert.match(reason.pull, /upstream/i);
  for (const id of ["fetch", "push", "push-force"]) assert.match(reason[id], /remote/i);
  // Explicit origin/main targets are left to Git, not mistaken for branch upstream.
  assert.equal(reason["rebase-main"], undefined);
});

test("sample helper explicitly rejects unsupported YAML, argv and incomplete actions", (t) => {
  const { root } = fixture(t);
  const sample = readFileSync(new URL("../actions.sample.yml", import.meta.url), "utf8");
  const malformed = [
    sample.replace('["git", "fetch", "--prune"]', "['git', 'fetch', '--prune']"),
    sample.replace("        label: fetch", "         label: fetch"),
    sample.replace("        timeoutMs: 300000", "        unknown: 300000"),
    sample.replace("        timeoutMs: 300000", ""),
    sample.replace("        command: [\"git\", \"fetch\", \"--prune\"]", "        command: [\"git\", \"fetch\", \"--prune\"]\n        steps:\n          - [\"git\", \"status\"]"),
    sample.replace("        steps:", "        steps: []"),
    sample.replace("        label: fetch", "        label: fetch\n        label: duplicate"),
    sample.replace('command: ["git", "fetch", "--prune"]', 'command: ["git", 3]'),
    sample.replace("- id: statusline", "- id: another-plugin"),
  ];
  for (const [index, text] of malformed.entries()) {
    const file = join(root, `invalid-${index}.yml`);
    writeFileSync(file, text);
    assert.throws(() => readSampleActions(file), /Unsupported sample syntax at line \d+:/, `fixture ${index}`);
  }
});

test("sample pull rebases local commits onto its own upstream, not origin/main", async (t) => {
  const { repo, source, clone, commit, git } = fixture(t);
  const seed = repo("seed");
  git(seed, "checkout", "-qb", "topic");
  commit(seed, "topic-base");
  git(seed, "checkout", "main");
  const remote = source(seed);
  const cwd = clone("checkout", remote);
  git(cwd, "checkout", "-qb", "feature", "--track", "origin/topic");
  const before = commit(cwd, "local-change");
  const peer = clone("peer", remote);
  git(peer, "checkout", "topic");
  const upstream = commit(peer, "upstream-change");
  git(peer, "push", "origin", "topic");
  commit(seed, "main-only-change");
  git(seed, "push", "origin", "main");
  const result = await routes(readSampleActions()).post(cwd, "pull");
  assert.equal(result.status, 200, result.body.message);
  assert.equal(result.body.command, "git pull --rebase");
  assert.equal(git(cwd, "branch", "--show-current"), "feature");
  assert.equal(git(cwd, "rev-parse", "@{upstream}"), upstream);
  assert.equal(git(cwd, "rev-parse", "HEAD^"), upstream);
  assert.notEqual(git(cwd, "rev-parse", "HEAD"), before);
  assert.equal(git(cwd, "log", "--format=%s", `${upstream}..HEAD`), "local-change");
  assert.equal(git(cwd, "rev-list", "--count", "--merges", `${upstream}..HEAD`), "0");
  assert.equal(existsSync(join(cwd, "main-only-change.txt")), false);
  assert.equal(existsSync(join(cwd, "local-change.txt")), true);
});

test("sample rebase-main refreshes main despite restricted fetch and stops when fetch fails", async (t) => {
  const { root, repo, source, clone, commit, git } = fixture(t);
  const seed = repo("seed");
  const base = git(seed, "rev-parse", "HEAD");
  git(seed, "branch", "feature");
  const remote = source(seed);
  const cwd = clone("checkout", remote);
  git(cwd, "checkout", "feature");
  commit(cwd, "feature-change");
  const restricted = "+refs/heads/feature:refs/remotes/origin/feature";
  git(cwd, "config", "remote.origin.fetch", restricted);
  const latest = commit(seed, "main-update");
  git(seed, "push", "origin", "main");
  assert.equal(git(cwd, "rev-parse", "origin/main"), base);
  const api = routes(readSampleActions());
  const result = await api.post(cwd, "rebase-main");
  assert.equal(result.status, 200, result.body.message);
  assert.equal(result.body.ok, true);
  assert.match(result.body.message, /\[1\/2\] git fetch origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(result.body.message, /\[2\/2\] git rebase origin\/main/);
  assert.equal(git(cwd, "rev-parse", "origin/main"), latest);
  assert.equal(git(cwd, "rev-parse", "HEAD^"), latest);
  assert.equal(git(cwd, "branch", "--show-current"), "feature");
  assert.equal(git(cwd, "rev-parse", "@{upstream}"), base);
  assert.equal(git(cwd, "config", "--get-all", "remote.origin.fetch"), restricted);
  assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature"), base);

  // Make origin/main a real rebase opportunity, then break only the local URL.
  const next = commit(seed, "later-main-update");
  git(seed, "push", "origin", "main");
  git(cwd, "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main");
  assert.equal(git(cwd, "rev-parse", "origin/main"), next);
  const before = git(cwd, "rev-parse", "HEAD");
  git(cwd, "remote", "set-url", "origin", join(root, "missing.git"));
  const failed = await api.post(cwd, "rebase-main");
  assert.equal(failed.status, 502);
  assert.equal(failed.body.ok, false);
  assert.notEqual(failed.body.code, 0);
  assert.match(failed.body.message, /step 1 failed/i);
  assert.doesNotMatch(failed.body.message, /\[2\/2\]/);
  assert.equal(git(cwd, "rev-parse", "HEAD"), before);
  assert.equal(git(cwd, "status", "--porcelain"), "");
});

test("sample push and force-with-lease use local bare remote and reject a stale lease", async (t) => {
  const { root, repo, source, clone, commit, git } = fixture(t);
  const seed = repo("seed");
  git(seed, "branch", "feature");
  const remote = source(seed);
  const cwd = clone("checkout", remote);
  git(cwd, "checkout", "feature");
  const mainBefore = git(root, "--git-dir", remote, "rev-parse", "refs/heads/main");
  const normal = commit(cwd, "normal-push");
  const api = routes(readSampleActions());
  const pushed = await api.post(cwd, "push");
  assert.equal(pushed.status, 200, pushed.body.message);
  assert.equal(pushed.body.command, "git push");
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature"), normal);

  git(cwd, "commit", "--amend", "-qm", "rewritten-push");
  const rewritten = git(cwd, "rev-parse", "HEAD");
  assert.notEqual(rewritten, normal);
  const notForced = await api.post(cwd, "push");
  assert.equal(notForced.status, 502);
  assert.match(notForced.body.message, /rejected|non-fast-forward/i);
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature"), normal);
  const forced = await api.post(cwd, "push-force");
  assert.equal(forced.status, 200, forced.body.message);
  assert.equal(forced.body.command, "git push --force-with-lease");
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature"), rewritten);
  assert.equal(git(cwd, "rev-parse", "origin/feature"), rewritten);

  const peer = clone("peer", remote);
  git(peer, "checkout", "feature");
  const peerTip = commit(peer, "peer-update");
  git(peer, "push", "origin", "feature");
  git(cwd, "commit", "--amend", "-qm", "another-rewrite");
  const localTip = git(cwd, "rev-parse", "HEAD");
  assert.equal(git(cwd, "rev-parse", "origin/feature"), rewritten);
  const stale = await api.post(cwd, "push-force");
  assert.equal(stale.status, 502);
  assert.equal(stale.body.ok, false);
  assert.notEqual(stale.body.code, 0);
  assert.match(stale.body.message, /stale info/i);
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature"), peerTip);
  assert.equal(git(cwd, "rev-parse", "HEAD"), localTip);
  assert.equal(git(root, "--git-dir", remote, "rev-parse", "refs/heads/main"), mainBefore);
});

test("status distinguishes missing remotes/upstream and preserves arbitrary configured actions", async (t) => {
  const { repo } = fixture(t);
  const cwd = repo("checkout");
  const configured = [action("pull", ["git", "pull", "--ff-only"]), action("rebase", ["git", "pull", "--rebase=merges"]), action("fetch", ["git", "fetch", "--prune"]), action("push", ["git", "push"]), sync, action("script", node("console.log('custom')")), action("explicit", ["git", "pull", "origin", "main"]), action("custom", ["git", "pull", "--strategy", "ours"])];
  const api = routes(configured);
  const state = await api.get(cwd);
  assert.equal(state.inRepo, true);
  assert.equal(state.hasRemotes, false);
  assert.equal(state.upstream, null);
  assert.deepEqual(state.actions.map(({ id, label }) => ({ id, label })), configured.map(({ id, label }) => ({ id, label })));
  const reason = summaries(state);
  for (const id of ["pull", "rebase", "sync"]) assert.match(reason[id], /upstream/i);
  for (const id of ["fetch", "push"]) assert.match(reason[id], /remote/i);
  for (const id of ["script", "explicit", "custom"]) assert.equal(reason[id], undefined);
  const result = await api.post(cwd, "pull");
  assert.equal(result.status, 502);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, null);
  assert.equal(result.body.message, reason.pull);
  assert.equal(result.body.command, "git pull --ff-only");
});

test("custom sync compatibility: preflight prevents even its first fetch; remotes do not imply upstream", async (t) => {
  const { repo, source } = fixture(t);
  const cwd = repo("checkout");
  source(cwd);
  const api = routes([sync, action("pull", ["git", "pull", "--no-rebase"]), action("fetch", ["git", "fetch", "--prune"])]);
  const state = await api.get(cwd);
  assert.equal(state.hasRemotes, true);
  assert.equal(state.upstream, null);
  assert.match(summaries(state).sync, /upstream/i);
  assert.match(summaries(state).pull, /upstream/i);
  assert.equal(summaries(state).fetch, undefined);
  const result = await api.post(cwd, "sync");
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, null);
  assert.match(result.body.command, /\[1\/2\] git fetch --prune\n\[2\/2\] git merge/);
  assert.equal(existsSync(join(cwd, ".git", "FETCH_HEAD")), false);
});

test("POST bypasses cached decisions both ways and invalidates prior status", async (t) => {
  const { repo, source, git } = fixture(t);
  const cwd = repo("checkout");
  source(cwd);
  git(cwd, "fetch", "origin");
  const api = routes([sync]);
  assert.match(summaries(await api.get(cwd)).sync, /upstream/i);
  git(cwd, "branch", "--set-upstream-to=origin/main");
  const result = await api.post(cwd, "sync");
  assert.equal(result.body.ok, true, result.body.message);
  assert.equal(result.body.code, 0);
  assert.equal(result.body.failure, null);
  assert.equal((await api.get(cwd)).upstream, "origin/main");
  git(cwd, "branch", "--unset-upstream");
  const blocked = await api.post(cwd, "sync");
  assert.equal(blocked.body.code, null);
  assert.match(blocked.body.message, /upstream/i);
  assert.equal((await api.get(cwd)).upstream, null);
});

test("explicit targets, directory switches and upstream-setting predecessors are not rejected", async (t) => {
  const { repo, source, git } = fixture(t);
  const cwd = repo("checkout");
  const remote = source(cwd);
  git(cwd, "fetch", "origin");
  const api = routes([
    action("literal", ["git", "pull", "--ff-only", remote, "main"]),
    action("dir", ["git", "-C", cwd, "pull", "origin", "main"]),
    action("label", node("console.log('@{upstream}')")),
    action("msg", ["git", "commit", "-m", "@{upstream}"]),
    composite("setup", [["git", "branch", "--set-upstream-to=origin/main"], ["git", "merge", "--ff-only", "@{upstream}"]]),
    composite("fetchset", [["git", "fetch", "--set-upstream", "origin", "main"], ["git", "merge", "@{upstream}"]]),
    composite("unknown", [node("console.log('prep')"), ["git", "merge", "@{upstream}"]]),
    action("remote", ["git", "fetch", "origin"]),
  ]);
  for (const { disabledReason } of (await api.get(cwd)).actions) assert.equal(disabledReason, undefined);
  assert.equal((await api.post(cwd, "literal")).body.ok, true);
  assert.equal((await api.post(cwd, "dir")).body.ok, true);
  const setup = await api.post(cwd, "setup");
  assert.equal(setup.body.ok, true, setup.body.message);
  assert.equal((await api.get(cwd)).upstream, "origin/main");
});

test("local upstream and configured but not yet fetched upstream stay eligible", async (t) => {
  const { repo, source, git } = fixture(t);
  const cwd = repo("checkout");
  git(cwd, "branch", "tracking");
  git(cwd, "branch", "--set-upstream-to=tracking");
  const api = routes([action("pull", ["git", "pull", "--ff-only"]), action("fetch", ["git", "fetch"]), action("push", ["git", "push"]), sync]);
  const local = await api.get(cwd);
  assert.equal(local.hasRemotes, false);
  assert.equal(local.upstream, "tracking");
  for (const { disabledReason } of local.actions) assert.equal(disabledReason, undefined);
  assert.equal((await api.post(cwd, "pull")).body.ok, true);
  source(cwd);
  git(cwd, "config", "branch.main.remote", "origin");
  git(cwd, "config", "branch.main.merge", "refs/heads/main");
  const remote = await api.get(cwd);
  assert.equal(remote.hasRemotes, true);
  assert.equal(remote.upstream, "origin/main");
  assert.equal(summaries(remote).sync, undefined);
  assert.equal((await api.post(cwd, "sync")).body.ok, true);
});

test("unknown repository/status state never prevents custom actions", async (t) => {
  const { root, repo } = fixture(t);
  const api = routes([sync, action("pull", ["git", "pull"]), action("custom", node("console.log('hello')"))]);
  const outside = await api.get(root);
  assert.equal(outside.inRepo, false);
  assert.equal(outside.upstream, null);
  assert.equal(outside.hasRemotes, null);
  for (const { disabledReason } of outside.actions) assert.equal(disabledReason, undefined);
  assert.equal((await api.post(root, "custom")).body.message, "hello");
  const cwd = repo("checkout");
  writeFileSync(join(cwd, ".git", "index"), "broken-index");
  const broken = await api.get(cwd);
  assert.equal(broken.inRepo, true);
  assert.notEqual(broken.statusUnavailable, null);
  for (const { disabledReason } of broken.actions) assert.equal(disabledReason, undefined);
  assert.equal((await api.post(cwd, "custom")).body.message, "hello");
});

test("results expose unexpanded command, raw bounded head/tail and readable launch/exit failures", async (t) => {
  const { root } = fixture(t);
  const api = routes([
    action("echo", node("console.log(process.argv[1])").concat("$DSH_CWD")),
    action("long", node("console.log('OUT-HEAD'+'a'.repeat(5000000)+'OUT-TAIL'); console.error('ERR-HEAD'+'b'.repeat(5000000)+'ERR-TAIL');process.exitCode=7")),
    action("silent", node("process.exitCode=9")),
    action("missing", [join(root, "does-not-exist")]),
    { ...action("timeout", node("console.log('before timeout');setTimeout(()=>{},5000)")), timeoutMs: 1000 },
    composite("failed", [node("console.log('step one')"), node("console.error('step two error');process.exitCode=4"), node("console.log('SHOULD-NOT-RUN')")]),
  ]);
  const echo = (await api.post(root, "echo")).body;
  assert.equal(echo.ok, true);
  assert.equal(echo.code, 0);
  assert.equal(echo.failure, null);
  assert.equal(echo.message, root);
  assert.match(echo.command, /\$DSH_CWD/);
  const long = (await api.post(root, "long")).body;
  assert.equal(long.ok, false);
  assert.equal(long.code, 7);
  assert.equal(long.failure, null);
  assert.ok(long.message.length <= 16 * 1024);
  assert.match(long.message, /output truncated/);
  for (const marker of ["OUT-HEAD", "OUT-TAIL", "ERR-HEAD", "ERR-TAIL"]) assert.ok(long.message.includes(marker), marker);
  const silent = (await api.post(root, "silent")).body;
  assert.equal(silent.code, 9);
  assert.match(silent.failure, /9/);
  assert.match(silent.message, /9/);
  const missing = (await api.post(root, "missing")).body;
  assert.equal(missing.code, null);
  assert.match(missing.message, /command not found/i);
  assert.match(missing.failure, /command not found/i);
  const timeout = (await api.post(root, "timeout")).body;
  assert.equal(timeout.ok, false);
  assert.equal(timeout.code, null);
  assert.match(timeout.failure, /timed out/i);
  assert.match(timeout.message, /before timeout/);
  const failed = (await api.post(root, "failed")).body;
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 4);
  assert.equal(failed.failure, null);
  assert.match(failed.message, /step 2 failed/i);
  assert.match(failed.message, /step one/);
  assert.match(failed.message, /step two error/);
  assert.doesNotMatch(failed.message, /SHOULD-NOT-RUN/);
});

test("composite elapsed deadline skips the next step as a failure", async (t) => {
  const { root } = fixture(t);
  const api = routes([composite("deadline", [node("console.log('done')"), node("console.log('should not execute')")], 1000)]);
  // Simulate wall clock crossing the deadline exactly after the first step. It
  // avoids racing a real timer; the first step completes before its timeout.
  const dateNow = Date.now;
  let calls = 0;
  Date.now = () => (++calls >= 3 ? dateNow() + 2000 : dateNow());
  try {
    const result = (await api.post(root, "deadline")).body;
    assert.equal(result.ok, false);
    assert.equal(result.code, null);
    assert.match(result.failure, /step 2 skipped.*timed out/i);
  } finally { Date.now = dateNow; }
});
