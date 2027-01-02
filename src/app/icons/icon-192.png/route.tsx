import { faviconIconResponse } from "@/lib/faviconIcon";

/**
 * PWAアイコン（192px）。manifest.ts が参照する /icons/icon-192.png のURLのまま、
 * public の旧PNG（Vercelプレースホルダ）に代えてコードから生成する。
 */
export function GET() {
  return faviconIconResponse(192);
}
