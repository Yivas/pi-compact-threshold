# pi-compact-threshold

Pi extension that sets custom auto-compaction thresholds for the active model, any specific model, or an entire provider without altering model context limits.

## Status

Planned. Repository scaffold is in place and implementation has not started yet. Installation and usage instructions will be added once the first working build is ready.

## Planned features

- Interactive `/compact-threshold` menu in Pi's TUI.
- Thresholds configured in absolute tokens (such as `120000` or `120k`) or percentage of the model context window (such as `60%`).
- Targets for the active model, any model via a `/model`-style searchable picker, or a full provider.
- Global configuration stored in the Pi agent directory with precedence: specific model, then provider, then Pi's native default.
- Automatic compaction triggered between tool turns and before new turns, matching Pi's native auto-compaction timing.
- Local only, with no network calls, telemetry, or subprocesses.

## Collaboration and license

This repository uses an open source collaborative model under the [MIT License](LICENSE). Bug reports, feature proposals, and pull requests are welcome once implementation begins. See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).
