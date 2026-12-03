import type { Plugin } from "@opencode/plugin";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import { Effect, Schema } from "effect";

import type { ToolDefinition } from "./langfuse.js";
import { createLangfuseRuntime, decodePluginTags } from "./runtime.js";
import { PLUGIN_VERSION } from "./version.js";

const SpanContextSchema = Schema.Struct({
  traceId: Schema.String.check(Schema.isPattern(/^(?!0{32}$)[0-9a-f]{32}$/)),
  spanId: Schema.String.check(Schema.isPattern(/^(?!0{16}$)[0-9a-f]{16}$/)),
  traceFlags: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 255 }),
  ),
});
const TraceContextSchema = Schema.fromJsonString(
  Schema.Struct({
    turn: Schema.optional(SpanContextSchema),
    generation: Schema.optional(SpanContextSchema),
    turnStartedAt: Schema.optional(Schema.Number),
    partialTurn: Schema.optional(Schema.Boolean),
  }),
);
const PLUGIN_ID = "langfuse.observability";
const traceStoragePrefix = `${PLUGIN_ID}/tracing/${PLUGIN_VERSION}`;

function formatMessages(messages: SessionHooks["context"]["messages"]) {
  return messages.map((message) => ({
    role: message.role,
    content: message.content.map((part) => {
      if (part.type === "tool-call") {
        const { id, name, ...rest } = part;
        return { ...rest, toolCallId: id, toolName: name };
      }
      if (part.type === "tool-result") {
        const { id, name, result, ...rest } = part;
        return {
          ...rest,
          toolCallId: id,
          toolName: name,
          output:
            result.type === "error"
              ? { ...result, type: "error-text" }
              : result,
          ...(result.type === "error" ? { isError: true } : {}),
        };
      }
      return part;
    }),
  }));
}

const LangfusePlugin = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const disableTracing = (error: { readonly message: string }) =>
      Effect.sync(() => {
        console.warn(`[Langfuse tracing disabled] ${error.message}`);
      }).pipe(Effect.as(undefined));

    const location = ctx.location;
    const isCurrentLocation = (ref: {
      directory: string;
      workspaceID?: string;
    }) =>
      ref.directory === location.directory &&
      ref.workspaceID === location.workspaceID;

    const tags = decodePluginTags(ctx.options);
    if (ctx.options.tags !== undefined && tags === undefined) {
      console.warn(
        `[Langfuse] Ignoring invalid plugin option "tags"; expected an array of non-empty strings`,
      );
    }

    const langfuse = await Effect.runPromise(
      createLangfuseRuntime({ opencodeVersion: ctx.app.version, tags }).pipe(
        Effect.catchTag("MissingLangfuseCredentials", disableTracing),
      ),
    );
    if (!langfuse) {
      return;
    }

    // Storage survives plugin replacement; live spans and event subscriptions do not.
    const restoreTraceContext = async (
      sessionID: string,
      messageID: string | undefined,
    ) => {
      try {
        if (
          messageID === undefined &&
          langfuse.getTraceContext(sessionID, undefined).turn
        ) {
          return;
        }
        const key =
          messageID !== undefined ? `generation/${messageID}` : "turn";
        const stored = await ctx.storage.get(
          `${traceStoragePrefix}/${sessionID}/${key}`,
        );
        if (stored === undefined) {
          return;
        }
        const context = Schema.decodeUnknownSync(TraceContextSchema)(stored);
        if (!context.turn) {
          return;
        }
        const active = langfuse.getTraceContext(sessionID, undefined).turn;
        if (active) {
          if (
            active.traceId !== context.turn.traceId ||
            active.spanId !== context.turn.spanId
          ) {
            return;
          }
        } else {
          // A legacy or completed turn cannot safely parent a new operation.
          // Compare against the host's last terminal execution, even if it
          // occurred while the plugin was not active.
          if (context.turnStartedAt === undefined) {
            return;
          }
          const session = await ctx.session.get({ sessionID });
          if (
            session.time.idle !== undefined &&
            session.time.idle >= context.turnStartedAt
          ) {
            return;
          }
          const latest = langfuse.getTraceContext(sessionID, undefined).turn;
          if (
            latest &&
            (latest.traceId !== context.turn.traceId ||
              latest.spanId !== context.turn.spanId)
          ) {
            return;
          }
        }
        langfuse.restoreTraceContext({ sessionID, messageID, context });
      } catch (error) {
        console.warn(
          `Langfuse parent context restore failed: ${String(error)}`,
        );
      }
    };
    const persistTraceContext = async (
      sessionID: string,
      messageID: string | undefined,
    ) => {
      try {
        const key =
          messageID !== undefined ? `generation/${messageID}` : "turn";
        const context = langfuse.getTraceContext(sessionID, messageID);
        if (context.turn || context.generation) {
          await ctx.storage.set(
            `${traceStoragePrefix}/${sessionID}/${key}`,
            Schema.encodeSync(TraceContextSchema)(context),
          );
        }
      } catch (error) {
        console.warn(
          `Langfuse parent context persistence failed: ${String(error)}`,
        );
      }
    };

    const ensureTurn = async (
      sessionID: string,
      trigger: string,
      startedAt: number,
      messageID?: string,
    ) => {
      await restoreTraceContext(sessionID, undefined);
      if (messageID !== undefined) {
        await restoreTraceContext(sessionID, messageID);
      }
      if (langfuse.startPartialTurn({ sessionID, trigger, startedAt })) {
        await persistTraceContext(sessionID, undefined);
      }
    };
    const retireTurn = async (sessionID: string) => {
      try {
        await ctx.storage.remove(`${traceStoragePrefix}/${sessionID}/turn`);
      } catch (error) {
        console.warn(
          `Langfuse parent context cleanup failed: ${String(error)}`,
        );
      }
    };

    const abort = new AbortController();
    const registrations: { dispose: () => Promise<void> }[] = [];
    // The SDK exposes a server-wide event stream, while hooks are location-scoped.
    // Cache ownership only as a fallback for events without a location.
    const sessionOwnership = new Map<string, boolean>();
    const rememberOwnership = (sessionID: string, owned: boolean) => {
      sessionOwnership.delete(sessionID);
      sessionOwnership.set(sessionID, owned);
      if (sessionOwnership.size > 1024) {
        const oldest = sessionOwnership.keys().next();
        if (oldest.done !== true) {
          sessionOwnership.delete(oldest.value);
        }
      }
      return owned;
    };
    const ownsEvent = async (
      sessionID: string,
      eventLocation?: Parameters<typeof isCurrentLocation>[0],
    ) => {
      if (eventLocation !== undefined) {
        return rememberOwnership(sessionID, isCurrentLocation(eventLocation));
      }
      const cached = sessionOwnership.get(sessionID);
      if (cached !== undefined) {
        return cached;
      }
      try {
        const session = await ctx.session.get({ sessionID });
        return rememberOwnership(
          sessionID,
          isCurrentLocation(session.location),
        );
      } catch {
        // Never create telemetry for a session whose owner cannot be established.
        return false;
      }
    };
    const userMessageIDs = new Map<string, string>();
    const resolvedSessionParents = new Set<string>();
    const generationDetails = new Map<
      string,
      {
        sessionID: string;
        agent: string;
        model: { id: string; providerID: string; variant?: string };
        started: number;
        content: SessionHooks["context"]["messages"][number]["content"][number][];
        toolNames: Map<string, string>;
      }
    >();

    const clearLocalSession = (sessionID: string) => {
      langfuse.endActiveToolObservations(
        sessionID,
        undefined,
        "missing_terminal_event",
      );
      langfuse.endActiveGenerationSteps(sessionID);
      langfuse.endActiveTurnObservations(sessionID);
      langfuse.clearSessionTraceState(sessionID);
      userMessageIDs.delete(sessionID);
      resolvedSessionParents.delete(sessionID);
      for (const [messageID, details] of generationDetails) {
        if (details.sessionID === sessionID) {
          generationDetails.delete(messageID);
        }
      }
    };
    const eventTasks: Promise<void>[] = [];
    const dispose = async () => {
      abort.abort();
      try {
        // Wait for all registrations even when one rejects.
        const results = await Promise.allSettled(
          registrations.map(async (registration) => registration.dispose()),
        );
        await Promise.all(eventTasks);
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") {
          throw new Error("Langfuse hook disposal failed", {
            cause: failed.reason,
          });
        }
      } finally {
        langfuse.endActiveToolObservations(
          undefined,
          undefined,
          "missing_terminal_event",
        );
        langfuse.endActiveGenerationSteps();
        langfuse.endActiveTurnObservations();
        langfuse.clearTraceState();
        sessionOwnership.clear();
        await Effect.runPromise(langfuse.shutdown);
      }
    };
    let disposal: Promise<void> | undefined;
    const disposeOnce = () => (disposal ??= dispose());
    const register = async (
      registerHook: () => Promise<{ dispose: () => Promise<void> }>,
    ) => {
      try {
        registrations.push(await registerHook());
      } catch (error) {
        try {
          await disposeOnce();
        } catch (cleanupError) {
          console.warn(
            `Langfuse partial setup cleanup failed: ${String(cleanupError)}`,
          );
        }
        throw error;
      }
    };

    await register(() =>
      ctx.session.hook("prompt", async (input) => {
        rememberOwnership(input.sessionID, true);
        // OpenCode can prompt a child session before session.created reaches the event loop.
        if (!resolvedSessionParents.has(input.sessionID)) {
          try {
            const session = await ctx.session.get({
              sessionID: input.sessionID,
            });
            langfuse.rememberSessionParent({
              sessionID: input.sessionID,
              parentSessionID: session.parentID,
            });
            resolvedSessionParents.add(input.sessionID);
          } catch (error) {
            console.warn(
              `Langfuse session parent lookup failed: ${String(error)}`,
            );
          }
        }
        userMessageIDs.set(input.sessionID, input.messageID);
        langfuse.traceUserPrompt({
          sessionID: input.sessionID,
          messageID: input.messageID,
          content: [
            { type: "text", text: input.prompt.text },
            ...(input.prompt.files ?? []).map((file) => ({
              type: "file",
              filename: file.name,
              url: file.uri,
            })),
            ...(input.prompt.agents ?? []).map((agent) => ({
              type: "agent",
              name: agent.name,
            })),
          ],
        });
        await persistTraceContext(input.sessionID, undefined);
      }),
    );

    await register(() =>
      ctx.session.hook("context", (input) => {
        rememberOwnership(input.sessionID, true);
        const tools: ToolDefinition[] = Object.entries(input.tools).map(
          ([name, tool]) => ({
            name,
            description: tool.description,
            parameters: tool.input,
          }),
        );
        langfuse.setGenerationInputSnapshot(input.sessionID, {
          system: input.system,
          messages: formatMessages(input.messages),
          tools,
        });
      }),
    );

    await register(() =>
      ctx.tool.hook("execute.before", async (input) => {
        if (
          langfuse.isToolCallFinalized(input.id) ||
          langfuse.isToolCallActive(input.id)
        ) {
          return;
        }
        rememberOwnership(input.sessionID, true);
        await ensureTurn(
          input.sessionID,
          "tool.execute.before",
          Date.now(),
          input.messageID,
        );
        if (langfuse.isToolCallFinalized(input.id)) {
          return;
        }
        const content = generationDetails.get(input.messageID)?.content;
        if (
          content &&
          !content.some(
            (part) => part.type === "tool-call" && part.id === input.id,
          )
        ) {
          content.push({
            type: "tool-call",
            id: input.id,
            name: input.tool,
            input: input.input,
            // Replayed calls carry false; omission changes transcript message identity.
            providerExecuted: false,
          });
        }
        langfuse.rememberToolCall({
          callID: input.id,
          messageID: input.messageID,
          sessionID: input.sessionID,
          tool: input.tool,
          args:
            typeof input.input === "object" && input.input !== null
              ? { ...input.input }
              : {},
        });
        langfuse.traceToolStart({
          sessionID: input.sessionID,
          messageID: input.messageID,
          callID: input.id,
          tool: input.tool,
          args: input.input,
        });
        await persistTraceContext(input.sessionID, input.messageID);
      }),
    );

    await register(() =>
      ctx.tool.hook("execute.after", async (input) => {
        if (langfuse.isToolCallFinalized(input.id)) {
          return;
        }
        rememberOwnership(input.sessionID, true);
        // An open observation already has its parent; do not restore an
        // earlier turn while its terminal event may be settling the call.
        if (!langfuse.isToolCallActive(input.id)) {
          await ensureTurn(
            input.sessionID,
            "tool.execute.after",
            Date.now(),
            input.messageID,
          );
        }
        if (langfuse.isToolCallFinalized(input.id)) {
          return;
        }
        if (input.status === "error") {
          langfuse.traceToolError({
            sessionID: input.sessionID,
            messageID: input.messageID,
            callID: input.id,
            tool: input.tool,
            args: input.input,
            error: input.error.message,
            completed: Date.now(),
            completionStatus:
              input.error.metadata?.interrupted === true
                ? "interrupted"
                : undefined,
          });
          return;
        }

        const content = input.result.content;
        const output =
          typeof content === "string"
            ? content
            : (content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n\n");
        langfuse.traceToolEnd({
          sessionID: input.sessionID,
          messageID: input.messageID,
          callID: input.id,
          tool: input.tool,
          args: input.input,
          title: input.tool,
          output,
        });
      }),
    );

    const events = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: abort.signal,
        })) {
          // A move changes the owner at the step boundary. Preserve the durable
          // context for the destination, but retire local state at the old location.
          if (event.type === "session.moved") {
            if (
              !rememberOwnership(
                event.data.sessionID,
                isCurrentLocation(event.data.location),
              )
            ) {
              clearLocalSession(event.data.sessionID);
            }
            continue;
          }

          // Deletion is global: the session no longer has a lookupable location.
          // Its plugin storage is shared across locations, and removal is idempotent.
          if (event.type !== "session.deleted") {
            if (
              event.type !== "session.created" &&
              event.type !== "session.step.started" &&
              event.type !== "session.text.ended" &&
              event.type !== "session.reasoning.ended" &&
              event.type !== "session.tool.input.started" &&
              event.type !== "session.tool.called" &&
              event.type !== "session.tool.success" &&
              event.type !== "session.tool.failed" &&
              event.type !== "session.step.ended" &&
              event.type !== "session.step.failed" &&
              event.type !== "session.retry.scheduled" &&
              event.type !== "session.execution.failed" &&
              event.type !== "session.execution.succeeded" &&
              event.type !== "session.execution.interrupted"
            ) {
              continue;
            }
            if (
              !(await ownsEvent(
                event.data.sessionID,
                event.type === "session.created"
                  ? event.data.location
                  : event.location,
              ))
            ) {
              continue;
            }
          }
          if (event.type === "session.created") {
            langfuse.rememberSessionParent({
              sessionID: event.data.sessionID,
              parentSessionID: event.data.parentID,
            });
            resolvedSessionParents.add(event.data.sessionID);
          }

          if (event.type === "session.step.started") {
            await ensureTurn(event.data.sessionID, event.type, event.created);
            generationDetails.set(event.data.assistantMessageID, {
              sessionID: event.data.sessionID,
              agent: event.data.agent,
              model: event.data.model,
              started: event.created,
              content: [],
              toolNames: new Map(),
            });
            langfuse.startActiveGenerationStep({
              sessionID: event.data.sessionID,
              assistantMessageID: event.data.assistantMessageID,
              agent: event.data.agent,
              model: event.data.model,
              started: event.created,
              snapshot: event.data.snapshot,
            });
            await persistTraceContext(
              event.data.sessionID,
              event.data.assistantMessageID,
            );
          }

          if (event.type === "session.text.ended") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.content.push({ type: "text", text: event.data.text });
          }

          if (event.type === "session.reasoning.ended") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.content.push({ type: "reasoning", text: event.data.text });
          }

          if (event.type === "session.tool.input.started") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.toolNames.set(event.data.id, event.data.name);
          }

          if (event.type === "session.tool.called") {
            const details = generationDetails.get(
              event.data.assistantMessageID,
            );
            const name = details?.toolNames.get(event.data.id);
            if (details && name !== undefined) {
              const call = {
                type: "tool-call" as const,
                id: event.data.id,
                name,
                input: event.data.input,
                providerExecuted: event.data.executed,
              };
              const index = details.content.findIndex(
                (part) =>
                  part.type === "tool-call" && part.id === event.data.id,
              );
              // Execution hooks can run after the step has already been finalized.
              if (index < 0) {
                details.content.push(call);
              } else {
                details.content[index] = call;
              }
              // Provider-executed calls may never run local execution hooks.
              if (event.data.executed) {
                langfuse.rememberToolCall({
                  sessionID: event.data.sessionID,
                  messageID: event.data.assistantMessageID,
                  callID: event.data.id,
                  tool: name,
                  args: event.data.input,
                });
                langfuse.traceToolStart({
                  sessionID: event.data.sessionID,
                  messageID: event.data.assistantMessageID,
                  callID: event.data.id,
                  tool: name,
                  args: event.data.input,
                  started: event.created,
                });
              }
            }
          }

          if (
            event.type === "session.tool.success" ||
            event.type === "session.tool.failed"
          ) {
            langfuse.completeObservedTool({
              sessionID: event.data.sessionID,
              messageID: event.data.assistantMessageID,
              callID: event.data.id,
              completed: event.created,
              result:
                event.type === "session.tool.failed"
                  ? {
                      status:
                        event.data.error.type === "aborted" ||
                        event.data.metadata?.interrupted === true
                          ? "interrupted"
                          : "error",
                      error: event.data.error.message,
                    }
                  : {
                      status: "completed",
                      output: event.data.content
                        .filter((part) => part.type === "text")
                        .map((part) => part.text)
                        .join("\n\n"),
                    },
            });
          }

          if (event.type === "session.step.ended") {
            const details = generationDetails.get(
              event.data.assistantMessageID,
            );
            if (!details) {
              continue;
            }

            langfuse.traceGeneration({
              sessionID: event.data.sessionID,
              messageID: event.data.assistantMessageID,
              parentID: userMessageIDs.get(event.data.sessionID) ?? "",
              modelID: details.model.id,
              providerID: details.model.providerID,
              agent: details.agent,
              mode: details.agent,
              created: details.started,
              completed: event.created,
              finish: event.data.finish,
              cost: event.data.cost,
              tokens: event.data.tokens,
              output: formatMessages([
                {
                  role: "assistant",
                  content: details.content,
                },
              ]),
            });
            generationDetails.delete(event.data.assistantMessageID);
          }

          if (event.type === "session.step.failed") {
            await ensureTurn(event.data.sessionID, event.type, event.created);
            const details = generationDetails.get(
              event.data.assistantMessageID,
            );
            langfuse.traceFailedGenerationStep({
              id: event.id,
              sessionID: event.data.sessionID,
              assistantMessageID: event.data.assistantMessageID,
              parentID: userMessageIDs.get(event.data.sessionID),
              completed: event.created,
              error: event.data.error,
              finish: event.data.finish,
              rawFinish: event.data.rawFinish,
              tokens: event.data.tokens,
              cost: event.data.cost,
              output: details
                ? formatMessages([
                    { role: "assistant", content: details.content },
                  ])
                : undefined,
            });
            generationDetails.delete(event.data.assistantMessageID);
          }

          if (event.type === "session.retry.scheduled") {
            await ensureTurn(event.data.sessionID, event.type, event.created);
            langfuse.traceEvent({
              id: event.id,
              sessionID: event.data.sessionID,
              name: "opencode.generation.retry",
              timestamp: event.created,
              output: event.data.error,
              metadata: { attempt: event.data.attempt },
            });
          }

          if (event.type === "session.execution.failed") {
            langfuse.endActiveToolObservations(
              event.data.sessionID,
              undefined,
              "missing_terminal_event",
            );
            langfuse.traceSessionError({
              sessionID: event.data.sessionID,
              error: {
                name: event.data.error.type,
                message: event.data.error.message,
              },
            });
            for (const [messageID, details] of generationDetails) {
              if (details.sessionID === event.data.sessionID) {
                generationDetails.delete(messageID);
              }
            }
            userMessageIDs.delete(event.data.sessionID);
            await retireTurn(event.data.sessionID);
            await Effect.runPromise(langfuse.forceFlush);
          }

          if (
            event.type === "session.execution.succeeded" ||
            event.type === "session.execution.interrupted"
          ) {
            langfuse.endActiveToolObservations(
              event.data.sessionID,
              undefined,
              "missing_terminal_event",
            );
            langfuse.endActiveGenerationSteps(event.data.sessionID);
            langfuse.endActiveTurnObservations(
              event.data.sessionID,
              event.type === "session.execution.interrupted"
                ? { reason: event.data.reason, completed: event.created }
                : undefined,
            );
            for (const [messageID, details] of generationDetails) {
              if (details.sessionID === event.data.sessionID) {
                generationDetails.delete(messageID);
              }
            }
            userMessageIDs.delete(event.data.sessionID);
            await retireTurn(event.data.sessionID);
            await Effect.runPromise(langfuse.forceFlush);
          }

          if (event.type === "session.deleted") {
            sessionOwnership.delete(event.data.sessionID);
            clearLocalSession(event.data.sessionID);
            try {
              let after: string | undefined;
              do {
                const page = await ctx.storage.scan({
                  prefix: `${traceStoragePrefix}/${event.data.sessionID}/`,
                  ...(after !== undefined ? { after } : {}),
                });
                await Promise.all(
                  page.entries.map(({ key }) => ctx.storage.remove(key)),
                );
                after = page.next;
              } while (after !== undefined);
            } catch (error) {
              console.warn(
                `Langfuse parent context cleanup failed: ${String(error)}`,
              );
            }
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error(`Langfuse event subscription failed: ${String(error)}`);
        }
      }
    })();
    eventTasks.push(events);

    return disposeOnce;
  },
} satisfies Plugin.Plugin;

export default LangfusePlugin;
