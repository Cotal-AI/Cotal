export function installFixtureSeat(options: {
  root: string;
  runtime: string;
  node: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  space: string;
  managerInstanceId?: string;
  echo?: boolean;
  seatBearerUrl?: string;
}): Promise<{
  spawn(instance?: string): Promise<{ pid: number }>;
  stop(instance?: string): Promise<void>;
}>;
