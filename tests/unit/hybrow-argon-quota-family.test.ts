import assert from "node:assert/strict";
import test from "node:test";

import { convertUsageToQuotaInfo } from "../../open-sse/services/genericQuotaFetcher.ts";

// Hybrow behaviour carried from the mounted patch-argon-quota.mjs (omniroute-argon-quota-patch):
// an Antigravity request for an Argon model is scoped to the Argon quota family, and its weekly
// window is gemini_4_argon_weekly, argon_weekly, or (plans with no Argon bucket) gemini_weekly.
// Claude/GPT weekly must never count against an Argon request. The mounted script exits 0 even
// when it patches nothing, so these assert behaviour, not process success.

const ARGON = "gemini-4-argon-high";
const usage = (quotas: Record<string, { remainingPercentage: number }>) => ({ quotas });
const ctx = (requestedModel: string) => ({ provider: "antigravity", requestedModel });

test("Argon request uses gemini_4_argon_weekly and ignores Claude/GPT weekly", () => {
  const info = convertUsageToQuotaInfo(
    usage({
      gemini_4_argon_weekly: { remainingPercentage: 40 },
      claude_gpt_weekly: { remainingPercentage: 0 },
    }),
    ctx(ARGON)
  );
  assert.ok(info);
  assert.deepEqual(Object.keys(info.windows ?? {}), ["gemini_4_argon_weekly"]);
  assert.equal(info.window7d?.percentUsed, 0.6);
  assert.equal(info.limitReached, false);
});

test("Argon request accepts the argon_weekly alias", () => {
  const info = convertUsageToQuotaInfo(
    usage({
      argon_weekly: { remainingPercentage: 0 },
      claude_gpt_weekly: { remainingPercentage: 90 },
    }),
    ctx(ARGON)
  );
  assert.ok(info);
  assert.deepEqual(Object.keys(info.windows ?? {}), ["argon_weekly"]);
  assert.equal(info.limitReached, true);
});

test("Argon request on a plan without an Argon bucket falls back to gemini_weekly", () => {
  const info = convertUsageToQuotaInfo(
    usage({
      gemini_weekly: { remainingPercentage: 25 },
      claude_gpt_weekly: { remainingPercentage: 0 },
    }),
    ctx(ARGON)
  );
  assert.ok(info);
  assert.deepEqual(Object.keys(info.windows ?? {}), ["gemini_weekly"]);
  assert.equal(info.window7d?.percentUsed, 0.75);
});

test("Argon request with only Claude/GPT windows reads as unknown (fail open), not as exhausted", () => {
  const info = convertUsageToQuotaInfo(
    usage({ claude_gpt_weekly: { remainingPercentage: 0 } }),
    ctx(ARGON)
  );
  assert.equal(info, null);
});

test("Gemini and Claude requests keep their own weekly buckets", () => {
  const quotas = usage({
    gemini_weekly: { remainingPercentage: 80 },
    claude_gpt_weekly: { remainingPercentage: 10 },
    gemini_4_argon_weekly: { remainingPercentage: 0 },
  });
  const gemini = convertUsageToQuotaInfo(quotas, ctx("gemini-3-pro"));
  const claude = convertUsageToQuotaInfo(quotas, ctx("claude-sonnet-4-5"));
  assert.deepEqual(Object.keys(gemini?.windows ?? {}), ["gemini_weekly"]);
  assert.deepEqual(Object.keys(claude?.windows ?? {}), ["claude_gpt_weekly"]);
});

test("non-Antigravity providers are not scoped by family", () => {
  const info = convertUsageToQuotaInfo(
    usage({
      gemini_4_argon_weekly: { remainingPercentage: 40 },
      claude_gpt_weekly: { remainingPercentage: 10 },
    }),
    { provider: "codex", requestedModel: ARGON }
  );
  assert.ok(info);
  assert.equal(Object.keys(info.windows ?? {}).length, 2);
});
