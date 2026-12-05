import { filterGeminiModels, filterOpenAIModelIds, type GeminiModelEntry } from "@/lib/ai/modelList";
import { resolveApiKey, resolveRequestedProvider } from "@/lib/ai/resolve";

export const runtime = "nodejs";

/**
 * 設定画面のモデル選択のために、利用者自身のキーでproviderのモデル一覧を取得し、
 * 会話・文章生成に使えるものだけに絞って返す。モデルは増え続けるため、一覧の正は
 * ここでの取得結果で、コードに固定した一覧は予備にすぎない（ai/modelList.ts）。
 *
 * キーはヘッダーでのみ受け取り、応答にもログにも含めない。運営側の提供キーでは
 * 取得しない（一覧はそのキーのアカウントのもので、選択が効くのも自分のキーの
 * 場合だけのため）。絞り込みの規則は ai/modelList.ts に閉じ込める。
 */
export async function POST(request: Request) {
  const providerName = resolveRequestedProvider(request);
  if (!providerName) return Response.json({ ok: false, error: "利用するAIが指定されていません。" }, { status: 400 });
  const apiKey = resolveApiKey(request, providerName, { allowEnvFallback: false });
  if (!apiKey) {
    return Response.json({ ok: false, error: "APIキーが指定されていません。" }, { status: 400 });
  }

  try {
    const models =
      providerName === "openai" ? await fetchOpenAIModels(apiKey) : await fetchGeminiModels(apiKey);
    return Response.json({ ok: true, models });
  } catch (error) {
    // ログ・応答ともに、上流のステータス（数値）だけを出し、キーや上流のエラー本文は一切出さない。
    const upstreamStatus = (error as { status?: unknown } | null | undefined)?.status;
    console.error(
      `[Tsumugi AI Models] list failed: provider=${providerName}${typeof upstreamStatus === "number" ? ` status=${upstreamStatus}` : ""}`
    );
    return Response.json({ ok: false, error: "モデル一覧を取得できませんでした。" }, { status: 502 });
  }
}

async function fetchOpenAIModels(apiKey: string): Promise<string[]> {
  const res = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw Object.assign(new Error("openai models list failed"), { status: res.status });
  const data = (await res.json()) as { data?: { id?: unknown }[] };
  const ids = (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  return filterOpenAIModelIds(ids);
}

async function fetchGeminiModels(apiKey: string): Promise<string[]> {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
    headers: { "x-goog-api-key": apiKey },
  });
  if (!res.ok) throw Object.assign(new Error("gemini models list failed"), { status: res.status });
  const data = (await res.json()) as { models?: GeminiModelEntry[] };
  return filterGeminiModels(data.models ?? []);
}
