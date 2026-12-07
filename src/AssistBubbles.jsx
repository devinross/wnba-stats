import React, { useEffect, useMemo, useRef, useState } from "react";
import { C, FONT_DISPLAY, FONT_BODY } from "./palette";
import { teamColors } from "./teamColors";

// ---------------------------------------------------------------------------
// The assist network as the Highlight Factory app draws it
// (HighlightFactory/Views/SwiftUI/AssistBubbleChartView.swift), ported to a
// canvas: one bubble per player in a box, sized by that player's share of the
// team's assists. The bubbles are bodies in a small physics world — they fall,
// bounce and stack.
//
// Clicking a bubble turns the box into that player's passing web. The passer
// drifts to the center and shrinks; everyone else gathers around them, resized
// by how many of the passer's assists they finished. The angle around the
// passer carries the shot mix: a teammate set up only for twos sits due north,
// only for threes due south, an even split out to the side. Clicking the passer
// again, or empty space, goes back to the whole team.
//
// The app's Potential toggle and tilt-to-pour gravity have no counterpart
// here: play-by-play only says who assisted a made basket, and a desktop has
// no accelerometer.
// ---------------------------------------------------------------------------

const BOX_HEIGHT = 340;
const TICK = 1 / 120;

// "Holland II" rather than "II".
const SUFFIX = /^(Jr\.?|Sr\.?|II|III|IV|V)$/i;
function lastName(name) {
  const parts = String(name || "").trim().split(" ");
  const last = parts.pop() || "";
  return SUFFIX.test(last) && parts.length > 1 ? `${parts.pop()} ${last}` : last;
}

// ----- colors ---------------------------------------------------------------

function hexRgb(hex) {
  const h = String(hex).replace("#", "");
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const int = parseInt(v, 16);
  return [((int >> 16) & 255) / 255, ((int >> 8) & 255) / 255, (int & 255) / 255];
}
function hsb(hex) {
  const [r, g, b] = hexRgb(hex);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  return { h, s: max ? d / max : 0, b: max };
}
/** Far enough apart in hue, or plainly lighter/darker, to read as two colors. */
function distinct(a, b) {
  const x = hsb(a), y = hsb(b);
  const dh = Math.abs(x.h - y.h);
  return Math.min(dh, 1 - dh) >= 0.08 || Math.abs(x.b - y.b) >= 0.35;
}
/**
 * The team's own colors when they have enough hue to read as a bubble (white,
 * black and gray kits come out as an anonymous gray disc). The accent — the
 * picked passer — is the kit's other color when it reads apart, else a chart
 * color that does.
 */
export function bubbleColors(team) {
  const usable = teamColors(team).filter((c) => {
    const v = hsb(c);
    return v.s >= 0.2 && v.b >= 0.25;
  });
  const main = usable[0] || C.ACCENT;
  const accent = [...usable.slice(1), "#FFC400", C.CHART_MAGENTA, C.CHART_TEAL].find((c) => distinct(c, main)) || C.CHART_MAGENTA;
  return { main, accent };
}
/** Black or white, whichever reads on a solid bubble. */
export function ink(hex) {
  const [r, g, b] = hexRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b > 0.6 ? "#000" : "#fff";
}
export function withAlpha(hex, a) {
  const [r, g, b] = hexRgb(hex).map((v) => Math.round(v * 255));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// ----- model ----------------------------------------------------------------

/** The web from the team bundle's compact `assists.web`, or null when there's nothing to draw. */
function buildWeb(raw, roster) {
  if (!raw || !raw.players || !raw.players.length) return null;
  const numById = new Map((roster || []).map((p) => [p.playerId, p.num]));
  const nodes = raw.players.map(([id, name, assists]) => ({
    id,
    name,
    last: lastName(name),
    num: numById.get(id) != null && numById.get(id) !== "" ? `#${numById.get(id)}` : "",
    assists,
  }));
  const links = new Map();
  for (const [from, to, twos, threes] of raw.links || []) {
    if (!links.has(from)) links.set(from, new Map());
    links.get(from).set(to, { twos, threes, total: twos + threes });
  }
  const teamAssists = nodes.reduce((a, n) => a + n.assists, 0);
  if (!teamAssists) return null;
  return { nodes, links, teamAssists };
}
const linkOf = (web, from, to) => (web.links.get(from) && web.links.get(from).get(to)) || { twos: 0, threes: 0, total: 0 };

// ----- physics --------------------------------------------------------------
// A tiny rigid-circle world: gravity, springs, wall bounces and circle-circle
// collisions, stepped at a fixed rate. Same constants as the app.

function createWorld() {
  return { bodies: [], w: 0, h: 0, last: null, orbitClock: 0 };
}

/** Adds the web's players, drops anyone no longer in it, and sets every bubble's target size. */
function sync(world, web, selected) {
  const { w, h } = world;
  const ids = web.nodes.map((n) => n.id);
  if (world.bodies.map((b) => b.id).join() !== ids.join()) {
    const existing = new Map(world.bodies.map((b) => [b.id, b]));
    world.bodies = web.nodes.map((node, i) =>
      existing.get(node.id) || {
        id: node.id,
        // Scatter new bubbles along the top so they fall into a pile.
        x: w * (0.15 + (0.7 * ((i * 37) % 100)) / 100),
        y: 12 + (i % 3) * 8,
        vx: 0, vy: 0, r: 4, tr: 4, value: 0, seat: 0,
      }
    );
  }
  const area = w * h;
  const maxR = Math.min(w, h) * 0.3;
  const center = selected != null ? web.nodes.find((n) => n.id === selected) : null;

  if (center) {
    const received = web.links.get(center.id) || new Map();
    const total = Math.max([...received.values()].reduce((a, l) => a + l.total, 0), 1);
    // The passer sits in the middle smaller than its overview self — the eye goes to who it fed.
    const centerR = Math.min(Math.max(Math.sqrt((area * 0.03) / Math.PI), 22), 34);
    const got = (b) => (received.get(b.id) ? received.get(b.id).total : 0);
    const order = world.bodies.filter((b) => b.id !== selected).sort((a, b) => got(b) - got(a));
    order.forEach((b, seat) => {
      const n = got(b);
      b.value = n;
      b.tr = n === 0 ? 12 : Math.min(Math.max(Math.sqrt((area * 0.22 * (n / total)) / Math.PI), 16), maxR * 0.8);
      b.seat = seat;
    });
    const c = world.bodies.find((b) => b.id === selected);
    if (c) { c.tr = centerR; c.value = center.assists; }
  } else {
    // Area tracks share of the team's assists; everything together fills ~40% of the box.
    for (const b of world.bodies) {
      const node = web.nodes.find((n) => n.id === b.id);
      const a = node ? node.assists : 0;
      b.value = a;
      b.tr = a === 0 ? 14 : Math.min(Math.max(Math.sqrt((area * 0.4 * (a / web.teamAssists)) / Math.PI), 18), maxR);
    }
  }
}

/**
 * Where a teammate sits around the passer. The seat's angle is the shot mix of
 * the baskets the passer set them up for: all twos straight north, all threes
 * straight south, an even split out to the side. Receivers alternate east and
 * west so two with the same mix don't stack.
 */
function orbitTarget(world, web, body, cx, cy, centerR, selected) {
  const link = linkOf(web, selected, body.id);
  const halfH = world.h / 2 - body.r - 6;
  const halfW = world.w / 2 - body.r - 6;
  const side = body.seat % 2 === 0 ? 1 : -1;
  if (link.total === 0) {
    // Not part of this passer's web: parked down the side walls, out of the way.
    const row = Math.floor(body.seat / 2) % 6;
    return { x: cx + side * halfW, y: cy - halfH + (row * (2 * halfH)) / 5 };
  }
  const mix = (link.twos - link.threes) / link.total; // +1 all twos … -1 all threes
  const bob = Math.sin(world.orbitClock * 0.8 + body.seat * 1.7) * 0.06;
  const angle = Math.acos(Math.min(Math.max(mix, -1), 1)) + bob; // 0 = north, π = south
  const clearance = centerR + body.r + 12;
  const reachX = Math.min(Math.max(clearance + 24, halfW * 0.6), halfW);
  const reachY = Math.max(Math.min(halfH, clearance + 60), Math.min(clearance, halfH));
  return { x: cx + side * Math.sin(angle) * reachX, y: cy - Math.cos(angle) * reachY };
}

function integrate(world, web, dt, selected, reduceMotion) {
  const { bodies } = world;
  if (!bodies.length) return;
  const cx = world.w / 2, cy = world.h / 2;
  if (!reduceMotion) world.orbitClock += dt;

  // Sizes ease toward their targets rather than popping.
  const ease = 1 - Math.exp(-8 * dt);
  for (const b of bodies) b.r += (b.tr - b.r) * ease;
  const centerBody = bodies.find((b) => b.id === selected);
  const centerR = centerBody ? centerBody.r : 0;

  for (const b of bodies) {
    let ax, ay;
    if (selected != null && centerBody) {
      const t = b.id === selected ? { x: cx, y: cy } : orbitTarget(world, web, b, cx, cy, centerR, selected);
      // A damped spring toward the seat.
      const k = b.id === selected ? 90 : 35;
      const damp = 2 * Math.sqrt(k) * 0.75;
      ax = (t.x - b.x) * k - b.vx * damp;
      ay = (t.y - b.y) * k - b.vy * damp;
    } else {
      // Gravity plus air drag, so the pile settles rather than pinballs.
      ax = -b.vx * 0.6;
      ay = 1400 - b.vy * 0.6;
    }
    b.vx += ax * dt; b.vy += ay * dt;
    b.x += b.vx * dt; b.y += b.vy * dt;
  }

  resolveCollisions(bodies, selected);
  resolveWalls(bodies, world.w, world.h);
}

/** Circle-circle collisions, mass by area; a `pinned` body (the passer at the center) is immovable. */
export function resolveCollisions(bodies, pinned = null) {
  const restitution = 0.3;
  for (let i = 0; i < bodies.length; i++) {
    for (let j = i + 1; j < bodies.length; j++) {
      const a = bodies[i], b = bodies[j];
      if (a.r <= 0.5 || b.r <= 0.5) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.max(Math.hypot(dx, dy), 0.001);
      const overlap = a.r + b.r - dist;
      if (overlap <= 0) continue;
      const nx = dx / dist, ny = dy / dist;
      const mi = a.id === pinned ? 1e12 : a.r * a.r;
      const mj = b.id === pinned ? 1e12 : b.r * b.r;
      const si = mj / (mi + mj), sj = mi / (mi + mj);
      a.x -= nx * overlap * si; a.y -= ny * overlap * si;
      b.x += nx * overlap * sj; b.y += ny * overlap * sj;
      const rel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
      if (rel >= 0) continue;
      const imp = -(1 + restitution) * rel;
      a.vx -= imp * si * nx; a.vy -= imp * si * ny;
      b.vx += imp * sj * nx; b.vy += imp * sj * ny;
    }
  }
}

/** Keeps every body inside the box, bouncing a little off the walls. */
export function resolveWalls(bodies, w, h) {
  const bounce = 0.35;
  for (const b of bodies) {
    if (b.x < b.r) { b.x = b.r; b.vx = Math.abs(b.vx) * bounce; }
    else if (b.x > w - b.r) { b.x = w - b.r; b.vx = -Math.abs(b.vx) * bounce; }
    if (b.y > h - b.r) { b.y = h - b.r; b.vy = -Math.abs(b.vy) * bounce; }
    else if (b.y < b.r) { b.y = b.r; b.vy = Math.abs(b.vy) * bounce; }
  }
}

function hitTest(world, x, y) {
  const hits = world.bodies.filter((b) => Math.hypot(b.x - x, b.y - y) <= b.r);
  return hits.length ? hits.reduce((a, b) => (a.r <= b.r ? a : b)) : null;
}

// ----- drawing --------------------------------------------------------------

function draw(ctx, world, web, colors, selected) {
  const { w, h } = world;
  ctx.clearRect(0, 0, w, h);
  const focused = selected != null && world.bodies.some((b) => b.id === selected);

  // The shot-mix axis, only while it means something.
  if (focused) {
    ctx.save();
    ctx.strokeStyle = withAlpha(C.CHART_BASELINE, 0.35);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(12, h / 2);
    ctx.lineTo(w - 12, h / 2);
    ctx.stroke();
    ctx.restore();
    ctx.font = `9px ${FONT_DISPLAY}`;
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText("MORE 2PT", 10, 10);
    ctx.textBaseline = "bottom";
    ctx.fillText("MORE 3PT", 10, h - 10);

    // Spokes from the passer to everyone they set up.
    const c = world.bodies.find((b) => b.id === selected);
    ctx.strokeStyle = withAlpha(colors.accent, 0.5);
    ctx.lineWidth = 1;
    for (const b of world.bodies) {
      if (b.id === selected || b.value <= 0) continue;
      ctx.beginPath();
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }

  // Smallest last so a big bubble never hides a little one's label.
  const byId = new Map(web.nodes.map((n) => [n.id, n]));
  for (const b of [...world.bodies].sort((a, z) => z.r - a.r)) {
    const node = byId.get(b.id);
    const r = b.r;
    if (!node || r <= 1) continue;
    const isCenter = b.id === selected;
    // In the web, a teammate the passer never set up fades back, label and all.
    const dimmed = focused && !isCenter && b.value === 0;
    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.3;
    const fill = isCenter ? colors.accent : colors.main;
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
    ctx.fill();

    const numberSize = Math.min(Math.max(r * 0.5, 9), 26);
    const nameSize = Math.min(Math.max(r * 0.24, 7), 12);
    const showsName = r >= 20 && node.last;
    const count = focused ? (isCenter ? null : b.value) : node.assists;
    const showsCount = r >= 26 && count != null;

    const lines = [];
    if (node.num) lines.push({ text: node.num, font: `${numberSize}px ${FONT_DISPLAY}`, size: numberSize });
    if (showsName) lines.push({ text: node.last.toUpperCase(), font: `600 ${nameSize}px ${FONT_BODY}`, size: nameSize });
    if (showsCount) lines.push({ text: `${count} AST`, font: `500 ${nameSize * 0.9}px ${FONT_BODY}`, size: nameSize });
    if (!lines.length && node.last) lines.push({ text: node.last[0], font: `600 ${numberSize}px ${FONT_BODY}`, size: numberSize });

    ctx.fillStyle = ink(fill);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const lh = lines.map((l) => l.size * 1.2);
    let y = b.y - lh.reduce((a, v) => a + v, 0) / 2;
    lines.forEach((l, i) => {
      ctx.font = l.font;
      ctx.fillText(l.text, b.x, y + lh[i] / 2, Math.max(2 * r - 6, 1));
      y += lh[i];
    });
    ctx.restore();
  }
}

// ----- component ------------------------------------------------------------

export default function AssistBubbles({ web: raw, roster, team }) {
  const web = useMemo(() => buildWeb(raw, roster), [raw, roster]);
  const colors = useMemo(() => bubbleColors(team), [team]);
  const [selected, setSelected] = useState(null);
  const [hover, setHover] = useState(false);

  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const worldRef = useRef(createWorld());
  const live = useRef({ web, colors, selected });
  live.current = { web, colors, selected };

  // A different team's web starts over in the overview.
  const ids = web ? web.nodes.map((n) => n.id).join() : "";
  useEffect(() => {
    setSelected(null);
    const { w, h } = worldRef.current;
    worldRef.current = { ...createWorld(), w, h };
  }, [ids]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return undefined;
    const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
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
      const { web: wb, colors: cl, selected: sel } = live.current;
      if (wb && world.w > 0) {
        sync(world, wb, sel);
        const elapsed = world.last == null ? TICK : Math.min((now - world.last) / 1000, 0.05);
        world.last = now;
        for (let left = elapsed; left > 0; left -= TICK) integrate(world, wb, Math.min(left, TICK), sel, reduceMotion);
        const ctx = canvas.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        draw(ctx, world, wb, cl, sel);
      }
      if (visible) raf = requestAnimationFrame(frame);
    };

    const ro = new ResizeObserver(() => resize());
    ro.observe(wrap);
    // Off screen, the world sleeps; it picks up where it left off on return.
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

  if (!web) return null;

  const pointAt = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return hitTest(worldRef.current, e.clientX - rect.left, e.clientY - rect.top);
  };
  const onClick = (e) => {
    const hit = pointAt(e);
    // Clicking the passer again, or empty space, goes back to the whole team.
    setSelected((cur) => (!hit || hit.id === cur ? null : hit.id));
  };

  const center = selected != null ? web.nodes.find((n) => n.id === selected) : null;
  const leaders = web.nodes.slice(0, 3).map((n) => `${n.name}, ${n.assists}`).join("; ");

  return (
    <div>
      <div
        ref={wrapRef}
        style={{ position: "relative", height: BOX_HEIGHT, borderRadius: 12, overflow: "hidden", background: "rgba(0,0,0,0.03)" }}
      >
        <canvas
          ref={canvasRef}
          onClick={onClick}
          onMouseMove={(e) => setHover(!!pointAt(e))}
          onMouseLeave={() => setHover(false)}
          role="img"
          aria-label={`Assists. ${web.teamAssists} total. Leaders: ${leaders}.`}
          style={{ display: "block", cursor: hover ? "pointer" : "default" }}
        />
      </div>
      <div
        style={{
          display: "flex", alignItems: "baseline", gap: 8, marginTop: 10,
          fontSize: 10, fontWeight: 600, letterSpacing: 0.3, color: "rgba(0,0,0,0.45)", whiteSpace: "nowrap",
        }}
      >
        {center ? (
          <>
            <span style={{ color: "rgba(0,0,0,0.7)", overflow: "hidden", textOverflow: "ellipsis" }}>
              {center.name.toUpperCase()} · {center.assists} AST
            </span>
            <span style={{ marginLeft: "auto" }}>▲ 2PT&nbsp;&nbsp;▼ 3PT</span>
          </>
        ) : (
          <>
            <span style={{ color: "rgba(0,0,0,0.7)" }}>{web.teamAssists} TEAM ASSISTS</span>
            <span style={{ marginLeft: "auto" }}>PICK A PLAYER</span>
          </>
        )}
      </div>
      {/* The same picks for keyboard and screen-reader users, who can't aim at a bubble. */}
      <div className="sr-only">
        {web.nodes.map((n) => (
          <button key={n.id} type="button" onClick={() => setSelected((cur) => (cur === n.id ? null : n.id))}>
            {n.name}: {n.assists} assists
          </button>
        ))}
      </div>
    </div>
  );
}
