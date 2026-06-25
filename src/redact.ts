const SECRET_KEYS = [
  "PRIVATE_KEY",
  "POLYMARKET_API_KEY",
  "POLYMARKET_API_SECRET",
  "POLYMARKET_API_PASSPHRASE",
  "TELEGRAM_BOT_TOKEN",
] as const;

export function installConsoleRedaction(): void {
  const originalError = console.error.bind(console);
  const originalLog = console.log.bind(console);

  console.error = (...args: unknown[]) => originalError(...args.map(redactValue));
  console.log = (...args: unknown[]) => originalLog(...args.map(redactValue));
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (!value || typeof value !== "object") return value;
  try {
    return JSON.parse(redactString(JSON.stringify(value))) as unknown;
  } catch {
    return value;
  }
}

function redactString(input: string): string {
  let output = input;
  for (const key of SECRET_KEYS) {
    const secret = process.env[key];
    if (secret && secret.length >= 6) {
      output = output.split(secret).join("***REDACTED***");
    }
  }
  output = output.replace(/(POLY_API_KEY["':\s]+)[^"',\s}]+/g, "$1***REDACTED***");
  output = output.replace(/(POLY_PASSPHRASE["':\s]+)[^"',\s}]+/g, "$1***REDACTED***");
  output = output.replace(/(POLY_SIGNATURE["':\s]+)[^"',\s}]+/g, "$1***REDACTED***");
  return output;
}
