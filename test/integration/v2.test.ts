import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";

import CombinedPlugin from "@langfuse/opencode-observability-plugin";
import LangfusePlugin from "@langfuse/opencode-observability-plugin/v2";
import { Agent, Model, Provider } from "@opencode/plugin";
import type { Hooks } from "@opencode/plugin/promise/registration";
import type { SessionHooks as SessionHookInputs } from "@opencode/plugin/promise/session";
import { CallID, Error as ToolError } from "@opencode/plugin/promise/tool";
import { trace } from "@opentelemetry/api";
import { Schema } from "effect";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";

import SourcePlugin from "../../src/v2.js";
import { PLUGIN_VERSION } from "../../src/version.js";

type PluginContext = Parameters<typeof LangfusePlugin.setup>[0];
type ToolHook = Parameters<PluginContext["tool"]["hook"]>[1];
type ToolHookInputs =
  PluginContext["tool"]["hook"] extends Hooks<infer Inputs> ? Inputs : never;

// These SDK IDs are string brands with no additional runtime constraints.
const SessionIDSchema = Schema.declare(
  (value): value is Parameters<ToolHook>[0]["sessionID"] =>
    typeof value === "string",
);
const MessageIDSchema = Schema.declare(
  (value): value is Parameters<ToolHook>[0]["messageID"] =>
    typeof value === "string",
);

const SpanSchema = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  endTimeUnixNano: Schema.optional(Schema.String),
  attributes: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      value: Schema.Struct({
        stringValue: Schema.optional(Schema.String),
        arrayValue: Schema.optional(
          Schema.Struct({
            values: Schema.Array(
              Schema.Struct({ stringValue: Schema.optional(Schema.String) }),
            ),
          }),
        ),
      }),
    }),
  ),
  status: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.Number),
      message: Schema.optional(Schema.String),
    }),
  ),
});
const PayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    resourceSpans: Schema.Array(
      Schema.Struct({
        scopeSpans: Schema.Array(
          Schema.Struct({ spans: Schema.Array(SpanSchema) }),
        ),
      }),
    ),
  }),
);

const getJsonAttribute = (span: typeof SpanSchema.Type, key: string) => {
  const value = span.attributes.find((attribute) => attribute.key === key)
    ?.value.stringValue;
  if (value === undefined) {
    throw new Error(`Expected ${span.name} attribute ${key}`);
  }
  return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(value);
};

const mockLocation = (directory: string) =>
  Schema.decodeUnknownSync(
    Schema.declare(
      (value): value is PluginContext["location"] =>
        typeof value === "object" && value !== null,
    ),
  )({
    directory,
    project: { id: "test-project", directory, canonical: directory },
  });

function createPluginContext(input: {
  sessionHook: PluginContext["session"]["hook"];
  toolHook: PluginContext["tool"]["hook"];
  subscribe: PluginContext["event"]["subscribe"];
  storage?: PluginContext["storage"];
  getSession?: PluginContext["session"]["get"];
  options?: PluginContext["options"];
  location?: PluginContext["location"];
}) {
  const location = input.location ?? mockLocation("/test");
  const stored = new Map<
    string,
    Parameters<PluginContext["storage"]["set"]>[1]
  >();
  const unexpectedApi = () => {
    throw new Error("The plugin used an unsupported mock host capability");
  };
  return {
    app: { name: "opencode", version: "2.0.4", channel: "stable" },
    session: {
      hook: input.sessionHook,
      create: unexpectedApi,
      get:
        input.getSession ??
        (({ sessionID }) =>
          Promise.resolve({
            id: sessionID,
            projectID: location.project.id,
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            time: { created: 1, updated: 1 },
            location: { directory: location.directory },
          })),
      switchAgent: unexpectedApi,
      switchModel: unexpectedApi,
      prompt: unexpectedApi,
      generate: unexpectedApi,
      command: unexpectedApi,
      synthetic: unexpectedApi,
      interrupt: unexpectedApi,
      update: unexpectedApi,
      move: unexpectedApi,
      wait: unexpectedApi,
      context: unexpectedApi,
    },
    tool: {
      hook: input.toolHook,
      transform: unexpectedApi,
      reload: unexpectedApi,
    },
    event: { subscribe: input.subscribe },
    options: input.options ?? {},
    location,
    get agent() {
      return unexpectedApi();
    },
    get aisdk() {
      return unexpectedApi();
    },
    get command() {
      return unexpectedApi();
    },
    get experimental() {
      return unexpectedApi();
    },
    get integration() {
      return unexpectedApi();
    },
    get mcp() {
      return unexpectedApi();
    },
    get model() {
      return unexpectedApi();
    },
    get generate() {
      return unexpectedApi();
    },
    get permission() {
      return unexpectedApi();
    },
    get plugin() {
      return unexpectedApi();
    },
    get provider() {
      return unexpectedApi();
    },
    get reference() {
      return unexpectedApi();
    },
    get rpc() {
      return unexpectedApi();
    },
    get shell() {
      return unexpectedApi();
    },
    get skill() {
      return unexpectedApi();
    },
    storage: input.storage ?? {
      get: (key) => Promise.resolve(stored.get(key)),
      set: (key, value) => {
        stored.set(key, structuredClone(value));
        return Promise.resolve();
      },
      remove: (key) => {
        stored.delete(key);
        return Promise.resolve();
      },
      scan: ({ prefix, after }) =>
        Promise.resolve({
          entries: [...stored]
            .filter(
              ([key]) =>
                key.startsWith(prefix) && (after === undefined || key > after),
            )
            .map(([key, value]) => ({ key, value })),
        }),
    },
    get vcs() {
      return unexpectedApi();
    },
    get websearch() {
      return unexpectedApi();
    },
    get worktree() {
      return unexpectedApi();
    },
  } satisfies PluginContext;
}

async function createCollector() {
  const spans: (typeof SpanSchema.Type)[] = [];
  const collectorErrors: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("error", (error) => {
      collectorErrors.push(error);
    });
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        const body = Buffer.concat(chunks);
        const decodedBody =
          request.headers["content-encoding"] === "gzip"
            ? gunzipSync(body)
            : body;
        const payload = Schema.decodeUnknownSync(PayloadSchema)(
          decodedBody.toString("utf8"),
        );
        spans.push(
          ...payload.resourceSpans.flatMap((resource) =>
            resource.scopeSpans.flatMap((scope) => scope.spans),
          ),
        );
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      } catch (error) {
        collectorErrors.push(error);
        response.writeHead(400);
        response.end("{}");
      }
    });
  });
  onTestFinished(async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    } finally {
      trace.disable();
      globalThis.langfuseOpencodeRuntimeState = undefined;
      vi.unstubAllEnvs();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP collector address");
  }
  vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-test");
  vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-test");
  vi.stubEnv(
    "LANGFUSE_BASE_URL",
    `http://127.0.0.1:${address.port.toString()}`,
  );
  vi.stubEnv("LANGFUSE_ENVIRONMENT", "integration-test");

  return { spans, collectorErrors };
}

const createHookRegistry = <Inputs extends object>() => {
  const hooks: {
    [Name in keyof Inputs]?: (input: Inputs[Name]) => Promise<void> | void;
  } = {};
  return {
    register: <Name extends keyof Inputs>(
      name: Name,
      handler: (input: Inputs[Name]) => Promise<void> | void,
    ) => {
      hooks[name] = handler;
      return Promise.resolve({
        dispose: () => {
          hooks[name] = undefined;
          return Promise.resolve();
        },
      });
    },
    run: async <Name extends keyof Inputs>(name: Name, input: Inputs[Name]) => {
      const handler = hooks[name];
      if (!handler) {
        throw new Error(`Expected hook ${String(name)}`);
      }
      await handler(input);
    },
  };
};

test.each([
  ["project:a", "project:b"],
  ["project:b", "project:a"],
  ["project:a", "project:a"],
])("isolates active V2 instances with tags %s and %s", async (tagA, tagB) => {
  const { spans, collectorErrors } = await createCollector();
  const hooksA = createHookRegistry<SessionHookInputs>();
  const hooksB = createHookRegistry<SessionHookInputs>();
  const toolHooksA = createHookRegistry<ToolHookInputs>();
  const toolHooksB = createHookRegistry<ToolHookInputs>();
  const sessionA = Schema.decodeUnknownSync(SessionIDSchema)("multi-project-a");
  const sessionB = Schema.decodeUnknownSync(SessionIDSchema)("multi-project-b");

  const cleanupA = await LangfusePlugin.setup(
    createPluginContext({
      options: { tags: [tagA] },
      sessionHook: hooksA.register,
      toolHook: toolHooksA.register,
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield* [];
        },
      }),
    }),
  );
  if (!cleanupA) {
    throw new Error("Expected first plugin cleanup");
  }

  let disposedA = false;
  const turns = (sessionID: typeof sessionA) =>
    spans.filter(
      (span) =>
        span.name === "opencode.turn" &&
        span.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === sessionID,
        ),
    );

  try {
    // Deliberately keep both plugin instances alive in the same process.
    // Resetting the shared runtime or global tracer would hide the regression.
    const cleanupB = await LangfusePlugin.setup(
      createPluginContext({
        options: { tags: [tagB] },
        sessionHook: hooksB.register,
        toolHook: toolHooksB.register,
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield* [];
          },
        }),
      }),
    );
    if (!cleanupB) {
      throw new Error("Expected second plugin cleanup");
    }

    try {
      await hooksA.run("prompt", {
        sessionID: sessionA,
        messageID: Schema.decodeUnknownSync(MessageIDSchema)(
          "multi-project-user-a",
        ),
        prompt: { text: "Synthetic project A" },
        delivery: "steer",
      });
      await hooksB.run("prompt", {
        sessionID: sessionB,
        messageID: Schema.decodeUnknownSync(MessageIDSchema)(
          "multi-project-user-b",
        ),
        prompt: { text: "Synthetic project B" },
        delivery: "steer",
      });

      await cleanupA();
      disposedA = true;
      expect(turns(sessionA)).toHaveLength(1);
      expect(turns(sessionB)).toHaveLength(0);
    } finally {
      await cleanupB();
    }

    expect(collectorErrors).toEqual([]);
    expect(turns(sessionA)).toHaveLength(1);
    expect(turns(sessionB)).toHaveLength(1);
    expect(turns(sessionA)[0].traceId).not.toBe(turns(sessionB)[0].traceId);
    for (const [sessionID, tag] of [
      [sessionA, tagA],
      [sessionB, tagB],
    ] as const) {
      const sessionSpans = spans.filter((span) =>
        span.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === sessionID,
        ),
      );
      expect(sessionSpans.length).toBeGreaterThan(0);
      for (const span of sessionSpans) {
        expect(
          span.attributes
            .find((attribute) => attribute.key === "langfuse.trace.tags")
            ?.value.arrayValue?.values.map((value) => value.stringValue),
        ).toEqual([tag]);
      }
    }
  } finally {
    if (!disposedA) {
      await cleanupA();
    }
  }
});

test.each([
  [true, false, false],
  [false, false, false],
  [true, true, false],
  [false, true, true],
])(
  "isolates V2 generations on a shared event stream (event location: %s, shared directory: %s, restored turn: %s)",
  async (includeLocation, sharedDirectory, restoreTurn) => {
    const { spans, collectorErrors } = await createCollector();
    const tokens = {
      input: 10,
      output: 5,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    const agent = Agent.ID.make("build");
    const model = {
      id: Model.ID.make("test-model"),
      providerID: Provider.ID.make("test-provider"),
    };
    const locations = sharedDirectory
      ? [
          { directory: "/test/shared", workspaceID: "workspace-a" },
          { directory: "/test/shared", workspaceID: "workspace-b" },
        ]
      : [{ directory: "/test/shared-a" }, { directory: "/test/shared-b" }];
    const sessions = ["shared-a", "shared-b"].map((id) =>
      Schema.decodeUnknownSync(SessionIDSchema)(id),
    );
    const started = Promise.withResolvers<undefined>();
    const createProject = (
      index: number,
      storage?: PluginContext["storage"],
    ) => {
      const sessionHooks = createHookRegistry<SessionHookInputs>();
      const toolHooks = createHookRegistry<ToolHookInputs>();
      const finished = Promise.withResolvers<undefined>();
      const tag = sharedDirectory
        ? "project:shared"
        : index === 0
          ? "project:a"
          : "project:b";
      const location = Schema.decodeUnknownSync(
        Schema.declare(
          (value): value is PluginContext["location"] =>
            typeof value === "object" && value !== null,
        ),
      )({
        ...locations[index],
        project: {
          id: "shared-project",
          directory: "/test",
          canonical: "/test",
        },
      });
      const context = createPluginContext({
        location,
        storage,
        options: { tags: [tag] },
        sessionHook: sessionHooks.register,
        toolHook: toolHooks.register,
        getSession: ({ sessionID }) =>
          Promise.resolve({
            id: sessionID,
            projectID: "shared-project",
            cost: 0,
            tokens,
            time: { created: 1, updated: 1 },
            location: locations[sessions.findIndex((id) => id === sessionID)],
          }),
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            try {
              await started.promise;
              for (const [i, sessionID] of sessions.entries()) {
                const assistantMessageID = Schema.decodeUnknownSync(
                  MessageIDSchema,
                )(`${sessionID}-assistant`);
                const envelope = includeLocation
                  ? { location: locations[i] }
                  : {};
                yield {
                  type: "session.step.started",
                  id: `${sessionID}-started`,
                  created: 1,
                  ...envelope,
                  durable: {
                    aggregateID: sessionID,
                    seq: 1,
                    version: 1 as const,
                  },
                  data: { sessionID, assistantMessageID, agent, model },
                };
                const callID = CallID.make(`${sessionID}-tool`);
                if (i === index) {
                  await toolHooks.run("execute.before", {
                    sessionID,
                    messageID: assistantMessageID,
                    agent,
                    id: callID,
                    tool: "missing-tool",
                    input: {},
                  });
                }
                yield {
                  type: "session.tool.failed",
                  id: `${sessionID}-tool-failed`,
                  created: Date.now(),
                  ...envelope,
                  durable: {
                    aggregateID: sessionID,
                    seq: 4,
                    version: 2 as const,
                  },
                  data: {
                    sessionID,
                    assistantMessageID,
                    id: callID,
                    error: { type: "tool.execution", message: sessionID },
                    executed: false,
                  },
                };
                yield {
                  type: "session.step.ended",
                  id: `${sessionID}-ended`,
                  created: 2,
                  ...envelope,
                  durable: {
                    aggregateID: sessionID,
                    seq: 2,
                    version: 1 as const,
                  },
                  data: {
                    sessionID,
                    assistantMessageID,
                    finish: "stop",
                    cost: 0,
                    tokens,
                  },
                };
                yield {
                  type: "session.execution.succeeded",
                  id: `${sessionID}-succeeded`,
                  created: 3,
                  ...envelope,
                  durable: {
                    aggregateID: sessionID,
                    seq: 3,
                    version: 1 as const,
                  },
                  data: { sessionID },
                };
              }
            } finally {
              finished.resolve(undefined);
            }
          },
        }),
      });
      return { context, sessionHooks, finished, tag };
    };
    const a = createProject(0);
    const b = createProject(1, a.context.storage);
    // Model a continuation after plugin replacement, not a new unprompted turn.
    const restoredTurn = {
      traceId: "1234567890abcdef1234567890abcdef",
      spanId: "1234567890abcdef",
      traceFlags: 1,
    };
    if (restoreTurn) {
      await b.context.storage.set(
        `langfuse.observability/tracing/${PLUGIN_VERSION}/${sessions[1]}/turn`,
        JSON.stringify({ turn: restoredTurn, turnStartedAt: 1 }),
      );
    }
    const cleanupA = await LangfusePlugin.setup(a.context);
    if (!cleanupA) {
      throw new Error("Expected first plugin cleanup");
    }
    try {
      const cleanupB = await LangfusePlugin.setup(b.context);
      if (!cleanupB) {
        throw new Error("Expected second plugin cleanup");
      }
      try {
        for (const [i, project] of [a, b].entries()) {
          if (restoreTurn && i === 1) {
            continue;
          }
          await project.sessionHooks.run("prompt", {
            sessionID: sessions[i],
            messageID: Schema.decodeUnknownSync(MessageIDSchema)(
              `${sessions[i]}-user`,
            ),
            prompt: { text: "Synthetic shared bus request" },
            delivery: "steer",
          });
        }
        started.resolve(undefined);
        await Promise.all([a.finished.promise, b.finished.promise]);
      } finally {
        started.resolve(undefined);
        await cleanupB();
      }
    } finally {
      started.resolve(undefined);
      await cleanupA();
    }
    expect(collectorErrors).toEqual([]);
    const generations = spans.filter(
      (span) => span.name === "opencode.generation",
    );
    expect(generations).toHaveLength(2);
    const instanceIDs = new Set<string>();
    for (const [i, project] of [a, b].entries()) {
      const sessionSpans = spans.filter((span) =>
        span.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === sessions[i],
        ),
      );
      const sessionGenerations = sessionSpans.filter(
        (span) => span.name === "opencode.generation",
      );
      expect(sessionGenerations).toHaveLength(1);
      const tools = sessionSpans.filter((span) => span.name === "missing-tool");
      expect(tools).toHaveLength(1);
      expect(tools[0].parentSpanId).toBe(sessionGenerations[0].spanId);
      expect(tools[0].status).toEqual({ code: 2, message: sessions[i] });
      expect(
        getJsonAttribute(tools[0], "langfuse.observation.output"),
      ).toMatchObject({
        tool_call_id: `${sessions[i]}-tool`,
        content: sessions[i],
      });
      if (restoreTurn && i === 1) {
        expect(sessionGenerations[0].traceId).toBe(restoredTurn.traceId);
        expect(sessionGenerations[0].parentSpanId).toBe(restoredTurn.spanId);
        expect(
          sessionSpans.filter((span) => span.name === "opencode.turn"),
        ).toHaveLength(0);
      } else {
        const turns = sessionSpans.filter(
          (span) => span.name === "opencode.turn",
        );
        expect(turns).toHaveLength(1);
        expect(sessionGenerations[0].traceId).toBe(turns[0].traceId);
        expect(sessionGenerations[0].parentSpanId).toBe(turns[0].spanId);
      }
      const markers = new Set(
        sessionSpans.map(
          (span) =>
            span.attributes.find(
              (attribute) =>
                attribute.key ===
                "langfuse.observation.metadata.pluginInstanceId",
            )?.value.stringValue,
        ),
      );
      expect(markers.size).toBe(1);
      const marker = [...markers][0];
      if (marker === undefined) {
        throw new Error("Missing plugin instance identity");
      }
      expect(marker).toMatch(/^[0-9a-f-]{36}$/);
      instanceIDs.add(marker);
      for (const span of sessionSpans) {
        expect(
          span.attributes
            .find((attribute) => attribute.key === "langfuse.trace.tags")
            ?.value.arrayValue?.values.map((value) => value.stringValue),
        ).toEqual([project.tag]);
      }
    }
    expect(instanceIDs.size).toBe(2);
  },
);

test.each(["missing", "stale", "legacy"])(
  "captures a partial V2 turn without a trustworthy parent (%s)",
  async (storedParent) => {
    const { spans, collectorErrors } = await createCollector();
    const warning = vi.spyOn(console, "warn");
    warning.mockImplementation(() => undefined);
    onTestFinished(() => {
      warning.mockRestore();
    });
    const sessionHooks = createHookRegistry<SessionHookInputs>();
    const toolHooks = createHookRegistry<ToolHookInputs>();
    const ready = Promise.withResolvers<undefined>();
    const finished = Promise.withResolvers<undefined>();
    const sessionID =
      Schema.decodeUnknownSync(SessionIDSchema)("partial-session");
    const agent = Agent.ID.make("build");
    const model = {
      id: Model.ID.make("test-model"),
      providerID: Provider.ID.make("test-provider"),
    };
    const tokens = {
      input: 10,
      output: 5,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    const context = createPluginContext({
      sessionHook: sessionHooks.register,
      toolHook: toolHooks.register,
      getSession: ({ sessionID }) =>
        Promise.resolve({
          id: sessionID,
          projectID: "test-project",
          cost: 0,
          tokens,
          time: { created: 1, updated: 100, idle: 100 },
          location: { directory: "/test" },
        }),
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await ready.promise;
          for (let i = 0; i < 3; i++) {
            if (i === 2) {
              await sessionHooks.run("prompt", {
                sessionID,
                messageID:
                  Schema.decodeUnknownSync(MessageIDSchema)("next-user"),
                prompt: { text: "Next normal turn" },
                delivery: "steer",
              });
            }
            const assistantMessageID = Schema.decodeUnknownSync(
              MessageIDSchema,
            )(`partial-generation-${String(i)}`);
            await sessionHooks.run("context", {
              sessionID,
              agent,
              model,
              system: [{ type: "text", text: "Observed system" }],
              messages: [],
              tools: {},
              options: {},
            });
            yield {
              type: "session.step.started",
              id: `${assistantMessageID}-started`,
              created: Date.now(),
              durable: {
                aggregateID: sessionID,
                seq: i * 4 + 1,
                version: 1 as const,
              },
              data: { sessionID, assistantMessageID, agent, model },
            };
            yield {
              type: "session.step.ended",
              id: `${assistantMessageID}-ended`,
              created: Date.now(),
              durable: {
                aggregateID: sessionID,
                seq: i * 4 + 2,
                version: 1 as const,
              },
              data: {
                sessionID,
                assistantMessageID,
                finish: "stop",
                cost: 0.01,
                tokens,
              },
            };
            if (i > 0) {
              yield {
                type: "session.execution.succeeded",
                id: `partial-succeeded-${String(i)}`,
                created: Date.now(),
                durable: {
                  aggregateID: sessionID,
                  seq: i * 4 + 3,
                  version: 1 as const,
                },
                data: { sessionID },
              };
            }
          }
          finished.resolve(undefined);
        },
      }),
    });
    const oldTraceId = "1234567890abcdef1234567890abcdef";
    const turnKey = `langfuse.observability/tracing/${PLUGIN_VERSION}/${sessionID}/turn`;
    if (storedParent !== "missing") {
      await context.storage.set(
        turnKey,
        JSON.stringify({
          turn: {
            traceId: oldTraceId,
            spanId: "1234567890abcdef",
            traceFlags: 1,
          },
          ...(storedParent === "stale" ? { turnStartedAt: 50 } : {}),
        }),
      );
    }
    const cleanup = await LangfusePlugin.setup(context);
    try {
      ready.resolve(undefined);
      await finished.promise;
    } finally {
      await cleanup?.();
    }

    expect(collectorErrors).toEqual([]);
    const turns = spans.filter((span) => span.name === "opencode.turn");
    expect(turns).toHaveLength(2);
    const partial = turns.find((span) => {
      const metadata = getJsonAttribute(span, "langfuse.observation.metadata");
      return JSON.stringify(metadata).includes('"partialTrace":true');
    });
    if (!partial) {
      throw new Error("Expected a partial turn");
    }
    expect(partial.traceId).not.toBe(oldTraceId);
    const metadata = getJsonAttribute(partial, "langfuse.observation.metadata");
    expect(metadata).toMatchObject({
      partialTrace: true,
      recoveryReason: "missing_parent_context",
      recoveryTrigger: "session.step.started",
    });
    expect(
      partial.attributes.some(
        (attribute) => attribute.key === "langfuse.observation.input",
      ),
    ).toBe(false);
    const generations = spans.filter(
      (span) => span.name === "opencode.generation",
    );
    expect(generations).toHaveLength(3);
    const partialGenerations = generations.filter(
      (span) => span.traceId === partial.traceId,
    );
    expect(partialGenerations).toHaveLength(2);
    for (const generation of partialGenerations) {
      expect(generation.parentSpanId).toBe(partial.spanId);
      expect(
        getJsonAttribute(generation, "langfuse.observation.usage_details"),
      ).toMatchObject({ input: 10, output: 5, total: 15 });
      expect(
        getJsonAttribute(generation, "langfuse.observation.input"),
      ).toMatchObject({
        system: [{ type: "text", text: "Observed system" }],
      });
    }
    const userEvents = spans.filter(
      (span) => span.name === "opencode.message.user",
    );
    expect(userEvents).toHaveLength(1);
    expect(userEvents[0].traceId).not.toBe(partial.traceId);
    const recoveryWarnings = warning.mock.calls.filter(
      ([message]: unknown[]) =>
        typeof message === "string" &&
        message.includes("Starting partial trace"),
    );
    expect(recoveryWarnings).toHaveLength(1);
    expect(await context.storage.get(turnKey)).toBeUndefined();
  },
);

test("keeps a second V2 generation alive across disposal and tag reload", async () => {
  const { spans, collectorErrors } = await createCollector();
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const agent = Agent.ID.make("build");
  const model = {
    id: Model.ID.make("test-model"),
    providerID: Provider.ID.make("test-provider"),
  };
  const createProject = (name: string, tag: string) => {
    const sessionID = Schema.decodeUnknownSync(SessionIDSchema)(name);
    const assistantMessageID = Schema.decodeUnknownSync(MessageIDSchema)(
      `${name}-assistant`,
    );
    const sessionHooks = createHookRegistry<SessionHookInputs>();
    const toolHooks = createHookRegistry<ToolHookInputs>();
    const prompted = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const eventsFinished = Promise.withResolvers<undefined>();
    const context = createPluginContext({
      location: mockLocation(`/test/${name}`),
      options: { tags: [tag] },
      sessionHook: sessionHooks.register,
      toolHook: toolHooks.register,
      getSession: () =>
        Promise.resolve({
          id: sessionID,
          projectID: name,
          cost: 0,
          tokens,
          time: { created: Date.now(), updated: Date.now() },
          location: { directory: `/test/${name}` },
        }),
      subscribe: (options) => ({
        async *[Symbol.asyncIterator]() {
          const signal: unknown = options?.signal;
          if (!(signal instanceof AbortSignal)) {
            throw new Error("Expected an abort signal from plugin setup");
          }
          const isAborted = () => signal.aborted;
          // Unblock the synthetic producer even if an assertion fails.
          const release = () => {
            prompted.resolve(undefined);
            finish.resolve(undefined);
          };
          signal.addEventListener("abort", release, { once: true });
          try {
            await prompted.promise;
            if (isAborted()) {
              return;
            }
            yield {
              type: "session.step.started",
              id: `${name}-started`,
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
              data: { sessionID, assistantMessageID, agent, model },
            };
            started.resolve(undefined);
            await finish.promise;
            if (isAborted()) {
              return;
            }
            yield {
              type: "session.step.ended",
              id: `${name}-ended`,
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
              data: {
                sessionID,
                assistantMessageID,
                finish: "stop",
                cost: 0,
                tokens,
              },
            };
            yield {
              type: "session.execution.succeeded",
              id: `${name}-succeeded`,
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 3, version: 1 as const },
              data: { sessionID },
            };
          } finally {
            signal.removeEventListener("abort", release);
            eventsFinished.resolve(undefined);
          }
        },
      }),
    });
    return {
      sessionID,
      tag,
      context,
      async start() {
        await sessionHooks.run("prompt", {
          sessionID,
          messageID: Schema.decodeUnknownSync(MessageIDSchema)(`${name}-user`),
          prompt: { text: `Synthetic request for ${name}` },
          delivery: "steer",
        });
        prompted.resolve(undefined);
        await started.promise;
      },
      async complete() {
        finish.resolve(undefined);
        await eventsFinished.promise;
      },
    };
  };

  const a = createProject("reload-a", "project:a");
  const b = createProject("reload-b", "project:b");
  const replacement = createProject("reload-a-new", "project:a-new");
  const aCleanup = await LangfusePlugin.setup(a.context);
  if (!aCleanup) {
    throw new Error("Expected first plugin cleanup");
  }
  try {
    const bCleanup = await LangfusePlugin.setup(b.context);
    if (!bCleanup) {
      throw new Error("Expected second plugin cleanup");
    }
    try {
      await Promise.all([a.start(), b.start()]);
      await aCleanup();
      const bSpans = spans.filter((span) =>
        span.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === b.sessionID,
        ),
      );
      const bOperations = bSpans.filter((span) =>
        ["opencode.turn", "opencode.generation"].includes(span.name),
      );
      expect(bOperations).toEqual([]);

      const replacementCleanup = await LangfusePlugin.setup(
        replacement.context,
      );
      if (!replacementCleanup) {
        throw new Error("Expected replacement plugin cleanup");
      }
      try {
        await replacement.start();
        await b.complete();
        await replacement.complete();
      } finally {
        await replacementCleanup();
      }
    } finally {
      await bCleanup();
    }
  } finally {
    await aCleanup();
  }

  expect(collectorErrors).toEqual([]);
  const traceIDs = new Set<string>();
  for (const project of [a, b, replacement]) {
    const projectSpans = spans.filter((span) =>
      span.attributes.some(
        (attribute) =>
          attribute.key === "session.id" &&
          attribute.value.stringValue === project.sessionID,
      ),
    );
    const turns = projectSpans.filter((span) => span.name === "opencode.turn");
    const generations = projectSpans.filter(
      (span) => span.name === "opencode.generation",
    );
    expect(turns).toHaveLength(1);
    expect(generations).toHaveLength(1);
    expect(generations[0].traceId).toBe(turns[0].traceId);
    expect(generations[0].parentSpanId).toBe(turns[0].spanId);
    traceIDs.add(turns[0].traceId);
    for (const span of projectSpans) {
      expect(
        span.attributes
          .find((attribute) => attribute.key === "langfuse.trace.tags")
          ?.value.arrayValue?.values.map((value) => value.stringValue),
      ).toEqual([project.tag]);
    }
    if (project !== a) {
      expect(
        getJsonAttribute(generations[0], "langfuse.observation.usage_details"),
      ).toMatchObject({ input: 10, output: 5 });
    }
  }
  expect(traceIDs.size).toBe(3);
  expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
});

test("exports correctly across 50 V2 setup and disposal cycles", async () => {
  const { spans, collectorErrors } = await createCollector();
  const tokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const tag = `project:cycle-${String(cycle % 2)}`;
    const sessionID = Schema.decodeUnknownSync(SessionIDSchema)(
      `reload-cycle-${String(cycle)}`,
    );
    const messageID = Schema.decodeUnknownSync(MessageIDSchema)(
      `reload-cycle-user-${String(cycle)}`,
    );
    const sessionHooks = createHookRegistry<SessionHookInputs>();
    const toolHooks = createHookRegistry<ToolHookInputs>();
    const context = createPluginContext({
      location: mockLocation("/test/reload"),
      options: { tags: [tag] },
      sessionHook: sessionHooks.register,
      toolHook: toolHooks.register,
      getSession: () =>
        Promise.resolve({
          id: sessionID,
          projectID: "reload-test",
          cost: 0,
          tokens,
          time: { created: Date.now(), updated: Date.now() },
          location: { directory: "/test/reload" },
        }),
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield* [];
        },
      }),
    });
    const cleanup = await LangfusePlugin.setup(context);
    if (!cleanup) {
      throw new Error("Expected plugin cleanup");
    }
    const prompt = {
      sessionID,
      messageID,
      prompt: { text: "Synthetic reload test" },
      delivery: "steer" as const,
    };
    try {
      await sessionHooks.run("prompt", prompt);
    } finally {
      await cleanup();
    }
    await expect(sessionHooks.run("prompt", prompt)).rejects.toThrow(
      "Expected hook prompt",
    );

    const turns = spans.filter(
      (span) =>
        span.name === "opencode.turn" &&
        span.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === sessionID,
        ),
    );
    expect(turns).toHaveLength(1);
    expect(
      turns[0].attributes
        .find((attribute) => attribute.key === "langfuse.trace.tags")
        ?.value.arrayValue?.values.map((value) => value.stringValue),
    ).toEqual([tag]);
  }

  expect(collectorErrors).toEqual([]);
  const turns = spans.filter((span) => span.name === "opencode.turn");
  expect(turns).toHaveLength(50);
  expect(new Set(turns.map((span) => span.traceId)).size).toBe(50);
  const instanceIDs = turns.map(
    (span) =>
      span.attributes.find(
        (attribute) =>
          attribute.key === "langfuse.observation.metadata.pluginInstanceId",
      )?.value.stringValue,
  );
  expect(instanceIDs).not.toContain(undefined);
  expect(new Set(instanceIDs).size).toBe(50);
  expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
}, 15_000);

test("restores durable parents for in-flight tools, later tools, and generation continuations after replacement", async () => {
  const { spans, collectorErrors } = await createCollector();
  const sessionHooks = createHookRegistry<SessionHookInputs>();
  const toolHooks = createHookRegistry<ToolHookInputs>();
  const admitted = Promise.withResolvers<undefined>();
  const firstEventsFinished = Promise.withResolvers<undefined>();
  const continueExecution = Promise.withResolvers<undefined>();
  const secondEventsFinished = Promise.withResolvers<undefined>();
  const sessionID =
    Schema.decodeUnknownSync(SessionIDSchema)("durable-session");
  const messageID =
    Schema.decodeUnknownSync(MessageIDSchema)("durable-generation");
  const followupID =
    Schema.decodeUnknownSync(MessageIDSchema)("durable-followup");
  const model = {
    id: Model.ID.make("test-model"),
    providerID: Provider.ID.make("test-provider"),
  };
  const agent = Agent.ID.make("build");
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  let instance = 0;
  const context = createPluginContext({
    sessionHook: sessionHooks.register,
    toolHook: toolHooks.register,
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        const first = instance++ === 0;
        await (first ? admitted.promise : continueExecution.promise);
        const assistantMessageID = first ? messageID : followupID;
        yield {
          type: "session.step.started",
          id: `start-${assistantMessageID}`,
          created: Date.now(),
          durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
          data: { sessionID, assistantMessageID, agent, model },
        };
        yield {
          type: "session.step.ended",
          id: `end-${assistantMessageID}`,
          created: Date.now(),
          durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
          data: {
            sessionID,
            assistantMessageID,
            finish: "tool-calls",
            cost: 0,
            tokens,
          },
        };
        if (!first) {
          yield {
            type: "session.deleted",
            id: "deleted",
            created: Date.now(),
            durable: { aggregateID: sessionID, seq: 3, version: 2 as const },
            data: { sessionID },
          };
        }
        (first ? firstEventsFinished : secondEventsFinished).resolve(undefined);
      },
    }),
  });
  const firstCleanup = await LangfusePlugin.setup(context);
  const previousVersionKey = `langfuse.observability/tracing/previous-version/${sessionID}/turn`;
  const otherPluginKey = `other-plugin/tracing/${PLUGIN_VERSION}/${sessionID}/turn`;
  await context.storage.set(otherPluginKey, "other-plugin-context");
  await context.storage.set(previousVersionKey, "previous-version-context");
  await sessionHooks.run("prompt", {
    sessionID,
    messageID: Schema.decodeUnknownSync(MessageIDSchema)("durable-user"),
    prompt: { text: "Run tools" },
    delivery: "steer",
  });
  admitted.resolve(undefined);
  await firstEventsFinished.promise;
  const call = {
    id: CallID.make("durable-in-flight"),
    messageID,
    sessionID,
    agent,
    tool: "shell",
    input: { command: "pwd" },
  };
  await toolHooks.run("execute.before", call);
  await firstCleanup?.();

  expect(
    typeof (await context.storage.get(
      `langfuse.observability/tracing/${PLUGIN_VERSION}/${sessionID}/generation/${messageID}`,
    )),
  ).toBe("string");
  // The replacement has fresh parent maps, so restoration must use storage.
  const secondCleanup = await LangfusePlugin.setup(context);
  await toolHooks.run("execute.after", {
    ...call,
    status: "completed",
    result: { content: "/project" },
  });
  const later = { ...call, id: CallID.make("durable-later") };
  await toolHooks.run("execute.before", later);
  await toolHooks.run("execute.after", {
    ...later,
    status: "error",
    error: new ToolError({ message: "failed" }),
  });
  continueExecution.resolve(undefined);
  await secondEventsFinished.promise;
  await secondCleanup?.();

  expect(collectorErrors).toEqual([]);
  const generations = spans.filter(
    (span) => span.name === "opencode.generation",
  );
  expect(generations).toHaveLength(2);
  const turn = spans.find((span) => span.name === "opencode.turn");
  expect(turn).toBeDefined();
  for (const generation of generations) {
    expect(generation.parentSpanId).toBe(turn?.spanId);
    expect(generation.traceId).toBe(turn?.traceId);
  }
  const completedTools = spans.filter(
    (span) =>
      span.name === "shell" &&
      span.attributes.some(
        (attribute) => attribute.key === "langfuse.observation.output",
      ),
  );
  expect(completedTools).toHaveLength(2);
  for (const tool of completedTools) {
    expect(tool.traceId).toBe(generations[0].traceId);
    expect(tool.parentSpanId).toBe(generations[0].spanId);
  }
  expect(
    await context.storage.scan({
      prefix: `langfuse.observability/tracing/${PLUGIN_VERSION}/${sessionID}/`,
    }),
  ).toEqual({ entries: [] });
  expect(await context.storage.get(previousVersionKey)).toBe(
    "previous-version-context",
  );
  expect(await context.storage.get(otherPluginKey)).toBe(
    "other-plugin-context",
  );
});

test.each([
  "invalid-json",
  JSON.stringify({
    generation: { traceId: "invalid", spanId: "invalid", traceFlags: 1 },
  }),
  { generation: "legacy-unencoded-context" },
])("ignores malformed stored parent contexts: %j", async (stored) => {
  const { spans, collectorErrors } = await createCollector();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => {
    warning.mockRestore();
  });
  const sessionHooks = createHookRegistry<SessionHookInputs>();
  const toolHooks = createHookRegistry<ToolHookInputs>();
  const context = createPluginContext({
    sessionHook: sessionHooks.register,
    toolHook: toolHooks.register,
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield* [];
      },
    }),
  });
  const sessionID = Schema.decodeUnknownSync(SessionIDSchema)(
    "invalid-context-session",
  );
  const messageID = Schema.decodeUnknownSync(MessageIDSchema)(
    "invalid-context-message",
  );
  await context.storage.set(
    `langfuse.observability/tracing/${PLUGIN_VERSION}/${sessionID}/generation/${messageID}`,
    stored,
  );
  const cleanup = await LangfusePlugin.setup(context);
  const call = {
    id: CallID.make("invalid-context-call"),
    sessionID,
    messageID,
    agent: Agent.ID.make("build"),
    tool: "shell",
    input: { command: "pwd" },
  };
  await toolHooks.run("execute.before", call);
  await toolHooks.run("execute.after", {
    ...call,
    status: "completed",
    result: { content: "/project" },
  });
  await cleanup?.();
  expect(warning).toHaveBeenCalled();
  expect(collectorErrors).toEqual([]);
  const tools = spans.filter((span) => span.name === "shell");
  expect(tools).toHaveLength(1);
  const partialTurn = spans.find((span) => span.name === "opencode.turn");
  expect(partialTurn).toBeDefined();
  expect(tools[0].parentSpanId).toBe(partialTurn?.spanId);
  const generations = spans.filter(
    (span) => span.name === "opencode.generation",
  );
  expect(generations).toHaveLength(0);
  expect(
    getJsonAttribute(tools[0], "langfuse.observation.output"),
  ).toMatchObject({ content: "/project" });
});

test("keeps V2 tool calls and observations with their calling generations despite late and duplicate hooks", async () => {
  const { spans, collectorErrors } = await createCollector();
  const sessionHooks = createHookRegistry<SessionHookInputs>();
  const toolHooks = createHookRegistry<ToolHookInputs>();
  const eventsFinished = Promise.withResolvers<undefined>();

  const sessionID =
    Schema.decodeUnknownSync(SessionIDSchema)("v2-parallel-tools");
  const assistantMessageID =
    Schema.decodeUnknownSync(MessageIDSchema)("v2-tool-generation");
  const followupMessageID =
    Schema.decodeUnknownSync(MessageIDSchema)("v2-followup");
  const followupCallID = CallID.make("v2-followup-call");
  const agent = Agent.ID.make("build");
  const model = {
    id: Model.ID.make("test-model"),
    providerID: Provider.ID.make("test-provider"),
  };
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const calls = [
    {
      id: CallID.make("v2-call-first"),
      path: "first.txt",
      content: "First\nresponse",
      status: "completed" as const,
    },
    {
      id: CallID.make("v2-call-second"),
      path: "second.txt",
      content: "Second\n\nresponse",
      status: "completed" as const,
    },
    {
      id: CallID.make("v2-call-missing"),
      path: "missing.txt",
      content: "ENOENT: missing.txt",
      status: "error" as const,
    },
  ];
  const results = calls.map((call) => ({
    role: "tool",
    name: "read",
    tool_call_id: call.id,
    content: call.content,
  }));
  const messages = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: "Read three files" }],
    },
    {
      role: "assistant" as const,
      content: [
        { type: "reasoning" as const, text: "Need the files" },
        { type: "text" as const, text: "Reading first. " },
        { type: "text" as const, text: "Reading the rest." },
        ...calls.map((call) => ({
          type: "tool-call" as const,
          id: call.id,
          name: "read",
          input: { path: call.path },
          providerExecuted: false,
        })),
      ],
    },
    ...calls.map((call) => ({
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          id: call.id,
          name: "read",
          result: {
            type: (
              {
                completed: "text",
                error: "error",
              } as const satisfies Record<
                (typeof calls)[number]["status"],
                "text" | "error"
              >
            )[call.status],
            value: call.content,
          },
        },
      ],
    })),
  ] satisfies SessionHookInputs["context"]["messages"];
  const exportedMessages = [
    messages[0],
    {
      role: "assistant",
      content: [
        ...messages[1].content.slice(0, 3),
        ...calls.map((call) => ({
          type: "tool-call",
          toolCallId: call.id,
          toolName: "read",
          input: { path: call.path },
          providerExecuted: false,
        })),
      ],
    },
    ...calls.map((call) => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: call.id,
          toolName: "read",
          output: {
            type: call.status === "error" ? "error-text" : "text",
            value: call.content,
          },
          ...(call.status === "error" ? { isError: true } : {}),
        },
      ],
    })),
  ];
  const contextInput = createPluginContext({
    sessionHook: sessionHooks.register,
    toolHook: toolHooks.register,
    options: { tags: ["app:tags-test"] },
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        try {
          await sessionHooks.run("prompt", {
            sessionID,
            messageID: Schema.decodeUnknownSync(MessageIDSchema)("v2-user"),
            prompt: { text: "Read three files" },
            delivery: "steer",
          });
          yield {
            id: "v2-tools-started",
            durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
            type: "session.step.started",
            created: Date.now(),
            data: { sessionID, assistantMessageID, agent, model },
          };
          yield {
            id: "v2-reasoning-ended",
            durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
            type: "session.reasoning.ended",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID,
              ordinal: 0,
              text: "Need the files",
            },
          };
          for (const text of ["Reading first. ", "Reading the rest."]) {
            yield {
              id: `v2-text-ended-${text}`,
              durable: {
                aggregateID: sessionID,
                seq: 3,
                version: 1 as const,
              },
              type: "session.text.ended",
              created: Date.now(),
              data: {
                sessionID,
                assistantMessageID,
                ordinal: text === "Reading first. " ? 1 : 2,
                text,
              },
            };
          }
          for (const call of calls) {
            yield {
              id: `v2-input-started-${call.id}`,
              durable: {
                aggregateID: sessionID,
                seq: 4,
                version: 1 as const,
              },
              type: "session.tool.input.started",
              created: Date.now(),
              data: {
                sessionID,
                assistantMessageID,
                id: call.id,
                name: "read",
              },
            };
            yield {
              id: `v2-called-${call.id}`,
              durable: {
                aggregateID: sessionID,
                seq: 5,
                version: 1 as const,
              },
              type: "session.tool.called",
              created: Date.now(),
              data: {
                sessionID,
                assistantMessageID,
                id: call.id,
                input: { path: call.path },
                executed: false,
              },
            };
            if (call.status === "error") {
              continue;
            }
            await toolHooks.run("execute.before", {
              sessionID,
              messageID: assistantMessageID,
              agent,
              tool: "read",
              id: call.id,
              input: { path: call.path },
            });
          }
          // Same names and reversed completions must still match by call ID.
          for (const call of [...calls].reverse()) {
            if (call.status === "error") {
              continue;
            }
            const input = {
              sessionID,
              messageID: assistantMessageID,
              agent,
              tool: "read",
              id: call.id,
              input: { path: call.path },
            };
            const result = {
              ...input,
              status: "completed",
              result: {
                content:
                  call.id === "v2-call-second"
                    ? [
                        { type: "text", text: "Second" },
                        { type: "text", text: "response" },
                      ]
                    : call.content,
              },
            } satisfies Parameters<ToolHook>[0];
            await toolHooks.run("execute.after", result);
            await toolHooks.run("execute.after", result);
          }
          yield {
            id: "v2-tools-ended",
            durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
            type: "session.step.ended",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID,
              finish: "tool-calls",
              cost: 0,
              tokens,
            },
          };
          await sessionHooks.run("context", {
            sessionID,
            agent,
            model,
            system: [],
            messages,
            options: {},
            tools: {},
          });
          yield {
            id: "v2-followup-started",
            durable: { aggregateID: sessionID, seq: 3, version: 1 as const },
            type: "session.step.started",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID: followupMessageID,
              agent,
              model,
            },
          };
          // A late first-generation hook must not attach to the active followup.
          for (const call of calls.filter((call) => call.status === "error")) {
            const input = {
              sessionID,
              messageID: assistantMessageID,
              agent,
              tool: "read",
              id: call.id,
              input: { path: call.path },
            };
            await toolHooks.run("execute.before", input);
            await toolHooks.run("execute.before", input);
            const result = {
              ...input,
              status: "error" as const,
              error: new ToolError({ message: call.content }),
            };
            await toolHooks.run("execute.after", result);
            await toolHooks.run("execute.after", result);
            yield {
              id: `v2-late-called-${call.id}`,
              durable: {
                aggregateID: sessionID,
                seq: 6,
                version: 1 as const,
              },
              type: "session.tool.called",
              created: Date.now(),
              data: {
                sessionID,
                assistantMessageID,
                id: call.id,
                input: { path: call.path },
                executed: false,
              },
            };
          }
          yield {
            id: "v2-followup-input-started",
            durable: { aggregateID: sessionID, seq: 7, version: 1 as const },
            type: "session.tool.input.started",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID: followupMessageID,
              id: followupCallID,
              name: "bash",
            },
          };
          for (let repeat = 0; repeat < 2; repeat++) {
            yield {
              id: "v2-followup-called",
              durable: {
                aggregateID: sessionID,
                seq: 8,
                version: 1 as const,
              },
              type: "session.tool.called",
              created: Date.now(),
              data: {
                sessionID,
                assistantMessageID: followupMessageID,
                id: followupCallID,
                input: { command: "pwd" },
                executed: false,
              },
            };
          }
          yield {
            id: "v2-followup-ended",
            durable: { aggregateID: sessionID, seq: 4, version: 1 as const },
            type: "session.step.ended",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID: followupMessageID,
              finish: "tool-calls",
              cost: 0,
              tokens,
            },
          };
          const followupToolInput = {
            sessionID,
            messageID: followupMessageID,
            agent,
            tool: "bash",
            id: followupCallID,
            input: { command: "pwd" },
          };
          await toolHooks.run("execute.before", followupToolInput);
          await toolHooks.run("execute.before", followupToolInput);
          const followupToolResult = {
            ...followupToolInput,
            status: "completed" as const,
            result: { content: "/project" },
          };
          await toolHooks.run("execute.after", followupToolResult);
          await toolHooks.run("execute.after", followupToolResult);
          yield {
            id: "v2-execution-succeeded",
            durable: { aggregateID: sessionID, seq: 5, version: 1 as const },
            type: "session.execution.succeeded",
            created: Date.now(),
            data: { sessionID },
          };
        } finally {
          eventsFinished.resolve(undefined);
        }
      },
    }),
  });
  // This mock host does not prove compatibility with a running OpenCode server.
  const cleanup = await LangfusePlugin.setup(contextInput);
  if (!cleanup) {
    throw new Error("Expected plugin cleanup");
  }
  onTestFinished(cleanup);
  await eventsFinished.promise;

  expect(collectorErrors).toEqual([]);
  const tools = spans.filter((span) => span.name === "read");
  expect(
    spans.some((span) => {
      const values = span.attributes.find(
        (attribute) => attribute.key === "langfuse.trace.tags",
      )?.value.arrayValue?.values;
      return values?.length === 1 && values[0].stringValue === "app:tags-test";
    }),
  ).toBe(true);
  expect(tools).toHaveLength(calls.length);
  const generations = spans.filter(
    (span) => span.name === "opencode.generation",
  );
  expect(generations).toHaveLength(2);
  const generation = generations.find((span) => {
    const metadata = getJsonAttribute(span, "langfuse.observation.metadata");
    return (
      typeof metadata === "object" &&
      metadata !== null &&
      "messageID" in metadata &&
      metadata.messageID === assistantMessageID
    );
  });
  const followup = generations.find((span) => span !== generation);
  if (!generation || !followup) {
    throw new Error("Expected both generations");
  }
  expect(getJsonAttribute(generation, "langfuse.observation.output")).toEqual([
    exportedMessages[1],
  ]);
  expect(
    getJsonAttribute(followup, "langfuse.observation.metadata"),
  ).toMatchObject({ messageID: followupMessageID });
  expect(getJsonAttribute(followup, "langfuse.observation.output")).toEqual([
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: followupCallID,
          toolName: "bash",
          input: { command: "pwd" },
          providerExecuted: false,
        },
      ],
    },
  ]);
  const followupTools = spans.filter((span) => span.name === "bash");
  expect(followupTools).toHaveLength(1);
  expect(followupTools[0].parentSpanId).toBe(followup.spanId);
  expect(
    getJsonAttribute(followupTools[0], "langfuse.observation.output"),
  ).toEqual({
    role: "tool",
    name: "bash",
    tool_call_id: followupCallID,
    content: "/project",
  });
  for (const [index, call] of calls.entries()) {
    const tool = tools.find((span) => {
      const output = getJsonAttribute(span, "langfuse.observation.output");
      return (
        typeof output === "object" &&
        output !== null &&
        "tool_call_id" in output &&
        output.tool_call_id === call.id
      );
    });
    if (!tool) {
      throw new Error(`Expected response for ${call.id}`);
    }
    expect(getJsonAttribute(tool, "langfuse.observation.output")).toEqual(
      results[index],
    );
    expect(tool.parentSpanId).toBe(generation.spanId);
    expect(getJsonAttribute(tool, "langfuse.observation.metadata")).toEqual({
      callID: call.id,
      tool: "read",
    });
    if (call.status === "error") {
      expect(tool.status).toEqual({ code: 2, message: call.content });
    }
  }
  expect(getJsonAttribute(followup, "langfuse.observation.input")).toEqual({
    system: [],
    messages: exportedMessages,
    tools: [],
  });
});

test.each([
  "missing-after",
  "hook-first",
  "event-first",
  "success-only",
  "interrupted",
  "missing-terminal",
  "provider-only",
  "concurrent-after",
  "wrong-identity",
  "failed-step-usage",
  "failed-step-no-usage",
  "failed-step-zero-cost",
  "interrupted-hook-metadata",
  "interrupted-event-metadata",
  "interrupted-metadata-false",
])(
  "finalizes an observed V2 tool from hooks or terminal events (%s)",
  async (scenario) => {
    const { spans, collectorErrors } = await createCollector();
    const sessionHooks = createHookRegistry<SessionHookInputs>();
    const toolHooks = createHookRegistry<ToolHookInputs>();
    const finished = Promise.withResolvers<undefined>();
    const sessionID = Schema.decodeUnknownSync(SessionIDSchema)(
      "terminal-tool-session",
    );
    const assistantMessageID = Schema.decodeUnknownSync(MessageIDSchema)(
      "terminal-tool-generation",
    );
    const callID = CallID.make("terminal-tool-call");
    const agent = Agent.ID.make("build");
    const model = {
      id: Model.ID.make("test-model"),
      providerID: Provider.ID.make("test-provider"),
    };
    const tokens = {
      input: 10,
      output: 5,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    const success = scenario === "success-only" || scenario === "provider-only";
    const missingTerminal = scenario === "missing-terminal";
    const failedStep = scenario.startsWith("failed-step-");
    const hookInterrupted = scenario === "interrupted-hook-metadata";
    const eventInterrupted = scenario === "interrupted-event-metadata";
    const notInterrupted = scenario === "interrupted-metadata-false";
    const stepError = { type: "aborted", message: "Step interrupted" };
    const tool = success ? "read" : "missing-tool";
    const output =
      scenario === "interrupted"
        ? "Tool interrupted"
        : success
          ? "Observed result"
          : "No tool named missing-tool";
    const call = {
      sessionID,
      messageID: assistantMessageID,
      agent,
      tool,
      id: callID,
      input: { path: "example.txt" },
    };
    const after = {
      ...call,
      status: "error" as const,
      error: new ToolError({
        message: output,
        ...(hookInterrupted || notInterrupted
          ? { metadata: { interrupted: hookInterrupted } }
          : {}),
      }),
    };
    let completed = 0;
    let turnCompleted = 0;
    const context = createPluginContext({
      sessionHook: sessionHooks.register,
      toolHook: toolHooks.register,
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          try {
            await sessionHooks.run("prompt", {
              sessionID,
              messageID:
                Schema.decodeUnknownSync(MessageIDSchema)("terminal-tool-user"),
              prompt: { text: "Synthetic tool request" },
              delivery: "steer",
            });
            yield {
              type: "session.step.started",
              id: "terminal-step-started",
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
              data: { sessionID, assistantMessageID, agent, model },
            };
            if (failedStep) {
              yield {
                type: "session.reasoning.ended",
                id: "terminal-reasoning-ended",
                created: Date.now(),
                durable: {
                  aggregateID: sessionID,
                  seq: 2,
                  version: 1 as const,
                },
                data: {
                  sessionID,
                  assistantMessageID,
                  ordinal: 0,
                  text: "Observed reasoning",
                },
              };
            }
            yield {
              type: "session.tool.input.started",
              id: "terminal-input-started",
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
              data: {
                sessionID,
                assistantMessageID,
                id: callID,
                name: tool,
              },
            };
            yield {
              type: "session.tool.called",
              id: "terminal-called",
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 3, version: 1 as const },
              data: {
                sessionID,
                assistantMessageID,
                id: callID,
                input: call.input,
                executed: scenario === "provider-only",
              },
            };
            if (scenario !== "provider-only") {
              await toolHooks.run("execute.before", call);
            }
            if (
              scenario === "hook-first" ||
              hookInterrupted ||
              notInterrupted
            ) {
              await toolHooks.run("execute.after", after);
            }
            const pendingAfter =
              scenario === "concurrent-after"
                ? toolHooks.run("execute.after", after)
                : undefined;
            completed = Date.now();
            for (let repeat = 0; repeat < (missingTerminal ? 0 : 2); repeat++) {
              const envelope = {
                id: "terminal-result",
                created: completed,
                durable: {
                  aggregateID: sessionID,
                  seq: 4,
                  version: 2 as const,
                },
              };
              const data = {
                sessionID,
                assistantMessageID,
                id: callID,
                executed: scenario === "provider-only",
              };
              if (scenario === "wrong-identity") {
                yield {
                  ...envelope,
                  type: "session.tool.failed",
                  data: {
                    ...data,
                    assistantMessageID:
                      Schema.decodeUnknownSync(MessageIDSchema)(
                        "foreign-generation",
                      ),
                    error: {
                      type: "tool.execution",
                      message: "Wrong message",
                    },
                  },
                };
                yield {
                  ...envelope,
                  type: "session.tool.failed",
                  data: {
                    ...data,
                    sessionID:
                      Schema.decodeUnknownSync(SessionIDSchema)(
                        "foreign-session",
                      ),
                    error: {
                      type: "tool.execution",
                      message: "Wrong session",
                    },
                  },
                };
              }
              if (success) {
                yield {
                  ...envelope,
                  type: "session.tool.success",
                  data: { ...data, content: [{ type: "text", text: output }] },
                };
              } else {
                yield {
                  ...envelope,
                  type: "session.tool.failed",
                  data: {
                    ...data,
                    error: {
                      type:
                        scenario === "interrupted"
                          ? "aborted"
                          : "tool.execution",
                      message: output,
                    },
                    ...(eventInterrupted || hookInterrupted || notInterrupted
                      ? { metadata: { interrupted: !notInterrupted } }
                      : {}),
                  },
                };
              }
            }
            if (eventInterrupted) {
              await toolHooks.run("execute.after", after);
            }
            await pendingAfter;
            if (failedStep) {
              const event = {
                type: "session.step.failed" as const,
                id: "terminal-step-failed",
                created: Date.now(),
                durable: {
                  aggregateID: sessionID,
                  seq: 5,
                  version: 1 as const,
                },
                data: {
                  sessionID,
                  assistantMessageID,
                  error: stepError,
                  rawFinish: "tool_calls",
                  ...(scenario === "failed-step-no-usage"
                    ? {}
                    : {
                        tokens,
                        cost: scenario === "failed-step-zero-cost" ? 0 : 0.006,
                      }),
                },
              };
              yield event;
              yield event;
              turnCompleted = Date.now();
              yield {
                type: "session.execution.interrupted",
                id: "terminal-execution-interrupted",
                created: turnCompleted,
                durable: {
                  aggregateID: sessionID,
                  seq: 6,
                  version: 1 as const,
                },
                data: { sessionID, reason: "user" },
              };
            } else {
              yield {
                type: "session.step.ended",
                id: "terminal-step-ended",
                created: Date.now(),
                durable: {
                  aggregateID: sessionID,
                  seq: 5,
                  version: 1 as const,
                },
                data: {
                  sessionID,
                  assistantMessageID,
                  finish: "tool-calls",
                  cost: 0,
                  tokens,
                },
              };
              yield {
                type: "session.execution.succeeded",
                id: "terminal-execution-ended",
                created: Date.now(),
                durable: {
                  aggregateID: sessionID,
                  seq: 6,
                  version: 1 as const,
                },
                data: { sessionID },
              };
            }
            if (scenario === "event-first") {
              await toolHooks.run("execute.before", call);
              await toolHooks.run("execute.after", after);
            }
          } finally {
            finished.resolve(undefined);
          }
        },
      }),
    });
    const cleanup = await LangfusePlugin.setup(context);
    try {
      await finished.promise;
    } finally {
      await cleanup?.();
    }
    expect(collectorErrors).toEqual([]);
    const tools = spans.filter((span) => span.name === tool);
    expect(tools).toHaveLength(1);
    if (missingTerminal) {
      expect(
        tools[0].attributes.some(
          (attribute) => attribute.key === "langfuse.observation.output",
        ),
      ).toBe(false);
      expect(
        getJsonAttribute(tools[0], "langfuse.observation.metadata"),
      ).toMatchObject({
        completionStatus: "unknown",
        completionReason: "missing_terminal_event",
        durationIncomplete: true,
      });
    } else {
      expect(getJsonAttribute(tools[0], "langfuse.observation.output")).toEqual(
        {
          role: "tool",
          name: tool,
          tool_call_id: callID,
          content: output,
        },
      );
      if (!success) {
        expect(tools[0].status).toEqual({ code: 2, message: output });
      }
      if (
        scenario !== "hook-first" &&
        scenario !== "concurrent-after" &&
        !hookInterrupted &&
        !notInterrupted
      ) {
        const expectedEnd = String(BigInt(completed) * 1000000n);
        expect(tools[0].endTimeUnixNano).toBe(expectedEnd);
      }
    }
    if (scenario === "interrupted" || hookInterrupted || eventInterrupted) {
      expect(
        getJsonAttribute(tools[0], "langfuse.observation.metadata"),
      ).toMatchObject({ completionStatus: "interrupted" });
    }
    if (notInterrupted) {
      expect(
        getJsonAttribute(tools[0], "langfuse.observation.metadata"),
      ).not.toHaveProperty("completionStatus");
    }
    const turns = spans.filter((span) => span.name === "opencode.turn");
    expect(turns).toHaveLength(1);
    const generations = spans.filter(
      (span) => span.name === "opencode.generation",
    );
    expect(generations).toHaveLength(1);
    expect(tools[0].parentSpanId).toBe(generations[0].spanId);
    expect(tools[0].traceId).toBe(turns[0].traceId);
    if (failedStep) {
      expect(turns[0].attributes).toEqual(
        expect.arrayContaining([
          {
            key: "langfuse.observation.metadata.completionStatus",
            value: { stringValue: "interrupted" },
          },
          {
            key: "langfuse.observation.metadata.completionReason",
            value: { stringValue: "user" },
          },
        ]),
      );
      expect(turns[0].status?.code).not.toBe(2);
      expect(turns[0].endTimeUnixNano).toBe(
        String(BigInt(turnCompleted) * 1000000n),
      );
      expect(generations[0].status).toEqual({
        code: 2,
        message: stepError.message,
      });
      expect(
        getJsonAttribute(generations[0], "langfuse.observation.metadata"),
      ).toMatchObject({
        messageID: assistantMessageID,
        parentID: "terminal-tool-user",
        rawFinish: "tool_calls",
      });
      expect(
        getJsonAttribute(generations[0], "langfuse.observation.output"),
      ).toEqual({
        error: stepError,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "Observed reasoning" },
              {
                type: "tool-call",
                toolCallId: callID,
                toolName: tool,
                input: call.input,
                providerExecuted: false,
              },
            ],
          },
        ],
      });
      const keys = generations[0].attributes.map((attribute) => attribute.key);
      if (scenario === "failed-step-no-usage") {
        expect(keys).not.toContain("langfuse.observation.usage_details");
      } else {
        expect(
          getJsonAttribute(
            generations[0],
            "langfuse.observation.usage_details",
          ),
        ).toEqual({
          input: 10,
          output: 5,
          reasoning: 0,
          cache_read: 0,
          cache_write: 0,
          total: 15,
        });
      }
      if (scenario === "failed-step-usage") {
        expect(
          getJsonAttribute(generations[0], "langfuse.observation.cost_details"),
        ).toEqual({ total: 0.006 });
      } else {
        expect(keys).not.toContain("langfuse.observation.cost_details");
      }
    }
  },
);

test("omits V2 cost_details when OpenCode reports zero cost", async () => {
  const { spans, collectorErrors } = await createCollector();
  const sessionID = Schema.decodeUnknownSync(SessionIDSchema)("v2-zero-cost");
  const assistantMessageID = Schema.decodeUnknownSync(MessageIDSchema)(
    "v2-zero-cost-assistant",
  );
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 2,
    cache: { read: 3, write: 1 },
  };
  const eventsFinished = Promise.withResolvers<undefined>();
  const registration = { dispose: () => Promise.resolve() };
  const sessionHooks = createHookRegistry<SessionHookInputs>();
  const context = createPluginContext({
    sessionHook: sessionHooks.register,
    toolHook: () => Promise.resolve(registration),
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        try {
          await sessionHooks.run("prompt", {
            sessionID,
            messageID:
              Schema.decodeUnknownSync(MessageIDSchema)("v2-zero-cost-user"),
            prompt: {
              text: "Use a custom provider without OpenCode cost config",
            },
            delivery: "steer",
          });
          yield {
            id: "v2-zero-cost-started",
            durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
            type: "session.step.started",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID,
              agent: Agent.ID.make("build"),
              model: {
                id: Model.ID.make("custom-model"),
                providerID: Provider.ID.make("custom-provider"),
              },
            },
          };
          yield {
            id: "v2-zero-cost-ended",
            durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
            type: "session.step.ended",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID,
              finish: "stop",
              cost: 0,
              tokens,
            },
          };
          yield {
            id: "v2-zero-cost-succeeded",
            durable: { aggregateID: sessionID, seq: 3, version: 1 as const },
            type: "session.execution.succeeded",
            created: Date.now(),
            data: { sessionID },
          };
        } finally {
          eventsFinished.resolve(undefined);
        }
      },
    }),
  });

  const cleanup = await LangfusePlugin.setup(context);
  if (!cleanup) {
    throw new Error("Expected plugin cleanup");
  }
  onTestFinished(cleanup);
  await eventsFinished.promise;

  expect(collectorErrors).toEqual([]);
  const generations = spans.filter(
    (span) => span.name === "opencode.generation",
  );
  expect(generations).toHaveLength(1);
  expect(
    getJsonAttribute(generations[0], "langfuse.observation.usage_details"),
  ).toEqual({
    input: 10,
    output: 5,
    reasoning: 2,
    cache_read: 3,
    cache_write: 1,
    total: 17,
  });
  expect(
    generations[0].attributes.map((attribute) => attribute.key),
  ).not.toContain("langfuse.observation.cost_details");
  expect(
    spans.some((span) =>
      span.attributes.some(
        (attribute) => attribute.key === "langfuse.trace.tags",
      ),
    ),
  ).toBe(false);
});

test("links V2 child sessions prompted before their creation event to the parent trace", async () => {
  const { spans, collectorErrors } = await createCollector();
  const sessionHooks = createHookRegistry<SessionHookInputs>();
  const toolHooks = createHookRegistry<ToolHookInputs>();
  const parentPrompted = Promise.withResolvers<undefined>();
  const parentStepStarted = Promise.withResolvers<undefined>();
  const childPrompted = Promise.withResolvers<undefined>();
  const eventsFinished = Promise.withResolvers<undefined>();
  const parentSessionID =
    Schema.decodeUnknownSync(SessionIDSchema)("v2-parent-session");
  const childSessionID =
    Schema.decodeUnknownSync(SessionIDSchema)("v2-child-session");
  const parentAssistantMessageID = Schema.decodeUnknownSync(MessageIDSchema)(
    "v2-parent-assistant",
  );
  const childAssistantMessageID =
    Schema.decodeUnknownSync(MessageIDSchema)("v2-child-assistant");
  const agent = Agent.ID.make("build");
  const model = {
    id: Model.ID.make("test-model"),
    providerID: Provider.ID.make("test-provider"),
  };
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const context = createPluginContext({
    sessionHook: sessionHooks.register,
    toolHook: toolHooks.register,
    getSession: ({ sessionID }) =>
      Promise.resolve({
        id: sessionID,
        ...(sessionID === childSessionID ? { parentID: parentSessionID } : {}),
        projectID: "test-project",
        cost: 0,
        tokens,
        time: { created: Date.now(), updated: Date.now() },
        location: { directory: "/test" },
      }),
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        await parentPrompted.promise;
        yield {
          type: "session.step.started",
          id: "v2-parent-step-started",
          created: Date.now(),
          durable: {
            aggregateID: parentSessionID,
            seq: 1,
            version: 1 as const,
          },
          data: {
            sessionID: parentSessionID,
            assistantMessageID: parentAssistantMessageID,
            agent,
            model,
          },
        };
        parentStepStarted.resolve(undefined);
        // OpenCode prompts a child session before its creation event is delivered.
        await childPrompted.promise;
        yield {
          type: "session.created",
          id: "v2-child-created",
          created: Date.now(),
          durable: { aggregateID: childSessionID, seq: 1, version: 1 as const },
          data: {
            sessionID: childSessionID,
            projectID: "test-project",
            location: { directory: "/test" },
            parentID: parentSessionID,
            slug: "child",
            version: "2.0.4",
          },
        };
        for (const [sessionID, assistantMessageID] of [
          [childSessionID, childAssistantMessageID],
          [parentSessionID, parentAssistantMessageID],
        ] as const) {
          if (sessionID === childSessionID) {
            yield {
              type: "session.step.started",
              id: `${assistantMessageID}-started`,
              created: Date.now(),
              durable: { aggregateID: sessionID, seq: 2, version: 1 as const },
              data: { sessionID, assistantMessageID, agent, model },
            };
          }
          yield {
            type: "session.step.ended",
            id: `${assistantMessageID}-ended`,
            created: Date.now(),
            durable: { aggregateID: sessionID, seq: 3, version: 1 as const },
            data: {
              sessionID,
              assistantMessageID,
              finish: "stop",
              cost: 0,
              tokens,
            },
          };
          yield {
            type: "session.execution.succeeded",
            id: `${sessionID}-succeeded`,
            created: Date.now(),
            durable: { aggregateID: sessionID, seq: 4, version: 1 as const },
            data: { sessionID },
          };
        }
        eventsFinished.resolve(undefined);
      },
    }),
  });

  const cleanup = await LangfusePlugin.setup(context);
  await sessionHooks.run("prompt", {
    sessionID: parentSessionID,
    messageID: Schema.decodeUnknownSync(MessageIDSchema)("v2-parent-user"),
    prompt: { text: "Delegate this investigation" },
    delivery: "steer",
  });
  parentPrompted.resolve(undefined);
  await parentStepStarted.promise;
  await sessionHooks.run("prompt", {
    sessionID: childSessionID,
    messageID: Schema.decodeUnknownSync(MessageIDSchema)("v2-child-user"),
    prompt: { text: "Inspect the child scope" },
    delivery: "steer",
  });
  childPrompted.resolve(undefined);
  await eventsFinished.promise;
  await cleanup?.();

  expect(collectorErrors).toEqual([]);
  const getSessionSpan = (name: string, sessionID: string) => {
    const span = spans.find(
      (candidate) =>
        candidate.name === name &&
        candidate.attributes.some(
          (attribute) =>
            attribute.key === "session.id" &&
            attribute.value.stringValue === sessionID,
        ),
    );
    if (!span) {
      throw new Error(`Expected ${name} span for ${sessionID}`);
    }
    return span;
  };
  const parentGeneration = getSessionSpan(
    "opencode.generation",
    parentSessionID,
  );
  const childTurn = getSessionSpan("opencode.turn", childSessionID);
  const childGeneration = getSessionSpan("opencode.generation", childSessionID);
  expect(childTurn.traceId).toBe(parentGeneration.traceId);
  expect(childTurn.parentSpanId).toBe(parentGeneration.spanId);
  expect(
    getJsonAttribute(childTurn, "langfuse.observation.metadata"),
  ).toMatchObject({ parentSessionID });
  expect(childGeneration.traceId).toBe(parentGeneration.traceId);
  expect(childGeneration.parentSpanId).toBe(childTurn.spanId);
});

const runtime = vi.hoisted(() => ({
  createLangfuseRuntime: vi.fn(),
  getTraceContext: vi.fn(() => ({})),
  restoreTraceContext: vi.fn(),
  startPartialTurn: vi.fn(() => false),
  traceUserPrompt: vi.fn(),
  setGenerationInputSnapshot: vi.fn(),
  rememberToolCall: vi.fn(),
  isToolCallFinalized: vi.fn(() => false),
  isToolCallActive: vi.fn(() => false),
  completeObservedTool: vi.fn(),
  traceToolStart: vi.fn(),
  traceToolError: vi.fn(),
  traceToolEnd: vi.fn(),
  rememberSessionParent: vi.fn(),
  startActiveGenerationStep: vi.fn(),
  traceGeneration: vi.fn(),
  traceFailedGenerationStep: vi.fn(),
  traceSessionError: vi.fn(),
  traceEvent: vi.fn(),
  endActiveToolObservations: vi.fn(),
  endActiveGenerationSteps: vi.fn(),
  endActiveTurnObservations: vi.fn(),
  clearSessionTraceState: vi.fn(),
  clearTraceState: vi.fn(),
  forceFlush: vi.fn(),
  shutdown: vi.fn(),
}));

vi.mock("../../src/runtime.js", async (importOriginal) => {
  const { Effect } = await import("effect");
  const actual = await importOriginal<typeof import("../../src/runtime.js")>();

  return {
    ...actual,
    createLangfuseRuntime: (input: {
      opencodeVersion?: string;
      tags?: string[];
    }) => {
      runtime.createLangfuseRuntime(input);
      return Effect.succeed({
        ...runtime,
        forceFlush: Effect.sync(runtime.forceFlush),
        shutdown: Effect.sync(runtime.shutdown),
      });
    },
  };
});

describe("OpenCode 2 package entrypoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("resolves as a plugin object", () => {
    expect(LangfusePlugin.id).toBe("langfuse.observability");
    expect(typeof LangfusePlugin.setup).toBe("function");
  });

  test("exposes both OpenCode plugin APIs from the default entrypoint", () => {
    expect(CombinedPlugin.id).toBe("langfuse.observability");
    expect(typeof CombinedPlugin.setup).toBe("function");
    expect(typeof CombinedPlugin.server).toBe("function");
  });

  test("does not import the OpenCode 2 SDK at runtime", async () => {
    const output = await readFile(
      new URL("../../dist/v2/index.js", import.meta.url),
      "utf8",
    );

    expect(output).not.toContain('from "@opencode/plugin"');
    expect(output).not.toContain("from '@opencode/plugin'");
  });

  test("finalizes and flushes failed executions", async () => {
    const registration = { dispose: vi.fn(() => Promise.resolve()) };
    const contextInput: unknown = {
      app: { version: "2.0.4" },
      location: mockLocation("/test"),
      storage: {
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(),
      },
      options: {},
      session: { hook: vi.fn(() => Promise.resolve(registration)) },
      tool: { hook: vi.fn(() => Promise.resolve(registration)) },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield {
              type: "session.step.started",
              location: { directory: "/test" },
              created: 100,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                agent: "build",
                model: { id: "model-1", providerID: "provider-1" },
                snapshot: "snapshot-1",
              },
            };
            yield {
              type: "session.execution.failed",
              location: { directory: "/test" },
              data: {
                sessionID: "session-1",
                error: { type: "TestError", message: "failed" },
              },
            };
            yield {
              type: "session.step.ended",
              location: { directory: "/test" },
              created: 200,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                finish: "stop",
                cost: 0,
                tokens: {
                  input: 0,
                  output: 0,
                  reasoning: 0,
                  cache: { read: 0, write: 0 },
                },
              },
            };
          },
        }),
      },
    };
    const context = Schema.decodeUnknownSync(
      Schema.declare(
        (input): input is Parameters<typeof SourcePlugin.setup>[0] =>
          typeof input === "object" && input !== null,
      ),
    )(contextInput);

    const cleanup = await SourcePlugin.setup(context);
    expect(cleanup).toBeTypeOf("function");
    await cleanup?.();

    expect(runtime.createLangfuseRuntime).toHaveBeenCalledWith({
      opencodeVersion: "2.0.4",
    });
    expect(runtime.traceSessionError).toHaveBeenCalledWith({
      sessionID: "session-1",
      error: { name: "TestError", message: "failed" },
    });
    expect(runtime.traceGeneration).not.toHaveBeenCalled();
  });

  test("releases registered hooks and runtime when a later registration fails", async () => {
    const failure = new Error("Synthetic registration failure");
    const dispose = vi.fn(() => Promise.resolve());
    const toolHook = vi.fn(() => Promise.resolve({ dispose }));
    const context = createPluginContext({
      sessionHook: (name) =>
        name === "prompt"
          ? Promise.resolve({ dispose })
          : Promise.reject(failure),
      toolHook,
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield* [];
        },
      }),
    });

    await expect(SourcePlugin.setup(context)).rejects.toBe(failure);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(toolHook).not.toHaveBeenCalled();
    expect(runtime.shutdown).toHaveBeenCalledTimes(1);
  });

  test("waits for other hook disposals and shuts down when one rejects", async () => {
    const failure = new Error("Synthetic disposal failure");
    const badDispose = vi.fn(() => Promise.reject(failure));
    const disposalStarted = Promise.withResolvers<undefined>();
    const releaseDisposal = Promise.withResolvers<undefined>();
    const goodDispose = vi.fn(async () => {
      disposalStarted.resolve(undefined);
      await releaseDisposal.promise;
    });
    const context = createPluginContext({
      sessionHook: (name) =>
        Promise.resolve({
          dispose: name === "prompt" ? badDispose : goodDispose,
        }),
      toolHook: () => Promise.resolve({ dispose: goodDispose }),
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield* [];
        },
      }),
    });
    const cleanup = await SourcePlugin.setup(context);
    if (!cleanup) {
      throw new Error("Expected plugin cleanup");
    }

    const result = expect(cleanup()).rejects.toThrow(
      "Langfuse hook disposal failed",
    );
    try {
      await disposalStarted.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(runtime.shutdown).not.toHaveBeenCalled();
    } finally {
      releaseDisposal.resolve(undefined);
      await result;
    }
    await expect(cleanup()).rejects.toThrow("Langfuse hook disposal failed");
    expect(badDispose).toHaveBeenCalledTimes(1);
    expect(goodDispose).toHaveBeenCalledTimes(3);
    expect(runtime.shutdown).toHaveBeenCalledTimes(1);
  });

  test("shuts down each runtime once when an instance is disposed and re-created", async () => {
    const registration = { dispose: vi.fn(() => Promise.resolve()) };
    const contextInput: unknown = {
      app: { version: "2.0.4" },
      location: mockLocation("/test"),
      storage: {
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(),
      },
      options: {},
      session: { hook: vi.fn(() => Promise.resolve(registration)) },
      tool: { hook: vi.fn(() => Promise.resolve(registration)) },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield* [];
          },
        }),
      },
    };
    const context = Schema.decodeUnknownSync(
      Schema.declare(
        (input): input is Parameters<typeof SourcePlugin.setup>[0] =>
          typeof input === "object" && input !== null,
      ),
    )(contextInput);

    const firstCleanup = await SourcePlugin.setup(context);
    await firstCleanup?.();
    await firstCleanup?.();
    const secondCleanup = await SourcePlugin.setup(context);
    await secondCleanup?.();

    expect(runtime.createLangfuseRuntime).toHaveBeenCalledTimes(2);
    expect(runtime.shutdown).toHaveBeenCalledTimes(2);
  });

  test("traces a complete session with prompt, text, reasoning, and tools", async () => {
    let prompt:
      | ((input: {
          sessionID: string;
          messageID: string;
          prompt: { text: string };
        }) => Promise<void>)
      | undefined;
    let executeBefore:
      | ((input: {
          id: string;
          messageID: string;
          sessionID: string;
          tool: string;
          input: unknown;
        }) => Promise<void>)
      | undefined;
    let releaseStep: (() => void) | undefined;
    const toolCalled = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });
    const reasoningReceived = Promise.withResolvers<undefined>();
    const registration = { dispose: vi.fn(() => Promise.resolve()) };
    const contextInput: unknown = {
      app: { version: "2.0.4" },
      location: mockLocation("/test"),
      storage: {
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(),
      },
      options: {},
      session: {
        get: () => Promise.resolve({ parentID: undefined }),
        hook: vi.fn((name: string, handler: typeof prompt) => {
          if (name === "prompt") {
            prompt = handler;
          }
          return Promise.resolve(registration);
        }),
      },
      tool: {
        hook: vi.fn((name: string, handler: typeof executeBefore) => {
          if (name === "execute.before") {
            executeBefore = handler;
          }
          return Promise.resolve(registration);
        }),
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "session.step.started",
              location: { directory: "/test" },
              created: 100,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                agent: "build",
                model: { id: "model-1", providerID: "provider-1" },
                snapshot: "snapshot-1",
              },
            };
            yield {
              type: "session.text.ended",
              location: { directory: "/test" },
              created: 150,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                text: "Hello",
              },
            };
            yield {
              type: "session.reasoning.ended",
              location: { directory: "/test" },
              created: 160,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                text: "Thinking",
              },
            };
            reasoningReceived.resolve(undefined);
            await toolCalled;
            yield {
              type: "session.step.ended",
              location: { directory: "/test" },
              created: 200,
              data: {
                sessionID: "session-1",
                assistantMessageID: "assistant-1",
                finish: "tool-calls",
                cost: 0.01,
                tokens: {
                  input: 10,
                  output: 5,
                  reasoning: 0,
                  cache: { read: 0, write: 0 },
                },
              },
            };
          },
        }),
      },
    };
    const context = Schema.decodeUnknownSync(
      Schema.declare(
        (input): input is Parameters<typeof SourcePlugin.setup>[0] =>
          typeof input === "object" && input !== null,
      ),
    )(contextInput);

    const cleanup = await SourcePlugin.setup(context);
    await vi.waitFor(() => {
      expect(prompt).toBeTypeOf("function");
    });
    await prompt?.({
      sessionID: "session-1",
      messageID: "user-1",
      prompt: { text: "Say hello" },
    });
    await vi.waitFor(() => {
      expect(executeBefore).toBeTypeOf("function");
    });
    await vi.waitFor(() => {
      expect(runtime.startActiveGenerationStep).toHaveBeenCalled();
    });
    await reasoningReceived.promise;
    await executeBefore?.({
      id: "call-1",
      messageID: "assistant-1",
      sessionID: "session-1",
      tool: "read",
      input: { path: "README.md" },
    });
    releaseStep?.();

    await vi.waitFor(() => {
      expect(runtime.traceUserPrompt).toHaveBeenCalledWith({
        sessionID: "session-1",
        messageID: "user-1",
        content: [{ type: "text", text: "Say hello" }],
      });
    });
    await vi.waitFor(() => {
      expect(runtime.traceGeneration).toHaveBeenCalledWith(
        expect.objectContaining({
          parentID: "user-1",
          output: [
            expect.objectContaining({
              content: [
                { type: "text", text: "Hello" },
                { type: "reasoning", text: "Thinking" },
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "read",
                  input: { path: "README.md" },
                  providerExecuted: false,
                },
              ],
            }),
          ],
        }),
      );
    });
    await cleanup?.();
  });

  test.each([false, true])(
    "captures tool output before step completion with providerExecuted=%s and late execution hooks",
    async (executed) => {
      let executeBefore:
        | ((input: {
            id: string;
            messageID: string;
            sessionID: string;
            tool: string;
            input: Record<string, unknown>;
          }) => Promise<void>)
        | undefined;
      const registration = { dispose: vi.fn(() => Promise.resolve()) };
      const contextInput: unknown = {
        app: { version: "2.0.4" },
        location: mockLocation("/test"),
        storage: {
          get: () => Promise.resolve(undefined),
          remove: () => Promise.resolve(),
        },
        options: {},
        session: { hook: vi.fn(() => Promise.resolve(registration)) },
        tool: {
          hook: vi.fn((name: string, handler: typeof executeBefore) => {
            if (name === "execute.before") {
              executeBefore = handler;
            }
            return Promise.resolve(registration);
          }),
        },
        event: {
          subscribe: () => ({
            async *[Symbol.asyncIterator]() {
              await Promise.resolve();
              yield {
                type: "session.step.started",
                location: { directory: "/test" },
                created: 100,
                data: {
                  sessionID: "session-1",
                  assistantMessageID: "assistant-1",
                  agent: "build",
                  model: { id: "model-1", providerID: "provider-1" },
                },
              };
              yield {
                type: "session.tool.input.started",
                location: { directory: "/test" },
                data: {
                  sessionID: "session-1",
                  assistantMessageID: "assistant-1",
                  id: "call-1",
                  name: "read",
                },
              };
              for (let repeat = 0; repeat < 2; repeat++) {
                yield {
                  type: "session.tool.called",
                  location: { directory: "/test" },
                  data: {
                    sessionID: "session-1",
                    assistantMessageID: "assistant-1",
                    id: "call-1",
                    input: { path: "README.md" },
                    executed,
                  },
                };
              }
              yield {
                type: "session.step.ended",
                location: { directory: "/test" },
                created: 200,
                data: {
                  sessionID: "session-1",
                  assistantMessageID: "assistant-1",
                  finish: "tool-calls",
                  cost: 0,
                  tokens: {
                    input: 10,
                    output: 5,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                  },
                },
              };
              if (!executed) {
                await executeBefore?.({
                  sessionID: "session-1",
                  messageID: "assistant-1",
                  id: "call-1",
                  tool: "read",
                  input: { path: "README.md" },
                });
              }
            },
          }),
        },
      };
      const context = Schema.decodeUnknownSync(
        Schema.declare(
          (input): input is Parameters<typeof SourcePlugin.setup>[0] =>
            typeof input === "object" && input !== null,
        ),
      )(contextInput);
      const cleanup = await SourcePlugin.setup(context);
      await cleanup?.();
      expect(runtime.traceGeneration).toHaveBeenCalledTimes(1);
      expect(runtime.traceGeneration).toHaveBeenCalledWith(
        expect.objectContaining({
          output: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "read",
                  input: { path: "README.md" },
                  providerExecuted: executed,
                },
              ],
            },
          ],
        }),
      );
    },
  );

  test("captures the complete model input from each context hook", async () => {
    let context:
      | ((input: {
          sessionID: string;
          system: unknown[];
          messages: unknown[];
          tools: Record<
            string,
            { description: string; input: Record<string, unknown> }
          >;
        }) => void)
      | undefined;
    const registration = { dispose: vi.fn(() => Promise.resolve()) };
    const contextInput: unknown = {
      app: { version: "2.0.4" },
      location: mockLocation("/test"),
      storage: {
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(),
      },
      options: {},
      session: {
        hook: vi.fn((name: string, handler: typeof context) => {
          if (name === "context") {
            context = handler;
          }
          return Promise.resolve(registration);
        }),
      },
      tool: { hook: vi.fn(() => Promise.resolve(registration)) },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield* [];
          },
        }),
      },
    };
    const pluginContext = Schema.decodeUnknownSync(
      Schema.declare(
        (input): input is Parameters<typeof SourcePlugin.setup>[0] =>
          typeof input === "object" && input !== null,
      ),
    )(contextInput);

    const cleanup = await SourcePlugin.setup(pluginContext);
    await vi.waitFor(() => {
      expect(context).toBeTypeOf("function");
    });

    const system = [{ type: "text", text: "System instructions" }];
    const messages = [
      { role: "user", content: [{ type: "text", text: "Earlier message" }] },
      { role: "assistant", content: [{ type: "text", text: "Earlier reply" }] },
    ];
    context?.({
      sessionID: "session-1",
      system,
      messages,
      tools: {
        read: {
          description: "Read a file",
          input: { type: "object", properties: {} },
        },
      },
    });

    expect(runtime.setGenerationInputSnapshot).toHaveBeenCalledWith(
      "session-1",
      {
        system,
        messages,
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    );

    await cleanup?.();
  });
});
