import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
    loadPeakBindConfig,
    resolveConfigPath,
    describeEndpoint,
    type NormalizedConfig,
    type NormalizedProfile,
    type ProviderConfigLike,
} from "./config.ts";
import {
    createProfileRouter,
    currentDecision,
    formatLocalNow,
    getStoredBranchState,
    profileLabel,
    type RouteContextLike,
    type RouteRequestLike,
    type RouteResultLike,
} from "./router.ts";
import { formatScheduleSummary } from "./schedule.ts";

interface ExtensionState {
    configPath: string;
    exists: boolean;
    config?: NormalizedConfig;
    error?: string;
    registrationErrors: string[];
    profiles: NormalizedProfile[];
}

const EMPTY_STATE: ExtensionState = {
    configPath: "",
    exists: false,
    registrationErrors: [],
    profiles: [],
};

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function formatStatus(state: ExtensionState, ctx: ExtensionContext): string {
    const lines: string[] = [`peak-bind config: ${state.configPath}`];
    if (state.error) {
        lines.push(`status: ERROR — ${state.error}`);
    } else if (!state.exists) {
        lines.push(`status: no config file (create ${state.configPath} and run /peak-bind reload)`);
    } else if (state.config && !state.config.enabled) {
        lines.push("status: disabled (enabled: false)");
    } else if (state.config) {
        lines.push(`status: loaded — ${state.profiles.length} profile(s)`);
    }
    if (state.registrationErrors.length > 0) {
        lines.push(`registration errors:\n- ${state.registrationErrors.join("\n- ")}`);
    }

    const now = new Date();
    for (const profile of state.profiles) {
        lines.push("");
        lines.push(`profile ${profileLabel(profile)} — ${profile.name}`);
        lines.push(`  main: ${describeEndpoint(profile.main)}${profile.main.kind === "inline" ? " (inline)" : ""}`);
        lines.push(`  peak: ${describeEndpoint(profile.peak)}${profile.peak.kind === "inline" ? " (inline)" : ""}`);
        lines.push(`  schedule: ${formatScheduleSummary(profile.schedule)}`);
        lines.push(
            `  failover: ${profile.failover.enabled ? "enabled (breaks strict pinning)" : "off (strict pinning)"}`,
        );
        const decision = currentDecision(profile, now);
        const chosen = decision.endpoint === "peak" ? profile.peak : profile.main;
        lines.push(
            `  now: ${formatLocalNow(profile, now)} → ${decision.evaluation.peak ? "PEAK" : "OFF-PEAK"} ` +
                `(a new chat would bind ${decision.endpoint}: ${describeEndpoint(chosen)})`,
        );
        const stored = getStoredBranchState(ctx as unknown as RouteContextLike, profile);
        if (stored) {
            lines.push(
                `  session binding: ${stored.endpoint} → ${stored.provider}/${stored.model} ` +
                    `(since ${stored.boundAt}, reason ${stored.reason})`,
            );
        } else {
            lines.push("  session binding: none on this branch (first chat will pick by clock)");
        }
    }
    return lines.join("\n");
}

const FOOTER_STATUS_TTL_MS = 5000;

interface FooterStatusState {
    shown: string | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
}

function clearFooterStatus(ctx: ExtensionContext, footer: FooterStatusState): void {
    if (footer.timer !== undefined) {
        clearTimeout(footer.timer);
        footer.timer = undefined;
    }
    footer.shown = undefined;
    try {
        ctx.ui.setStatus("peak-bind", undefined);
    } catch {
        // Status display is best-effort.
    }
}

function refreshFooter(
    state: ExtensionState,
    ctx: ExtensionContext,
    footer: FooterStatusState,
    options: { force?: boolean } = {},
): void {
    try {
        const model = ctx.model;
        const profile = model
            ? state.profiles.find((p) => p.provider === model.provider && p.id === model.id)
            : undefined;
        if (!profile) {
            clearFooterStatus(ctx, footer);
            return;
        }
        const stored = getStoredBranchState(ctx as unknown as RouteContextLike, profile);
        let text: string;
        if (stored) {
            text = `peak-bind: ${stored.endpoint} → ${stored.provider}/${stored.model}`;
        } else {
            const decision = currentDecision(profile, new Date());
            const chosen = decision.endpoint === "peak" ? profile.peak : profile.main;
            text = `peak-bind: unbound → next chat ${decision.endpoint} (${chosen.provider}/${chosen.modelId})`;
        }
        // Re-show only when the text changes or the caller asked for a forced refresh.
        // Otherwise the transient status stays hidden after its timer cleared it.
        if (!options.force && text === footer.shown) return;
        if (footer.timer !== undefined) {
            clearTimeout(footer.timer);
            footer.timer = undefined;
        }
        footer.shown = text;
        ctx.ui.setStatus("peak-bind", text);
        const timer = setTimeout(() => {
            if (footer.timer !== timer) return;
            footer.timer = undefined;
            try {
                ctx.ui.setStatus("peak-bind", undefined);
            } catch {
                // Status display is best-effort.
            }
        }, FOOTER_STATUS_TTL_MS);
        footer.timer = timer;
        timer.unref?.();
    } catch {
        // Status display is best-effort.
    }
}

export default function peakBindExtension(pi: ExtensionAPI): void {
    let state: ExtensionState = { ...EMPTY_STATE };
    const footer: FooterStatusState = { shown: undefined, timer: undefined };
    const registeredVirtuals: { provider: string; id: string }[] = [];
    const registeredProviders: string[] = [];

    function unregisterOwnRegistrations(): void {
        for (const { provider, id } of registeredVirtuals.splice(0)) {
            try {
                pi.unregisterVirtualModel(provider, id);
            } catch {
                // Best-effort during reload.
            }
        }
        for (const providerId of registeredProviders.splice(0)) {
            try {
                pi.unregisterProvider(providerId);
            } catch {
                // Best-effort during reload.
            }
        }
    }

    function loadAndRegister(): void {
        unregisterOwnRegistrations();
        const configPath = resolveConfigPath({ agentDir: getAgentDir(), env: process.env });
        const loaded = loadPeakBindConfig(configPath);
        const next: ExtensionState = {
            configPath,
            exists: loaded.exists,
            config: loaded.config,
            error: loaded.error,
            registrationErrors: [],
            profiles: [],
        };
        if (loaded.config && loaded.config.enabled) {
            next.profiles = loaded.config.profiles;
            for (const registration of loaded.config.providerRegistrations) {
                try {
                    pi.registerProvider(registration.providerId, registration.config as never);
                    registeredProviders.push(registration.providerId);
                } catch (error) {
                    next.registrationErrors.push(
                        `provider "${registration.providerId}": ${errorMessage(error)}`,
                    );
                }
            }
            for (const profile of loaded.config.profiles) {
                const router = createProfileRouter(profile);
                try {
                    pi.registerVirtualModel({
                        provider: profile.provider,
                        id: profile.id,
                        name: profile.name,
                        thinkingLevels: profile.thinkingLevels,
                        contextWindow: profile.contextWindow,
                        maxTokens: profile.maxTokens,
                        input: profile.input,
                        route: (request, ctx) =>
                            router(request as RouteRequestLike, ctx as unknown as RouteContextLike) as unknown as RouteResultLike,
                    } as never);
                    registeredVirtuals.push({ provider: profile.provider, id: profile.id });
                } catch (error) {
                    next.registrationErrors.push(`profile "${profileLabel(profile)}": ${errorMessage(error)}`);
                }
            }
        }
        state = next;
    }

    loadAndRegister();

    pi.on("session_start", async (_event, ctx) => {
        if (state.error) {
            ctx.ui.notify(`peak-bind: ${state.error}`, "error");
        } else if (state.registrationErrors.length > 0) {
            ctx.ui.notify(`peak-bind: ${state.registrationErrors.join("; ")}`, "error");
        }
        refreshFooter(state, ctx, footer, { force: true });
    });

    pi.on("model_select", async (_event, ctx) => {
        refreshFooter(state, ctx, footer);
    });

    pi.on("turn_end", async (_event, ctx) => {
        refreshFooter(state, ctx, footer);
    });

    pi.on("session_tree", async (_event, ctx) => {
        refreshFooter(state, ctx, footer, { force: true });
    });

    pi.registerCommand("peak-bind", {
        description: "Show or reload peak-bind routing config (/peak-bind status | /peak-bind reload)",
        handler: async (args, ctx) => {
            const sub = (args ?? "").trim().toLowerCase();
            if (sub === "" || sub === "status") {
                ctx.ui.notify(formatStatus(state, ctx), "info");
                return;
            }
            if (sub === "reload") {
                loadAndRegister();
                if (state.error) {
                    ctx.ui.notify(`peak-bind reload failed: ${state.error}`, "error");
                } else if (!state.exists) {
                    ctx.ui.notify(`peak-bind config not found at ${state.configPath}; no virtual models registered.`, "warning");
                } else if (!state.config?.enabled) {
                    ctx.ui.notify(`peak-bind config at ${state.configPath} is disabled (enabled: false).`, "info");
                } else {
                    const extra =
                        state.registrationErrors.length > 0
                            ? ` Registration errors: ${state.registrationErrors.join("; ")}`
                            : "";
                    ctx.ui.notify(
                        `peak-bind reloaded ${state.profiles.length} profile(s) from ${state.configPath}.${extra}`,
                        state.registrationErrors.length > 0 ? "error" : "info",
                    );
                }
                refreshFooter(state, ctx, footer, { force: true });
                return;
            }
            ctx.ui.notify("Usage: /peak-bind [status | reload]", "warning");
        },
    });
}
