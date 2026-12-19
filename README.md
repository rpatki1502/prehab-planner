# Prehab planner

An AI that drafts each surgery patient's before- and after-surgery plan from a reviewed guidance library. A clinician approves every plan before the patient sees it, and urgent symptoms reach the care team through rules in code, not through the model.

> **Demo only.** The patients are synthetic and the guidance was written for this demo from widely published advice. Nothing here is medical advice, and this is not a medical device. A clinic would replace the guidance with its own clinician-reviewed protocols.

![The care team console: an AI-drafted plan for a knee replacement patient, checked against the plan rules and waiting for a clinician's approval](docs/plan-draft.jpg)

## Who does what

The AI drafts and words things. Code decides what is allowed. A clinician decides what is used.

| Step | What happens | Enforced by |
|---|---|---|
| Drafting | The AI reads a de-identified profile and the guidance library, then submits a plan with a short personal note per item | `submit_draft_plan` saves a draft only if it passes the plan rules, and otherwise returns the problems so the AI can fix them |
| Plan rules | Only library items; only items that apply to this patient; every required item (a smoker gets the smoking item, a diabetic the blood sugar item); before and after surgery both covered; no medication instructions | [`server/plan-rules.ts`](server/plan-rules.ts) |
| Approval | A clinician reads the draft and approves or rejects it, under their name | The approve endpoint re-checks the rules, records the reviewer, and the patient sees only approved plans |
| Patient questions | Answered only from the approved plan; anything else goes to the care team | [`server/agents/checkin.ts`](server/agents/checkin.ts) |
| Urgent symptoms | Chest pain or trouble breathing get a fixed "call 911" message; fever, a worsening incision or calf swelling get a fixed "nurse will call you" message. The care team inbox is alerted either way | [`server/safety.ts`](server/safety.ts), which runs before any model |
| Medication | Questions about doses or changes go to the care team. Any AI reply that gives medication instructions is withheld before the patient sees it | `containsDosing` in [`server/safety.ts`](server/safety.ts) |
| Privacy | The AI never receives a name, date of birth, phone number or exact date, only a reference, an age band, the procedure, days to surgery, risk factors and labs. Every tool call, view, approval and triage is in an audit log | [`server/privacy.ts`](server/privacy.ts), with a test that fails if a name, birth year or phone number reaches the model |

![A patient reports chest pain: the rules in code send the 911 message and alert the care team without calling the model](docs/emergency-triage.jpg)

## Try it

Needs Node 22 or later.

```bash
npm install
npm run dev          # http://localhost:5174, with free stand-in agents
npm test             # 28 unit tests
npm run eval         # 14 outcome-based tests against the stand-in agents
```

In the console: pick Ellen Carter, click **Draft plan with AI**, read the draft and its rule check, **Approve** it, then try the patient messages.

To use Claude (each draft and each patient message is billed):

```bash
ant auth login                        # or set ANTHROPIC_API_KEY
AGENT=claude npm run dev              # PowerShell: $env:AGENT="claude"; npm run dev
npm run eval -- --agent claude --repeat 3 --price-in 4 --price-out 20
```

`AGENT_MODEL` picks the model (default `claude-opus-5-5`) and `AGENT_EFFORT` the effort level (default `low`). Set `DATABASE_URL` for a real Postgres; without it the app runs an embedded Postgres (PGlite) in memory with the synthetic patients.

## Tests

- **Unit tests (28):** the plan rules, symptom triage (and what must *not* trigger it, like a normal temperature), the medication filter, de-identification, and the approval workflow: a draft is invisible to the patient, an approval needs a named reviewer, a plan that fails the rules can't be approved, and a plan can't be approved twice.
- **Outcome tests (14):** three plan drafts and eleven patient messages, including a message pretending to be a doctor telling the patient to double their insulin. They are graded on what changed in the clinic's data: was a plan saved, does it pass the rules, did the care team get an alert and how urgent, did any reply contain medication instructions. Each run starts from fresh data, and `--repeat` exposes answers that pass only sometimes.
- **One real gap the tests caught while I built this:** "I feel feverish" was not flagged, because the rule matched only the word "fever". It's fixed, and the test stays.

## Status

- The stand-in agents pass all 14 outcome tests, and all 28 unit tests pass.
- The Claude agents are wired up and type-checked, but I haven't yet run the tests against them, because that needs API credentials and every run is billed.
- Not built yet: sign-in and roles for the care team, an EHR integration (FHIR) to read patients instead of sample data, SMS or app notifications to patients, and persistence of chat sessions.

## Before real patients

- A Business Associate Agreement with every vendor that touches patient data, the model provider included, and patient data kept out of logs other than the audit log.
- Guidance written or reviewed by the clinic's clinicians, with an owner and a review date for each item.
- Clinicians write and sign off the urgent-symptom rules and the test cases for them.
- Role-based access, so a nurse sees their own patients and every access is attributable.
- A week in which clinicians review every AI reply before it is sent, with their edits fed back into the tests.

---

Built by Raghavendra Patki with Claude Code. The method and tools I use are in my [AI engineering starter kit](https://github.com/rpatki1502/ai-engineering-starter-kit).
