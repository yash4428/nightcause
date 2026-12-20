# RootCause Night Shift

Your on-call engineer sleeps. RootCause takes the night shift, and nothing it writes merges without passing SonarQube.

A team of five [Omega](https://github.com/future-agi/omega) agents watches the
[OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) overnight. When something breaks, it detects
the incident from telemetry, traces the root cause through a service dependency graph in FalkorDB, asks Tirion to draft
a remediation pull request, holds the PR until the SonarQube quality gate passes, and leaves an honest morning report.

**Incidents are injected on purpose, on a public schedule** (`chaos/schedule.yaml`), using the demo's own flagd fault
flags. The agents never read that schedule; they only see telemetry.

Built for WeMakeDevs Night Shift (Sonar × Future AGI), December 2026.

> Status: under construction. See [docs/PLAN.md](docs/PLAN.md) for the build plan and
> [docs/DECISIONS.md](docs/DECISIONS.md) for choices made along the way.

## License

Apache-2.0
