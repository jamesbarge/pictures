# A shorter path from a fresh clone to the programme

**PR**: [Repository cleanup](https://github.com/jamesbarge/pictures/pulls?q=is%3Apr+head%3Acodex%2Fpublic-repository-cleanup)
**Date**: 2026-12-16

## Changes

- Rewrote the project, architecture and frontend guides around the two deployments. The frontend example uses the public API and disables analytics. Root settings describe optional operator integrations.
- Linked [635 older release notes](https://github.com/jamesbarge/pictures/tree/4353442511bce16f953064cfd0a73d9b702f2332/changelogs) from the archive index. Retired old planning and handoff trees, the duplicate context index, an outdated mobile reference and the example slash command. Git retains the original files.
- Retired the October repair script and its private helpers. The title cleaner suite already exercises all three title and event-note pairs. The destructive-script guard now checks for the retired entry point.
- Added Svelte checking to CI. Narrowed the map input to the layout's venue fields, read the hydration timestamp through a getter and kept rating reveals scoped to each film.
- Applied the Next.js 16.4.6 patch from [#874](https://github.com/jamesbarge/pictures/pull/874) after the previous version blocked a clean build.

## Impact

A visitor can run the programme without database credentials. Maintainers can find the active ingestion path, distinguish write commands from previews and follow links into older implementation notes. No data migration or operator action is required.
