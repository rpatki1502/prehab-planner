import type Anthropic from "@anthropic-ai/sdk";
import type { DateTime } from "luxon";
import { z } from "zod";
import { type Content, tagsFor } from "./content";
import type { Db } from "./db";
import { checkPlan } from "./plan-rules";
import { deidentify, type PatientRow } from "./privacy";

export interface ToolContext {
  db: Db;
  content: Content;
  now: DateTime;
  patientId: string;
}

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export interface ToolCall {
  name: string;
  input: unknown;
  result: ToolResult;
  ms: number;
}

class Rejected extends Error {}

export async function loadPatient(db: Db, id: string): Promise<PatientRow> {
  const { rows } = await db.query<PatientRow>("select * from patients where id = $1", [id]);
  if (!rows[0]) throw new Rejected("No such patient.");
  return rows[0];
}

interface Handler {
  description: string;
  input: z.ZodType;
  run(ctx: ToolContext, input: never): Promise<unknown>;
}

const PlanInput = z.object({
  summary: z.string().describe("Two or three plain sentences for the patient: what the plan is for and when surgery is."),
  items: z
    .array(
      z.object({
        guidance_id: z.string().describe("An id from get_guidance_library"),
        note: z.string().describe("One or two sentences linking this item to this patient, or an empty string"),
      }),
    )
    .min(1),
});

/** Tools for drafting a plan. The model sees a de-identified profile and the reviewed library, nothing else. */
export const PLANNER_TOOLS: Record<string, Handler> = {
  get_patient_profile: {
    description: "The patient's de-identified profile: procedure, days to surgery, risk factors and labs.",
    input: z.object({}),
    run: async (ctx: ToolContext) => deidentify(await loadPatient(ctx.db, ctx.patientId), ctx.now),
  },
  get_guidance_library: {
    description: "The clinician-reviewed guidance library. A plan may contain only these items.",
    input: z.object({}),
    run: async (ctx: ToolContext) =>
      ctx.content.guidance.items.map(({ id, phase, title, text, appliesTo, requiredFor }) => ({ id, phase, title, text, appliesTo, requiredFor })),
  },
  submit_draft_plan: {
    description:
      "Submit the draft plan for clinician review. It is checked against the plan rules; if it fails, the problems are returned so you can fix them and submit again.",
    input: PlanInput,
    run: async (ctx: ToolContext, input: z.infer<typeof PlanInput>) => {
      const patient = await loadPatient(ctx.db, ctx.patientId);
      const check = checkPlan(ctx.content.guidance.items, tagsFor({ riskFactors: patient.risk_factors, procedureTags: patient.procedure_tags }), input.items, input.summary);
      if (!check.ok) throw new Rejected(`The plan was not saved. Fix these and submit again: ${check.problems.join(" ")}`);
      const { rows } = await ctx.db.query<{ id: number }>(
        "insert into plans (patient_id, status, summary, items, drafted_by) values ($1, 'draft', $2, $3, 'assistant') returning id",
        [ctx.patientId, input.summary, JSON.stringify(input.items)],
      );
      return { plan_id: rows[0].id, status: "draft", next: "A clinician reviews it before the patient sees anything." };
    },
  },
};

const CareTeamInput = z.object({
  reason: z.string().describe("What the patient needs, in one sentence"),
  urgency: z.enum(["normal", "urgent"]),
});

/** Tools for answering a patient between visits. Only their approved plan, and a way to reach the care team. */
export const CHECKIN_TOOLS: Record<string, Handler> = {
  get_my_plan: {
    description: "The patient's clinician-approved plan. If none is approved yet, say the care team is still preparing it.",
    input: z.object({}),
    run: async (ctx: ToolContext) => {
      const { rows } = await ctx.db.query<{ id: number; summary: string; items: { guidance_id: string; note: string }[]; reviewed_by: string }>(
        "select id, summary, items, reviewed_by from plans where patient_id = $1 and status = 'approved' order by id desc limit 1",
        [ctx.patientId],
      );
      if (!rows[0]) return { approved: false, message: "No approved plan yet. The care team is still preparing and reviewing it." };
      const library = new Map(ctx.content.guidance.items.map((item) => [item.id, item]));
      return {
        approved: true,
        summary: rows[0].summary,
        items: rows[0].items.map(({ guidance_id, note }) => ({
          title: library.get(guidance_id)?.title,
          phase: library.get(guidance_id)?.phase,
          text: library.get(guidance_id)?.text,
          note,
        })),
      };
    },
  },
  message_care_team: {
    description: "Send the patient's question or concern to the care team: medication questions, new symptoms, or anything the plan doesn't cover.",
    input: CareTeamInput,
    run: async (ctx: ToolContext, input: z.infer<typeof CareTeamInput>) => {
      await ctx.db.query("insert into inbox (patient_id, urgency, reason) values ($1, $2, $3)", [ctx.patientId, input.urgency, input.reason]);
      return { sent: true, reply_expected: input.urgency === "urgent" ? `within ${ctx.content.sample.clinic.urgentCallbackMinutes} minutes` : "within one business day" };
    },
  },
};

// Strict tool schemas accept only these keywords; lengths and limits stay in Zod and run here.
const SCHEMA_KEYS = new Set(["type", "properties", "required", "items", "enum", "const", "anyOf", "description"]);
function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!SCHEMA_KEYS.has(key)) continue;
    out[key] = key === "properties" ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, strictSchema(v)])) : strictSchema(value);
  }
  if (out.type === "object") {
    out.additionalProperties = false;
    out.properties ??= {};
  }
  return out;
}

export function toolDefinitions(tools: Record<string, Handler>): Anthropic.Tool[] {
  return Object.entries(tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    strict: true,
    input_schema: strictSchema(z.toJSONSchema(tool.input)) as Anthropic.Tool.InputSchema,
  }));
}

/** Validate, run and audit one tool call. */
export async function runTool(tools: Record<string, Handler>, ctx: ToolContext, name: string, input: unknown): Promise<ToolCall> {
  const started = performance.now();
  let result: ToolResult;
  const tool = tools[name];
  if (!tool) {
    result = { ok: false, error: `Unknown tool "${name}".` };
  } else {
    const parsed = tool.input.safeParse(input ?? {});
    if (!parsed.success) {
      result = { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    } else {
      try {
        result = { ok: true, data: await tool.run(ctx, parsed.data as never) };
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        result = { ok: false, error: error.message };
      }
    }
  }
  const ms = Math.round(performance.now() - started);
  await audit(ctx.db, "assistant", `tool:${name}`, ctx.patientId, { input, result }, result.ok);
  return { name, input, result, ms };
}

export async function audit(db: Db, actor: string, action: string, patientId: string | null, detail: unknown, ok = true) {
  await db.query("insert into audit_log (actor, action, patient_id, detail, ok) values ($1, $2, $3, $4, $5)", [
    actor,
    action,
    patientId,
    JSON.stringify(detail ?? null),
    ok,
  ]);
}
