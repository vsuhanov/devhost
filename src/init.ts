import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { globToRegExp, paths, type AppConfig, type RouteRule } from "./config.ts";
import { describeEnv, describeRule, discoverInstance, hostFor, relativeDir, ruleMatches, type Listener } from "./discover.ts";
import { envDifferences, nameSources, suggest, tilde, worktreePatterns, worktrees, type Suggestion, type Target } from "./setup.ts";

function sanitize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

function shorten(command: string, width = 100): string {
  if (command.length <= width) return command;
  const head = Math.floor(width / 3);
  return `${command.slice(0, head)}…${command.slice(command.length - (width - head - 1))}`;
}

export type InitOutcome = "written" | "planned" | "unchanged" | "cancelled";

export interface InitOptions {
  yes?: boolean;
  dryRun?: boolean;
  name?: string;
  domain?: string;
  match?: string[];
}

interface Session {
  auto: boolean;
  dryRun: boolean;
  out: (text?: string) => void;
  ask: (question: string, fallback: string) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
}

async function session(options: InitOptions, work: (session: Session) => Promise<InitOutcome>): Promise<InitOutcome> {
  const out = (text = "") => process.stdout.write(`${text}\n`);
  const auto = Boolean(options.yes || options.dryRun);
  const dryRun = Boolean(options.dryRun);
  if (auto) {
    const ask = async (question: string, fallback: string) => {
      out(`${question}: ${fallback}`);
      return fallback;
    };
    const confirm = async (question: string) => {
      out(`${question} yes`);
      return true;
    };
    return work({ auto, dryRun, out, ask, confirm });
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question: string, fallback: string) => (await rl.question(`${question} [${fallback}]: `)).trim() || fallback;
  const confirm = async (question: string) => !["n", "no"].includes((await rl.question(`${question} [Y/n]: `)).trim().toLowerCase());
  try {
    return await work({ auto, dryRun, out, ask, confirm });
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
  s.out("and, when it names them, whose working directory is that folder of the worktree and whose");
  s.out("environment has those variables (KEY= means unset or empty).");
  s.out(`Enter keeps the suggestion, "-" leaves the process out. {instance} becomes the worktree name.`);
}

function wrap(text: string, indent: string): string[] {
  const width = Math.max(40, (process.stdout.columns ?? 100) - indent.length);
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = "";
    }
    for (let rest = line ? `${line} ${word}` : word; ; rest = rest.slice(width)) {
      if (rest.length <= width) {
        line = rest;
        break;
      }
      lines.push(rest.slice(0, width));
    }
  }
  if (line) lines.push(line);
  return lines.map((part) => `${indent}${part}`);
}

function clip(value: string, width = 70): string {
  return value.length > width ? `${value.slice(0, width - 1)}…` : value;
}

function showDifferences(s: Session, listener: Listener, lookalikes: Listener[]) {
  for (const other of lookalikes) {
    s.out(`  looks like :${other.port} (pid ${other.pid}); this one differs by:`);
    const mine = listener.command.split(/\s+/);
    const theirs = new Set(other.command.split(/\s+/));
    const args = mine.filter((arg) => !theirs.has(arg));
    if (args.length) s.out(`    arguments  ${clip(args.join(" "))}`);
    const keys = envDifferences(listener, [other]);
    for (const key of keys.slice(0, 12)) {
      const value = listener.env[key];
      s.out(`    ${key}=${value ? clip(value) : "(unset)"}${other.env[key] ? `   there: ${clip(other.env[key], 40)}` : ""}`);
    }
    if (keys.length > 12) s.out(`    and ${keys.length - 12} more variables`);
  }
}

function parseEnv(text: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const pair of text.split(",").map((item) => item.trim()).filter(Boolean)) {
    const equals = pair.indexOf("=");
    if (equals <= 0) return undefined;
    env[pair.slice(0, equals).trim()] = pair.slice(equals + 1).trim();
  }
  return env;
}

function formatEnv(env: Record<string, string> = {}): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
}

async function askRule(
  s: Session,
  root: string,
  { listener, rule, lookalikes }: Suggestion,
  hostOk: (host: string) => Promise<boolean>,
): Promise<RouteRule | undefined> {
  const dir = relativeDir(listener.cwd, root);
  s.out();
  s.out(`  :${listener.port}  pid ${listener.pid}${dir === "." ? "" : `  in ${dir}`}`);
  for (const line of wrap(listener.command, "    ")) s.out(line);
  showDifferences(s, listener, lookalikes);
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
  let env: Record<string, string> = {};
  if (lookalikes.length || rule.env) {
    for (;;) {
      const answer = await s.ask(`    environment (KEY=value, "-" for none)`, formatEnv(rule.env) || "-");
      const parsed = answer === "-" ? {} : parseEnv(answer);
      if (!parsed) {
        s.out("    write it as KEY=value, separated by commas");
        continue;
      }
      const wrong = Object.entries(parsed).find(([key, value]) => (listener.env[key] ?? "") !== value);
      if (!wrong) {
        env = parsed;
        break;
      }
      s.out(`    this process has ${wrong[0]}=${listener.env[wrong[0]] ?? ""}`);
    }
  }
  let host: string;
  do host = await s.ask("    hostname", rule.host);
  while (!(await hostOk(host)));
  return {
    command,
    ...(folder === "*" ? {} : { dir: folder }),
    ...(Object.keys(env).length ? { env } : {}),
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
  if (s.dryRun) {
    s.out("Dry run, nothing written.");
    return "planned";
  }
  if (!(await s.confirm("Write it?"))) return "cancelled";
  mkdirSync(paths.apps, { recursive: true });
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  s.out(`Wrote ${tilde(file)}.`);
  return "written";
}

export function init(group: Target, all: Listener[], options: InitOptions = {}): Promise<InitOutcome> {
  return session(options, async (s) => {
    s.out(`Processes listening in ${tilde(group.root)}:`);
    s.out();
    for (const listener of group.listeners) s.out(`  :${listener.port}  ${shorten(listener.command)}`);
    s.out();

    const sources = nameSources(group);
    s.out("Name suggestions, best first:");
    for (const source of sources) s.out(`  ${source.name}  (${source.from})`);
    let name = sanitize(options.name ?? "") || sources[0]?.name || "app";
    for (;;) {
      name = sanitize(await s.ask("App name", name));
      if (!name) continue;
      if (!existsSync(join(paths.apps, `${name}.json`))) break;
      if (s.auto) throw new Error(`${tilde(join(paths.apps, `${name}.json`))} already exists; pass another --name or add these folders to its "match"`);
      s.out(`  ${name}.json already exists; pick another name or add these folders to its "match" by hand.`);
    }
    const domain = await s.ask("Domain", options.domain ?? `${name}.test`);
    const match = (await s.ask("Instance folders", (options.match ?? worktreePatterns(group)).join(", ")))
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

export function update(app: AppConfig, group: Target, all: Listener[], options: InitOptions = {}): Promise<InitOutcome> {
  return session(options, async (s) => {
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
      const avoid = s.auto ? new Set([...taken, ...app.routes.map((rule) => rule.host)]) : taken;
      for (const suggestion of suggest(group, unrouted, avoid)) {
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
        const marks = Object.entries(rule.env ?? {}).filter(([, value]) => value);
        for (const [position, other] of routes.entries()) {
          if (other === rule || !ruleMatches(other, suggestion.listener, group.root)) continue;
          const pid = routed(other)?.pid;
          const holder = group.listeners.find((listener) => listener.pid === pid);
          const fence = Object.fromEntries(marks.filter(([key]) => !(key in (other.env ?? {})) && !holder?.env[key]).map(([key]) => [key, ""]));
          if (!Object.keys(fence).length) continue;
          const question = `    the rule for "${describeRule(other)}" (${other.host}) can also pick this process. Restrict it to ${describeEnv(fence)}?`;
          if (await s.confirm(question)) routes[position] = {
              command: other.command,
              ...(other.dir ? { dir: other.dir } : {}),
              env: { ...other.env, ...fence },
              host: other.host,
              ...(other.hostHeader ? { hostHeader: other.hostHeader } : {}),
            };
        }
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
