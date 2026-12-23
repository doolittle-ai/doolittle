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

Set `EXA_API_KEY` in the environment that launches Doolittle (or its local
environment configuration) to opt into [Exa Search](https://exa.ai/docs/search).
For example, launch the CLI from a shell with the key available and ask
`/web TypeScript official documentation for discriminated unions`.

Doolittle sends the search query to Exa and returns source links and relevant
highlights. The API key stays in the agent process. Unset the key to use the
existing Eliza web search provider. Exa search errors are reported without
silently making a second paid request. Usage is subject to your Exa account;
keep the key private and configure spending limits there.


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
