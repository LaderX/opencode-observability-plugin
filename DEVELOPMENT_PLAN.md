# Multi-project isolation — development plan

Base: e7596bd8b15596eb1ce8c443059fbc0920abdbd4 (v0.7.0).
Implementation: fix/multi-project-isolation. Upstream: langfuse/opencode-observability-plugin.

## Problem
Two OpenCode projects in one server process use different plugin-option tags. The first loads; the second fails with ChangedLangfuseConfiguration. The runtime shares a process-wide client, including mutable trace state. Disposing one instance can potentially affect another.

## Scope and requirements
- Preserve the existing config schema, tag precedence, credential loading, telemetry attributes and OpenCode v1/v2 support.
- Independent instance state even with identical config; correct tags, no duplicate spans, no cross-project cleanup.
- Preserve parent context on replacement and subagent linkage. Validate the event and storage scopes on a real host.
- Ensure exporter lifecycle is bounded and does not change the global OTel provider.
- Keep secrets, private traces, and unrelated changes out of the public fork.

## Stages
- [x] Fork and pin base.
- [x] Establish development and documentation branches.
- [ ] Add regression tests using built entrypoints and synthetic OTLP collector; confirm failure on baseline.
- [ ] Run baseline checks (Node 22, pnpm 9, frozen lockfile).
- [ ] Implement independent instance ownership; decide provider reuse vs per-instance provider based on evidence.
- [ ] Preserve previous lifecycle fix (upstream PR #45); assess credential changes separately, never silently reuse the wrong exporter.
- [ ] Run formatting, build, lint, knip, integration tests; compare spans and parent links.
- [ ] Real OpenCode 2 multi-project E2E: two synthetic projects, then private local validation. Repeat in reverse order, concurrently, across reloads and disposal.
- [ ] Inspect leak/reload behavior and error handling. Document limitations.
- [ ] Sync upstream; open public issue in langfuse/langfuse and PR in plugin repo only after author approval. No blocking wait for maintainer feedback during development.

## Test matrix
| ID | Scenario | Assertion |
| --- | --- | --- |
| REG-01 | Two active instances, different tags | Both initialize; exact expected tags on spans |
| REG-02 | Same config, distinct instances | Separate trace state, no duplicates |
| REG-03 | Dispose A while B has open spans | B exports complete trace |
| REG-04 | Recreate A with changed tags | New spans correctly tagged |
| REG-05 | Credential changes | No export using stale/wrong credentials; deliberate policy |
| REG-06 | Recreate without changes | Existing lifecycle regression stays green |
| REG-07 | Subagent, tools, retry, abort | Correct parent links and completeness |
| REG-08 | Partial setup failure, repeated dispose, OTLP error | Resources released; other instance unaffected |
| REG-09 | Foreign global OTel provider | Remains untouched |
| REG-10 | Repeated reload and concurrent work | No unbounded resources or duplicate subscriptions |

## Verification commands
```sh
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run build
pnpm run lint
pnpm run knip
pnpm run test:integration
```

## Decision log (2026-12-03)
- No upstream approval gate before local development. Upstream publication requires explicit review.
- Regression-first; don't remove the old guard without proving isolation.
- Existing PR #45 fixed disposal/recreation; preserve its behavior.
- Existing V1 test explicitly expects a credential-change error; any change must be justified and tested.
- No npm release, no change to default branch, no edits to generated dist files.
