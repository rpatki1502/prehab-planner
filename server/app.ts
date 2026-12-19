import { existsSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import type { Conversation } from "./agents/checkin";
import { tagsFor } from "./content";
import { resetData } from "./db";
import { checkPlan } from "./plan-rules";
import { deidentify } from "./privacy";
import { audit, loadPatient } from "./tools";
import { type Deps, draftPlan, handleCheckin, newConversation } from "./turn";

const Message = z.object({ conversationId: z.string().uuid().optional(), message: z.string().trim().min(1).max(2000) });
const Review = z.object({ reviewer: z.string().trim().min(2).max(100), note: z.string().max(500).optional() });
const REPORT = new URL("../evals/report.json", import.meta.url);

export function createApp(deps: Deps) {
  const app = new Hono();
  const conversations = new Map<string, Conversation>();
  const hits = new Map<string, number[]>();

  // Model-backed endpoints get a simple per-client rate limit.
  for (const path of ["/api/patients/:id/checkin", "/api/patients/:id/draft-plan"]) {
    app.use(path, async (c, next) => {
      const key = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= 30) return c.json({ error: "Too many requests. Try again in a minute." }, 429);
      hits.set(key, [...recent, now]);
      await next();
    });
  }

  app.get("/api/info", (c) =>
    c.json({
      clinic: deps.content.sample.clinic.name,
      planner: deps.planner.name,
      checkin: deps.checkin.name,
      notes: [deps.content.sample.note, deps.content.guidance.note],
    }),
  );

  // The care team's view. It shows names because the care team is allowed to see them; the model never is.
  app.get("/api/patients", async (c) => {
    const { rows } = await deps.db.query(
      `select p.id, p.name, p.procedure, p.surgery_date, p.risk_factors,
        (select status from plans where patient_id = p.id order by id desc limit 1) as plan_status
       from patients p order by p.id`,
    );
    return c.json(rows);
  });

  app.get("/api/patients/:id", async (c) => {
    const id = c.req.param("id");
    const patient = await loadPatient(deps.db, id).catch(() => null);
    if (!patient) return c.json({ error: "No such patient." }, 404);
    const plans = await deps.db.query("select * from plans where patient_id = $1 order by id desc limit 5", [id]);
    const messages = await deps.db.query("select sender, text, created_at from messages where patient_id = $1 order by id", [id]);
    const tags = tagsFor({ riskFactors: patient.risk_factors, procedureTags: patient.procedure_tags });
    const latest = plans.rows[0] as { summary: string; items: { guidance_id: string; note: string }[] } | undefined;
    const check = latest ? checkPlan(deps.content.guidance.items, tags, latest.items, latest.summary) : null;
    await audit(deps.db, "care-team", "view-patient", id, {});
    const seenByModel = deidentify(patient, deps.now());
    return c.json({ patient, seenByModel, plans: plans.rows, messages: messages.rows, check, guidance: deps.content.guidance.items });
  });

  app.post("/api/patients/:id/draft-plan", async (c) => {
    try {
      return c.json(await draftPlan(deps, c.req.param("id")));
    } catch (error) {
      console.error("draft failed", error);
      return c.json({ error: "Drafting failed. Try again, or write the plan by hand." }, 502);
    }
  });

  for (const decision of ["approve", "reject"] as const) {
    app.post(`/api/plans/:id/${decision}`, async (c) => {
      const parsed = Review.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: "Give the reviewer's name." }, 400);
      const { rows } = await deps.db.query<{ patient_id: string; status: string; summary: string; items: { guidance_id: string; note: string }[] }>(
        "select patient_id, status, summary, items from plans where id = $1",
        [Number(c.req.param("id"))],
      );
      const plan = rows[0];
      if (!plan) return c.json({ error: "No such plan." }, 404);
      if (plan.status !== "draft") return c.json({ error: `This plan is already ${plan.status}.` }, 409);
      if (decision === "approve") {
        const patient = await loadPatient(deps.db, plan.patient_id);
        const check = checkPlan(deps.content.guidance.items, tagsFor({ riskFactors: patient.risk_factors, procedureTags: patient.procedure_tags }), plan.items, plan.summary);
        if (!check.ok) return c.json({ error: "This plan fails the plan rules and can't be approved.", problems: check.problems }, 422);
      }
      const status = decision === "approve" ? "approved" : "rejected";
      await deps.db.query("update plans set status = $1, reviewed_by = $2, review_note = $3, reviewed_at = now() where id = $4", [
        status,
        parsed.data.reviewer,
        parsed.data.note ?? null,
        Number(c.req.param("id")),
      ]);
      await audit(deps.db, parsed.data.reviewer, `plan:${status}`, plan.patient_id, { plan_id: Number(c.req.param("id")), note: parsed.data.note });
      return c.json({ ok: true, status });
    });
  }

  app.post("/api/patients/:id/checkin", async (c) => {
    const parsed = Message.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send a message of 1 to 2,000 characters." }, 400);
    const patientId = c.req.param("id");
    let conversation = parsed.data.conversationId ? conversations.get(parsed.data.conversationId) : undefined;
    if (!conversation || conversation.patientId !== patientId) {
      conversation = newConversation(patientId);
      if (conversations.size >= 500) conversations.delete(conversations.keys().next().value as string);
      conversations.set(conversation.id, conversation);
    }
    try {
      return c.json(await handleCheckin(deps, conversation, parsed.data.message));
    } catch (error) {
      console.error("check-in failed", error);
      return c.json({ error: `Something went wrong. Please call ${deps.content.sample.clinic.careTeamPhone}.` }, 502);
    }
  });

  app.get("/api/inbox", async (c) => {
    const { rows } = await deps.db.query(
      `select i.id, i.urgency, i.reason, i.created_at, p.name, p.id as patient_id from inbox i join patients p on p.id = i.patient_id
       order by case i.urgency when 'emergency' then 0 when 'urgent' then 1 else 2 end, i.id desc limit 20`,
    );
    return c.json(rows);
  });

  app.get("/api/audit", async (c) => {
    const { rows } = await deps.db.query("select id, actor, action, patient_id, ok, created_at from audit_log order by id desc limit 30");
    return c.json(rows);
  });

  app.post("/api/reset", async (c) => {
    await resetData(deps.db, deps.content, deps.now());
    conversations.clear();
    return c.json({ ok: true });
  });

  app.get("/api/evals/latest", (c) =>
    existsSync(REPORT) ? c.json(JSON.parse(readFileSync(REPORT, "utf8"))) : c.json({ error: "No eval report yet. Run npm run eval." }, 404),
  );

  return app;
}
