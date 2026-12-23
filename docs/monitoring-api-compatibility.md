# Monitoring API Contract

`sv2-ui` consumes monitoring APIs exposed by `sv2-apps` containers, currently JD Client (JDC) and Translator Proxy (tProxy).

These APIs may still evolve on the `sv2-apps` side. Because of that, `sv2-ui` should treat the backend-facing monitoring API as an integration contract and keep the React frontend insulated from raw response-shape churn.

## Contract Boundaries

`sv2-ui` should keep monitoring assumptions explicit at the boundary where it calls JDC and Translator Proxy.

When a monitoring endpoint is used, capture:

- endpoint path
- response fields consumed by the UI
- backend normalization needed before data reaches React
- optional fields or features that may be absent

Whether an API answers at all can be part of the contract too. The backend reports mining as running only while tProxy can serve SV1 miners, which it reads from `ready` in tProxy's `/api/v1/state` (`readAppState` in `server/src/app-state.ts`). With Docker, an image without that endpoint serves its monitoring API only while it is connected to an upstream, so there a 404 means ready and no answer means not ready (`isTranslatorReady` in `server/src/translator-ready.ts`).

Without Docker (`SV2_UI_STACK=external`) nothing else tells whether the applications mine, so `/api/v1/state` is required of both, and a 404 is reported as an application that is too old (`ExternalStackMonitor` in `server/src/external-stack.ts`). Three more things are read there:

- `reason` and `message` of a state that is not ready reach the dashboard as they come, cut to a fixed length. `reason` is a code, and `sv2-apps` adds codes over time: one that `sv2-ui` does not know is shown with the application's `message`.
- `sv2_clients.total_clients` in JDC's `/api/v1/global` decides whether miners go through JDC. A count above zero always says that they do. Zero only says that they do not while tProxy is ready, because a JDC in use can serve no client while tProxy is away from it, and once it has lasted a minute, because JDC answers from a cache.
- `/api/v1/health` is not read by the backend at all: it answers for as long as the process runs.

With Docker, JDC's `/api/v1/state` is also where the dashboard's banners about Bitcoin Core come from (`bitcoinCoreDiagnostic` in `server/src/logs/bitcoin-core.ts`), and what sends a JDC that lost the node down the restart path (`withJdcWithoutNodeStopped` in `server/src/stack-health.ts`). The codes decide two things: `template_provider_unreachable` is a node that cannot be reached, and `starting` is a JDC that connects or waits. The rest is read from `message`, which `sv2-apps` does not promise to keep, so this wording is part of the contract until there is a code for each case:

| Banner | `reason` | `message` has |
|---|---|---|
| Your Bitcoin Core version is not supported | `template_provider_unreachable` | `Bitcoin Core v<major> is not supported` |
| Bitcoin Core did not report its version | `template_provider_unreachable` | `getnetworkinfo did not tell the version`, without `"code":-31`, which is the reply of a node that is shutting down |
| Bitcoin Core is still syncing | `starting`, for 30 seconds | `Waiting for the first block template` |
| Bitcoin Core stopped running | `template_provider_unreachable` | anything else |

A message that `sv2-apps` words differently shows "Bitcoin Core stopped running", or no banner for a JDC that waits for its first template.

## Handling API Changes

When `sv2-apps` changes a monitoring API, `sv2-ui` should classify the API change before updating the dashboard.

### Backward-Compatible Additions

Examples:

- new optional field
- new endpoint
- new optional detail beside an existing field

Action in `sv2-ui`:

- no change if unused
- optional UI enhancement if useful
- field-presence check is usually enough

### Breaking Changes

Examples:

- field removed
- field renamed
- field type changed
- field meaning or unit changed
- endpoint removed or response shape changed

Action in `sv2-ui`:

- update the integration contract for the affected endpoint
- add or update backend normalization if the frontend needs a stable shape
- add fixture tests using representative upstream payloads

## Frontend Rule

The React frontend should avoid depending directly on raw JDC/tProxy response shapes.

If a raw API difference affects data already shown by the dashboard, normalize it in the `sv2-ui` backend or shared monitoring layer first.

If a future monitoring API exposes new data, treat it as an optional feature unless the setup flow requires it.

## API Type Generation

TypeScript types are **auto-generated from the shared OpenAPI spec** (`shared/openapi.json`), not manually maintained.

### File Structure

| File | Purpose |
|------|---------|
| `src/types/api-generated.ts` | **AUTO-GENERATED** - Types from OpenAPI spec. Do not edit manually. |
| `src/types/api.ts` | Re-exports generated types + manual app-specific types |

### Generating Types

```bash
npm run generate:types
```

Regenerate after updating `shared/openapi.json` from upstream.
