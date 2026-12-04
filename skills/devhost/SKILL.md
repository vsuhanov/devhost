---
name: devhost
description: Set up and maintain devhost, which gives locally running apps HTTPS hostnames per git worktree (https://main.myapp.test, https://feature-x.myapp.test) through Caddy. Use when the user wants a project reachable on a .test hostname, asks to configure, add or fix devhost routes, wants the URL of a service in the current worktree, or a dev server needs a stable local HTTPS URL instead of localhost:<port>.
---

# devhost

devhost looks at which processes are listening, works out which app and worktree each one belongs to from its working directory, and writes Caddy routes for them. Apps are never told about devhost: no env vars, no hooks, no files in the repo. The only configuration is one JSON file per app in `~/.config/devhost/apps/<app>.json`.

## Check it's installed

```sh
command -v devhost && devhost paths
```

If `devhost` is missing, stop and tell the user. Installing it needs dnsmasq, Caddy and `sudo` steps (see https://github.com/vsuhanov/devhost#setup), which the user should run themselves.

## Set up a project

devhost discovers what is *running*, so the app must be up first.

1. Start the project's dev servers the way the project normally does (`npm run dev`, `docker compose up`, etc.), in the background, from inside the worktree. Wait until they are listening.
2. Preview what `init` would write. Nothing is written:

   ```sh
   devhost init --dry-run
   ```

   It prints the processes listening in this git worktree, the suggested app name, domain, instance folders, one rule per process, the hostnames this worktree would get, and the JSON it would write.
3. Review the preview. Adjust with flags if needed, and preview again:
   - `--name <app>` app name (also the file name); suggested from the git remote, then the folder name.
   - `--domain <domain>` defaults to `<app>.test`. Keep the `.test` TLD.
   - `--match <glob>,<glob>` instance root folders; `~` and `*` (one path segment) are allowed.
4. Write it:

   ```sh
   devhost init --yes [--name ...] [--domain ...] [--match ...]
   ```

   It writes the file, syncs Caddy and prints the routes for this worktree.
5. Verify: `devhost urls --json` lists every service and its URL; `curl -sk https://<host>` should reach the app.

Pass a directory as the first argument (`devhost init ../other --yes`) to set up a worktree other than the current one.

### Project already set up

Running `devhost init --yes` in a configured project revalidates it instead: it adds folder patterns for worktrees the config misses, and rules for listening processes that have no route yet. It never replaces or removes existing rules, and keeps fields it doesn't know. Use `--dry-run` first to see what would change. `--name`, `--domain` and `--match` are ignored in this case.

## Fine-tune the rules

When a suggestion is wrong (a process that shouldn't be routed, a poor hostname, two processes that should be told apart), edit the JSON file directly, then run `devhost init --dry-run` to check every rule against what's running, and `devhost up` to apply.

```json
{
  "domain": "myapp.test",
  "match": ["~/projects/myapp", "~/projects/myapp-*"],
  "routes": [
    { "command": "vite", "host": "{instance}", "hostHeader": "upstream" },
    { "command": "src/api/main.ts", "host": "api.{instance}" },
    { "command": "astro dev", "dir": "components/docs", "host": "docs.{instance}" },
    { "command": "src/api/main.ts", "env": { "DEMO": "1" }, "host": "demo-api.{instance}" }
  ]
}
```

| Field | Meaning |
|---|---|
| `domain` | Base domain, defaults to `<app>.test`. |
| `match` | Instance root folders (worktrees). `~` expands, `*` matches within one path segment. |
| `routes[].command` | Substring of the process's command line (`ps -ww -o command=`). Prefer a script path or package name over a port or a flag. |
| `routes[].dir` | Optional. Process working directory relative to the worktree, when the command alone is ambiguous. |
| `routes[].env` | Optional. Env vars the process must have; `""` means unset or empty. Never use a value that contains a port. |
| `routes[].host` | Subdomain under `domain`. `{instance}` becomes the worktree name (`main` for the main checkout, `feature-x` for `myapp-feature-x`). |
| `routes[].hostHeader` | `"upstream"` sends `Host: localhost:<port>` upstream, for dev servers that reject unknown hosts (Vite, webpack). |

Rules apply in order; each takes the lowest listening port of the first matching process, and each process is used once. The first route is the one the picker page links to. Ports are never configured; they may change on every start.

## Other commands

```sh
devhost up                  # sync, print this worktree's URLs
devhost ls                  # sync, list every route
devhost url api             # URL of the "api" service in this worktree (exit 1 if none)
devhost urls --json         # { app, instance, dir, services: [{ name, host, url }] }
devhost add blog/main 8080 --host admin   # hand-made route, for Docker or anything not run from the worktree
devhost rm blog/main
```

Every command syncs first. Without `devhost watch` running, a stopped app's routes stay until the next devhost command, so run `devhost up` after starting servers.

When the project's own scripts need a URL up front (OAuth redirect, server-to-server call), use a fallback so it still works without devhost:

```sh
export API_URL="$(devhost url api 2>/dev/null || echo http://localhost:3001)"
```

## Troubleshooting

- `nothing is listening in …`: the app isn't running, or it runs from outside the worktree (Docker). Start it, or use `devhost add`.
- A rule shows `nothing running here matches`: its `command`, `dir` or `env` doesn't match the live process. Compare with the command line `init --dry-run` prints.
- `caddy reload failed`: the previous routes are kept. Usually a duplicate site for the app's domain in the main Caddyfile; report the error to the user.
- Hostname doesn't resolve: wildcard DNS for `.test` isn't set up; check with `dscacheutil -q host -a name x.test` (not `dig`). This is machine setup for the user to fix.
- Don't edit the generated `caddy.d/devhost.caddy`; it's rewritten on every sync.
