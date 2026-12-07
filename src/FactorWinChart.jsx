import React, { useMemo, useState } from "react";
import { C, FONT_DISPLAY } from "./palette";
import {
  ScatterChart, Scatter, XAxis, YAxis, ZAxis, CartesianGrid,
  Tooltip, ReferenceLine, ResponsiveContainer,
} from "recharts";
import { MetricButton, fitTrend, renderWinDot } from "./ShootingWinChart.jsx";

// ---------------------------------------------------------------------------
// "Four factors vs winning": every team plotted by one of Dean Oliver's four
// factors — its own, or what it allows opponents — against its win percentage,
// with the league trend line and the correlation behind it. The companion to
// "Shooting profile vs winning" and drawn the same way (emoji dots, plum trend
// line), so the two read as a pair.
//
// Data is league.json's `teamFactorWins` (the published four factors per team,
// own and opponent), so it costs the home page nothing extra to load.
// ---------------------------------------------------------------------------

// `better` is which direction helps a team, from its own point of view. It's
// flipped for the opponent's factors: forcing turnovers is good, allowing a
// high eFG% is not.
const FACTORS = [
  { key: "efg", label: "Shooting", name: "eFG%", better: "high", blurb: "effective field goal %, which counts a three as 1.5 makes" },
  { key: "tov", label: "Turnovers", name: "TOV%", better: "low", blurb: "turnovers per 100 possessions" },
  { key: "oreb", label: "Rebounding", name: "OREB%", better: "high", blurb: "share of available offensive rebounds" },
  { key: "ftRate", label: "Free throws", name: "FT rate", better: "high", blurb: "free throw attempts per field goal attempt" },
];

export default function FactorWinChart({ teamFactorWins = [], teams = [], teamId = null }) {
  const [factor, setFactor] = useState("efg");
  const [side, setSide] = useState("team");

  const emojiById = useMemo(() => new Map((teams || []).map((t) => [t.id, t.emoji])), [teams]);

  const chart = useMemo(() => {
    const def = FACTORS.find((f) => f.key === factor) || FACTORS[0];
    const pts = (teamFactorWins || [])
      .map((t) => ({
        abbr: t.abbr,
        teamId: t.teamId,
        emoji: emojiById.get(t.teamId) || "🏀",
        y: t.winPct,
        x: t[side] ? t[side][factor] : null,
        isSelected: teamId != null && t.teamId === teamId,
      }))
      .filter((p) => p.x != null);
    const { r, seg } = fitTrend(pts);
    // Good-for-the-team direction on this axis, once the side is accounted for.
    const higherIsBetter = (def.better === "high") === (side === "team");
    return { pts, def, r, seg, higherIsBetter };
  }, [teamFactorWins, factor, side, teamId, emojiById]);

  if (!chart.pts.length) return null;
  const { def } = chart;
  const axisName = `${side === "opp" ? "Opponent " : ""}${def.name}`;

  return (
    <>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        {FACTORS.map((f) => (
          <MetricButton key={f.key} active={factor === f.key} onClick={() => setFactor(f.key)}>
            {f.label}
          </MetricButton>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
        <MetricButton active={side === "team"} onClick={() => setSide("team")}>Offense</MetricButton>
        <MetricButton active={side === "opp"} onClick={() => setSide("opp")}>Defense</MetricButton>
      </div>
      <div style={{ marginBottom: 6, fontSize: 13, color: C.MUTE }}>
        {axisName} vs win %
        {chart.r != null && (
          <>
            {" · "}
            <span style={{ color: Math.abs(chart.r) >= 0.3 ? C.TXT : C.MUTE, fontWeight: 700 }}>
              correlation r = {chart.r > 0 ? "+" : ""}{chart.r.toFixed(2)}
            </span>
          </>
        )}
      </div>
      <ResponsiveContainer width="100%" height={400}>
        <ScatterChart margin={{ top: 20, right: 28, bottom: 30, left: 6 }}>
          <CartesianGrid stroke={C.LINE} strokeDasharray="3 3" />
          <XAxis
            type="number" dataKey="x"
            domain={[(min) => Math.floor(min - 1), (max) => Math.ceil(max + 1)]}
            tick={{ fill: C.MUTE, fontSize: 11 }} stroke={C.LINE}
            label={{ value: `${axisName}  ${chart.higherIsBetter ? "→ better" : "← better"}`, position: "bottom", fill: C.MUTE, fontSize: 12 }}
          />
          <YAxis
            type="number" dataKey="y"
            domain={[(min) => Math.max(0, Math.floor(min - 5)), (max) => Math.min(100, Math.ceil(max + 5))]}
            tick={{ fill: C.MUTE, fontSize: 11 }} stroke={C.LINE}
            label={{ value: "Win %  ↑", angle: -90, position: "insideLeft", fill: C.MUTE, fontSize: 12, style: { textAnchor: "middle" } }}
          />
          <ZAxis range={[80, 80]} />
          {chart.seg && (
            <ReferenceLine segment={chart.seg} stroke={C.BRAND} strokeDasharray="6 4" strokeOpacity={0.65} ifOverflow="extendDomain" />
          )}
          <Tooltip
            cursor={{ strokeDasharray: "3 3", stroke: C.LINE }}
            content={({ active, payload }) => {
              if (!active || !payload || !payload.length) return null;
              const d = payload[0].payload;
              return (
                <div style={{ background: C.PANEL_2, border: `1px solid ${C.LINE}`, borderRadius: 10, padding: "10px 12px", fontSize: 12, minWidth: 160 }}>
                  <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 700, color: d.isSelected ? C.BRAND : C.TXT, marginBottom: 6 }}>
                    {d.emoji} {d.abbr}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
                    <span style={{ color: C.MUTE }}>Win %</span><span style={{ color: C.TXT, fontWeight: 700 }}>{d.y}%</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
                    <span style={{ color: C.MUTE }}>{axisName}</span><span style={{ color: C.TXT, fontWeight: 700 }}>{d.x}%</span>
                  </div>
                </div>
              );
            }}
          />
          <Scatter data={chart.pts} shape={renderWinDot} isAnimationActive={false} />
        </ScatterChart>
      </ResponsiveContainer>
      <p style={{ fontSize: 12, color: C.MUTE, margin: "8px 2px 0", lineHeight: 1.5 }}>
        Every WNBA team plotted by {side === "opp" ? "the" : "its"} {def.blurb}
        {side === "opp" ? " it allows opponents" : ""}, against win %. The dashed line is the league trend; a larger
        correlation (r) means this factor tracks more strongly with winning. Switch between offense and defense to see
        whether doing it or stopping it matters more.
      </p>
    </>
  );
}
