/**
 * OPS-1458: the advisor tool's model can be a router alias or combo name. The handler resolves
 * it through the alias and combo tables before the passthrough body is built; what cannot be
 * resolved to a Claude model is left out so the advisor tool is dropped.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One isolated DB for the whole file (a per-test dir that is removed between tests leaves the
// DB singleton pointing at a deleted directory).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-resolve-"));
const prevDataDir = process.env.DATA_DIR;
const prevKey = process.env.STORAGE_ENCRYPTION_KEY;
process.env.DATA_DIR = dataDir;
delete process.env.STORAGE_ENCRYPTION_KEY;
{
  const { resetDbInstance } = await import("../../src/lib/db/core");
  resetDbInstance?.();
}

after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core");
  resetDbInstance?.();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  if (prevKey === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
  else process.env.STORAGE_ENCRYPTION_KEY = prevKey;
});

async function withEmptyDb(fn: () => Promise<void>) {
  await fn();
}

const advisor = (model: string) => ({ type: "advisor_20260301", name: "advisor", model });

async function makeCombo(name: string, models: string[]) {
  const { createCombo } = await import("../../src/lib/db/combos");
  const { clearCombosCache } =
    await import("../../open-sse/handlers/chatCore/comboContextCache.ts");
  clearCombosCache();
  await createCombo({
    id: `combo-${name}`,
    name,
    models: models.map((model, i) => ({
      id: `t${i}`,
      model,
      providerId: model.split("/")[0],
      weight: 100,
    })),
    strategy: "priority",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

test("a combo name resolves to its first native Claude target", async () => {
  await withEmptyDb(async () => {
    const { resolveAdvisorToolModels } =
      await import("../../open-sse/handlers/chatCore/claudeAdvisorToolResolve.ts");
    await makeCombo("intelligent-planner", ["grok-cli/grok-4.7", "claude/claude-opus-5-5"]);
    const map = await resolveAdvisorToolModels({ tools: [advisor("intelligent-planner")] });
    assert.equal(map?.get("intelligent-planner"), "claude-opus-5-5");
  });
});

test("a combo with no Claude target, and an unknown name, stay unresolved", async () => {
  await withEmptyDb(async () => {
    const { resolveAdvisorToolModels } =
      await import("../../open-sse/handlers/chatCore/claudeAdvisorToolResolve.ts");
    await makeCombo("grok-only", ["grok-cli/grok-4.7"]);
    const map = await resolveAdvisorToolModels({
      tools: [advisor("grok-only"), advisor("no-such-thing")],
    });
    assert.equal(map?.size, 0);
  });
});

test("an alias that maps to a Claude model resolves", async () => {
  await withEmptyDb(async () => {
    const { setModelAlias } = await import("../../src/lib/db/models/aliases");
    const { invalidateAliasCache } = await import("../../src/lib/modelAliasResolver");
    const { resolveAdvisorToolModels } =
      await import("../../open-sse/handlers/chatCore/claudeAdvisorToolResolve.ts");
    await setModelAlias("best-advisor", "claude/claude-opus-5-5");
    invalidateAliasCache();
    const map = await resolveAdvisorToolModels({ tools: [advisor("best-advisor")] });
    assert.equal(map?.get("best-advisor"), "claude-opus-5-5");
  });
});

test("no lookup happens when every advisor model is already an Anthropic id or absent", async () => {
  const { resolveAdvisorToolModels } =
    await import("../../open-sse/handlers/chatCore/claudeAdvisorToolResolve.ts");
  assert.equal(await resolveAdvisorToolModels({ tools: [advisor("claude-opus-5.5")] }), undefined);
  assert.equal(await resolveAdvisorToolModels({ tools: [{ name: "read" }] }), undefined);
  assert.equal(await resolveAdvisorToolModels({}), undefined);
});
