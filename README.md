# dsh-statusline

One line at the bottom of DeepSeek Harness: the current session's git branch, worktree, working directory, uncommitted changes, and ahead/behind.

## What it shows

| Segment | Label | Source |
|---|---|---|
| Branch | `branch` | `git status --porcelain=v2 --branch`; a detached HEAD shows the short commit |
| Worktree | `worktree` | always shown; the checkout directory name, with the repository path in the tooltip |
| Directory | `cwd` | the session's cwd, last path segment; hover for the full path |
| Changes | `changes` | porcelain v2, split into `*` modified / `+` added / `?` untracked / `-` deleted; counts are paths, so an untracked directory counts once |
| Sync | `↑a ↓b` | `branch.ab` ahead / behind, shown only when non-zero |

Outside a repository it shows the directory and "not a git repository". If `git` is missing or does not answer within 5 seconds, the row says `git not found` or `git timed out` instead of pretending the directory is not a repository. The row appears only while a session with a working directory is open; the empty start screen has nothing to show.

## Action buttons

The row ends with the buttons you configure. Each runs in the session's directory and shows an immediate success or failure notice, including a short message and a **Details** button. The notice disappears after six seconds. If an action fails, the row also keeps a **⚠ Error** button for that session and working directory, so the result can be inspected after the notice has gone. Details show the configured command, exit code, directory, and command output (up to 16 Ki characters, preserving the head and tail with a truncation marker). Close the details without clearing the error, or choose **Clear error**; successfully retrying the same action also clears it. An unrelated successful action does not hide the previous failure. This history is kept in the current page, not persisted to disk.

Known unavailable operations have a disabled button with the reason in its tooltip, for example an ordinary `git pull` when the current branch has no upstream. Explicit remote/branch arguments and custom commands are not guessed from a button's label. The plugin does not establish upstream tracking or publish a branch automatically. The host also checks the known preconditions before running an action, in case the Git state changed after the row was refreshed.

Only one action runs at a time in this status bar; this is not a cross-window or terminal lock. Avoid concurrent rebase/push operations on the same repository. The row re-reads Git state after every result (including failures), since an earlier step of a composite action might already have changed the repository.

## Configure the buttons

Buttons are the plugin's Loader config: the `actions` list on the `statusline` row in the profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`). The `dsh-hmr` plugin watches that file, so saving it re-applies this plugin and the row redraws with the new buttons — no reinstall, no DSH restart. The config is per profile.

The bundle provides one default button, `fetch` (`git fetch --prune`), so you can try actions immediately after installation. Your profile can override the entire `actions` list; set `actions: []` to hide all buttons.

The plugin ships with [actions.sample.yml](./actions.sample.yml), a copyable set of five Git actions. Copy its entry into your profile's `cordis.patch.yml`, keeping only the buttons you want. If a `statusline` entry already exists, replace its `config.actions` list instead of adding a duplicate entry. The sample is not loaded automatically. These are ordinary `command` / `steps` entries, not a new `preset` syntax; custom commands can be mixed in directly.

| Action id | Button label | Behavior |
|---|---|---|
| `fetch` | `fetch` | `git fetch --prune`; refreshes remote-tracking refs without changing working files |
| `pull` | `pull` | `git pull --rebase`; rebases the current branch onto its configured upstream, which need not be main |
| `rebase-main` | `rebase main` | Fetches `origin/main` explicitly, then rebases the current branch onto it; no local main update or branch switch |
| `push` | `push` | `git push`; uses Git's configured destination, without setting an upstream automatically |
| `push-force` | `push force` | `git push --force-with-lease`; for updating your own published feature branch after a rebase, not a plain `--force` |

```yaml
- id: statusline
  config:
    actions:
      - id: fetch
        label: fetch
        command: [git, fetch, --prune]
        timeoutMs: 300000
      - id: pull
        label: pull
        command: [git, pull, --rebase]
        timeoutMs: 300000
      - id: rebase-main
        label: rebase main
        steps:
          - [git, fetch, origin, "+refs/heads/main:refs/remotes/origin/main"]
          - [git, rebase, origin/main]
        timeoutMs: 300000
      - id: push
        label: push
        command: [git, push]
        timeoutMs: 300000
      - id: push-force
        label: push force
        command: [git, push, --force-with-lease]
        timeoutMs: 300000
```

The explicit fetch refspec updates `origin/main` even when `remote.origin.fetch` is restricted to another branch. Fetch failure stops `rebase-main` before rebase, rather than using an old main reference. Change the remote, branch and refspec together if your repository does not use `origin/main`.

**Safety and recovery:**

- Nothing runs until you click its button, and clicking runs it immediately without a second confirmation. Only `push` and `push-force` push; there is no merge/integration action or automatic push after rebasing.
- Commit or stash your work before pull/rebase, and avoid rewriting a shared branch without coordinating. These examples do not request `--autostash`; existing Git configuration still applies. They are not a replacement for repository policy or protected branches.
- If rebase conflicts, use Details to inspect the failure, then run `git status` in a terminal. Resolve the conflicts and use `git rebase --continue`, or cancel with `git rebase --abort`. Repeatedly clicking pull/rebase is not a recovery procedure.
- `--force-with-lease` can still rewrite remote history. Its implicit lease uses your local remote-tracking refs; a background fetch can update that expectation, so it is not a guarantee that you reviewed every remote commit. It is not equivalent to a pinned expected commit.
- Plain push may require an upstream or other Git push configuration. To first publish a new feature branch, explicitly choose its destination in a terminal, for example `git push -u origin <feature-branch>`. The plugin does not guess it.
- Preflight only recognizes some missing-upstream/remote cases. Missing `origin/main`, dirty trees, detached HEAD, authentication, protection rules and conflicts may be reported by Git after execution. Output remains available in Details.

`command` is a plain argv — the program first, then its arguments. Nothing is tied to git: the plugin runs the program in the session's directory without a shell. A pipeline or shell builtin needs an explicit shell, for example `[pwsh, -NoProfile, -Command, "Get-Date"]`. Prefer `steps` for dependent commands so the first failure stops the action.

### Composite commands

An action with `steps` instead of `command` runs several argv commands in order: each step starts only when the previous one exited 0, the first failure stops the sequence, and `timeoutMs` bounds the whole sequence rather than each step. Details show each step's heading and output, plus which step failed:

```
[1/2] git fetch origin +refs/heads/main:refs/remotes/origin/main
[2/2] git rebase origin/main
step 2 failed: exit 1
```

Steps share the same working directory and context variables. `command` and `steps` are exclusive: an entry with both, or with neither, is skipped.

The `rebase-main` example above uses this sequencing to rebase only after the latest remote main was fetched successfully. The five examples deliberately leave merging to your manual Git or PR/MR workflow.

### Context variables

Every command receives these variables as environment variables, and can interpolate them into its arguments as `$DSH_…` or `${DSH_…}`:

| Variable | Value |
|---|---|
| `DSH_CWD` | the session's working directory |
| `DSH_TOP` | repository root, empty outside a repository |
| `DSH_MAIN_WORKTREE` | checkout that holds the main worktree (where `main` is checked out), empty outside a repository |
| `DSH_REPO` | repository name, empty outside a repository |
| `DSH_WORKTREE` | checkout directory name |
| `DSH_BRANCH` | current branch, or the short commit when detached |
| `DSH_AHEAD` / `DSH_BEHIND` | commits ahead / behind the upstream |
| `DSH_DIRTY` | `1` when there are uncommitted changes |
| `DSH_FILES` | number of changed paths |

A token with an unknown name is left untouched, so a literal `$` survives. Commands run non-interactively: something that waits for a terminal — an editor, a pager, a password prompt — only sees the timeout.

- One to eight actions. `id` is lowercase letters, digits, `_` and `-` (at most 16 characters); `label` is at most 16 characters; a command is at most 16 arguments of at most 200 characters; `steps` holds at most 8 such commands.
- `timeoutMs` is optional (1000–600000, default 120000), and for a composite action it covers all steps together.
- Invalid entries are skipped; an empty or missing list means no buttons.
- Keep the list short: the row has limited width, and the buttons are the only controls in it.

## Install

The plugin is distributed from this repository.

**Desktop app** — the app owns its profile and ships no `dsh` command:

1. Clone this repository (`git clone https://github.com/Magicqy/dsh-statusline`).
2. In DeepSeek Harness open **Plugins → Add plugin** and choose the cloned folder.
3. Restart DeepSeek Harness.

**`dsh` CLI** — install from the repository into the profile you use:

```sh
dsh plugin --profile <profile> add github:Magicqy/dsh-statusline
```

Then restart DeepSeek Harness: a page refresh reloads the browser half but does not load the Host half.

**Plugin market** — once this repository is listed in the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog, dsh-market shows the entry and installs it from the GitHub source.

## Requirements

- `git` on PATH for the row itself. The row runs only read-only commands, with a 5 s timeout; a missing or slow `git` is reported as such instead of being shown as "not a git repository". The action buttons run their configured `command`, which does not have to be git at all.
- DSH `^0.3.0-rc.2` (declared in `engines.dsh`); tested on `0.3.0-rc.2` and `0.3.0-rc.4`. The client reads the sessions store shape (`retainedBy`, `projectionsBySession`), so a future release may need an update.

## Privacy

- Read-only Git for the row: `rev-parse`, `status --porcelain=v2`, `remote`, and configuration inspection for preflight hints. Raw Git configuration is not included in the browser response.
- The `command` of a button runs only when you click it; the default `fetch` button is configured in the bundle and does not run automatically.
- Reads the effective Loader `actions` config (bundle defaults with profile overrides); the plugin itself writes nothing outside the OS temp directory.
- Three routes under the harness's normal same-origin authentication: `GET /api/statusline/git?cwd=<absolute path>`, `POST /api/statusline/action`, and `POST /api/statusline/report`.
- Nothing is written to disk unless `DSH_STATUSLINE_REPORT=1` is set, in which case the self-check log goes to the OS temp directory.

## Uninstall

Remove it in the plugin manager, or `dsh plugin --profile <profile> remove dsh-statusline`.

## Development

`index.js` is the Host half (Node built-ins only) and `client.js` the browser half, which claims the `shell.bottom` slot and reads `react` from the host module loader. Run `npm test` for the local host and client feedback tests (no dependency installation or network required).

Edit the files in a checkout directly: a page refresh reloads `client.js`, while a change to `index.js` needs a DSH restart. To test the packaged form instead of a linked checkout, install this repository into a disposable profile with `dsh plugin --profile <profile> add <absolute path>`.

## License

MIT
