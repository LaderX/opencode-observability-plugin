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

## 2026-12-03 — expanded CI green

- CI #5 stopped at formatting; CI #7 passed formatting/build but stopped at six strict ESLint findings. No integration test execution in either run.
- 19b3e62 simplified the span assertion; ebfa025 fixed the remaining lint findings without disabling rules or weakening test assertions.
- [CI #8](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47092572425), commit ebfa025824ab85e64673ed29e21acd0f25ff07bd: all checks passed, 76/76 tests (48 V1, 23 V2, 5 runtime), Vitest duration 11.80s. The overlapping generation/reload, V1 isolation, partial setup and disposal failure, and 50-cycle OTLP scenarios passed. Mock host capability warnings remain in the log.
- Decision: move to real OpenCode host validation before expanding synthetic coverage further. This is a candidate for local testing, not yet a release candidate. Heap/socket leak measurement and actual host event routing remain unverified.

## 2026-12-03 — Windows local test isolation

- User ran the ebfa025 build locally on Windows: 74/76 tests passed; both failures were in runtime configuration tests. All V1/V2 integration cases passed.
- Root-cause hypothesis: the inherited tests set only HOME, whereas Node os.homedir() uses USERPROFILE on Windows. The real user config can therefore be read instead of the temporary fixture. The second failure's full stack was not provided.
- [d0075f4](https://github.com/LaderX/opencode-observability-plugin/commit/d0075f4ef588a8b90f7fbdf6e23c45a6f7fa5acd): mock only homedir() in the two fixture tests, retain real filesystem IO, unmock after each test, and assert that empty credentials never create a telemetry client. No production code change. Linux CI and Windows rerun pending.

## 2026-12-03 — Windows fixture fix verified

- User reports local Windows run on d0075f4: 76/76 tests, 3/3 files, 15.68s. Both former runtime failures resolved.
- [CI #10](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47095075324) on d0075f4: all checks passed on Linux. Use d0075f4 as the pinned local E2E candidate (production code unchanged from ebfa025).
- Next: real OpenCode host smoke test with two distinct tags, then concurrent operations and replacement. No upstream submission yet.

## 2026-12-03 — real-host smoke test: partial pass, new blocker

- Windows / OpenCode 2.4.3: A → B → A produced three completed root traces with the correct project tags. In the supplied exports, roots and tool observations have the owning project's tags.
- DEF-03: Every observed generation has a second observation in the same trace with another project's tags, identical message ID, timestamps, output and usage, and null input. This duplicates reported usage and cost. Acceptance fails despite the green synthetic CI.
- Likely mechanism: V2 subscribes to a server-wide event stream in each instance but does not check session ownership before processing events. Location hooks and event subscriptions have different scopes. Storage restoration may explain shared trace parents; verify scope and ownership semantics before fixing.
- Next: reproduce with a shared event broadcaster feeding two test contexts (scoped hooks), then filter session events using authoritative session location/ownership, including reload, child sessions, deletion and move handling. Do not rely solely on having observed a prompt. Recheck real-host exports.
- No private exports, prompts, tool payloads, project names, local paths or identifiers included. No production code change or upstream submission in this step.

## 2026-12-03 — SDK contract and DEF-03 routing decision

- Source inspection: OpenCode [v2.0.4 host](https://github.com/anomalyco/opencode/blob/v2.0.4/packages/core/src/plugin/host.ts), [location schema](https://github.com/anomalyco/opencode/blob/v2.0.4/packages/schema/src/location.ts), [event schema](https://github.com/anomalyco/opencode/blob/v2.0.4/packages/schema/src/event.ts) and [activation lifecycle](https://github.com/anomalyco/opencode/blob/v2.0.4/packages/core/src/plugin.ts); also inspected 4e517ca4987fd57daffef1b47dd16c31c165b114. Location identity is the native directory/workspaceID tuple; the host exposes the public event stream and session.get; event location is optional. Plugin KV is keyed by plugin ID. Normal activation closes the previous scope before loading the replacement and rejects duplicate plugin IDs. Do not introduce a custom global dispatcher or registry unless evidence requires it.
- [CI #15](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47101580169), 9b45573: all static checks passed, 76 existing tests passed and 2 new shared-stream cases failed as intended (4 generations vs 2). Both locations share one project ID and storage; tested with and without event location. CI #14 had a test fixture ID type error, corrected in 9b45573.
- [e511ee3](https://github.com/LaderX/opencode-observability-plugin/commit/e511ee37247fce9586d828f28a5d0df96c1dedc8): candidate fix filters supported V2 events before touching trace state, comparing native directory/workspaceID. Fallback uses a per-instance ownership cache bounded to 1024 entries and session.get, seeded by scoped hooks; unknown lookup failures skip the event. Move updates ownership and retires local trace state at the old location, retaining durable context. Deleted sessions trigger idempotent shared storage cleanup without a lookup. V1 production code and user settings unchanged. CI #16 stopped at strict ESLint (2 findings); 877610c addresses both without disabling rules. [CI #17](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47102388957) pending at writing.
- Limits: native identity/normal replacement guarantees are used instead of a process-wide ownership lock. Same-location overlapping activations under abnormal host behavior, move ordering, cache misses under failures, and real host E2E still need verification. Fan-out remains N subscriptions; no claim of exactly-once transport or load-test results. Further diagnostics/coverage should be separate changes.

## 2026-12-03 — DEF-03 green and diagnostic identity

- CI #17 on 877610c passed format, build, lint, knip, typecheck and all 78 integration tests (48 V1, 25 V2, 5 runtime; 11.94s). Both shared-bus regressions passed.
- [fa20711](https://github.com/LaderX/opencode-observability-plugin/commit/fa20711f170618c320852f7956cc235304cd454e): generate one UUID per private tracer provider; attach it to observations through langfuse.observation.metadata.pluginInstanceId, not tags. The marker is diagnostic only and never participates in routing. No directory paths, credentials or new options are exported by this change. Coverage adds two shared-directory/different-workspace cases with identical tags, including missing prompt and missing event location, and checks distinct instance IDs across 50 reloads.
- [CI #19](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47102852863) pending at writing; expected 80 tests. 877610c remains the last confirmed green revision until the new run completes.
- Remaining: real-host E2E and targeted movement/lookup failure/scale checks. No change to main or upstream.

## 2026-12-03 — workspace continuation fixture

- CI #19 on fa20711 passed all static checks but failed 1/80 tests: the no-prompt workspace case expected two generations, got one. The existing LangfuseClient requires an active or restored turn to create a generation. The fixture omitted both a prompt and a durable turn.
- 780f47f models a restored session without a new prompt, seeds a valid durable turn context and asserts exact trace/parent span IDs, absence of an additional turn, and per-instance identity. Adds missing storage.get/session.get mocks to existing source-level cases. Production code unchanged.
- This deliberately preserves upstream behavior for a completely new unprompted synthetic session with no parent context. Standalone synthetic tracing remains a separate potential feature; it is not claimed to be supported by this PR.
- CI #21 (47108030873) pending at writing; expected 80 tests. E2E and movement/lookup failure cases remain outstanding.

## 2026-12-03 — Partial trace continuity (agreed follow-up)

- CI #21 on 780f47f: 80/80 tests, 10.14s; no former mock host warnings. This is the last verified isolation-only baseline.
- Decision: absence of earlier telemetry must not prevent collection of subsequent observed telemetry. No history backfill, fabricated user-message observations or inferred missing generations. V2 creates a new partial root only after session ownership is established and a usable parent cannot be restored. Mark root metadata partialTrace, recoveryReason and recoveryTrigger; log one warning with session, instance and trace IDs. Use actual observed event timestamp or tool-hook time. Subsequent observed steps and tools are recorded under that root; tools without an observed calling generation attach directly to the partial turn.
- Persist turnStartedAt and partialTurn with native span contexts. On restoration reject unversioned/undated parent contexts and contexts preceding the session's last idle timestamp; reject a persisted context conflicting with an active turn. Remove the turn key on terminal execution events. This is a conservative freshness check, not an execution identity proof for arbitrary missed events within the same busy period. V1 routing unchanged. No new dependencies or options.
- 969c13c adds missing/stale/legacy fixtures, checks two subsequent generations, exact usage/input, no synthetic prompt, one warning, then a normal next prompt. CI #23 stopped at formatting, so a separate red run was not confirmed. a3090bb implements recovery; 90987cb simplifies assertions; CI #24/#25 stopped at formatting. Diagnostic branch diagnostics/partial-trace-format (d6ad14b, CI #26) runs the actual Prettier then standard CI checks: format/build/lint/knip passed, 82/83 tests passed, including all three new scenarios. One old source mock failed because its async tool hook was not awaited before releasing the step. 3eb73c applies exact formatting diff and awaits mock hooks without relaxing assertions. 453ced4 uses ROOT_CONTEXT for recovery root and avoids storing guessed generation links for partial turns. CI #27/#28 pending at writing; latest candidate 453ced4.
- Remaining validation: full green CI, Windows/E2E, recovery across actual plugin replacement, concurrent hooks/events, late prompt and missed terminal boundaries. The current implementation does not reconstruct a generation when only its completion arrives without the observed start; full recovery of an already-in-flight step is not claimed. A same-busy-period missed prompt cannot be definitively identified solely from last-idle timestamps. Keep partial trace follow-up separable from isolation PR. Main and upstream unchanged. Diagnostic branch is not part of PR and normal CI workflow unchanged.

## 2026-12-03 — Partial trace candidate CI green

- [CI #28](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47115647948) on 453ced43eaa7bbeba9e4edc7440129c990f3a672 passed all checks and 83/83 integration tests (3 files, 11.05s); no Langfuse failure warnings found in the checked log.
- Next: Windows local integration run, then real-host E2E with two locations in one OpenCode service (A → B → A, then concurrent operations), inspect complete observations for duplicate generations, parent links, tags, usage and pluginInstanceId. Test normal prompts separately from partial-trace recovery. Do not equate server restart with a live plugin replacement; verify the host actually preserves the executing turn in any recovery experiment.
- Candidate is not yet approved for upstream; remaining recovery boundaries and real-host validation still open. Isolation-only baseline remains 780f47f.

## 2026-12-03 — Real-host E2E and DEF-04 terminal tool results

- Windows / OpenCode 2.4.3 real-host export analysis on the partial-trace candidate: 2 locations, 2 plugin instance IDs, 4 sessions (including a background child), 394 observations, 189 generations, 188 tools, 9 turns across 8 traces. No duplicate generation message IDs, duplicate tool call IDs, foreign project tags, or unresolved parent observation links in the supplied export set. Isolation passed in the observed scenarios; no independent provider log comparison was performed. A background child shared the parent trace, with its own session ID. Its completion triggered an automatically initiated partial turn; later observed generations were preserved. Whether the automatic turn is semantically partial and its explicit causal link are separate follow-ups. A known environment configuration error is excluded from plugin defects.
- DEF-04: 4 calls to an unavailable tool were left with null output and a normal level, then closed at turn end. The longest span exceeded 15 minutes despite the error already appearing in the following generation input less than a second after the observed call start. No raw private exports or configuration included.
- Inspected [OpenCode tool execution](https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/tool.ts#L428), [step execution](https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/session/runner/step.ts#L150) and [terminal event publisher](https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/session/runner/publish-llm-event.ts#L368). Unknown tool failure occurs after before hook but before executeTool/after hook; runner publishes tool.failed. The terminal success/failure schemas are also present in v2.0.4.
- 7bde0d6 and 281afcc add 4 regression cases: missing after hook, hook first, event first followed by duplicate hooks after turn end, success event only. CI #31/#32 stopped at formatting. [Diagnostic CI #33](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47133258240) applied actual Prettier in a separate branch (diagnostics/tool-terminal-format), passed static checks and ran 87 tests: 84 passed, 3 failed with missing observation output as intended. All 83 existing tests passed. Main workflow unchanged.
- fb45149 adds V2 terminal event routing and an active-observation-only settlement helper in LangfuseClient. Check session and calling message identity, use existing traceToolError/End with native event timestamp; existing finalized IDs avoid duplicates, including guards before/after async turn restoration in tool hooks. No new dependencies, global registries, configuration or V1 call-path changes. Existing hooks remain primary when they finalize first; terminal events are fallback, not retroactive correction. CI #34 passed formatting/build, stopped at prefer-optional-chain in the ownership guard. 5112e57 fixes the lint finding.
- Deliberate scope: no synthetic tool observation when the start hook itself is missing, no reconstruction of history, no change to how forcibly closed unresolved tools are marked yet. Remaining tests: concurrent hook/event race across awaits, cross-location terminal event collision, cancellation and missing terminal classification, provider-executed tools, real-host E2E. No upstream submission. Last confirmed green baseline before DEF-04 is 453ced4.

## 2026-12-03 — DEF-04 green and expanded terminal boundaries

- [CI #35](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47133852667), 5112e57: all checks and 87/87 integration tests passed (11.10s). All three red regressions now pass.
- 57a70c9 extends V2 terminal handling: open tools no longer restore a parent on execute.after, duplicate before hooks skip active/finalized calls, explicit aborted terminal events mark completionStatus=interrupted, forced closure without a tool terminal result records completionStatus=unknown, completionReason=missing_terminal_event and durationIncomplete=true (does not invent output or attribute a session failure to an unknown tool result). Provider-executed calls with observed name and session.tool.called create tool spans without local execution hooks, settled by the terminal event. Provider span duration is the observed event interval, not independently measured provider execution time. Result content is text-only, as in the existing hook path. V1 call paths retain previous defaults.
- Five added integration cases: interrupted, missing-terminal, provider-only, concurrent-after, wrong-identity (same call ID but incorrect session or message). Four existing shared-event-stream location/workspace tests now also check one correctly correlated tool failure per session, exact result, status, parent, project tags and instance ID. This is deterministic mocked concurrency, not exhaustive scheduling or live-provider validation. Existing per-instance call-ID deduplication remains; equal call IDs on distinct actual calls are not tested or addressed by this patch.
- CI #37 stopped at Prettier; [diagnostic CI #38](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47138325699) applied actual Prettier and passed all checks and 92/92 tests (3 files, 11.89s). 6811ab0 applies the exact test formatting diff (blob 5435341836d941b86187fe3754d7ea8d24993cdb). No production differences from the diagnostic run. [Standard CI #39](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47138669970) pending at writing. Diagnostic branch diagnostics/tool-terminal-boundaries is not intended for upstream.
- Remaining: confirm standard CI, Windows local test, real OpenCode controlled invalid-name/invalid-argument/valid call and subsequent generation with correct terminal timestamps, no duplicate observations or new partial turns; validate interruption if feasible. Provider-only and missing-terminal paths still need real-host validation. No guarantee of recovery for unobserved tool starts or replay after plugin replacement, nor of correction when a terminal event follows an already exported hook result. Main/upstream and standard CI workflow unchanged.

## 2026-12-03 — DEF-04 standard CI green

- [CI #39](https://github.com/LaderX/opencode-observability-plugin/actions/runs/47138669970) on 6811ab0b9222cda9c51772d1865bc9dccf3d983d passed formatting, build, lint, knip and all 92/92 integration tests (3 files, 13.07s); no Langfuse failure warnings found in the checked log.
- Freeze production changes for local Windows verification and controlled real-host E2E. Confirm rejected tool calls are recorded once, with actual error and terminal timestamp, correct parent, followed by a normal successful call and generation; verify two-project isolation. A model that refuses to emit an unavailable tool call does not exercise DEF-04. Do not equate prompt instructions with a deterministic tool-call injection. Provider-hosted and interrupted tools remain separate optional real-host scenarios. No upstream submission yet.
