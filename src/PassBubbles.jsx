import React, { useEffect, useMemo, useRef, useState } from "react";
import { C, FONT_DISPLAY, FONT_BODY } from "./palette";
import { SHOT_TYPE_ROWS } from "./PlayTypes.jsx";
import { bubbleColors, ink, resolveCollisions, resolveWalls } from "./AssistBubbles.jsx";

// ---------------------------------------------------------------------------
// "What each pass creates", drawn the way the Highlight Factory app draws its
// Shot Types card (HighlightFactory/Views/SwiftUI/ShotTypeChartView.swift): one
// bubble per kind of shot in a box, falling into a pile, area a share of the
// team's. Here the shots are the ones at the end of an assist, so the pile is
// what the team's passing turns into.
//
// Picking one playmaker keeps the team's scale, as the app does when it narrows
// to a player: the bubbles shrink instead of growing back to fill the box, so a
// passer's pile reads as their slice of the team's assists.
// ---------------------------------------------------------------------------

const BOX_HEIGHT = 340;
const TICK = 1 / 120;
/** How much of the box the team's full set covers — about as full as a pile gets without jamming. */
const FILL = 0.6;

const TITLE = new Map(SHOT_TYPE_ROWS.map(([key, label]) => [key, label]));
TITLE.set("other", "Other");
const KEYS = [...SHOT_TYPE_ROWS.map(([key]) => key), "other"];

function sync(world, counts, reference) {
  const { w, h } = world;
  if (world.bodies.length !== KEYS.length) {
    world.bodies = KEYS.map((id, i) => ({
      id,
      // Scatter along the top so they fall into a pile.
      x: w * (0.15 + (0.7 * ((i * 37) % 100)) / 100),
      y: 12 + (i % 3) * 8,
      vx: 0, vy: 0, r: 0, tr: 0,
    }));
  }
  const area = w * h * FILL;
  const maxR = Math.min(w, h) / 2 - 2;
  for (const b of world.bodies) {
    const n = counts.get(b.id) || 0;
    // A pass or two still gets a disc big enough to carry its number.
    b.tr = n === 0 ? 0 : Math.min(Math.max(Math.sqrt((area * (n / Math.max(reference, 1))) / Math.PI), 12), maxR);
  }
}

function integrate(world, dt) {
  const ease = 1 - Math.exp(-8 * dt);
  for (const b of world.bodies) {
    b.r += (b.tr - b.r) * ease;
    // Gravity plus air drag.
    b.vx += -b.vx * 0.6 * dt;
    b.vy += (1400 - b.vy * 0.6) * dt;
    b.x += b.vx * dt;
    b.y += b.vy * dt;
  }
  resolveCollisions(world.bodies);
  resolveWalls(world.bodies, world.w, world.h);
}

function draw(ctx, world, counts, total, color) {
  ctx.clearRect(0, 0, world.w, world.h);
  const text = ink(color);
  // Smallest last so a big bubble never hides a little one's label.
  for (const b of [...world.bodies].sort((a, z) => z.r - a.r)) {
    const r = b.r;
    if (r <= 1) continue;
    const n = counts.get(b.id) || 0;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
    ctx.fill();

    const titleSize = Math.min(Math.max(r * 0.22, 8), 18);
    const countSize = Math.min(Math.max(r * 0.4, 10), 34);
    const detailSize = Math.min(Math.max(r * 0.14, 7), 12);
    const lines = [];
    if (r >= 18) lines.push({ t: (TITLE.get(b.id) || b.id).toUpperCase(), font: `600 ${titleSize}px ${FONT_BODY}`, size: titleSize });
    lines.push({ t: String(n), font: `${countSize}px ${FONT_DISPLAY}`, size: countSize });
    if (r >= 40 && total > 0) lines.push({ t: `${Math.round((n / total) * 100)}% OF AST`, font: `500 ${detailSize}px ${FONT_BODY}`, size: detailSize });

    ctx.fillStyle = text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const lh = lines.map((l) => l.size * 1.2);
    let y = b.y - lh.reduce((a, v) => a + v, 0) / 2;
    lines.forEach((l, i) => {
      ctx.font = l.font;
      ctx.fillText(l.t, b.x, y + lh[i] / 2, Math.max(2 * r - 6, 1));
      y += lh[i];
    });
  }
}

/**
 * `teamBuckets` is every assist on the team by the shot it became; `diet` the
 * playmakers over the cutoff, each with their own buckets. Without
 * `teamBuckets` (a bundle from before it was added) the team view falls back to
 * the playmakers summed.
 */
export default function PassBubbles({ teamBuckets, diet = [], team }) {
  const color = useMemo(() => bubbleColors(team).main, [team]);
  const [who, setWho] = useState("team");

  const teamCounts = useMemo(() => {
    if (teamBuckets && teamBuckets.length) return new Map(teamBuckets);
    const m = new Map();
    for (const p of diet) for (const { t, n } of p.buckets) m.set(t, (m.get(t) || 0) + n);
    return m;
  }, [teamBuckets, diet]);
  const reference = [...teamCounts.values()].reduce((a, n) => a + n, 0);

  const player = who === "team" ? null : diet.find((p) => String(p.playerId) === who);
  const counts = useMemo(
    () => (player ? new Map(player.buckets.map(({ t, n }) => [t, n])) : teamCounts),
    [player, teamCounts]
  );
  const total = [...counts.values()].reduce((a, n) => a + n, 0);

  // A different team starts over on the whole team.
  const teamKey = diet.map((p) => p.playerId).join();
  useEffect(() => setWho("team"), [teamKey]);

  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const worldRef = useRef({ bodies: [], w: 0, h: 0, last: null });
  const live = useRef({ counts, total, reference, color });
  live.current = { counts, total, reference, color };

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return undefined;
    let raf = 0;
    let visible = true;
    const resize = () => {
      const w = wrap.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(BOX_HEIGHT * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${BOX_HEIGHT}px`;
      worldRef.current.w = w;
      worldRef.current.h = BOX_HEIGHT;
    };
    resize();
    const frame = (now) => {
      raf = 0;
      const world = worldRef.current;
      const { counts: cn, total: tt, reference: ref, color: cl } = live.current;
      if (world.w > 0) {
        sync(world, cn, ref);
        const elapsed = world.last == null ? TICK : Math.min((now - world.last) / 1000, 0.05);
        world.last = now;
        for (let left = elapsed; left > 0; left -= TICK) integrate(world, Math.min(left, TICK));
        const ctx = canvas.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        draw(ctx, world, cn, tt, cl);
      }
      if (visible) raf = requestAnimationFrame(frame);
    };
    const ro = new ResizeObserver(() => resize());
    ro.observe(wrap);
    // Off screen, the pile sleeps.
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      worldRef.current.last = null;
      if (visible && !raf) raf = requestAnimationFrame(frame);
    });
    io.observe(wrap);
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
    };
  }, []);

  if (!reference) return null;

  const parts = KEYS.filter((k) => counts.get(k)).sort((a, b) => counts.get(b) - counts.get(a))
    .map((k) => `${TITLE.get(k)}, ${counts.get(k)}`).join("; ");

  return (
    <div>
      {diet.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <label className="pill-select" style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
            <span className="sr-only">Show passes by</span>
            <select
              value={who}
              onChange={(e) => setWho(e.target.value)}
              style={{
                appearance: "none", WebkitAppearance: "none", cursor: "pointer",
                fontFamily: FONT_DISPLAY, fontWeight: 700, fontSize: 12, letterSpacing: 0.5,
                padding: "6px 28px 6px 12px", borderRadius: 999,
                color: C.ON_BRAND, background: C.BRAND, border: `1px solid ${C.BRAND}`,
              }}
            >
              <option value="team">Whole team</option>
              {diet.map((p) => (
                <option key={p.playerId} value={String(p.playerId)}>{p.name}</option>
              ))}
            </select>
            <span aria-hidden="true" style={{ position: "absolute", right: 11, color: C.ON_BRAND, fontSize: 10, pointerEvents: "none" }}>▾</span>
          </label>
        </div>
      )}
      <div ref={wrapRef} style={{ position: "relative", height: BOX_HEIGHT, borderRadius: 12, overflow: "hidden", background: "rgba(0,0,0,0.03)" }}>
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={`What ${player ? `${player.name}'s` : "the team's"} assists created: ${total} of ${reference} team assists. ${parts}.`}
          style={{ display: "block" }}
        />
      </div>
      <div
        style={{
          display: "flex", alignItems: "baseline", gap: 8, marginTop: 10,
          fontSize: 10, fontWeight: 600, letterSpacing: 0.3, color: "rgba(0,0,0,0.45)", whiteSpace: "nowrap",
        }}
      >
        <span style={{ color: "rgba(0,0,0,0.7)" }}>{total} ASSISTS</span>
        <span style={{ marginLeft: "auto" }}>OF {reference} TEAM ASSISTS</span>
      </div>
    </div>
  );
}
