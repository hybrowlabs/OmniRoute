import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Hybrow role-specific images bake OMNIROUTE_DEPLOYMENT_ROLE (primary | replica) into the final
// image. Upstream 3.8.55 builds every runtime stage from `runtime-os` (Wolfi), not from the
// Debian `base` stage, so an ENV set on `base` never reaches the shipped image. This guard fails
// if the role ARG/ENV is outside the runtime stages, or if the bundled Claude CLI pin drifts.

const dockerfile = readFileSync(new URL("../../../Dockerfile", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n"
);

function stages(text) {
  const out = new Map();
  let current = null;
  for (const line of text.split("\n")) {
    const from = /^FROM\s+\S+(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      current = from[1] ?? `anonymous-${out.size}`;
      out.set(current, { parent: line.split(/\s+/)[1], lines: [] });
    } else if (current) {
      out.get(current).lines.push(line);
    }
  }
  return out;
}

function rootStageOf(map, name) {
  let cur = name;
  const seen = new Set();
  while (map.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const parent = map.get(cur).parent;
    if (!map.has(parent)) return cur;
    cur = parent;
  }
  return cur;
}

test("OMNIROUTE_DEPLOYMENT_ROLE is declared in runner-base, which every shipped stage inherits", () => {
  const map = stages(dockerfile);
  const base = map.get("runner-base");
  assert.ok(base, "runner-base stage missing");
  assert.ok(
    base.lines.some((l) => /^ARG OMNIROUTE_DEPLOYMENT_ROLE=primary$/.test(l)),
    "runner-base must declare ARG OMNIROUTE_DEPLOYMENT_ROLE=primary"
  );
  assert.ok(
    base.lines.some((l) => /^ENV OMNIROUTE_DEPLOYMENT_ROLE=\$\{OMNIROUTE_DEPLOYMENT_ROLE\}$/.test(l)),
    "runner-base must bake ENV OMNIROUTE_DEPLOYMENT_ROLE"
  );
  for (const shipped of ["runner-web", "runner-cli-core", "runner-cli-no-docker", "runner-cli"]) {
    let cur = shipped;
    const chain = [];
    while (map.has(cur) && !chain.includes(cur)) {
      chain.push(cur);
      cur = map.get(cur).parent;
    }
    assert.ok(chain.includes("runner-base"), `${shipped} must inherit runner-base (chain: ${chain})`);
  }
  assert.notEqual(
    rootStageOf(map, "runner-base"),
    "base",
    "if runner-base is built from base again, the role may live in either stage"
  );
});

test("the role is not set only on the builder-side base stage", () => {
  const map = stages(dockerfile);
  const baseHasRole = map.get("base")?.lines.some((l) => /OMNIROUTE_DEPLOYMENT_ROLE/.test(l));
  const runnerHasRole = map
    .get("runner-base")
    ?.lines.some((l) => /^ENV OMNIROUTE_DEPLOYMENT_ROLE=/.test(l));
  assert.ok(runnerHasRole, "role ENV must be present in runner-base");
  assert.ok(!baseHasRole, "role ARG/ENV on the Debian base stage is dead weight; keep one source");
});

test("bundled Claude CLI stays on the Hybrow-pinned 2.1.308 and Codex on 0.165.0", () => {
  assert.match(dockerfile, /@anthropic-ai\/claude-code@2\.1\.308\b/);
  assert.doesNotMatch(dockerfile, /@anthropic-ai\/claude-code@2\.1\.260\b/);
  assert.match(dockerfile, /@openai\/codex@0\.165\.0\b/);
});

test("runner-base installs bash and GNU coreutils for replica sync-sidecar on Wolfi", () => {
  const map = stages(dockerfile);
  const base = map.get("runner-base");
  assert.ok(base, "runner-base stage missing");
  const apkLines = base.lines.filter((l) => /\bapk\s+add\b/.test(l)).join(" ");
  assert.match(apkLines, /\bbash\b/, "runner-base must install bash for sync-sidecar");
  assert.match(apkLines, /\bcoreutils\b/, "runner-base must install coreutils for GNU date +%3N");
});
