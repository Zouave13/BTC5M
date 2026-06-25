import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class Logger {
  private static logFile: string | null = null;

  static configureFile(file: string | null): void {
    if (!file) {
      Logger.logFile = null;
      return;
    }
    const resolved = path.resolve(file);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    Logger.logFile = resolved;
  }

  constructor(
    private readonly level: LogLevel = "info",
    private readonly context: Record<string, unknown> = {},
  ) {}

  child(context: Record<string, unknown>): Logger {
    return new Logger(this.level, { ...this.context, ...context });
  }

  debug(message: string, data: Record<string, unknown> = {}): void {
    this.write("debug", message, data);
  }

  info(message: string, data: Record<string, unknown> = {}): void {
    this.write("info", message, data);
  }

  warn(message: string, data: Record<string, unknown> = {}): void {
    this.write("warn", message, data);
  }

  error(message: string, data: Record<string, unknown> = {}): void {
    this.write("error", message, data);
  }

  private write(level: LogLevel, message: string, data: Record<string, unknown>): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const payload = {
      ts: new Date().toISOString(),
      level,
      message,
      ...this.context,
      ...data,
    };
    const line = JSON.stringify(payload);
    if (level === "error" || level === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }
    if (Logger.logFile) {
      fs.appendFileSync(Logger.logFile, `${line}\n`);
    }
  }
}
