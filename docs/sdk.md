# SDK maintenance

The [root `elizaSdk` contract](../package.json) records the upstream release,
its commit and any package-specific exceptions. Nub installs the published
packages directly. Commit manifest and lockfile changes together.

```sh
nub install --frozen-lockfile --ignore-scripts
```

The client does not use the UI package's native iOS runtime or the general
agent's optional coding-tools plugin. The root overrides omit those two
dependency edges. Doolittle registers coding actions through the orchestrator
and its own execution policy. Revisit these exclusions before enabling a new
platform or the generic remote coding runner. Keep Nub’s restriction on
exotic subdependencies enabled.

Published packages can move independently when their public exports work with
the selected source baseline. Record each exception explicitly in `elizaSdk`
and overrides. Prefer a usable official package to a local compatibility shim;
reserve Doolittle packages for product behavior or a demonstrated upstream gap.

The current source baseline comes from the verified ElizaOS stable release
commit. Its release number is lower than the preceding beta pin, but the
release commit descends from that beta source. GitHub, Slack, PDF, and Video
use their separately qualified published releases. The published UI stays on
the beta with supported leaf entrypoints. Importing the stable UI barrel
breaks the desktop build because its archive references a missing `.css.js`
module. The newer Agent Skills packages reference a core export that moved.
[ElizaOS stable release](https://github.com/elizaOS/eliza/releases/tag/v2.0.5)

The wallet graph uses the maintained Solana web3.js 1.x line, which preserves
shared `PublicKey` types across the current ElizaOS and SPL Token packages.
Upgrade the wallet graph together when adopting the rebuilt 3.x API.
[Solana web3.js release notes](https://github.com/solana-foundation/solana-web3.js/releases)

## Qualifying an upgrade

1. Inspect the candidate's public exports and the Doolittle consumers that need them.
2. Update the release commit, dependency pins, overrides and exceptions.
3. Refresh the lockfile with `nub install --no-frozen-lockfile --ignore-scripts`.
4. Verify a clean frozen install. Check package integrity, the actual imported
   exports and the relevant worker and packaged desktop journeys.

```sh
nub run check:eliza-sdk
nub run check:monorepo
nub run check:plugin-boundaries
nub run typecheck
```

## Runtime and packaging boundaries

Use official services for agent execution, model transport, account credentials,
SQL, tools, and coding orchestration. Prefer public SDK primitives over copied
implementation or dependency patches. Doolittle-owned compatibility packages
must be explicit, narrow, and covered by their real consuming behavior.

The agent workspace uses the SDK runtime and message service for turns, the
official discovery and connector services for tools, and the auth API for
explicit vault access. Doolittle owns transport, workspace admission,
approvals, and presentation of action results. Desktop state uses the SDK's
atomic JSON writer with Doolittle's bounded reads and revision recovery, and
panel navigation uses the published Eliza UI Tabs primitive.

The desktop runtime preparation traces actual SDK and native-module dependencies
with Node File Trace. The [runtime packaging scripts](../apps/desktop/scripts/prepare-runtime.ts)
preserve package identities and worker entrypoints. A source upgrade can change
that closure even when TypeScript passes; validate runtime preparation and the
relevant worker or packaged journeys before release.

Published Eliza UI primitives are consumed through supported leaf exports. The
renderer request adapter uses `ofetch` over the SDK transport interface, with
TanStack Query owning scoped request caching. Avoid changing upstream
implementation to make the aggregate UI package fit the client.

Use [testing](testing.md) for scope selection and [releases](releases.md) for the
complete artifact checks. Typechecking or lockfile integrity alone does not prove
that a model, connector, worker, or packaged desktop journey works.
