# pi-peak-bind

pi-peak-bind is a Pi extension that adds one virtual model. Each chat uses one of two real
endpoints: the main endpoint for off-peak time, or the peak endpoint for peak time. The extension
chooses the endpoint once, when a chat starts, and keeps it for the whole chat. This includes tool
turns, retries, later user messages, resume, and compaction. A new chat or branch chooses again.

The extension contains no provider, model, URL, API key, or peak window of its own. You define all
of these in a JSON config file.

## What you get

With the example config, Pi shows one virtual model:

- Virtual profile: `peak-bind/deepseek-v4.1-flash-1214`
- Display name: `DS V4.1 Flash 1214 (opencode + vercel)`
- Off-peak/main endpoint: `opencode-go/deepseek-v4.1-flash`
- Peak endpoint: `vercel-ai-gateway/deepseek/deepseek-v4.1-flash-1214`
- Peak schedule: `UTC`, Monday to Friday, `01:00-04:00` and `06:00-10:00`

Pi's `/model` picker shows the display name next to the model ID. `pi --list-models` prints the
provider and model ID columns, for example `peak-bind  deepseek-v4.1-flash-1214`. Set `profile.id`
to the string you want to see there.

## Install and load

This is a normal Pi package. `package.json` points Pi to `./src/extension.ts`.

### Install from npm

```bash
# install into ~/.pi/agent/settings.json
pi install npm:pi-peak-bind
```

### Install from GitHub

```bash
# latest main branch
pi install git:github.com/LukashevychAndrii/pi-peak-bind

# or pin a release tag
pi install git:github.com/LukashevychAndrii/pi-peak-bind@v1.0.2
```

Both installs add the package to `~/.pi/agent/settings.json`. Update it later with
`pi update --extensions`.

For a one-off run without changing settings:

```bash
# from npm
pi -e npm:pi-peak-bind --list-models

# from a local checkout
pi -e ./src/extension.ts --list-models
```

Next, copy `examples/peak-bind.example.json` from this repository (or from the installed package)
to your Pi agent directory and name it `peak-bind.json`.

```text
# default path on Windows:
C:\Users\<you>\.pi\agent\peak-bind.json
```

`<agentDir>` is Pi's agent directory. It follows `PI_CODING_AGENT_DIR` and `--agent-dir`. To use a
different config path, set the `PEAK_BIND_CONFIG` environment variable. Relative paths resolve from
the current directory.

```bash
PEAK_BIND_CONFIG=./my-peak-bind.json pi --model peak-bind/deepseek-v4.1-flash-1214
```

The extension reads the config at startup. It reads the config again after `/reload` or
`/peak-bind reload`.

## Select the virtual model

```bash
# one-off CLI request
pi --model peak-bind/deepseek-v4.1-flash-1214

# interactive: open /model and search for "deepseek-v4.1-flash-1214"
# or make it the default in settings.json:
#   "defaultProvider": "peak-bind",
#   "defaultModel": "deepseek-v4.1-flash-1214"
```

If `enabledModels` or `--models` is set, Pi limits `/model` and Ctrl+P cycling to the listed
patterns. Add the virtual model to that list to pick it in the scoped picker:

```json
"enabledModels": [
    "opencode-go/deepseek-v4.1-flash",
    "peak-bind/deepseek-v4.1-flash-1214"
]
```

`--model peak-bind/...` works regardless of `enabledModels`. If the virtual model is not listed in
`/model`, press `Tab` to switch the scope from `scoped` to `all`.

## Commands and status

- `/peak-bind status` shows the config path, load state or error, schedule, endpoints, failover
  setting, current local time and peak verdict, and the current session branch binding.
- `/peak-bind reload` reads the config file again. It unregisters and registers this extension's
  virtual models and inline custom providers again.
- `/reload` reloads Pi extensions and reads the updated config. Removed profiles and custom
  providers are fully reconciled by `/peak-bind reload` or by restarting Pi.
- When a virtual model is selected or its binding changes, the footer briefly shows
  `peak-bind: <endpoint> → <provider>/<model>`. Before the first request, it shows
  `unbound → next chat …`. The footer clears after 5 seconds.

## Config reference

### Top level

| Field | Type | Default | Meaning |
|---|---|---|---|
| `$schema` | string | none | Editor hint only. The extension ignores it. |
| `enabled` | boolean | `true` | Set to `false` to register no models. |
| `schedule` | object | UTC, all days, no windows | Shared schedule for every profile. |
| `endpoints` | object | `{}` | Named endpoint shortcuts. A value can be an endpoint string or an inline endpoint object. |
| `failover` | boolean or `{ enabled }` | `false` | Optional capacity failover. It is off by default. Enabling it breaks strict pinning. |
| `profiles` | array | required | Virtual model profiles. |

### Schedule

| Field | Type | Default | Meaning |
|---|---|---|---|
| `timezone` | IANA string | `"UTC"` | Timezone used for weekdays, windows, and dates. |
| `weekdays` | array | all 7 days | Allowed days. Use numbers `0` to `6`, with `0` for Sunday, or names such as `"Sun"` and `"Monday"`. |
| `windows` | array of `{ "start": "HH:MM", "end": "HH:MM" }` | `[]` | Local clock windows. The start is included and the end is excluded. If end is earlier than start, the window wraps past midnight. If start equals end, it covers the whole day. `24:00` is allowed as an end time. If there are no windows, every hour is off-peak. |
| `holidays` | array of `"YYYY-MM-DD"` | `[]` | Local dates that are off-peak all day. |
| `excludedDates` | array of `"YYYY-MM-DD"` | `[]` | Same behavior as `holidays`. |

The weekday and holiday/excluded-date checks use the local date at the tested time. For example,
with weekdays `Mon-Fri` and an overnight window `22:00-02:00`, Friday 23:00 is peak. Saturday 01:00
is off-peak, because its local date is Saturday. A holiday or excluded date is off-peak for every
hour of that local date, including the early morning part of an overnight window.

A profile can include a partial `schedule` object. Any field you set overrides the shared schedule.
Fields you leave out keep the shared value.

### Profile

| Field | Type | Meaning |
|---|---|---|
| `provider` | string | Virtual model provider ID, for example `"peak-bind"`. You can use a new ID or an existing provider ID. |
| `id` | string | Virtual model ID, for example `"deepseek-v4.1-flash-1214"`. It must not collide with a physical model of the same provider. |
| `name` | string | Display label shown in `/model` and model details. Defaults to `id`. |
| `thinkingLevels` | string[] | Offered levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Defaults to Pi's default (`["off"]`). The virtual menu stays fixed per profile. Pi clamps the chosen level to the bound endpoint's catalog. For example, `max` becomes `high` on an endpoint without a `max` entry. The example uses `["low", "high", "max"]`. |
| `contextWindow` | number | Context limit shown before the first response. |
| `maxTokens` | number | Max output shown before the first response. |
| `input` | array of `"text"` or `"image"` | Input types offered for selection. Defaults to Pi's default (text and images). |
| `main` | endpoint | Off-peak endpoint. |
| `peak` | endpoint | Peak-window endpoint. |
| `schedule` | object | Optional partial override of the shared schedule. |
| `failover` | boolean or `{ enabled }` | Optional per-profile override of the shared failover setting. |

### Endpoint forms

An endpoint can use one of three forms.

1. **Provider/model string.** Write `"provider/model"`. The split happens at the first slash only.
   This lets the model part contain more slashes, which Vercel gateway IDs need. For example,
   `"vercel-ai-gateway/deepseek/deepseek-v4.1-flash-1214"` means provider `vercel-ai-gateway` and
   model `deepseek/deepseek-v4.1-flash-1214`.
2. **Named reference.** Use a key from top-level `endpoints`, for example `"peak": "vercel"`.
   Named values can be provider/model strings or inline endpoint objects. References must not form
   a cycle.
3. **Inline custom endpoint object.** This defines a custom provider that the extension registers
   with `pi.registerProvider(...)`:

   ```json
   {
       "provider": "my-gateway",
       "model": "deepseek-v4.1-flash",
       "baseUrl": "https://gateway.example.com/v1",
       "apiKey": "$MY_GATEWAY_KEY",
       "api": "openai-completions",
       "headers": { "X-Tenant": "personal" },
       "authHeader": false,
       "providerName": "My Gateway",
       "name": "DeepSeek V4.1 Flash (gateway)",
       "reasoning": true,
       "input": ["text", "image"],
       "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
       "contextWindow": 1000000,
       "maxTokens": 384000,
       "thinkingLevelMap": { "minimal": null, "high": "high" },
       "compat": { "supportsDeveloperRole": false },
       "samplingParams": { "temperature": 0.2 }
   }
   ```

   `apiKey` and header values can be a literal, an environment variable such as `$ENV_VAR` or
   `${ENV_VAR}`, or a command that starts with `!`. This matches Pi's provider config. Use `$$` to
   escape `$` and `$!` to escape `!`.

   Multiple inline endpoints with the same provider ID merge their models. A config error is
   reported if they conflict on provider settings (`baseUrl`, `api`, `apiKey`, `name`, `headers`,
   `authHeader`) or on metadata for the same model ID. Use an inline object for a custom provider.
   Use a `"provider/model"` string for a built-in catalog provider.

### Failover

```json
"failover": { "enabled": false }
```

Failover is off by default. With failover off, the chat stays strictly pinned to its chosen
endpoint. If the bound physical model is missing from the catalog or has no configured credentials,
the request fails with a clear error. The extension does not switch endpoints.

With failover on, the strict pin can break in two cases:

- If the bound model is missing or has no configured credentials, the profile switches to its
  other endpoint.
- If a retry follows a capacity, rate-limit, or overload error, the profile switches to its other
  endpoint.

The extension stores the new endpoint with reason `failover`. Later requests stay on that endpoint.
If both endpoints fail, the request stops with an error that names both problems.

### Sticky behavior

- On the first non-direct request on a session branch with no stored `pi.virtual-model-state`
  entry, the extension evaluates the schedule once with the current time. It stores the chosen
  physical provider and model, plus `{ endpoint, provider, model, boundAt, reason }`, as router
  state on the session branch (`pi.virtual-model-state`).
- Every later request (`user`, `continuation`, `retry`) reuses the stored binding without checking
  the clock. This holds for a new user message, a retry, or when the clock crosses a window
  boundary. Stored state with reason `"user"` is reused the same way.
- Direct requests, such as compaction summaries and extension calls through
  `ctx.modelRegistry.streamSimple()`, have no router state, and Pi ignores returned state. The
  router recovers the binding from the latest matching `pi.virtual-model-state` on the active
  branch, then from `request.previous`, then from the latest successful assistant message's
  physical provider and model. If none exists, it evaluates the schedule for that direct request.
- The state is branch-scoped. It survives resume and compaction.
  - `/new` starts a new session or branch with no binding. It chooses fresh from the clock on the
    first request.
  - `/fork` and `/clone` copy the branch, including its state entry. They inherit the binding even
    if the clock has crossed a window boundary.
  - `/tree` to a branch point without a state entry above it gives a fresh clock decision on the
    next request. Navigating back to a branch with a state entry reuses that branch's stored
    binding.
  - `/resume` reuses the session branch's stored binding.
- The stored state includes the physical provider and model. Reloading a config that changes an
  endpoint does not silently switch an already-bound chat.

## Auth

Endpoints use Pi's normal credentials: `auth.json`, environment variables, `models.json`, or an
inline endpoint's `apiKey`. If the bound endpoint's provider has no configured credentials, the
request fails with an explicit `peak-bind: … no configured credentials …` error. The extension does
not switch silently unless failover is enabled.

## Tests

Requires Node 24 or newer. It uses native TypeScript type stripping, so no build step or Bun is
needed.

```bash
npm test
# or
node --test test/schedule.test.ts test/config.test.ts test/router.test.ts
```

The unit suite covers schedule windows (start inclusive, end exclusive, overnight windows,
timezones, weekdays, holidays and excluded dates), config validation, endpoint resolution
(provider/model strings, named references, inline custom endpoints, provider registration
merging), sticky binding across clock changes, direct-request recovery, missing credentials
errors, and optional failover.

## License

MIT. See `LICENSE`.
