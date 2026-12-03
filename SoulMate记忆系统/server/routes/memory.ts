import { Router } from "express";
import { z } from "zod";
import { BOOTSTRAP_USER_ID } from "../bootstrap.js";
import {
  applyCorrection,
  consolidateEligible,
  listMemories,
  personSchema,
  purgeExpiredTentative,
  retentionStrength,
  retrieveMemories,
} from "../services/memoryService.js";

export const memoryRouter = Router();
const userIdOf = (req: { headers: Record<string, unknown> }) =>
  String(req.headers["x-user-id"] || BOOTSTRAP_USER_ID);

memoryRouter.get("/", async (req, res) => {
  const store = typeof req.query.store === "string" ? req.query.store : undefined;
  const rows = await listMemories(userIdOf(req), store);
  res.json({
    memories: rows.map((m) => ({
      ...m,
      retention: retentionStrength(m.strength, m.stability, m.encodedAt, m.lastAccessAt),
    })),
  });
});

memoryRouter.post("/retrieve", async (req, res) => {
  const body = z
    .object({
      query: z.string().min(1),
      agentId: z.string().optional(),
      mood: z.string().optional(),
      limit: z.number().optional(),
    })
    .parse(req.body);
  const memories = await retrieveMemories({
    userId: userIdOf(req),
    agentId: body.agentId,
    query: body.query,
    mood: body.mood,
    limit: body.limit,
  });
  res.json({ memories });
});

memoryRouter.post("/correct", async (req, res) => {
  const body = z
    .object({
      wrongHint: z.string().min(1),
      correctContent: z.string().min(1),
      agentId: z.string().optional(),
    })
    .parse(req.body);
  await applyCorrection({
    userId: userIdOf(req),
    agentId: body.agentId,
    wrongHint: body.wrongHint,
    correctContent: body.correctContent,
  });
  res.json({ ok: true });
});

memoryRouter.post("/consolidate", async (req, res) => {
  const body = z.object({ agentId: z.string().optional() }).parse(req.body || {});
  const userId = userIdOf(req);
  await consolidateEligible(userId, body.agentId);
  await purgeExpiredTentative(userId);
  res.json({ ok: true });
});

memoryRouter.get("/person", async (req, res) => {
  const schema = await personSchema(userIdOf(req));
  res.json({ schema });
});
