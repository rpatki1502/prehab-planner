import { serve } from "@hono/node-server";
import { DateTime } from "luxon";
import { ClaudeCheckin, StubCheckin } from "./agents/checkin";
import { ClaudePlanner, StubPlanner } from "./agents/planner";
import { createApp } from "./app";
import { loadContent } from "./content";
import { openDb, resetData } from "./db";

const content = loadContent();
const db = await openDb();
const now = () => DateTime.now();
if (!process.env.DATABASE_URL) await resetData(db, content, now());

// AGENT=claude uses the Claude API (credentials from `ant auth login` or ANTHROPIC_API_KEY).
const useClaude = process.env.AGENT === "claude";
const planner = useClaude ? new ClaudePlanner() : new StubPlanner();
const checkin = useClaude ? new ClaudeCheckin() : new StubCheckin();

// API_PORT, not PORT: dev tools often set PORT for the web server, and the two must not collide.
const port = Number(process.env.API_PORT ?? 8788);
serve({ fetch: createApp({ db, content, planner, checkin, now }).fetch, port }, () => {
  console.log(`Prehab planner API on http://localhost:${port} (planner: ${planner.name})`);
});
