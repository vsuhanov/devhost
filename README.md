<p align="center"><img src="site/logo.svg" width="160" alt="devhost logo: a cute devil wearing a bow tie"></p>

# devhost

HTTPS hostnames for whatever you're running locally, one set per git worktree, with no changes to your apps.

```
https://main.myapp.test           ← main checkout's web app
https://api.main.myapp.test       ← main checkout's API
https://feature-x.myapp.test      ← the same app, running from the myapp-feature-x worktree
https://myapp.test                ← picker: every running instance of myapp
https://devhost.test              ← picker: everything
```

You start your app however you normally do. devhost looks at which processes are listening, works out which app and worktree each one belongs to from its working directory, and writes Caddy routes for them. When the app stops, its routes go away. The app is never told about devhost: no env vars, no hooks, no config in the repo.

## Why

If you run several worktrees of the same app at once, every copy fights over the same ports and you end up juggling `localhost:3000`, `:3002`, `:5174`... and losing track of which is which. Real hostnames over HTTPS also make cookies, OAuth redirects, CORS and service workers behave like production.

## How it works

```
browser → feature-x.myapp.test → dnsmasq (*.test → 127.0.0.1) → Caddy :443 → localhost:5174
```

1. `lsof` lists listening TCP sockets, with each process's PID, working directory and command line.
2. A process belongs to an app when its working directory is inside a folder matching that app's `match` patterns. That folder is the instance (a worktree, say).
3. Each route rule picks a process in that instance by a substring of its command line, such as `vite` or `src/api/main.ts`.
4. devhost writes the routes to a Caddyfile snippet and runs `caddy reload`, but only if something changed. If the reload fails, it puts the previous snippet back.

Ports can be anything and change on every start. Rules match commands, not ports.

## Requirements

- macOS (uses `lsof`, Homebrew paths, `/etc/resolver`). Linux should mostly work with `DEVHOST_CADDYFILE` set and your own wildcard DNS, but is untested.
- Node.js 24 or newer (runs the TypeScript sources directly; no build step, no runtime dependencies).
- Caddy, and wildcard DNS for `*.test`. Setup below.

## Setup

### 1. Wildcard DNS for `.test`

`/etc/hosts` has no wildcards, so use dnsmasq, and tell macOS to ask it for `.test` names only:

```sh
brew install dnsmasq
cat >> "$(brew --prefix)/etc/dnsmasq.conf" <<'EOF'

address=/.test/127.0.0.1
address=/.test/::1
listen-address=127.0.0.1
bind-interfaces
EOF
sudo brew services start dnsmasq

sudo mkdir -p /etc/resolver
echo 'nameserver 127.0.0.1' | sudo tee /etc/resolver/test
```

Check with `dscacheutil -q host -a name anything.test`. Don't use `dig` or `nslookup`; they bypass the macOS resolver and give misleading answers.

`.test` is reserved (RFC 2606) and never resolves publicly. Avoid `.local` (mDNS, ~5s delays) and `.dev` (a real TLD with HSTS preload).

### 2. Caddy with local certificates

```sh
brew install caddy
mkdir -p "$(brew --prefix)/etc/caddy.d"
cat > "$(brew --prefix)/etc/Caddyfile" <<EOF
{
	local_certs
}

import $(brew --prefix)/etc/caddy.d/*.caddy
EOF
brew services start caddy
caddy trust
```

- `local_certs` is required. Without it, Caddy asks Let's Encrypt for `.test` certificates and gets refused.
- Run `caddy trust` after the service starts. The Homebrew service keeps its CA in `$(brew --prefix)/var/lib/caddy`, and `caddy trust` fetches the root from the running instance, so the CA you trust is the one actually signing certificates.

### 3. devhost

```sh
git clone https://github.com/vsuhanov/devhost.git ~/projects/devhost
ln -s ~/projects/devhost/bin/devhost ~/.local/bin/devhost   # any directory on your PATH
```

## Configure an app

The quickest way: start the app, then run `devhost init` inside its folder. It only looks at that folder's git repository and the processes listening from inside it, and asks:

- **App name**, suggested from the remote's project name, then the main worktree's folder name, then this worktree's folder name.
- **Instance folders**, from where the repo's worktrees actually are (`git worktree list`).
- **One rule per process**: the text to match in its command line (the script path for `node … components/api/src/main.ts`, the package for `node_modules/.bin/vite`), the folder it runs in when that's a subfolder of the worktree, and its hostname. The first rule, frontend dev servers first, gets `{instance}`.

Each process is shown with its full command line. When two processes look alike (same command, same folder, as when one launcher starts a normal and a demo copy of a service), it also shows the arguments and environment variables that differ, and suggests an environment variable to tell them apart: `VIOLET_DEMO=1` for the demo copy, `VIOLET_DEMO=` (unset) for the normal one. Values that contain a port are never suggested, because ports change from run to run.

It shows the hostnames this folder would get, then writes the file. Nothing else looks for unconfigured apps.

Run `devhost init` again in a folder that's already set up and it checks the existing config instead: it lists worktrees the `match` patterns miss and offers patterns for them, shows which rules match something here and which don't, and asks only about processes that have no route yet. If you give a new rule the hostname of a rule that matches nothing here, it offers to replace that rule. If a new rule needs an environment variable and an existing rule could still pick the same process, it offers to restrict the existing rule to processes without that variable. Nothing changes unless you confirm. The file is rewritten as formatted JSON, and fields devhost doesn't know are kept.

To run it without questions, from a script or an agent, pass `--dry-run` to accept every suggestion and print the result without writing anything, or `--yes` to accept them and write. For a new app, `--name`, `--domain` and `--match <glob>,<glob>` replace the suggestions. In a folder that's already set up, `--yes` adds folder patterns and rules for what's new but never replaces an existing rule; a new rule whose suggested hostname is taken gets a numbered one instead (`api-2.{instance}`).

```sh
devhost init --dry-run --name myapp
devhost init --yes --name myapp
```

Or write the file yourself. One JSON file per app in `~/.config/devhost/apps/`. The file name is the app name.

`~/.config/devhost/apps/myapp.json`:

```json
{
  "domain": "myapp.test",
  "match": [
    "~/projects/myapp",
    "~/projects/myapp-*"
  ],
  "routes": [
    { "command": "vite", "host": "{instance}", "hostHeader": "upstream" },
    { "command": "src/api/main.ts", "host": "api.{instance}" }
  ]
}
```

| Field | Meaning |
|---|---|
| `domain` | Base domain. Defaults to `<app>.test`. It also serves the app's picker page. |
| `match` | Instance root folders. `~` is expanded, and `*` matches within one path segment. |
| `routes[].command` | Substring of the listening process's command line (`ps -ww -o command=`). |
| `routes[].dir` | Optional. The process's working directory, relative to the instance folder, such as `components/kb-site`. Use it when the command line alone (`astro dev`) doesn't tell processes apart. |
| `routes[].env` | Optional. Environment variables the process must have, such as `{ "VIOLET_DEMO": "1" }`. An empty value means unset or empty. Read with `ps eww`, which shows the environment of your own processes. |
| `routes[].host` | Subdomain under `domain`. `{instance}` is replaced with the instance name. |
| `routes[].hostHeader` | `"upstream"` sends `Host: localhost:<port>` upstream, for dev servers that reject unknown hosts (Vite does). `X-Forwarded-Host` still has the real name. |

Rules are applied in order. Each one takes the lowest listening port from a matching process in the instance, and each process is used at most once. The first route is where the picker links to.

**Instance names:** `main` for the main checkout of a repository. For linked worktrees it's the folder name with the main folder's name as a prefix removed: `~/projects/myapp-feature-x` becomes `feature-x`. Outside git, it's the folder name.

## Usage

```sh
devhost init     # set up the app running in this folder, or add what's new (asks questions;
                 # --dry-run or --yes to take the suggestions without asking)
devhost up       # sync, then print the URLs for the worktree you're in
devhost ls       # sync, then list all routes
devhost watch    # sync every 3 seconds (--interval <seconds>)
devhost url api # print a service's URL for the worktree you're in
devhost urls     # list the service names and URLs for the worktree you're in (--json)
devhost paths    # where config, state and the generated Caddyfile live
```

Every command syncs first, so whatever you run, the routes match what's running at that moment. Without `watch`, a stopped app's routes stay until the next devhost command.

### Things that aren't discovered

For Docker containers, or anything else whose process doesn't run from the project folder, add a route by hand:

```sh
devhost add blog/main 8080                     # → https://main.blog.test
devhost add blog/main 8080 --host 'admin'      # → https://admin.blog.test
devhost rm blog/main
```

Hand-made routes stay until you remove them and show as down while nothing listens on the port.

### Let agents set it up

The repo ships an [agent skill](skills/devhost/SKILL.md) that teaches coding agents (Claude Code, Cursor, Codex, OpenCode and others) to configure devhost for a project: start the app, preview with `devhost init --dry-run`, write with `--yes`, fine-tune the JSON, and look up URLs. Install it with the [`skills`](https://github.com/vercel-labs/skills) CLI:

```sh
npx skills add vsuhanov/devhost -g             # every agent it detects, for all your projects
npx skills add vsuhanov/devhost -g -a claude-code   # one agent
npx skills add vsuhanov/devhost                # only the current project
```

`npx skills update` pulls newer versions, `npx skills remove devhost` uninstalls it. The skill only drives the `devhost` command, so devhost itself has to be installed first.

### Keep `watch` running

To have instances show up without running anything, run `devhost watch` from a launchd agent, or just leave it in a terminal tab.

## Wiring services together without devhost

devhost tells apps nothing, which raises a question: how does the UI on `feature-x.myapp.test` find its API? The answer is to avoid needing to:

- **One hostname per instance for everything the browser talks to.** Let the frontend dev server proxy API paths (Vite's `server.proxy`, for example). The UI calls `/api/...` relative to the page, there's no CORS, and nothing needs to know any hostname.
- **Get the public URL from the request.** Caddy sends `X-Forwarded-Host` and `X-Forwarded-Proto`. An app that trusts them (most frameworks have a "trust proxy" setting) builds correct absolute URLs behind any proxy, including in production.
- **Keep cookies host-only.** A cookie with `Domain=.myapp.test` is shared between all instances.

When something does need a URL up front, such as an OAuth redirect or a server-side call to another service, the app's own scripts can ask devhost for it:

```sh
export API_URL="$(devhost url api 2>/dev/null || echo http://localhost:3001)"
```

`devhost url <name>` prints the URL for the worktree containing the current folder (or `--dir`). The name is the rule's `host` without `{instance}`: `api.{instance}` is `api`. The full hostname works too. With no name it prints the first route's URL. The URL comes from the config alone, so it works before the service starts. It doesn't sync or touch Caddy. When no app matches the folder or there's no such service, it prints nothing to stdout and exits with 1, so the fallback above kicks in on machines without devhost too. `devhost urls` lists every name, and `devhost urls --json` gives `{ app, instance, dir, services: [{ name, host, url }] }`.

## Files

| Path | What |
|---|---|
| `~/.config/devhost/apps/*.json` | App configs (`$XDG_CONFIG_HOME` is respected) |
| `~/.local/state/devhost/manual.json` | Hand-made routes (`$XDG_STATE_HOME` is respected) |
| `~/.local/state/devhost/site/` | The picker page and `instances.json`, served by Caddy |
| `$(brew --prefix)/etc/caddy.d/devhost.caddy` | Generated routes. devhost owns this file; don't edit it. |

The Caddyfile is found at `/opt/homebrew/etc/Caddyfile` or `/usr/local/etc/Caddyfile`. Set `DEVHOST_CADDYFILE` to use another, and the snippet goes in `caddy.d/` next to it.

Keep your own routes in the main Caddyfile, but don't define sites there for a configured app's `domain` or `devhost.test`. Caddy rejects duplicate sites, and devhost will report the failed reload.

## Uninstall

```sh
rm ~/.local/bin/devhost
rm -rf ~/.config/devhost ~/.local/state/devhost "$(brew --prefix)/etc/caddy.d/devhost.caddy"
caddy reload --config "$(brew --prefix)/etc/Caddyfile"
```

## License

MIT
