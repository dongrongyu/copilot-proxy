import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, dirname } from "path";
import { loadConfig } from "../config/loader";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon-xhigh";
export const ANTIGRAVITY_MODEL_LABEL = "Gemini 4 Neon (XHigh)";
export const ANTIGRAVITY_SETTINGS_PATH = [".gemini", "antigravity-cli", "settings.json"] as const;

function buildAntigravityEnv(baseUrl: string): Record<string, string> {
  return {
    GEMINI_API_KEY: "copilot-proxy",
    GOOGLE_GEMINI_BASE_URL: baseUrl,
  };
}

function quoteShell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function formatAntigravityEnvironmentCommands(baseUrl: string, windows: boolean): string {
  const env = Object.entries(buildAntigravityEnv(baseUrl));
  if (windows) {
    return [
      "Run these commands in Windows PowerShell to set the environment for your Windows user.",
      ...env.map(([key, value]) =>
        `[Environment]::SetEnvironmentVariable('${key}', '${value.replaceAll("'", "''")}', 'User')`
      ),
      "Restart Windows Terminal, then run agy.",
    ].join("\n");
  }

  const bash = basename(process.env.SHELL ?? "") === "bash";
  const profile = bash ? "$HOME/.bashrc" : "${ZDOTDIR:-$HOME}/.zshrc";
  const alternate = bash ? "${ZDOTDIR:-$HOME}/.zshrc" : "$HOME/.bashrc";
  const assignments = env.map(([key, value]) => `${key}=${quoteShell(value)}`).join(" ");
  return [
    `Run this command in ${bash ? "Bash" : "Zsh"} to set the environment for agy. Use "${alternate}" for ${bash ? "Zsh" : "Bash"}.`,
    `cat >> "${profile}" <<'COPILOT_PROXY_AGY'`,
    "",
    "# Copilot Proxy for Antigravity CLI",
    "unalias agy 2>/dev/null || true",
    "agy() {",
    `  ${assignments} command agy "$@"`,
    "}",
    "COPILOT_PROXY_AGY",
    `Open a new terminal or run source "${profile}", then run agy.`,
  ].join("\n");
}

export function writeAntigravityConfig(paths: string[]): string[] {
  const updates = paths.map((path) => {
    const existing = existsSync(path) ? readFileSync(path, "utf-8") : "{}";
    const settings = JSON.parse(existing.replace(/^\uFEFF/, ""));
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error(`Expected a JSON object in ${path}`);
    }
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const updated = JSON.stringify({
      ...settings,
      modelProvider: "gemini",
      model: ANTIGRAVITY_MODEL_LABEL,
    }, null, 2).replaceAll("\n", eol) + eol;
    return { path, existing, updated };
  });

  for (const { path, existing, updated } of updates) {
    if (updated === existing) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, updated, "utf-8");
  }
  return paths;
}

export function antigravityCommand(
  args: string[],
  options: { baseUrl?: string; model: string },
): void {
  const config = loadConfig();
  const baseUrl = options.baseUrl ?? `http://${config.address}:${config.port}`;
  const result = spawnSync(
    "agy",
    ["--settings", '{"modelProvider":"gemini"}', "--model", options.model, ...args],
    {
      env: {
        ...process.env,
        ...buildAntigravityEnv(baseUrl),
      },
      stdio: "inherit",
    },
  );

  if (result.error) {
    const error = result.error as NodeJS.ErrnoException;
    console.error(error.code === "ENOENT"
      ? "Antigravity CLI (agy) was not found on PATH."
      : `Failed to start Antigravity CLI: ${error.message}`);
  }
  process.exitCode = result.status ?? 1;
}
