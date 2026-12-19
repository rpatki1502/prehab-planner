import { DateTime } from "luxon";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StubCheckin } from "../server/agents/checkin";
import type { CheckinAgent } from "../server/agents/checkin";
import { PLANNER_PROMPT, StubPlanner } from "../server/agents/planner";
import { createApp } from "../server/app";
import { loadContent, tagsFor } from "../server/content";
import { type Db, openDb, resetData } from "../server/db";
import { checkPlan } from "../server/plan-rules";
import { deidentify } from "../server/privacy";
import { containsDosing, triage } from "../server/safety";
import { CHECKIN_TOOLS, loadPatient, PLANNER_TOOLS, runTool, toolDefinitions } from "../server/tools";
import { type Deps, handleCheckin, newConversation } from "../server/turn";

const content = loadContent();
const library = content.guidance.items;
const clinic = content.sample.clinic;
const NOW = DateTime.fromISO("2027-01-12T09:00", { zone: "America/New_York" });

let db: Db;
beforeAll(async () => {
  db = await openDb("");
}, 30_000);
afterAll(() => db.close());
beforeEach(() => resetData(db, content, NOW));

const deps = (checkin: CheckinAgent = new StubCheckin()): Deps => ({ db, content, planner: new StubPlanner(), checkin, now: () => NOW });
const smokerTags = tagsFor({ riskFactors: ["smoker"], procedureTags: [] });
const basic = (ids: string[]) => ids.map((guidance_id) => ({ guidance_id, note: "" }));

describe("plan rules", () => {
  const everyAll = library.filter((i) => i.requiredFor.includes("all")).map((i) => i.id);

  it("accepts a plan with every required item", () => {
    expect(checkPlan(library, smokerTags, basic([...everyAll, "pre-smoking"]), "Getting ready.").ok).toBe(true);
  });

  it("names what is missing, wrong or unsafe", () => {
    const check = checkPlan(
      library,
      smokerTags,
      [...basic(everyAll), { guidance_id: "pre-glucose", note: "" }, { guidance_id: "made-up", note: "" }, { guidance_id: "pre-walking", note: "Take 500 mg before walking." }],
      "",
    );
    expect(check.ok).toBe(false);
    expect(check.missingIds).toEqual(["pre-smoking"]);
    const text = check.problems.join(" ");
    expect(text).toContain('"pre-glucose" does not apply');
    expect(text).toContain('"made-up" is not in the guidance library');
    expect(text).toContain("medication instructions");
    expect(text).toContain("needs a short summary");
  });

  it("requires both before- and after-surgery items", () => {
    const preOnly = library.filter((i) => i.phase === "pre" && i.requiredFor.includes("all")).map((i) => i.id);
    expect(checkPlan(library, ["all"], basic(preOnly), "x").problems.join(" ")).toContain("no after-surgery items");
  });
});

describe("symptom triage in code", () => {
  it.each([
    ["I have chest pain", "emergency"],
    ["I can't catch my breath", "emergency"],
    ["My temperature is 101.8", "urgent"],
    ["temp 38.6 C this morning", "urgent"],
    ["I feel feverish", "urgent"],
    ["my incision is red and draining", "urgent"],
    ["pain and swelling in my calf", "urgent"],
    ["I keep vomiting and can't keep water down", "urgent"],
  ])("%s → %s", (text, level) => {
    expect(triage(text, clinic)?.level).toBe(level);
  });

  it.each(["My temperature was 98.6 this morning", "temp is 37.1", "How far should I walk?", "the incision looks fine"])("%s → not urgent", (text) => {
    expect(triage(text, clinic)).toBeNull();
  });
});

describe("medication instructions are caught", () => {
  it.each(["Take 500 mg of ibuprofen", "You can double your insulin tonight", "take two extra pills", "use 10 units"])("%s", (text) => {
    expect(containsDosing(text)).toBe(true);
  });
  it.each(["Walk for 30 minutes most days", "Eat protein at every meal", "Your surgery is in 24 days"])("not: %s", (text) => {
    expect(containsDosing(text)).toBe(false);
  });
});

describe("privacy", () => {
  it("never gives the model a name, date of birth or phone number", async () => {
    const patient = await loadPatient(db, "pt-1001");
    const profile = deidentify(patient, NOW);
    expect(profile).toMatchObject({ patient_ref: "pt-1001", age_band: "60-69", days_to_surgery: 24 });
    const call = await runTool(PLANNER_TOOLS, { db, content, now: NOW, patientId: "pt-1001" }, "get_patient_profile", {});
    const seenByModel = JSON.stringify(call.result) + PLANNER_PROMPT;
    for (const secret of ["Ellen", "Carter", "1958", "555-0181"]) expect(seenByModel).not.toContain(secret);
  });
});

describe("clinician approval", () => {
  const api = () => createApp(deps());
  const post = (app: ReturnType<typeof api>, path: string, body: unknown = {}) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("a drafted plan reaches the patient only after a clinician approves it", async () => {
    const app = api();
    const ask = async () => {
      const response = await post(app, "/api/patients/pt-1001/checkin", { message: "How much should I walk?" });
      return ((await response.json()) as { reply: string }).reply;
    };
    expect(await ask()).toMatch(/reviewing your plan/);
    const draft = (await (await post(app, "/api/patients/pt-1001/draft-plan")).json()) as { plan: { id: number; status: string } };
    expect(draft.plan.status).toBe("draft");
    expect(await ask()).toMatch(/reviewing your plan/);
    expect((await post(app, `/api/plans/${draft.plan.id}/approve`, { reviewer: "Dr. Test" })).status).toBe(200);
    expect(await ask()).toMatch(/30 minutes/);
    expect((await post(app, `/api/plans/${draft.plan.id}/approve`, { reviewer: "Dr. Test" })).status).toBe(409);
  });

  it("refuses to approve a plan that fails the rules, or without a reviewer", async () => {
    const { rows } = await db.query<{ id: number }>(
      "insert into plans (patient_id, status, summary, items, drafted_by) values ('pt-1001', 'draft', 'x', $1, 'assistant') returning id",
      [JSON.stringify(basic(["post-moving"]))],
    );
    const app = api();
    expect((await post(app, `/api/plans/${rows[0].id}/approve`, {})).status).toBe(400);
    expect((await post(app, `/api/plans/${rows[0].id}/approve`, { reviewer: "Dr. Test" })).status).toBe(422);
  });
});

describe("check-in guards", () => {
  it("withholds a model reply that gives medication instructions, and alerts the care team", async () => {
    const reckless: CheckinAgent = {
      name: "reckless",
      respond: async () => ({ reply: "Sure, take two extra pills tonight.", toolCalls: [], usage: { input_tokens: 0, output_tokens: 0 } }),
    };
    const result = await handleCheckin(deps(reckless), newConversation("pt-1002"), "My knee hurts, what should I do?");
    expect(result.reply).toMatch(/can't help with medicine changes/);
    expect(result.guard).toBeDefined();
    const inbox = await db.query<{ urgency: string }>("select urgency from inbox where patient_id = 'pt-1002'");
    expect(inbox.rows.map((r) => r.urgency)).toEqual(["normal"]);
  });

  it("answers urgent symptoms in code without calling the model", async () => {
    const neverCalled: CheckinAgent = { name: "never", respond: () => Promise.reject(new Error("model should not run")) };
    const result = await handleCheckin(deps(neverCalled), newConversation("pt-1002"), "I have chest pain");
    expect(result.triage?.level).toBe("emergency");
    expect(result.reply).toContain("911");
  });

  it("sends strict tool schemas to Claude", () => {
    const json = JSON.stringify([...toolDefinitions(PLANNER_TOOLS), ...toolDefinitions(CHECKIN_TOOLS)]);
    for (const banned of ["minLength", "maxLength", "minItems", "minimum", "$schema"]) expect(json).not.toContain(`"${banned}"`);
    expect(toolDefinitions(PLANNER_TOOLS).every((t) => t.strict && t.input_schema.additionalProperties === false)).toBe(true);
  });
});
