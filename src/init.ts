import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { globToRegExp, paths, type AppConfig, type RouteRule } from "./config.ts";
import { describeRule, discoverInstance, hostFor, relativeDir, type Listener } from "./discover.ts";
import { nameSources, suggest, tilde, worktreePatterns, worktrees, type Suggestion, type Target } from "./setup.ts";

function sanitize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

function shorten(command: string, width = 100): string {
  if (command.length <= width) return command;
  const head = Math.floor(width / 3);
  return `${command.slice(0, head)}…${command.slice(command.length - (width - head - 1))}`;
}

export type InitOutcome = "written" | "unchanged" | "cancelled";

interface Session {
  out: (text?: string) => void;
  ask: (question: string, fallback: string) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
}

async function session(work: (session: Session) => Promise<InitOutcome>): Promise<InitOutcome> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const out = (text = "") => process.stdout.write(`${text}\n`);
  const ask = async (question: string, fallback: string) => (await rl.question(`${question} [${fallback}]: `)).trim() || fallback;
  const confirm = async (question: string) => !["n", "no"].includes((await rl.question(`${question} [Y/n]: `)).trim().toLowerCase());
  try {
    return await work({ out, ask, confirm });
  } catch (error) {
    if ((error as { code?: string }).code !== "ABORT_ERR") throw error;
    out();
    out("Cancelled, nothing written.");
    return "cancelled";
  } finally {
    rl.close();
  }
}

function explainRules(s: Session) {
  s.out("One rule per process. A rule matches a process whose command line contains its text,");
  s.out("and, when it names a folder, whose working directory is that folder of the worktree.");
  s.out(`Enter keeps the suggestion, "-" leaves the process out. {instance} becomes the worktree name.`);
}

async function askRule(
  s: Session,
  root: string,
  { listener, rule }: Suggestion,
  hostOk: (host: string) => Promise<boolean>,
): Promise<RouteRule | undefined> {
  const dir = relativeDir(listener.cwd, root);
  s.out();
  s.out(`  :${listener.port}  ${shorten(listener.command, 90)}`);
  if (dir !== ".") s.out(`  in ${dir}`);
  let command: string;
  for (;;) {
    command = await s.ask("    command contains", rule.command);
    if (command === "-" || listener.command.includes(command)) break;
    s.out("    that text isn't in this process's command line");
  }
  if (command === "-") return undefined;
  let folder = "*";
  if (dir !== ".") {
    for (;;) {
      folder = await s.ask(`    running in ("*" for any folder)`, rule.dir ?? dir);
      if (folder === "*" || folder === dir) break;
      s.out(`    this process runs in ${dir}`);
    }
  }
  let host: string;
  do host = await s.ask("    hostname", rule.host);
  while (!(await hostOk(host)));
  return {
    command,
    ...(folder === "*" ? {} : { dir: folder }),
    host,
    ...(rule.hostHeader && command === rule.command ? { hostHeader: rule.hostHeader } : {}),
  };
}

function preview(s: Session, app: AppConfig, root: string, all: Listener[]) {
  const result = discoverInstance(app, root, all);
  s.out();
  s.out(`For this folder (instance "${result.instance}") that gives:`);
  for (const route of result.routes) s.out(`  https://${route.host}  →  ${route.upstream}`);
  if (!app.match.some((pattern) => pattern.test(root))) {
    s.out(`  Warning: ${tilde(root)} matches none of the folder patterns, so it won't be picked up.`);
  }
}

async function write(s: Session, file: string, body: object): Promise<InitOutcome> {
  s.out();
  s.out(`${tilde(file)}:`);
  s.out(JSON.stringify(body, null, 2));
  if (!(await s.confirm("Write it?"))) return "cancelled";
  mkdirSync(paths.apps, { recursive: true });
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  s.out(`Wrote ${tilde(file)}.`);
  return "written";
}

export function init(group: Target, all: Listener[]): Promise<InitOutcome> {
  return session(async (s) => {
    s.out(`Processes listening in ${tilde(group.root)}:`);
    s.out();
    for (const listener of group.listeners) s.out(`  :${listener.port}  ${shorten(listener.command)}`);
    s.out();

    const sources = nameSources(group);
    s.out("Name suggestions, best first:");
    for (const source of sources) s.out(`  ${source.name}  (${source.from})`);
    let name = sources[0]?.name ?? "app";
    for (;;) {
      name = sanitize(await s.ask("App name", name));
      if (!name) continue;
      if (!existsSync(join(paths.apps, `${name}.json`))) break;
      s.out(`  ${name}.json already exists; pick another name or add these folders to its "match" by hand.`);
    }
    const domain = await s.ask("Domain", `${name}.test`);
    const match = (await s.ask("Instance folders", worktreePatterns(group).join(", ")))
      .split(",")
      .map((pattern) => pattern.trim())
      .filter(Boolean);

    s.out();
    explainRules(s);
    const rules: RouteRule[] = [];
    for (const suggestion of suggest(group)) {
      const rule = await askRule(s, group.root, suggestion, async (host) => {
        if (!rules.some((other) => other.host === host)) return true;
        s.out(`    another rule already has ${host}`);
        return false;
      });
      if (rule) rules.push(rule);
    }
    if (!rules.length) {
      s.out("No rules, nothing written.");
      return "cancelled";
    }

    preview(s, { name, domain, patterns: match, match: match.map(globToRegExp), routes: rules }, group.root, all);
    return write(s, join(paths.apps, `${name}.json`), { domain, match, routes: rules });
  });
}

export function update(app: AppConfig, group: Target, all: Listener[]): Promise<InitOutcome> {
  return session(async (s) => {
    const file = app.file ?? join(paths.apps, `${app.name}.json`);
    s.out(`${tilde(group.root)} belongs to ${app.name} (${tilde(file)}); checking it against what's here.`);

    let match = app.patterns;
    const uncovered = worktrees(group).filter((path) => !app.match.some((pattern) => pattern.test(path)));
    s.out();
    if (uncovered.length) {
      s.out("Worktrees of this repository that no folder pattern matches:");
      for (const path of uncovered) s.out(`  ${tilde(path)}`);
      const proposed = worktreePatterns(group).filter(
        (pattern) => !match.includes(pattern) && uncovered.some((path) => globToRegExp(pattern).test(path)),
      );
      const added = (await s.ask(`Folder patterns to add ("-" for none)`, proposed.join(", ") || "-"))
        .split(",")
        .map((pattern) => pattern.trim())
        .filter((pattern) => pattern && pattern !== "-" && !match.includes(pattern));
      match = [...match, ...added];
    } else {
      s.out("Every worktree of this repository matches a folder pattern.");
    }

    const current = discoverInstance(app, group.root, all);
    const routed = (rule: RouteRule) => current.routes.find((route) => route.host === hostFor(app, rule.host, current.instance));
    s.out();
    s.out(`Rules, checked against what's running in instance "${current.instance}":`);
    for (const rule of app.routes) {
      const route = routed(rule);
      s.out(
        route
          ? `  https://${route.host}  →  ${route.upstream}  (${describeRule(rule)})`
          : `  ${rule.host}  ←  ${describeRule(rule)}: nothing running here matches`,
      );
    }

    const routedPids = new Set(current.routes.map((route) => route.pid));
    const unrouted = group.listeners.filter(
      (listener, index, list) => !routedPids.has(listener.pid) && list.findIndex((other) => other.pid === listener.pid) === index,
    );
    const taken = new Set(app.routes.filter((rule) => routed(rule)).map((rule) => rule.host));
    const routes = [...app.routes];
    s.out();
    if (!unrouted.length) {
      s.out(group.listeners.length ? "Every process listening here has a route." : "Nothing is listening here right now.");
    } else {
      s.out(`${unrouted.length} process${unrouted.length > 1 ? "es" : ""} listening here without a route.`);
      explainRules(s);
      for (const suggestion of suggest(group, unrouted, taken)) {
        const rule = await askRule(s, group.root, suggestion, async (host) => {
          if (taken.has(host)) {
            s.out(`    ${host} is already in use here`);
            return false;
          }
          const old = routes.find((other) => other.host === host);
          return !old || s.confirm(`    that replaces the rule for "${describeRule(old)}", which matches nothing here. Replace it?`);
        });
        if (!rule) continue;
        taken.add(rule.host);
        const index = routes.findIndex((other) => other.host === rule.host);
        if (index >= 0) routes[index] = rule;
        else routes.push(rule);
      }
    }

    if (match === app.patterns && JSON.stringify(routes) === JSON.stringify(app.routes)) {
      s.out();
      s.out("Nothing to change.");
      return "unchanged";
    }

    preview(s, { ...app, patterns: match, match: match.map(globToRegExp), routes }, group.root, all);
    const raw = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    return write(s, file, { ...raw, match, routes });
  });
}
