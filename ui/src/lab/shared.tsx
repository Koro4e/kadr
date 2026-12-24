import type { CSSProperties } from "react";
import type { LabVariantProps } from "./types";

export const bg = (url: string): CSSProperties => (url ? { backgroundImage: `url("${url}")` } : {});

export function Placeholder({ titles, label }: LabVariantProps & { label: string }) {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "grid",
        placeItems: "center",
        background: `linear-gradient(120deg, #09090b, #141417)`,
        color: "#f5f5f7",
        fontFamily: '"Manrope Variable", sans-serif',
      }}
    >
      <div style={{ textAlign: "center" }}>
        <div style={{ fontSize: 11, letterSpacing: "0.24em", textTransform: "uppercase", opacity: 0.5 }}>
          KADR design lab
        </div>
        <div style={{ fontFamily: "Prata, serif", fontSize: 34, marginTop: 10 }}>{label}</div>
        <div style={{ fontSize: 13, opacity: 0.55, marginTop: 10 }}>{titles.length} titles loaded</div>
      </div>
    </div>
  );
}
