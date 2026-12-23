import test from "node:test";
import assert from "node:assert/strict";
import { parsePeakBindConfig, type NormalizedProfile } from "../src/config.ts";
import {
    createProfileRouter,
    getRecoveredBranchBinding,
    getStoredBranchState,
    normalizeState,
    type PhysicalModelLike,
    type RouteContextLike,
    type RouteRequestLike,
} from "../src/router.ts";

const MON_PEAK = new Date("2026-12-21T02:00:00Z"); // Monday 02:00 UTC -> inside 01:00-04:00
const MON_OFF_PEAK = new Date("2026-12-21T05:00:00Z"); // Monday 05:00 UTC -> outside windows
const MON_PEAK_LATE = new Date("2026-12-21T07:00:00Z"); // Monday 07:00 UTC -> inside 06:00-10:00
const MAIN = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
const PEAK = { provider: "vercel-ai-gateway", id: "deepseek/deepseek-v4.1-flash" };

function makeProfile(overrides: Record<string, unknown> = {}): NormalizedProfile {
    const config = parsePeakBindConfig({
        schedule: {
            timezone: "UTC",
            weekdays: ["Mon"],
            windows: [
                { start: "01:00", end: "04:00" },
                { start: "06:00", end: "10:00" },
            ],
        },
        profiles: [
            {
                provider: "peak-bind",
                id: "deepseek-v4.1-flash-1214",
                name: "DS V4.1 Flash 1214 (opencode + vercel)",
                main: "opencode-go/deepseek-v4.1-flash",
                peak: "vercel-ai-gateway/deepseek/deepseek-v4.1-flash",
                ...overrides,
            },
        ],
    });
    return config.profiles[0];
}

function makeModel(provider: string, id: string): PhysicalModelLike {
    return { provider, id, name: id, api: "test" };
}

interface FakeCtxOptions {
    available?: Record<string, boolean>;
    present?: Record<string, boolean>;
    branch?: unknown[];
}

function makeCtx(options: FakeCtxOptions = {}): RouteContextLike {
    const models = new Map<string, PhysicalModelLike>();
    models.set(`${MAIN.provider}/${MAIN.id}`, makeModel(MAIN.provider, MAIN.id));
    models.set(`${PEAK.provider}/${PEAK.id}`, makeModel(PEAK.provider, PEAK.id));
    const available = options.available ?? {
        [MAIN.provider]: true,
        [PEAK.provider]: true,
    };
    const present = options.present ?? {};
    const branch = options.branch ?? [];
    return {
        modelRegistry: {
            find(provider: string, id: string) {
                const key = `${provider}/${id}`;
                if (present[key] === false) return undefined;
                return models.get(key);
            },
            hasConfiguredAuth(model: PhysicalModelLike) {
                return available[model.provider] !== false;
            },
        },
        sessionManager: {
            getBranch: () => branch,
        },
    };
}

function stateEntry(data: { provider: string; modelId: string; state: unknown }): unknown {
    return { type: "custom", id: "state-1", parentId: null, timestamp: "2026-12-21T02:00:00.000Z", customType: "pi.virtual-model-state", data };
}

function assistantEntry(provider: string, model: string, extra: Record<string, unknown> = {}): unknown {
    return {
        type: "message",
        id: "msg-1",
        parentId: null,
        timestamp: "2026-12-21T02:00:00.000Z",
        message: { role: "assistant", provider, model, api: "openai-completions", stopReason: "stop", ...extra },
    };
}

function request(reason: RouteRequestLike["reason"], extra: Partial<RouteRequestLike> = {}): RouteRequestLike {
    return { reason, thinkingLevel: "high", ...extra };
}

test("first request in a peak window binds peak and persists state", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const result = router(request("user"), makeCtx());
    assert.equal(result.model.provider, "vercel-ai-gateway");
    assert.equal(result.model.id, "deepseek/deepseek-v4.1-flash");
    assert.equal(result.thinkingLevel, "high");
    assert.ok(result.state);
    assert.equal(result.state!.endpoint, "peak");
    assert.equal(result.state!.provider, "vercel-ai-gateway");
    assert.equal(result.state!.model, "deepseek/deepseek-v4.1-flash");
    assert.equal(result.state!.boundAt, MON_PEAK.toISOString());
    assert.equal(result.state!.reason, "peak");
});

test("first request off-peak binds main and persists state", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const result = router(request("user"), makeCtx());
    assert.equal(result.model.provider, "opencode-go");
    assert.equal(result.model.id, "deepseek-v4.1-flash");
    assert.equal(result.state?.endpoint, "main");
    assert.equal(result.state?.reason, "off-peak");
    assert.equal(result.state?.boundAt, MON_OFF_PEAK.toISOString());
});

test("sticky binding: clock crossing window boundaries on user/continuation/retry never re-evaluates", () => {
    const profile = makeProfile();
    let clockCalls = 0;
    let current = MON_PEAK;
    const now = () => {
        clockCalls += 1;
        return current;
    };
    const router = createProfileRouter(profile, { now });
    const ctx = makeCtx();

    const first = router(request("user"), ctx);
    assert.equal(first.model.provider, "vercel-ai-gateway");
    assert.equal(clockCalls, 1);

    // Move the clock out of peak, then send a new user message in the same chat.
    current = MON_OFF_PEAK;
    const second = router(request("user", { state: first.state }), ctx);
    assert.equal(second.model.provider, "vercel-ai-gateway");
    assert.equal(second.model.id, "deepseek/deepseek-v4.1-flash");
    assert.equal(second.state, undefined, "stored state must be kept unchanged");
    assert.equal(clockCalls, 1, "clock must not be consulted again for a bound chat");

    // Tool continuation after another boundary crossing.
    current = MON_PEAK_LATE;
    const cont = router(request("continuation", { state: first.state }), ctx);
    assert.equal(cont.model.provider, "vercel-ai-gateway");
    assert.equal(cont.state, undefined);
    assert.equal(clockCalls, 1);

    // Retry after a failed request stays on the same physical model.
    current = MON_OFF_PEAK;
    const retry = router(
        request("retry", {
            state: first.state,
            failed: {
                model: makeModel("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash"),
                thinkingLevel: "high",
                message: { stopReason: "error", errorMessage: "Provider returned error" },
            },
        }),
        ctx,
    );
    assert.equal(retry.model.provider, "vercel-ai-gateway");
    assert.equal(retry.state, undefined);
    assert.equal(clockCalls, 1);
});

test("sticky binding works the other way too: main bound off-peak stays main in peak", () => {
    const profile = makeProfile();
    let current = MON_OFF_PEAK;
    const router = createProfileRouter(profile, { now: () => current });
    const ctx = makeCtx();
    const first = router(request("user"), ctx);
    assert.equal(first.model.provider, "opencode-go");
    current = MON_PEAK;
    const second = router(request("user", { state: first.state }), ctx);
    assert.equal(second.model.provider, "opencode-go");
    assert.equal(second.state, undefined);
});

test("stored state with reason 'user' is still reused without re-evaluating the clock", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const userState = {
        endpoint: "main",
        provider: MAIN.provider,
        model: MAIN.id,
        boundAt: MON_OFF_PEAK.toISOString(),
        reason: "user",
    };
    const result = router(request("user", { state: userState }), makeCtx());
    assert.equal(result.model.provider, "opencode-go");
    assert.equal(result.state, undefined);
});

test("stored state with only { endpoint, boundAt, reason } resolves physical model from profile", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const legacy = { endpoint: "peak", boundAt: MON_PEAK.toISOString(), reason: "peak" };
    const result = router(request("user", { state: legacy }), makeCtx());
    assert.equal(result.model.provider, "vercel-ai-gateway");
    assert.equal(result.state, undefined);
});

test("binding survives config endpoint changes because physical provider/model are stored", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const pinned = {
        endpoint: "peak",
        provider: PEAK.provider,
        model: PEAK.id,
        boundAt: MON_PEAK.toISOString(),
        reason: "peak",
    };
    const result = router(request("user", { state: pinned }), makeCtx());
    assert.equal(result.model.provider, "vercel-ai-gateway");
});

test("missing credentials gives a clear error and does not silently switch when failover is off", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const ctx = makeCtx({ available: { [MAIN.provider]: true, [PEAK.provider]: false } });
    assert.throws(
        () => router(request("user"), ctx),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /vercel-ai-gateway\/deepseek\/deepseek-v4\.1-flash/);
            assert.match(error.message, /no configured credentials/i);
            assert.match(error.message, /failover/i);
            return true;
        },
    );

    // Also for an already-bound chat.
    const bound = router(request("user"), makeCtx());
    const ctxNoPeak = makeCtx({ available: { [MAIN.provider]: true, [PEAK.provider]: false } });
    assert.throws(
        () => router(request("user", { state: bound.state }), ctxNoPeak),
        /no configured credentials/i,
    );
});

test("missing physical model in catalog gives a clear error", () => {
    const profile = makeProfile();
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const ctx = makeCtx({ present: { [`${PEAK.provider}/${PEAK.id}`]: false } });
    assert.throws(() => router(request("user"), ctx), /not in Pi's model catalog/i);
});

test("failover disabled (default): retry on capacity error keeps the pinned endpoint", () => {
    const profile = makeProfile();
    assert.equal(profile.failover.enabled, false);
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const ctx = makeCtx();
    const first = router(request("user"), ctx);
    const retry = router(
        request("retry", {
            state: first.state,
            failed: {
                model: makeModel(PEAK.provider, PEAK.id),
                thinkingLevel: "high",
                message: { stopReason: "error", errorMessage: "429 rate limit exceeded" },
            },
        }),
        ctx,
    );
    assert.equal(retry.model.provider, "vercel-ai-gateway");
    assert.equal(retry.state, undefined);
});

test("failover enabled switches on capacity retry and on missing credentials, updating state", () => {
    const profile = makeProfile({ failover: { enabled: true } });
    assert.equal(profile.failover.enabled, true);
    let current = MON_PEAK;
    const router = createProfileRouter(profile, { now: () => current });
    const ctx = makeCtx();

    const first = router(request("user"), ctx);
    assert.equal(first.model.provider, "vercel-ai-gateway");
    assert.equal(first.state?.endpoint, "peak");

    const retry = router(
        request("retry", {
            state: first.state,
            failed: {
                model: makeModel(PEAK.provider, PEAK.id),
                thinkingLevel: "high",
                message: { stopReason: "error", errorMessage: "Provider overloaded (503)" },
            },
        }),
        ctx,
    );
    assert.equal(retry.model.provider, "opencode-go");
    assert.equal(retry.state?.endpoint, "main");
    assert.equal(retry.state?.reason, "failover");
    assert.equal(retry.state?.boundAt, current.toISOString());

    // The failed-over binding is sticky on the next user request.
    current = MON_OFF_PEAK;
    const next = router(request("user", { state: retry.state }), ctx);
    assert.equal(next.model.provider, "opencode-go");
    assert.equal(next.state, undefined);

    // Missing credentials on the bound endpoint also fails over when enabled.
    const noPeakCtx = makeCtx({ available: { [MAIN.provider]: true, [PEAK.provider]: false } });
    const failedOver = router(request("user", { state: first.state }), noPeakCtx);
    assert.equal(failedOver.model.provider, "opencode-go");
    assert.equal(failedOver.state?.endpoint, "main");
    assert.equal(failedOver.state?.reason, "failover");

    // Non-capacity errors do not switch.
    const normalError = router(
        request("retry", {
            state: first.state,
            failed: {
                model: makeModel(PEAK.provider, PEAK.id),
                thinkingLevel: "high",
                message: { stopReason: "error", errorMessage: "400 invalid request" },
            },
        }),
        ctx,
    );
    assert.equal(normalError.model.provider, "vercel-ai-gateway");
    assert.equal(normalError.state, undefined);
});

test("failover enabled: first request with missing peak credentials binds main with failover reason", () => {
    const profile = makeProfile({ failover: { enabled: true } });
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const ctx = makeCtx({ available: { [MAIN.provider]: true, [PEAK.provider]: false } });
    const result = router(request("user"), ctx);
    assert.equal(result.model.provider, "opencode-go");
    assert.equal(result.state?.endpoint, "main");
    assert.equal(result.state?.reason, "failover");
});

test("failover enabled throws a combined error when both endpoints lack credentials", () => {
    const profile = makeProfile({ failover: { enabled: true } });
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const ctx = makeCtx({ available: { [MAIN.provider]: false, [PEAK.provider]: false } });
    assert.throws(
        () => router(request("user"), ctx),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /vercel-ai-gateway/);
            assert.match(error.message, /Failover endpoint "main" is unavailable/);
            assert.match(error.message, /opencode-go/);
            return true;
        },
    );
});

test("direct requests recover binding from request.previous when no state is available", () => {
    const profile = makeProfile();
    // Clock says off-peak, but previous successful response was peak -> direct stays peak.
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const ctx = makeCtx(); // empty branch
    const result = router(
        request("direct", { previous: { model: makeModel(PEAK.provider, PEAK.id), thinkingLevel: "high" } }),
        ctx,
    );
    assert.equal(result.model.provider, "vercel-ai-gateway");
    assert.equal(result.state, undefined);

    // Previous main when clock says peak -> direct stays main.
    const router2 = createProfileRouter(profile, { now: () => MON_PEAK });
    const result2 = router2(
        request("direct", { previous: { model: makeModel(MAIN.provider, MAIN.id), thinkingLevel: "high" } }),
        ctx,
    );
    assert.equal(result2.model.provider, "opencode-go");
});

test("direct requests recover binding from the latest matching pi.virtual-model-state entry on the branch", () => {
    const profile = makeProfile();
    const branch = [
        stateEntry({
            provider: "peak-bind",
            modelId: "deepseek-v4.1-flash-1214",
            state: { endpoint: "peak", provider: PEAK.provider, model: PEAK.id, boundAt: MON_PEAK.toISOString(), reason: "peak" },
        }),
    ];
    // Clock says off-peak, previous message says main, but branch state says peak -> state wins.
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const ctx = makeCtx({ branch });
    const result = router(
        request("direct", { previous: { model: makeModel(MAIN.provider, MAIN.id), thinkingLevel: "high" } }),
        ctx,
    );
    assert.equal(result.model.provider, "vercel-ai-gateway");
    assert.equal(result.state, undefined);
});

test("direct requests ignore state entries for other virtual models and recover from latest assistant message", () => {
    const profile = makeProfile();
    const branch = [
        stateEntry({
            provider: "other-provider",
            modelId: "other-model",
            state: { endpoint: "main", provider: MAIN.provider, model: MAIN.id, boundAt: MON_PEAK.toISOString(), reason: "peak" },
        }),
        assistantEntry(PEAK.provider, PEAK.id),
    ];
    // Clock says off-peak, no previous, no matching state; latest physical assistant was peak -> peak.
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const result = router(request("direct"), makeCtx({ branch }));
    assert.equal(result.model.provider, "vercel-ai-gateway");
    assert.equal(result.state, undefined);
});

test("direct requests skip error/aborted assistant messages and fall back to clock if nothing matches", () => {
    const profile = makeProfile();
    const branch = [
        assistantEntry(PEAK.provider, PEAK.id, { stopReason: "error" }),
        assistantEntry(MAIN.provider, MAIN.id),
    ];
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    const result = router(request("direct"), makeCtx({ branch }));
    assert.equal(result.model.provider, "opencode-go"); // latest successful assistant main

    const noHistory = router(request("direct"), makeCtx({ branch: [] }));
    assert.equal(noHistory.model.provider, "vercel-ai-gateway"); // clock says peak
});

test("direct request with unbound branch and missing credentials errors clearly (or fails over when enabled)", () => {
    const profile = makeProfile();
    const ctx = makeCtx({ available: { [MAIN.provider]: true, [PEAK.provider]: false } });
    const router = createProfileRouter(profile, { now: () => MON_PEAK });
    assert.throws(() => router(request("direct"), ctx), /no configured credentials/i);

    const failoverProfile = makeProfile({ failover: { enabled: true } });
    const router2 = createProfileRouter(failoverProfile, { now: () => MON_PEAK });
    const result = router2(request("direct"), ctx);
    assert.equal(result.model.provider, "opencode-go");
});

test("branch helpers read state entries and latest assistant provider", () => {
    const profile = makeProfile();
    const branch = [
        stateEntry({
            provider: "peak-bind",
            modelId: "deepseek-v4.1-flash-1214",
            state: { endpoint: "main", provider: MAIN.provider, model: MAIN.id, boundAt: MON_PEAK.toISOString(), reason: "off-peak" },
        }),
        stateEntry({
            provider: "peak-bind",
            modelId: "some-other-profile",
            state: { endpoint: "peak", provider: PEAK.provider, model: PEAK.id, boundAt: MON_PEAK.toISOString(), reason: "peak" },
        }),
    ];
    const ctx = makeCtx({ branch });
    const stored = getStoredBranchState(ctx, profile);
    assert.equal(stored?.endpoint, "main");
    assert.equal(stored?.provider, "opencode-go");
    const recovered = getRecoveredBranchBinding(ctx, profile, MON_OFF_PEAK);
    assert.equal(recovered?.provider, "opencode-go");
});

test("normalizeState accepts minimal state and rejects invalid shapes", () => {
    const profile = makeProfile();
    const state = normalizeState({ endpoint: "peak", boundAt: MON_PEAK.toISOString(), reason: "peak" }, profile);
    assert.equal(state?.provider, PEAK.provider);
    assert.equal(state?.model, PEAK.id);
    assert.equal(normalizeState({ endpoint: "nope" }, profile), undefined);
    assert.equal(normalizeState(null, profile), undefined);
    assert.equal(normalizeState("main", profile), undefined);
});

test("direct requests skip unrelated latest assistant messages and recover an older matching one", () => {
    const profile = makeProfile();
    const branch = [
        assistantEntry(PEAK.provider, PEAK.id),
        assistantEntry("unrelated-provider", "unrelated-model"),
    ];
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const ctx = makeCtx({ branch });
    const result = router(request("direct"), ctx);
    assert.equal(result.model.provider, PEAK.provider);
    assert.equal(getRecoveredBranchBinding(ctx, profile, MON_OFF_PEAK)?.provider, PEAK.provider);
});

test("direct requests recover from request.messages when no branch state or previous is given", () => {
    const profile = makeProfile();
    const messages = [
        { role: "assistant", provider: PEAK.provider, model: PEAK.id, api: "test", stopReason: "stop" },
        { role: "assistant", provider: "unrelated-provider", model: "unrelated-model", api: "test", stopReason: "stop" },
    ];
    const router = createProfileRouter(profile, { now: () => MON_OFF_PEAK });
    const result = router(request("direct", { messages }), makeCtx());
    assert.equal(result.model.provider, PEAK.provider);
    assert.equal(result.model.id, PEAK.id);
});
