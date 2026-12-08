import { accessSync, constants } from "node:fs";
import path from "node:path";
import type { LauncherOptions } from "./launcher.mjs";

export const webOrigin = "http://127.0.0.1:3000";

export function isAppNavigation(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === webOrigin && !parsed.username && !parsed.password;
  }
  catch { return false; }
}

export function backendOptions(resources: string, userData: string, engine: { port: number; url: string }): LauncherOptions {
  if (!path.isAbsolute(resources) || !path.isAbsolute(userData)) throw new Error("Desktop resource and data directories must be absolute.");
  const java = path.join(resources, "java/bin/java");
  const node = path.join(resources, "node/bin/node");
  const jar = path.join(resources, "engine/pabumo-engine-0.1.0.jar");
  const server = path.join(resources, "web/apps/web/server.js");
  accessSync(java, constants.X_OK);
  accessSync(node, constants.X_OK);
  accessSync(jar, constants.R_OK);
  accessSync(server, constants.R_OK);
  const env = {
    NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: "3000",
    PABUMO_ENGINE_URL: engine.url, NEXT_TELEMETRY_DISABLED: "1",
    NODE_OPTIONS: "", NODE_PATH: "", JAVA_TOOL_OPTIONS: "", JDK_JAVA_OPTIONS: "", _JAVA_OPTIONS: "",
  };
  return {
    builds: [], enginePort: engine.port, webPort: 3000,
    engine: {
      name: "Java engine", command: java,
      args: ["-jar", jar, "--data-dir", path.join(userData, "engine-data"), "--port", String(engine.port)],
      cwd: userData, env,
    },
    web: { name: "Web UI", command: node, args: [server], cwd: path.dirname(server), env },
  };
}
