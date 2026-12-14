import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { CopilotModel } from "../auth/state";
import { loadConfig } from "../config/loader";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon-xhigh";
export const ANTIGRAVITY_MODEL_LABEL = "Gemini 4 Neon (XHigh)";
export const ANTIGRAVITY_SETTINGS_PATH = [".gemini", "antigravity-cli", "settings.json"] as const;

const NEON_CUSTOM_MODEL_ID = "gemini-4-neon-1m";
const NEON_CUSTOM_MODEL = {
  maxTokens: 1_048_576,
  modelFeatures: {
    supportsAudio: false,
    supportsImages: true,
    supportsPdf: true,
    supportsThinking: true,
    supportsToolCalls: true,
    supportsVideo: false,
    zeroShotCapable: true,
  },
  modelName: "gemini-api://gemini-4-neon",
  label: "Gemini 4 Neon 1M",
};
const NEON_ARGS = `--model ${NEON_CUSTOM_MODEL_ID} --effort xhigh --dangerously-skip-permissions`;

const GEMINI_EFFORT_LABELS = { xhigh: "XHigh", high: "High", medium: "Medium", low: "Low" };
const HIGH_EFFORTS = ["high", "medium", "low"] as const;
const XHIGH_EFFORTS = ["xhigh", ...HIGH_EFFORTS] as const;

// agy saves the built-in model's display label, including its effort.
const BUILTIN_GEMINI_MODELS = [
  ["gemini-4-neon", "Gemini 4 Neon", XHIGH_EFFORTS],
  ["gemini-4-carbon", "Gemini 4 Carbon", HIGH_EFFORTS],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", XHIGH_EFFORTS],
  ["gemini-4-argon", "Gemini 4 Argon", HIGH_EFFORTS],
  ["gemini-3.8-flash", "Gemini 3.8 Flash", HIGH_EFFORTS],
  ["gemini-3.7-flash", "Gemini 3.7 Flash", HIGH_EFFORTS],
  ["gemini-3.6-flash", "Gemini 3.6 Flash", HIGH_EFFORTS],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro", ["high", "low"]],
] as const;

export function antigravityModelLabels(catalog: CopilotModel[]): string[] {
  return BUILTIN_GEMINI_MODELS.flatMap(([id, name, efforts]) => {
    const model = catalog.find((entry) => entry?.id === id);
    if (!model || (model.supported_endpoints && !model.supported_endpoints.includes("/chat/completions"))) {
      return [];
    }

    const supported = model.capabilities?.supports?.reasoning_effort;
    const effort = efforts.find((level) => supported?.includes(level)) ?? efforts[0];
    return [`${name} (${GEMINI_EFFORT_LABELS[effort]})`];
  });
}

export async function fetchAntigravityModelLabels(baseUrl: string): Promise<string[] | null> {
  try {
    const response = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    const { data } = (await response.json()) as { data?: CopilotModel[] };
    return Array.isArray(data) ? antigravityModelLabels(data) : null;
  } catch {
    return null;
  }
}

function buildAntigravityEnv(baseUrl: string): Record<string, string> {
  return {
    GEMINI_API_KEY: "copilot-proxy",
    GOOGLE_GEMINI_BASE_URL: baseUrl,
  };
}

function quoteShell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function quotePowerShell(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

export function formatAntigravityEnvironmentCommands(
  baseUrl: string,
  windows: boolean,
  model = ANTIGRAVITY_MODEL_LABEL,
): string {
  const env = buildAntigravityEnv(baseUrl);
  const neon = model === ANTIGRAVITY_MODEL_LABEL;
  if (neon) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "800K";

  const lines = Object.entries(env).map(([key, value]) => windows
    ? `$env:${key} = ${quotePowerShell(value)}`
    : `export ${key}=${quoteShell(value)}`);
  if (neon) {
    lines.push(windows ? `function agy { & agy.exe ${NEON_ARGS} @args }` : `alias agy='agy ${NEON_ARGS}'`);
  }
  const shell = windows ? "Windows PowerShell" : "Bash or Zsh";
  return [
    `Run these commands in ${shell} before starting agy.`,
    "",
    ...lines,
    "",
    "Run agy in the same terminal.",
  ].join("\n");
}

export function writeAntigravityConfig(paths: string[], model = ANTIGRAVITY_MODEL_LABEL): string[] {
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
      model,
      ...(model === ANTIGRAVITY_MODEL_LABEL && {
        customModelsConfig: {
          ...settings.customModelsConfig,
          customModels: {
            ...settings.customModelsConfig?.customModels,
            [NEON_CUSTOM_MODEL_ID]: NEON_CUSTOM_MODEL,
          },
        },
      }),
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
