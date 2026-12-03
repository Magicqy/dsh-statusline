// DSH statusline Host half: reads git state for the row and runs the commands
// configured on the row's `actions`, handing both to the browser half through
// exact Fetch routes on Connection. Only Node built-ins are used, so the plugin
// loads from a file URL with no resolution dependencies of its own.
import { execFile } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { tmpdir } from "node:os";

/**
 * Render self-check: the log is written only when DSH_STATUSLINE_REPORT=1 is set
 * explicitly, and it goes to the OS temp directory — the install directory
 * belongs to the package manager, so the plugin writes no runtime files there.
 */
const REPORT_ENABLED = process.env.DSH_STATUSLINE_REPORT === "1";
const REPORT_PATH = REPORT_ENABLED ? join(tmpdir(), "dsh-statusline-render.log") : null;
/** Cap the self-check log so a long-running session cannot grow it without bound. */
const REPORT_MAX_BYTES = 1024 * 1024;

/**
 * Whether the self-check log still has room.
 * @returns {boolean}
 */
function reportLogHasRoom() {
  if (REPORT_PATH === null) return false;
  try {
    return statSync(REPORT_PATH).size < REPORT_MAX_BYTES;
  } catch {
    return true;
  }
}

export const name = "statusline";

/** Only wait for the Connection service; git runs through node:child_process directly. */
export const inject = ["connection"];

/** A button id: lowercase, short, and safe to put in a `data-` attribute. */
const ACTION_ID = /^[a-z][a-z0-9_-]{0,15}$/u;
/** At most this many buttons; the row has room for no more. */
const MAX_ACTIONS = 8;
/** At most this many steps in one composite action. */
const MAX_STEPS = 8;

/**
 * Validate one command argv: a program first, then its arguments.
 * @param {unknown} value - candidate array.
 * @returns {string[]|undefined} the copied argv, or undefined when unusable.
 */
function normalizeCommand(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) return undefined;
  if (!value.every((part) => typeof part === "string" && part.length > 0 && part.length <= 200)) return undefined;
  return [...value];
}

/**
 * Validate one configured action. An action runs either one command or an
 * ordered list of steps; supplying both (or neither) makes the entry unusable.
 * @param {unknown} value - entry from the action file.
 * @returns {{ id: string, label: string, command?: string[], steps?: string[][], timeoutMs: number }|undefined}
 *   the normalized action, or undefined when the entry is unusable.
 */
function normalizeAction(value) {
  if (value === null || typeof value !== "object") return undefined;
  const { id, label, timeoutMs } = value;
  if (typeof id !== "string" || !ACTION_ID.test(id)) return undefined;
  if (typeof label !== "string" || label.length === 0 || label.length > 16) return undefined;
  const command = normalizeCommand(value.command);
  const steps = Array.isArray(value.steps) ? value.steps.map(normalizeCommand) : undefined;
  if (command !== undefined && steps !== undefined) return undefined;
  if (command === undefined && steps === undefined) return undefined;
  if (steps !== undefined && (steps.length === 0 || steps.length > MAX_STEPS || steps.includes(undefined))) return undefined;
  return {
    id,
    label,
    ...(command !== undefined ? { command } : { steps }),
    timeoutMs: typeof timeoutMs === "number" && timeoutMs >= 1000 && timeoutMs <= 600000 ? timeoutMs : 120000,
  };
}

/**
 * Validate the configured action list. Nothing is built in: an empty or invalid
 * `config.actions` means the row has no buttons.
 * @param {unknown} value - the row's `config.actions`.
 * @returns {Array<{ id: string, label: string, command?: string[], steps?: string[][], timeoutMs: number }>}
 *   the usable actions, in config order and with duplicate ids dropped.
 */
function normalizeActions(value) {
  if (!Array.isArray(value)) return [];
  const actions = [];
  for (const entry of value) {
    const action = normalizeAction(entry);
    if (action !== undefined && !actions.some((known) => known.id === action.id)) actions.push(action);
    if (actions.length === MAX_ACTIONS) break;
  }
  return actions;
}

/** Reuse a working directory's result briefly so several windows/polls cannot hammer git. */
const CACHE_TTL_MS = 800;
/** Upper bound for one git command. The status line is not a blocking path, so it degrades to "no repository info". */
const GIT_TIMEOUT_MS = 5000;

/** cwd -> { at, value } */
const cache = new Map();
/** cwd -> in-flight collection, so two windows cannot run the same commands twice. */
const pending = new Map();

/**
 * Run one read-only git command.
 * @param {string} cwd - working directory for the command.
 * @param {string[]} args - subcommand and its arguments.
 * @returns {Promise<{ stdout: string|null, failure: string|null }>} trimmed stdout, or
 *   why it failed: `git-missing` (not on PATH), `git-timeout` (killed after the limit),
 *   `git-failed` (anything else, including "not a repository").
 */
function git(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, "-c", "core.quotepath=false", ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout: String(stdout).replace(/\s+$/, ""), failure: null });
          return;
        }
        const failure =
          error.code === "ENOENT"
            ? "git-missing"
            : error.killed === true || typeof error.signal === "string"
              ? "git-timeout"
              : "git-failed";
        resolve({ stdout: null, failure });
      },
    );
  });
}

/**
 * Parse `status --porcelain=v2 --branch` output into modified/added/deleted counts.
 * @param {string|null} output - git stdout.
 * @returns {{ branch?: string, detached?: boolean, oid?: string, ahead?: number, behind?: number, dirty?: boolean, files?: number, modified?: number, added?: number, untracked?: number, deleted?: number }}
 */
function parseStatus(output) {
  if (output === null) return {};
  const result = { dirty: false, files: 0, modified: 0, added: 0, untracked: 0, deleted: 0, ahead: 0, behind: 0 };
  for (const line of output.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length).trim();
      if (value === "(detached)") result.detached = true;
      else result.branch = value;
    } else if (line.startsWith("# branch.oid ")) {
      result.oid = line.slice("# branch.oid ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)/.exec(line);
      if (match) {
        result.ahead = Number(match[1]);
        result.behind = Number(match[2]);
      }
    } else if (line.startsWith("? ")) {
      // Untracked paths are counted apart from staged/unstaged additions.
      result.untracked += 1;
      result.files += 1;
      result.dirty = true;
    } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
      // porcelain v2 change line: `<type> <XY> ...`
      const xy = line.slice(2, 4);
      if (xy.includes("A")) result.added += 1;
      else if (xy.includes("D")) result.deleted += 1;
      else result.modified += 1;
      result.files += 1;
      result.dirty = true;
    }
  }
  return result;
}

/**
 * Collect repository state for one working directory.
 * @param {string} cwd - session working directory.
 * @returns {Promise<object>} fields the status line needs; only cwd outside a repository.
 */
async function collect(cwd) {
  const toplevel = await git(cwd, ["rev-parse", "--show-toplevel"]);
  // A missing or unresponsive git is not "not a repository": report it apart so the
  // row can say what is actually wrong.
  if (toplevel.failure === "git-missing" || toplevel.failure === "git-timeout") {
    return { cwd, inRepo: false, unavailable: toplevel.failure };
  }
  if (toplevel.stdout === null || toplevel.stdout === "") return { cwd, inRepo: false };
  const top = toplevel.stdout;

  const [commonDir, statusOut] = await Promise.all([
    git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(top, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"]),
  ]);

  const status = parseStatus(statusOut.stdout);
  // A failed or truncated status must not be reported as a clean tree.
  const statusUnavailable = statusOut.stdout === null ? statusOut.failure ?? "git-failed" : null;
  const normalizedCommonDir = commonDir.stdout === null ? null : normalize(commonDir.stdout);
  // The segment names the checkout directory, the way the user sees it on disk.
  const worktree = top.length > 0 ? basename(normalize(top)) : null;
  const repo = normalizedCommonDir === null ? null : basename(dirname(normalizedCommonDir));
  // The common dir is `<main worktree>/.git` for every linked worktree, so its
  // parent is the checkout that holds the main branch — where a merge lands.
  const mainWorktree =
    normalizedCommonDir === null || basename(normalizedCommonDir) !== ".git"
      ? null
      : dirname(normalizedCommonDir);

  return {
    cwd,
    inRepo: true,
    top,
    repo,
    mainWorktree,
    worktree,
    branch: status.branch ?? null,
    detached: status.detached === true,
    oid: status.oid ?? null,
    ahead: status.ahead ?? 0,
    behind: status.behind ?? 0,
    statusUnavailable,
    dirty: statusUnavailable === null && status.dirty === true,
    files: status.files ?? 0,
    modified: status.modified ?? 0,
    added: status.added ?? 0,
    untracked: status.untracked ?? 0,
    deleted: status.deleted ?? 0,
  };
}

/**
 * Cache-fronted collector; concurrent callers for one cwd share a single run.
 * @param {string} cwd - session working directory.
 * @returns {Promise<object>} collected state.
 */
async function collectCached(cwd) {
  const hit = cache.get(cwd);
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const inflight = pending.get(cwd);
  if (inflight !== undefined) return inflight;
  const promise = collect(cwd)
    .then((value) => {
      // Timestamp after the work, so a slow run is not cached as already stale.
      cache.set(cwd, { at: Date.now(), value });
      if (cache.size > 64) {
        const now = Date.now();
        for (const [key, entry] of cache) {
          if (now - entry.at > CACHE_TTL_MS * 10) cache.delete(key);
        }
      }
      return value;
    })
    .finally(() => {
      pending.delete(cwd);
    });
  pending.set(cwd, promise);
  return promise;
}

/**
 * Whether a requested working directory may be handed to git.
 * Reject UNC and device paths before git touches them: on Windows those send
 * SMB/device requests the status line has no business making.
 * @param {unknown} cwd - candidate path from the browser.
 * @returns {boolean}
 */
function isUsableCwd(cwd) {
  return (
    typeof cwd === "string" &&
    cwd.length > 0 &&
    cwd.length <= 4096 &&
    isAbsolute(cwd) &&
    !cwd.includes("\0") &&
    !(process.platform === "win32" && cwd.startsWith("\\\\"))
  );
}

/**
 * Build the context variables one action receives: the session directory plus
 * whatever the row already knows about the repository. They are exported to the
 * child process and also expand `$DSH_…` / `${DSH_…}` tokens in its arguments.
 * @param {string} cwd - session working directory.
 * @param {object|null} state - last git payload for this cwd, when available.
 * @returns {Record<string, string>} context variables.
 */
function contextVariables(cwd, state) {
  const inRepo = state !== null && state.inRepo === true;
  return {
    DSH_CWD: cwd,
    DSH_TOP: inRepo && typeof state.top === "string" ? state.top : "",
    DSH_REPO: inRepo && typeof state.repo === "string" ? state.repo : "",
    DSH_MAIN_WORKTREE:
      inRepo && typeof state.mainWorktree === "string" ? state.mainWorktree : "",
    DSH_WORKTREE: inRepo && typeof state.worktree === "string" ? state.worktree : "",
    DSH_BRANCH: inRepo && typeof state.branch === "string" ? state.branch : "",
    DSH_AHEAD: inRepo ? String(state.ahead ?? 0) : "0",
    DSH_BEHIND: inRepo ? String(state.behind ?? 0) : "0",
    DSH_DIRTY: inRepo && state.dirty === true ? "1" : "0",
    DSH_FILES: inRepo ? String(state.files ?? 0) : "0",
  };
}

/**
 * Expand `$DSH_…` and `${DSH_…}` tokens in one argument. Unknown names are left
 * untouched, so a command that needs a literal dollar is not rewritten.
 * @param {string} value - one command argument.
 * @param {Record<string, string>} variables - context variables.
 * @returns {string} the argument with known tokens replaced.
 */
function expandArgument(value, variables) {
  return value.replace(/\$\{?(DSH_[A-Z0-9_]+)\}?/gu, (match, name) =>
    Object.hasOwn(variables, name) ? variables[name] : match,
  );
}

/**
 * Run one argv once in the session directory. Never rejects: a missing program,
 * a timeout and a non-zero exit all come back as `ok: false`.
 * @param {string} cwd - working directory for the child process.
 * @param {string[]} command - program and arguments.
 * @param {Record<string, string>} variables - context variables for the child.
 * @param {number} timeoutMs - per-process timeout.
 * @returns {Promise<{ ok: boolean, code: number|null, failure: string|null, output: string }>} outcome.
 */
function execOnce(cwd, command, variables, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      command[0],
      command.slice(1).map((argument) => expandArgument(argument, variables)),
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, ...variables },
      },
      (error, stdout, stderr) => {
        const output = [stdout, stderr]
          .map((value) => String(value ?? "").trim())
          .filter((value) => value.length > 0)
          .join("\n");
        if (!error) {
          resolve({ ok: true, code: 0, failure: null, output });
          return;
        }
        const missing = error.code === "ENOENT";
        const timedOut = error.killed === true || typeof error.signal === "string";
        resolve({
          ok: false,
          code: typeof error.code === "number" ? error.code : null,
          failure: missing ? `command not found: ${command[0]}` : timedOut ? "timed out" : null,
          output,
        });
      },
    );
  });
}

/** Longest tooltip a button keeps; git and build output can be much longer. */
const MAX_MESSAGE = 2000;

/**
 * Run one configured action: either a single command or an ordered list of them.
 * Steps run in order and stop at the first failure; `timeoutMs` covers the whole
 * sequence, not each step. The message is what the button shows as its tooltip.
 * @param {string} cwd - working directory for the child processes.
 * @param {{ command?: string[], steps?: string[][], timeoutMs: number }} action - configured action.
 * @param {Record<string, string>} variables - context variables for the children.
 * @returns {Promise<{ ok: boolean, code: number|null, message: string }>} outcome.
 */
async function runAction(cwd, action, variables) {
  if (action.command !== undefined) {
    const result = await execOnce(cwd, action.command, variables, action.timeoutMs);
    if (result.ok) return { ok: true, code: 0, message: result.output.slice(-MAX_MESSAGE) || "done" };
    return { ok: false, code: result.code, message: (result.failure ?? result.output).slice(-MAX_MESSAGE) };
  }
  const steps = action.steps ?? [];
  const deadline = Date.now() + action.timeoutMs;
  const transcript = [];
  for (const [index, step] of steps.entries()) {
    const heading = `[${index + 1}/${steps.length}] ${step.join(" ")}`;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      transcript.push(`${heading}\nskipped: timed out`);
      break;
    }
    const result = await execOnce(cwd, step, variables, remaining);
    transcript.push(result.output.length > 0 ? `${heading}\n${result.output}` : heading);
    if (!result.ok) {
      transcript.push(`step ${index + 1} failed: ${result.failure ?? `exit ${result.code ?? "?"}`}`);
      return { ok: false, code: result.code, message: transcript.join("\n").slice(-MAX_MESSAGE) };
    }
  }
  return { ok: true, code: 0, message: transcript.join("\n").slice(-MAX_MESSAGE) || "done" };
}

/**
 * Build a JSON response.
 * @param {unknown} body - content to serialize.
 * @param {number} status - HTTP status code.
 * @returns {Response}
 */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * Install the Host side: the exact routes the browser half calls.
 * @param {import("@deepseek-ai/cordis").Context} ctx - plugin context.
 * @param {{ actions?: unknown }} [config] - the row's config, edited in the
 *   profile's cordis.patch.yml; DSH's HMR re-applies the plugin on change.
 */
export function apply(ctx, config = {}) {
  // Buttons come from the Loader row, so adding or removing one is a patch-file
  // edit; the HMR plugin watches that file and restarts this plugin.
  const actions = normalizeActions(config.actions);
  const findAction = (id) => actions.find((action) => action.id === id);
  const actionSummary = () => actions.map(({ id, label }) => ({ id, label }));

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: "/api/statusline/git",
        methods: ["GET"],
        requestBody: "buffered",
        fetch: async (request) => {
          const url = new URL(request.url);
          const cwd = url.searchParams.get("cwd");
          if (!isUsableCwd(cwd)) return json({ error: "invalid-cwd" }, 400);
          try {
            return json({ ...(await collectCached(cwd)), actions: actionSummary() });
          } catch (error) {
            return json({ error: "git-failed", message: String(error) }, 500);
          }
        },
      }),
    "statusline: git status route",
  );

  // The action buttons: user-configured commands in the session's directory.
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: "/api/statusline/action",
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (request) => {
          let body;
          try {
            body = await request.json();
          } catch {
            return json({ error: "invalid-body" }, 400);
          }
          const cwd = body !== null && typeof body === "object" ? body.cwd : undefined;
          const id = body !== null && typeof body === "object" ? body.id : undefined;
          if (!isUsableCwd(cwd)) return json({ error: "invalid-cwd" }, 400);
          const action = typeof id === "string" ? findAction(id) : undefined;
          if (action === undefined) return json({ error: "unknown-action" }, 404);
          // Context comes from the same cached payload the row renders, so a
          // button cannot act on a different directory than the one shown.
          let state = null;
          try {
            state = await collectCached(cwd);
          } catch {
            state = null;
          }
          const variables = contextVariables(cwd, state);
          const result = await runAction(cwd, action, variables);
          return json(result, result.ok ? 200 : 502);
        },
      }),
    "statusline: action route",
  );

  // Render self-check route, registered only while the opt-in log is enabled.
  if (REPORT_ENABLED) {
    ctx.effect(
      () =>
        ctx.connection.fetch.register({
          path: "/api/statusline/report",
          methods: ["POST"],
          requestBody: "buffered",
          fetch: async (request) => {
            try {
              const body = await request.text();
              if (body.length > 0 && body.length <= 8192 && reportLogHasRoom()) {
                // One JSON line per report: the body cannot forge extra lines.
                appendFileSync(REPORT_PATH, JSON.stringify({ at: new Date().toISOString(), body }) + "\n");
              }
            } catch {
              // A failed self-check never affects the status line itself.
            }
            return new Response("ok");
          },
        }),
      "statusline: render report route",
    );
  }
}
