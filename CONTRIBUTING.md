# Contributing

This document explains what contributions are accepted and how to submit them.

## What is accepted

- Bug reports through [Issues](https://github.com/Yivas/pi-compact-threshold/issues), using the bug report form.
- Feature proposals through Issues, using the feature request form. Discuss the shape of a change before writing code.
- Pull requests for bug fixes, tests, and documentation. For larger changes, open an issue first so effort is aligned before implementation.
- Security reports through the channel described in [SECURITY.md](SECURITY.md). Do not open a public issue for a vulnerability.

## Development setup

Once implementation is added, the package will require Node.js 22 or newer and standard checks (`format:check`, `lint`, `typecheck`, `test`, `build`, and `pack:check`).

## What a pull request should include

- A clear summary of what changed and why.
- The checks run locally and their results.
- Unit tests for pure threshold resolution and configuration logic.
- Documentation updates when commands, configuration schema, or limits change.

Keep pull requests focused on a single change.

## Privacy in reports

Remove credentials, personal paths, session identifiers, and private project data from issues, pull requests, and logs. Use invented examples instead.

## Code of conduct

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
