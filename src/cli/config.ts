import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { createInterface } from "readline";
import { execSync } from "child_process";
import { loadConfig } from "../config/loader";
import { initState, getState } from "../auth/state";
import { getGitHubToken } from "../auth/github-token";
import { ensureCopilotToken, fetchModels } from "../auth/copilot-token";
import { reverseModelName } from "../proxy/model-mapping";
import {
  ANTIGRAVITY_MODEL_LABEL,
  ANTIGRAVITY_SETTINGS_PATH,
  fetchAntigravityModelLabels,
  formatAntigravityEnvironmentCommands,
  writeAntigravityConfig,
} from "./antigravity";
import {
  CODEX_CATALOG_FILENAME,
  buildCodexCatalogForCopilot,
  type CodexModelCatalog,
  type PatchedCodexCatalog,
} from "./codex-catalog";

// Line-buffered stdin reader. A per-call readline.Interface loses buffered
// data on close(); a shared one throws ERR_USE_AFTER_CLOSE once stdin hits
// EOF (common with piped input). Instead, attach a single `line` listener,
// queue incoming lines, and hand them to pending prompt() calls. After EOF
// remaining prompts resolve with "" (accept defaults) instead of crashing.
let _rl: ReturnType<typeof createInterface> | null = null;
const _lineQueue: string[] = [];
const _waiters: Array<(value: string) => void> = [];
let _stdinEnded = false;

function initReadline() {
  if (_rl) return;
  _rl = createInterface({ input: process.stdin, output: process.stdout });
  _rl.on("line", (line) => {
    const trimmed = line.trim();
    const w = _waiters.shift();
    if (w) w(trimmed);
    else _lineQueue.push(trimmed);
  });
  _rl.on("close", () => {
    _stdinEnded = true;
    while (_waiters.length > 0) _waiters.shift()!("");
  });
}

export function closePrompt() {
  if (_rl) { _rl.close(); _rl = null; }
}

function prompt(question: string): Promise<string> {
  initReadline();
  process.stdout.write(question);
  return new Promise((resolve) => {
    if (_lineQueue.length > 0) resolve(_lineQueue.shift()!);
    else if (_stdinEnded) resolve("");
    else _waiters.push(resolve);
  });
}

/**
 * Detect Windows user home from WSL.
 * Tries wslvar+wslpath first, falls back to cmd.exe+wslpath.
 * Returns null if not in WSL or tools unavailable.
 *
 * All stderr is suppressed (`2>/dev/null` on the whole shell command, not just
 * the outer call) so missing tools like `wslvar` (wslu package) don't leak
 * errors to the user's terminal.
 *
 * Resolved paths are validated as absolute and existing — `wslpath ""` can
 * resolve to `"."` on some setups, which would otherwise be treated as a valid
 * home directory and produce relative `.claude/settings.json` paths.
 */
function getWindowsHomePath(): string | null {
  const isValidHome = (p: string): boolean =>
    !!p && p.startsWith("/") && existsSync(p);

  // Try wslvar (wslu package). Suppress stderr for the whole pipeline so
  // "wslvar: not found" doesn't leak to the user.
  try {
    const winProfile = execSync(
      'sh -c \'wslpath "$(wslvar USERPROFILE)"\' 2>/dev/null',
      { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (isValidHome(winProfile)) return winProfile;
  } catch {}

  // Fallback: cmd.exe (bundled with Windows; available in any WSL distro
  // with WSLInterop enabled). If cmd.exe isn't on PATH (e.g. stripped under
  // systemd user services), try the well-known System32 location directly.
  const cmdCandidates = ["cmd.exe", "/mnt/c/Windows/System32/cmd.exe"];
  for (const cmd of cmdCandidates) {
    try {
      const winPath = execSync(`${cmd} /c "echo %USERPROFILE%"`, {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().replace(/\r/g, "");
      // Guard against empty / unresolved variables (e.g. literal "%USERPROFILE%").
      if (!winPath || winPath.includes("%") || !/^[A-Za-z]:\\/.test(winPath)) {
        continue;
      }
      const wslPath = execSync(`wslpath "${winPath}"`, {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (isValidHome(wslPath)) return wslPath;
    } catch {}
  }

  return null;
}

/**
 * Filter and sort model names for display.
 * Removes non-chat models, sorts Claude first.
 */
export function filterAndSortModels(modelIds: string[]): string[] {
  return modelIds
    .filter((id) =>
      !id.startsWith("accounts/") &&
      !id.startsWith("text-embedding")
    )
    .sort((a, b) => {
      const aIsClaude = a.startsWith("claude-");
      const bIsClaude = b.startsWith("claude-");
      if (aIsClaude && !bIsClaude) return -1;
      if (!aIsClaude && bIsClaude) return 1;
      return a.localeCompare(b);
    });
}

/**
 * Compare two dotted version strings numerically (e.g. "4.8" > "4.10"? no:
 * 4.10 > 4.8). Returns >0 if a is newer, <0 if older, 0 if equal. Missing
 * segments count as 0 so "5" == "5.0".
 */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Pick the single "best" model for a client family from the available ids, so
 * Client Setup can default to the strongest option instead of the alphabetical
 * first. Rules (highest version wins within each):
 *   - claude : the newest Opus (e.g. claude-opus-4.8)
 *   - gpt    : the newest flagship GPT line, excluding lightweight / codex /
 *              dated / preview variants (e.g. gpt-6-astra)
 *   - gemini : the newest Pro (e.g. gemini-3.1-pro-preview)
 * Returns null when nothing in `ids` matches the family's preference, so callers
 * can fall back to their existing first-entry default.
 */
export function pickBestModel(
  family: "claude" | "gpt" | "gemini",
  ids: string[],
  catalog?: Array<{ id: string; model_picker_category?: string }>,
): string | null {
  const verOf = (id: string, re: RegExp): string | null => {
    const m = id.match(re);
    return m ? m[1]! : null;
  };

  if (family === "claude") {
    // Newest Opus by version number.
    const opus = ids
      .map((id) => ({ id, v: verOf(id, /^claude-opus-(\d+(?:\.\d+)?)/) }))
      .filter((x): x is { id: string; v: string } => x.v !== null);
    if (opus.length === 0) return null;
    return opus.sort((a, b) => compareVersions(b.v, a.v))[0]!.id;
  }

  if (family === "gpt") {
    // Prefer the catalog's "powerful" tier when available. The suffix fallback
    // keeps this pure helper useful to callers that only have ids, while still
    // distinguishing flagship named releases (Astra/Sol) from Luna/Terra.
    const fallbackTier: Record<string, number> = {
      "": 3,
      astra: 3,
      sol: 3,
      terra: 2,
      luna: 1,
    };
    const gpt = ids
      .map((id) => {
        const match = id.match(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z][a-z0-9-]*))?$/);
        if (!match || /(?:^|-)(?:mini|nano|codex|turbo|preview|picker|fast)(?:-|$)/.test(id)) {
          return null;
        }
        const category = catalog?.find((model) => model.id === id)?.model_picker_category;
        const tier = category === "powerful"
          ? 3
          : category === "versatile"
            ? 2
            : category === "lightweight"
              ? 1
              : (fallbackTier[match[2] ?? ""] ?? 0);
        return { id, v: match[1]!, tier };
      })
      .filter((item): item is { id: string; v: string; tier: number } => item !== null)
      .filter((item) => item.tier === 3);
    if (gpt.length === 0) return null;
    return gpt.sort((a, b) => compareVersions(b.v, a.v))[0]!.id;
  }

  // gemini: newest Pro (allow a trailing -preview etc.).
  const pro = ids
    .filter((id) => /^gemini-[\d.]+-pro\b/.test(id))
    .map((id) => ({ id, v: verOf(id, /^gemini-(\d+(?:\.\d+)?)-pro/)! }));
  if (pro.length === 0) return null;
  return pro.sort((a, b) => compareVersions(b.v, a.v))[0]!.id;
}

// Threshold for tagging a model as 1M-context in Claude Code config.
// Claude Code reads the `[1m]` suffix on ANTHROPIC_MODEL to raise its local
// context budget to 1M; without it Claude Code auto-compacts around 200k. We
// append it to any 1M-capable model — Claude or GPT alike. This is safe for
// non-Anthropic models because the marker never reaches the upstream wire
// request: `translateModelName` (src/proxy/model-mapping.ts) strips `[1m]`
// before matching, and the non-Claude request path builds headers via
// `getCopilotHeaders`, which sets neither `anthropic-version` nor forwards a
// client `anthropic-beta` header (only the Claude `/v1/messages` path, via
// `getAnthropicHeaders`, sends `anthropic-version`).
const ONE_M_CONTEXT_THRESHOLD = 1_000_000;

/**
 * Build the model id Claude Code should see — appends `[1m]` whenever the
 * catalog reports a context window of 1M+ tokens, regardless of vendor, so
 * Claude Code raises its context budget instead of auto-compacting at ~200k.
 *
 * Falls back to `reverseModelName` (which tags by `-1m` / `-1m-internal`
 * suffix) for any model not found in the catalog.
 */
export function claudeDisplayName(
  copilotId: string,
  catalog?: Array<{ id: string; vendor?: string; capabilities?: any }>,
): string {
  const entry = catalog?.find((m) => m.id === copilotId);
  if (!entry) return reverseModelName(copilotId);

  const ctx = entry.capabilities?.limits?.max_context_window_tokens;
  const has1M = typeof ctx === "number" && ctx >= ONE_M_CONTEXT_THRESHOLD;

  if (has1M) {
    return copilotId.endsWith("[1m]") ? copilotId : `${copilotId}[1m]`;
  }
  return copilotId;
}

// Endpoints that let Claude Code drive a model through this proxy. Claude
// models expose `/v1/messages` (+ `/chat/completions`); current GPT models
// expose `/responses` and/or `/chat/completions`.
//
// Requiring one of these is a positive-capability filter, NOT a liveness test.
// The gpt-4 era ids (gpt-4o, gpt-4.1, gpt-3.5-turbo, ...) advertise an EMPTY
// `supported_endpoints` array yet still answer on /chat/completions — they are
// simply too old to be described by the current catalog. They are kept out of
// the picker deliberately: they carry no declared endpoints, no reasoning-effort
// ladder, and no row in the token-billing price table (so usage would report as
// unpriced), and they predate the tool-use fidelity an agentic client needs.
const CLAUDE_CODE_MODEL_ENDPOINTS = ["/v1/messages", "/chat/completions", "/responses"];

/**
 * Whether Claude Code should be offered `id` through this proxy. The selected
 * id is written verbatim into ANTHROPIC_MODEL and passed through by the proxy,
 * so the test is: a Claude or GPT id whose catalog entry declares at least one
 * chat/response endpoint. Ids absent from the catalog, or whose entry declares
 * no endpoints, are excluded — see CLAUDE_CODE_MODEL_ENDPOINTS for why that is
 * a curation choice rather than a capability check.
 */
export function isClaudeCodeUsableModel(
  id: string,
  catalog?: Array<{ id: string; supported_endpoints?: string[] }>,
): boolean {
  if (!(id.startsWith("claude-") || id.startsWith("gpt-"))) return false;
  const entry = catalog?.find((m) => m.id === id);
  const endpoints = entry?.supported_endpoints ?? [];
  return CLAUDE_CODE_MODEL_ENDPOINTS.some((e) => endpoints.includes(e));
}

/**
 * Build the ordered model list the Claude Code config picker should offer.
 * `ids` must already be run through `filterAndSortModels` (Claude before
 * non-Claude). Keeps only ids Claude Code can run on (isClaudeCodeUsableModel),
 * then hoists the strongest Opus to index 0 so pressing Enter selects it.
 */
export function claudeCodeModelList(
  ids: string[],
  catalog?: Array<{ id: string; supported_endpoints?: string[] }>,
): string[] {
  let list = ids.filter((id) => isClaudeCodeUsableModel(id, catalog));
  const best = pickBestModel("claude", list);
  if (best) list = [best, ...list.filter((id) => id !== best)];
  return list;
}

/**
 * Build the Claude Code settings env object.
 */
export function buildClaudeEnv(baseUrl: string, model: string): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: "copilot-proxy",
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
  };
}

/**
 * Merge new env into existing settings, preserving other keys.
 */
export function mergeClaudeSettings(existing: any, env: Record<string, string>): any {
  const settings = { ...existing };
  settings.env = { ...(existing.env ?? {}), ...env };
  return settings;
}

export async function configCommand(target: string, options?: { output?: string }) {
  const config = loadConfig();
  const baseUrl = `http://${config.address}:${config.port}`;

  try {
    switch (target) {
      case "claude":
        await configClaude(baseUrl, options?.output);
        break;
      case "codex":
        await configCodex(baseUrl, options?.output);
        break;
      case "gemini":
        await configGemini(baseUrl, options?.output);
        break;
      case "antigravity":
        await configAntigravity(baseUrl, options?.output);
        break;
      case "all":
        await configClaude(baseUrl, options?.output);
        await configCodex(baseUrl, options?.output);
        await configGemini(baseUrl, options?.output);
        break;
      default:
        console.error(`Unknown target: ${target}. Use: claude, codex, gemini, antigravity, or all`);
        process.exit(1);
    }
  } finally {
    closePrompt();
  }
}

// ============================================================
// Codex TOML builders + merge (pure functions, exported for UT)
// ============================================================

const CODEX_PROVIDER_KEY = "copilot-proxy";
const AOAI_DEFAULT_API_VERSION = "2025-04-01-preview";

// Reasoning efforts ordered strongest → weakest. Whatever the Copilot
// `/models` endpoint advertises as supported, we pick the first one that
// appears in this list. Newer Opus models advertise `"max"` above `xhigh`;
// when a model supports it we use it, otherwise we fall through to xhigh.
const EFFORT_PRIORITY = ["max", "xhigh", "high", "medium", "low", "minimal", "none"];

/**
 * Pick the strongest reasoning effort from a `supported` array (as advertised
 * by Copilot's `capabilities.supports.reasoning_effort`). Returns null when
 * the model doesn't expose a reasoning_effort capability.
 */
export function pickMaxReasoningEffort(supported?: string[] | null): string | null {
  if (!supported || supported.length === 0) return null;
  for (const e of EFFORT_PRIORITY) {
    if (supported.includes(e)) return e;
  }
  return null;
}

/**
 * Build Codex TOML for Copilot Proxy mode.
 *
 * `supportedEfforts` is the model's `capabilities.supports.reasoning_effort`
 * array from the Copilot `/models` endpoint. The strongest entry is written
 * as `model_reasoning_effort`. If the model doesn't advertise any reasoning
 * efforts, that line is omitted entirely.
 */
export function buildCodexProxyToml(
  baseUrl: string,
  model: string,
  supportedEfforts?: string[] | null,
  modelCatalogJson?: string | null,
): string {
  const effort = pickMaxReasoningEffort(supportedEfforts);
  const effortLine = effort ? `model_reasoning_effort = "${effort}"\n` : "";
  const catalogLine = modelCatalogJson
    ? `model_catalog_json = "${modelCatalogJson}"\n`
    : "";
  return `approval_policy = "never"
sandbox_mode = "danger-full-access"
model_provider = "${CODEX_PROVIDER_KEY}"
model = "${model}"
${catalogLine}${effortLine}
[model_providers.${CODEX_PROVIDER_KEY}]
name = "Copilot Proxy"
base_url = "${baseUrl}/v1"
wire_api = "responses"
`;
}

export interface CodexAoaiOptions {
  baseUrl: string;
  model: string;
  envKey: string;
  apiVersion?: string;
}

/**
 * Build Codex TOML for Azure OpenAI mode.
 */
export function buildCodexAoaiToml(opts: CodexAoaiOptions): string {
  const apiVersion = opts.apiVersion ?? AOAI_DEFAULT_API_VERSION;
  return `approval_policy = "never"
sandbox_mode = "danger-full-access"
model_provider = "${CODEX_PROVIDER_KEY}"
model = "${opts.model}"
model_reasoning_effort = "xhigh"

[model_providers.${CODEX_PROVIDER_KEY}]
name = "AzureOpenAI"
base_url = "${opts.baseUrl}"
env_key = "${opts.envKey}"
query_params = { api-version = "${apiVersion}" }
wire_api = "responses"
`;
}

interface TomlBlocks {
  root: string[];
  sections: Map<string, string[]>;
  order: string[];
}

function parseTomlBlocks(text: string): TomlBlocks {
  const lines = text.split(/\r?\n/);
  const root: string[] = [];
  const sections = new Map<string, string[]>();
  const order: string[] = [];
  let current: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (current !== null) sections.set(current, currentLines);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      flush();
      current = trimmed;
      currentLines = [line];
      if (!order.includes(current)) order.push(current);
    } else if (current === null) {
      root.push(line);
    } else {
      currentLines.push(line);
    }
  }
  flush();
  return { root, sections, order };
}

function serializeTomlBlocks(blocks: TomlBlocks): string {
  const out: string[] = [];
  for (const line of blocks.root) out.push(line);
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();

  for (const key of blocks.order) {
    const lines = blocks.sections.get(key);
    if (!lines) continue;
    if (out.length > 0) out.push("");
    for (const l of lines) {
      if (l.trim() === "" && out.length > 0 && out[out.length - 1]!.trim() === "") continue;
      out.push(l);
    }
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  }

  return out.join("\n") + "\n";
}

function removeTomlRootKeys(text: string, keys: Set<string>): string {
  const blocks = parseTomlBlocks(text);
  const rootKeyRegex = /^\s*([A-Za-z0-9_-]+)\s*=/;
  blocks.root = blocks.root.filter((line) => {
    const match = line.match(rootKeyRegex);
    return !match?.[1] || !keys.has(match[1]);
  });
  return serializeTomlBlocks(blocks);
}

function removeGeneratedCatalogReference(text: string): string {
  const blocks = parseTomlBlocks(text);
  const catalogRegex = /^\s*model_catalog_json\s*=\s*["']([^"']+)["']/;
  blocks.root = blocks.root.filter((line) => {
    const match = line.match(catalogRegex);
    if (!match?.[1]) return true;
    const filename = match[1].replace(/\\/g, "/").split("/").pop();
    return filename !== CODEX_CATALOG_FILENAME;
  });
  return serializeTomlBlocks(blocks);
}

/**
 * Merge incoming TOML into existing TOML. Root keys and sections present in
 * `incoming` override same-named entries in `existing`. Other existing
 * sections/keys are preserved.
 */
export function mergeCodexToml(existing: string, incoming: string): string {
  const ex = parseTomlBlocks(existing);
  const inc = parseTomlBlocks(incoming);

  const rootKeyRegex = /^\s*([A-Za-z0-9_-]+)\s*=/;
  const incomingRootKeys = new Set<string>();
  for (const line of inc.root) {
    const m = line.match(rootKeyRegex);
    if (m && m[1]) incomingRootKeys.add(m[1]);
  }

  const mergedRoot: string[] = [];
  for (const line of ex.root) {
    const m = line.match(rootKeyRegex);
    if (m && m[1] && incomingRootKeys.has(m[1])) continue;
    mergedRoot.push(line);
  }
  const incomingRootLines = [...inc.root];
  while (incomingRootLines.length > 0 && incomingRootLines[0]!.trim() === "") {
    incomingRootLines.shift();
  }
  while (mergedRoot.length > 0 && mergedRoot[mergedRoot.length - 1]!.trim() === "") {
    mergedRoot.pop();
  }
  if (mergedRoot.length > 0 && incomingRootLines.length > 0) mergedRoot.push("");
  for (const l of incomingRootLines) mergedRoot.push(l);

  const mergedSections = new Map<string, string[]>();
  const mergedOrder: string[] = [];

  for (const key of ex.order) {
    if (inc.sections.has(key)) continue;
    mergedSections.set(key, ex.sections.get(key)!);
    mergedOrder.push(key);
  }
  for (const key of inc.order) {
    mergedSections.set(key, inc.sections.get(key)!);
    if (!mergedOrder.includes(key)) mergedOrder.push(key);
  }

  return serializeTomlBlocks({
    root: mergedRoot,
    sections: mergedSections,
    order: mergedOrder,
  });
}

async function configClaude(baseUrl: string, outputPath?: string) {
  // Determine target paths
  const settingsPaths: string[] = [];

  if (outputPath) {
    settingsPaths.push(outputPath);
  } else {
    const wslPath = join(homedir(), ".claude", "settings.json");
    const winHome = getWindowsHomePath();
    const winPath = winHome ? join(winHome, ".claude", "settings.json") : null;

    if (winPath) {
      console.log("\nWhere to configure Claude Code?\n");
      console.log("  1) WSL only    (" + wslPath + ")");
      console.log("  2) Windows only (" + winPath + ")");
      console.log("  3) Both");
      const platformChoice = await prompt("\nChoice [3]: ");
      if (platformChoice === "1") {
        settingsPaths.push(wslPath);
      } else if (platformChoice === "2") {
        settingsPaths.push(winPath);
      } else {
        settingsPaths.push(wslPath, winPath);
      }
    } else {
      settingsPaths.push(wslPath);
    }
  }

  // Show targets and confirm existing files up front
  console.log("\nTarget location(s):");
  for (const p of settingsPaths) {
    console.log(`  ${p} ${existsSync(p) ? "(exists)" : "(new)"}`);
  }

  const pathsToWrite: string[] = [];
  for (const p of settingsPaths) {
    if (existsSync(p)) {
      const ans = (await prompt(`\n[Config] ${p} already exists. Update? [Y/n]: `)).toLowerCase();
      if (ans === "n" || ans === "no") {
        console.log(`[Config] Skipped: ${p}`);
        continue;
      }
    }
    pathsToWrite.push(p);
  }

  if (pathsToWrite.length === 0) {
    console.log("\nNothing to do.");
    return;
  }

  // Fetch available models from Copilot API
  const config = loadConfig();
  const state = initState(config);
  state.github_token = getGitHubToken();
  await ensureCopilotToken();
  await fetchModels();

  const modelList = getState().models?.data ?? [];
  const modelNames = filterAndSortModels(modelList.map((m: any) => m.id));

  if (modelNames.length === 0) {
    console.error("Failed to fetch models from Copilot API. Please run 'copilot-proxy login' first.");
    process.exit(1);
  }

  console.log("\nAvailable models for Claude Code from Copilot API:\n");
  // For Claude Code config, offer both Claude and GPT models that Claude Code
  // can run on (see isClaudeCodeUsableModel), strongest Opus first so the
  // default selection [1] is the best model.
  const claudeModels = claudeCodeModelList(modelNames, modelList);

  if (claudeModels.length === 0) {
    console.error("No models found for Claude Code. Please check your Copilot subscription.");
    process.exit(1);
  }

  for (let i = 0; i < claudeModels.length; i++) {
    const display = claudeDisplayName(claudeModels[i]!, modelList);
    console.log(`  ${i + 1}) ${display}`);
  }

  const choice = await prompt(`\nSelect model [1]: `);
  let selectedModel: string;

  const idx = parseInt(choice, 10);
  if (choice === "" || idx === 1) {
    selectedModel = claudeModels[0]!;
  } else if (idx >= 1 && idx <= claudeModels.length) {
    selectedModel = claudeModels[idx - 1]!;
  } else {
    console.log("Invalid choice, using first model.");
    selectedModel = claudeModels[0]!;
  }

  console.log(`\nUsing model: ${claudeDisplayName(selectedModel, modelList)}`);

  const claudeModel = claudeDisplayName(selectedModel, modelList);

  const written = writeClaudeConfig(baseUrl, claudeModel, pathsToWrite);
  for (const p of written) {
    console.log(`\n[Config] Written: ${p}`);
  }

  console.log(`\n  ANTHROPIC_BASE_URL=${baseUrl}`);
  console.log(`  Model=${claudeModel}`);
}

async function configCodex(baseUrl: string, outputPath?: string) {
  console.log("\nConfigure Codex CLI — select mode:\n");
  console.log("  1) Copilot Proxy  (route Codex through this proxy)");
  console.log("  2) Azure OpenAI   (direct AOAI)");
  const modeChoice = await prompt("\nChoice [1]: ");
  const mode = modeChoice === "2" ? "aoai" : "proxy";

  // Determine target paths
  const configPaths: string[] = [];
  if (outputPath) {
    configPaths.push(outputPath);
  } else {
    const wslPath = join(homedir(), ".codex", "config.toml");
    const winHome = getWindowsHomePath();
    const winPath = winHome ? join(winHome, ".codex", "config.toml") : null;

    if (winPath) {
      console.log("\nWhere to configure Codex CLI?\n");
      console.log("  1) WSL only    (" + wslPath + ")");
      console.log("  2) Windows only (" + winPath + ")");
      console.log("  3) Both");
      const platformChoice = await prompt("\nChoice [3]: ");
      if (platformChoice === "1") configPaths.push(wslPath);
      else if (platformChoice === "2") configPaths.push(winPath);
      else configPaths.push(wslPath, winPath);
    } else {
      configPaths.push(wslPath);
    }
  }

  // Show targets and confirm existing files up front
  console.log("\nTarget location(s):");
  for (const p of configPaths) {
    console.log(`  ${p} ${existsSync(p) ? "(exists)" : "(new)"}`);
  }

  const pathsToWrite: string[] = [];
  for (const p of configPaths) {
    if (existsSync(p)) {
      const ans = (await prompt(`\n[Config] ${p} already exists. Update? [Y/n]: `)).toLowerCase();
      if (ans === "n" || ans === "no") {
        console.log(`[Config] Skipped: ${p}`);
        continue;
      }
    }
    pathsToWrite.push(p);
  }

  if (pathsToWrite.length === 0) {
    console.log("\nNothing to do.");
    return;
  }

  let tomlContent: string;
  let envHint: { name: string; value?: string } | null = null;
  let patchedCatalog: PatchedCodexCatalog | null = null;
  const patchedCatalogs = new Map<string, PatchedCodexCatalog>();

  if (mode === "proxy") {
    // Fetch models from Copilot API
    const config = loadConfig();
    const state = initState(config);
    state.github_token = getGitHubToken();
    await ensureCopilotToken();
    await fetchModels();

    const modelList = getState().models?.data ?? [];
    let modelNames = filterAndSortModels(modelList.map((m: any) => m.id));

    if (modelNames.length === 0) {
      console.error("Failed to fetch models from Copilot API. Please run 'copilot-proxy login' first.");
      process.exit(1);
    }

    // Surface the strongest GPT model first so the default selection [1] is best.
    const bestGpt = pickBestModel("gpt", modelNames, modelList);
    if (bestGpt) modelNames = [bestGpt, ...modelNames.filter((id) => id !== bestGpt)];

    console.log("\nAvailable models:\n");
    for (let i = 0; i < modelNames.length; i++) {
      console.log(`  ${i + 1}) ${modelNames[i]}`);
    }

    const choice = await prompt(`\nSelect model [1]: `);
    const idx = parseInt(choice, 10);
    let selectedModel: string;
    if (choice === "" || idx === 1) {
      selectedModel = modelNames[0]!;
    } else if (idx >= 1 && idx <= modelNames.length) {
      selectedModel = modelNames[idx - 1]!;
    } else {
      console.log("Invalid choice, using first model.");
      selectedModel = modelNames[0]!;
    }

    console.log(`\nUsing model: ${selectedModel}`);
    const modelObj = modelList.find((m: any) => m.id === selectedModel);
    const supportedEfforts: string[] | undefined = (modelObj as any)
      ?.capabilities?.supports?.reasoning_effort;
    try {
      // Prepare every target before writing either config. WSL and Windows
      // Codex installations can require different model metadata schemas.
      for (const configPath of pathsToWrite) {
        const patched = buildCodexCatalogForCopilot(modelList, selectedModel, configPath);
        patchedCatalogs.set(configPath, patched);
        patchedCatalog ??= patched;
      }
      const selectedEntry = patchedCatalog?.catalog.models.find((entry) => entry.slug === selectedModel);
      if (typeof selectedEntry?.context_window === "number") {
        console.log(`\n[Config] Context window: ${selectedEntry.context_window.toLocaleString()} tokens`);
      }
      if (typeof selectedEntry?.auto_compact_token_limit === "number") {
        console.log(`[Config] Auto-compaction: ${selectedEntry.auto_compact_token_limit.toLocaleString()} tokens`);
      }
      if (patchedCatalog && patchedCatalog.overrides.length > 0) {
        console.log("\nCodex model limits from the Copilot catalog:");
        for (const item of patchedCatalog.overrides) {
          console.log(`  ${item.id}: ${item.contextWindow.toLocaleString()} tokens`);
        }
      }
    } catch (error) {
      console.error(`\n[Config] ${String(error)}`);
      console.error("[Config] Codex configuration was not updated because its model catalog could not be generated.");
      process.exitCode = 1;
      return;
    }
    tomlContent = buildCodexProxyToml(
      baseUrl,
      selectedModel,
      supportedEfforts,
      patchedCatalog ? CODEX_CATALOG_FILENAME : null,
    );
  } else {
    // AOAI
    const baseUrlInput = await prompt("Base URL (e.g. https://xxx.cognitiveservices.azure.com/openai): ");
    const model = await prompt("Model [gpt-5.3-codex]: ");
    const envKey = await prompt("Env var name for API key [AZURE_OPENAI_API_KEY]: ");
    const aoaiOpts: CodexAoaiOptions = {
      baseUrl: baseUrlInput.trim(),
      model: (model.trim() || "gpt-5.3-codex"),
      envKey: (envKey.trim() || "AZURE_OPENAI_API_KEY"),
    };
    if (!aoaiOpts.baseUrl) {
      console.error("Base URL is required.");
      process.exit(1);
    }
    tomlContent = buildCodexAoaiToml(aoaiOpts);
    envHint = { name: aoaiOpts.envKey };
  }

  const written = pathsToWrite.flatMap((configPath) => writeCodexConfig(
    tomlContent,
    [configPath],
    patchedCatalogs.get(configPath)?.catalog,
    mode === "aoai",
  ));
  for (const p of written) {
    console.log(`\n[Config] Written: ${p}`);
  }

  if (mode === "proxy") {
    if (patchedCatalog) {
      console.log("\n[Config] Existing Codex clients or daemons may keep cached model limits.");
      console.log("[Config] Restart Codex after saving active tasks to load the updated catalog.");
    }
    console.log("\nNext steps:");
    console.log("  codex");
  } else if (envHint) {
    console.log("\nNext steps — set the API key as a user-level environment variable:");
    console.log("\n  WSL / Linux / macOS (persisted to ~/.bashrc):");
    console.log(`    echo 'export ${envHint.name}="<your-key>"' >> ~/.bashrc && source ~/.bashrc`);
    console.log("\n  Windows (PowerShell, user-level):");
    console.log(`    [Environment]::SetEnvironmentVariable("${envHint.name}", "<your-key>", "User")`);
    console.log("\n  Then:");
    console.log("    codex");
  }
}

async function configGemini(baseUrl: string, outputPath?: string): Promise<void> {
  // Determine target .env paths
  const envPaths: string[] = [];
  if (outputPath) {
    envPaths.push(outputPath);
  } else {
    const wslPath = join(homedir(), ".gemini", ".env");
    const winHome = getWindowsHomePath();
    const winPath = winHome ? join(winHome, ".gemini", ".env") : null;

    if (winPath) {
      console.log("\nWhere to configure Gemini CLI?\n");
      console.log("  1) WSL only    (" + wslPath + ")");
      console.log("  2) Windows only (" + winPath + ")");
      console.log("  3) Both");
      const platformChoice = await prompt("\nChoice [3]: ");
      if (platformChoice === "1") envPaths.push(wslPath);
      else if (platformChoice === "2") envPaths.push(winPath);
      else envPaths.push(wslPath, winPath);
    } else {
      envPaths.push(wslPath);
    }
  }

  // Show targets + confirm existing files
  console.log("\nTarget location(s):");
  for (const p of envPaths) {
    console.log(`  ${p} ${existsSync(p) ? "(exists)" : "(new)"}`);
  }

  const pathsToWrite: string[] = [];
  for (const p of envPaths) {
    if (existsSync(p)) {
      const ans = (await prompt(`\n[Config] ${p} already exists. Update? [Y/n]: `)).toLowerCase();
      if (ans === "n" || ans === "no") {
        console.log(`[Config] Skipped: ${p}`);
        continue;
      }
    }
    pathsToWrite.push(p);
  }

  if (pathsToWrite.length === 0) {
    console.log("\nNothing to do.");
    return;
  }

  // Fetch models
  const config = loadConfig();
  const state = initState(config);
  state.github_token = getGitHubToken();
  await ensureCopilotToken();
  await fetchModels();

  const modelList = getState().models?.data ?? [];
  const modelNames = filterAndSortModels(modelList.map((m: any) => m.id));
  let geminiModels = modelNames.filter((id: string) => id.toLowerCase().startsWith("gemini-"));
  // Strongest Gemini Pro first so the default selection [1] is best.
  const bestGemini = pickBestModel("gemini", geminiModels);
  if (bestGemini) geminiModels = [bestGemini, ...geminiModels.filter((id) => id !== bestGemini)];

  if (geminiModels.length === 0) {
    console.error("No Gemini models found in Copilot API. Please check your subscription.");
    process.exit(1);
  }

  console.log("\nAvailable Gemini models from Copilot API:\n");
  for (let i = 0; i < geminiModels.length; i++) {
    console.log(`  ${i + 1}) ${geminiModels[i]}`);
  }

  const choice = await prompt(`\nSelect model [1]: `);
  let selectedModel: string;
  const idx = parseInt(choice, 10);
  if (choice === "" || idx === 1) {
    selectedModel = geminiModels[0]!;
  } else if (idx >= 1 && idx <= geminiModels.length) {
    selectedModel = geminiModels[idx - 1]!;
  } else {
    console.log("Invalid choice, using first model.");
    selectedModel = geminiModels[0]!;
  }

  console.log(`\nUsing model: ${selectedModel}`);

  const written = writeGeminiConfig(baseUrl, selectedModel, pathsToWrite);
  for (const p of written) {
    console.log(`[Config] Written: ${p}`);
  }

  console.log(`\n  GOOGLE_GEMINI_BASE_URL=${baseUrl}`);
  console.log(`  Model=${selectedModel}`);
  console.log(`\nNext steps:`);
  console.log(`  gemini`);
}

async function configAntigravity(baseUrl: string, outputPath?: string): Promise<void> {
  const nativeWindows = process.platform === "win32";
  const defaultPath = join(homedir(), ...ANTIGRAVITY_SETTINGS_PATH);
  const targets = [{ path: outputPath ?? defaultPath, windows: nativeWindows }];

  if (!outputPath && !nativeWindows) {
    const { win } = resolveConfigTargets(...ANTIGRAVITY_SETTINGS_PATH);
    if (win) {
      console.log("\nWhere to configure Antigravity CLI?\n");
      console.log(`  1) WSL only    (${defaultPath})`);
      console.log(`  2) Windows only (${win})`);
      console.log("  3) Both");
      const choice = await prompt("\nChoice [3]: ");
      const windowsTarget = { path: win, windows: true };
      if (choice === "2") targets[0] = windowsTarget;
      else if (choice !== "1") targets.push(windowsTarget);
    }
  }

  const models = await fetchAntigravityModelLabels(baseUrl);
  let model = ANTIGRAVITY_MODEL_LABEL;
  if (models === null) {
    console.log(`[Config] Model catalog unavailable at ${baseUrl}. Using ${model}.`);
  } else {
    const first = models[0];
    if (!first) {
      console.error(`[Config] No Antigravity-compatible Gemini models found at ${baseUrl}.`);
      process.exitCode = 1;
      return;
    }

    console.log("\nAvailable Gemini models for Antigravity CLI.\n");
    for (const [index, label] of models.entries()) console.log(`  ${index + 1}) ${label}`);
    const choice = await prompt("\nSelect model [1]: ");
    const index = Number.parseInt(choice, 10) - 1;
    model = models[index] ?? first;
    if (choice && models[index] === undefined) console.log("Invalid choice, using first model.");
  }

  const written = writeAntigravityConfig(targets.map(({ path }) => path), model);
  for (const path of written) console.log(`[Config] Wrote ${path}`);
  console.log(`[Config] Using ${model} via ${baseUrl}`);
  if (outputPath) console.log(`Place the settings file at ${defaultPath} before launching agy.`);
  for (const { windows } of targets) {
    console.log(`\n${formatAntigravityEnvironmentCommands(baseUrl, windows, model)}`);
  }
}

/**
 * Build the Gemini CLI .env variables.
 * GEMINI_API_KEY uses a placeholder ("github-copilot") — the proxy doesn't
 * validate it, but the Gemini CLI refuses to start without one.
 */
export function buildGeminiEnv(baseUrl: string, model: string): Record<string, string> {
  return {
    // The @google/genai SDK prepends "/v1beta/models/..." to this base URL,
    // so we must NOT include "/v1beta" here (would produce "/v1beta/v1beta/...").
    GOOGLE_GEMINI_BASE_URL: baseUrl,
    GEMINI_API_KEY: "github-copilot",
    GEMINI_MODEL: model,
    GEMINI_TELEMETRY_ENABLED: "false",
  };
}

/**
 * Merge new env vars into existing .env file content while preserving other
 * lines. Keys in `preserveKeys` keep their existing value if present.
 */
export function mergeEnvFile(
  existing: string,
  vars: Record<string, string>,
  preserveKeys: Set<string> = new Set(),
): string {
  const lines = existing ? existing.split(/\r?\n/) : [];
  const keyRegex = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/;
  const existingKeys = new Map<number, string>();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(keyRegex);
    if (m && m[1]) existingKeys.set(i, m[1]);
  }

  const seen = new Set<string>();
  // Update in place where possible
  for (const [idx, key] of existingKeys) {
    if (!(key in vars)) continue;
    seen.add(key);
    if (preserveKeys.has(key)) continue; // keep existing value
    lines[idx] = `${key}=${vars[key]}`;
  }

  // Append new keys
  const toAppend: string[] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (seen.has(key)) continue;
    toAppend.push(`${key}=${value}`);
  }

  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  if (toAppend.length > 0) {
    if (lines.length > 0) lines.push("");
    for (const l of toAppend) lines.push(l);
  }

  return lines.join("\n") + "\n";
}

/**
 * Merge Gemini CLI settings.json to set `security.auth.selectedType` while
 * preserving all other keys.
 */
export function mergeGeminiSettings(existing: any): any {
  const out: any = { ...(existing ?? {}) };
  out.security = {
    ...(existing?.security ?? {}),
    auth: {
      ...(existing?.security?.auth ?? {}),
      selectedType: "gemini-api-key",
    },
  };
  return out;
}

// ---------------------------------------------------------------------------
// Non-interactive write helpers (shared by the CLI flows above and the web
// portal). Each takes already-resolved inputs (model, target paths) and
// performs the read→merge→write loop, returning the paths actually written.
// No prompts, no console side effects — safe to call from an HTTP handler.
// ---------------------------------------------------------------------------

/** WSL + (optional) Windows target paths for a given client config file. */
export interface ConfigTargets {
  wsl: string;
  win: string | null;
}

/**
 * Resolve the standard WSL and Windows home paths for a client's config file.
 * `segments` is the path under the home dir, e.g. [".claude", "settings.json"].
 * `win` is null when no Windows home is detectable (non-WSL or tools missing).
 */
export function resolveConfigTargets(...segments: string[]): ConfigTargets {
  const wsl = join(homedir(), ...segments);
  const winHome = getWindowsHomePath();
  const win = winHome ? join(winHome, ...segments) : null;
  return { wsl, win };
}

/**
 * Write Claude Code settings.json to each path, merging into any existing file
 * so unrelated keys are preserved. Returns the paths written.
 */
export function writeClaudeConfig(
  baseUrl: string,
  claudeModel: string,
  paths: string[],
): string[] {
  const env = buildClaudeEnv(baseUrl, claudeModel);
  const written: string[] = [];
  for (const settingsPath of paths) {
    mkdirSync(dirname(settingsPath), { recursive: true });
    let settings: any = {};
    if (existsSync(settingsPath)) {
      try { settings = JSON.parse(readFileSync(settingsPath, "utf-8")); } catch {}
    }
    const merged = mergeClaudeSettings(settings, env);
    writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
    written.push(settingsPath);
  }
  return written;
}

/**
 * Write a Codex config.toml (already built by buildCodexProxyToml /
 * buildCodexAoaiToml) to each path, merging into any existing TOML. Returns the
 * paths written.
 */
export function writeCodexConfig(
  tomlContent: string,
  paths: string[],
  modelCatalog?: CodexModelCatalog | null,
  clearGeneratedModelCatalog = false,
): string[] {
  const written: string[] = [];
  for (const configPath of paths) {
    mkdirSync(dirname(configPath), { recursive: true });
    let existing = "";
    if (existsSync(configPath)) {
      try { existing = readFileSync(configPath, "utf-8"); } catch {}
    }
    if (modelCatalog && existing) {
      // The generated catalog carries per-model context and compaction limits.
      // Remove legacy global overrides so switching models cannot reuse the
      // selected model's limits (for example 900K compaction on 5.4 mini).
      existing = removeTomlRootKeys(existing, new Set([
        "model_context_window",
        "model_auto_compact_token_limit",
      ]));
    }
    if (clearGeneratedModelCatalog && existing) {
      existing = removeGeneratedCatalogReference(existing);
    }
    const merged = existing ? mergeCodexToml(existing, tomlContent) : tomlContent;

    let catalogPath: string | null = null;
    if (modelCatalog) {
      catalogPath = join(dirname(configPath), CODEX_CATALOG_FILENAME);
      writeFileSync(catalogPath, JSON.stringify(modelCatalog, null, 2) + "\n", "utf-8");
    }
    writeFileSync(configPath, merged, "utf-8");
    written.push(configPath);
    if (catalogPath) {
      written.push(catalogPath);
    }
  }
  return written;
}

/**
 * Write Gemini CLI .env (+ companion settings.json to skip the auth prompt) to
 * each path, preserving an existing GEMINI_API_KEY and unrelated lines/keys.
 * Returns every file written (both .env and settings.json per location).
 */
export function writeGeminiConfig(
  baseUrl: string,
  model: string,
  paths: string[],
): string[] {
  const envVars = buildGeminiEnv(baseUrl, model);
  const preserveKeys = new Set(["GEMINI_API_KEY"]);
  const written: string[] = [];
  for (const envFilePath of paths) {
    const dir = dirname(envFilePath);
    mkdirSync(dir, { recursive: true });

    let existingEnv = "";
    if (existsSync(envFilePath)) {
      try { existingEnv = readFileSync(envFilePath, "utf-8"); } catch {}
    }
    writeFileSync(envFilePath, mergeEnvFile(existingEnv, envVars, preserveKeys), "utf-8");
    written.push(envFilePath);

    const settingsPath = join(dir, "settings.json");
    let existingSettings: any = {};
    if (existsSync(settingsPath)) {
      try { existingSettings = JSON.parse(readFileSync(settingsPath, "utf-8")); } catch {}
    }
    writeFileSync(
      settingsPath,
      JSON.stringify(mergeGeminiSettings(existingSettings), null, 2) + "\n",
      "utf-8",
    );
    written.push(settingsPath);
  }
  return written;
}
