import { NextResponse } from "next/server";
import { INVITE_CODE_HEADER } from "@/lib/apiKeyHeader";
import { inviteVerifyRateLimited, verifyInviteCode } from "@/lib/providedKeyQuota";

export const dynamic = "force-dynamic";

/**
 * 招待コードの確認（設定画面から）。コードはヘッダーで受け、サーバー側で
 * 環境変数の一覧と照合して、有効・期限切れ・無効だけを返す。
 * 体験ターンは数えない。コードそのものは保存もログもしない。
 */
export async function POST(request: Request) {
  if (await inviteVerifyRateLimited(request)) {
    return NextResponse.json({ status: "rateLimited" }, { status: 429, headers: { "Cache-Control": "no-store" } });
  }
  const status = verifyInviteCode(request.headers.get(INVITE_CODE_HEADER));
  return NextResponse.json({ status }, { headers: { "Cache-Control": "no-store" } });
}
