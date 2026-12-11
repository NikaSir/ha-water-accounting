# Update and release policy

## Current repository state

- `main` is the canonical source branch, and accepted changes reach it through reviewed pull requests after required checks pass.
- The integration and UI version in this source tree is [`0.3.0-beta006`](../custom_components/water_accounting/manifest.json). It adds gap markers and interval details to the consumption chart and adapts layout to the Home Assistant panel width. Water Treatment has a separate repository and installation.
- Commit-based delivery from `main` is supported. Confirm availability and the installed commit in the target Home Assistant instance when accepting an update.
- GitHub Releases contains the historical [`0.3.0-beta001` prerelease](https://github.com/NikaSir/ha-water-accounting/releases/tag/0.3.0-beta001). The HACS branch-based installation tracks the accepted commit on `main`.

## Acceptance gate

Before an update is presented to users:

1. Repository checks, integration tests, HACS validation and Hassfest pass for the reviewed commit.
2. Recorder data on the target installation verifies both meter rows, hour boundaries, complete intervals and final totals without treating missing coverage as zero consumption.
3. The installed panel, restart behavior, navigation and mobile shell are checked in Home Assistant.
4. The accepted commit SHA and integration version are recorded, and the previous accepted state remains available for rollback.
5. `CHANGELOG.md` describes the user-visible change.

The repository's HACS publication contract applies if testing establishes that delivery is release-driven. Creating a publication workflow, tag or GitHub Release is a separate change; none is created or claimed here.
