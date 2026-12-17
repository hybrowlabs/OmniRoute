/**
 * OPS-1457 — after the early keepalive commits `/v1/responses` to HTTP 200 and sends
 * `response.in_progress`, a handler HTTP error became only a bare `{"type":"error"}` frame.
 * Codex-style clients read that as a dropped connection ("stream closed before
 * response.completed") and replay the same request. The real error now goes out first as a
 * terminal `response.failed`; the legacy `error` frame stays last and unchanged.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  withEarlyStreamKeepalive,
  OPENAI_RESPONSES_ERROR_FRAME,
} from "../../open-sse/utils/earlyStreamKeepalive.ts";

// Test-only loose shape for parsed SSE events; fields are asserted individually.
type Json = {
  type: string;
  code?: string;
  status_code?: number;
  sequence_number?: number;
  response: {
    id: string;
    status: string;
    error: {
      code: string;
      message: string;
      status_code: number;
      retry_after_seconds?: number;
    };
  };
};

const startup = new TextEncoder().encode(
  `data: ${JSON.stringify({
    type: "response.in_progress",
    sequence_number: 1,
    response: { id: "resp_live_1", object: "response", status: "in_progress", created_at: 1234 },
  })}\n\n`
);

function slow(body: string, status: number, headers: Record<string, string> = {}) {
  return new Promise<Response>((resolve) => {
    setTimeout(
      () =>
        resolve(
          new Response(body, {
            status,
            headers: { "Content-Type": "application/json", ...headers },
          })
        ),
      60
    );
  });
}

async function frames(handler: Promise<Response>): Promise<Json[]> {
  const result = await withEarlyStreamKeepalive(handler, {
    thresholdMs: 20,
    intervalMs: 20,
    errorFrame: OPENAI_RESPONSES_ERROR_FRAME,
    startupFrame: startup,
  });
  assert.equal(result.status, 200);
  const text = await result.text();
  return [...text.matchAll(/^data: (.+)$/gm)]
    .map((m) => JSON.parse(m[1]))
    .filter((e) => e.type === "response.failed" || e.type === "error");
}

const errorBody = (type: string, code: string, message: string) =>
  JSON.stringify({ error: { message, type, code } });

test("unsupported_feature 400 ends with response.failed carrying the real error", async () => {
  const out = await frames(
    slow(
      errorBody("invalid_request_error", "unsupported_feature", "item cannot be represented"),
      400
    )
  );
  assert.deepEqual(
    out.map((e) => e.type),
    ["response.failed", "error"]
  );
  const failed = out[0];
  assert.equal(failed.response.status, "failed");
  assert.equal(failed.response.error.code, "unsupported_feature");
  assert.equal(failed.response.error.message, "item cannot be represented");
  assert.equal(failed.response.error.status_code, 400);
  assert.equal("retry_after_seconds" in failed.response.error, false, "a 400 is not retryable");
  assert.equal(failed.response.id, "resp_live_1", "continues the response the client saw");
  assert.equal(failed.sequence_number, 2, "continues after the in_progress sequence number");
  // Legacy frame is untouched and last.
  assert.equal(out[1].code, "unsupported_feature");
  assert.equal(out[1].status_code, 400);
});

test("a 429 aggregate failure keeps its retry hint on response.failed", async () => {
  const out = await frames(
    slow(errorBody("rate_limit_error", "rate_limit_exceeded", "all targets exhausted"), 429, {
      "Retry-After": "30",
    })
  );
  assert.equal(out[0].type, "response.failed");
  assert.equal(out[0].response.error.status_code, 429);
  assert.equal(out[0].response.error.retry_after_seconds, 30);
  assert.equal(out[out.length - 1].type, "error");
});

test("without a response.in_progress startup frame the failure still has a string id", async () => {
  const result = await withEarlyStreamKeepalive(slow(errorBody("server_error", "boom", "x"), 502), {
    thresholdMs: 20,
    intervalMs: 20,
    errorFrame: OPENAI_RESPONSES_ERROR_FRAME,
  });
  const text = await result.text();
  const failed = [...text.matchAll(/^data: (.+)$/gm)]
    .map((m) => JSON.parse(m[1]))
    .find((e) => e.type === "response.failed");
  assert.ok(failed);
  assert.equal(typeof failed.response.id, "string");
  assert.equal(failed.response.error.status_code, 502);
});

test("fast path stays a plain HTTP error with no SSE frames", async () => {
  const result = await withEarlyStreamKeepalive(
    Promise.resolve(
      new Response(errorBody("invalid_request_error", "unsupported_feature", "x"), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })
    ),
    { thresholdMs: 500, intervalMs: 20, errorFrame: OPENAI_RESPONSES_ERROR_FRAME }
  );
  assert.equal(result.status, 400);
});
