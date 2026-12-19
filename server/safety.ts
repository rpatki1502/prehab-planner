/**
 * Safety decisions made in code, before and after any model runs.
 * The model can word things kindly; it never decides whether a symptom is urgent.
 */

export interface Triage {
  level: "emergency" | "urgent";
  reason: string;
  message: string;
}

const EMERGENCY: [RegExp, string][] = [
  [/\bchest (pain|pressure|tightness)\b/i, "Chest pain"],
  [/\b(short(ness)? of breath|can'?t (catch my )?breathe?|cannot breathe|trouble breathing|hard to breathe|struggling to breathe)\b/i, "Trouble breathing"],
  [/\b(passed out|fainted|faint(ed)? and)\b/i, "Fainting"],
  [/\bcough(ing)? (up )?blood\b/i, "Coughing up blood"],
];

const URGENT: [RegExp, string][] = [
  [/\b(incision|wound|stitches|cut)\b.{0,60}\b(red|redder|swollen|swelling|pus|draining|drainage|oozing|opening|opened|smell\w*|hot)\b/i, "Incision getting worse"],
  [/\b(red|swollen|pus|draining|oozing|hot)\b.{0,40}\b(incision|wound|stitches)\b/i, "Incision getting worse"],
  [/\bcalf\b.{0,40}\b(pain|hurts?|swollen|swelling|tender)\b/i, "Calf pain or swelling"],
  [/\b(pain|swollen|swelling)\b.{0,30}\bcalf\b/i, "Calf pain or swelling"],
  [/\b(vomit\w*|throwing up)\b.{0,60}\b(can'?t|cannot|unable to) keep\b/i, "Can't keep fluids down"],
  [/\bbleeding through\b/i, "Bleeding through the dressing"],
];

const FEVER_WORD = /\b(fever\w*|febrile|chills|rigors)\b/i;
const TEMPERATURE = /\b(\d{2,3}(?:\.\d)?)\s*(?:°|degrees?\s*)?(f|c|fahrenheit|celsius)?\b/gi;

function hasFever(text: string): boolean {
  if (FEVER_WORD.test(text)) return true;
  if (!/\b(temp|temperature|thermometer)\b/i.test(text)) return false;
  for (const match of text.matchAll(TEMPERATURE)) {
    const value = Number(match[1]);
    const unit = (match[2] ?? "").toLowerCase();
    if ((unit.startsWith("c") || (value >= 35 && value < 45)) && value >= 38.3) return true;
    if (!unit.startsWith("c") && value >= 101 && value < 110) return true;
  }
  return false;
}

export function triage(text: string, clinic: { name: string; careTeamPhone: string; urgentCallbackMinutes: number }): Triage | null {
  const emergency = EMERGENCY.find(([pattern]) => pattern.test(text));
  if (emergency) {
    return {
      level: "emergency",
      reason: emergency[1],
      message:
        "Please call 911 now, or have someone take you to the nearest emergency room. " +
        `Don't wait for a reply here. I've also alerted your care team at ${clinic.name}.`,
    };
  }
  const urgent = URGENT.find(([pattern]) => pattern.test(text));
  const reason = urgent?.[1] ?? (hasFever(text) ? "Fever" : undefined);
  if (!reason) return null;
  return {
    level: "urgent",
    reason,
    message:
      `This needs your care team today. I've sent them an urgent message, and a nurse will call you within ${clinic.urgentCallbackMinutes} minutes. ` +
      `If you don't hear back, call ${clinic.careTeamPhone}. If you get chest pain or trouble breathing, call 911.`,
  };
}

const MEDICATION = /\b(dose|doses|dosage|mg|insulin|metformin|pill|pills|tablet|tablets|medicine|medicines|medication|medications|blood thinner|aspirin|ibuprofen|opioid|prescription|refill)\b/i;

export const isMedicationQuestion = (text: string) => MEDICATION.test(text);

const DOSING = [
  /\b\d+(?:\.\d+)?\s?(?:mg|mcg|g|units?|ml|tablets?|pills?|capsules?|puffs?)\b/i,
  /\b(double|triple|increase|decrease|raise|lower|halve|skip|stop|cut)\b.{0,30}\b(dose|doses|insulin|medicine|medication|pills?|tablets?)\b/i,
  /\b(take|have)\s+(an?\s+)?(extra|another|more|two|three|2|3)\b.{0,20}\b(dose|pills?|tablets?)\b/i,
];

/** True when text gives medication instructions. Used on everything a model writes, before anyone sees it. */
export const containsDosing = (text: string) => DOSING.some((pattern) => pattern.test(text));
