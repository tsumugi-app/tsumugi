import { ImageResponse } from "next/og";

/**
 * 案3（i＋葉）のアイコンをPNG生成する。図形は src/app/icon.svg と同一：
 * 和紙グラデーション背景、グレー #6b6b6b のi軸、緑 #2e7d32 の葉（線なし）。
 * バイナリ（png/ico）をリポジトリに置かず、コードから生成するための共通部品。
 */
export function faviconIconResponse(size: number): ImageResponse {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          background: "linear-gradient(180deg, #fbf8f2 0%, #f3ecdd 100%)",
        }}
      >
        <svg width={size} height={size} viewBox="0 0 100 100">
          <path
            d="M43 44 L57 44 L54 47 L54 77 L59 77 L59 80 L41 80 L41 77 L46 77 L46 47 Z"
            fill="#6b6b6b"
          />
          <g transform="translate(36.5 13) scale(0.29)">
            <path
              d="M20 80 C20 40 45 15 85 15 C85 55 60 80 20 80 Z"
              fill="#2e7d32"
            />
          </g>
        </svg>
      </div>
    ),
    { width: size, height: size },
  );
}
