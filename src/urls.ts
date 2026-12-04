import type { AppConfig } from "./config.ts";
import { describeWorktree, findRoot, hostFor } from "./discover.ts";
import { loadManual } from "./sync.ts";

export interface Service {
  name: string;
  host: string;
  url: string;
}

export interface Located {
  app: AppConfig;
  instance: string;
  root: string;
  services: Service[];
}

function nameOf(label: string, instance: string): string {
  return label
    .split(".")
    .filter((part) => part && part !== instance)
    .join(".");
}

export function locate(apps: AppConfig[], dir: string): Located | undefined {
  for (const app of apps) {
    const root = findRoot(app, dir);
    if (!root) continue;
    const { instance } = describeWorktree(root);
    const services = new Map<string, Service>();
    for (const rule of app.routes) {
      const host = hostFor(app, rule.host, instance);
      services.set(host, { name: nameOf(rule.host.replaceAll("{instance}", ""), instance), host, url: `https://${host}` });
    }
    for (const entry of loadManual().filter((item) => item.app === app.name && item.instance === instance)) {
      for (const route of entry.routes) {
        const label = route.host.endsWith(`.${app.domain}`) ? route.host.slice(0, -app.domain.length - 1) : route.host;
        services.set(route.host, { name: nameOf(label, instance), host: route.host, url: `https://${route.host}` });
      }
    }
    return { app, instance, root, services: [...services.values()] };
  }
  return undefined;
}

export function findService(located: Located, name: string | undefined): Service | undefined {
  if (name === undefined) return located.services[0];
  const wanted = name.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return located.services.find(
    (service) =>
      service.name === wanted ||
      service.host === wanted ||
      service.host === `${wanted}.${located.app.domain}` ||
      service.host === hostFor(located.app, wanted, located.instance),
  );
}
