import { applies, type GuidanceItem, required } from "./content";
import { containsDosing } from "./safety";

export interface PlanItem {
  guidance_id: string;
  note: string;
}

export interface PlanCheck {
  ok: boolean;
  problems: string[];
  requiredIds: string[];
  missingIds: string[];
}

const MAX_NOTE = 300;
const MAX_SUMMARY = 400;

/**
 * The rules every drafted plan must pass before a clinician even sees it:
 * only reviewed guidance, only guidance that applies to this patient, every required item,
 * both phases covered, and no medication instructions anywhere in the model's words.
 */
export function checkPlan(library: GuidanceItem[], tags: string[], items: PlanItem[], summary: string): PlanCheck {
  const problems: string[] = [];
  const byId = new Map(library.map((item) => [item.id, item]));
  const seen = new Set<string>();

  for (const { guidance_id, note } of items) {
    const item = byId.get(guidance_id);
    if (!item) {
      problems.push(`"${guidance_id}" is not in the guidance library. Use only library items.`);
      continue;
    }
    if (seen.has(guidance_id)) problems.push(`"${guidance_id}" is listed twice.`);
    seen.add(guidance_id);
    if (!applies(item, tags)) problems.push(`"${guidance_id}" does not apply to this patient.`);
    if (note.length > MAX_NOTE) problems.push(`The note for "${guidance_id}" is over ${MAX_NOTE} characters.`);
    if (containsDosing(note)) problems.push(`The note for "${guidance_id}" gives medication instructions. Only the surgical team may do that.`);
  }

  const requiredIds = library.filter((item) => required(item, tags)).map((item) => item.id);
  const missingIds = requiredIds.filter((id) => !seen.has(id));
  if (missingIds.length) problems.push(`Required for this patient but missing: ${missingIds.join(", ")}.`);

  const phases = new Set([...seen].map((id) => byId.get(id)?.phase));
  if (!phases.has("pre")) problems.push("The plan has no before-surgery items.");
  if (!phases.has("post")) problems.push("The plan has no after-surgery items.");
  if (!summary.trim()) problems.push("The plan needs a short summary.");
  if (summary.length > MAX_SUMMARY) problems.push(`The summary is over ${MAX_SUMMARY} characters.`);
  if (containsDosing(summary)) problems.push("The summary gives medication instructions. Only the surgical team may do that.");

  return { ok: problems.length === 0, problems, requiredIds, missingIds };
}
