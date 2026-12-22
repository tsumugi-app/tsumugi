import type { AISchema } from "@/lib/ai/schema";
import { getProvider, resolveApiKey, resolveModel, resolveRequestedProvider, resolveBackgroundModelOverride } from "@/lib/ai/resolve";
import { checkProvidedKeyQuota } from "@/lib/providedKeyQuota";
import { buildRuleMemoPrompt, isStoryRule, type RuleHistoryItem } from "@/lib/ruleHistory";
import { PREFERENCE_RULE_LIMITS } from "@/lib/preferenceRules";

export const runtime = "nodejs";

/**
 * 希望ルールの経緯メモ更新（背景処理）。ルール会話の区切りで端末側が材料を送り、
 * 背景モデル（提供キーではLuna等）で短いメモを作って返す。保存は端末側。
 * 失敗しても会話・保存は止まらない（端末側が握りつぶす）。
 */
const SCHEMA: AISchema = {
  type: "object",
  properties: { memo: { type: "string", description: "経緯メモ本文だけ" } },
  required: ["memo"],
};

function sanitizeMaterials(input: unknown): RuleHistoryItem[] {
  if (!Array.isArray(input)) return [];
  const items: RuleHistoryItem[] = [];
  for (const raw of input.slice(0, 12)) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
    if (typeof item.excerpt !== "string" || !item.excerpt.trim()) continue;
    items.push({ date: item.date, excerpt: item.excerpt.trim().slice(0, 400), source: "conversation" });
  }
  return items;
}

export async function POST(request: Request) {
  const providerName = resolveRequestedProvider(request);
  if (!providerName) return Response.json({ error: "利用するAIが指定されていません。" }, { status: 400 });
  const apiKey = resolveApiKey(request, providerName);
  if (!apiKey) return Response.json({ error: "APIキーが設定されていません。" }, { status: 401 });
  const quota = await checkProvidedKeyQuota(request, providerName, "background", "rule-memo");
  if (quota.response) return quota.response;

  const body = (await request.json().catch(() => null)) as {
    ruleTitle?: unknown; instruction?: unknown; previousMemo?: unknown; materials?: unknown;
  } | null;
  const ruleTitle = typeof body?.ruleTitle === "string" ? body.ruleTitle.trim().slice(0, 24) : "";
  const instruction = typeof body?.instruction === "string" ? body.instruction.trim().slice(0, 160) : "";
  const materials = sanitizeMaterials(body?.materials);
  if (!ruleTitle || !instruction || materials.length === 0) {
    return Response.json({ error: "materials are required" }, { status: 400 });
  }
  const previousMemo = typeof body?.previousMemo === "string" && body.previousMemo.trim()
    ? body.previousMemo.trim().slice(0, PREFERENCE_RULE_LIMITS.historyMemoMax) : undefined;
  const prompt = buildRuleMemoPrompt({
    ruleTitle, instruction, story: isStoryRule({ instruction }), previousMemo, materials,
  });
  try {
    const response = await getProvider(providerName).generateStructured({
      model: resolveModel(providerName, resolveBackgroundModelOverride(request, providerName)),
      apiKey,
      systemInstruction: prompt.system,
      userContent: prompt.user,
      maxOutputTokens: 600,
      providerOptions: { gemini: { thinkingBudget: 128 } },
      schema: SCHEMA,
    });
    const parsed = JSON.parse(response.text) as { memo?: unknown };
    const memo = typeof parsed.memo === "string" ? parsed.memo.trim().slice(0, PREFERENCE_RULE_LIMITS.historyMemoMax) : "";
    if (!memo) return Response.json({ error: "empty memo" }, { status: 502 });
    return Response.json({ memo });
  } catch (error) {
    console.error("[Tsumugi RuleMemo] generation failed", error);
    return Response.json({ error: "Failed to generate a rule memo." }, { status: 502 });
  }
}
