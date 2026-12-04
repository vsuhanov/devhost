import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";
import type { AppConfig, RouteRule } from "./config.ts";

export interface Listener {
  pid: number;
  port: number;
  upstream: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
}

export interface Route {
  host: string;
  upstream: string;
  hostHeader?: "upstream";
  rule?: string;
  pid?: number;
  process?: string;
}

export interface Instance {
  app: string;
  instance: string;
  source: "auto" | "manual";
  dir?: string;
  branch?: string;
  routes: Route[];
}

export function run(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    return String((error as { stdout?: string }).stdout ?? "");
  }
}

function upstreamFor(hosts: Set<string>, port: number): string {
  if (hosts.has("*") || hosts.has("0.0.0.0") || hosts.has("127.0.0.1")) return `127.0.0.1:${port}`;
  if (hosts.has("[::1]") || hosts.has("[::]")) return `[::1]:${port}`;
  return `localhost:${port}`;
}

export function listeners(): Listener[] {
  const sockets = new Map<string, { pid: number; port: number; hosts: Set<string> }>();
  let pid = 0;
  for (const line of run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"]).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    const name = line.slice(1);
    const colon = name.lastIndexOf(":");
    const port = Number(name.slice(colon + 1));
    const key = `${pid}:${port}`;
    const socket = sockets.get(key) ?? { pid, port, hosts: new Set<string>() };
    socket.hosts.add(name.slice(0, colon));
    sockets.set(key, socket);
  }

  const pids = [...new Set([...sockets.values()].map((socket) => socket.pid))];
  if (pids.length === 0) return [];

  const cwds = new Map<number, string>();
  pid = 0;
  for (const line of run("lsof", ["-a", "-d", "cwd", "-F", "pn", "-p", pids.join(",")]).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n")) cwds.set(pid, line.slice(1));
  }

  const commands = new Map<number, string>();
  for (const line of run("ps", ["-ww", "-o", "pid=,command=", "-p", pids.join(",")]).split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) commands.set(Number(match[1]), match[2] ?? "");
  }

  const environments = new Map<number, Record<string, string>>();
  for (const line of run("ps", ["eww", "-o", "pid=,command=", "-p", pids.join(",")]).split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = commands.get(pid) ?? "";
    const rest = match[2]?.startsWith(command) ? match[2].slice(command.length) : "";
    const env: Record<string, string> = {};
    for (const pair of rest.trim().split(/ (?=[A-Za-z_][A-Za-z0-9_]*=)/)) {
      const equals = pair.indexOf("=");
      if (equals > 0) env[pair.slice(0, equals)] = pair.slice(equals + 1);
    }
    environments.set(pid, env);
  }

  return [...sockets.values()].map(({ pid, port, hosts }) => ({
    pid,
    port,
    upstream: upstreamFor(hosts, port),
    command: commands.get(pid) ?? "",
    cwd: cwds.get(pid) ?? "",
    env: environments.get(pid) ?? {},
  }));
}

export function findRoot(app: AppConfig, path: string): string | undefined {
  for (let dir = path; dir && dir !== "/"; dir = dirname(dir)) {
    if (app.match.some((pattern) => pattern.test(dir))) return dir;
  }
  return undefined;
}

function sanitize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

export function describeWorktree(root: string): { instance: string; branch?: string } {
  const common = run("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const branch = run("git", ["-C", root, "branch", "--show-current"]).trim() || undefined;
  if (!common) return { instance: sanitize(basename(root)), branch };
  const mainRoot = basename(common) === ".git" ? dirname(common) : common;
  if (mainRoot === root) return { instance: "main", branch };
  const prefix = `${basename(mainRoot)}-`;
  const name = basename(root);
  return { instance: sanitize(name.startsWith(prefix) ? name.slice(prefix.length) : name), branch };
}

export function relativeDir(cwd: string, root: string): string {
  return cwd === root ? "." : cwd.slice(root.length + 1);
}

export function ruleMatches(rule: RouteRule, listener: Listener, root: string): boolean {
  if (!listener.command.includes(rule.command)) return false;
  if (Object.entries(rule.env ?? {}).some(([key, value]) => (listener.env[key] ?? "") !== value)) return false;
  return !rule.dir || rule.dir.replace(/^\.\/(?=.)/, "").replace(/\/+$/, "") === relativeDir(listener.cwd, root);
}

export function describeEnv(env: Record<string, string> = {}): string {
  return Object.entries(env)
    .map(([key, value]) => (value ? `${key}=${value}` : `no ${key}`))
    .join(", ");
}

export function describeRule(rule: RouteRule): string {
  const env = describeEnv(rule.env);
  return `${rule.command}${rule.dir ? ` in ${rule.dir}` : ""}${env ? ` with ${env}` : ""}`;
}

export function hostFor(app: AppConfig, template: string, instance: string): string {
  return `${template.replaceAll("{instance}", instance)}.${app.domain}`;
}

export function discoverInstance(app: AppConfig, root: string, all: Listener[]): Instance {
  const { instance, branch } = describeWorktree(root);
  const inside = all
    .filter((listener) => listener.cwd === root || listener.cwd.startsWith(`${root}/`))
    .sort((a, b) => a.port - b.port);
  const used = new Set<Listener>();
  const routes: Route[] = [];
  for (const rule of app.routes) {
    const listener = inside.find((candidate) => !used.has(candidate) && ruleMatches(rule, candidate, root));
    if (!listener) continue;
    used.add(listener);
    routes.push({
      host: hostFor(app, rule.host, instance),
      upstream: listener.upstream,
      hostHeader: rule.hostHeader,
      rule: describeRule(rule),
      pid: listener.pid,
      process: listener.command,
    });
  }
  return { app: app.name, instance, source: "auto", dir: root, branch, routes };
}

export function discoverAll(apps: AppConfig[], all: Listener[]): Instance[] {
  const roots = new Map<string, AppConfig>();
  for (const listener of all) {
    for (const app of apps) {
      const root = findRoot(app, listener.cwd);
      if (root) roots.set(root, app);
    }
  }
  return [...roots]
    .map(([root, app]) => discoverInstance(app, root, all))
    .filter((instance) => instance.routes.length > 0);
}
