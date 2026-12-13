# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue or discussion.

Use GitHub's private vulnerability reporting: go to the [Security tab](https://github.com/pausanchez/ui-calling/security) of this repository and choose **Report a vulnerability**. Only the maintainers see the report.

Include what you found, the version (`npm ls ui-calling @ui-calling/core`), and the smallest steps or code that reproduce it. Leave out real tokens, links and personal data.

## What to expect

- An acknowledgement within a few days. ui-calling is maintained by a small team, so this is best effort, not a contract.
- We'll tell you whether we consider it a vulnerability and keep you posted while we fix it.
- The fix ships in a new preview, and the release notes credit you if you want. Please give us time to release it before you publish details.

## Supported versions

ui-calling is in preview (`0.1.0-preview.N`). Only the latest preview gets fixes; update to it before reporting if you can. After `0.1.0`, the latest `0.1.x` will be supported.

## Scope

How links, tokens, PINs, uploads and events are meant to behave is described in the [security model](packages/cli/GUIDE.md#security-model), and the limits we already know are in [RELEASE.md](RELEASE.md#known-limits-from-the-security-review-accepted-for-the-preview-and-01). ui-calling is a library you host yourself: your deployment (secrets, HTTPS, access logs) is yours to secure.
