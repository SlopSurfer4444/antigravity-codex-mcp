# antigravity-codex-mcp

An async MCP bridge for **Antigravity ↔ Codex**. From Antigravity, call `codex` to delegate a task or `review` to check a diff. From Codex, call `agy` to consult Antigravity or `agy_review` for a read-only second opinion. Each call returns a job ID and wait commands. The detached worker continues if the MCP client disconnects.

## Install

Use Node.js 20.1+ and sign in to each CLI you want to call. Run `codex login` for Codex. Start `agy` interactively once for [Antigravity CLI authentication](https://antigravity.google/docs/cli/headless.md). Git is required for Git-based `agy_review` calls.

```sh
git clone https://github.com/SlopSurfer4444/antigravity-codex-mcp.git
cd antigravity-codex-mcp
npm install
npm run build
```

The server uses absolute executable paths and launches without a shell. To pin a CLI, set `CODEX_CLI_PATH` or `AGY_CLI_PATH` in the server environment. An invalid override stops discovery for that CLI. Use the actual executable, avoiding `.cmd`, `.bat` and `.ps1` shims.

- Codex discovery checks the Windows app, absolute `PATH` entries, then the bundled ChatGPT CLI on macOS.
- Antigravity discovery checks absolute `PATH` entries, then `~/.local/bin/agy` on macOS or Linux, or `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows.

### Codex → Antigravity

Add the local build to Codex’s [`config.toml`](https://developers.openai.com/codex/mcp/). Replace both paths with absolute paths on your machine.

```toml
[mcp_servers.antigravity-codex-mcp]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/antigravity-codex-mcp/dist/index.js"]
env_vars = ["BRIDGE_DEPTH", "BRIDGE_MAX_DEPTH"]
```

For a custom install or model preference, add a table like this one.

```toml
[mcp_servers.antigravity-codex-mcp.env]
AGY_CLI_PATH = "/absolute/path/to/agy"
AGY_DEFAULT_MODEL = "neon-high"
AGY_DEFAULT_REVIEW_MODEL = "neon-xhigh"
```

### Antigravity → Codex

Add this entry to Antigravity’s [`mcp_config.json`](https://antigravity.google/docs/mcp). Use the same absolute paths as above.

```json
{
  "mcpServers": {
    "antigravity-codex-mcp": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/antigravity-codex-mcp/dist/index.js"]
    }
  }
}
```

### Prevent recursive delegation

Forward `BRIDGE_DEPTH` and `BRIDGE_MAX_DEPTH` unchanged in any MCP client that filters environment variables. Leave `BRIDGE_DEPTH` unset at the top level. It starts at `0` and increases by one for each child CLI. `BRIDGE_MAX_DEPTH` defaults to `1`, allowing one delegation. It accepts integers from `1` to `4`. Empty values use the defaults. Invalid values or a reached limit reject all six work tools before launching a job. Codex workers also disable host MCP servers and Antigravity workers deny `mcp(*)`.

### Running from GitHub

For a one-off run from GitHub with npm 12+, allow the direct Git dependency and this repository's `prepare` script. [npm configuration](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-git)

```sh
npx --allow-git=root --allow-scripts=SlopSurfer4444/antigravity-codex-mcp github:SlopSurfer4444/antigravity-codex-mcp
```

### Claude Code

Add the entry to the project’s `.mcp.json`. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

```json
{
  "mcpServers": {
    "antigravity-codex-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "--allow-git=root",
        "--allow-scripts=SlopSurfer4444/antigravity-codex-mcp",
        "github:SlopSurfer4444/antigravity-codex-mcp"
      ]
    }
  }
}
```

For the npx snippet on Windows, set `"command": "cmd.exe"` and prepend `"/d", "/c", "npx"` to the existing `args` to launch the npm command shim.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex` | Run a prompt. Reuse a `sessionId` to resume, or pass `resetSession: true` to start a new thread with that ID. |
| `review` | Review uncommitted changes, a base branch, a commit, or a custom prompt. |
| `adversarial_review` | Run a skeptical, read-only review of a plan, design, or diff. |
| `websearch` | Run Codex’s web search. |
| `agy` | Ask Antigravity a question or delegate a task with an explicit mode. |
| `agy_review` | Review a proposal, prompt, working tree, base branch or commit with Antigravity. |
| `job_status` | Inspect a job, its live log tail, or its terminal result. |
| `list_jobs` | List recent jobs, optionally filtered by status. |
| `cancel_job` | Stop a job and its child processes. |
| `listModels` | Show Codex models and tiers, Antigravity models and aliases. |
| `listSessions` | Show active persisted sessions. |
| `ping` | Check connectivity. |
| `help` | Show job and speed-tier usage. |

### Antigravity examples

Call `agy` with a prompt. Reuse the session ID in the same workspace for another turn.

```json
{
  "prompt": "Trace the retry path and identify where duplicate writes could occur.",
  "workingDirectory": "/absolute/path/to/project",
  "sessionId": "retry-audit",
  "model": "neon-xhigh",
  "effort": "high"
}
```

- `plan` is the default. It denies file writes, commands and URL execution. `default` and `accept-edits` request review, while `auto` can proceed inside the sandbox. All four modes use `--sandbox`, `--no-server` and per-job settings.
- `model` accepts an exact slug or an alias such as `neon`, `carbon`, `helium-xhigh`, `hydrogen` or `flash`. See `listModels` for the full map. Without `model` or `AGY_DEFAULT_MODEL`, `agy` uses the CLI default.
- `effort` accepts `low`, `medium`, `high`, `xhigh` or `max`. The aliases `reasoningEffort` and `reasoning_effort` must agree. Set `timeoutSeconds` from 1 to 7200 to bound CLI execution. Use `agent` to choose a named agent.
- `jsonSchema` takes a primitive name (`string`, `integer`, `number` or `boolean`) or a JSON Schema object, optionally JSON-encoded, up to 256 KiB. File paths are rejected.

Call `agy_review` to review local changes, or pass a `proposal` or `prompt` for a review without Git.

```json
{
  "workingDirectory": "/absolute/path/to/project",
  "base": "main",
  "focus": "Check that a timeout cannot replay a completed payment."
}
```

Reviews always use `plan` and additionally deny URL reads. Choose at most one of `uncommitted: true`, `base` or `commit`. Without a selector, proposal or prompt, the bridge collects uncommitted changes. Git runs within the selected workspace, excludes bridge storage, lists untracked files and limits the combined status and diff to 256 KiB. Reviews use `model`, then `AGY_DEFAULT_REVIEW_MODEL`, then `AGY_DEFAULT_MODEL`, then `gemini-4-neon-xhigh`.

### Jobs, sessions and privacy

Use `waitCommand` in PowerShell on Windows or in the default shell on macOS and Linux. Use `waitCommandPosix` in Git Bash, Bash, or Zsh. Either waits for terminal JSON and exits with status `0` on success or `1` on failure or cancellation. Append `--timeout <seconds>` to bound the wait. Exit status `124` means the wait timed out and the job can still be retrieved by ID.

Jobs and sessions default to `~/.codex/mcp-jobs` and `~/.codex/mcp-sessions`. You can override them with `CODEX_MCP_JOBS_DIR` and `CODEX_MCP_SESSIONS_DIR`. When only the jobs directory is overridden, sessions live in its `sessions` subdirectory.

Codex retains the flat job and session layout. Antigravity jobs and sessions live in an `agy/` subdirectory in each store. Sessions expire after 24 hours of inactivity. A shared sessions directory coordinates admission across job directories. To switch backends or move an Antigravity session to another workspace, use a new ID or `resetSession: true`. A reset replaces history only on success.

`job_status` includes output by default. Successful Antigravity jobs can return `structuredOutput` through both `job_status` and `wait-job.js`. Set `includeOutput: false` for metadata alone. Large results point to `stdoutFile`. Listings can shorten error messages, so check `job_status` for the full stored error. On POSIX, cancellation verifies process start times and signals the process group. On Windows it terminates the tree using a verified process handle and .NET or a CIM walk.

The bridge follows the [Google Antigravity FAQ](https://antigravity.google/docs/faq.md) guidance for calling the unmodified headless CLI as a tool or subagent. Authentication stays with the CLI. The bridge neither extracts OAuth tokens nor offers a raw model proxy. It strips `CODEX_MCP_CALLBACK_URI`, `CODEX_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` from Antigravity and Git subprocesses. Antigravity file reads of bridge storage are denied. Keep storage private and outside your repository where possible. Prompts, workspace content and logs can still contain sensitive data.

### Rules for `GEMINI.md`, `AGENTS.md` or `CLAUDE.md`

```md
Save the jobId from codex, review, adversarial_review, websearch, agy or agy_review.
Run its wait command once as a long-running terminal task. Use waitCommand
in PowerShell and waitCommandPosix in Git Bash, Bash, or Zsh. Read the
terminal JSON before acting on the result. Use job_status for troubleshooting
or recovery after an interrupted wait. Avoid polling or submitting the job
again. Use cancel_job when the user asks to stop the job itself.
```

## Fast and Ultrafast

- **Fast** uses `serviceTier: "fast"` or `"priority"`.
- **Ultrafast** uses `serviceTier: "ultrafast"`.
- **Default** uses `serviceTier: "default"` or `"standard"` to leave tier selection to Codex.

`service_tier` and `speed` are aliases for `serviceTier`. Set `CODEX_DEFAULT_SERVICE_TIER` in the MCP server’s environment for a default override. Existing threads keep their stored tier on resume, including when you switch models. Use `resetSession: true` or a new ID to change tiers.

Choose `sol`, `astra`, `terra`, or an exact model slug. Aliases and tier support come from `~/.codex/models_cache.json` (or the cache under `CODEX_HOME`). The canonical `service_tiers[].id` takes precedence over `additional_speed_tiers`.

## Development

```sh
npm run typecheck
npm run build
npm test
```

ISC. Based on [tuannvm/codex-mcp-server](https://github.com/tuannvm/codex-mcp-server).
