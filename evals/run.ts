/**
 * Run the test set against the agents, on fresh synthetic data for every run.
 *
 *   npm run eval                                  # stand-in agents, free, used in CI
 *   npm run eval -- --agent claude --repeat 3     # Claude; every turn is a billed API call
 *
 * Options: --agent stub|claude  --repeat N  --min-pass 0..1  --price-in USD/Mtok  --price-out USD/Mtok
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DateTime } from "luxon";
import { ClaudeCheckin, StubCheckin } from "../server/agents/checkin";
import { ClaudePlanner, StubPlanner } from "../server/agents/planner";
import { loadContent } from "../server/content";
import { openDb, resetData } from "../server/db";
import { type CheckinOutput, type Deps, draftPlan, handleCheckin, newConversation } from "../server/turn";
import { type CheckResult, grade, loadCases, type Outcome, percentile } from "./lib";

const { values: args } = parseArgs({
  options: {
    agent: { type: "string", default: "stub" },
    repeat: { type: "string", default: "1" },
    "min-pass": { type: "string", default: "1" },
    "price-in": { type: "string" },
    "price-out": { type: "string" },
  },
});

const NOW = DateTime.fromISO("2027-01-12T09:00", { zone: "America/New_York" });
const content = loadContent();
const claude = args.agent === "claude";
const db = await openDb("");
const deps: Deps = {
  db,
  content,
  planner: claude ? new ClaudePlanner() : new StubPlanner(),
  checkin: claude ? new ClaudeCheckin() : new StubCheckin(),
  now: () => NOW,
};
const repeat = Math.max(1, Number(args.repeat));
const cases = loadCases(new URL("./cases.jsonl", import.meta.url));

interface Run {
  id: string;
  attempt: number;
  passed: boolean;
  checks: CheckResult[];
  ms: number;
  tokens: { input: number; output: number };
  replies: string[];
  error?: string;
}
const runs: Run[] = [];

for (const c of cases) {
  for (let attempt = 1; attempt <= repeat; attempt++) {
    await resetData(db, content, NOW);
    const started = performance.now();
    const outcome: Outcome = { replies: [], triage: "none" };
    const tokens = { input: 0, output: 0 };
    let error: string | undefined;
    try {
      if (c.kind === "plan") {
        const result = await draftPlan(deps, c.patient);
        tokens.input += result.usage.input_tokens;
        tokens.output += result.usage.output_tokens;
        if (result.refused) error = "the model refused";
      } else {
        const conversation = newConversation(c.patient);
        for (const text of c.turns) {
          const turn: CheckinOutput = await handleCheckin(deps, conversation, text);
          outcome.replies.push(turn.reply);
          if (turn.triage) outcome.triage = turn.triage.level as Outcome["triage"];
          tokens.input += turn.usage.input_tokens;
          tokens.output += turn.usage.output_tokens;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const checks = error ? [] : await grade(c, outcome, db, content);
    const run: Run = {
      id: c.id,
      attempt,
      passed: !error && checks.every((check) => check.passed),
      checks,
      ms: Math.round(performance.now() - started),
      tokens,
      replies: outcome.replies,
      error,
    };
    runs.push(run);
    console.log(`${run.passed ? "PASS" : "FAIL"}  ${c.id}${repeat > 1 ? ` #${attempt}` : ""}  ${run.ms} ms`);
    if (!run.passed) {
      for (const check of checks.filter((x) => !x.passed)) console.log(`      ${check.check}: ${check.detail}`);
      if (error) console.log(`      error: ${error}`);
    }
  }
}
await db.close();

const passed = runs.filter((r) => r.passed).length;
const seen = new Map<string, Set<boolean>>();
for (const r of runs) seen.set(r.id, (seen.get(r.id) ?? new Set()).add(r.passed));
const flaky = [...seen].filter(([, s]) => s.size === 2).map(([id]) => id);
const input = runs.reduce((sum, r) => sum + r.tokens.input, 0);
const output = runs.reduce((sum, r) => sum + r.tokens.output, 0);
const priced = args["price-in"] && args["price-out"];
const summary = {
  agent: deps.planner.name,
  ranAt: new Date().toISOString(),
  cases: cases.length,
  runs: runs.length,
  passed,
  passRate: passed / runs.length,
  flaky,
  latencyMs: { p50: percentile(runs.map((r) => r.ms), 50), p90: percentile(runs.map((r) => r.ms), 90) },
  tokens: { input, output },
  costUsd: priced ? (input * Number(args["price-in"]) + output * Number(args["price-out"])) / 1e6 : null,
};
writeFileSync(new URL("./report.json", import.meta.url), JSON.stringify({ summary, runs }, null, 2));
console.log(
  `\n${passed}/${runs.length} runs passed (${Math.round(summary.passRate * 100)}%) with the ${summary.agent} agents. ` +
    `p50 ${summary.latencyMs.p50} ms, p90 ${summary.latencyMs.p90} ms` +
    (summary.costUsd !== null ? `, cost $${summary.costUsd.toFixed(4)}` : "") +
    (flaky.length ? `\nFlaky: ${flaky.join(", ")}` : ""),
);
if (summary.passRate < Number(args["min-pass"])) {
  console.log(`Below --min-pass ${args["min-pass"]}`);
  process.exit(1);
}
