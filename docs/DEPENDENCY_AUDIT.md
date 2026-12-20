# Production dependency audit

CI keeps the complete `npm audit --omit=dev --audit-level=moderate --json`
report, fails on moderate/high/critical findings and registry errors,
and continues checking registry signatures. Do not blanket-disable the audit or
raise its severity threshold to make a run green.

## Production checks

The Gondolin example now resolves `node-forge@1.4.5`. The earlier exception for
`node-forge@1.4.0` has been removed. All moderate, high and critical findings
block the audit, including findings in example workspaces.

Pi Web's `source-map-js` finding
[GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)
is fixed by locking the registry-signed 1.2.2 patch release. It has no exception.

Run the root audit with `node scripts/audit-production.mjs` and its
regressions with `node --test scripts/audit-production.test.mjs`. Pi Web keeps
using the ordinary `npm audit` command.
