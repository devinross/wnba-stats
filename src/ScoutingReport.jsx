import React from "react";
import { C, FONT_DISPLAY } from "./palette";

// The written assessment at the top of a team or player page. The words come
// from src/scouting.js; this only sets them.
export default function ScoutingReport({ text, style }) {
  if (!text) return null;
  return (
    <section
      aria-label="Scouting report"
      style={{
        borderLeft: `3px solid ${C.BRAND}`,
        padding: "2px 0 2px 16px",
        marginBottom: 40,
        ...style,
      }}
    >
      <h2
        style={{
          fontFamily: FONT_DISPLAY,
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: 1.5,
          textTransform: "uppercase",
          color: C.BRAND,
          margin: "0 0 8px",
        }}
      >
        Scouting report
      </h2>
      <p style={{ margin: 0, fontSize: 15, lineHeight: 1.65, color: C.TXT, maxWidth: "80ch", textWrap: "pretty" }}>{text}</p>
    </section>
  );
}
