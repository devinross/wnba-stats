import React, { useMemo, useState } from "react";
import { C, FONT_DISPLAY, BOX } from "./palette";
import {
  ScatterChart, Scatter, XAxis, YAxis, ZAxis, CartesianGrid,
  Tooltip, ReferenceLine, ResponsiveContainer,
} from "recharts";
import TeamBadge from "./TeamBadge.jsx";
import ShootingWinChart from "./ShootingWinChart.jsx";
import FactorWinChart from "./FactorWinChart.jsx";
import StaleNote from "./StaleNote.jsx";
import { SourceRef } from "./PageSources.jsx";
import { sourceFor } from "./sources.js";

// ---------------------------------------------------------------------------
// The league page: the season as a whole rather than one team. It's what "/"
// (and "/2024", for a finished season) render — today's slate, the standings,
// the league leaders, where every team sits on offense and defense, and links
// into all fifteen team pages.
//
// Everything here comes out of league.json, which the app already downloads on
// every page. No team file is fetched to draw this page.
// ---------------------------------------------------------------------------

const r1 = (n) => Math.round(n * 10) / 10;
const signed = (v, digits = 1) => `${v > 0 ? "+" : ""}${v.toFixed(digits)}`;

// The WNBA schedules against Eastern time, so "what's on today" has to be asked
// in the league's timezone — otherwise a visitor in London sees tomorrow's slate
// all evening, and one in Honolulu sees yesterday's. en-CA formats as
// YYYY-MM-DD, which is exactly the key the scoreboard rows are stored under.
const ET_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const todayET = () => ET_DAY.format(new Date());

/** "2026-08-13" -> a Date at local noon, safe to format without a day slipping. */
const dayDate = (iso) => new Date(`${iso}T12:00:00`);

/** "Today", "Tomorrow", "Yesterday", or "Thursday, Aug 13". */
function dayLabel(iso) {
  const today = todayET();
  if (iso === today) return "Today";
  const delta = Math.round((dayDate(iso) - dayDate(today)) / 86400000);
  if (delta === 1) return "Tomorrow";
  if (delta === -1) return "Yesterday";
  return dayDate(iso).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

const dayDetail = (iso) =>
  dayDate(iso).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

/** A tip-off in the visitor's own timezone: "7:00 PM". */
function tipTime(tip) {
  if (!tip) return "";
  const d = new Date(tip);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// `label` is what the section is called in the page's source list. It defaults
// to the title, and is only worth passing when the title isn't a plain string
// or isn't stable — the scoreboard's, for one, is the day you're looking at.
function Section({ title, label, hint, stale, source, children, style, boxed }) {
  return (
    <section style={{ marginBottom: boxed ? 22 : 40, ...(boxed && BOX), ...style }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <h2 style={{ fontFamily: FONT_DISPLAY, fontWeight: 700, fontSize: 15, margin: 0 }}>{title}</h2>
        {hint && <span style={{ fontSize: 11, color: C.MUTE }}>{hint}</span>}
      </div>
      <StaleNote stale={stale} />
      {children}
      <SourceRef source={source} section={label || title} />
    </section>
  );
}

// A team, as a link to its page. Ordinary <a> with a real href so a crawler can
// follow it and cmd-click opens a tab; a plain left click is taken over by the
// app so navigation stays instant.
function TeamLink({ team, href, onGo, children, style }) {
  if (!team) return null;
  return (
    <a
      href={href}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        onGo(team.id);
      }}
      style={{ color: C.TXT, display: "inline-flex", alignItems: "center", gap: 8, ...style }}
    >
      {children}
    </a>
  );
}

// ----- today's games --------------------------------------------------------

// One matchup, laid out like the Highlight Factory app's GameRow (minus the
// city line): team names on
// the outer edges over big mono scores, the two badges overlapping in the
// middle, the tip-off / result and broadcast underneath. Away on the left, home
// on the right. Scheduled games show the tip-off in the visitor's local time.
function GameCard({ game, byId, recordOf, teamHref, onGo }) {
  const away = byId.get(game.away);
  const home = byId.get(game.home);
  if (!away || !home) return null;

  const played = game.status !== 1 && game.homeScore != null && game.awayScore != null;
  const live = game.status === 2;
  const winner = !played ? null : game.homeScore > game.awayScore ? game.home : game.away;
  const status = live ? "Live" : played ? "Final" : tipTime(game.tip) || "TBD";

  const side = (team, score, align) => {
    const rec = recordOf(team.id);
    const lost = played && winner !== team.id;
    return (
      <TeamLink
        team={team}
        href={teamHref(team)}
        onGo={onGo}
        style={{ display: "block", minWidth: 0, textAlign: align }}
      >
        <div style={{ fontFamily: FONT_DISPLAY, fontSize: 15, lineHeight: 1.25, color: C.MUTE, display: "grid", gap: 2 }}>
          <div style={{ ...nameFit(cardName(team)), color: C.TXT }}>{cardName(team)}</div>
          {rec && <div style={{ ...clip, fontSize: 12 }}>{rec.w}-{rec.l}</div>}
        </div>
        {played && (
          <div
            style={{
              fontFamily: FONT_DISPLAY, fontSize: 34, fontWeight: 500, lineHeight: 1.1,
              color: lost ? C.MUTE : C.TXT, marginTop: 4,
            }}
          >
            {score}
          </div>
        )}
      </TeamLink>
    );
  };

  return (
    <div
      style={{
        background: C.PANEL,
        border: `1px solid ${C.LINE}`,
        borderRadius: 24,
        padding: "18px 20px 16px",
        minWidth: 0,
      }}
    >
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto minmax(0,1fr)", alignItems: played ? "end" : "center", gap: 10 }}>
        {side(away, game.awayScore, "left")}
        <div style={{ display: "flex", paddingBottom: 2 }}>
          <TeamBadge team={away} size={48} style={{ zIndex: 1 }} />
          <TeamBadge team={home} size={48} style={{ marginLeft: -12 }} />
        </div>
        {side(home, game.homeScore, "right")}
      </div>
      <div style={{ textAlign: "center", marginTop: 12, fontSize: 13, fontWeight: 500, color: C.MUTE }}>
        <div style={{ fontFamily: FONT_DISPLAY, color: live ? C.LOSS_FG : played ? C.MUTE : C.BRAND }}>{status}</div>
        <div>{[`at ${home.city || home.teamName}`, game.tv].filter(Boolean).join(" • ")}</div>
      </div>
    </div>
  );
}

const clip = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

// The team name has the least room on the card: a multi-word name keeps its
// last word ("Trail Blazers" -> "Blazers"), and a single long word
// ("Timberwolves") steps down a size. It wraps rather than being cut off.
const cardName = (team) => (team.teamName || "").trim().split(/\s+/).pop();
const nameFit = (name = "") => ({
  whiteSpace: "normal", overflowWrap: "break-word", textWrap: "balance",
  fontSize: name.length > 10 ? 13 : undefined,
});

// The slate, with a day stepper. Opens on today when the league is playing
// today, and on the next day with games when it isn't — a WNBA week has dark
// days, and an empty "Today" panel is a worse answer than "next up, Thursday".
function Scoreboard({ scoreboard, byId, recordOf, teamHref, onGo, stale, source }) {
  const dates = useMemo(() => [...new Set(scoreboard.map((g) => g.date))].sort(), [scoreboard]);
  const openAt = useMemo(() => {
    if (!dates.length) return 0;
    const today = todayET();
    const next = dates.findIndex((d) => d >= today);
    return next >= 0 ? next : dates.length - 1;
  }, [dates]);
  const [i, setI] = useState(openAt);

  if (!dates.length) return null;
  const day = dates[Math.min(i, dates.length - 1)];
  const games = scoreboard.filter((g) => g.date === day);
  const isToday = day === todayET();

  const step = (delta) => setI((v) => Math.min(dates.length - 1, Math.max(0, v + delta)));
  const arrow = (delta, label) => {
    const at = i + delta;
    const disabled = at < 0 || at > dates.length - 1;
    return (
      <button
        type="button"
        onClick={() => step(delta)}
        disabled={disabled}
        aria-label={label}
        className="pill-toggle"
        style={{
          appearance: "none", cursor: disabled ? "default" : "pointer",
          width: 30, height: 30, borderRadius: 999, lineHeight: 1,
          border: `1px solid ${C.LINE}`, background: "transparent",
          color: disabled ? C.LINE : C.TXT, fontSize: 13,
        }}
      >
        {delta < 0 ? "‹" : "›"}
      </button>
    );
  };

  return (
    <Section
      title={
        <>
          {dayLabel(day)}
          {!isToday && <span style={{ color: C.MUTE, fontWeight: 400 }}> · {dayDetail(day)}</span>}
        </>
      }
      hint={`${games.length} game${games.length === 1 ? "" : "s"} · times in your timezone`}
      label="Scoreboard"
      stale={stale}
      source={source}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        {arrow(-1, "Previous day")}
        {arrow(1, "Next day")}
        <span style={{ fontSize: 12, color: C.MUTE }}>
          {dayDate(day).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
        </span>
      </div>
      {games.length ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 330px), 1fr))",
            gap: 16,
          }}
        >
          {games.map((g) => (
            <GameCard key={g.id} game={g} byId={byId} recordOf={recordOf} teamHref={teamHref} onGo={onGo} />
          ))}
        </div>
      ) : (
        <p style={{ color: C.MUTE, fontSize: 13, margin: 0 }}>No games scheduled.</p>
      )}
    </Section>
  );
}

// ----- playoff bracket ------------------------------------------------------

// Where a first-round series sits in the bracket, by its higher seed. The WNBA
// bracket is fixed — 1/8 meets 4/5, 2/7 meets 3/6 — with no reseeding.
const BRACKET_SLOT = { 1: 0, 8: 0, 4: 1, 5: 1, 2: 2, 7: 2, 3: 3, 6: 3 };

/** "Sun, Sep 28 · 2:00 PM", or just the day while the tip time is TBD. */
function gameWhen(g) {
  const day = dayDate(g.date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return /tbd/i.test(g.statusText) ? day : `${day} · ${tipTime(g.tip)}`;
}

/**
 * Orders the series of each round top to bottom so that every series sits
 * between the two it's fed by. A later-round series is placed by the
 * first-round series its teams came out of; one whose teams aren't known yet
 * keeps the schedule's own order, which lists it the same way.
 */
function orderBracket(rounds) {
  const [first, ...rest] = rounds;
  if (!first) return [];
  const firstSorted = [...first.series].sort(
    (a, b) => (BRACKET_SLOT[a.highSeed] ?? 9) - (BRACKET_SLOT[b.highSeed] ?? 9)
  );
  // team -> its first-round slot (0..3)
  const slotOf = new Map();
  firstSorted.forEach((s, i) => [s.high, s.low].forEach((t) => t && slotOf.set(t, i)));

  const out = [{ ...first, series: firstSorted }];
  rest.forEach((round, depth) => {
    const width = 2 ** (depth + 1); // first-round slots each series spans
    const placed = round.series.map((s, i) => {
      const t = s.high || s.low;
      return { s, pos: t && slotOf.has(t) ? Math.floor(slotOf.get(t) / width) : i };
    });
    out.push({ ...round, series: placed.sort((a, b) => a.pos - b.pos).map((x) => x.s) });
  });
  return out;
}

function SeriesCard({ series, bestOf, feeders, byId, teamHref, onGo, final }) {
  const need = Math.ceil(bestOf / 2);
  const high = byId.get(series.high);
  const low = byId.get(series.low);
  const decided = series.winner != null;
  // Finished games only: a live score isn't a result yet, and unplayed
  // if-necessary games past the clinch simply never show.
  const played = series.games.filter((g) => g.status === 3);
  const next = decided ? null : series.games.find((g) => g.status === 1 && g.home && g.away);
  const live = series.games.find((g) => g.status === 2);

  const row = (team, seed, wins, feeder) => {
    const won = decided && series.winner === team?.id;
    const lost = decided && !won;
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 28 }}>
        <span style={{ width: 14, fontSize: 11, color: C.MUTE, textAlign: "right", flexShrink: 0 }}>{seed ?? ""}</span>
        {team ? (
          <TeamLink team={team} href={teamHref(team)} onGo={onGo} style={{ flex: 1, minWidth: 0 }}>
            <TeamBadge team={team} size={24} />
            <span style={{ fontWeight: won ? 700 : 600, fontSize: 13, color: lost ? C.MUTE : C.TXT, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {team.teamName}
            </span>
          </TeamLink>
        ) : (
          <span style={{ flex: 1, fontSize: 12, color: C.MUTE, fontStyle: "italic" }}>{feeder || "TBD"}</span>
        )}
        {team && (
          <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 700, fontSize: 16, color: lost ? C.MUTE : C.TXT, minWidth: 12, textAlign: "right" }}>
            {wins}
          </span>
        )}
      </div>
    );
  };

  // Higher seed on top once both teams are in. With only one in, it goes on
  // the side of the bracket it came from, opposite the series still going.
  let rows = [
    [high, series.highSeed, series.highWins, feeders[0]?.label],
    [low, series.lowSeed, series.lowWins, feeders[1]?.label],
  ];
  if (high && !low && feeders[0] && feeders[1]) {
    const known = rows[0];
    rows = feeders[0].teams.includes(high.id)
      ? [known, [null, null, 0, feeders[1].label]]
      : [[null, null, 0, feeders[0].label], known];
  }

  let status;
  if (!high || !low) status = `Best of ${bestOf}`;
  else if (decided) {
    const w = byId.get(series.winner);
    status = `${w.teamName} win ${Math.max(series.highWins, series.lowWins)}-${Math.min(series.highWins, series.lowWins)}`;
  } else if (series.highWins === series.lowWins) {
    status = series.highWins ? `Series tied ${series.highWins}-${series.lowWins}` : `Best of ${bestOf} · first to ${need}`;
  } else {
    const leader = series.highWins > series.lowWins ? high : low;
    status = `${leader.teamName} lead ${Math.max(series.highWins, series.lowWins)}-${Math.min(series.highWins, series.lowWins)}`;
  }

  return (
    <div
      style={{
        background: C.PANEL_2,
        border: `1px solid ${final && decided ? C.BRAND : C.LINE}`,
        borderRadius: 12,
        padding: "10px 12px",
        display: "grid",
        gap: 4,
      }}
    >
      {rows.map(([team, seed, wins, label], i) => (
        <React.Fragment key={i}>{row(team, seed, wins, label)}</React.Fragment>
      ))}
      <div style={{ borderTop: `1px solid ${C.LINE}`, marginTop: 4, paddingTop: 6, display: "grid", gap: 3 }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: live ? C.LOSS_FG : decided ? C.MUTE : C.BRAND }}>
          {live ? `Live · Game ${live.game}` : status}
        </span>
        {played.length > 0 && (
          <span style={{ fontSize: 11, color: C.MUTE, display: "flex", flexWrap: "wrap", gap: "2px 8px" }}>
            {played.map((g) => {
              const home = byId.get(g.home), away = byId.get(g.away);
              if (!home || !away) return null;
              const homeWon = g.homeScore > g.awayScore;
              return (
                <span key={g.id} style={{ whiteSpace: "nowrap" }}>
                  G{g.game} {homeWon ? home.abbr : away.abbr} {Math.max(g.homeScore, g.awayScore)}-{Math.min(g.homeScore, g.awayScore)}
                </span>
              );
            })}
          </span>
        )}
        {next && !live && (
          <span style={{ fontSize: 11, color: C.MUTE }}>
            Game {next.game} · {gameWhen(next)}
            {next.tv && next.tv !== "TBD" ? ` · ${next.tv}` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

// The postseason as a bracket: one column per round, each series centered
// between the two that feed it. Built from league.json's `playoffs`, which the
// fetch script assembles from the schedule — so it fills in nightly with the
// rest of the site. Narrow screens scroll the bracket sideways rather than
// crushing three columns into a phone.
function Bracket({ playoffs, byId, teamHref, onGo, stale, source }) {
  const rounds = useMemo(() => orderBracket(playoffs.rounds || []), [playoffs]);
  if (!rounds.length) return null;
  const champion = byId.get(playoffs.champion);

  // "Lynx / Liberty" for a slot whose team isn't known yet, or "Semifinal
  // winner" when the series feeding it hasn't been filled in either.
  const feeder = (s, round) => {
    if (!s) return null;
    const a = byId.get(s.high), b = byId.get(s.low);
    return {
      label: a && b ? `${a.teamName} / ${b.teamName}` : `${round.name.replace(/s$/, "")} winner`,
      teams: [s.high, s.low],
    };
  };
  const feedersFor = (r, i) => {
    if (r === 0) return [null, null];
    const prev = rounds[r - 1];
    return [feeder(prev.series[i * 2], prev), feeder(prev.series[i * 2 + 1], prev)];
  };

  return (
    <Section
      title={champion ? `${champion.teamName} are WNBA champions` : "Playoff bracket"}
      label="Playoff bracket"
      hint={rounds.map((r) => `${r.name.toLowerCase()} best of ${r.bestOf}`).join(" · ")}
      stale={stale}
      source={source}
    >
      <div style={{ overflowX: "auto", margin: "0 -4px", padding: "0 4px 4px" }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${rounds.length}, minmax(230px, 1fr))`,
            gap: 14,
          }}
        >
          {rounds.map((round, r) => (
            <div key={round.round} style={{ display: "flex", flexDirection: "column" }}>
              <div
                style={{
                  fontFamily: FONT_DISPLAY, fontWeight: 700, fontSize: 11, letterSpacing: 1,
                  textTransform: "uppercase", color: C.MUTE, marginBottom: 8,
                }}
              >
                {round.name}
              </div>
              <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-around", gap: 12 }}>
                {round.series.map((s, i) => (
                  <SeriesCard
                    key={s.id}
                    series={s}
                    bestOf={round.bestOf}
                    feeders={feedersFor(r, i)}
                    byId={byId}
                    teamHref={teamHref}
                    onGo={onGo}
                    final={r === rounds.length - 1}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Section>
  );
}

// ----- standings ------------------------------------------------------------

const STREAK = (n) => (!n ? "—" : `${n > 0 ? "W" : "L"}${Math.abs(n)}`);

const dash = <span style={{ color: C.MUTE }}>—</span>;
const one = (v) => (v == null ? dash : v.toFixed(1));

// The standings columns, in order. `best` is which end of the column is the
// good end — it decides which way a first click sorts, so clicking DEF puts the
// best defense on top rather than the worst. `sort` is the value sorted on when
// it isn't the displayed number (a win-loss pair sorts on its win percentage).
const COLUMNS = [
  { key: "w", label: "W", best: "high", value: (t) => t.w, cell: (t) => t.w },
  { key: "l", label: "L", best: "low", value: (t) => t.l, cell: (t) => t.l },
  {
    key: "pct", label: "PCT", best: "high", value: (t) => t.pct,
    cell: (t) => t.pct.toFixed(3).replace(/^0/, ""),
  },
  {
    key: "gb", label: "GB", best: "low", value: (t) => t.gb,
    cell: (t) => (t.gb ? t.gb : dash),
  },
  { key: "off", label: "OFF", best: "high", value: (t) => t.off, cell: (t) => one(t.off) },
  { key: "def", label: "DEF", best: "low", value: (t) => t.def, cell: (t) => one(t.def) },
  {
    key: "net", label: "NET", best: "high", value: (t) => t.net,
    cell: (t) => (t.net == null ? dash : signed(t.net)),
    color: (t) => (t.net == null ? C.MUTE : t.net >= 0 ? C.GOOD : C.LOSS_FG),
  },
  { key: "pace", label: "PACE", best: "high", value: (t) => t.pace, cell: (t) => one(t.pace) },
  {
    key: "diff", label: "DIFF", best: "high", value: (t) => t.diff,
    cell: (t) => (t.diff == null ? dash : signed(t.diff)),
    color: (t) => (t.diff == null ? C.MUTE : t.diff >= 0 ? C.GOOD : C.LOSS_FG),
  },
  {
    key: "l10", label: "L10", best: "high",
    // Ties on last-10 record break on point differential rather than staying in
    // whatever order they happened to be in.
    value: (t) => (t.l10w + t.l10l ? t.l10w / (t.l10w + t.l10l) : null),
    cell: (t) => `${t.l10w}-${t.l10l}`,
    weight: 600,
  },
  {
    key: "streak", label: "STRK", best: "high", value: (t) => t.streak,
    cell: (t) => STREAK(t.streak),
    color: (t) => (t.streak > 0 ? C.GOOD : t.streak < 0 ? C.LOSS_FG : C.MUTE),
  },
];

// Which of those a season can actually fill: a season fetched before standings
// were part of the data has its ratings but no W-L.
const RECORD_KEYS = new Set(["w", "l", "pct", "gb", "diff", "l10", "streak"]);

/**
 * The standings, sortable by any column. It opens in standings order — win
 * percentage, the way the league seeds — and clicking a header re-sorts on that
 * column, best-first. Sorting by anything else drops the playoff cutline, since
 * a table ordered by pace isn't a bracket.
 */
function StandingsTable({ rows, byId, teamHref, onGo, hasRecords }) {
  const columns = useMemo(
    () => COLUMNS.filter((c) => (hasRecords ? true : !RECORD_KEYS.has(c.key))),
    [hasRecords]
  );
  const defaultKey = hasRecords ? "pct" : "net";
  const [sort, setSort] = useState({ key: defaultKey, dir: -1 }); // -1 = best first

  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sort.key) || columns[0];
    if (!col) return rows;
    // "Best first" means descending for most columns and ascending for the ones
    // where low is good (losses, games behind, defensive rating).
    const flip = col.best === "low" ? -1 : 1;
    return [...rows].sort((a, b) => {
      const av = col.value(a), bv = col.value(b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1; // teams without the number sort to the bottom
      if (bv == null) return -1;
      if (av !== bv) return (av - bv) * sort.dir * flip;
      // Same value: keep the standings order underneath, so the table never
      // shuffles arbitrarily between renders.
      return rows.indexOf(a) - rows.indexOf(b);
    });
  }, [rows, columns, sort]);

  const isDefault = sort.key === defaultKey && sort.dir === -1;

  const toggle = (key) =>
    setSort((s) => (s.key === key ? { key, dir: -s.dir } : { key, dir: -1 }));

  const cell = { padding: "9px 10px", borderBottom: `1px solid ${C.LINE}55` };
  const num = { ...cell, textAlign: "right", fontFamily: FONT_DISPLAY, fontWeight: 700 };
  const th = { padding: "8px 10px", fontWeight: 600, borderBottom: `1px solid ${C.LINE}`, whiteSpace: "nowrap" };

  return (
    <div className="scroll-x">
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, minWidth: hasRecords ? 840 : 480 }}>
        <thead>
          <tr style={{ color: C.MUTE, fontSize: 11, letterSpacing: 1, textTransform: "uppercase" }}>
            <th style={{ ...th, textAlign: "left", width: 34 }}>#</th>
            <th style={{ ...th, textAlign: "left" }}>Team</th>
            {columns.map((c) => {
              const active = sort.key === c.key;
              return (
                <th key={c.key} style={{ ...th, textAlign: "right", padding: 0 }} aria-sort={active ? (sort.dir === -1 ? "descending" : "ascending") : "none"}>
                  <button
                    type="button"
                    onClick={() => toggle(c.key)}
                    title={`Sort by ${c.label}`}
                    style={{
                      appearance: "none", background: "transparent", border: "none", cursor: "pointer",
                      font: "inherit", letterSpacing: "inherit", textTransform: "inherit",
                      color: active ? C.BRAND : C.MUTE, fontWeight: active ? 700 : 600,
                      padding: "8px 10px", width: "100%", textAlign: "right", whiteSpace: "nowrap",
                    }}
                  >
                    {c.label}
                    <span aria-hidden="true" style={{ marginLeft: 3, opacity: active ? 1 : 0.25 }}>
                      {active && sort.dir === 1 ? "▲" : "▼"}
                    </span>
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((t, idx) => {
            const team = byId.get(t.teamId);
            if (!team) return null;
            // The league takes eight teams to the playoffs, seeded straight off
            // this table — so the eighth row is a real line while the table is
            // in standings order, and meaningless once it isn't.
            const cutline = hasRecords && isDefault && idx === 7 && sorted.length > 8;
            // Drawn on the cells, not the row: Safari doesn't paint box-shadow
            // (or borders) on a <tr> in a collapsed table.
            const rowCell = cutline ? { ...cell, borderBottom: `2px solid ${C.SEPARATOR}` } : cell;
            return (
              <tr key={t.teamId}>
                <td style={{ ...rowCell, color: C.MUTE, fontFamily: FONT_DISPLAY, width: 34 }}>{idx + 1}</td>
                <td style={{ ...rowCell, whiteSpace: "nowrap" }}>
                  <TeamLink team={team} href={teamHref(team)} onGo={onGo}>
                    <TeamBadge team={team} size={24} />
                    <span style={{ fontWeight: 600 }}>{team.name}</span>
                  </TeamLink>
                </td>
                {columns.map((c) => (
                  <td
                    key={c.key}
                    style={{
                      ...num,
                      fontWeight: c.weight || 700,
                      color: c.color ? c.color(t) : C.TXT,
                      background: sort.key === c.key ? C.PANEL_2 : undefined,
                    }}
                  >
                    {c.cell(t)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ----- league leaders -------------------------------------------------------

const LEADER_CATS = [
  { key: "pts", label: "Points", unit: "ppg" },
  { key: "reb", label: "Rebounds", unit: "rpg" },
  { key: "ast", label: "Assists", unit: "apg" },
  { key: "stl", label: "Steals", unit: "spg" },
  { key: "blk", label: "Blocks", unit: "bpg" },
];

/**
 * "Brittney Sykes" -> "B. Sykes". The ranked rows under each leader put a name,
 * a team abbreviation and a number on one line, and a full name pushes the
 * number off the end of the card at desktop width, where five cards share a row.
 */
const shortName = (full) => {
  const parts = String(full || "").trim().split(/\s+/);
  if (parts.length < 2) return full;
  return `${parts[0][0]}. ${parts.slice(1).join(" ")}`;
};

function LeaderCard({ cat, rows, byId, playerHref, onPlayer }) {
  if (!rows || !rows.length) return null;
  const [top, ...rest] = rows;
  const teamOf = (id) => byId.get(id);

  const name = (row, style, text = row.name) => {
    const href = playerHref(row.teamId, row.name);
    const label = <span style={style}>{text}</span>;
    if (!href) return label;
    return (
      <a
        href={href}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          onPlayer(row.teamId, row.name);
        }}
        style={{ color: C.TXT }}
      >
        {label}
      </a>
    );
  };

  return (
    <div style={{ background: C.PANEL_2, border: `1px solid ${C.LINE}`, borderRadius: 14, padding: "14px 16px" }}>
      <div style={{ fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: C.BRAND, fontWeight: 700 }}>
        {cat.label}
      </div>
      {/* The leader's name gets the card's full width — five of these sit side
          by side at desktop width, and a name beside the number truncates. */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
        {teamOf(top.teamId) && <TeamBadge team={teamOf(top.teamId)} size={26} />}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, lineHeight: 1.25 }}>{name(top)}</div>
          <div style={{ fontSize: 11, color: C.MUTE, lineHeight: 1.2 }}>{(teamOf(top.teamId) || {}).abbr}</div>
        </div>
      </div>
      <div style={{ fontFamily: FONT_DISPLAY, fontSize: 24, fontWeight: 700, lineHeight: 1, marginTop: 8 }}>
        {top.v.toFixed(1)}
        <span style={{ fontSize: 10, color: C.MUTE, fontWeight: 600, marginLeft: 3 }}>{cat.unit}</span>
      </div>
      <ol style={{ listStyle: "none", margin: "10px 0 0", padding: 0, display: "grid", gap: 5 }}>
        {rest.map((row, i) => (
          <li key={row.name} style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 12.5 }}>
            <span style={{ color: C.MUTE, fontFamily: FONT_DISPLAY, width: 12 }}>{i + 2}</span>
            <span style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {name(row, undefined, shortName(row.name))}
              <span style={{ color: C.MUTE, marginLeft: 6 }}>{(teamOf(row.teamId) || {}).abbr}</span>
            </span>
            <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 700 }}>{row.v.toFixed(1)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ----- offense / defense landscape -----------------------------------------

// A team is its badge on this chart: a plotted emoji reads as the team at a
// glance where a colored dot needs a legend.
const renderTeamDot = ({ cx, cy, payload }) => {
  if (cx == null || cy == null) return null;
  return (
    <g>
      <circle cx={cx} cy={cy} r={13} fill={C.PANEL} stroke={C.LINE} />
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fontSize={13}>
        {payload.emoji}
      </text>
      <text x={cx} y={cy + 24} textAnchor="middle" fontSize={10} fill={C.MUTE} fontFamily={FONT_DISPLAY} fontWeight={700}>
        {payload.abbr}
      </text>
    </g>
  );
};

function LandscapeTooltip({ active, payload }) {
  if (!active || !payload || !payload.length) return null;
  const d = payload[0].payload;
  const row = (label, val, color) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
      <span style={{ color: C.MUTE }}>{label}</span>
      <span style={{ color: color || C.TXT, fontWeight: 700 }}>{val}</span>
    </div>
  );
  return (
    <div style={{ background: C.PANEL_2, border: `1px solid ${C.LINE}`, borderRadius: 10, padding: "10px 12px", fontSize: 12, minWidth: 200 }}>
      <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 700, marginBottom: 6 }}>{d.name}</div>
      {row("Offense", d.x)}
      {row("Defense", d.y)}
      {row("Net rating", signed(d.net), d.net >= 0 ? C.GOOD : C.LOSS_FG)}
      {row("Pace", d.pace)}
    </div>
  );
}

// ----- the page -------------------------------------------------------------

// "Every season →" in a section's hint: the way into /trends from the two
// charts it repeats across years.
function TrendsLink({ href, onGo }) {
  if (!href) return null;
  return (
    <a
      href={href}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        onGo("trends");
      }}
      style={{ color: C.BRAND, fontWeight: 700, marginLeft: 8 }}
    >
      Every season →
    </a>
  );
}

// The ways in to the two contract pages. They're the only pages on the site that
// aren't a team or a season, so nothing else on the league page would lead
// there — and a crawler needs real <a>s to follow, not nav items the app draws.
function ToolCard({ href, onGo, eyebrow, title, children, cta }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        onGo();
      }}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
        background: C.PANEL_2,
        border: `1px solid ${C.LINE}`,
        borderRadius: 16,
        padding: "16px 20px",
        color: C.TXT,
      }}
    >
      <span>
        <span className="hf-eyebrow" style={{ fontSize: 10, display: "block", marginBottom: 3 }}>
          {eyebrow}
        </span>
        <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 700, fontSize: 15, display: "block" }}>{title}</span>
        <span style={{ fontSize: 13, color: C.MUTE, lineHeight: 1.5 }}>{children}</span>
      </span>
      <span
        className="hf-btn hf-btn--primary"
        style={{ padding: "9px 18px", fontSize: 13, whiteSpace: "nowrap", alignSelf: "flex-start", marginTop: "auto" }}
      >
        {cta}
      </span>
    </a>
  );
}

export default function LeagueView({
  teams = [],
  standings = [],
  scoreboard = [],
  playoffs = null,
  leaders = null,
  teamRanks = null,
  teamZoneWins = [],
  teamFactorWins = [],
  teamHref,
  playerHref,
  onPickTeam,
  onPickPlayer,
  salaryHref,
  gmHref,
  trendsHref,
  onTool,
  stale = {},
  season,
  final = false,
}) {
  const src = useMemo(() => (key) => sourceFor(key, { season }), [season]);
  const byId = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);
  const netById = useMemo(
    () => new Map(((teamRanks && teamRanks.teams) || []).map((t) => [t.teamId, t])),
    [teamRanks]
  );

  // Standings rows carry their ratings too, so the table can be read as one
  // thing — who's winning, and whether the underlying numbers agree — and can
  // be re-sorted by any of them.
  const rows = useMemo(() => {
    if (standings.length) {
      return standings.map((t) => {
        const rank = netById.get(t.teamId) || {};
        return {
          ...t,
          off: rank.off ?? null,
          def: rank.def ?? null,
          net: rank.net ?? null,
          pace: rank.pace ?? null,
        };
      });
    }
    // A season fetched before standings existed still has its ratings, so the
    // table falls back to those rather than disappearing.
    return [...((teamRanks && teamRanks.teams) || [])].sort((a, b) => b.net - a.net);
  }, [standings, teamRanks, netById]);
  const hasRecords = standings.length > 0;

  const recordOf = useMemo(() => {
    const map = new Map(standings.map((t) => [t.teamId, t]));
    return (id) => map.get(id) || null;
  }, [standings]);

  const landscape = useMemo(
    () =>
      ((teamRanks && teamRanks.teams) || []).map((t) => {
        const team = byId.get(t.teamId);
        return {
          name: t.name, abbr: t.abbr, emoji: team ? team.emoji : "🏀",
          x: t.off, y: t.def, net: t.net, pace: t.pace,
        };
      }),
    [teamRanks, byId]
  );
  const avg = useMemo(() => {
    if (!landscape.length) return null;
    return {
      off: r1(landscape.reduce((a, t) => a + t.x, 0) / landscape.length),
      def: r1(landscape.reduce((a, t) => a + t.y, 0) / landscape.length),
    };
  }, [landscape]);

  return (
    <main className="hf-container" style={{ paddingTop: 22, paddingBottom: 10 }}>
      {playoffs && (playoffs.rounds || []).length > 0 && (
        <Bracket
          playoffs={playoffs}
          byId={byId}
          teamHref={teamHref}
          onGo={onPickTeam}
          stale={stale.playoffs}
          source={src("playoffs")}
        />
      )}

      {scoreboard.length > 0 && (
        <Scoreboard
          scoreboard={scoreboard}
          byId={byId}
          recordOf={recordOf}
          teamHref={teamHref}
          onGo={onPickTeam}
          stale={stale.scoreboard}
          source={src("scoreboard")}
        />
      )}

      {rows.length > 0 && (
        <Section
          title={hasRecords ? "Standings" : "League ratings"}
          hint={hasRecords ? "net = points per 100 possessions · line marks the eight playoff spots" : "points per 100 possessions"}
          stale={hasRecords ? stale.standings : stale.teamRanks}
          source={src(hasRecords ? "standings" : "teamRanks")}
        >
          <StandingsTable rows={rows} byId={byId} teamHref={teamHref} onGo={onPickTeam} hasRecords={hasRecords} />
        </Section>
      )}

      {leaders && LEADER_CATS.some((c) => (leaders[c.key] || []).length > 0) && (
        <Section
          title={`${season} league leaders`}
          hint="per game · qualified players only"
          stale={stale.leaders}
          source={src("leaders")}
        >
          {/* 190px is what lets all five categories sit on one row at full
              width; they wrap to two and then one as the page narrows. */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
            {LEADER_CATS.map((cat) => (
              <LeaderCard
                key={cat.key}
                cat={cat}
                rows={leaders[cat.key]}
                byId={byId}
                playerHref={playerHref}
                onPlayer={onPickPlayer}
              />
            ))}
          </div>
        </Section>
      )}

      {landscape.length > 0 && (
        <Section boxed
          title="Offense vs defense"
          hint={<>each team by its two ratings · up and to the right is better<TrendsLink href={trendsHref} onGo={onTool} /></>}
          stale={stale.teamRanks}
          source={src("teamRanks")}
        >
          <ResponsiveContainer width="100%" height={400}>
            <ScatterChart margin={{ top: 16, right: 28, bottom: 30, left: 6 }}>
              <CartesianGrid stroke={C.LINE} strokeDasharray="3 3" />
              <XAxis
                type="number" dataKey="x"
                domain={[(min) => Math.floor(min - 2), (max) => Math.ceil(max + 2)]}
                tick={{ fill: C.MUTE, fontSize: 11 }} stroke={C.LINE}
                label={{ value: "Offensive rating  →", position: "bottom", fill: C.MUTE, fontSize: 12 }}
              />
              <YAxis
                type="number" dataKey="y"
                // Reversed: a low defensive rating is a good defense, and on a
                // plain axis the best teams would sit at the bottom.
                reversed
                domain={[(min) => Math.floor(min - 2), (max) => Math.ceil(max + 2)]}
                tick={{ fill: C.MUTE, fontSize: 11 }} stroke={C.LINE}
                label={{ value: "←  Defensive rating", angle: -90, position: "insideLeft", fill: C.MUTE, fontSize: 12, style: { textAnchor: "middle" } }}
              />
              <ZAxis range={[80, 80]} />
              {avg && <ReferenceLine x={avg.off} stroke={C.SEPARATOR} strokeDasharray="5 4" />}
              {avg && <ReferenceLine y={avg.def} stroke={C.SEPARATOR} strokeDasharray="5 4" />}
              <Tooltip cursor={{ strokeDasharray: "3 3", stroke: C.LINE }} content={<LandscapeTooltip />} />
              <Scatter data={landscape} shape={renderTeamDot} isAnimationActive={false} />
            </ScatterChart>
          </ResponsiveContainer>
          <p style={{ fontSize: 12, color: C.MUTE, margin: "8px 2px 0", lineHeight: 1.5 }}>
            Every team's points scored and allowed per 100 possessions. The dashed lines are the league average, so the
            top-right quadrant is teams above it at both ends{avg ? ` (${avg.off} scored, ${avg.def} allowed)` : ""}.
            Distance from the corner is roughly net rating — the same number the standings column carries.
          </p>
        </Section>
      )}

      {teamZoneWins.length > 0 && (
        <Section boxed
          title="Shooting profile vs winning"
          hint={<>each dot = a team<TrendsLink href={trendsHref} onGo={onTool} /></>}
          stale={stale.teamZoneWins}
          source={src("teamZoneWins")}
        >
          <ShootingWinChart teamZoneWins={teamZoneWins} teams={teams} />
        </Section>
      )}

      {teamFactorWins.length > 0 && (
        <Section boxed
          title="Four factors vs winning"
          hint="each dot = a team"
          stale={stale.teamFactorWins}
          source={src("teamFactorWins")}
        >
          <FactorWinChart teamFactorWins={teamFactorWins} teams={teams} />
        </Section>
      )}

      <Section title="All teams" hint={`${teams.length} teams · ${season}${final ? " · final" : ""}`}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))", gap: 12 }}>
          {teams.map((team) => {
            const rec = recordOf(team.id);
            const rank = netById.get(team.id);
            return (
              <TeamLink
                key={team.id}
                team={team}
                href={teamHref(team)}
                onGo={onPickTeam}
                style={{
                  background: C.PANEL_2,
                  border: `1px solid ${C.LINE}`,
                  borderRadius: 14,
                  padding: "12px 14px",
                  gap: 12,
                }}
              >
                <TeamBadge team={team} size={38} />
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: "block", fontWeight: 700, fontSize: 14, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {team.teamName}
                  </span>
                  <span style={{ display: "block", fontSize: 11.5, color: C.MUTE }}>
                    {rec ? `${rec.w}-${rec.l}` : team.city}
                    {rank ? (
                      <>
                        {" · "}
                        <span style={{ color: rank.net >= 0 ? C.GOOD : C.LOSS_FG, fontWeight: 700 }}>{signed(rank.net)}</span>
                      </>
                    ) : null}
                  </span>
                </span>
              </TeamLink>
            );
          })}
        </div>
      </Section>

      {salaryHref && !final && (
        <div className="split-2" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <ToolCard
            href={salaryHref}
            onGo={() => onTool("salaries")}
            eyebrow="Tool"
            title={`${season} salaries vs production`}
            cta="Open the table"
          >
            Every contract next to what that player produces, scored by role — spot-up shooting, playmaking, post
            scoring, driving, scoring, rebounding and defense.
          </ToolCard>
          <ToolCard
            href={gmHref}
            onGo={() => onTool("gm")}
            eyebrow="New"
            title="Virtual GM"
            cta="Build a roster"
          >
            Sign and cut real players against a real payroll. Watch the cap, then see what your roster can and can't
            do next to a typical team.
          </ToolCard>
        </div>
      )}
    </main>
  );
}
