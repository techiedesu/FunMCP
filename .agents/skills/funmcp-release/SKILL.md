---
name: funmcp-release
description: Verify and publish FunMCP releases on GitHub. Use when preparing a version tag or changing the release workflow.
---

# How to release FunMCP

1. Verify formatting, the build and the tests as in [docs/development.md](../../../docs/development.md), build a release and run both acceptance scripts. Do not tag an unverified revision.
2. Follow the Release section there for the version and the release notes. A pull request shows the whole workflow green before the tag.
3. After the tag, install from the published address in a temporary home and compare the assets with `SHA256SUMS`. Do not publish to npm.
