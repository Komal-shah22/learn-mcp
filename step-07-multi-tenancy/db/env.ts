import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Tiny .dev.vars reader for the Node-side scripts (migrations, seeding and RLS
 * verification). The Worker itself receives env vars from Wrangler, not this.
 * Values from the real environment win over .dev.vars.
 */
export function loadDevVars(): Record<string, string> {
  const out: Record<string, string> = {};
  const devVarsPath = resolve(process.cwd(), ".dev.vars");
  if (!existsSync(devVarsPath)) return out;

  for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const equals = trimmed.indexOf("=");
    if (equals === -1) continue;

    const key = trimmed.slice(0, equals).trim();
    let value = trimmed.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }

  return out;
}

export function getEnvValue(name: string): string | undefined {
  const fromProcess = process.env[name];
  if (fromProcess && fromProcess.trim().length > 0) return fromProcess.trim();
  return loadDevVars()[name];
}

export function requireEnv(name: string): string {
  const value = getEnvValue(name);
  if (!value) {
    throw new Error(
      `${name} is not set. Add it to .dev.vars or export it in your shell.`
    );
  }
  return value;
}
