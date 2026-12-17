// OPS-1457 — a Responses history that replays a matched `tool_search_call` +
// `tool_search_output` pair (Codex deferred tool discovery) failed with HTTP 400
// `unsupported_feature: input item type 'tool_search_output' cannot be represented in
// Chat Completions` on every non-native route. The translator skipped `tool_search_call`
// and the legacy `tool_search_result`, but the real output item is `tool_search_output`.
//
// The discovered tool definitions must survive: a later call to a discovered tool still
// needs its schema declared for strict upstreams.
import test from "node:test";
import assert from "node:assert/strict";

const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { hoistGrokBuildAdditionalTools } =
  await import("../../open-sse/executors/grokCliAdditionalTools.ts");

type Json = Record<string, unknown>;
type ChatOut = {
  messages: Array<{
    role: string;
    content?: unknown;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }>;
  tools?: Array<{ type: string; function: { name: string; parameters?: Json } }>;
};

const user = (text: string) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});

const discoveryPair = () => [
  {
    type: "tool_search_call",
    call_id: "ts_1",
    execution: "client",
    arguments: { query: "calendar" },
  },
  {
    type: "tool_search_output",
    call_id: "ts_1",
    status: "completed",
    execution: "client",
    tools: [
      {
        type: "namespace",
        name: "mcp__calendar",
        description: "Calendar tools",
        tools: [
          {
            type: "function",
            name: "create_event",
            description: "Create an event",
            defer_loading: true,
            parameters: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
            },
          },
        ],
      },
    ],
  },
];

const translate = (body: Json) =>
  openaiResponsesToOpenAIRequest("claude/claude-sonnet-5-5", body, false, {}) as ChatOut;

test("a matched tool_search_call/tool_search_output pair translates instead of throwing", () => {
  const out = translate({
    input: [user("book a meeting"), ...discoveryPair(), user("go on")],
    tools: [{ type: "tool_search", name: "tool_search", execution: "client" }],
  });
  assert.deepEqual(
    out.messages.map((m) => m.role),
    ["user", "user"],
    "discovery metadata adds no chat message"
  );
});

test("tool definitions resolved by tool_search_output stay declared for later calls", () => {
  const out = translate({
    input: [
      user("book a meeting"),
      ...discoveryPair(),
      {
        type: "function_call",
        call_id: "call_1",
        namespace: "mcp__calendar",
        name: "create_event",
        arguments: '{"title":"Sync"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
      user("thanks"),
    ],
    tools: [{ type: "tool_search", name: "tool_search", execution: "client" }],
  });

  const names = (out.tools ?? []).map((t) => t.function.name);
  assert.ok(names.includes("tool_search"), "the client tool_search tool is still declared");
  const discovered = (out.tools ?? []).find((t) => t.function.name.endsWith("create_event"));
  assert.ok(discovered, `discovered tool must be declared, got ${names.join(",")}`);
  assert.deepEqual((discovered.function.parameters as Json).required, ["title"]);

  const assistant = out.messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.tool_calls?.[0].function.name, discovered.function.name);
  assert.equal(out.messages.filter((m) => m.role === "tool").length, 1);
});

test("a top-level tool wins over a discovered tool with the same name", () => {
  const out = translate({
    input: [user("x"), ...discoveryPair()],
    tools: [
      {
        type: "namespace",
        name: "mcp__calendar",
        tools: [
          {
            type: "function",
            name: "create_event",
            description: "explicit",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    ],
  });
  const matches = (out.tools ?? []).filter((t) => t.function.name.endsWith("create_event"));
  assert.equal(matches.length, 1, "no duplicate function name reaches a strict upstream");
});

test("a large history with many discovery pairs and tool calls completes", () => {
  const input: Json[] = [user("start")];
  for (let i = 0; i < 300; i++) {
    input.push({
      type: "function_call",
      call_id: `c${i}`,
      name: "shell",
      arguments: "{}",
    });
    input.push({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` });
    if (i % 50 === 0) input.push(...discoveryPair().map((p) => ({ ...p, call_id: `ts_${i}` })));
  }
  input.push(user("end"));
  const out = translate({ input });
  assert.equal(out.messages.filter((m) => m.role === "tool").length, 300);
});

test("a tool_search_output without tools is skipped", () => {
  const out = translate({
    input: [user("x"), { type: "tool_search_output", call_id: "ts_1", status: "completed" }],
  });
  assert.equal(out.messages.length, 1);
});

test("other unrepresentable item types still fail loudly", () => {
  assert.throws(
    () => translate({ input: [user("x"), { type: "mcp_call", id: "m1" }] }),
    /cannot be represented in Chat Completions/
  );
});

test("Grok Build: discovery history is hoisted into tools and the items are removed", () => {
  const body = {
    model: "grok-4.6",
    input: [user("x"), ...discoveryPair(), user("y")],
    tools: [{ type: "tool_search", name: "tool_search", execution: "client" }],
  };
  const before = JSON.stringify(body);
  const next = hoistGrokBuildAdditionalTools(body) as { input: Json[]; tools: Json[] };

  assert.equal(JSON.stringify(body), before, "input body is not mutated");
  assert.deepEqual(
    next.input.map((i) => i.type),
    ["message", "message"]
  );
  assert.ok(next.tools.some((t) => t.type === "namespace" && t.name === "mcp__calendar"));
  assert.ok(next.tools.some((t) => t.type === "tool_search"));
});
