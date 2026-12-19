import { PGlite } from "@electric-sql/pglite";
import type { DateTime } from "luxon";
import pg from "pg";
import { type Content, tagsFor } from "./content";
import { checkPlan } from "./plan-rules";

/** The small slice of Postgres the app uses, so it runs on real Postgres or embedded PGlite. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}

export const SCHEMA = `
create table if not exists patients (
  id text primary key,
  name text not null,
  date_of_birth date not null,
  phone text not null,
  procedure text not null,
  procedure_tags text[] not null,
  surgery_date date not null,
  risk_factors text[] not null,
  labs jsonb not null
);
create table if not exists plans (
  id serial primary key,
  patient_id text not null references patients(id),
  status text not null check (status in ('draft', 'approved', 'rejected')),
  summary text not null,
  items jsonb not null,
  drafted_by text not null,
  reviewed_by text,
  review_note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create table if not exists messages (
  id serial primary key,
  patient_id text not null references patients(id),
  sender text not null check (sender in ('patient', 'assistant')),
  text text not null,
  created_at timestamptz not null default now()
);
create table if not exists inbox (
  id serial primary key,
  patient_id text not null references patients(id),
  urgency text not null check (urgency in ('emergency', 'urgent', 'normal')),
  reason text not null,
  created_at timestamptz not null default now()
);
create table if not exists audit_log (
  id serial primary key,
  actor text not null,
  action text not null,
  patient_id text,
  detail jsonb not null,
  ok boolean not null,
  created_at timestamptz not null default now()
);
`;

function wrapPglite(lite: PGlite): Db {
  return {
    query: async (sql, params) => ({ rows: (await lite.query(sql, params)).rows as never[] }),
    close: () => lite.close(),
  };
}

function wrapPool(pool: pg.Pool): Db {
  return {
    query: async (sql, params) => ({ rows: (await pool.query(sql, params)).rows }),
    close: () => pool.end(),
  };
}

/** Real Postgres when DATABASE_URL is set; otherwise an in-memory embedded Postgres (PGlite). */
export async function openDb(url = process.env.DATABASE_URL): Promise<Db> {
  const db = url ? wrapPool(new pg.Pool({ connectionString: url })) : wrapPglite(await PGlite.create());
  for (const statement of SCHEMA.split(";").map((part) => part.trim()).filter(Boolean)) {
    await db.query(statement);
  }
  return db;
}

export const SAMPLE_REVIEWER = "Dr. Ana Ruiz (sample clinician)";

/** Load the synthetic patients. One of them already has a clinician-approved plan, so check-ins can be tried at once. */
export async function resetData(db: Db, content: Content, now: DateTime): Promise<void> {
  await db.query("truncate audit_log, inbox, messages, plans, patients restart identity cascade");
  for (const p of content.sample.patients) {
    await db.query(
      `insert into patients (id, name, date_of_birth, phone, procedure, procedure_tags, surgery_date, risk_factors, labs)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.id, p.name, p.dateOfBirth, p.phone, p.procedure, p.procedureTags, now.plus({ days: p.surgeryInDays }).toISODate(), p.riskFactors, JSON.stringify(p.labs)],
    );
  }
  const approved = content.sample.patients.find((p) => p.id === "pt-1002") ?? content.sample.patients[0];
  const tags = tagsFor(approved);
  const items = content.guidance.items
    .filter((item) => item.appliesTo.some((tag) => tags.includes(tag)))
    .map((item) => ({ guidance_id: item.id, note: "" }));
  const summary = `Plan for ${approved.procedure.toLowerCase()} in ${approved.surgeryInDays} days.`;
  if (!checkPlan(content.guidance.items, tags, items, summary).ok) throw new Error("sample plan fails the plan rules");
  await db.query(
    `insert into plans (patient_id, status, summary, items, drafted_by, reviewed_by, reviewed_at)
     values ($1, 'approved', $2, $3, 'sample data', $4, now())`,
    [approved.id, summary, JSON.stringify(items), SAMPLE_REVIEWER],
  );
}
