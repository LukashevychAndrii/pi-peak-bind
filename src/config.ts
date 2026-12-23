import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PeakBindConfigError } from "./errors.ts";
import {
    DEFAULT_SCHEDULE,
    cloneSchedule,
    normalizeSchedule,
    parseWeekdayEntry,
    type NormalizedSchedule,
    type ScheduleConfigInput,
} from "./schedule.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ProviderModelConfigLike {
    [key: string]: unknown;
    id: string;
    name: string;
    reasoning: boolean;
    input: ("text" | "image")[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; [key: string]: unknown };
    contextWindow: number;
    maxTokens: number;
}

export interface ProviderConfigLike {
    [key: string]: unknown;
    name?: string;
    baseUrl: string;
    api: string;
    apiKey?: string;
    headers?: Record<string, string>;
    authHeader?: boolean;
    models: ProviderModelConfigLike[];
}

export interface ResolvedEndpoint {
    kind: "catalog" | "inline";
    provider: string;
    modelId: string;
    /** Human-readable description of where this endpoint came from. */
    source: string;
}

export interface FailoverConfig {
    enabled: boolean;
}

export interface NormalizedProfile {
    provider: string;
    id: string;
    name: string;
    thinkingLevels?: ThinkingLevel[];
    contextWindow?: number;
    maxTokens?: number;
    input?: ("text" | "image")[];
    main: ResolvedEndpoint;
    peak: ResolvedEndpoint;
    schedule: NormalizedSchedule;
    failover: FailoverConfig;
}

export interface NormalizedConfig {
    enabled: boolean;
    schedule: NormalizedSchedule;
    profiles: NormalizedProfile[];
    providerRegistrations: { providerId: string; config: ProviderConfigLike }[];
}

export interface ConfigLoadResult {
    configPath: string;
    exists: boolean;
    config?: NormalizedConfig;
    raw?: unknown;
    error?: string;
}

export const CONFIG_ENV_VAR = "PEAK_BIND_CONFIG";
export const CONFIG_FILE_NAME = "peak-bind.json";

const ROOT_KEYS = new Set(["$schema", "enabled", "schedule", "endpoints", "failover", "profiles"]);
const PROFILE_KEYS = new Set([
    "provider",
    "id",
    "name",
    "thinkingLevels",
    "contextWindow",
    "maxTokens",
    "input",
    "main",
    "peak",
    "schedule",
    "failover",
]);
const INLINE_ENDPOINT_KEYS = new Set([
    "provider",
    "model",
    "id",
    "baseUrl",
    "api",
    "apiKey",
    "headers",
    "authHeader",
    "providerName",
    "name",
    "reasoning",
    "input",
    "cost",
    "contextWindow",
    "maxTokens",
    "thinkingLevelMap",
    "promptCache",
    "inputLimits",
    "samplingParams",
    "samplingParamsByThinkingLevel",
    "compat",
    "modelHeaders",
    "rank",
    "label",
]);
const FAILOVER_KEYS = new Set(["enabled"]);

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function requireNonEmptyString(value: unknown, label: string): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new PeakBindConfigError(`${label}: expected a non-empty string, got ${describeType(value)}`);
    }
    return value.trim();
}

function optionalPositiveNumber(value: unknown, label: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new PeakBindConfigError(`${label}: expected a positive number`);
    }
    return value;
}

function validateUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, label: string): void {
    const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
        throw new PeakBindConfigError(`${label}: unknown field(s): ${unknown.join(", ")}`);
    }
}

function normalizeFailover(raw: unknown, base: FailoverConfig, label: string): FailoverConfig {
    if (raw === undefined || raw === null) return { enabled: base.enabled };
    if (typeof raw === "boolean") return { enabled: raw };
    if (!isObject(raw)) {
        throw new PeakBindConfigError(`${label}: expected a boolean or { enabled: boolean }`);
    }
    validateUnknownKeys(raw, FAILOVER_KEYS, label);
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        throw new PeakBindConfigError(`${label}.enabled: expected a boolean`);
    }
    return { enabled: raw.enabled ?? base.enabled };
}

function parseThinkingLevels(value: unknown, label: string): ThinkingLevel[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new PeakBindConfigError(`${label}: expected a non-empty array of thinking levels`);
    }
    const result: ThinkingLevel[] = [];
    for (const entry of value) {
        if (typeof entry !== "string" || !(THINKING_LEVELS as readonly string[]).includes(entry)) {
            throw new PeakBindConfigError(
                `${label}: invalid thinking level "${String(entry)}" (allowed: ${THINKING_LEVELS.join(", ")})`,
            );
        }
        if (!result.includes(entry as ThinkingLevel)) result.push(entry as ThinkingLevel);
    }
    return result;
}

function parseInputTypes(value: unknown, label: string): ("text" | "image")[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new PeakBindConfigError(`${label}: expected a non-empty array of "text" / "image"`);
    }
    const result: ("text" | "image")[] = [];
    for (const entry of value) {
        if (entry !== "text" && entry !== "image") {
            throw new PeakBindConfigError(`${label}: invalid input type "${String(entry)}" (allowed: text, image)`);
        }
        if (!result.includes(entry)) result.push(entry);
    }
    return result;
}

function parseHeaders(value: unknown, label: string): Record<string, string> {
    if (!isObject(value)) {
        throw new PeakBindConfigError(`${label}: expected an object of string header values`);
    }
    const entries: [string, string][] = [];
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry !== "string") {
            throw new PeakBindConfigError(`${label}.${key}: header value must be a string`);
        }
        entries.push([key, entry]);
    }
    // Object.fromEntries defines own properties, so a header literally named "__proto__" is kept.
    return Object.fromEntries(entries);
}

function normalizeCost(value: unknown, label: string): ProviderModelConfigLike["cost"] {
    const defaults = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (value === undefined) return defaults;
    if (!isObject(value)) {
        throw new PeakBindConfigError(`${label}: expected an object with numeric cost rates`);
    }
    const cost: ProviderModelConfigLike["cost"] = { ...defaults, ...value };
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const rate = cost[field];
        if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
            throw new PeakBindConfigError(`${label}.${field}: expected a non-negative number`);
        }
    }
    return cost;
}

interface InlineEndpointResult {
    endpoint: ResolvedEndpoint;
    providerId: string;
    providerConfig: ProviderConfigLike;
}

function parseInlineEndpoint(raw: Record<string, unknown>, label: string): InlineEndpointResult {
    validateUnknownKeys(raw, INLINE_ENDPOINT_KEYS, label);
    const providerId = requireNonEmptyString(raw.provider, `${label}.provider`);

    const rawModel = raw.model;
    const rawId = raw.id;
    if (rawModel !== undefined && rawId !== undefined && rawModel !== rawId) {
        throw new PeakBindConfigError(`${label}: "model" and "id" disagree; set only one model id`);
    }
    const modelId = requireNonEmptyString(rawModel ?? rawId, `${label}.model`);
    const baseUrl = requireNonEmptyString(raw.baseUrl, `${label}.baseUrl`);
    const api = requireNonEmptyString(raw.api, `${label}.api`);

    let apiKey: string | undefined;
    if (raw.apiKey !== undefined) {
        apiKey = requireNonEmptyString(raw.apiKey, `${label}.apiKey`);
    }
    let headers: Record<string, string> | undefined;
    if (raw.headers !== undefined) headers = parseHeaders(raw.headers, `${label}.headers`);
    let authHeader: boolean | undefined;
    if (raw.authHeader !== undefined) {
        if (typeof raw.authHeader !== "boolean") {
            throw new PeakBindConfigError(`${label}.authHeader: expected a boolean`);
        }
        authHeader = raw.authHeader;
    }
    let providerName: string | undefined;
    if (raw.providerName !== undefined) providerName = requireNonEmptyString(raw.providerName, `${label}.providerName`);

    let modelName: string | undefined;
    if (raw.name !== undefined) modelName = requireNonEmptyString(raw.name, `${label}.name`);
    let reasoning = false;
    if (raw.reasoning !== undefined) {
        if (typeof raw.reasoning !== "boolean") {
            throw new PeakBindConfigError(`${label}.reasoning: expected a boolean`);
        }
        reasoning = raw.reasoning;
    }
    const input = raw.input !== undefined ? parseInputTypes(raw.input, `${label}.input`) : ["text"];
    const cost = normalizeCost(raw.cost, `${label}.cost`);
    const contextWindow = optionalPositiveNumber(raw.contextWindow, `${label}.contextWindow`) ?? 128000;
    const maxTokens = optionalPositiveNumber(raw.maxTokens, `${label}.maxTokens`) ?? 16384;

    const modelConfig: ProviderModelConfigLike = {
        id: modelId,
        name: modelName ?? modelId,
        reasoning,
        input,
        cost,
        contextWindow,
        maxTokens,
    };
    if (raw.modelHeaders !== undefined) modelConfig.headers = parseHeaders(raw.modelHeaders, `${label}.modelHeaders`);
    if (raw.thinkingLevelMap !== undefined) {
        if (!isObject(raw.thinkingLevelMap)) {
            throw new PeakBindConfigError(`${label}.thinkingLevelMap: expected an object`);
        }
        modelConfig.thinkingLevelMap = raw.thinkingLevelMap;
    }
    for (const key of [
        "promptCache",
        "inputLimits",
        "samplingParams",
        "samplingParamsByThinkingLevel",
        "compat",
    ] as const) {
        if (raw[key] !== undefined) {
            if (!isObject(raw[key])) {
                throw new PeakBindConfigError(`${label}.${key}: expected an object`);
            }
            modelConfig[key] = raw[key];
        }
    }
    if (raw.rank !== undefined) {
        if (typeof raw.rank !== "number" || !Number.isFinite(raw.rank)) {
            throw new PeakBindConfigError(`${label}.rank: expected a number`);
        }
        modelConfig.rank = raw.rank;
    }
    if (raw.label !== undefined) modelConfig.label = requireNonEmptyString(raw.label, `${label}.label`);

    const providerConfig: ProviderConfigLike = {
        baseUrl,
        api,
        models: [modelConfig],
    };
    if (providerName !== undefined) providerConfig.name = providerName;
    if (apiKey !== undefined) providerConfig.apiKey = apiKey;
    if (headers !== undefined) providerConfig.headers = headers;
    if (authHeader !== undefined) providerConfig.authHeader = authHeader;

    return {
        endpoint: {
            kind: "inline",
            provider: providerId,
            modelId,
            source: `${providerId}/${modelId} (inline custom endpoint)`,
        },
        providerId,
        providerConfig,
    };
}

function stableSerialized(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map((entry) => stableSerialized(entry)).join(",")}]`;
    }
    if (isObject(value)) {
        const keys = Object.keys(value).sort();
        return `{${keys
            .map((key) => `${JSON.stringify(key)}:${stableSerialized(value[key])}`)
            .join(",")}}`;
    }
    if (value === undefined) return "undefined";
    return JSON.stringify(value) ?? "undefined";
}

function mergeInlineProvider(
    registry: Map<string, ProviderConfigLike>,
    providerId: string,
    incoming: ProviderConfigLike,
    label: string,
): void {
    const existing = registry.get(providerId);
    if (!existing) {
        registry.set(providerId, incoming);
        return;
    }
    for (const field of ["baseUrl", "api", "apiKey", "name"] as const) {
        if ((existing[field] ?? undefined) !== (incoming[field] ?? undefined)) {
            throw new PeakBindConfigError(
                `${label}: inline endpoint redefines provider "${providerId}" with a different ${field}`,
            );
        }
    }
    if (stableSerialized(existing.headers ?? {}) !== stableSerialized(incoming.headers ?? {})) {
        throw new PeakBindConfigError(`${label}: inline endpoint redefines provider "${providerId}" with different headers`);
    }
    if ((existing.authHeader ?? false) !== (incoming.authHeader ?? false)) {
        throw new PeakBindConfigError(`${label}: inline endpoint redefines provider "${providerId}" with different authHeader`);
    }
    const existingModels = existing.models;
    for (const model of incoming.models) {
        const match = existingModels.find((m) => m.id === model.id);
        if (!match) {
            existingModels.push(model);
            continue;
        }
        if (stableSerialized(match) !== stableSerialized(model)) {
            throw new PeakBindConfigError(
                `${label}: inline endpoint redefines model "${providerId}/${model.id}" with different metadata`,
            );
        }
    }
}

function resolveEndpointSpec(
    spec: unknown,
    context: {
        label: string;
        endpoints: Record<string, unknown>;
        providerRegistry: Map<string, ProviderConfigLike>;
        seenRefs: Set<string>;
    },
): ResolvedEndpoint {
    const { label } = context;
    if (typeof spec === "string") {
        const text = spec.trim();
        if (!text) throw new PeakBindConfigError(`${label}: endpoint reference must not be empty`);
        if (Object.hasOwn(context.endpoints, text)) {
            if (context.seenRefs.has(text)) {
                throw new PeakBindConfigError(`${label}: circular named endpoint reference "${text}"`);
            }
            context.seenRefs.add(text);
            const resolved = resolveEndpointSpec(context.endpoints[text], {
                ...context,
                label: `endpoints.${text}`,
            });
            context.seenRefs.delete(text);
            return {
                ...resolved,
                source: `${text} (${resolved.provider}/${resolved.modelId}${resolved.kind === "inline" ? ", inline" : ""})`,
            };
        }
        if (text.includes("/")) {
            const slash = text.indexOf("/");
            const provider = text.slice(0, slash).trim();
            const modelId = text.slice(slash + 1).trim();
            if (!provider || !modelId) {
                throw new PeakBindConfigError(`${label}: invalid provider/model endpoint "${text}"`);
            }
            return { kind: "catalog", provider, modelId, source: `${provider}/${modelId}` };
        }
        throw new PeakBindConfigError(
            `${label}: "${text}" is neither a configured endpoint name nor a "provider/model" reference`,
        );
    }
    if (isObject(spec)) {
        const parsed = parseInlineEndpoint(spec, label);
        mergeInlineProvider(context.providerRegistry, parsed.providerId, parsed.providerConfig, label);
        return parsed.endpoint;
    }
    throw new PeakBindConfigError(
        `${label}: endpoint must be a "provider/model" string, a named endpoint, or an inline endpoint object`,
    );
}

export function resolveConfigPath(options: { agentDir: string; env?: NodeJS.ProcessEnv; cwd?: string }): string {
    const env = options.env ?? process.env;
    const override = env[CONFIG_ENV_VAR];
    if (typeof override === "string" && override.trim()) {
        return resolve(options.cwd ?? process.cwd(), override.trim());
    }
    return join(options.agentDir, CONFIG_FILE_NAME);
}

export function parsePeakBindConfig(raw: unknown): NormalizedConfig {
    if (!isObject(raw)) {
        throw new PeakBindConfigError(`config root: expected a JSON object, got ${describeType(raw)}`);
    }
    validateUnknownKeys(raw, ROOT_KEYS, "config root");

    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        throw new PeakBindConfigError("enabled: expected a boolean");
    }
    const enabled = raw.enabled ?? true;

    const globalSchedule = normalizeSchedule(raw.schedule, DEFAULT_SCHEDULE, "schedule");
    const globalFailover = normalizeFailover(raw.failover, { enabled: false }, "failover");

    let endpoints: Record<string, unknown> = {};
    if (raw.endpoints !== undefined) {
        if (!isObject(raw.endpoints)) {
            throw new PeakBindConfigError("endpoints: expected an object mapping names to endpoint specs");
        }
        endpoints = raw.endpoints;
    }

    if (!Array.isArray(raw.profiles)) {
        throw new PeakBindConfigError("profiles: expected an array");
    }

    const providerRegistry = new Map<string, ProviderConfigLike>();
    const profiles: NormalizedProfile[] = [];
    const seenVirtualIds = new Set<string>();

    raw.profiles.forEach((entry, index) => {
        const label = `profiles[${index}]`;
        if (!isObject(entry)) {
            throw new PeakBindConfigError(`${label}: expected an object`);
        }
        validateUnknownKeys(entry, PROFILE_KEYS, label);
        const provider = requireNonEmptyString(entry.provider, `${label}.provider`);
        const id = requireNonEmptyString(entry.id, `${label}.id`);
        const virtualKey = `${provider}/${id}`;
        if (seenVirtualIds.has(virtualKey)) {
            throw new PeakBindConfigError(`${label}: duplicate virtual profile "${virtualKey}"`);
        }
        seenVirtualIds.add(virtualKey);

        let name = id;
        if (entry.name !== undefined) name = requireNonEmptyString(entry.name, `${label}.name`);

        let thinkingLevels: ThinkingLevel[] | undefined;
        if (entry.thinkingLevels !== undefined) {
            thinkingLevels = parseThinkingLevels(entry.thinkingLevels, `${label}.thinkingLevels`);
        }
        const contextWindow = optionalPositiveNumber(entry.contextWindow, `${label}.contextWindow`);
        const maxTokens = optionalPositiveNumber(entry.maxTokens, `${label}.maxTokens`);
        let input: ("text" | "image")[] | undefined;
        if (entry.input !== undefined) input = parseInputTypes(entry.input, `${label}.input`);

        if (entry.main === undefined) throw new PeakBindConfigError(`${label}.main: endpoint is required`);
        if (entry.peak === undefined) throw new PeakBindConfigError(`${label}.peak: endpoint is required`);

        const main = resolveEndpointSpec(entry.main, {
            label: `${label}.main`,
            endpoints,
            providerRegistry,
            seenRefs: new Set(),
        });
        const peak = resolveEndpointSpec(entry.peak, {
            label: `${label}.peak`,
            endpoints,
            providerRegistry,
            seenRefs: new Set(),
        });
        const schedule = normalizeSchedule(entry.schedule, globalSchedule, `${label}.schedule`);
        const failover = normalizeFailover(entry.failover, globalFailover, `${label}.failover`);

        profiles.push({
            provider,
            id,
            name,
            thinkingLevels,
            contextWindow,
            maxTokens,
            input,
            main,
            peak,
            schedule,
            failover,
        });
    });

    // Validate every named endpoint, even ones no profile references, without registering
    // their inline providers. This catches malformed definitions and reference cycles early.
    const endpointValidationRegistry = new Map<string, ProviderConfigLike>();
    for (const name of Object.keys(endpoints)) {
        resolveEndpointSpec(name, {
            label: `endpoints.${name}`,
            endpoints,
            providerRegistry: endpointValidationRegistry,
            seenRefs: new Set(),
        });
    }

    const providerRegistrations = [...providerRegistry.entries()].map(([providerId, config]) => ({
        providerId,
        config,
    }));

    return {
        enabled,
        schedule: cloneSchedule(globalSchedule),
        profiles,
        providerRegistrations,
    };
}

export function loadPeakBindConfig(configPath: string): ConfigLoadResult {
    let text: string;
    try {
        text = readFileSync(configPath, "utf8");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") return { configPath, exists: false };
        return {
            configPath,
            exists: true,
            error: `cannot read config: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    let raw: unknown;
    try {
        raw = JSON.parse(withoutBom);
    } catch (error) {
        return {
            configPath,
            exists: true,
            error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    try {
        const config = parsePeakBindConfig(raw);
        return { configPath, exists: true, config, raw };
    } catch (error) {
        return {
            configPath,
            exists: true,
            raw,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

export function describeEndpoint(endpoint: ResolvedEndpoint): string {
    return `${endpoint.provider}/${endpoint.modelId}`;
}

// Re-export a couple of schedule parser types for config tests/users.
export type { NormalizedSchedule, ScheduleConfigInput };
export { cloneSchedule, parseWeekdayEntry };
