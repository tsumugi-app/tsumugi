import { faviconIconResponse } from "@/lib/faviconIcon";

/** iOSホーム画面用アイコン（180px）。図形は icon.svg と同じ案3（i＋葉）。 */
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return faviconIconResponse(180);
}
