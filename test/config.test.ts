import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    CONFIG_ENV_VAR,
    describeEndpoint,
    loadPeakBindConfig,
    parsePeakBindConfig,
    resolveConfigPath,
} from "../src/config.ts";
import { PeakBindConfigError } from "../src/errors.ts";

const EXAMPLE_PATH = fileURLToPath(new URL("../examples/peak-bind.example.json", import.meta.url));

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schedule: {
            timezone: "UTC",
            weekdays: ["Mon"],
            windows: [{ start: "01:00", end: "04:00" }],
        },
        profiles: [
            {
                provider: "peak-bind",
                id: "test-model",
                name: "Test (main + peak)",
                main: "opencode-go/deepseek-v4.1-flash",
                peak: "vercel-ai-gateway/deepseek/deepseek-v4.1-flash",
            },
        ],
        ...overrides,
    };
}

test("example config parses into the DeepSeek profile and UTC Mon-Fri schedule", () => {
    const result = loadPeakBindConfig(EXAMPLE_PATH);
    assert.equal(result.exists, true);
    assert.equal(result.error, undefined);
    assert.ok(result.config);
    const config = result.config!;
    assert.equal(config.enabled, true);
    assert.equal(config.profiles.length, 1);
    const profile = config.profiles[0];
    assert.equal(profile.provider, "peak-bind");
    assert.equal(profile.id, "deepseek-v4.1-flash-1214");
    assert.equal(profile.name, "DS V4.1 Flash 1214 (opencode + vercel)");
    assert.equal(describeEndpoint(profile.main), "opencode-go/deepseek-v4.1-flash");
    assert.equal(describeEndpoint(profile.peak), "vercel-ai-gateway/deepseek/deepseek-v4.1-flash-1214");
    assert.equal(profile.main.kind, "catalog");
    assert.equal(profile.peak.kind, "catalog");
    assert.deepEqual(profile.schedule.weekdays, [1, 2, 3, 4, 5]);
    assert.deepEqual(
        profile.schedule.windows.map((w) => `${w.startText}-${w.endText}`),
        ["01:00-04:00", "06:00-10:00"],
    );
    assert.equal(profile.schedule.timezone, "UTC");
    assert.equal(profile.failover.enabled, false);
    assert.deepEqual(profile.thinkingLevels, ["low", "high", "max"]);
    assert.equal(profile.contextWindow, 1000000);
    assert.equal(profile.maxTokens, 384000);
    assert.deepEqual(config.providerRegistrations, []);
});

test("resolveConfigPath: default agent dir and PEAK_BIND_CONFIG override", () => {
    const agentDir = join(tmpdir(), "agent-dir");
    assert.equal(
        resolveConfigPath({ agentDir, env: {}, cwd: "/work" }),
        join(agentDir, "peak-bind.json"),
    );
    assert.equal(
        resolveConfigPath({ agentDir, env: { [CONFIG_ENV_VAR]: "custom/peak.json" }, cwd: "/work" }),
        resolve("/work", "custom/peak.json"),
    );
    assert.equal(
        resolveConfigPath({ agentDir, env: { [CONFIG_ENV_VAR]: "/abs/peak.json" }, cwd: "/work" }),
        resolve("/abs/peak.json"),
    );
    assert.equal(resolveConfigPath({ agentDir, env: { [CONFIG_ENV_VAR]: "   " }, cwd: "/work" }), join(agentDir, "peak-bind.json"));
});

test("provider/model endpoint split happens at the first slash", () => {
    const config = parsePeakBindConfig(baseConfig());
    const profile = config.profiles[0];
    assert.equal(profile.main.provider, "opencode-go");
    assert.equal(profile.main.modelId, "deepseek-v4.1-flash");
    assert.equal(profile.peak.provider, "vercel-ai-gateway");
    assert.equal(profile.peak.modelId, "deepseek/deepseek-v4.1-flash");
});

test("named endpoint refs resolve strings and inline endpoint objects", () => {
    const raw = baseConfig({
        endpoints: {
            normal: "opencode-go/deepseek-v4.1-flash",
            custom: {
                provider: "my-gateway",
                model: "deepseek-v4.1-flash",
                baseUrl: "https://gateway.example.com/v1",
                apiKey: "$MY_GATEWAY_KEY",
                api: "openai-completions",
                headers: { "X-Tenant": "personal" },
            },
        },
    });
    const profileRaw = (raw.profiles as Record<string, unknown>[])[0];
    profileRaw.main = "normal";
    profileRaw.peak = "custom";
    const config = parsePeakBindConfig(raw);
    const profile = config.profiles[0];
    assert.equal(profile.main.kind, "catalog");
    assert.equal(describeEndpoint(profile.main), "opencode-go/deepseek-v4.1-flash");
    assert.equal(profile.main.source, "normal (opencode-go/deepseek-v4.1-flash)");
    assert.equal(profile.peak.kind, "inline");
    assert.equal(describeEndpoint(profile.peak), "my-gateway/deepseek-v4.1-flash");
    assert.equal(profile.peak.source, "custom (my-gateway/deepseek-v4.1-flash, inline)");
});

test("inline custom endpoint builds a pi.registerProvider config with metadata and literal apiKey/command strings", () => {
    const raw = baseConfig();
    const profileRaw = (raw.profiles as Record<string, unknown>[])[0];
    profileRaw.peak = {
        provider: "my-gateway",
        model: "deepseek-v4.1-flash",
        providerName: "My Gateway",
        name: "DeepSeek 4.1 Flash via gateway",
        baseUrl: "https://gateway.example.com/v1",
        api: "anthropic-messages",
        apiKey: "!op read op://personal/gateway/key",
        headers: { "X-Tenant": "$TENANT", "X-Literal": "value" },
        authHeader: true,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.25, output: 1.5, cacheRead: 0.05, cacheWrite: 0.1 },
        contextWindow: 500000,
        maxTokens: 32000,
        thinkingLevelMap: { minimal: null, high: "high" },
        compat: { supportsDeveloperRole: false },
        samplingParams: { temperature: 0.2 },
        modelHeaders: { "X-Model": "yes" },
        rank: 2,
        label: "Gateway",
    };
    const config = parsePeakBindConfig(raw);
    assert.equal(config.providerRegistrations.length, 1);
    const registration = config.providerRegistrations[0];
    assert.equal(registration.providerId, "my-gateway");
    assert.equal(registration.config.name, "My Gateway");
    assert.equal(registration.config.baseUrl, "https://gateway.example.com/v1");
    assert.equal(registration.config.api, "anthropic-messages");
    assert.equal(registration.config.apiKey, "!op read op://personal/gateway/key");
    assert.deepEqual(registration.config.headers, { "X-Tenant": "$TENANT", "X-Literal": "value" });
    assert.equal(registration.config.authHeader, true);
    const model = registration.config.models[0];
    assert.equal(model.id, "deepseek-v4.1-flash");
    assert.equal(model.name, "DeepSeek 4.1 Flash via gateway");
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.cost, { input: 0.25, output: 1.5, cacheRead: 0.05, cacheWrite: 0.1 });
    assert.equal(model.contextWindow, 500000);
    assert.equal(model.maxTokens, 32000);
    assert.deepEqual(model.thinkingLevelMap, { minimal: null, high: "high" });
    assert.deepEqual(model.compat, { supportsDeveloperRole: false });
    assert.deepEqual(model.samplingParams, { temperature: 0.2 });
    assert.deepEqual(model.headers, { "X-Model": "yes" });
    assert.equal(model.rank, 2);
    assert.equal(model.label, "Gateway");
});

test("inline endpoint apiKey supports $ENV_VAR syntax and defaults", () => {
    const raw = baseConfig();
    const profileRaw = (raw.profiles as Record<string, unknown>[])[0];
    profileRaw.peak = {
        provider: "env-provider",
        id: "model-a",
        baseUrl: "https://env.example.com/v1",
        apiKey: "$ENV_PROVIDER_KEY",
        api: "openai-completions",
    };
    const config = parsePeakBindConfig(raw);
    assert.equal(config.profiles[0].peak.modelId, "model-a");
    const registration = config.providerRegistrations[0];
    assert.equal(registration.config.apiKey, "$ENV_PROVIDER_KEY");
    assert.equal(registration.config.models[0].name, "model-a");
    assert.equal(registration.config.models[0].reasoning, false);
    assert.deepEqual(registration.config.models[0].input, ["text"]);
    assert.equal(registration.config.models[0].contextWindow, 128000);
    assert.equal(registration.config.models[0].maxTokens, 16384);
});

test("multiple inline endpoints on one provider merge models; conflicts are rejected", () => {
    const raw = baseConfig();
    raw.profiles = [
        {
            provider: "peak-bind",
            id: "one",
            name: "One",
            main: "prov-a/model-a",
            peak: {
                provider: "shared",
                model: "model-a",
                baseUrl: "https://shared.example.com/v1",
                api: "openai-completions",
                apiKey: "$SHARED_KEY",
            },
        },
        {
            provider: "peak-bind",
            id: "two",
            name: "Two",
            main: "prov-b/model-b",
            peak: {
                provider: "shared",
                model: "model-b",
                baseUrl: "https://shared.example.com/v1",
                api: "openai-completions",
                apiKey: "$SHARED_KEY",
            },
        },
    ];
    const config = parsePeakBindConfig(raw);
    assert.equal(config.providerRegistrations.length, 1);
    assert.deepEqual(
        config.providerRegistrations[0].config.models.map((m) => m.id),
        ["model-a", "model-b"],
    );

    const conflicting = baseConfig();
    conflicting.profiles = [
        {
            provider: "peak-bind",
            id: "one",
            main: "prov-a/model-a",
            peak: { provider: "shared", model: "m1", baseUrl: "https://a.example.com/v1", api: "openai-completions" },
        },
        {
            provider: "peak-bind",
            id: "two",
            main: "prov-b/model-b",
            peak: { provider: "shared", model: "m2", baseUrl: "https://b.example.com/v1", api: "openai-completions" },
        },
    ];
    assert.throws(() => parsePeakBindConfig(conflicting), PeakBindConfigError);

    const conflictingModel = baseConfig();
    conflictingModel.profiles = [
        {
            provider: "peak-bind",
            id: "one",
            main: "prov-a/model-a",
            peak: {
                provider: "shared",
                model: "m1",
                baseUrl: "https://a.example.com/v1",
                api: "openai-completions",
                contextWindow: 1000,
            },
        },
        {
            provider: "peak-bind",
            id: "two",
            main: "prov-b/model-b",
            peak: {
                provider: "shared",
                model: "m1",
                baseUrl: "https://a.example.com/v1",
                api: "openai-completions",
                contextWindow: 2000,
            },
        },
    ];
    assert.throws(() => parsePeakBindConfig(conflictingModel), PeakBindConfigError);
});

test("global schedule/failover can be partially overridden per profile", () => {
    const raw = baseConfig({
        schedule: {
            timezone: "UTC",
            weekdays: ["Mon", "Tue"],
            windows: [{ start: "01:00", end: "04:00" }],
            holidays: ["2026-01-01"],
        },
        failover: { enabled: true },
    });
    raw.profiles = [
        {
            provider: "peak-bind",
            id: "inherits",
            main: "a/m1",
            peak: "b/m2",
        },
        {
            provider: "peak-bind",
            id: "overrides",
            main: "a/m1",
            peak: "b/m2",
            schedule: { timezone: "Asia/Tokyo", windows: [{ start: "22:00", end: "02:00" }] },
            failover: false,
        },
    ];
    const config = parsePeakBindConfig(raw);
    const [inherits, overrides] = config.profiles;
    assert.equal(inherits.name, "inherits");
    assert.equal(inherits.schedule.timezone, "UTC");
    assert.deepEqual(inherits.schedule.weekdays, [1, 2]);
    assert.deepEqual(inherits.schedule.holidays, ["2026-01-01"]);
    assert.equal(inherits.failover.enabled, true);

    assert.equal(overrides.schedule.timezone, "Asia/Tokyo");
    assert.deepEqual(overrides.schedule.weekdays, [1, 2]);
    assert.deepEqual(overrides.schedule.holidays, ["2026-01-01"]);
    assert.deepEqual(
        overrides.schedule.windows.map((w) => [w.startText, w.endText]),
        [["22:00", "02:00"]],
    );
    assert.equal(overrides.failover.enabled, false);
});

test("config validation rejects bad schemas with helpful errors", () => {
    assert.throws(() => parsePeakBindConfig([]), PeakBindConfigError);
    assert.throws(() => parsePeakBindConfig(baseConfig({ nope: true })), PeakBindConfigError);
    assert.throws(() => parsePeakBindConfig(baseConfig({ profiles: "x" })), PeakBindConfigError);
    assert.throws(() => parsePeakBindConfig(baseConfig({ profiles: [{}] })), PeakBindConfigError);
    assert.throws(
        () => parsePeakBindConfig(baseConfig({ profiles: [{ provider: "p", id: "i", main: "a/b" }] })),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        { provider: "p", id: "i", main: "a/b", peak: "missing-ref" },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    endpoints: { loop: "loop" },
                    profiles: [{ provider: "p", id: "i", main: "loop", peak: "a/b" }],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        { provider: "p", id: "i", main: "a/b", peak: "a/b" },
                        { provider: "p", id: "i", main: "a/b", peak: "a/b" },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        {
                            provider: "p",
                            id: "i",
                            main: "a/b",
                            peak: { provider: "x", model: "m", baseUrl: "https://x/v1" },
                        },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        {
                            provider: "p",
                            id: "i",
                            main: "a/b",
                            peak: "a/b",
                            thinkingLevels: ["ultra"],
                        },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        { provider: "p", id: "i", main: "a/b", peak: "a/b", contextWindow: -1 },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    profiles: [
                        {
                            provider: "p",
                            id: "i",
                            main: "a/b",
                            peak: {
                                provider: "custom",
                                model: "m",
                                baseUrl: "https://x/v1",
                                api: "openai-completions",
                                unknown: true,
                            },
                        },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
    assert.throws(() => parsePeakBindConfig(baseConfig({ enabled: "yes" })), PeakBindConfigError);
});

test("loadPeakBindConfig handles missing files, invalid JSON, and enabled false", () => {
    const missing = loadPeakBindConfig(join(tmpdir(), "peak-bind-does-not-exist-xyz", "peak-bind.json"));
    assert.equal(missing.exists, false);
    assert.equal(missing.config, undefined);
    assert.equal(missing.error, undefined);

    const dir = mkdtempSync(join(tmpdir(), "peak-bind-test-"));
    try {
        const badJson = join(dir, "bad.json");
        writeFileSync(badJson, "{ nope", "utf8");
        const bad = loadPeakBindConfig(badJson);
        assert.equal(bad.exists, true);
        assert.match(bad.error ?? "", /invalid JSON/);

        const badSchema = join(dir, "bad-schema.json");
        writeFileSync(badSchema, JSON.stringify({ profiles: [{ provider: "p", id: "i" }] }), "utf8");
        const invalid = loadPeakBindConfig(badSchema);
        assert.equal(invalid.exists, true);
        assert.match(invalid.error ?? "", /peak-bind config error/);

        const disabledPath = join(dir, "disabled.json");
        writeFileSync(disabledPath, JSON.stringify(baseConfig({ enabled: false })), "utf8");
        const disabled = loadPeakBindConfig(disabledPath);
        assert.equal(disabled.error, undefined);
        assert.equal(disabled.config?.enabled, false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("merging inline endpoints treats object key order as equal metadata and headers", () => {
    const raw = baseConfig();
    raw.profiles = [
        {
            provider: "peak-bind",
            id: "one",
            main: "prov-a/model-a",
            peak: {
                provider: "shared",
                model: "m1",
                baseUrl: "https://shared.example.com/v1",
                api: "openai-completions",
                headers: { "X-A": "1", "X-B": "2" },
                compat: { supportsDeveloperRole: false, supportsStore: true },
                cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            },
        },
        {
            provider: "peak-bind",
            id: "two",
            main: "prov-b/model-b",
            peak: {
                provider: "shared",
                model: "m1",
                baseUrl: "https://shared.example.com/v1",
                api: "openai-completions",
                headers: { "X-B": "2", "X-A": "1" },
                compat: { supportsStore: true, supportsDeveloperRole: false },
                cost: { cacheWrite: 0, cacheRead: 0, output: 2, input: 1 },
            },
        },
    ];
    const config = parsePeakBindConfig(raw);
    assert.equal(config.providerRegistrations.length, 1);
    assert.equal(config.providerRegistrations[0].config.models.length, 1);
});

test("unused named endpoint definitions are validated and cycles are rejected", () => {
    assert.throws(
        () => parsePeakBindConfig(baseConfig({ endpoints: { unused: 42 } })),
        PeakBindConfigError,
    );
    assert.throws(
        () =>
            parsePeakBindConfig(
                baseConfig({
                    endpoints: { a: "b", b: "a" },
                    profiles: [
                        {
                            provider: "peak-bind",
                            id: "test-model",
                            main: "prov-a/model-a",
                            peak: "prov-b/model-b",
                        },
                    ],
                }),
            ),
        PeakBindConfigError,
    );
});

test("inline endpoint headers keep configured names including __proto__", () => {
    const raw = baseConfig();
    const profileRaw = (raw.profiles as Record<string, unknown>[])[0];
    profileRaw.peak = {
        provider: "gw",
        model: "m1",
        baseUrl: "https://gw.example.com/v1",
        api: "openai-completions",
        headers: JSON.parse('{"__proto__":"kept","X-A":"1"}'),
    };
    const config = parsePeakBindConfig(raw);
    const headers = config.providerRegistrations[0].config.headers!;
    assert.equal(Object.hasOwn(headers, "__proto__"), true);
    assert.equal((headers as Record<string, string>)["__proto__"], "kept");
    assert.equal(headers["X-A"], "1");
});
