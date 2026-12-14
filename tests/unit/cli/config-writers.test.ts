import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import {
  antigravityModelLabels,
  formatAntigravityEnvironmentCommands,
  writeAntigravityConfig,
} from "../../../src/cli/antigravity";
import {
  writeClaudeConfig,
  writeCodexConfig,
  writeGeminiConfig,
  buildCodexProxyToml,
} from "../../../src/cli/config";

describe("Non-interactive config writers", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cp-writers-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("writeClaudeConfig", () => {
    test("creates settings.json with proxy env", () => {
      const p = join(dir, ".claude", "settings.json");
      const written = writeClaudeConfig("http://localhost:8989", "claude-opus-4.8[1m]", [p]);
      expect(written).toEqual([p]);
      const parsed = JSON.parse(readFileSync(p, "utf-8"));
      expect(parsed.env.ANTHROPIC_BASE_URL).toBe("http://localhost:8989");
      expect(parsed.env.ANTHROPIC_MODEL).toBe("claude-opus-4.8[1m]");
    });

    test("preserves unrelated existing keys", () => {
      const p = join(dir, "settings.json");
      writeFileSync(p, JSON.stringify({ theme: "dark", env: { FOO: "bar" } }), "utf-8");
      writeClaudeConfig("http://localhost:8989", "claude-sonnet-4.6", [p]);
      const parsed = JSON.parse(readFileSync(p, "utf-8"));
      expect(parsed.theme).toBe("dark");
      expect(parsed.env.FOO).toBe("bar");
      expect(parsed.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4.6");
    });

    test("writes to multiple paths", () => {
      const a = join(dir, "a", "settings.json");
      const b = join(dir, "b", "settings.json");
      const written = writeClaudeConfig("http://x:1", "m", [a, b]);
      expect(written).toEqual([a, b]);
      expect(existsSync(a)).toBe(true);
      expect(existsSync(b)).toBe(true);
    });
  });

  describe("writeCodexConfig", () => {
    test("writes new config.toml verbatim", () => {
      const p = join(dir, ".codex", "config.toml");
      const toml = buildCodexProxyToml("http://localhost:8989", "gpt-5", null);
      writeCodexConfig(toml, [p]);
      const content = readFileSync(p, "utf-8");
      expect(content).toContain('base_url = "http://localhost:8989/v1"');
      expect(content).toContain('model = "gpt-5"');
    });

    test("merges into existing toml preserving unrelated sections", () => {
      const p = join(dir, "config.toml");
      writeFileSync(p, '[mcp_servers.foo]\ncommand = "bar"\n', "utf-8");
      const toml = buildCodexProxyToml("http://localhost:8989", "gpt-5", null);
      writeCodexConfig(toml, [p]);
      const content = readFileSync(p, "utf-8");
      expect(content).toContain("mcp_servers.foo");
      expect(content).toContain('model = "gpt-5"');
    });

    test("writes a generated model catalog next to config.toml", () => {
      const p = join(dir, ".codex", "config.toml");
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(
        p,
        'model_context_window = 272000\nmodel_auto_compact_token_limit = 240000\nfoo = "keep"\n',
        "utf-8",
      );
      const toml = buildCodexProxyToml(
        "http://localhost:8989",
        "gpt-5.6-sol",
        ["max"],
        "copilot-proxy-models.json",
      );
      const catalog = {
        models: [{
          slug: "gpt-5.6-sol",
          context_window: 1_050_000,
          max_context_window: 1_050_000,
        }],
      };

      const written = writeCodexConfig(toml, [p], catalog);
      const catalogPath = join(dir, ".codex", "copilot-proxy-models.json");
      expect(written).toEqual([p, catalogPath]);
      expect(JSON.parse(readFileSync(catalogPath, "utf-8"))).toEqual(catalog);
      expect(readFileSync(p, "utf-8")).toContain(
        'model_catalog_json = "copilot-proxy-models.json"',
      );
      expect(readFileSync(p, "utf-8")).toContain('foo = "keep"');
      expect(readFileSync(p, "utf-8")).not.toContain("model_context_window");
      expect(readFileSync(p, "utf-8")).not.toContain("model_auto_compact_token_limit");
    });

    test("AOAI setup removes only the generated proxy catalog reference", () => {
      const generated = join(dir, "generated", "config.toml");
      mkdirSync(dirname(generated), { recursive: true });
      writeFileSync(
        generated,
        'model_catalog_json = "copilot-proxy-models.json"\nfoo = "keep"\n',
        "utf-8",
      );
      writeCodexConfig('model = "aoai-model"\n', [generated], null, true);
      const generatedContent = readFileSync(generated, "utf-8");
      expect(generatedContent).not.toContain("model_catalog_json");
      expect(generatedContent).toContain('foo = "keep"');

      const custom = join(dir, "custom", "config.toml");
      mkdirSync(dirname(custom), { recursive: true });
      writeFileSync(custom, 'model_catalog_json = "my-models.json"\n', "utf-8");
      writeCodexConfig('model = "aoai-model"\n', [custom], null, true);
      expect(readFileSync(custom, "utf-8")).toContain(
        'model_catalog_json = "my-models.json"',
      );
    });
  });

  describe("writeGeminiConfig", () => {
    test("writes .env and companion settings.json", () => {
      const envPath = join(dir, ".gemini", ".env");
      const written = writeGeminiConfig("http://localhost:8989", "gemini-2.5-pro", [envPath]);
      // returns both the .env and the settings.json next to it
      expect(written).toContain(envPath);
      expect(written.some((p) => p.endsWith("settings.json"))).toBe(true);
      const env = readFileSync(envPath, "utf-8");
      expect(env).toContain("GOOGLE_GEMINI_BASE_URL=http://localhost:8989");
      expect(env).toContain("GEMINI_MODEL=gemini-2.5-pro");
      const settings = JSON.parse(readFileSync(join(dir, ".gemini", "settings.json"), "utf-8"));
      expect(settings.security.auth.selectedType).toBe("gemini-api-key");
    });

    test("preserves an existing GEMINI_API_KEY", () => {
      const d = join(dir, ".gemini");
      mkdirSync(d, { recursive: true });
      const envPath = join(d, ".env");
      writeFileSync(envPath, "GEMINI_API_KEY=my-real-key\nOTHER=keep\n", "utf-8");
      writeGeminiConfig("http://localhost:8989", "gemini-2.5-flash", [envPath]);
      const env = readFileSync(envPath, "utf-8");
      expect(env).toContain("GEMINI_API_KEY=my-real-key");
      expect(env).toContain("OTHER=keep");
      expect(env).toContain("GEMINI_MODEL=gemini-2.5-flash");
    });
  });

  describe("writeAntigravityConfig", () => {
    test("registers Neon 1M alongside existing custom models", () => {
      const path = join(dir, "settings.json");
      const existing = { modelName: "gemini-api://gemini-4-carbon", label: "Carbon" };
      writeFileSync(path, JSON.stringify({ customModelsConfig: { customModels: { carbon: existing } } }));

      writeAntigravityConfig([path]);

      expect(JSON.parse(readFileSync(path, "utf-8"))).toMatchObject({
        model: "Gemini 4 Neon (XHigh)",
        modelProvider: "gemini",
        customModelsConfig: {
          customModels: {
            carbon: existing,
            "gemini-4-neon-1m": {
              modelName: "gemini-api://gemini-4-neon",
              maxTokens: 1_048_576,
              modelFeatures: { supportsThinking: true, supportsToolCalls: true },
            },
          },
        },
      });
    });

    test("merges WSL and Windows native settings with their existing line endings", () => {
      const linuxPath = join(dir, "wsl", "settings.json");
      const windowsPath = join(dir, "windows", "settings.json");
      mkdirSync(dirname(windowsPath), { recursive: true });
      writeFileSync(windowsPath, '\uFEFF{\r\n  "showThinking": true\r\n}\r\n');

      expect(writeAntigravityConfig([linuxPath, windowsPath], "Gemini 4 Carbon (High)"))
        .toEqual([linuxPath, windowsPath]);
      const windowsSettings = readFileSync(windowsPath, "utf-8");
      expect(JSON.parse(windowsSettings)).toEqual({
        showThinking: true,
        modelProvider: "gemini",
        model: "Gemini 4 Carbon (High)",
      });
      expect(windowsSettings).not.toMatch(/[^\r]\n/);
      const linuxSettings = readFileSync(linuxPath, "utf-8");
      expect(JSON.parse(linuxSettings)).toEqual({
        modelProvider: "gemini",
        model: "Gemini 4 Carbon (High)",
      });
      expect(linuxSettings).not.toContain("\r\n");
    });

    test("checks all settings files before updating either target", () => {
      const linuxPath = join(dir, "linux.json");
      const windowsPath = join(dir, "windows.json");
      writeFileSync(linuxPath, '{"showThinking":true}\n');
      writeFileSync(windowsPath, "{invalid");

      expect(() => writeAntigravityConfig([linuxPath, windowsPath])).toThrow();
      expect(readFileSync(linuxPath, "utf-8")).toBe('{"showThinking":true}\n');
      expect(readFileSync(windowsPath, "utf-8")).toBe("{invalid");
    });
  });
});

describe("Antigravity setup", () => {
  test("lists compatible Copilot models with their highest common effort", () => {
    const models = antigravityModelLabels([
      { id: "gpt-6-astra", supported_endpoints: ["/chat/completions"] },
      { id: "gemini-4-neon", capabilities: { supports: { reasoning_effort: ["low", "xhigh"] } } },
      { id: "gemini-4-argon", supported_endpoints: [] },
      { id: "gemini-4-carbon", capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] } } },
      { id: "gemini-4-hydrogen", capabilities: { supports: { reasoning_effort: ["low", "medium"] } } },
    ]);

    expect(models).toEqual(["Gemini 4 Neon (XHigh)", "Gemini 4 Carbon (High)", "Gemini 4 Hydrogen (Medium)"]);
  });

  test("prints shell exports and the Neon shortcut for manual activation", () => {
    const instructions = formatAntigravityEnvironmentCommands("http://127.0.0.1:8989", false);
    expect(instructions).toContain("export GEMINI_API_KEY='copilot-proxy'");
    expect(instructions).toContain("export GOOGLE_GEMINI_BASE_URL='http://127.0.0.1:8989'");
    expect(instructions).toContain("export AGY_CLI_AUTO_COMPACT_OVERRIDE='800K'");
    expect(instructions).toContain("alias agy='agy --model gemini-4-neon-1m --effort xhigh --dangerously-skip-permissions'");
    expect(instructions).toContain("Run agy in the same terminal.");
    expect(instructions).not.toContain(">>");
  });

  test("prints a PowerShell shortcut that forwards extra arguments", () => {
    const instructions = formatAntigravityEnvironmentCommands("http://127.0.0.1:8989", true);
    expect(instructions).toContain("$env:AGY_CLI_AUTO_COMPACT_OVERRIDE = '800K'");
    expect(instructions).toContain("function agy { & agy.exe --model gemini-4-neon-1m --effort xhigh --dangerously-skip-permissions @args }");
    expect(instructions).not.toContain("SetEnvironmentVariable");
  });

  test("prints the proxy environment for other models", () => {
    const instructions = formatAntigravityEnvironmentCommands("http://localhost:8989", false, "Gemini 4 Carbon (High)");
    expect(instructions).toContain("export GOOGLE_GEMINI_BASE_URL='http://localhost:8989'");
    expect(instructions).not.toContain("alias agy=");
    expect(instructions).not.toContain("AGY_CLI_AUTO_COMPACT_OVERRIDE");
  });
});
