# Doolittle GPUI prototype

From a checkout with Nub dependencies, Xcode and Rust installed, run
`apps/gpui/bundle.sh` and open `apps/gpui/target/Doolittle GPUI.app`.
For a terminal launch use `cargo run --release --locked --manifest-path apps/gpui/Cargo.toml`.
The local bundle requires the original checkout and a working Nub environment.
It has no distributor signature, updater or embedded runtime.

This [GPUI](https://gpui.rs/) window opens a fresh personal conversation.
The first confirmed request starts a private TypeScript child. Its dedicated
profile lives under `~/.doolittle-gpui`. Configure the model there using
Doolittle's settings.json format or the normal environment. The prototype
inherits your environment. It does not import the Electron profile.
The usual model, agent and tool permissions apply. Only use trusted agents.

Doolittle sends through the existing chat handler. Hermes and OpenClaw share
the desktop ACP transport, approval checks for the reviewed text, local
branch store and ElizaOS memory functions. The native host coordinates these
in-process for one private workspace. It does not expose an HTTP server.
Select an agent, enter a message, review the text, then click Confirm send.
Editing or switching agents cancels the review. Automatic profile selection
uses optional local launchers as described in [performance](../../docs/performance.md).

Closing the window ends the conversation. Reopen to ask Doolittle about
retained results. The prototype stores local records but has no History,
branch deletion UI, project switcher, terminal, editor, streaming output or
interactive tool approval surface. Keep using Electron for those workflows.
Use a dedicated test home for experiments with sensitive state.

## Live verification

Use a separate test home with configured executables in .local/bin and a
loopback Ollama-compatible endpoint with a 768-dimensional embedding model.
The test build drives the actual window's composer and review handlers with
four fixed prompts. It verifies each agent response and saved memory, quits,
removes its temporary launchers and restarts to check a paraphrased query.
This exercises application handlers without testing operating-system input.

```sh
cargo build --locked --release --features live-test --manifest-path apps/gpui/Cargo.toml
DOOLITTLE_HANDOFF_TEST_HOME=/absolute/test/home DOOLITTLE_HANDOFF_OLLAMA_PORT=11434 nub scripts/benchmark-gpui.ts 3
```

Build the normal bundle again after benchmarking. The live driver is excluded
from regular builds.
