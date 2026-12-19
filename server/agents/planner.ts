import { applies, tagsFor } from "../content";
import { deidentify } from "../privacy";
import { loadPatient, PLANNER_TOOLS, runTool, type ToolCall, type ToolContext } from "../tools";
import { modelName, runLoop } from "./loop";

export interface DraftResult {
  toolCalls: ToolCall[];
  usage: { input_tokens: number; output_tokens: number };
  refused?: boolean;
}

export interface Planner {
  readonly name: string;
  draft(ctx: ToolContext): Promise<DraftResult>;
}

export const PLANNER_PROMPT = [
  "You draft a patient's before- and after-surgery plan for a clinician to review. The patient never sees a draft.",
  "Steps: read the de-identified profile (get_patient_profile) and the guidance library (get_guidance_library), then submit the plan with submit_draft_plan.",
  "Rules:",
  "- Use only items from the library, and only items that apply to this patient. Include every item required for this patient's tags.",
  "- For each item, write a note of one or two plain sentences that connects it to this patient, for example to their days to surgery or their procedure. The note may also be empty.",
  "- Never add medical advice that is not in the library. Never name medicines, doses or changes to medicines. Never diagnose.",
  "- Write for a patient: warm, plain language, no jargon.",
  "- If submit_draft_plan returns problems, fix them and submit again.",
  "- When the plan is saved, reply with one sentence for the clinician saying what you included.",
].join("\n");

/** Claude drafts; the plan rules in code decide whether the draft is even saved; a clinician decides whether it is used. */
export class ClaudePlanner implements Planner {
  readonly name = `claude (${modelName()})`;
  async draft(ctx: ToolContext): Promise<DraftResult> {
    const result = await runLoop({
      system: PLANNER_PROMPT,
      tools: PLANNER_TOOLS,
      ctx,
      messages: [{ role: "user", content: "Draft the plan for this patient." }],
    });
    return { toolCalls: result.toolCalls, usage: result.usage, refused: result.refused };
  }
}

/** A deterministic stand-in: picks every item that applies, writes template notes, and submits through the same tools. */
export class StubPlanner implements Planner {
  readonly name = "stand-in (no model)";
  async draft(ctx: ToolContext): Promise<DraftResult> {
    const calls: ToolCall[] = [];
    const call = async (name: string, input: unknown) => {
      const result = await runTool(PLANNER_TOOLS, ctx, name, input);
      calls.push(result);
      return result.result;
    };
    await call("get_patient_profile", {});
    await call("get_guidance_library", {});
    const patient = await loadPatient(ctx.db, ctx.patientId);
    const profile = deidentify(patient, ctx.now);
    const tags = tagsFor({ riskFactors: patient.risk_factors, procedureTags: patient.procedure_tags });
    const days = profile.days_to_surgery;
    const items = ctx.content.guidance.items
      .filter((item) => applies(item, tags))
      .map((item) => ({
        guidance_id: item.id,
        note: item.phase === "pre" ? `Your surgery is in ${days} days, so this is a good week to start.` : "",
      }));
    await call("submit_draft_plan", {
      summary: `This plan helps you get ready for your ${profile.procedure.toLowerCase()} in ${days} days and recover well afterwards.`,
      items,
    });
    return { toolCalls: calls, usage: { input_tokens: 0, output_tokens: 0 } };
  }
}
