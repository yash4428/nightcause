# Service guards

One file per demo service, `<service>.ts`, exporting a `ServiceGuard` (see `../policy.ts`) and a test
`<service>.test.ts` that asserts `validateGuard(guard)` is empty plus anything specific to the incident.

These files are written by the Fixer agent through Tirion, in draft pull requests on branches `rootcause/<incident>`,
and merged only by a human after the SonarQube quality gate passes.
