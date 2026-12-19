import type { DateTime } from "luxon";

export interface PatientRow {
  id: string;
  name: string;
  date_of_birth: string | Date;
  phone: string;
  procedure: string;
  procedure_tags: string[];
  surgery_date: string | Date;
  risk_factors: string[];
  labs: Record<string, number>;
}

function ageOn(dateOfBirth: string | Date, now: DateTime): number {
  const dob = new Date(dateOfBirth);
  const [year, month, day] = [dob.getUTCFullYear(), dob.getUTCMonth() + 1, dob.getUTCDate()];
  const birthdayPassed = now.month > month || (now.month === month && now.day >= day);
  return now.year - year - (birthdayPassed ? 0 : 1);
}

/**
 * What the model may see about a patient: no name, date of birth, phone or exact dates.
 * Only the facts the plan depends on, under an opaque reference.
 */
export function deidentify(patient: PatientRow, now: DateTime) {
  const decade = Math.floor(ageOn(patient.date_of_birth, now) / 10) * 10;
  const surgery = new Date(patient.surgery_date);
  const today = Date.UTC(now.year, now.month - 1, now.day);
  const daysToSurgery = Math.round((Date.UTC(surgery.getUTCFullYear(), surgery.getUTCMonth(), surgery.getUTCDate()) - today) / 86_400_000);
  return {
    patient_ref: patient.id,
    age_band: `${decade}-${decade + 9}`,
    procedure: patient.procedure,
    procedure_tags: patient.procedure_tags,
    days_to_surgery: daysToSurgery,
    risk_factors: patient.risk_factors,
    labs: patient.labs,
  };
}
