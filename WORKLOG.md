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

## 2026-12-03 — expanded lifecycle checks

- [CI #3](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47090621081) stopped at ESLint: eight errors accessing the SDK's unresolved AbortSignal type in the new test. Build and formatting passed; integration tests did not run. This was a test typing issue, not a demonstrated production failure.
- [9e18ebf](https://github.com/LaderX/opencode-observability-plugin/commit/9e18ebf23562d0c2eb2c3272713bd600f8190f68): narrow the test signal from unknown to AbortSignal; add V1 overlapping turns, V2 repeated setup/disposal (50 cycles using actual OTLP exports), failed hook registration cleanup, and failed hook disposal including a gated pending disposal and repeated dispose.
- Production change: per-instance V2 setup now cleans up previously registered hooks and shuts down its provider if a later hook registration fails. Cleanup uses allSettled to wait for every registration, then awaits the event task before finalizing spans and shutting down. Original registration error is preserved; cleanup errors are logged.
- Expected count: 76 tests (48 V1, 23 V2, 5 runtime). New CI result not yet verified.
- This is a functional lifecycle stress test, not a quantitative heap or socket leak measurement. Real host routing and storage scope remain unverified.
