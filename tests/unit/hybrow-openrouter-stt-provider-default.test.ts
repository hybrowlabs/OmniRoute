import assert from "node:assert/strict";
import test from "node:test";

import { getTranscriptionProvider } from "../../open-sse/config/audioRegistry.ts";
import {
  handleOpenRouterTranscription,
  parseOpenRouterSttProviderOrder,
} from "../../open-sse/handlers/openrouterTranscription.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { waitForCallLogSaves } from "../../src/lib/usage/callLogs.ts";

// Hybrow behaviour carried from the mounted chunk 46971.js (omniroute-stt-provider-patch):
// OMNIROUTE_OPENROUTER_STT_PROVIDER is an ordered default with fallbacks disabled, used only
// when the multipart request has no `provider` field. An explicit field always wins.
// Deliberate difference from the mounted chunk: invalid explicit provider JSON is rejected
// with 400 (upstream 3.8.55 behaviour) instead of being silently ignored.

const ENV = "OMNIROUTE_OPENROUTER_STT_PROVIDER";

test.before(async () => {
  await updateSettings({ openRouterRouting: {} });
});

test.after(async () => {
  await waitForCallLogSaves(5_000);
  delete process.env[ENV];
  resetDbInstance();
});

async function transcribe(t: test.TestContext, form: FormData) {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ text: "ok" });
  });
  const stt = getTranscriptionProvider("openrouter");
  assert.ok(stt);
  const res = await handleOpenRouterTranscription(
    stt,
    new File(["audio"], "a.wav", { type: "audio/wav" }),
    "openai/whisper-1",
    "test-key",
    form
  );
  await res.text();
  return { res, bodies };
}

test("parseOpenRouterSttProviderOrder trims, drops blanks and tolerates unset", () => {
  assert.deepEqual(parseOpenRouterSttProviderOrder(undefined), []);
  assert.deepEqual(parseOpenRouterSttProviderOrder(""), []);
  assert.deepEqual(parseOpenRouterSttProviderOrder(" , ,"), []);
  assert.deepEqual(parseOpenRouterSttProviderOrder(" groq , openai,,deepinfra "), [
    "groq",
    "openai",
    "deepinfra",
  ]);
});

test("env default becomes an ordered provider list with fallbacks disabled", async (t) => {
  process.env[ENV] = "groq, openai";
  t.after(() => delete process.env[ENV]);
  const { res, bodies } = await transcribe(t, new FormData());
  assert.equal(res.status, 200);
  assert.deepEqual(bodies[0].provider, { order: ["groq", "openai"], allow_fallbacks: false });
});

test("no env default and no explicit provider sends no provider block", async (t) => {
  delete process.env[ENV];
  const { bodies } = await transcribe(t, new FormData());
  assert.equal("provider" in bodies[0], false);
});

test("an explicit multipart provider wins over the env default", async (t) => {
  process.env[ENV] = "groq";
  t.after(() => delete process.env[ENV]);
  const form = new FormData();
  form.set("provider", JSON.stringify({ order: ["deepinfra"], allow_fallbacks: true }));
  const { bodies } = await transcribe(t, form);
  assert.deepEqual(bodies[0].provider, { order: ["deepinfra"], allow_fallbacks: true });
});

test("invalid explicit provider JSON is rejected and never falls back to the env default", async (t) => {
  process.env[ENV] = "groq";
  t.after(() => delete process.env[ENV]);
  const form = new FormData();
  form.set("provider", "{not json");
  const { res, bodies } = await transcribe(t, form);
  assert.equal(res.status, 400);
  assert.equal(bodies.length, 0);
});

test("saved routing policy is merged over the env default instead of replacing it", async (t) => {
  process.env[ENV] = "groq";
  t.after(async () => {
    delete process.env[ENV];
    await updateSettings({ openRouterRouting: {} });
  });
  await updateSettings({ openRouterRouting: { zdr: true } });
  const { bodies } = await transcribe(t, new FormData());
  assert.deepEqual(bodies[0].provider, { order: ["groq"], allow_fallbacks: false, zdr: true });
});

test("an empty provider field counts as absent and uses the env default", async (t) => {
  process.env[ENV] = "groq";
  t.after(() => delete process.env[ENV]);
  const form = new FormData();
  form.set("provider", "");
  const { res, bodies } = await transcribe(t, form);
  assert.equal(res.status, 200);
  assert.deepEqual(bodies[0].provider, { order: ["groq"], allow_fallbacks: false });
});
