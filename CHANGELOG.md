# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-25

### Fixed

- Compaction also runs between turns: when the threshold is crossed during a long run, the extension returns a compaction draft at `turn_end` and Pi continues the same task with the compacted context. A prompt that starts above the threshold waits for Pi's native compaction before its first request.

## [0.1.0] - 2026-12-10

### Added

- Global threshold configuration in `<agent dir>/compact-threshold.json` with versioned schema, atomic writes, tolerant reads, and a backup of unreadable files.
- Strict rule precedence: model rule, then provider rule, then Pi's native auto-compaction.
- Thresholds in absolute tokens (`120000`, `120k`, `1.5m`) or as a percentage of the model context window (`60%`).
- `/compact-threshold` interactive menu with the active model, a searchable model picker, a provider picker, and rule review or removal.
- `/threshold` as a short alias of `/compact-threshold` with the same arguments, so typing `/th` never lists Pi's own `/compact` as the nearest match.
- Text subcommands that work without the menu: `status`, a threshold value, `reset`, `reset all`, and `help`.
- Automatic compaction request when a run has settled and the resolved threshold is crossed, with an event-driven anti-loop guard that pauses after an inconclusive compaction or repeated failures.
- Status line entry for the active rule and a `package.json` manifest for Pi, plus the TypeScript toolchain, ESLint, Prettier, CI workflow, and test suites for configuration, threshold resolution, target catalogues, and Pi wiring.
