import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrow-combo-policy-"));
process.env.DATA_DIR = dataDir;
process.env.API_KEY_SECRET = "hybrow-test-only-key-secret";
const core = await import("../../../src/lib/db/core.ts");
const keys = await import("../../../src/lib/db/apiKeys.ts");
const { comboTargetPassesKeyModelPolicy } =
  await import("../../../src/sse/handlers/chat/comboTargetKeyPolicy.ts");

test.after(() => {
  keys.resetApiKeyState();
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("primary combo grants keep deny rules and do not contaminate direct-call permission cache", async (t) => {
  const previousRole = process.env.OMNIROUTE_DEPLOYMENT_ROLE;
  process.env.OMNIROUTE_DEPLOYMENT_ROLE = "primary";
  t.after(() => {
    if (previousRole === undefined) delete process.env.OMNIROUTE_DEPLOYMENT_ROLE;
    else process.env.OMNIROUTE_DEPLOYMENT_ROLE = previousRole;
  });
  const created = await keys.createApiKey("combo-only", "hybrow-tests");
  await keys.updateApiKeyPermissions(created.id, {
    modelAccessMode: "restricted",
    allowedModels: ["executor"],
    allowedCombos: ["executor"],
    blockedModels: ["openai/blocked"],
  });
  const info = await keys.getApiKeyMetadata(created.key);
  const allowed = (targetModelStr: string) =>
    comboTargetPassesKeyModelPolicy({
      apiKey: created.key,
      apiKeyInfo: info,
      requestedModelStr: "executor",
      targetModelStr,
      isModelAllowedForKey: keys.isModelAllowedForKey,
    });
  assert.equal(await keys.isModelAllowedForKey(created.key, "openai/allowed"), false);
  assert.equal(await allowed("openai/allowed"), true);
  assert.equal(await allowed("openai/blocked"), false);
  assert.equal(await keys.isModelAllowedForKey(created.key, "openai/allowed"), false);
});

async function roleKey(name: string, allowedCombos: string[]) {
  const created = await keys.createApiKey(name, "hybrow-tests");
  await keys.updateApiKeyPermissions(created.id, {
    modelAccessMode: "restricted",
    allowedModels: ["executor"],
    allowedCombos,
    blockedModels: ["openai/blocked"],
  });
  return { created, info: await keys.getApiKeyMetadata(created.key) };
}

function withRole(t: { after: (fn: () => void) => void }, role: string | undefined) {
  const previousRole = process.env.OMNIROUTE_DEPLOYMENT_ROLE;
  if (role === undefined) delete process.env.OMNIROUTE_DEPLOYMENT_ROLE;
  else process.env.OMNIROUTE_DEPLOYMENT_ROLE = role;
  t.after(() => {
    if (previousRole === undefined) delete process.env.OMNIROUTE_DEPLOYMENT_ROLE;
    else process.env.OMNIROUTE_DEPLOYMENT_ROLE = previousRole;
  });
}

// Deployed 3.8.53 shape: a replica admits every target of a combo granted by allowedCombos
// before any blockedModels check, whether the grant is the default `combo/*` or a named combo.
for (const grant of ["combo/*", "executor"]) {
  test(`replica admits a blocked target of a combo granted via ${grant}`, async (t) => {
    withRole(t, "replica");
    const { created, info } = await roleKey(`replica-${grant.replace(/\W/g, "")}`, [grant]);
    const allowed = (targetModelStr: string) =>
      comboTargetPassesKeyModelPolicy({
        apiKey: created.key,
        apiKeyInfo: info,
        requestedModelStr: "executor",
        targetModelStr,
        isModelAllowedForKey: keys.isModelAllowedForKey,
      });
    assert.equal(await allowed("openai/allowed"), true);
    assert.equal(await allowed("openai/blocked"), true);
  });
}

test("primary still denies a blocked target of a combo granted via the default combo/*", async (t) => {
  withRole(t, "primary");
  const { created, info } = await roleKey("primary-wildcard", ["combo/*"]);
  const allowed = (targetModelStr: string) =>
    comboTargetPassesKeyModelPolicy({
      apiKey: created.key,
      apiKeyInfo: info,
      requestedModelStr: "executor",
      targetModelStr,
      isModelAllowedForKey: keys.isModelAllowedForKey,
    });
  assert.equal(await allowed("openai/allowed"), true);
  assert.equal(await allowed("openai/blocked"), false);
});

test("a replica does not widen a combo the key is not granted", async (t) => {
  withRole(t, "replica");
  const { created, info } = await roleKey("replica-other-combo", ["other"]);
  const result = await comboTargetPassesKeyModelPolicy({
    apiKey: created.key,
    apiKeyInfo: info,
    requestedModelStr: "executor",
    targetModelStr: "openai/blocked",
    isModelAllowedForKey: keys.isModelAllowedForKey,
  });
  assert.equal(result, false);
});
