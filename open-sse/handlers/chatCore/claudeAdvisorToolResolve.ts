/**
 * Resolve advisor-tool model names that are router names (alias or combo) to Anthropic ids.
 * The lookup is async (DB-backed alias and combo tables) while the passthrough body builder is
 * sync, so the handler resolves first and hands the result to `normalizeAdvisorToolModels`.
 * Anything that cannot be resolved is left out of the map and the advisor tool is dropped.
 */

import {
  collectUnresolvedAdvisorModels,
  isAnthropicModelId,
  normalizeAdvisorToolModel,
} from "./claudeAdvisorTool.ts";
import { getCombosCached } from "./comboContextCache.ts";

type ComboTargetLike = { modelStr?: string; provider?: string };

function claudeIdOf(candidate: unknown): string | null {
  if (typeof candidate !== "string" || !isAnthropicModelId(candidate)) return null;
  return normalizeAdvisorToolModel(candidate);
}

async function resolveViaAlias(name: string): Promise<string | null> {
  const { resolveModelAliasWithSeedFallback } = await import("@/lib/modelAliasResolver");
  const target = await resolveModelAliasWithSeedFallback(name);
  return target && target !== name ? claudeIdOf(target) : null;
}

async function resolveViaCombo(name: string): Promise<string | null> {
  const { getComboByName } = await import("@/lib/db/combos");
  const { resolveComboTargets } = await import("../../services/combo.ts");
  let combo = await getComboByName(name);
  if (!combo && name.startsWith("combo/")) combo = await getComboByName(name.substring(6));
  if (!combo) return null;
  const all = await getCombosCached();
  const targets = resolveComboTargets(
    combo as unknown as { name: string; models: unknown[] },
    all as unknown as { name: string; models: unknown[] }[]
  ) as ComboTargetLike[];
  // First target, in the combo's own order, that is a native Claude model.
  for (const target of targets) {
    const provider = target.provider ?? target.modelStr?.split("/", 1)[0];
    if (provider !== "claude" && provider !== "anthropic") continue;
    const id = claudeIdOf(target.modelStr);
    if (id) return id;
  }
  return null;
}

/** Map of original advisor model name -> Anthropic id, for the names that could be resolved. */
export async function resolveAdvisorToolModels(
  body: Record<string, unknown>,
  log?: { debug?: (...args: unknown[]) => void } | null
): Promise<Map<string, string> | undefined> {
  const names = collectUnresolvedAdvisorModels(body);
  if (names.length === 0) return undefined;
  const resolved = new Map<string, string>();
  for (const name of names) {
    let id: string | null = null;
    try {
      id = (await resolveViaAlias(name)) ?? (await resolveViaCombo(name));
    } catch (error) {
      log?.debug?.("ADVISOR", `advisor model lookup failed for ${name}: ${String(error)}`);
    }
    if (id) resolved.set(name, id);
    log?.debug?.("ADVISOR", `advisor tool model ${name} -> ${id ?? "dropped"}`);
  }
  return resolved;
}
