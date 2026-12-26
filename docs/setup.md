# Development setup

Doolittle is a TypeScript monorepo managed with Nub. Run repository commands
from its root unless a command explicitly selects a workspace.

## Prerequisites

Use the Node version in [`.node-version`](../.node-version) and the Nub version
in the root [`package.json`](../package.json). The source installer can provision
the repository's Nub toolchain. The frozen lockfile pins the published
ElizaOS packages and their integrity hashes.

Electron development requires a graphical desktop. Native packaging and
signing have additional platform requirements described in [releases](releases.md).

## Install

The source installer installs dependencies, initializes local configuration,
and runs CLI onboarding:

```sh
bash scripts/install.sh
```

On Windows, use PowerShell:

```powershell
pwsh scripts/install.ps1
```

Include `--desktop` on macOS or Linux or `-Desktop` on Windows to install the
Electron runtime during setup and then run `doolittle desktop`. That command
launches the packaged app in `apps/desktop/release` and packages one first when
none exists; `doolittle desktop --source` starts the development app instead.
You can also install the runtime later with `nub run desktop:runtime:install`
before developing or packaging the desktop app.

For an existing toolchain, install the exact dependency graph directly:

```sh
nub install --frozen-lockfile --ignore-scripts
nub run bootstrap
```

Bootstrap creates `.env` from `.env.example` when needed and keeps any existing
configuration. The frozen install verifies the published packages against the
lockfile and disables lifecycle scripts. If upgrading an existing checkout
leaves stale versions, move the old `node_modules` directories aside, repeat
the frozen install, and run `nub run check:install`.

Inspect bootstrap prerequisites without applying onboarding changes:

```sh
nub run bootstrap:check
```

The installer also supports `--headless`, `--skip-wizard`, and `--check`.
On a clean checkout, `--check` validates the host toolchain and reports missing
dependencies. With dependencies installed, it also previews configuration.
See [`scripts/install.sh`](../scripts/install.sh) for automation options.

## Configure a provider

The example environment and onboarding describe supported provider settings.
Use an existing local Codex or Claude login, configure a provider API key, or
select local Ollama. Saved model settings take precedence over product defaults.
A configured route still needs usable authentication and an available model.

From an interactive session, inspect readiness before sending model work:

```text
/accounts doctor
/model
```

For development without a model, explicitly set
`DOOLITTLE_OFFLINE_BOOTSTRAP=true` in the local environment. Offline replies and
successful startup do not demonstrate provider inference.

Keep credentials in ignored local configuration or the provider's own account
store. Never add `.env`, account records, local profiles, or model output to Git.
The current environment schema is
[`packages/agent/src/config/env/schema.ts`](../packages/agent/src/config/env/schema.ts).

## Start the applications

```sh
nub run dev                 # watched terminal entrypoint
nub run start               # terminal session
nub run start cockpit       # fullscreen terminal interface
nub run start api           # loopback API process
```

The default API address is `http://127.0.0.1:3000`; host and port are configurable.
Check startup with `curl http://127.0.0.1:3000/health` after the API reports ready.

For Electron, install its runtime once after a scriptless dependency install:

```sh
nub run desktop:runtime:install
nub run desktop:dev
```

Desktop development uses `var/desktop-dev/profile` by default. Installed app
profiles and the source checkout's `.doolittle/` state are separate. Supply
`--user-data-dir` when you need another isolated desktop profile; see
[development](development.md).

New profiles default to 120 seconds per shell command. The terminal API uses
the active profile's `execution.commandTimeoutMs` and caps it at 120 seconds.
ElizaOS's terminal action also respects its own transport limit. Set
`DOOLITTLE_EXECUTION_COMMAND_TIMEOUT_MS` to customize the startup default.
Saved profile settings take precedence over that default.

### macOS saved accounts

On macOS, opening the desktop and browsing connection status use cached account
information. In Connections, choose **Check saved accounts** to read the vault
and verify what's available. Connecting an account or using a model that needs a
saved key can also open the vault.

macOS may request access to the existing `eliza` Keychain item when encrypted
credentials are used. The system prompt asks for your Mac login Keychain
password. Doolittle never collects it. If access is locked or denied, Doolittle
preserves the encryption key and saved accounts. Unlock the login Keychain,
then retry the operation.

Use consistently signed desktop builds so macOS can recognize Doolittle across
updates. Switching from an ad-hoc build or changing signing teams can require
approval again. Use a notarized release, or follow the
[local signing instructions](releases.md#install-on-macos) if you already have
a Developer ID Application certificate. `nub run desktop:dev` remains the
source editing workflow and uses a separate profile by default.

## Confirm the checkout

```sh
nub run check:eliza-sdk
nub run test:scope tests/boundary/project-access.test.ts
```

Use [testing](testing.md) to select further coverage for the work you are doing.
Re-run dependency installation after changing manifests or pulling a lockfile
change. For an SDK integrity failure, check the registry receipts in `nub.lock`
and verify the installed manifests against the [SDK contract](sdk.md).

## Exa web search

1. Open **Settings → Models & accounts → Credentials → Set up Exa**.
2. Paste your [Exa API key](https://dashboard.exa.ai/api-keys) into **Value** and choose **Save key**. Doolittle stores it in the local encrypted credential vault. Saving does not run a search.
3. Choose **Test search** to run one billable search for Exa's API documentation. The result shows the number of sources and the cost if Exa reports one. It uses no chat history or text model.
4. In the desktop lead chat or CLI, ask “What is the latest stable version of Node.js?” or “Look up the official TypeScript documentation.” Doolittle uses Exa automatically for clear public lookups. For more complex questions the ElizaOS planner chooses when to search. Each search may use paid credits.

Use `/web` for a specific query or filters. This returns the sources directly.

| Goal                          | Example                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| Search official documentation | `/web site:typescriptlang.org/docs discriminated unions`                               |
| Look for dated research       | `/web after:2026-01-01 before:2026-06-01 peer-reviewed papers on retrieval evaluation` |
| Exclude a site                | `/web -site:example.org new web standards`                                             |
| Try a faster index search     | `/web mode:lite site:exa.ai/docs search highlights`                                    |

The default mode is `auto`. Repeat `site:` to include several domains or
paths, or repeat `-site:` to exclude them. Use one kind of site filter per
query. Publication dates use UTC midnight. Sources without publication
dates may be omitted by date filters. See [Exa Search](https://exa.ai/docs/reference/search)
for search modes and filters.

The CLI also accepts `EXA_API_KEY` in its launch environment, which takes
priority over a saved key. To return to default ElizaOS search, choose
**Remove saved key**, confirm, and unset any environment key before
relaunching. Vault changes take effect without restarting the lead.

Only use public queries. Exa receives search terms and filters from automatic
lookups, explicit `/web` and `!web` requests and agent-selected web searches.
For a public lookup in a lead chat handoff to Hermes or OpenClaw, the
confirmation shows the proposed query. On approval, Doolittle can send
public Exa results to that agent. The key stays with the lead. The agent does
not send the whole turn if the planner omits the query. Isolated workers
do not inherit the lead's key. The SDK's web search controls still apply.
With an Exa key, explicit searches work without a connected text model.
Results include up to five ranked links, highlights, available publication
dates and provider-reported cost. Check the linked originals before relying
on a snippet.

Identical in-flight queries in one runtime share a request. Running the
search again after it finishes makes a fresh request. Check the key for
authentication failures, account limits for budget failures and the retry
interval for rate limits. Doolittle does not automatically retry failed
paid searches or send them to a second provider.

## Wafer model inference

In desktop **Models**, select **Use Wafer**. The preset selects Doolittle's
OpenAI-compatible route, Wafer's serverless endpoint
`https://pass.wafer.ai/v1`, and the `GLM-5.3-Flash` model. Enter a Wafer API
key in Generation controls and save the route. The existing credential vault
stores the key and the direct API account pool supplies it for the custom
endpoint. You can enter any model ID from Wafer's
[model catalog](https://docs.wafer.ai/serverless/models).

Use [the Wafer evaluation instructions](evaluations.md#compare-wafer-models)
to test the same models with disposable profiles and existing Doolittle tasks.
