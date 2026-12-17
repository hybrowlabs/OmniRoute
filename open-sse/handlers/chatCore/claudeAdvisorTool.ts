/**
 * Anthropic's advisor server tool (`advisor_20260301`) carries its own `model`. Claude Code
 * fills it with the model name the client was configured with, which behind OmniRoute is an
 * alias such as `claude-opus-5.5` or `claude/claude-opus-5-5`, or a router combo name such as
 * `intelligent-planner`. Anthropic only accepts its own ids (`claude-opus-5-5`) and rejects the
 * whole request with a 400 (`tools.N.model: ... `) otherwise.
 */

/** Map an OmniRoute-style Claude model name to Anthropic's id; other names pass through. */
export function normalizeAdvisorToolModel(model: string): string {
  const name = model.trim().replace(/^[^/]+\/(?=claude-)/, "");
  if (!name.startsWith("claude-")) return model;
  return name.replace(/(\d)\.(\d)/g, "$1-$2");
}

/** True when the (normalized) name is an Anthropic model id the upstream can accept. */
export function isAnthropicModelId(model: string): boolean {
  return normalizeAdvisorToolModel(model).startsWith("claude-");
}

function isAdvisorTool(tool: unknown): tool is Record<string, unknown> {
  return (
    !!tool &&
    typeof tool === "object" &&
    typeof (tool as Record<string, unknown>).type === "string" &&
    ((tool as Record<string, unknown>).type as string).startsWith("advisor_")
  );
}

/**
 * Advisor model names in the body that are not Anthropic ids (router combo names and aliases).
 * The caller may resolve them (async lookup) and pass the result to `normalizeAdvisorToolModels`.
 */
export function collectUnresolvedAdvisorModels(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.tools)) return [];
  const names = new Set<string>();
  for (const tool of body.tools) {
    if (!isAdvisorTool(tool) || typeof tool.model !== "string") continue;
    if (!isAnthropicModelId(tool.model)) names.add(tool.model);
  }
  return [...names];
}

/**
 * Replace every advisor tool in a Messages API body with a copy carrying Anthropic's model id.
 * A name that is not an Anthropic id is looked up in `resolved` (original name -> id, built from
 * the router's alias and combo tables); when it cannot be resolved the advisor tool is dropped,
 * because forwarding it would fail the whole request. The tools array and its objects are shared
 * with the caller's request (combo fallbacks and the semantic cache reuse it), so they are copied
 * rather than edited in place.
 */
export function normalizeAdvisorToolModels(
  body: Record<string, unknown>,
  resolved?: ReadonlyMap<string, string>
): void {
  if (!Array.isArray(body.tools)) return;
  let dropped = false;
  const tools = body.tools.flatMap((tool) => {
    if (!isAdvisorTool(tool)) return [tool];
    if (typeof tool.model !== "string") return [tool];
    let model = normalizeAdvisorToolModel(tool.model);
    if (!model.startsWith("claude-")) {
      const alt = resolved?.get(tool.model);
      if (!alt || !isAnthropicModelId(alt)) {
        dropped = true;
        return [];
      }
      model = normalizeAdvisorToolModel(alt);
    }
    return [model === tool.model ? tool : { ...tool, model }];
  });
  if (!dropped) {
    body.tools = tools;
    return;
  }
  if (tools.length > 0) {
    body.tools = tools;
  } else {
    // An empty tools array with a tool_choice is its own 400; leave neither behind.
    delete body.tools;
    delete body.tool_choice;
  }
}
