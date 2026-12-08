export interface ServiceCommand {
  name: string;
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export interface LauncherOptions {
  builds: ServiceCommand[];
  engine: ServiceCommand;
  web: ServiceCommand;
  enginePort: number;
  webPort: number;
  engineReadyMs?: number;
  webReadyMs?: number;
  shutdownMs?: number;
  log?: (message: string) => void;
  onReady?: (signal: AbortSignal) => Promise<void>;
}

export function engineAddress(value?: string): { port: number; url: string };
export function runLauncher(options: LauncherOptions): Promise<number>;
