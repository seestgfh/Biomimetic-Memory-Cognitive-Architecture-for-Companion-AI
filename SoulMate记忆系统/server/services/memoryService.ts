import { prisma } from "../db.js";
import { chatCompletion } from "./aiGateway.js";
import {
  MEMORY_ARCHITECTURE_PROMPT,
  MEMORY_ENCODER_PROMPT,
  MEMORY_RUNTIME_CARD,
} from "./memoryArchitecture.js";

const STM_CAPACITY = 7;
const MAX_RETRIEVE = 10;
const TENTATIVE_TTL_HOURS = 72;
const WEAK_PURGE_R = 0.08;

export type MemoryKind = "semantic" | "episodic" | "flashbulb" | "procedural" | "priming";
export type MemoryStore = "sensory" | "stm" | "ltm";
export type MemoryTrack = "explicit" | "implicit";
export type MemoryStage = "tentative" | "durable";
export type MemoryCategory =
  | "nickname"
  | "preference"
  | "boundary"
  | "plan"
  | "milestone"
  | "feeling"
  | "habit"
  | "fact"
  | "other";

export type RetrievedMemory = {
  id: string;
  kind: string;
  store: string;
  stage: string;
  category: string;
  content: string;
  gist: string | null;
  strength: number;
  retention: number;
  confidence: number;
  salience: number;
  status: "active_recall" | "recognition" | "partial" | "inference";
  sourceNote: string | null;
  emotion: string | null;
  speakHint: string;
};

type EncodeItem = {
  content: string;
  gist?: string;
  kind: MemoryKind;
  category: MemoryCategory;
  track: MemoryTrack;
  cues: string;
  themes?: string;
  sourceNote: string;
  emotion?: string;
  valence?: number;
  arousal?: number;
  salience?: number;
  rememberFlag?: boolean;
  stage?: MemoryStage;
  confidence?: number;
};

const MUNDANE =
  /^(你好|嗨|哈喽|在吗|在不在|早上好|晚安|嗯+|哦+|噢+|哈哈+|嘿嘿+|呵呵+|好的|ok|okay|谢谢|拜拜|再见|？|\?|。)+$/i;

/** Ebbinghaus: R = e^(-Δt / S) */
export function retentionStrength(
  strength: number,
  stability: number,
  encodedAt: Date,
  lastAccessAt?: Date | null
) {
  const anchor = lastAccessAt || encodedAt;
  const deltaHours = Math.max(0, (Date.now() - anchor.getTime()) / 36e5);
  const s = Math.max(0.15, stability);
  const r = Math.exp(-deltaHours / (s * 24));
  return Math.max(0, Math.min(1, strength * r));
}

/** CJK-aware tokens: words + character bigrams for better recall */
function tokenize(text: string): string[] {
  const raw = text.toLowerCase();
  const parts = raw
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const out = new Set<string>();
  for (const p of parts) {
    if (p.length > 1) out.add(p);
    // bigrams for Chinese continuous strings
    if (/[\u4e00-\u9fff]/.test(p)) {
      for (let i = 0; i < p.length - 1; i++) out.add(p.slice(i, i + 2));
      if (p.length === 1) out.add(p);
    }
  }
  return [...out];
}

function cueScore(cues: string, content: string, query: string): number {
  const q = tokenize(query);
  if (!q.length) return 0;
  const bag = new Set([...tokenize(cues), ...tokenize(content)]);
  let hit = 0;
  for (const t of q) if (bag.has(t)) hit++;
  // soft length prior so short distinctive cues (昵称) aren't drowned
  return hit / Math.max(3, Math.min(q.length, 12));
}

function themeOverlap(themes: string, query: string): number {
  const t = tokenize(themes);
  if (!t.length) return 0;
  const q = new Set(tokenize(query));
  let hit = 0;
  for (const x of t) if (q.has(x)) hit++;
  return hit / t.length;
}

function isMundane(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return true;
  if (MUNDANE.test(t)) return true;
  if (t.length <= 4 && !/(叫|喜欢|怕|讨厌|记|爱|约)/.test(t)) return true;
  return false;
}

function explicitRemember(text: string): boolean {
  return /(记住|记得住|别忘|请记住|记一下|记着)/.test(text);
}

function classifyKind(content: string, emotion?: string | null, arousal = 0): MemoryKind {
  const e = (emotion || "").toLowerCase();
  if (
    arousal >= 0.75 ||
    /爱你|告白|第一次|纪念日|求婚|分手|大吵|订婚/.test(content) ||
    ["ecstatic", "devastated", "flash", "grief", "euphoric"].includes(e)
  ) {
    return "flashbulb";
  }
  if (/叫我|称呼|喜欢|讨厌|过敏|不要|偏好|雷/.test(content)) return "semantic";
  if (/总是|每次|习惯|口头禅/.test(content)) return "procedural";
  return "episodic";
}

function classifyCategory(content: string, kind: MemoryKind): MemoryCategory {
  if (/叫我|称呼|昵称|喊我/.test(content)) return "nickname";
  if (/不要|别|边界|讨厌.*碰|隐私/.test(content)) return "boundary";
  if (/喜欢|爱吃|想要|偏好|安利/.test(content)) return "preference";
  if (/明天|周末|计划|一起|约/.test(content)) return "plan";
  if (kind === "flashbulb" || /纪念|第一次|告白/.test(content)) return "milestone";
  if (/心情|难过|开心|焦虑|想你/.test(content)) return "feeling";
  if (/习惯|总是|每天/.test(content)) return "habit";
  if (kind === "semantic") return "fact";
  return "other";
}

function extractCues(content: string): string {
  return tokenize(content).slice(0, 18).join(" ");
}

function mergeCues(a: string, b: string) {
  return [...new Set([...tokenize(a), ...tokenize(b)])].slice(0, 24).join(" ");
}

function clamp01(n: number) {
  return Math.max(0, Math.min(1, n));
}

function estimateSalience(item: Partial<EncodeItem>, userText: string): number {
  let s = item.salience ?? 0.4;
  if (item.rememberFlag || explicitRemember(userText)) s = Math.max(s, 0.92);
  if (item.kind === "flashbulb") s = Math.max(s, 0.9);
  if (item.category === "nickname" || item.category === "boundary") s = Math.max(s, 0.85);
  if (item.category === "preference") s = Math.max(s, 0.72);
  if (Math.abs(item.valence ?? 0) > 0.6) s = Math.max(s, 0.7);
  if ((item.arousal ?? 0) > 0.7) s = Math.max(s, 0.8);
  return clamp01(s);
}

function speakHintFor(status: RetrievedMemory["status"], confidence: number): string {
  if (status === "active_recall" && confidence >= 0.7) {
    return "自然当作已知；可具体提及，不要报数据。";
  }
  if (status === "recognition" || (status === "partial" && confidence >= 0.45)) {
    return "用「好像」「记得你提过」含糊提起，邀请对方确认。";
  }
  if (status === "partial") {
    return "只保留 gist 感觉，承认记不清细节。";
  }
  return "当作直觉猜测，勿断言共同经历。";
}

export async function encodeFromTurn(opts: {
  userId: string;
  agentId?: string | null;
  chatId?: string | null;
  userText: string;
  assistantText: string;
  emotion?: string;
  provider?: string;
  model?: string;
}) {
  if (isMundane(opts.userText) && !explicitRemember(opts.userText)) {
    await decaySensoryNoise(opts.userId);
    return { encoded: 0, skipped: "mundane" as const };
  }

  const summary = await summarizeForEncoding(opts);
  const items = (summary.length ? summary : heuristicChunks(opts.userText, opts.assistantText))
    .map((item) => enrichItem(item, opts.userText))
    .filter((item) => (item.salience ?? 0) >= 0.35 || item.rememberFlag);

  let encoded = 0;
  for (const item of items) {
    await upsertTrace({
      userId: opts.userId,
      agentId: opts.agentId,
      chatId: opts.chatId,
      store: "stm",
      track: item.track,
      kind: item.kind,
      category: item.category,
      stage: item.stage || "tentative",
      content: item.content,
      gist: item.gist || item.content.slice(0, 40),
      cues: item.cues,
      themes: item.themes || "",
      sourceNote: item.sourceNote,
      emotion: item.emotion || opts.emotion || null,
      valence: item.valence ?? 0,
      arousal: item.arousal ?? 0.2,
      salience: item.salience ?? 0.5,
      rememberFlag: !!item.rememberFlag,
      confidence: item.confidence ?? 0.7,
      strength:
        item.kind === "flashbulb" ? 0.95 : item.stage === "durable" ? 0.82 : 0.62,
      stability:
        item.kind === "flashbulb" ? 4 : item.category === "nickname" ? 3.2 : item.stage === "durable" ? 2.2 : 1,
    });
    encoded++;
  }

  await enforceWorkingMemoryLimit(opts.userId, opts.agentId);
  await consolidateEligible(opts.userId, opts.agentId);
  await purgeExpiredTentative(opts.userId);
  return { encoded, skipped: null };
}

function enrichItem(item: EncodeItem, userText: string): EncodeItem {
  const kind = (["semantic", "episodic", "flashbulb", "procedural", "priming"].includes(item.kind)
    ? item.kind
    : classifyKind(item.content, item.emotion, item.arousal ?? 0)) as MemoryKind;
  const category = (item.category || classifyCategory(item.content, kind)) as MemoryCategory;
  const rememberFlag = !!(item.rememberFlag || explicitRemember(userText));
  const salience = estimateSalience({ ...item, kind, category, rememberFlag }, userText);
  const stage: MemoryStage =
    item.stage === "durable" ||
    rememberFlag ||
    salience >= 0.8 ||
    kind === "flashbulb" ||
    category === "nickname" ||
    category === "boundary"
      ? "durable"
      : "tentative";
  return {
    ...item,
    kind,
    category,
    rememberFlag,
    salience,
    stage,
    cues: item.cues || extractCues(item.content),
    gist: item.gist || item.content.slice(0, 48),
    confidence: clamp01(item.confidence ?? (stage === "durable" ? 0.85 : 0.55)),
    valence: Math.max(-1, Math.min(1, item.valence ?? 0)),
    arousal: clamp01(item.arousal ?? (kind === "flashbulb" ? 0.85 : 0.25)),
  };
}

async function summarizeForEncoding(opts: {
  userText: string;
  assistantText: string;
  provider?: string;
  model?: string;
}): Promise<EncodeItem[]> {
  try {
    const raw = await chatCompletion({
      provider: opts.provider || "openai",
      model: opts.model || "gpt-4o-mini",
      system: MEMORY_ENCODER_PROMPT,
      messages: [
        {
          role: "user",
          content: `用户：${opts.userText}\n伴侣：${opts.assistantText}`,
        },
      ],
    });
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]) as EncodeItem[];
    return parsed
      .filter((x) => x?.content && !isMundane(String(x.content)))
      .slice(0, 3)
      .map((x) => ({
        content: String(x.content).slice(0, 500),
        gist: x.gist ? String(x.gist).slice(0, 120) : undefined,
        kind: x.kind,
        category: x.category,
        track: x.track === "implicit" ? "implicit" : "explicit",
        cues: String(x.cues || extractCues(x.content)).slice(0, 240),
        themes: x.themes ? String(x.themes).slice(0, 160) : "",
        sourceNote: String(x.sourceNote || `用户：「${opts.userText.slice(0, 80)}」`).slice(0, 240),
        emotion: x.emotion,
        valence: typeof x.valence === "number" ? x.valence : 0,
        arousal: typeof x.arousal === "number" ? x.arousal : 0.2,
        salience: typeof x.salience === "number" ? x.salience : undefined,
        rememberFlag: !!x.rememberFlag,
        stage: x.stage === "durable" ? "durable" : "tentative",
        confidence: typeof x.confidence === "number" ? x.confidence : undefined,
      }));
  } catch {
    return [];
  }
}

function heuristicChunks(userText: string, _assistantText: string): EncodeItem[] {
  if (isMundane(userText) && !explicitRemember(userText)) return [];
  const out: EncodeItem[] = [];

  const nick = userText.match(/(?:叫我|喊我|称呼我)\s*([^\s，。！？,.!]{1,12})/);
  if (nick) {
    out.push({
      content: `用户希望被称呼为「${nick[1]}」`,
      gist: `称呼：${nick[1]}`,
      kind: "semantic",
      category: "nickname",
      track: "explicit",
      cues: extractCues(`称呼 ${nick[1]} 叫我`),
      themes: "identity nickname",
      sourceNote: "用户称呼声明",
      salience: 0.92,
      stage: "durable",
      rememberFlag: true,
      confidence: 0.95,
      valence: 0.4,
      arousal: 0.35,
    });
  }

  const pref = userText.match(
    /((?:我)?(?:喜欢|爱|讨厌|害怕|不想|不要)[^。！？\n]{1,40})/
  );
  if (pref) {
    const boundary = /不要|讨厌|害怕|别/.test(pref[1]);
    out.push({
      content: pref[1].trim(),
      gist: pref[1].trim().slice(0, 40),
      kind: "semantic",
      category: boundary ? "boundary" : "preference",
      track: "explicit",
      cues: extractCues(pref[1]),
      themes: boundary ? "boundary" : "preference",
      sourceNote: "用户偏好/边界",
      salience: boundary ? 0.88 : 0.75,
      stage: "durable",
      valence: boundary ? -0.4 : 0.35,
      arousal: 0.4,
      confidence: 0.8,
    });
  }

  if (explicitRemember(userText)) {
    out.push({
      content: userText.replace(/请?记住[：:]?/, "").trim().slice(0, 200) || userText.slice(0, 200),
      gist: userText.slice(0, 40),
      kind: classifyKind(userText),
      category: classifyCategory(userText, classifyKind(userText)),
      track: "explicit",
      cues: extractCues(userText),
      sourceNote: "用户明确要求记住",
      rememberFlag: true,
      salience: 0.95,
      stage: "durable",
      confidence: 0.9,
      arousal: 0.5,
    });
  }

  // Only keep a weak episodic if nothing else and message is substantial + affective
  if (!out.length && userText.trim().length > 18 && /(开心|难过|想你|今天|爱)/.test(userText)) {
    out.push({
      content: userText.trim().slice(0, 160),
      gist: userText.trim().slice(0, 40),
      kind: "episodic",
      category: "feeling",
      track: "explicit",
      cues: extractCues(userText),
      sourceNote: "用户情绪片段",
      salience: 0.48,
      stage: "tentative",
      confidence: 0.5,
      valence: /难过|伤心|崩溃/.test(userText) ? -0.5 : 0.35,
      arousal: 0.45,
    });
  }

  return out.slice(0, 3);
}

async function upsertTrace(data: {
  userId: string;
  agentId?: string | null;
  chatId?: string | null;
  store: MemoryStore;
  track: MemoryTrack;
  kind: MemoryKind;
  category: MemoryCategory;
  stage: MemoryStage;
  content: string;
  gist: string;
  cues: string;
  themes: string;
  sourceNote: string | null;
  emotion: string | null;
  valence: number;
  arousal: number;
  salience: number;
  rememberFlag: boolean;
  confidence: number;
  strength: number;
  stability: number;
}) {
  const recent = await prisma.memoryTrace.findMany({
    where: { userId: data.userId, repressed: false },
    orderBy: { updatedAt: "desc" },
    take: 60,
  });

  // Relearning / proactive merge of similar traces
  const similar = recent.find((m) => {
    const score = Math.max(
      cueScore(m.cues, m.content, data.content),
      cueScore(data.cues, data.content, m.content)
    );
    const sameCat = m.category === data.category && data.category !== "other";
    return score >= 0.42 || (sameCat && score >= 0.28);
  });

  if (similar) {
    const r = retentionStrength(similar.strength, similar.stability, similar.encodedAt, similar.lastAccessAt);
    const mentionCount = (similar.mentionCount || 1) + 1;
    // Staging: repeated tentative → durable
    const stage =
      data.stage === "durable" || similar.stage === "durable" || mentionCount >= 2 || data.rememberFlag
        ? "durable"
        : "tentative";
    const promoteLtm =
      stage === "durable" &&
      (data.rememberFlag || data.kind === "flashbulb" || mentionCount >= 2 || data.salience >= 0.85);

    await prisma.memoryTrace.update({
      where: { id: similar.id },
      data: {
        content: data.content.length >= similar.content.length ? data.content : similar.content,
        gist: data.gist || similar.gist,
        cues: mergeCues(similar.cues, data.cues),
        themes: mergeCues(similar.themes || "", data.themes),
        category: data.category !== "other" ? data.category : similar.category,
        kind: data.kind === "flashbulb" ? "flashbulb" : similar.kind,
        stage,
        store: promoteLtm ? "ltm" : similar.store === "ltm" ? "ltm" : "stm",
        consolidated: promoteLtm || similar.consolidated,
        strength: Math.min(1, Math.max(r, data.strength) + 0.1),
        stability: Math.min(10, similar.stability + (stage === "durable" ? 0.45 : 0.2)),
        salience: Math.max(similar.salience, data.salience),
        valence: data.valence !== 0 ? data.valence : similar.valence,
        arousal: Math.max(similar.arousal, data.arousal),
        confidence: Math.min(1, Math.max(similar.confidence, data.confidence) + 0.05),
        rememberFlag: similar.rememberFlag || data.rememberFlag,
        mentionCount,
        accessCount: { increment: 1 },
        lastAccessAt: new Date(),
        lastRehearseAt: new Date(),
        sourceNote: similar.sourceNote || data.sourceNote,
        emotion: data.emotion || similar.emotion,
      },
    });
    return;
  }

  // Retroactive interference soft-hit: conflicting durable preferences same category
  if (data.category === "preference" || data.category === "nickname" || data.category === "boundary") {
    const rivals = recent.filter(
      (m) =>
        m.category === data.category &&
        m.stage === "durable" &&
        cueScore(m.cues, m.content, data.content) < 0.2 &&
        /不|别|改|其实/.test(data.content)
    );
    for (const rival of rivals.slice(0, 2)) {
      await prisma.memoryTrace.update({
        where: { id: rival.id },
        data: {
          strength: Math.max(0.2, rival.strength * 0.7),
          confidence: Math.max(0.25, rival.confidence * 0.75),
          sourceNote: `${rival.sourceNote || ""}｜可能被更新偏好干扰`.slice(0, 240),
        },
      });
    }
  }

  await prisma.memoryTrace.create({
    data: {
      userId: data.userId,
      agentId: data.agentId || null,
      chatId: data.chatId || null,
      store: data.store,
      track: data.track,
      kind: data.kind,
      category: data.category,
      stage: data.stage,
      content: data.content,
      gist: data.gist,
      cues: data.cues,
      themes: data.themes,
      sourceNote: data.sourceNote,
      emotion: data.emotion,
      valence: data.valence,
      arousal: data.arousal,
      salience: data.salience,
      strength: data.strength,
      stability: data.stability,
      confidence: data.confidence,
      rememberFlag: data.rememberFlag,
      consolidated: false,
      mentionCount: 1,
      lastAccessAt: new Date(),
      lastRehearseAt: new Date(),
    },
  });
}

async function enforceWorkingMemoryLimit(userId: string, agentId?: string | null) {
  const stm = await prisma.memoryTrace.findMany({
    where: {
      userId,
      store: "stm",
      repressed: false,
      ...(agentId ? { OR: [{ agentId }, { agentId: null }] } : {}),
    },
    orderBy: [{ salience: "desc" }, { strength: "desc" }, { updatedAt: "desc" }],
  });
  if (stm.length <= STM_CAPACITY) return;
  for (const m of stm.slice(STM_CAPACITY)) {
    // Unattended STM fades; durable high-salience gets a consolidation chance later
    await prisma.memoryTrace.update({
      where: { id: m.id },
      data: {
        strength: Math.max(0.12, m.strength * (m.stage === "durable" ? 0.7 : 0.45)),
        confidence: Math.max(0.2, m.confidence * 0.85),
      },
    });
  }
}

export async function consolidateEligible(userId: string, _agentId?: string | null) {
  const stm = await prisma.memoryTrace.findMany({
    where: { userId, store: "stm", consolidated: false, repressed: false },
  });
  const now = Date.now();
  for (const m of stm) {
    const ageH = (now - m.encodedAt.getTime()) / 36e5;
    const r = retentionStrength(m.strength, m.stability, m.encodedAt, m.lastAccessAt);
    const should =
      m.rememberFlag ||
      m.kind === "flashbulb" ||
      (m.stage === "durable" && (m.mentionCount >= 2 || m.salience >= 0.8)) ||
      m.category === "nickname" ||
      m.category === "boundary" ||
      (m.stage === "durable" && ageH >= 0.25 && r >= 0.4) ||
      m.strength >= 0.9;
    if (!should) continue;
    // Tentative never jumps to LTM without rehearsal
    if (m.stage === "tentative" && m.mentionCount < 2 && !m.rememberFlag) continue;

    await prisma.memoryTrace.update({
      where: { id: m.id },
      data: {
        store: "ltm",
        stage: "durable",
        consolidated: true,
        stability: Math.min(10, m.stability + 0.6),
        strength: Math.min(1, Math.max(m.strength, r) + 0.06),
        confidence: Math.min(1, m.confidence + 0.08),
      },
    });
  }
}

/** Drop expired tentative noise (staging before permanence) */
export async function purgeExpiredTentative(userId: string) {
  const rows = await prisma.memoryTrace.findMany({
    where: { userId, stage: "tentative", repressed: false, rememberFlag: false },
  });
  for (const m of rows) {
    const ageH = (Date.now() - m.encodedAt.getTime()) / 36e5;
    const r = retentionStrength(m.strength, m.stability, m.encodedAt, m.lastAccessAt);
    if (ageH >= TENTATIVE_TTL_HOURS && m.mentionCount < 2) {
      await prisma.memoryTrace.update({
        where: { id: m.id },
        data: { repressed: true, strength: Math.min(m.strength, 0.15) },
      });
    } else if (r < WEAK_PURGE_R && m.salience < 0.45) {
      await prisma.memoryTrace.update({
        where: { id: m.id },
        data: { repressed: true },
      });
    }
  }
}

async function decaySensoryNoise(userId: string) {
  // Mundane turns still slightly decay weakest STM (attention withdrawn)
  const weak = await prisma.memoryTrace.findMany({
    where: { userId, store: "stm", stage: "tentative", repressed: false },
    orderBy: { strength: "asc" },
    take: 2,
  });
  for (const m of weak) {
    await prisma.memoryTrace.update({
      where: { id: m.id },
      data: { strength: Math.max(0.1, m.strength * 0.92) },
    });
  }
}

export async function retrieveMemories(opts: {
  userId: string;
  agentId?: string | null;
  query: string;
  mood?: string | null;
  limit?: number;
}): Promise<RetrievedMemory[]> {
  await consolidateEligible(opts.userId, opts.agentId);
  await purgeExpiredTentative(opts.userId);

  const rows = await prisma.memoryTrace.findMany({
    where: {
      userId: opts.userId,
      repressed: false,
      store: { in: ["stm", "ltm"] },
      ...(opts.agentId ? { OR: [{ agentId: opts.agentId }, { agentId: null }] } : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: 120,
  });

  const mood = (opts.mood || "").toLowerCase();
  const ageDays = (d: Date) => (Date.now() - d.getTime()) / 864e5;

  let scored = rows.map((m) => {
    const retention = retentionStrength(m.strength, m.stability, m.encodedAt, m.lastAccessAt);
    const cue = cueScore(m.cues, m.content, opts.query);
    const theme = themeOverlap(m.themes || "", opts.query);
    const moodBoost =
      mood && m.emotion && mood === m.emotion.toLowerCase()
        ? 0.1
        : mood && Math.abs(m.valence) > 0.3
          ? (/sad|难过|伤心|焦虑/.test(mood) && m.valence < 0) ||
            (/happy|开心|兴奋/.test(mood) && m.valence > 0)
            ? 0.06
            : 0
          : 0;
    // Avoid amplifying distress: if user distressed, downrank high-arousal negative flash dumps unless cued
    const distressPenalty =
      /sad|难过|伤心|焦虑|崩溃/.test(mood) && m.arousal > 0.7 && m.valence < -0.4 && cue < 0.2
        ? -0.12
        : 0;
    const storeBoost = m.store === "ltm" ? 0.06 : 0;
    const stageBoost = m.stage === "durable" ? 0.07 : -0.03;
    const kindBoost =
      m.kind === "flashbulb" ? 0.06 : m.category === "nickname" || m.category === "boundary" ? 0.1 : 0.04;
    const salienceBoost = m.salience * 0.12;
    const recency =
      1 - Math.min(1, (Date.now() - (m.lastAccessAt || m.updatedAt).getTime()) / (10 * 864e5));
    // Source amnesia softener: old episodics lose source certainty → prefer gist speech
    const sourceBlur = m.kind === "episodic" && ageDays(m.encodedAt) > 14 && !m.corrected ? 0.12 : 0;
    const effectiveConfidence = Math.max(0.15, m.confidence - sourceBlur);
    const score =
      retention * 0.32 +
      cue * 0.3 +
      theme * 0.08 +
      moodBoost +
      distressPenalty +
      storeBoost +
      stageBoost +
      kindBoost +
      salienceBoost +
      recency * 0.07 +
      effectiveConfidence * 0.05;

    let status: RetrievedMemory["status"] = "inference";
    if (retention >= 0.55 && cue >= 0.22 && effectiveConfidence >= 0.55) status = "active_recall";
    else if (cue >= 0.18 || theme >= 0.3) status = "recognition";
    else if (retention >= 0.28) status = "partial";
    if (sourceBlur > 0 && status === "active_recall" && cue < 0.35) status = "recognition";

    return { m, score, retention, status, effectiveConfidence };
  });

  // Spreading activation: boost traces that share themes/cues with top hits
  const seeds = [...scored].sort((a, b) => b.score - a.score).slice(0, 3);
  scored = scored.map((x) => {
    let assoc = 0;
    for (const s of seeds) {
      if (s.m.id === x.m.id) continue;
      const shared =
        themeOverlap(x.m.themes || "", s.m.themes || x.m.cues) * 0.08 +
        cueScore(x.m.cues, x.m.content, `${s.m.cues} ${s.m.gist || ""}`) * 0.06;
      assoc = Math.max(assoc, shared);
    }
    return { ...x, score: x.score + assoc };
  });

  scored = scored
    .filter((x) => x.score >= 0.2 || x.status === "active_recall" || x.m.category === "nickname")
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max((opts.limit || MAX_RETRIEVE) * 2, 12));

  // Diversity: avoid flooding with same category
  const picked: typeof scored = [];
  const catCount: Record<string, number> = {};
  for (const x of scored) {
    const c = x.m.category || "other";
    if ((catCount[c] || 0) >= 3) continue;
    catCount[c] = (catCount[c] || 0) + 1;
    picked.push(x);
    if (picked.length >= (opts.limit || MAX_RETRIEVE)) break;
  }

  for (const x of picked) {
    const rehearseBoost = x.status === "active_recall" || x.status === "recognition" ? 1 : 0;
    await prisma.memoryTrace.update({
      where: { id: x.m.id },
      data: {
        accessCount: { increment: 1 },
        mentionCount: rehearseBoost ? { increment: 1 } : undefined,
        lastAccessAt: new Date(),
        lastRehearseAt: new Date(),
        // Testing effect / LTP + reconsolidation
        strength: Math.min(1, x.retention + 0.05),
        stability: Math.min(10, x.m.stability + 0.06),
        // Soft promote tentative on successful retrieval with cue
        stage: x.m.stage === "tentative" && x.status !== "inference" ? "durable" : x.m.stage,
      },
    });
  }

  return picked.map((x) => ({
    id: x.m.id,
    kind: x.m.kind,
    store: x.m.store,
    stage: x.m.stage,
    category: x.m.category,
    content: x.m.content,
    gist: x.m.gist,
    strength: x.m.strength,
    retention: x.retention,
    confidence: x.effectiveConfidence ?? x.m.confidence,
    salience: x.m.salience,
    status: x.status,
    sourceNote: x.m.sourceNote,
    emotion: x.m.emotion,
    speakHint: speakHintFor(x.status, x.effectiveConfidence ?? x.m.confidence),
  }));
}

export function buildMemorySystemBlock(memories: RetrievedMemory[]): string {
  if (!memories.length) {
    return `${MEMORY_RUNTIME_CARD}\n【激活记忆】无强线索。只根据当前对话回应，不要编造共同往事。`;
  }
  const lines = memories.map((m, i) => {
    const text =
      m.status === "active_recall" || m.confidence >= 0.75
        ? m.content
        : m.gist || m.content.slice(0, 36);
    const soft =
      m.status === "active_recall"
        ? "清晰"
        : m.status === "recognition"
          ? "有点印象"
          : m.status === "partial"
            ? "只剩大意"
            : "不确定";
    return `${i + 1}. (${m.category}/${soft}) ${text}\n   表达：${m.speakHint}`;
  });
  return `${MEMORY_RUNTIME_CARD}\n【激活记忆｜请按表达提示融入，勿罗列】\n${lines.join("\n")}`;
}

export function composeAgentSystemPrompt(basePersona: string, memoryBlock: string) {
  return `${basePersona}\n\n${MEMORY_ARCHITECTURE_PROMPT}\n\n${memoryBlock}`;
}

export async function applyCorrection(opts: {
  userId: string;
  agentId?: string | null;
  wrongHint: string;
  correctContent: string;
}) {
  const rows = await prisma.memoryTrace.findMany({
    where: { userId: opts.userId, repressed: false },
    orderBy: { updatedAt: "desc" },
    take: 80,
  });
  const hit = rows.filter(
    (m) =>
      cueScore(m.cues, m.content, opts.wrongHint) >= 0.25 ||
      cueScore(m.cues, m.content, opts.correctContent) >= 0.3
  );
  for (const m of hit) {
    await prisma.memoryTrace.update({
      where: { id: m.id },
      data: {
        content: opts.correctContent,
        gist: opts.correctContent.slice(0, 48),
        corrected: true,
        stage: "durable",
        store: "ltm",
        consolidated: true,
        strength: 1,
        stability: Math.min(10, m.stability + 1.2),
        salience: Math.max(m.salience, 0.9),
        confidence: 1,
        rememberFlag: true,
        mentionCount: m.mentionCount + 1,
        lastAccessAt: new Date(),
        lastRehearseAt: new Date(),
        sourceNote: `用户纠正覆盖：原「${m.content.slice(0, 48)}」`,
      },
    });
  }
  if (!hit.length) {
    await upsertTrace({
      userId: opts.userId,
      agentId: opts.agentId,
      chatId: null,
      store: "ltm",
      track: "explicit",
      kind: "semantic",
      category: classifyCategory(opts.correctContent, "semantic"),
      stage: "durable",
      content: opts.correctContent,
      gist: opts.correctContent.slice(0, 48),
      cues: extractCues(opts.correctContent),
      themes: "correction",
      sourceNote: "用户纠正（新建）",
      emotion: null,
      valence: 0,
      arousal: 0.3,
      salience: 0.95,
      rememberFlag: true,
      confidence: 1,
      strength: 1,
      stability: 3.5,
    });
    await prisma.memoryTrace.updateMany({
      where: { userId: opts.userId, content: opts.correctContent },
      data: { consolidated: true, corrected: true, store: "ltm", stage: "durable" },
    });
  }
}

export async function listMemories(userId: string, store?: string) {
  return prisma.memoryTrace.findMany({
    where: {
      userId,
      repressed: false,
      ...(store ? { store } : {}),
    },
    orderBy: [{ store: "asc" }, { salience: "desc" }, { strength: "desc" }, { updatedAt: "desc" }],
    take: 150,
  });
}

/** Person schema snapshot for UI / debugging */
export async function personSchema(userId: string) {
  const rows = await listMemories(userId, "ltm");
  const byCat = (c: string) => rows.filter((m) => m.category === c).slice(0, 8);
  return {
    nicknames: byCat("nickname"),
    preferences: byCat("preference"),
    boundaries: byCat("boundary"),
    plans: byCat("plan"),
    milestones: byCat("milestone"),
    habits: byCat("habit"),
  };
}
