# Security Policy

## Supported versions

| Version    | Supported      |
| ---------- | -------------- |
| Unreleased | In development |

## Scope

`pi-compact-threshold` runs inside Pi with the permissions of the user running Pi. It reads context usage and model metadata from Pi's public extension API and stores its own configuration file in the Pi agent directory. There is no network access, no subprocess execution, and no telemetry.

The extension does not alter model context limits, provider authentication, or repository files.

## What to include in a report

- Version of `pi-compact-threshold` and version of Pi.
- Operating system and Node.js version.
- The smallest configuration and reproduction steps needed to trigger the issue, with any personal paths replaced by invented ones.
- Expected behavior and observed behavior.

Remove credentials, personal directory names, session identifiers, and private project data before sending a report.

## Reporting

Use GitHub's private vulnerability reporting on this repository when available. If it is not available, open a minimal issue asking for a private contact channel and leave technical details out until that channel is established.

There is no bug bounty, no guaranteed response time, and no commitment to issue a CVE. Reports are handled as time allows and fixes ship in regular releases.
