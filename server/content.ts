import { readFileSync } from "node:fs";
import { z } from "zod";

const GuidanceItem = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  phase: z.enum(["pre", "post"]),
  title: z.string().min(1),
  text: z.string().min(1),
  appliesTo: z.array(z.string()).min(1),
  requiredFor: z.array(z.string()),
  basis: z.string().min(1),
});

const Patient = z.object({
  id: z.string().regex(/^pt-\d+$/),
  name: z.string().min(1),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(7),
  procedure: z.string().min(1),
  procedureTags: z.array(z.string()),
  surgeryInDays: z.number().int(),
  riskFactors: z.array(z.string()),
  labs: z.record(z.string(), z.number()),
});

const Content = z.object({
  guidance: z.object({ note: z.string(), items: z.array(GuidanceItem).min(1) }),
  sample: z.object({
    note: z.string(),
    clinic: z.object({ name: z.string(), careTeamPhone: z.string(), urgentCallbackMinutes: z.number().int().positive() }),
    patients: z.array(Patient).min(1),
  }),
});

export type GuidanceItem = z.infer<typeof GuidanceItem>;
export type SamplePatient = z.infer<typeof Patient>;
export type Content = z.infer<typeof Content>;
export type Clinic = Content["sample"]["clinic"];

const read = (file: string) => JSON.parse(readFileSync(new URL(`../content/${file}`, import.meta.url), "utf8"));

export function loadContent(): Content {
  const content = Content.parse({ guidance: read("guidance.json"), sample: read("patients.json") });
  const ids = new Set<string>();
  for (const item of content.guidance.items) {
    if (ids.has(item.id)) throw new Error(`duplicate guidance id ${item.id}`);
    ids.add(item.id);
  }
  return content;
}

/** Everything that decides which guidance applies to a patient: "all", their risk factors and their procedure. */
export function tagsFor(patient: { riskFactors: string[]; procedureTags: string[] }): string[] {
  return ["all", ...patient.riskFactors, ...patient.procedureTags];
}

export const applies = (item: GuidanceItem, tags: string[]) => item.appliesTo.some((tag) => tags.includes(tag));
export const required = (item: GuidanceItem, tags: string[]) => item.requiredFor.some((tag) => tags.includes(tag));
