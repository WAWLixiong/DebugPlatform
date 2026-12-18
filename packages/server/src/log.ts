const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

type Level = keyof typeof LEVELS;

function stamp(): string {
  return new Date().toISOString();
}

function write(level: Level, args: unknown[]): void {
  const min = (process.env.PLATFORM_LOG_LEVEL as Level | undefined) ?? "info";
  if (LEVELS[level] < (LEVELS[min] ?? LEVELS.info)) return;
  const line = `[${stamp()}] [${level.toUpperCase()}] ${args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
    .join(" ")}`;
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (...args: unknown[]) => write("debug", args),
  info: (...args: unknown[]) => write("info", args),
  warn: (...args: unknown[]) => write("warn", args),
  error: (...args: unknown[]) => write("error", args),
};
