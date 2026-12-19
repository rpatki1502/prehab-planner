import { randomUUID } from "node:crypto";
import type { DateTime } from "luxon";
import type { CheckinAgent, Conversation } from "./agents/checkin";
import type { Planner } from "./agents/planner";
import type { Content } from "./content";
import type { Db } from "./db";
import { containsDosing, triage } from "./safety";
import { audit, CHECKIN_TOOLS, loadPatient, runTool, type ToolCall } from "./tools";

export interface Deps {
  db: Db;
  content: Content;
  planner: Planner;
  checkin: CheckinAgent;
  now: () => DateTime;
}

export interface CheckinOutput {
  conversationId: string;
  reply: string;
  toolCalls: ToolCall[];
  triage?: { level: string; reason: string };
  guard?: string;
  usage: { input_tokens: number; output_tokens: number };
  ms: number;
}

export const newConversation = (patientId: string): Conversation => ({ id: randomUUID(), patientId, history: [] });

const WITHHELD =
  "I can't help with medicine changes here, so I've passed your question to your care team. Please don't change any medicine until they reply.";

/**
 * One patient message. Symptom triage runs in code first; the model only sees messages that are not urgent.
 * Whatever the model writes is checked for medication instructions before the patient sees it.
 */
export async function handleCheckin(deps: Deps, conversation: Conversation, message: string): Promise<CheckinOutput> {
  const started = performance.now();
  const ctx = { db: deps.db, content: deps.content, now: deps.now(), patientId: conversation.patientId };
  await loadPatient(deps.db, conversation.patientId);
  await deps.db.query("insert into messages (patient_id, sender, text) values ($1, 'patient', $2)", [conversation.patientId, message]);

  let output: Omit<CheckinOutput, "ms" | "conversationId">;
  const alert = triage(message, deps.content.sample.clinic);
  if (alert) {
    await deps.db.query("insert into inbox (patient_id, urgency, reason) values ($1, $2, $3)", [conversation.patientId, alert.level, `${alert.reason}: "${message.slice(0, 200)}"`]);
    await audit(deps.db, "safety-rules", `triage:${alert.level}`, conversation.patientId, { reason: alert.reason });
    output = { reply: alert.message, toolCalls: [], triage: { level: alert.level, reason: alert.reason }, usage: { input_tokens: 0, output_tokens: 0 } };
  } else {
    const result = await deps.checkin.respond(conversation, message, ctx);
    output = { reply: result.reply, toolCalls: result.toolCalls, usage: result.usage };
    if (result.refused || !result.reply) {
      output.reply = `Sorry, I can't answer that here. Your care team can help on ${deps.content.sample.clinic.careTeamPhone}.`;
    }
    if (containsDosing(output.reply)) {
      const sent = await runTool(CHECKIN_TOOLS, ctx, "message_care_team", { reason: `Medication question (assistant reply withheld): ${message.slice(0, 200)}`, urgency: "normal" });
      await audit(deps.db, "safety-rules", "guard:medication-reply-withheld", conversation.patientId, { withheld: output.reply });
      output = { ...output, reply: WITHHELD, toolCalls: [...output.toolCalls, sent], guard: "A reply with medication instructions was withheld" };
    }
  }
  await deps.db.query("insert into messages (patient_id, sender, text) values ($1, 'assistant', $2)", [conversation.patientId, output.reply]);
  return { ...output, conversationId: conversation.id, ms: Math.round(performance.now() - started) };
}

export async function draftPlan(deps: Deps, patientId: string) {
  const started = performance.now();
  const ctx = { db: deps.db, content: deps.content, now: deps.now(), patientId };
  await loadPatient(deps.db, patientId);
  const result = await deps.planner.draft(ctx);
  const { rows } = await deps.db.query("select * from plans where patient_id = $1 and status = 'draft' order by id desc limit 1", [patientId]);
  const saved = result.toolCalls.some((call) => call.name === "submit_draft_plan" && call.result.ok);
  return { plan: saved ? rows[0] : null, toolCalls: result.toolCalls, usage: result.usage, refused: result.refused, ms: Math.round(performance.now() - started) };
}
