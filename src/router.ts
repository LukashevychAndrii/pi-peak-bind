import type { NormalizedProfile, ResolvedEndpoint } from "./config.ts";
import { evaluateSchedule, getLocalDateTime, type ScheduleEvaluation } from "./schedule.ts";

export const VIRTUAL_MODEL_STATE_ENTRY = "pi.virtual-model-state";
export const VIRTUAL_MODEL_API = "pi-virtual";

export type BindingEndpoint = "main" | "peak";
export type BindingReason = "peak" | "off-peak" | "recovered" | "failover" | "user";

export interface PeakBindState {
    /** Which profile endpoint this chat is bound to. */
    endpoint: BindingEndpoint;
    /** Physical provider/model chosen when the chat was bound. */
    provider: string;
    model: string;
    /** ISO timestamp when the binding was first stored on this session branch. */
    boundAt: string;
    reason: BindingReason;
}

export interface PhysicalModelLike {
    provider: string;
    id: string;
    [key: string]: unknown;
}

export interface RouteRequestLike {
    reason: "user" | "continuation" | "retry" | "direct";
    thinkingLevel: string;
    previous?: { model: PhysicalModelLike; thinkingLevel?: string };
    failed?: {
        model: PhysicalModelLike;
        thinkingLevel?: string;
        message: { stopReason?: string; errorMessage?: string };
    };
    state?: unknown;
    messages?: readonly unknown[];
    signal?: AbortSignal;
}

export interface RouteContextLike {
    modelRegistry: {
        find(provider: string, id: string): PhysicalModelLike | undefined;
        hasConfiguredAuth(model: PhysicalModelLike): boolean;
    };
    sessionManager?: {
        getBranch(): readonly unknown[];
    };
}

export interface RouteResultLike {
    model: PhysicalModelLike;
    thinkingLevel: string;
    state?: PeakBindState;
}

export interface RouterOptions {
    now?: () => Date;
}

interface CheckResult {
    ok: boolean;
    model?: PhysicalModelLike;
    error?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function endpointForRole(profile: NormalizedProfile, role: BindingEndpoint): ResolvedEndpoint {
    return role === "peak" ? profile.peak : profile.main;
}

export function profileLabel(profile: NormalizedProfile): string {
    return `${profile.provider}/${profile.id}`;
}

function makeState(
    profile: NormalizedProfile,
    role: BindingEndpoint,
    reason: BindingReason,
    timestamp: Date,
    provider?: string,
    model?: string,
): PeakBindState {
    const endpoint = endpointForRole(profile, role);
    return {
        endpoint: role,
        provider: provider ?? endpoint.provider,
        model: model ?? endpoint.modelId,
        boundAt: timestamp.toISOString(),
        reason,
    };
}

export function normalizeState(value: unknown, profile: NormalizedProfile): PeakBindState | undefined {
    if (!isObject(value)) return undefined;
    let role: BindingEndpoint | undefined;
    if (value.endpoint === "main" || value.endpoint === "peak") role = value.endpoint;
    const provider = typeof value.provider === "string" && value.provider.trim() ? value.provider.trim() : undefined;
    const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : undefined;
    if (!role) {
        if (provider && model) {
            const match = matchEndpoint(profile, provider, model);
            if (match) role = match;
        }
    }
    if (!role) return undefined;
    const endpoint = endpointForRole(profile, role);
    const boundAt =
        typeof value.boundAt === "string" && value.boundAt.trim() ? value.boundAt : new Date(0).toISOString();
    const reasonRaw = value.reason;
    const reason: BindingReason =
        reasonRaw === "peak" ||
        reasonRaw === "off-peak" ||
        reasonRaw === "recovered" ||
        reasonRaw === "failover" ||
        reasonRaw === "user"
            ? reasonRaw
            : "recovered";
    return {
        endpoint: role,
        provider: provider ?? endpoint.provider,
        model: model ?? endpoint.modelId,
        boundAt,
        reason,
    };
}

export function matchEndpoint(
    profile: NormalizedProfile,
    provider: string,
    modelId: string,
): BindingEndpoint | undefined {
    if (profile.main.provider === provider && profile.main.modelId === modelId) return "main";
    if (profile.peak.provider === provider && profile.peak.modelId === modelId) return "peak";
    return undefined;
}

function getBranchEntries(ctx: RouteContextLike): readonly unknown[] {
    try {
        return ctx.sessionManager?.getBranch() ?? [];
    } catch {
        return [];
    }
}

export function getStoredBranchState(ctx: RouteContextLike, profile: NormalizedProfile): PeakBindState | undefined {
    const branch = getBranchEntries(ctx);
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (!isObject(entry) || entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
        const data = entry.data;
        if (!isObject(data) || data.provider !== profile.provider || data.modelId !== profile.id) continue;
        const state = normalizeState(data.state, profile);
        if (state) return state;
    }
    return undefined;
}

function matchingAssistantModel(
    profile: NormalizedProfile,
    message: unknown,
): { provider: string; model: string } | undefined {
    if (!isObject(message) || message.role !== "assistant") return undefined;
    if (message.api === VIRTUAL_MODEL_API) return undefined;
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
    if (typeof message.provider !== "string" || typeof message.model !== "string") return undefined;
    if (!message.provider || !message.model) return undefined;
    if (!matchEndpoint(profile, message.provider, message.model)) return undefined;
    return { provider: message.provider, model: message.model };
}

function latestAssistantPhysicalModel(
    ctx: RouteContextLike,
    profile: NormalizedProfile,
): { provider: string; model: string } | undefined {
    const branch = getBranchEntries(ctx);
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (!isObject(entry) || entry.type !== "message") continue;
        const found = matchingAssistantModel(profile, entry.message);
        if (found) return found;
    }
    return undefined;
}

function latestAssistantPhysicalModelInMessages(
    profile: NormalizedProfile,
    messages: readonly unknown[] | undefined,
): { provider: string; model: string } | undefined {
    if (!Array.isArray(messages)) return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
        const item = messages[i];
        const direct = matchingAssistantModel(profile, item);
        if (direct) return direct;
        if (isObject(item)) {
            const wrapped = matchingAssistantModel(profile, item.message);
            if (wrapped) return wrapped;
        }
    }
    return undefined;
}

function bindingFromPhysical(
    profile: NormalizedProfile,
    provider: string,
    model: string,
    timestamp: Date,
): PeakBindState | undefined {
    const role = matchEndpoint(profile, provider, model);
    if (!role) return undefined;
    return makeState(profile, role, "recovered", timestamp, provider, model);
}

/** Latest binding recoverable from the active branch (state entry or latest assistant provider). */
export function getRecoveredBranchBinding(
    ctx: RouteContextLike,
    profile: NormalizedProfile,
    timestamp: Date = new Date(),
): PeakBindState | undefined {
    const state = getStoredBranchState(ctx, profile);
    if (state) return state;
    const assistant = latestAssistantPhysicalModel(ctx, profile);
    if (assistant) return bindingFromPhysical(profile, assistant.provider, assistant.model, timestamp);
    return undefined;
}

function missingModelError(profile: NormalizedProfile, binding: PeakBindState): string {
    return (
        `peak-bind: profile ${profileLabel(profile)} is bound to its ${binding.endpoint} endpoint ` +
        `"${binding.provider}/${binding.model}", but that physical model is not in Pi's model catalog. ` +
        `Check the endpoint config, define it in models.json, or use an inline custom endpoint.`
    );
}

function missingCredentialsError(profile: NormalizedProfile, binding: PeakBindState): string {
    return (
        `peak-bind: profile ${profileLabel(profile)} is bound to its ${binding.endpoint} endpoint ` +
        `"${binding.provider}/${binding.model}", but provider "${binding.provider}" has no configured credentials. ` +
        `Run /login for "${binding.provider}" (or add its API key), or enable failover in peak-bind config ` +
        `(note: failover breaks strict pinning).`
    );
}

function checkBinding(binding: PeakBindState, ctx: RouteContextLike, profile: NormalizedProfile): CheckResult {
    let model: PhysicalModelLike | undefined;
    try {
        model = ctx.modelRegistry.find(binding.provider, binding.model);
    } catch (error) {
        return {
            ok: false,
            error: `peak-bind: profile ${profileLabel(profile)} failed to look up "${binding.provider}/${binding.model}": ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
    if (!model) return { ok: false, error: missingModelError(profile, binding) };
    let hasCredentials = false;
    try {
        hasCredentials = Boolean(ctx.modelRegistry.hasConfiguredAuth(model));
    } catch {
        hasCredentials = false;
    }
    if (!hasCredentials) return { ok: false, model, error: missingCredentialsError(profile, binding) };
    return { ok: true, model };
}

const CAPACITY_ERROR_PATTERN =
    /capacity|overload|rate.?limit|too many requests|quota|resource.?exhausted|\b429\b|\b503\b|\b529\b|server.?busy|temporarily unavailable/i;

export function isCapacityFailure(failed: RouteRequestLike["failed"]): boolean {
    if (!failed?.message) return false;
    const message = failed.message;
    const text = `${message.errorMessage ?? ""} ${message.stopReason ?? ""}`;
    return CAPACITY_ERROR_PATTERN.test(text);
}

export function decideFreshBinding(
    profile: NormalizedProfile,
    now: Date,
): { state: PeakBindState; evaluation: ScheduleEvaluation } {
    const evaluation = evaluateSchedule(profile.schedule, now);
    const role: BindingEndpoint = evaluation.peak ? "peak" : "main";
    const state = makeState(profile, role, evaluation.peak ? "peak" : "off-peak", now);
    return { state, evaluation };
}

export function currentDecision(
    profile: NormalizedProfile,
    now: Date,
): { endpoint: BindingEndpoint; evaluation: ScheduleEvaluation } {
    const evaluation = evaluateSchedule(profile.schedule, now);
    return { endpoint: evaluation.peak ? "peak" : "main", evaluation };
}

/**
 * Build the virtual model route handler for one profile.
 *
 * Binding is decided once, on the first non-direct request of a session branch without a
 * stored `pi.virtual-model-state` entry. Later requests (`user`, `continuation`, `retry`)
 * reuse the stored physical endpoint even if the clock has crossed a window boundary.
 */
export function createProfileRouter(profile: NormalizedProfile, options: RouterOptions = {}) {
    const now = options.now ?? (() => new Date());
    const failoverEnabled = profile.failover.enabled;

    function failoverToAlternate(
        binding: PeakBindState,
        ctx: RouteContextLike,
        timestamp: Date,
    ): { binding: PeakBindState; check: CheckResult } {
        const alternateRole: BindingEndpoint = binding.endpoint === "peak" ? "main" : "peak";
        const alternate = makeState(profile, alternateRole, "failover", timestamp);
        return { binding: alternate, check: checkBinding(alternate, ctx, profile) };
    }

    function routeDirect(request: RouteRequestLike, ctx: RouteContextLike): RouteResultLike {
        let binding = getStoredBranchState(ctx, profile);
        if (!binding && request.previous?.model) {
            binding = bindingFromPhysical(
                profile,
                request.previous.model.provider,
                request.previous.model.id,
                now(),
            );
        }
        if (!binding) {
            const assistant = latestAssistantPhysicalModel(ctx, profile);
            if (assistant) binding = bindingFromPhysical(profile, assistant.provider, assistant.model, now());
        }
        if (!binding) {
            const assistant = latestAssistantPhysicalModelInMessages(profile, request.messages);
            if (assistant) binding = bindingFromPhysical(profile, assistant.provider, assistant.model, now());
        }
        if (!binding) {
            binding = decideFreshBinding(profile, now()).state;
        }

        let check = checkBinding(binding, ctx, profile);
        if (!check.ok && failoverEnabled) {
            const alternate = failoverToAlternate(binding, ctx, now());
            if (alternate.check.ok) {
                binding = alternate.binding;
                check = alternate.check;
            } else if (check.error) {
                throw new Error(
                    `${check.error} Failover endpoint "${alternate.binding.endpoint}" is unavailable: ${alternate.check.error}`,
                );
            }
        }
        if (!check.ok || !check.model) {
            throw new Error(check.error ?? `peak-bind: cannot route ${profileLabel(profile)} (direct request)`);
        }
        // Direct requests have no router state; Pi ignores returned state for them.
        return { model: check.model, thinkingLevel: request.thinkingLevel };
    }

    return function route(request: RouteRequestLike, ctx: RouteContextLike): RouteResultLike {
        if (request.reason === "direct") {
            return routeDirect(request, ctx);
        }

        // 1. Reuse router state from the active session branch. Never re-evaluate the clock here.
        const fromRequest = normalizeState(request.state, profile);
        let binding = fromRequest ?? getStoredBranchState(ctx, profile);

        // 2. First request on a branch without a binding: evaluate the clock once and persist it.
        if (!binding) {
            const timestamp = now();
            const fresh = decideFreshBinding(profile, timestamp);
            binding = fresh.state;
            const check = checkBinding(binding, ctx, profile);
            if (check.ok && check.model) {
                return { model: check.model, thinkingLevel: request.thinkingLevel, state: binding };
            }
            if (failoverEnabled) {
                const alternate = failoverToAlternate(binding, ctx, timestamp);
                if (alternate.check.ok && alternate.check.model) {
                    return {
                        model: alternate.check.model,
                        thinkingLevel: request.thinkingLevel,
                        state: alternate.binding,
                    };
                }
                throw new Error(
                    `${check.error ?? `peak-bind: cannot route ${profileLabel(profile)}`} Failover endpoint ` +
                        `"${alternate.binding.endpoint}" is unavailable: ${alternate.check.error}`,
                );
            }
            throw new Error(check.error ?? `peak-bind: cannot route ${profileLabel(profile)}`);
        }

        // 3. Optional capacity failover (off by default; breaks strict pinning when enabled).
        if (failoverEnabled && request.reason === "retry" && isCapacityFailure(request.failed)) {
            const alternate = failoverToAlternate(binding, ctx, now());
            if (alternate.check.ok && alternate.check.model) {
                return {
                    model: alternate.check.model,
                    thinkingLevel: request.thinkingLevel,
                    state: alternate.binding,
                };
            }
        }

        const check = checkBinding(binding, ctx, profile);
        if (check.ok && check.model) {
            // Returning undefined keeps the current state unchanged (bound once, reused forever).
            return { model: check.model, thinkingLevel: request.thinkingLevel };
        }

        if (failoverEnabled) {
            const alternate = failoverToAlternate(binding, ctx, now());
            if (alternate.check.ok && alternate.check.model) {
                return {
                    model: alternate.check.model,
                    thinkingLevel: request.thinkingLevel,
                    state: alternate.binding,
                };
            }
            throw new Error(
                `${check.error ?? `peak-bind: cannot route ${profileLabel(profile)}`} Failover endpoint ` +
                    `"${alternate.binding.endpoint}" is unavailable: ${alternate.check.error}`,
            );
        }

        throw new Error(check.error ?? `peak-bind: cannot route ${profileLabel(profile)}`);
    };
}

export function formatLocalNow(profile: NormalizedProfile, now: Date): string {
    const info = getLocalDateTime(now, profile.schedule.timezone);
    return `${info.date} ${info.time} ${info.weekdayName} (${profile.schedule.timezone})`;
}
