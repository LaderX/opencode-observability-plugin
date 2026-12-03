# Worklog — multi-project isolation

## 2026-12-03 — baseline and first fix

- Base: v0.7.0 / e7596bd8b15596eb1ce8c443059fbc0920abdbd4.
- Regression tests: f49ad96 and f3a2064.
- [CI #1](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47088526869): 68 passed, 3 failed. Install, format, build, lint and knip passed.
- DEF-01: Different tags cause ChangedLangfuseConfiguration in both setup orders.
- DEF-02: Identical tags share mutable trace state; disposing A prematurely ends B's active turn. Observed in the OTLP collector, not merely inferred from source.
- Fix: [536542d](https://github.com/LaderX/opencode-observability-plugin/commit/536542d76f1827c2554d983a406bc2a6b8fe8aab). Each instance owns a private provider and trace state; global runtime retains only the connection-configuration guard. Dispose shuts down the instance provider. Existing global credential-change restriction intentionally preserved. V2 stored parent contexts retained.
- [CI #2](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47090171555): all checks passed, 71/71 tests (47 V1, 19 V2, 5 runtime). All three new regression cases green. The real host has not been tested.
- Additional overlapping-generation and tag-reload test: b2082682e909ab56a0cb1b7940f887db952c769b. CI result pending at time of writing.

## Remaining checks

- Overlapping generation completion, tag changes and unique span IDs.
- Real OpenCode host: event subscription/hook routing and storage scope, two projects, reload/disposal.
- Partial setup failure and disposal failure paths; bounded resource ownership.
- Repeated reload/stress, V1 concurrent lifecycle, docs and final upstream review.
- No upstream issue or PR has been published. Main is unchanged.
