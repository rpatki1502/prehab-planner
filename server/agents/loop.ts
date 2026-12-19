import Anthropic from "@anthropic-ai/sdk";
import { runTool, type ToolCall, type ToolContext, toolDefinitions } from "../tools";

export interface LoopResult {
  reply: string;
  toolCalls: ToolCall[];
  usage: { input_tokens: number; output_tokens: number };
  refused?: boolean;
  messages: Anthropic.Beta.BetaMessageParam[];
}

const DEFAULT_MODEL = "claude-opus-5-5";
const FALLBACK_MODELS = ["claude-opus-5", "claude-fable-5", "claude-sonnet-5-5"];
const MAX_TOOL_ROUNDS = 8;

export const modelName = () => process.env.AGENT_MODEL ?? DEFAULT_MODEL;

let client: Anthropic | undefined;

/**
 * The agent loop this code owns. Each tool call goes through runTool, which validates it,
 * enforces the rules and writes the audit log, before the model sees the result.
 */
export async function runLoop(options: {
  system: string;
  tools: Parameters<typeof runTool>[0];
  ctx: ToolContext;
  messages: Anthropic.Beta.BetaMessageParam[];
}): Promise<LoopResult> {
  client ??= new Anthropic();
  const model = modelName();
  const fallbacks = FALLBACK_MODELS.some((prefix) => model.startsWith(prefix))
    ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
    : {};
  const messages = [...options.messages];
  const toolCalls: ToolCall[] = [];
  const usage = { input_tokens: 0, output_tokens: 0 };
  let reply = "";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      system: [{ type: "text", text: options.system, cache_control: { type: "ephemeral" } }],
      tools: toolDefinitions(options.tools),
      output_config: { effort: (process.env.AGENT_EFFORT ?? "low") as "low" | "medium" | "high" },
      messages,
      ...fallbacks,
    });
    usage.input_tokens += response.usage.input_tokens;
    usage.output_tokens += response.usage.output_tokens;
    if (response.stop_reason === "refusal") return { reply: "", toolCalls, usage, refused: true, messages };

    messages.push({ role: "assistant", content: response.content });
    reply = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
    const uses = response.content.filter((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
    if (response.stop_reason !== "tool_use" || uses.length === 0) break;

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const use of uses) {
      const call = await runTool(options.tools, options.ctx, use.name, use.input);
      toolCalls.push(call);
      results.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: JSON.stringify(call.result.ok ? call.result.data : { error: call.result.error }),
        is_error: !call.result.ok,
      });
    }
    messages.push({ role: "user", content: results });
  }
  return { reply, toolCalls, usage, messages };
}
