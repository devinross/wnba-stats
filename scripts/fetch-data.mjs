#!/usr/bin/env node
// ---------------------------------------------------------------------------
// WNBA Analytics — data fetcher (all teams, any season)
//
// Pulls WNBA data from stats.wnba.com and writes it to static files the web app
// reads. The deployed site never talks to stats.wnba.com — no proxy, no CORS,
// no IP blocking, no runtime 500s.
//
//     npm run fetch                     just the current season (the nightly job)
//     npm run fetch -- --missing        fetch any season since 2017 not on disk
//     npm run fetch -- --season 2019    one season, refetched from scratch
//     npm run fetch -- --seasons 17-19  a range (short or full years)
//     npm run fetch -- --repair         retry only the seasons with gaps in them
//     npm run fetch -- --out <dir>      write somewhere other than public/data
//     npm run fetch -- --no-rotations   skip the per-game rotation backfill
//     npm run fetch -- --no-assists     skip the per-game play-by-play backfill
//     npm run fetch -- --assist-limit 25   fetch more assist games than the
//                                       nightly cap (0 for no cap)
//     npm run fetch -- --rotation-limit 25   fetch more rotations than the
//                                       nightly cap of 5 (0 = no cap)
//
// Completed seasons never change, so they are fetched once and then left alone;
// only the current season is worth re-running. Output layout (see writeSeason):
//
//     public/data/index.json            the season list the app boots from
//     public/data/2026/league.json      teams + league-wide sets for that season
//     public/data/2026/teams/<id>.json  one file per team
//     public/data/2026/rotations/<g>.json  one file per game's substitutions
//     public/data/2026/assists/<g>.json    one file per game's made field goals
//
// Everything but the rotations and assists is a handful of league-wide
// requests. Those two are one request per game, so they're cached per game and
// never refetched — the first run on a season is long, every run after it is
// short. See the "rotations" and "assists" sections below.
//
// Run from a machine whose IP stats.wnba.com doesn't block (your Mac is fine;
// many shared hosts are not). It prints the real status of every request.
// ---------------------------------------------------------------------------

import { readFile, writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The app's own slug rules, imported rather than reimplemented so a player's
// URL can never mean one thing in the data and another in the browser.
import { rosterSlugs } from "../src/routes.js";

// ----- config ---------------------------------------------------------------

// The season in progress: the only one the nightly refresh touches, and the one
// the site opens on. Bump it when a new season starts.
const CURRENT_SEASON = 2026;
// How far back --missing / --repair / --seasons reach when given no explicit
// range. Every endpoint we use goes back to 1997 if you ever want more.
const OLDEST_SEASON = 2017;

const HOST = "https://stats.wnba.com";
const REQUEST_TIMEOUT_MS = 30000;
const DELAY_BETWEEN_CALLS_MS = 500; // be gentle with the undocumented endpoint

// How long a carried-over dataset may keep standing in for a live one (see the
// "previous-snapshot fallback" section below). Past this, we'd rather show the
// section as unavailable than pass off three-week-old ratings as current.
// Completed seasons are exempt: their numbers are final, so last year's copy of
// a dataset is not "stale", it's just the answer.
const MAX_STALE_DAYS = 21;

// How much of the league schedule the home page's scoreboard carries: enough
// finished games behind today to show last night's results, enough ahead to
// show the next few days. See the scoreboard block in fetchSeason.
const SCOREBOARD_BACK_DAYS = 8;
const SCOREBOARD_FWD_DAYS = 10;

// ...except at the end of a season, when what's left to play is short enough to
// carry whole. A run-in of a few games per team is a couple of KB, and cutting
// it off ten days out would hide most of it — which is exactly the stretch a
// visitor is looking ahead to. Mid-season the remaining count is far above this,
// so the day window above is what applies.
const SCOREBOARD_TAIL_GAMES = 60;

// A per-game average only counts as a league lead once a player has appeared in
// this share of her team's games — the WNBA's own qualifier for its leaderboards.
const LEADER_MIN_SHARE = 0.7;

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.wnba.com/",
  Origin: "https://www.wnba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
  Connection: "keep-alive",
};

// Emoji "logo" per team, matched by a keyword in the team name. Edit freely.
// Any team that doesn't match falls back to a basketball.
const TEAM_EMOJI = [
  [/spark/i, "✨"],
  [/liberty/i, "🗽"],
  [/\bsun\b/i, "☀️"],
  [/\bsky\b/i, "☁️"],
  [/storm/i, "⛈️"],
  [/fever/i, "🌡️"],
  [/dream/i, "🌙"],
  [/wing/i, "🪽"],
  [/valkyr/i, "⚔️"],
  [/ace/i, "♠️"],
  [/lynx/i, "🐆"],
  [/mercury/i, "🪐"],
  [/mystic/i, "🔮"],
  [/fire/i, "🌹"],
  [/tempo/i, "⏩"],
];
function emojiFor(name) {
  const hit = TEAM_EMOJI.find(([re]) => re.test(String(name)));
  return hit ? hit[1] : "🏀";
}

const DEFAULT_OUT_DIR = fileURLToPath(new URL("../public/data", import.meta.url));

// ----- parameter sets --------------------------------------------------------
// Every set is a function of the season, since one run can cover several.

const COMMON = (season) => ({
  LeagueID: "10", Season: String(season), SeasonType: "Regular Season",
  Counter: "0", Sorter: "DATE", Direction: "ASC", DateFrom: "", DateTo: "",
});

const ONOFF = (season) => ({
  LeagueID: "10", Season: String(season), SeasonType: "Regular Season",
  MeasureType: "Advanced", PerMode: "Totals", PlusMinus: "N", PaceAdjust: "N",
  Rank: "N", Outcome: "", Location: "", Month: "0", SeasonSegment: "",
  DateFrom: "", DateTo: "", OpponentTeamID: "0", VsConference: "", VsDivision: "",
  GameSegment: "", Period: "0", LastNGames: "0",
});

// Full WNBA filter set, deliberately WITHOUT the NBA-only TwoWay/ISTRound params.
const DASH_COMMON = (season) => ({
  LeagueID: "10", Season: String(season), SeasonType: "Regular Season",
  PerMode: "PerGame", MeasureType: "Advanced", PlusMinus: "N", PaceAdjust: "N",
  Rank: "N", Outcome: "", Location: "", Month: "0", SeasonSegment: "",
  DateFrom: "", DateTo: "", OpponentTeamID: "0", VsConference: "", VsDivision: "",
  Conference: "", Division: "", GameScope: "", GameSegment: "", Period: "0",
  ShotClockRange: "", LastNGames: "0", PORound: "0", TeamID: "0", DistanceRange: "",
});
const TEAM_DASH = (season) => ({ ...DASH_COMMON(season), PlayerExperience: "", PlayerPosition: "", StarterBench: "" });
const PLAYER_DASH = (season) => ({ ...TEAM_DASH(season), College: "", Country: "", DraftPick: "", DraftYear: "", Height: "", Weight: "" });
const LINEUP_DASH = (season) => ({ ...DASH_COMMON(season), GroupQuantity: "5", GameID: "" });

// Every attempt in the season, one row each, with the ACTION_TYPE label that
// shapeShotTypes buckets. ContextMeasure=FGA is what makes it return misses as
// well as makes — without it the whole breakdown would read as 100%.
const SHOT_CHART = (season) => ({
  LeagueID: "10", Season: String(season), SeasonType: "Regular Season",
  PlayerID: "0", TeamID: "0", GameID: "", ContextMeasure: "FGA",
  PlayerPosition: "", Outcome: "", Location: "", Month: "0", SeasonSegment: "",
  DateFrom: "", DateTo: "", OpponentTeamID: "0", VsConference: "", VsDivision: "",
  RookieYear: "", Period: "0", LastNGames: "0", ContextFilter: "", StartPeriod: "",
  EndPeriod: "", StartRange: "", EndRange: "", RangeType: "", AheadBehind: "",
  ClutchTime: "", PointDiff: "", GameSegment: "",
});

const DEFEND = (season, category) => ({
  LeagueID: "10", Season: String(season), SeasonType: "Regular Season",
  PerMode: "Totals", DefenseCategory: category, TeamID: "0",
  Conference: "", Division: "", PlayerExperience: "", PlayerPosition: "",
  StarterBench: "", Outcome: "", Location: "", Month: "0", SeasonSegment: "",
  DateFrom: "", DateTo: "", OpponentTeamID: "0", VsConference: "", VsDivision: "",
  PORound: "0", GameSegment: "", Period: "0", LastNGames: "0",
});

// ----- fetch + parse helpers -------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----- progress reporting -----------------------------------------------------
// Every step announces itself before it goes out and reports what came back when
// it lands. On a terminal the open line also ticks a seconds counter while we
// wait, so a slow endpoint (they get REQUEST_TIMEOUT_MS before giving up) reads
// as "still working" rather than a hung script. Redirected to a log file — the
// nightly job — the ticker is skipped and each step stays one static line.

const TTY = Boolean(process.stdout.isTTY);
const CLEAR_EOL = "\u001b[K"; // rub out the previous tick, which may be longer
const elapsed = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;
// Wall-clock HH:MM:SS for the log-only lines of a long step: a run that stalls
// at 3am should say where in the night it stalled.
const stamp = () => new Date().toTimeString().slice(0, 8);
let live = null; // { label, started, timer } while a step is in flight

function begin(label) {
  live = { label, started: Date.now(), timer: null };
  process.stdout.write(label);
  if (!TTY) return;
  live.timer = setInterval(() => {
    process.stdout.write(`\r${label}${elapsed(live.started)}${CLEAR_EOL}`);
  }, 1000);
  live.timer.unref(); // a ticking line must never be what keeps the run alive
}

// Write a permanent line in the middle of a step that is still running. On a
// terminal that means rubbing out the ticker, printing, and putting the ticker
// back; in a log there is no ticker to work around. A long backfill uses this to
// report every game as it lands instead of leaving one line to guess at.
function logDuring(line) {
  if (live) {
    // On a terminal the ticker owns the current line: rub it out, print, then
    // put it back, so the step still reads as running. In a log there is no
    // ticker but begin()'s label line is still open with no newline on it, so
    // the first line written has to close it — and once closed, the step's
    // final line has to carry the label itself (see `broke` at the call site).
    if (TTY) process.stdout.write(`\r${CLEAR_EOL}`);
    else if (!live.broke) {
      process.stdout.write("\n");
      live.broke = true;
    }
  }
  console.log(line);
  if (TTY && live) process.stdout.write(`${live.label}${elapsed(live.started)}${CLEAR_EOL}`);
}

/** Whether logDuring has closed the line begin() opened. */
const lineWasBroken = () => Boolean(live && live.broke);

// A step that threw past its own handler: stop the ticker and end the line, so
// the error that follows isn't written over a half-finished one.
function abandon() {
  if (!live) return;
  clearInterval(live.timer);
  if (TTY) process.stdout.write(`\r${live.label}${CLEAR_EOL}`);
  console.log("FAILED");
  live = null;
}

// Close the line begin() opened with whatever the step produced. Anything that
// took a moment carries its own timing, so the slow parts of a run are obvious.
function done(result) {
  if (!live) return void console.log(result);
  clearInterval(live.timer);
  const took = Date.now() - live.started;
  if (TTY) process.stdout.write(`\r${live.label}${CLEAR_EOL}`);
  console.log(took >= 1000 ? `${result} · ${elapsed(live.started)}` : result);
  live = null;
}

async function statsFetch(endpoint, params, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const usp = new URLSearchParams(params);
  const url = `${HOST}/stats/${endpoint}?${usp.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { headers: HEADERS, signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    throw new Error(e.name === "AbortError" ? `timed out after ${timeoutMs}ms` : e.message);
  }
  clearTimeout(timer);
  if (!res.ok) {
    let body = "";
    try { body = await res.text(); } catch (_) {}
    let detail = `HTTP ${res.status}`;
    if (body) {
      try {
        const j = JSON.parse(body);
        const msg = j.error || j.message || j.Message || "";
        if (msg) detail = `HTTP ${res.status}: ${msg}`;
      } catch (_) {
        const snippet = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
        if (snippet) detail = `HTTP ${res.status}: ${snippet}`;
      }
    }
    throw new Error(detail);
  }
  return res.json();
}

// The six standard shot zones we keep from leaguedash*shotlocations, mapped to
// short stable keys. The API also returns "Backcourt" and an aggregate
// "Corner 3" which we ignore (the two corners are kept separately).
const SHOT_ZONES = [
  ["Restricted Area", "ra"],
  ["In The Paint (Non-RA)", "paint"],
  ["Mid-Range", "mid"],
  ["Left Corner 3", "lc3"],
  ["Right Corner 3", "rc3"],
  ["Above the Break 3", "atb3"],
];

// Parse a leaguedash*shotlocations response. Its resultSet has a two-tier
// header: headers[0].columnNames are the zone names (in order), and
// headers[1].columnNames is a flat list of a few id columns followed by
// FGM,FGA,FG_PCT repeated once per zone. We locate each kept zone by its name
// and read the makes/attempts from the matching triplet. Returns
// [{ <idField>: ..., zones: [{ z, m, a }] }].
function shapeShotZones(json, idFields) {
  let sets = json.resultSets || json.resultSet || [];
  if (!Array.isArray(sets)) sets = [sets];
  const set = sets.find((s) => s && s.headers && s.headers.length) || sets[0];
  if (!set || !set.headers) return [];
  const zoneNames = (set.headers[0] && set.headers[0].columnNames) || [];
  const flat = (set.headers[1] && set.headers[1].columnNames) || [];
  const idCount = flat.length - zoneNames.length * 3; // 2 for teams, 6 for players
  // Column offset of the FGM cell for each kept zone.
  const zoneCols = SHOT_ZONES.map(([name, key]) => {
    const i = zoneNames.indexOf(name);
    return { key, col: i >= 0 ? idCount + i * 3 : -1 };
  });
  return (set.rowSet || []).map((row) => {
    const o = {};
    idFields.forEach((f, i) => (o[f] = row[i]));
    o.zones = zoneCols.map(({ key, col }) => ({
      z: key,
      m: col >= 0 ? n(row[col]) : 0,
      a: col >= 0 ? n(row[col + 1]) : 0,
    }));
    return o;
  });
}

// ----- shot action types -----------------------------------------------------
// stats.wnba.com has no Synergy play-type data (`synergyplaytypes` answers 200
// with zero rows for LeagueID=10, as do the whole tracking family:
// leaguedashplayerptshot, leaguedashptstats, playerdashptpass, and the hustle
// stats that carry screen assists). What it does have is `shotchartdetail`,
// which labels every attempt with an ACTION_TYPE — "Pullup Jump shot",
// "Cutting Layup Shot", "Step Back Jump shot", "Putback Layup Shot" and 33
// others. Those labels describe how the shot was created, so bucketing them
// gets most of the way to a play-type breakdown off a single request.
//
// What this can and cannot answer, so nobody reads more into it than it holds:
// spot-ups, cuts, putbacks and post-ups are close to honest — cuts and putbacks
// are labelled by the API rather than inferred. Pick-and-roll is NOT here. No
// feed records screens (the string "screen" never appears in play-by-play), so
// `pull3`/`pull2` mean "off the dribble", which is a P&R ball handler mixed in
// with isolations, and there is no roll-man bucket at all.
//
// Ten buckets, matched in order — the first pattern that hits wins, so the
// specific ones (cut, putback) come before the generic ones (rim, spot). Every
// action type lands somewhere; `other` exists so a label the API adds later is
// visibly uncategorised rather than silently dropped.
const SHOT_TYPES = [
  ["putback", /Putback|^Tip /i],           // second-chance finishes off an offensive board
  ["cut", /Cutting|Alley Oop/i],           // moving to the rim off a pass — the closest thing to a roll
  ["post", /Hook|Turnaround|Fadeaway/i],   // back-to-basket footwork
  ["float", /Floating/i],                  // floaters and runners in the lane
  ["pull", /Pullup|Pull-Up|Step Back|Running Jump/i], // off the dribble (split 2/3 below)
  ["drive", /Driving|Running .*Layup|Finger Roll|Reverse Layup/i], // attacking off the bounce
  ["rim", /Layup|Dunk/i],                  // plain layups and dunks, no other qualifier
  ["spot", /Jump/i],                       // caught and shot (split 2/3 below)
];

// Rows that aren't a shot. "No Shot" turns up a handful of times in the older
// archives (eight in 2017, none since) attached to goaltending and similar
// oddities; counting them would quietly pad a player's attempts with events she
// never took.
const NON_SHOT = /^No Shot$/i;

// `pull` and `spot` are the two buckets where the shot's distance changes what
// it means — a caught-and-shot three is a very different skill from a caught-
// and-shot mid-range — so each splits into a 2PT and a 3PT variant. The rest
// are close-range by nature and stay whole.
const SPLIT_BY_DISTANCE = new Set(["pull", "spot"]);

function classifyShot(actionType, shotType) {
  const hit = SHOT_TYPES.find(([, re]) => re.test(String(actionType)));
  if (!hit) return "other";
  const [key] = hit;
  if (!SPLIT_BY_DISTANCE.has(key)) return key;
  return String(shotType).startsWith("3") ? `${key}3` : `${key}2`;
}

// Roll `shotchartdetail`'s one-row-per-attempt into per-player, per-team and
// league-wide tallies. Buckets with no attempts are dropped rather than kept as
// zeroes: most players only ever touch half of them, and the team files are
// downloaded by the browser.
function shapeShotTypes(json) {
  const set = (json.resultSets || []).find((s) => s && s.name === "Shot_Chart_Detail");
  if (!set || !set.rowSet) return { byPlayer: new Map(), byTeam: new Map(), league: [] };
  const H = Object.fromEntries(set.headers.map((h, i) => [h, i]));

  const bump = (map, id, key, made) => {
    if (!map.has(id)) map.set(id, new Map());
    const buckets = map.get(id);
    const e = buckets.get(key) || { t: key, m: 0, a: 0 };
    e.a++; e.m += made;
    buckets.set(key, e);
  };
  const byPlayer = new Map();
  const byTeam = new Map();
  const league = new Map();

  // How many attempts carried no play context at all — a bare "Jump Shot" or
  // "Layup Shot" with none of the qualifiers the buckets key off. It runs ~35%
  // in recent seasons but ~68% before 2022, when the feed simply recorded less:
  // drives were logged as plain layups, pull-ups as plain jumpers. That pushes
  // an old season's breakdown toward `spot` and `rim` and away from `drive` and
  // `pull`, so the number rides along with the data and the UI can caveat a
  // season rather than show 2020 and 2025 side by side as equals.
  let generic = 0;
  let counted = 0;

  for (const row of set.rowSet) {
    const action = row[H.ACTION_TYPE];
    if (NON_SHOT.test(action)) continue;
    counted++;
    if (action === "Jump Shot" || action === "Layup Shot") generic++;
    const key = classifyShot(action, row[H.SHOT_TYPE]);
    const made = n(row[H.SHOT_MADE_FLAG]);
    bump(byPlayer, row[H.PLAYER_ID], key, made);
    bump(byTeam, row[H.TEAM_ID], key, made);
    bump(league, 0, key, made);
  }

  // Sort each player's buckets by volume so the UI can render them in order
  // without re-sorting, and the biggest part of a player's diet reads first.
  const flatten = (map) =>
    new Map([...map].map(([id, buckets]) => [id, [...buckets.values()].sort((a, b) => b.a - a.a)]));

  return {
    byPlayer: flatten(byPlayer),
    byTeam: flatten(byTeam),
    league: [...(league.get(0) || new Map()).values()].sort((a, b) => b.a - a.a),
    generic: counted ? Math.round((generic / counted) * 1000) / 10 : 0,
  };
}

// ----- defensive matchups ----------------------------------------------------
// `leaguedashptdefend` is the one tracking endpoint that WNBA data populates: it
// gives, per defender, the FG% shooters managed with her as the closest
// defender, next to what those same shooters normally shoot (NORMAL_FG_PCT).
// The gap between the two is the stat worth having — raw FG% allowed mostly
// measures who a defender happens to guard.
//
// One request per category rather than one per player: the per-player form
// (`playerdashptshotdefend`) needs ~180 calls a season against an endpoint that
// throttles, and this returns the same numbers for the whole league in six.
//
// Tracking only goes back to 2023. Earlier seasons answer with zero rows, which
// is correct rather than broken — see DEFEND_FIRST_SEASON.
const DEFEND_CATEGORIES = [
  ["Overall", "all"],
  ["3 Pointers", "3pt"],
  ["2 Pointers", "2pt"],
  ["Less Than 6Ft", "lt6"],
  ["Less Than 10Ft", "lt10"],
  ["Greater Than 15Ft", "gt15"],
];

// The first season with closest-defender tracking. Anything earlier has no
// defensive matchup data at all, so the fetch skips the requests instead of
// spending six round trips to be told nothing.
const DEFEND_FIRST_SEASON = 2023;

// Takes [categoryKey, resultSet] pairs straight off the API rather than row
// objects, because the columns that matter have to be found by position.
function shapeDefend(setsByCategory) {
  const byPlayer = new Map();
  const skipped = [];
  for (const [key, set] of setsByCategory) {
    if (!set || !Array.isArray(set.headers) || !Array.isArray(set.rowSet)) continue;
    const H = Object.fromEntries(set.headers.map((h, i) => [h, i]));

    // Every category ends with the same five columns in the same order — makes,
    // attempts, the FG% she allowed, the FG% those shooters normally manage,
    // and the gap between them. Only the *names* change: Overall calls them
    // D_FGM/D_FG_PCT/NORMAL_FG_PCT, threes use FG3M/FG3_PCT/NS_FG3_PCT, and the
    // distance splits use FGM_LT_06/LT_06_PCT/NS_LT_06_PCT and friends. Reading
    // the tail by position beats keeping six sets of names in sync by hand.
    const tail = set.headers.length - 5;
    const [cFgm, cFga, cPct, cNorm, cDiff] = [0, 1, 2, 3, 4].map((i) => tail + i);
    // ...but "the last five" is an assumption about someone else's API, so
    // check it holds before trusting the numbers. Both percentage columns say
    // so in their names; if they don't, the layout moved and this category is
    // dropped rather than written out as plausible-looking nonsense.
    if (tail < 0 || !/PCT/.test(set.headers[cPct] || "") || !/PCT/.test(set.headers[cNorm] || "")) {
      skipped.push(key);
      continue;
    }

    for (const row of set.rowSet) {
      const id = row[H.CLOSE_DEF_PERSON_ID];
      if (id == null) continue;
      if (!byPlayer.has(id)) byPlayer.set(id, []);
      byPlayer.get(id).push({
        c: key,
        gp: n(row[H.GP]),
        freq: pctOf(row[H.FREQ]),
        fgm: n(row[cFgm]),
        fga: n(row[cFga]),
        // Allowed, expected, and the difference — negative means shooters did
        // worse than usual against her, which is the direction that is good.
        pct: pctOf(row[cPct]),
        normPct: pctOf(row[cNorm]),
        diff: pctOf(row[cDiff]),
      });
    }
  }
  // Keep the categories in DEFEND_CATEGORIES order regardless of which request
  // came back first, so every player's row reads the same way.
  const order = new Map(DEFEND_CATEGORIES.map(([, key], i) => [key, i]));
  for (const list of byPlayer.values()) list.sort((a, b) => order.get(a.c) - order.get(b.c));
  return { byPlayer, skipped };
}

function toObjects(json, name) {
  let sets = json.resultSets || json.resultSet || [];
  if (!Array.isArray(sets)) sets = [sets];
  let set = name ? sets.find((s) => s && s.name === name) : sets[0];
  if (!set) set = sets.find((s) => s && s.headers && s.headers.length);
  if (!set || !set.headers) return [];
  const cols = set.headers;
  return (set.rowSet || []).map((row) => {
    const o = {};
    cols.forEach((c, i) => (o[c] = row[i]));
    return o;
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(iso) {
  const [, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  if (!m || !d) return String(iso);
  return `${MONTHS[m - 1]} ${d}`;
}
/**
 * A game id as "CHI @ MIN · Aug 14" — who played and when. Home is the side
 * whose MATCHUP reads " vs" (the away row reads " @ "), so the two teams come
 * out in the order a schedule prints them rather than whatever order the rows
 * arrived in.
 *
 * Returns a function because both per-game backfills (rotations and assists)
 * label their progress lines this way, and neither should be guessing at the
 * home side on its own.
 */
function makeGameLabel(rowsByGame, abbrById) {
  return (id) => {
    const pair = rowsByGame.get(id) || [];
    if (!pair.length) return String(id);
    const when = pair[0].GAME_DATE ? ` · ${fmtDate(pair[0].GAME_DATE)}` : "";
    if (pair.length < 2) return `${String(pair[0].MATCHUP || id)}${when}`;
    const home = pair.find((r) => String(r.MATCHUP || "").includes(" vs")) || pair[1];
    const away = pair.find((r) => r !== home) || pair[0];
    const ab = (r) => r.TEAM_ABBREVIATION || abbrById.get(r.TEAM_ID) || "???";
    return `${ab(away)} @ ${ab(home)}${when}`;
  };
}

const n = (v) => (v == null ? 0 : Number(v) || 0);
const sumPts = (logs) => logs.reduce((a, l) => a + l.pts, 0);
const r1 = (v) => Math.round(n(v) * 10) / 10;
const pctOf = (v) => Math.round(n(v) * 1000) / 10;
function lastName(name) { const p = String(name).trim().split(" "); return p[p.length - 1]; }
function cleanLineup(g) { return String(g).split(" - ").map((s) => lastName(s)).join(" / "); }
function splitName(full) {
  const parts = String(full).trim().split(" ");
  return { teamName: parts[parts.length - 1], city: parts.slice(0, -1).join(" ") };
}

// ----- per-team transforms ---------------------------------------------------

function buildGames(teamRows, teamId, rowsByGame, scoreOf) {
  return teamRows
    .filter((r) => r.TEAM_ID === teamId)
    .sort((a, b) => (a.GAME_DATE < b.GAME_DATE ? -1 : 1))
    .map((r) => {
      const pair = rowsByGame.get(r.GAME_ID) || [];
      const opp = pair.find((x) => x.TEAM_ID !== teamId);
      const oppId = opp ? opp.TEAM_ID : null;
      // The team game-log PTS is the final (OT-inclusive) score, but it can
      // briefly lag for a just-finished game and show a regulation tie. The sum
      // of a team's players' points is always the final total, so take whichever
      // is larger — that guarantees overtime scoring is reflected.
      const tm = Math.max(n(r.PTS), scoreOf(r.GAME_ID, teamId));
      const op = opp ? Math.max(n(opp.PTS), scoreOf(r.GAME_ID, oppId)) : null;
      return {
        id: r.GAME_ID, date: fmtDate(r.GAME_DATE),
        opp: opp ? opp.TEAM_ABBREVIATION : String(r.MATCHUP || "").split(/ vs\.? | @ /)[1] || "",
        home: String(r.MATCHUP || "").includes(" vs"),
        w: r.WL === "W", tm, op,
      };
    })
    .filter((g) => (g.tm || 0) > 0 || (g.op || 0) > 0) // drop unplayed / not-yet-scored games
    .map((g, idx) => ({ ...g, i: idx })); // contiguous game indices after filtering
}

/**
 * League standings, from the same team game log the per-team game lists are
 * built from. Nothing here is a fresh request: it's the one table a league-wide
 * page has to open with, and computing it once at fetch time keeps the home
 * page from having to download all fifteen team files to add up W-L.
 *
 * Sorted the way the WNBA seeds: win percentage, with ties broken by the
 * league's tiebreakers (see breakTies). There are no conferences in the
 * standings — the league dropped that split for playoff seeding, so this is
 * one table.
 */
function buildStandings(teamRows, teamIds, rowsByGame, scoreOf) {
  const byTeam = new Map(teamIds.map((id) => [id, []]));
  const chronological = [...teamRows].sort((a, b) => (a.GAME_DATE < b.GAME_DATE ? -1 : 1));
  for (const r of chronological) {
    const list = byTeam.get(r.TEAM_ID);
    if (!list) continue;
    const opp = (rowsByGame.get(r.GAME_ID) || []).find((x) => x.TEAM_ID !== r.TEAM_ID);
    const tm = Math.max(n(r.PTS), scoreOf(r.GAME_ID, r.TEAM_ID));
    const op = opp ? Math.max(n(opp.PTS), scoreOf(r.GAME_ID, opp.TEAM_ID)) : 0;
    if (tm <= 0 && op <= 0) continue; // scheduled but not yet played
    list.push({ w: r.WL === "W", home: String(r.MATCHUP || "").includes(" vs"), tm, op, oppId: opp ? opp.TEAM_ID : null });
  }

  const rows = [];
  for (const [teamId, games] of byTeam) {
    const gp = games.length;
    const w = games.filter((g) => g.w).length;
    const rec = (arr) => [arr.filter((g) => g.w).length, arr.filter((g) => !g.w).length];
    const [l10w, l10l] = rec(games.slice(-10));
    const [homeW, homeL] = rec(games.filter((g) => g.home));
    const [awayW, awayL] = rec(games.filter((g) => !g.home));
    // Signed run of the same result, most recent first: +3 = won the last three.
    let streak = 0;
    for (let i = games.length - 1; i >= 0; i--) {
      if (i < games.length - 1 && games[i].w !== games[i + 1].w) break;
      streak += games[i].w ? 1 : -1;
    }
    const pf = games.reduce((a, g) => a + g.tm, 0);
    const pa = games.reduce((a, g) => a + g.op, 0);
    rows.push({
      teamId,
      gp, w, l: gp - w,
      pct: gp ? Math.round((w / gp) * 1000) / 1000 : 0,
      pf: gp ? r1(pf / gp) : 0,
      pa: gp ? r1(pa / gp) : 0,
      diff: gp ? r1((pf - pa) / gp) : 0,
      streak,
      l10w, l10l, homeW, homeL, awayW, awayL,
    });
  }

  const sorted = [];
  const byPct = [...rows].sort((a, b) => b.pct - a.pct);
  for (let i = 0; i < byPct.length; ) {
    let j = i + 1;
    while (j < byPct.length && byPct[j].pct === byPct[i].pct) j++;
    sorted.push(...breakTies(byPct.slice(i, j), byTeam, rows));
    i = j;
  }
  rows.length = 0;
  rows.push(...sorted);
  // Games behind the leader, the usual half-game arithmetic.
  const lead = rows[0];
  return rows.map((t, i) => ({
    ...t,
    rank: i + 1,
    gb: lead ? Math.round((((lead.w - t.w) + (t.l - lead.l)) / 2) * 10) / 10 : 0,
  }));
}

/**
 * Orders teams tied on win percentage using the WNBA's tiebreakers, in order:
 *   1. win percentage in games among the tied teams (head-to-head)
 *   2. win percentage against teams at .500 or better
 *   3. point differential in games among the tied teams
 *   4. point differential in all games
 * Each step is applied to the whole group; any subset still tied after a step
 * starts over from step 1 on its own (so a three-way tie that shakes out to
 * two teams goes back to their head-to-head).
 */
function breakTies(group, byTeam, allRows) {
  if (group.length < 2) return group;
  const winning = new Set(allRows.filter((t) => t.pct >= 0.5).map((t) => t.teamId));
  const pct = (games) => (games.length ? games.filter((g) => g.w).length / games.length : 0);
  const pdiff = (games) => games.reduce((a, g) => a + g.tm - g.op, 0);
  const ids = new Set(group.map((t) => t.teamId));
  const among = (t) => byTeam.get(t.teamId).filter((g) => ids.has(g.oppId));
  const steps = [
    (t) => pct(among(t)),
    (t) => pct(byTeam.get(t.teamId).filter((g) => winning.has(g.oppId))),
    (t) => pdiff(among(t)),
    (t) => pdiff(byTeam.get(t.teamId)),
  ];
  for (const step of steps) {
    const keyed = group.map((t) => ({ t, k: step(t) })).sort((a, b) => b.k - a.k);
    if (keyed[0].k === keyed[keyed.length - 1].k) continue; // didn't separate anyone
    const out = [];
    for (let i = 0; i < keyed.length; ) {
      let j = i + 1;
      while (j < keyed.length && keyed[j].k === keyed[i].k) j++;
      out.push(...breakTies(keyed.slice(i, j).map((x) => x.t), byTeam, allRows));
      i = j;
    }
    return out;
  }
  return group; // still level after every tiebreaker — the league flips a coin
}

// ----- playoff bracket -------------------------------------------------------

// Postseason game IDs read 104 + season + 00 + round + series + game number:
// 1042600213 is the 2026 semifinal series "21", game 3. Regular-season games
// are 102…, so the prefix alone tells the two apart.
const PLAYOFF_GAME = /^104\d{7}$/;
const ROUND_NAMES = { 1: "First round", 2: "Semifinals", 3: "Finals" };

/**
 * The bracket, built from the schedule's postseason games: one entry per
 * series with its seeds, the series score, and every game (played or not).
 *
 * Teams the schedule hasn't filled in yet (a semifinal before the first round
 * is done) come through as 0 and stay null here, so the app can draw the slot
 * as "winner of …". Seeds are the final regular-season standings rank.
 *
 * Series length is the highest game number the schedule lists for the round.
 * If-necessary games can drop off the schedule once a series is decided, so
 * the length never shrinks below what the previous fetch saw.
 */
function buildPlayoffs(games, standings, prev) {
  if (!games.length) return null;
  const seedOf = new Map(standings.map((t) => [t.teamId, t.rank]));
  const prevBestOf = new Map(((prev && prev.rounds) || []).map((r) => [r.round, r.bestOf]));

  const bySeries = new Map();
  for (const g of games) {
    const id = String(g.id);
    const key = id.slice(7, 9); // round + series digit
    const list = bySeries.get(key) || [];
    list.push({ ...g, game: Number(id.slice(9)) });
    bySeries.set(key, list);
  }

  const rounds = new Map();
  for (const [key, list] of [...bySeries].sort(([a], [b]) => a.localeCompare(b))) {
    list.sort((a, b) => a.game - b.game);
    const round = Number(key[0]);
    const teams = [...new Set(list.flatMap((g) => [g.home, g.away]).filter(Boolean))];
    // Higher seed first; game 1 is at their place, so that breaks any doubt.
    teams.sort((a, b) => (seedOf.get(a) ?? 99) - (seedOf.get(b) ?? 99));
    const [high = null, low = null] = teams;
    const winsOf = (tid) =>
      list.filter((g) => g.status === 3 && (g.home === tid ? g.homeScore > g.awayScore : g.away === tid && g.awayScore > g.homeScore)).length;
    const r = rounds.get(round) || { round, name: ROUND_NAMES[round] || `Round ${round}`, bestOf: 0, series: [] };
    r.bestOf = Math.max(r.bestOf, prevBestOf.get(round) || 0, ...list.map((g) => g.game));
    r.series.push({
      id: key,
      high, low,
      highSeed: high ? seedOf.get(high) ?? null : null,
      lowSeed: low ? seedOf.get(low) ?? null : null,
      highWins: high ? winsOf(high) : 0,
      lowWins: low ? winsOf(low) : 0,
      games: list.map((g) => ({ ...g, home: g.home || null, away: g.away || null })),
    });
    rounds.set(round, r);
  }

  // A winner once someone reaches a majority of the round's length.
  for (const r of rounds.values()) {
    const need = Math.ceil(r.bestOf / 2);
    for (const s of r.series) {
      s.winner = s.highWins >= need ? s.high : s.lowWins >= need ? s.low : null;
    }
  }
  const out = [...rounds.values()].sort((a, b) => a.round - b.round);
  const last = out[out.length - 1];
  const champion = last && last.series.length === 1 ? last.series[0].winner : null;
  return { rounds: out, champion };
}

// The per-game categories the league leaderboard carries, in display order.
const LEADER_CATS = [
  ["pts", "Points"],
  ["reb", "Rebounds"],
  ["ast", "Assists"],
  ["stl", "Steals"],
  ["blk", "Blocks"],
];

/**
 * The league's per-game leaders in each category — top five, qualified players
 * only. Built from the player game log that's already in memory. Players are
 * identified by name + team so the app can resolve them to a player page
 * through league.json's own roster slugs rather than carrying a second set.
 */
function buildLeaders(playerRows, gpByTeam, { top = 5 } = {}) {
  const byPlayer = new Map();
  for (const r of playerRows) {
    let p = byPlayer.get(r.PLAYER_ID);
    if (!p) {
      p = { name: r.PLAYER_NAME, teamId: r.TEAM_ID, gp: 0, pts: 0, reb: 0, ast: 0, stl: 0, blk: 0 };
      byPlayer.set(r.PLAYER_ID, p);
    }
    // Traded mid-season: her leaderboard row belongs to whoever she plays for now.
    p.teamId = r.TEAM_ID;
    p.gp++;
    p.pts += n(r.PTS);
    p.reb += n(r.OREB) + n(r.DREB);
    p.ast += n(r.AST);
    p.stl += n(r.STL);
    p.blk += n(r.BLK);
  }

  const qualified = [...byPlayer.values()].filter(
    (p) => p.gp >= Math.max(1, Math.ceil(LEADER_MIN_SHARE * (gpByTeam.get(p.teamId) || 0)))
  );
  const leaders = {};
  for (const [key] of LEADER_CATS) {
    leaders[key] = qualified
      .map((p) => ({ name: p.name, teamId: p.teamId, gp: p.gp, v: r1(p[key] / p.gp) }))
      .sort((a, b) => b.v - a.v)
      .slice(0, top);
  }
  return leaders;
}

function buildRoster(playerRows, teamId, idToIndex, meta) {
  const byPlayer = new Map();
  for (const r of playerRows) {
    if (r.TEAM_ID !== teamId) continue;
    const gi = idToIndex.get(r.GAME_ID);
    if (gi == null) continue;
    if (!byPlayer.has(r.PLAYER_ID)) {
      const m = meta.get(r.PLAYER_ID) || {};
      byPlayer.set(r.PLAYER_ID, { playerId: r.PLAYER_ID, name: r.PLAYER_NAME, pos: m.pos || "", num: m.num || "", logs: [] });
    }
    const pts = n(r.PTS), fga = n(r.FGA), fta = n(r.FTA), fgm = n(r.FGM), tpm = n(r.FG3M);
    const tsDen = 2 * (fga + 0.44 * fta);
    byPlayer.get(r.PLAYER_ID).logs.push({
      g: gi, pts, fgm, fga, tpm, tpa: n(r.FG3A), ftm: n(r.FTM), fta,
      orb: n(r.OREB), drb: n(r.DREB), ast: n(r.AST), stl: n(r.STL), blk: n(r.BLK),
      tov: n(r.TOV), pf: n(r.PF), min: parseInt(r.MIN, 10) || 0, pm: n(r.PLUS_MINUS),
      ts: tsDen > 0 ? Math.round((pts / tsDen) * 1000) / 10 : 0,
    });
  }
  return [...byPlayer.values()]
    .map((p) => ({ ...p, logs: p.logs.sort((a, b) => a.g - b.g) }))
    .filter((p) => p.logs.length > 0)
    .sort((a, b) => sumPts(b.logs) - sumPts(a.logs));
}

function shapeOnOff(json) {
  const onRows = toObjects(json, "PlayersOnCourtTeamPlayerOnOffDetails");
  const offRows = toObjects(json, "PlayersOffCourtTeamPlayerOnOffDetails");
  const offMap = new Map(offRows.map((r) => [r.VS_PLAYER_ID, r]));
  return onRows.map((on) => {
    const off = offMap.get(on.VS_PLAYER_ID);
    if (!off) return null;
    const offOn = n(on.OFF_RATING), offOff = n(off.OFF_RATING);
    const defOn = n(on.DEF_RATING), defOff = n(off.DEF_RATING);
    const offDiff = Math.round((offOn - offOff) * 10) / 10;
    const defDiff = Math.round((defOn - defOff) * 10) / 10;
    return {
      playerId: on.VS_PLAYER_ID, name: on.VS_PLAYER_NAME, minOn: parseInt(on.MIN, 10) || 0,
      offOn, offOff, defOn, defOff, offDiff, defDiff,
      netDiff: Math.round((offDiff - defDiff) * 10) / 10,
    };
  }).filter(Boolean);
}

function shapePlayerAdv(rows) {
  return rows.map((r) => ({
    playerId: r.PLAYER_ID, name: r.PLAYER_NAME, gp: n(r.GP), min: r1(r.MIN),
    usg: pctOf(r.USG_PCT), ts: pctOf(r.TS_PCT), astPct: pctOf(r.AST_PCT),
    rebPct: pctOf(r.REB_PCT), net: r1(r.NET_RATING), pie: pctOf(r.PIE),
  }));
}

function shapeLineups(rows) {
  return rows.map((r) => ({
    id: r.GROUP_ID, name: cleanLineup(r.GROUP_NAME), gp: n(r.GP), min: r1(r.MIN),
    off: r1(r.OFF_RATING), def: r1(r.DEF_RATING), net: r1(r.NET_RATING),
  })).sort((a, b) => b.min - a.min).slice(0, 8);
}

// ----- rotations (substitution patterns) -------------------------------------
// Every other dataset here is one request for the whole league. Rotations are
// not: `gamerotation` is per game, and it answers with one row per stint —
// when a player came on, when she came off, and what happened while she was
// out there. That's the only endpoint that carries substitution timing at all
// (playbyplayv3 has SUB events, but names the incoming player by surname only,
// so it would need roster name-matching; gamerotation gives person ids on both
// sides of the swap).
//
// Per game means ~570 requests for a full season against an endpoint that is
// slow and lossy in equal measure. A game nobody has asked for recently takes
// the origin ~30 seconds to build, and a good share of the current season comes
// back 500 at the end of that wait rather than 200 — a sample of eight missing
// 2026 games answered twice and 500'd six times, every one of them after the
// full half minute. Both outcomes are then edge-cached, so a game that failed
// is quick to fail again for a while. On top of that the endpoint degrades
// under sustained use: measured from one IP over an afternoon, a 44-game pass
// at 500ms spacing came back 50%, and by the third pass under 40%.
//
// The design follows from that: every game is cached to its own file and never
// refetched, one retry rather than an escalating chain, a small fixed number of
// games attempted per run, and whatever fails is simply left for another night.
// A season fills in over several nights instead of one long run, and no run is
// unbounded. Because a run only gets a few games, which few it picks matters —
// see the attempt ledger below.
//
//     public/data/<season>/rotations/<gameId>.json
//
// One file per game rather than one per season so a nightly commit adds a few
// KB instead of rewriting a megabyte, and so the per-game stints stay on disk
// for anything that wants the game-level timeline later. The site itself only
// reads the season aggregate this builds into each team's bundle.

const ROTATION_DELAY_MS = 1200; // slower than the rest: this endpoint throttles
const ROTATION_BACKOFF_MS = [0, 4000]; // one retry; the rest is tomorrow's problem
// This endpoint is edge-cached, and the two cases look nothing alike:
//
//   warm (someone has asked for this game before)   ~0.1-0.4s
//   cold (the origin has to build the response)     ~27-31s, hit or miss
//
// A cold game sits open for about half a minute and then answers — sometimes
// 200 with the stints, more often 500 — and whichever it was is cached, so the
// next request for that game is instant. An earlier version of this read the
// warm number as "a rotation that is coming back comes back in ~300ms" and cut
// requests off at eight seconds, which is inside the dead zone where a cold
// game has told us nothing yet: every cold request aborted, successes included,
// so nothing new was ever fetched once the warm games ran out. The ceiling here
// sits past the origin's own ~30s timeout instead, so a cold game gets to
// finish and say which of the two it was.
const ROTATION_TIMEOUT_MS = 35000;
// The schedule is cut into blocks this size for the "quarter of the season"
// toggles. A WNBA regular season is 44 games, so eleven is exactly a quarter;
// a season of a different length just gets a short final block.
const SEGMENT_GAMES = 11;
// A hard ceiling on time spent fetching new rotations in one run. With most
// games failing, 167 attempts × (timeout + backoff) ran well over an hour —
// fine on a laptop, not fine in a nightly job that has to finish. Whatever is
// left when the budget runs out is simply next run's work, which is how this
// step already treats failures.
const ROTATION_BUDGET_MS = 10 * 60 * 1000;
// How many games this step will *attempt* in one run — not how many succeed.
// The endpoint answers a cold request in ~300ms and then degrades: a long pass
// spends most of its time collecting 500s and timeouts, and the games it burns
// through are lost to the run either way. A small nightly nibble stays inside
// the window where the endpoint still answers, so a handful of games a night
// backfills a season faster than one long throttled pass. Whatever is left is
// next run's work, which is how this step already treats failures.
// Override with `--rotation-limit N` (`--rotation-limit 0` for no cap) when
// backfilling by hand.
const ROTATION_MAX_PER_RUN = 5;
const REGULATION_MIN = 40; // the heat map's x-axis; overtime is counted in the
                           // per-player totals but has no column of its own

const rotationPath = (dir, season, gameId) =>
  join(dir, String(season), "rotations", `${gameId}.json`);

// ----- the attempt ledger -----
// A run attempts a handful of games and takes them from the front of the
// missing list, so without a memory of what it already tried it picks the same
// handful every night. That is fine when a failure is bad luck and fatal when
// it isn't: the games at the front of 2026's backlog are ones the origin 500s
// on every time, and they sat there blocking the queue while games later in the
// season that answer fine were never reached at all.
//
// So failures are written down. Games that have never been tried go first,
// then games tried once, and so on — the backlog rotates, every game gets its
// turn, and a game that is simply not there costs one attempt per pass through
// instead of every attempt this step will ever make. Successes drop out of the
// ledger with their file on disk; the entries that remain are a useful record
// in their own right of which games the endpoint won't answer for.
const attemptsPath = (dir, season) =>
  join(dir, String(season), "rotations", "_attempts.json");

async function readAttempts(dir, season) {
  try {
    const j = JSON.parse(await readFile(attemptsPath(dir, season), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch (_) {
    return {};
  }
}

/**
 * One game's stints, in the compact shape that goes to disk. Times are tenths
 * of a second of elapsed game clock, exactly as the endpoint gives them, so
 * nothing is lost to rounding here — 0 is tip-off, 24000 the end of regulation.
 */
function shapeRotation(json) {
  const stints = [];
  const names = {};
  for (const rs of (json && json.resultSets) || []) {
    const at = Object.fromEntries(rs.headers.map((h, i) => [h, i]));
    for (const row of rs.rowSet) {
      const pid = row[at.PERSON_ID];
      if (pid == null) continue;
      names[pid] = `${row[at.PLAYER_FIRST] || ""} ${row[at.PLAYER_LAST] || ""}`.trim();
      stints.push([
        row[at.TEAM_ID], pid,
        row[at.IN_TIME_REAL], row[at.OUT_TIME_REAL],
        row[at.PLAYER_PTS], row[at.PT_DIFF],
      ]);
    }
  }
  return stints.length ? { names, stints } : null;
}

/** A game already on disk, or null if we've never successfully fetched it. */
async function readRotation(dir, season, gameId) {
  try {
    const g = JSON.parse(await readFile(rotationPath(dir, season, gameId), "utf8"));
    return g && Array.isArray(g.stints) ? g : null;
  } catch (_) {
    return null;
  }
}

/**
 * Fill in every game of the season not already cached, and return the full set
 * keyed by game id. Games that fail are simply left out — the next run picks
 * them up, and a season is useful long before it's complete.
 *
 * This is by far the longest step in a run, so it narrates itself: `onPlan`
 * fires once the cache has been read (how much work there actually is), and
 * `onProgress` fires after every game with which game it was and how it went.
 */
async function fetchRotations(dir, season, gameIds, { onPlan, onProgress, limit = ROTATION_MAX_PER_RUN } = {}) {
  const byGame = new Map();
  const missing = [];
  for (const id of gameIds) {
    const cached = await readRotation(dir, season, id);
    if (cached) byGame.set(id, cached);
    else missing.push(id);
  }

  // Least-tried first, and within that oldest first (the order the schedule
  // came in), so a backlog drains from the start of the season rather than
  // leaving holes scattered through it — but never at the cost of getting
  // stuck on the same failures, which is what plain oldest-first did.
  const attempts = await readAttempts(dir, season);
  const triedBefore = (id) => (attempts[id] && attempts[id].n) || 0;
  const ordered = missing
    .map((id, i) => ({ id, i }))
    .sort((a, b) => triedBefore(a.id) - triedBefore(b.id) || a.i - b.i)
    .map((m) => m.id);
  const queue = limit > 0 ? ordered.slice(0, limit) : ordered;
  const deferred = missing.length - queue.length;
  // How many of this run's picks are games we've failed on before, which is the
  // difference between "the backfill is working through the season" and "the
  // backfill is on its third lap of games that don't exist".
  const retries = queue.filter((id) => triedBefore(id) > 0).length;

  // Roughly what the loop below costs. Every game here is one the cache has
  // never been asked for, so the honest unit is the cold ~30s rather than the
  // warm ~0.3s — and a game that fails costs about the same as one that
  // answers. The point is to set an expectation, not to predict.
  if (onPlan) {
    onPlan({
      total: gameIds.length,
      cached: byGame.size,
      missing: missing.length,
      queued: queue.length,
      deferred,
      retries,
      // A cold game is ~30s whether it answers or not, so that — not the warm
      // ~0.3s — is what a run of new games actually costs.
      estMs: queue.length * (ROTATION_TIMEOUT_MS + ROTATION_DELAY_MS),
    });
  }

  const failed = [];
  const deadline = Date.now() + ROTATION_BUDGET_MS;
  let ranOut = 0;
  for (const [i, id] of queue.entries()) {
    if (Date.now() > deadline) {
      ranOut = queue.length - i;
      break;
    }
    let game = null;
    let lastErr = "";
    let tries = 0;
    const startedAt = Date.now();
    for (const wait of ROTATION_BACKOFF_MS) {
      if (wait) await sleep(wait);
      tries += 1;
      try {
        game = shapeRotation(
          await statsFetch("gamerotation", { GameID: id, LeagueID: "10" }, { timeoutMs: ROTATION_TIMEOUT_MS })
        );
        if (game) break;
        lastErr = "no stint rows returned";
      } catch (e) {
        lastErr = e.message;
      }
    }
    if (game) {
      await writeJson(rotationPath(dir, season, id), game);
      byGame.set(id, game);
      delete attempts[id]; // the file on disk is the record now
    } else {
      failed.push({ id, error: lastErr });
      attempts[id] = { n: triedBefore(id) + 1, last: new Date().toISOString().slice(0, 10), error: lastErr };
    }
    if (onProgress) {
      onProgress({
        done: i + 1,
        total: queue.length,
        failed: failed.length,
        id,
        ok: Boolean(game),
        error: lastErr,
        tries,
        ms: Date.now() - startedAt,
        players: game ? Object.keys(game.names).length : 0,
        stints: game ? game.stints.length : 0,
        deadline,
      });
    }
    await sleep(ROTATION_DELAY_MS);
  }

  // One write for the run rather than one per game: this is a bookkeeping file,
  // and a nightly commit should carry a single small diff of it.
  if (queue.length) await writeJson(attemptsPath(dir, season), attempts);

  return {
    byGame,
    cached: gameIds.length - missing.length,
    fetched: queue.length - failed.length - ranOut,
    failed,
    ranOut,
    deferred, // held back by the per-run cap, not by failure or the budget
    retries, // of this run's picks, how many we had already failed on before
  };
}

/**
 * Roll a set of one team's games up into a per-player rotation profile.
 *
 * `heat[m]` is the share of her own appearances a player was on the floor
 * during minute m of the game — her availability is divided out, so a starter
 * who missed a month still reads as a starter rather than as a faint row. The
 * denominator is on the row as `gp` so a thin sample is visible rather than
 * implied.
 *
 * `games` is [{ stints, names }] — one team's slice of however many games the
 * caller wants summed, which is what lets the same code do the whole season and
 * each quarter of it.
 */
function summariseRotation(games) {
  const players = new Map();

  for (const { stints: gameStints, names } of games) {
    // Group by player first: "appearances" and "did she start" are per player
    // per game, not per stint.
    const byPlayer = new Map();
    for (const [pid, tin, tout, pts, diff] of gameStints) {
      if (!byPlayer.has(pid)) byPlayer.set(pid, []);
      byPlayer.get(pid).push({ in: tin / 10, out: tout / 10, pts, diff });
    }

    for (const [pid, stints] of byPlayer) {
      if (!players.has(pid)) {
        players.set(pid, {
          id: pid, name: names[pid] || String(pid),
          gp: 0, starts: 0, stints: 0, secs: 0, plus: 0,
          firstIn: [], lens: [], heat: new Array(REGULATION_MIN).fill(0),
        });
      }
      const p = players.get(pid);
      p.name = names[pid] || p.name;
      p.gp++;
      stints.sort((a, b) => a.in - b.in);
      if (stints[0].in === 0) p.starts++;
      else p.firstIn.push(stints[0].in);

      for (const s of stints) {
        const len = s.out - s.in;
        if (!(len > 0)) continue; // a zero-length stint is a data artefact, not a shift
        p.stints++;
        p.secs += len;
        p.plus += s.diff || 0;
        p.lens.push(len);
        // Spread the stint across the game-minutes it covers. Overtime falls
        // off the end of `heat` but is still in `secs`, so minutes per game
        // stays the true number.
        const from = Math.floor(s.in / 60);
        const to = Math.min(REGULATION_MIN - 1, Math.floor((s.out - 0.001) / 60));
        for (let m = Math.max(0, from); m <= to; m++) {
          p.heat[m] += Math.min(s.out, (m + 1) * 60) - Math.max(s.in, m * 60);
        }
      }
    }
  }

  return [...players.values()]
    .filter((p) => p.stints > 0)
    .map((p) => ({
      id: p.id,
      name: p.name,
      gp: p.gp,
      starts: p.starts,
      mpg: r1(p.secs / p.gp / 60),
      stints: Math.round((p.stints / p.gp) * 100) / 100,
      avgStint: r1(p.lens.reduce((a, b) => a + b, 0) / p.lens.length / 60),
      // Average clock time of her first appearance in the games she came off
      // the bench; null for a player who has never not started.
      firstIn: p.firstIn.length ? r1(p.firstIn.reduce((a, b) => a + b, 0) / p.firstIn.length / 60) : null,
      plus: r1(p.plus / p.gp),
      heat: p.heat.map((s) => Math.round((s / (60 * p.gp)) * 100)),
    }))
    .sort((a, b) => b.mpg - a.mpg);
}

/**
 * Collapse a season of stints into one rotation profile per team, plus the same
 * profile recomputed over each quarter of the schedule.
 *
 * A rotation is not one fact about a season — it's the thing a coach spends the
 * season changing. So alongside the whole-season view, the schedule is cut into
 * SEGMENT_GAMES-game blocks and each is summarised separately, which is what
 * makes a starter's promotion or a veteran's fade visible instead of averaged
 * away.
 *
 * Blocks are cut on each team's own chronological schedule position
 * (`orderByTeam`), not on the games we happen to hold rotation data for — so
 * "games 1-11" always means the season's first eleven, and a block with gaps
 * reports a smaller `games` rather than silently pulling in the twelfth.
 */
function aggregateRotations(byGame, teamIds, orderByTeam, segmentSize = SEGMENT_GAMES) {
  // Split every game's stints by team once, so each team only walks its own.
  const perTeamGame = new Map(teamIds.map((id) => [id, new Map()]));
  for (const [gameId, game] of byGame) {
    for (const [teamId, pid, tin, tout, pts, diff] of game.stints) {
      const teamGames = perTeamGame.get(teamId);
      if (!teamGames) continue; // a team not in this season's league (shouldn't happen)
      if (!teamGames.has(gameId)) teamGames.set(gameId, { stints: [], names: game.names });
      teamGames.get(gameId).stints.push([pid, tin, tout, pts, diff]);
    }
  }

  const out = new Map();
  for (const [teamId, teamGames] of perTeamGame) {
    if (!teamGames.size) continue;
    const order = orderByTeam.get(teamId) || [...teamGames.keys()];

    const all = summariseRotation([...teamGames.values()]);

    // One block per SEGMENT_GAMES games of the schedule, including blocks we
    // hold no data for yet — the UI shows those as an empty quarter, which is
    // the honest answer rather than a missing button.
    const segments = [];
    for (let start = 0; start < order.length; start += segmentSize) {
      const slice = order.slice(start, start + segmentSize);
      const held = slice.map((id) => teamGames.get(id)).filter(Boolean);
      segments.push({
        from: start + 1,
        to: start + slice.length,
        scheduled: slice.length,
        games: held.length,
        players: held.length ? summariseRotation(held) : [],
      });
    }

    out.set(teamId, { games: teamGames.size, scheduled: order.length, segmentSize, players: all, segments });
  }
  return out;
}

// ----- assists (who created what) --------------------------------------------
//
// Everything above can say who passed and who scored, but never that this
// player's pass produced that player's shot. That link lives only in the play-
// by-play: `playbyplayv2` marks every made field goal with PLAYER1_ID as the
// scorer and PLAYER2_ID as the assister — 0 when nobody assisted — as person
// ids rather than names, so no roster matching is needed to read it.
//
// What play-by-play does not carry in a usable form is what kind of shot was
// created; its description is prose. That comes free from `shotchartdetail`,
// which a run already fetches once for the whole season and which stamps every
// attempt with a GAME_EVENT_ID. That id is the play-by-play's EVENTNUM, so the
// two join exactly — measured on a full game, all 65 made field goals matched
// with no scorer disagreement, overtime included, provided the play-by-play is
// asked for enough periods (see PBP_PARAMS).
//
// This is emphatically NOT Synergy play-type data, and nothing here should be
// read as pick-and-roll or isolation frequency. stats.wnba.com publishes no
// Synergy data for this league — `synergyplaytypes` answers 500, and the whole
// tracking family (leaguedashptstats, playerdashptpass, the hustle stats that
// carry screen assists) answers 200 with zero rows — and no feed records
// screens at all. So a pass is described by the shot at the end of it, in the
// same buckets the shot-type breakdown already uses.
//
// The cost has the same shape as rotations: one request per game, ~10s when the
// edge is warm and ~30s when it isn't, with a fair share of 500s arriving at
// the end of that wait. So it borrows that section's design wholesale — a small
// cached file per game, a handful of games per run, an attempt ledger so the
// backlog rotates instead of jamming on games that never answer, and whatever
// fails left for another night.
//
//     public/data/<season>/assists/<gameId>.json
//
// A season is useful long before it is complete, so every figure built here
// travels with the number of games behind it and the UI says so.

const PBP_DELAY_MS = 1200;
const PBP_BACKOFF_MS = [0, 4000]; // one retry, as with rotations
const PBP_TIMEOUT_MS = 35000;
const PBP_BUDGET_MS = 10 * 60 * 1000;
const PBP_MAX_PER_RUN = 5;

// EndPeriod has to clear overtime. Asking for four periods silently truncates
// an OT game — the same game returned 58 made field goals at EndPeriod=4 and 65
// at EndPeriod=14, and the seven it dropped were real shots the shot chart
// still knew about, which would have shown up as a permanent join gap.
const PBP_PARAMS = (gameId) => ({ GameID: gameId, StartPeriod: "1", EndPeriod: "14" });

const MADE_FIELD_GOAL = 1; // EVENTMSGTYPE

const assistPath = (dir, season, gameId) =>
  join(dir, String(season), "assists", `${gameId}.json`);
const assistAttemptsPath = (dir, season) =>
  join(dir, String(season), "assists", "_attempts.json");

/**
 * One game's made field goals, in the compact shape that goes to disk:
 * [eventNum, scorerId, assisterId], with assisterId 0 for an unassisted make.
 *
 * Misses are not kept. Everything built from this is about a shot that went in
 * — who made it and who set it up — and keeping the other ~45% of attempts
 * would double a file that a browser downloads for nothing.
 */
function shapeAssistEvents(json) {
  const set = ((json && json.resultSets) || []).find((s) => s && s.name === "PlayByPlay");
  if (!set || !set.rowSet) return null;
  const H = Object.fromEntries(set.headers.map((h, i) => [h, i]));
  const made = [];
  for (const row of set.rowSet) {
    if (row[H.EVENTMSGTYPE] !== MADE_FIELD_GOAL) continue;
    const scorer = row[H.PLAYER1_ID];
    if (!scorer) continue;
    made.push([row[H.EVENTNUM], scorer, row[H.PLAYER2_ID] || 0]);
  }
  return made.length ? { made } : null;
}

/** A game already on disk, or null if we've never successfully fetched it. */
async function readAssistEvents(dir, season, gameId) {
  try {
    const g = JSON.parse(await readFile(assistPath(dir, season, gameId), "utf8"));
    return g && Array.isArray(g.made) ? g : null;
  } catch (_) {
    return null;
  }
}

async function readAssistAttempts(dir, season) {
  try {
    const j = JSON.parse(await readFile(assistAttemptsPath(dir, season), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch (_) {
    return {};
  }
}

/**
 * Fill in every game of the season not already cached, and return the full set
 * keyed by game id. Mirrors fetchRotations, for the reasons in the section note
 * above: least-tried games first so the backlog rotates, a hard time budget,
 * and failures written to a ledger rather than retried into the ground.
 */
async function fetchAssistEvents(dir, season, gameIds, { onPlan, onProgress, limit = PBP_MAX_PER_RUN } = {}) {
  const byGame = new Map();
  const missing = [];
  for (const id of gameIds) {
    const cached = await readAssistEvents(dir, season, id);
    if (cached) byGame.set(id, cached);
    else missing.push(id);
  }

  const attempts = await readAssistAttempts(dir, season);
  const triedBefore = (id) => (attempts[id] && attempts[id].n) || 0;
  const ordered = missing
    .map((id, i) => ({ id, i }))
    .sort((a, b) => triedBefore(a.id) - triedBefore(b.id) || a.i - b.i)
    .map((m) => m.id);
  const queue = limit > 0 ? ordered.slice(0, limit) : ordered;
  const deferred = missing.length - queue.length;

  if (onPlan) {
    onPlan({
      total: gameIds.length,
      cached: byGame.size,
      missing: missing.length,
      queued: queue.length,
      deferred,
      retries: queue.filter((id) => triedBefore(id) > 0).length,
      estMs: queue.length * (PBP_TIMEOUT_MS + PBP_DELAY_MS),
    });
  }

  const failed = [];
  const deadline = Date.now() + PBP_BUDGET_MS;
  let ranOut = 0;
  for (const [i, id] of queue.entries()) {
    if (Date.now() > deadline) {
      ranOut = queue.length - i;
      break;
    }
    let game = null;
    let lastErr = "";
    let tries = 0;
    const startedAt = Date.now();
    for (const wait of PBP_BACKOFF_MS) {
      if (wait) await sleep(wait);
      tries += 1;
      try {
        game = shapeAssistEvents(
          await statsFetch("playbyplayv2", PBP_PARAMS(id), { timeoutMs: PBP_TIMEOUT_MS })
        );
        if (game) break;
        lastErr = "no made-field-goal rows returned";
      } catch (e) {
        lastErr = e.message;
      }
    }
    if (game) {
      await writeJson(assistPath(dir, season, id), game);
      byGame.set(id, game);
      delete attempts[id];
    } else {
      failed.push({ id, error: lastErr });
      attempts[id] = { n: triedBefore(id) + 1, last: new Date().toISOString().slice(0, 10), error: lastErr };
    }
    if (onProgress) {
      const assistedRows = game ? game.made.filter((m) => m[2]) : [];
      onProgress({
        done: i + 1, total: queue.length, failed: failed.length, id,
        ok: Boolean(game), error: lastErr, tries, ms: Date.now() - startedAt,
        made: game ? game.made.length : 0,
        assisted: assistedRows.length,
        // Distinct passer→finisher combinations in this one game: a quick read
        // on whether the offense ran through one player or spread the ball.
        pairs: new Set(assistedRows.map((m) => `${m[2]}:${m[1]}`)).size,
        deadline,
      });
    }
    await sleep(PBP_DELAY_MS);
  }

  if (queue.length) await writeJson(assistAttemptsPath(dir, season), attempts);

  return {
    byGame,
    cached: gameIds.length - missing.length,
    fetched: queue.length - failed.length - ranOut,
    failed,
    ranOut,
    deferred,
  };
}

/**
 * The half of the join that comes from the shot chart: for every made attempt,
 * which team took it and which bucket it belongs to, keyed by the event id the
 * play-by-play uses. Built from the same response `shapeShotTypes` reads, so it
 * costs no extra request.
 *
 * Team comes from here rather than from the roster on purpose — a player traded
 * mid-season would otherwise have her whole season attributed to whichever club
 * she finished it at.
 */
function shapeAssistContext(json) {
  const set = ((json && json.resultSets) || []).find((s) => s && s.name === "Shot_Chart_Detail");
  const byEvent = new Map();
  if (!set || !set.rowSet) return byEvent;
  const H = Object.fromEntries(set.headers.map((h, i) => [h, i]));
  for (const row of set.rowSet) {
    if (row[H.SHOT_MADE_FLAG] !== 1) continue;
    const action = row[H.ACTION_TYPE];
    if (NON_SHOT.test(action)) continue;
    byEvent.set(`${row[H.GAME_ID]}:${row[H.GAME_EVENT_ID]}`, {
      team: row[H.TEAM_ID],
      bucket: classifyShot(action, row[H.SHOT_TYPE]),
      three: /3PT/i.test(String(row[H.SHOT_TYPE] || "")),
    });
  }
  return byEvent;
}

// How many pairs / playmakers a team file carries. Past these the tail is one
// or two assists a season, which is noise in a chart and bytes in a download.
const NETWORK_MAX_PAIRS = 30;

// The cutoffs scale with how many games are actually on disk. A fixed threshold
// tuned for a finished season (a pair has to connect five times, a playmaker
// needs twenty assists) reads as "no data" for the months this backfill spends
// filling in — which is wrong, because four games is plenty to see that a guard
// keeps finding the same roller. Scaling instead means the charts appear as soon
// as they mean anything and tighten as the season accumulates.
const networkMinPair = (games) => Math.max(2, Math.round(games / 8));
const dietMinAssists = (games) => Math.max(8, Math.round(games * 0.5));

/**
 * Roll the cached games up into the three things the team page asks of them:
 *
 *   network  — assister to scorer, how often (the pairs an offense runs on)
 *   diet     — per playmaker, what her assists created, in shot-type buckets
 *   scorers  — per scorer, how much of her scoring someone else set up
 *
 * `names` resolves person ids for display; entries carry their own name rather
 * than leaning on the roster, so a player who has since been traded still reads
 * as a person instead of a number.
 */
function aggregateAssists(byGame, ctx, teamIds, orderByTeam, names) {
  const blank = () => ({ pairs: new Map(), split: new Map(), given: new Map(), buckets: new Map(), diet: new Map(), scorers: new Map(), games: new Set() });
  const perTeam = new Map(teamIds.map((id) => [id, blank()]));
  // The join is the load-bearing assumption of this whole section, so it counts
  // itself rather than dropping misses quietly. A match rate that starts sliding
  // means the shot chart and the play-by-play have stopped agreeing — a stale
  // shot chart, a period range that no longer covers overtime — and that should
  // be visible in a nightly log the night it happens, not months later in a
  // chart nobody can explain.
  const stats = { events: 0, matched: 0, noShotRow: 0, foreignTeam: 0 };

  for (const [gameId, game] of byGame) {
    for (const [eventNum, scorer, assister] of game.made) {
      stats.events++;
      const hit = ctx.get(`${gameId}:${eventNum}`);
      if (!hit) { stats.noShotRow++; continue; }
      const t = perTeam.get(hit.team);
      if (!t) { stats.foreignTeam++; continue; }
      stats.matched++;
      t.games.add(gameId);

      const s = t.scorers.get(scorer) || { made: 0, assisted: 0 };
      s.made++;
      if (assister) s.assisted++;
      t.scorers.set(scorer, s);

      if (!assister) continue;

      const key = `${assister}:${scorer}`;
      t.pairs.set(key, (t.pairs.get(key) || 0) + 1);
      // The same pair split by what the basket was worth, for the bubble web.
      const sp = t.split.get(key) || [0, 0];
      sp[hit.three ? 1 : 0]++;
      t.split.set(key, sp);
      t.given.set(assister, (t.given.get(assister) || 0) + 1);

      const d = t.diet.get(assister) || { ast: 0, buckets: new Map() };
      d.ast++;
      d.buckets.set(hit.bucket, (d.buckets.get(hit.bucket) || 0) + 1);
      t.buckets.set(hit.bucket, (t.buckets.get(hit.bucket) || 0) + 1);
      t.diet.set(assister, d);
    }
  }

  const nameOf = (id) => names.get(id) || `#${id}`;
  const out = new Map();
  for (const [teamId, t] of perTeam) {
    if (!t.games.size) continue;
    const scheduled = (orderByTeam.get(teamId) || []).length;

    const network = [...t.pairs]
      .map(([key, n]) => {
        const [from, to] = key.split(":").map(Number);
        return { from, fromName: nameOf(from), to, toName: nameOf(to), n };
      })
      .filter((p) => p.n >= networkMinPair(t.games.size))
      .sort((a, b) => b.n - a.n)
      .slice(0, NETWORK_MAX_PAIRS);

    const diet = [...t.diet]
      .filter(([, d]) => d.ast >= dietMinAssists(t.games.size))
      .map(([playerId, d]) => ({
        playerId,
        name: nameOf(playerId),
        ast: d.ast,
        buckets: [...d.buckets.entries()]
          .map(([bucket, n]) => ({ t: bucket, n }))
          .sort((a, b) => b.n - a.n),
      }))
      .sort((a, b) => b.ast - a.ast);

    const scorers = [...t.scorers]
      .map(([playerId, s]) => ({
        playerId,
        name: nameOf(playerId),
        made: s.made,
        assisted: s.assisted,
        pct: s.made ? Math.round((s.assisted / s.made) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.made - a.made);

    // The assist web: every passer and every pair, unfiltered, each pair split
    // into twos and threes — what the team page's bubble chart lays out (the
    // passer's teammates sit around them by that shot mix). Compact tuples:
    // players [id, name, assists given], links [from, to, twos, threes].
    // Finishers who never assisted are players too (a 0), so they get a bubble.
    for (const key of t.split.keys()) {
      const to = Number(key.split(":")[1]);
      if (!t.given.has(to)) t.given.set(to, 0);
    }
    const web = {
      players: [...t.given].sort((a, b) => b[1] - a[1]).map(([id, ast]) => [id, nameOf(id), ast]),
      links: [...t.split].map(([key, [twos, threes]]) => {
        const [from, to] = key.split(":").map(Number);
        return [from, to, twos, threes];
      }),
    };

    out.set(teamId, {
      games: t.games.size,
      scheduled,
      // The cutoffs travel with the data so the page can say what it filtered
      // rather than repeating a number that lives in this file.
      minPair: networkMinPair(t.games.size),
      minAssists: dietMinAssists(t.games.size),
      network,
      web,
      // Every assist on the team by the shot it became — the team-wide view of
      // "what each pass creates", which `diet` (playmakers over a cutoff) can't sum to.
      teamBuckets: [...t.buckets].sort((a, b) => b[1] - a[1]),
      diet,
      scorers,
    });
  }
  return { byTeam: out, stats };
}

// ----- previous-snapshot fallback --------------------------------------------
// stats.wnba.com is flaky: an endpoint that answered yesterday can return a 500
// today, and a chart that had been on the page for weeks would simply vanish
// until the next good fetch. So instead of writing a hole into the snapshot,
// every dataset that comes back empty or errored is back-filled from the file
// we wrote last time and tagged with the date it was really fetched, which lets
// the UI keep rendering the section with an "as of …" note.

// Reassemble a season already on disk into the same shape fetchSeason builds,
// so the carry-over below can treat "what we have" and "what we just fetched"
// identically. Returns null if that season has never been written.
async function readSeason(dir, season) {
  let league;
  try {
    league = JSON.parse(await readFile(leaguePath(dir, season), "utf8"));
  } catch (_) {
    return null; // never fetched, or the file is missing / unreadable / corrupt
  }
  if (!league || !league.meta || !league.meta.generatedAt || !Array.isArray(league.teams)) return null;
  if (Number(league.meta.season) !== Number(season)) return null; // never back-fill across seasons

  const data = {};
  for (const team of league.teams) {
    try {
      data[team.id] = JSON.parse(await readFile(teamPath(dir, season, team.id), "utf8"));
    } catch (_) { /* a missing team file just means nothing to carry over for it */ }
  }
  return { ...league, data };
}

// "Nothing usable came back": null/undefined, an empty array, or an empty object.
function isEmpty(v) {
  if (v == null) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

// Back-fill each empty key on `fresh` from `prev`, mutating `fresh`. Returns
// { key: { at, reason } } describing whatever was carried over, where `at` is
// when that data was actually fetched — if the previous snapshot had itself
// carried the key over, its original date is kept rather than restamped, so a
// section that's been broken for a week reports a week-old date, and ages out
// at MAX_STALE_DAYS instead of looking fresh forever.
// `expired` collects the keys that were dropped for being too old, so the run
// can report why a section is about to vanish from the site.
// `final` (a completed season) turns off both the age limit and the staleness
// bookkeeping: those numbers can't change, so a copy from an earlier fetch is
// the right answer rather than an old one, and the UI shouldn't caveat it.
function carryOver(fresh, prev, keys, { errors = {}, prevStale = {}, prevAt, expired, final = false } = {}) {
  const stale = {};
  if (!prev) return stale;
  const oldest = Date.now() - MAX_STALE_DAYS * 86400000;
  for (const key of keys) {
    if (!isEmpty(fresh[key]) || isEmpty(prev[key])) continue;
    const at = (prevStale[key] && prevStale[key].at) || prevAt;
    const ts = Date.parse(at);
    if (!final && (!Number.isFinite(ts) || ts < oldest)) {
      if (expired) expired.add(key);
      continue;
    }
    fresh[key] = prev[key];
    if (!final) stale[key] = { at, reason: errors[key] || "the endpoint returned no rows this run" };
  }
  return stale;
}

// ----- output layout ---------------------------------------------------------
// One ~900KB file per season made every visitor download all 15 teams to look at
// one. Splitting it per team means a cold load is the season's league-wide sets
// (~10KB) plus the team you asked for (~60KB), and switching teams fetches one
// small file that then caches. Completed seasons are immutable, so their files
// can be cached forever (see vercel.json).

const indexPath = (dir) => join(dir, "index.json");
const leaguePath = (dir, season) => join(dir, String(season), "league.json");
const teamPath = (dir, season, teamId) => join(dir, String(season), "teams", `${teamId}.json`);

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

/**
 * Split one season's payload across disk and refresh the season index.
 * `data` (per-team bundles) is peeled off into teams/<id>.json; everything else
 * — the team list, the league-wide sets — stays in league.json, plus a slug per
 * player so the app can resolve a player URL before that team's file arrives.
 */
async function writeSeason(dir, payload) {
  const { data, ...league } = payload;
  const season = payload.meta.season;

  // Each team carries its roster's names and URL slugs, in roster order. It's a
  // few KB that saves the app from downloading a team just to discover whether
  // /team/atlanta-dream/allisha-gray points at anyone.
  league.teams = league.teams.map((t) => {
    const roster = (data[t.id] || {}).roster || [];
    const slugs = rosterSlugs(roster);
    return { ...t, players: roster.map((p, i) => ({ name: p.name, slug: slugs[i] })) };
  });

  await writeJson(leaguePath(dir, season), league);
  for (const team of league.teams) {
    await writeJson(teamPath(dir, season, team.id), data[team.id] || {});
  }

  // Drop team files from a previous fetch whose team no longer exists (an
  // expansion team's id changing, say) so the directory can't accumulate ghosts.
  const keep = new Set(league.teams.map((t) => `${t.id}.json`));
  try {
    for (const name of await readdir(join(dir, String(season), "teams"))) {
      if (name.endsWith(".json") && !keep.has(name)) await rm(join(dir, String(season), "teams", name));
    }
  } catch (_) { /* directory was just created — nothing stale in it */ }

  return updateIndex(dir, payload); // the season's index entry, for the summary
}

/**
 * The tiny file the app boots from: which seasons exist, when each was fetched,
 * and how many datasets are still missing from it (what --repair goes after).
 * Rewritten from the existing index plus this season's entry, so fetching one
 * season never disturbs the others' records.
 */
async function updateIndex(dir, payload) {
  let index = { currentSeason: CURRENT_SEASON, seasons: [] };
  try {
    const existing = JSON.parse(await readFile(indexPath(dir), "utf8"));
    if (existing && Array.isArray(existing.seasons)) index = existing;
  } catch (_) { /* first season written */ }

  const season = payload.meta.season;
  const entry = {
    season,
    generatedAt: payload.meta.generatedAt,
    teams: payload.teams.length,
    games: Object.values(payload.data).reduce((a, b) => a + (b.games || []).length, 0),
    missing: countMissing(payload),
  };

  index.currentSeason = CURRENT_SEASON;
  index.seasons = [...index.seasons.filter((s) => Number(s.season) !== Number(season)), entry]
    .sort((a, b) => b.season - a.season); // newest first: the order the dropdown wants
  await writeJson(indexPath(dir), index);
  return entry;
}

// Datasets that would render as "unavailable" — nothing fetched and nothing to
// carry over. Zero means the season is complete and --repair can skip it.
function countMissing(payload) {
  const LEAGUE_KEYS = ["teamRanks", "teamProfiles", "leagueShotZones", "leagueShotTypes", "positionShotZones", "positionShotTypes", "teamZoneWins", "teamFactorWins"];
  // `rotation` is deliberately not here. It fills in over several nights rather
  // than in one run (see the rotations section), and the seasons before it was
  // added have none at all — counting it would mark every season permanently
  // incomplete and send --repair back to refetch archives that are in fact fine.
  // `shotDefend` is deliberately absent for the same reason as `rotation`: it
  // lives on roster entries rather than as a bundle key, and the seasons before
  // 2023 have no closest-defender tracking at all, so counting it would mark
  // every archived season permanently incomplete.
  const TEAM_KEYS = ["games", "roster", "onOff", "fourFactors", "playerAdv", "lineups", "shotZones", "shotTypes"];
  let missing = LEAGUE_KEYS.filter((k) => isEmpty(payload[k])).length;
  for (const bundle of Object.values(payload.data)) {
    missing += TEAM_KEYS.filter((k) => isEmpty(bundle[k])).length;
  }
  return missing;
}

// ----- main ------------------------------------------------------------------

/**
 * Fetch one season and return its payload (the shape writeSeason splits up).
 * `final` marks a completed season: no schedule to look ahead at, and anything
 * reused from an earlier fetch is simply correct rather than stale.
 */
async function fetchSeason(season, { outDir, final, nth, of, rotations = true, rotationLimit = ROTATION_MAX_PER_RUN, assists = true, assistLimit = PBP_MAX_PER_RUN }) {
  const startedAt = Date.now();
  const which = of > 1 ? `  [season ${nth} of ${of}]` : "";
  console.log(`\n${"─".repeat(64)}\n${season}${final ? " (completed season)" : " (season in progress)"}${which}\n`);

  // Anything that fails below falls back on this (see "previous-snapshot
  // fallback"), so a bad night degrades to older numbers instead of blank charts.
  const prev = await readSeason(outDir, season);
  const prevAt = prev ? prev.meta.generatedAt : null;
  console.log(
    prev
      ? `Already on disk from ${prevAt} — will back-fill anything that fails today.\n`
      : "Nothing on disk for this season — nothing to fall back on if a request fails.\n"
  );

  // ----- league-wide data (one call each) -----
  // Each one is numbered so a run that stalls says how far in it got. A
  // completed season skips the schedule call, hence one step fewer.
  // The league-wide requests in the order they go out, so "[4/9]" counts against
  // what actually runs — add a request below and add its label here. A completed
  // season has no schedule to look ahead at, hence one fewer.
  const LEAGUE_REQUESTS = [
    "team game log", "player game log", "ratings", "playeradv", "profiles",
    "factors", "teamShotZones", "playerShotZones", "shotTypes",
    // Six requests behind one label, and only for seasons that have tracking.
    ...(season >= DEFEND_FIRST_SEASON ? ["shotDefend"] : []),
    ...(final ? [] : ["schedule"]),
  ];
  let stepNo = 0;
  // Every line carries its season: one run can cover ten of them (--missing),
  // and in the log a line has to say which season it belongs to on its own.
  const step = (label) => {
    const known = LEAGUE_REQUESTS.indexOf(label); // -1 if someone forgot the list
    stepNo = known >= 0 ? known + 1 : stepNo + 1;
    begin(`  • ${season} [${stepNo}/${Math.max(LEAGUE_REQUESTS.length, stepNo)}] ${label} … `);
  };

  console.log(`League-wide data for ${season}:`);
  step("team game log");
  const teamRows = toObjects(await statsFetch("leaguegamelog", { ...COMMON(season), PlayerOrTeam: "T" }), "LeagueGameLog");
  if (!teamRows.length) throw new Error("No team game-log rows returned — cannot continue.");
  done(`${teamRows.length} rows`);
  await sleep(DELAY_BETWEEN_CALLS_MS);

  // The player game log is the source of every box score (rosters, four
  // factors, team profiles). It used to be fatal; now it degrades to the
  // previous snapshot's rosters so the Players tab doesn't empty out.
  step("player game log");
  let playerRows = [];
  let playerLogErr = null;
  try {
    playerRows = toObjects(await statsFetch("leaguegamelog", { ...COMMON(season), PlayerOrTeam: "P" }), "LeagueGameLog");
    done(`${playerRows.length} rows`);
    if (!playerRows.length) playerLogErr = "No player game-log rows returned.";
  } catch (e) {
    playerLogErr = e.message;
    done(`FAILED — ${e.message}`);
  }
  await sleep(DELAY_BETWEEN_CALLS_MS);

  // ----- three league-wide dashboards (advanced ratings, four factors, player advanced) -----
  const errLeague = {};
  async function dash(label, endpoint, params, setName) {
    step(label);
    try {
      const rows = toObjects(await statsFetch(endpoint, params), setName);
      done(`${rows.length} rows`);
      await sleep(DELAY_BETWEEN_CALLS_MS);
      return rows;
    } catch (e) {
      done(`FAILED — ${e.message}`);
      errLeague[label] = e.message;
      await sleep(DELAY_BETWEEN_CALLS_MS);
      return [];
    }
  }
  const ratingRows = await dash("ratings", "leaguedashteamstats", { ...TEAM_DASH(season), MeasureType: "Advanced", TeamID: "0" }, "LeagueDashTeamStats");
  const advRows = await dash("playeradv", "leaguedashplayerstats", { ...PLAYER_DASH(season), MeasureType: "Advanced", TeamID: "0" }, "LeagueDashPlayerStats");

  // The per-100 profile and the four factors, both taken as published rather
  // than derived here. stats.wnba.com counts possessions from play-by-play; the
  // classic box-score estimate (FGA + 0.44*FTA - OREB + TOV) runs about 2% above
  // that count for every team, which used to push every per-100 number on the
  // site ~2% low. Asking for PerMode=Per100Possessions hands us their division
  // instead of approximating it.
  const profileRows = await dash(
    "profiles", "leaguedashteamstats",
    { ...TEAM_DASH(season), MeasureType: "Base", PerMode: "Per100Possessions", TeamID: "0" },
    "LeagueDashTeamStats"
  );
  // The "Four Factors" measure type used to answer HTTP 500 on the WNBA backend,
  // which is why these were once derived from box scores. It works now, for every
  // season back to 2017, and returns the opponent's four alongside the team's.
  const factorRows = await dash(
    "factors", "leaguedashteamstats",
    { ...TEAM_DASH(season), MeasureType: "Four Factors", PerMode: "Totals", TeamID: "0" },
    "LeagueDashTeamStats"
  );

  // Shot-location zones (one call each, all teams / all players). These use a
  // two-tier header, so they go through shapeShotZones rather than the generic
  // dash() helper. Totals (not PerGame) so league averages aggregate correctly.
  async function shotDash(label, endpoint, params, idFields) {
    step(label);
    try {
      const rows = shapeShotZones(await statsFetch(endpoint, params), idFields);
      done(`${rows.length} rows`);
      await sleep(DELAY_BETWEEN_CALLS_MS);
      return rows;
    } catch (e) {
      done(`FAILED — ${e.message}`);
      errLeague[label] = e.message;
      await sleep(DELAY_BETWEEN_CALLS_MS);
      return [];
    }
  }
  const teamZoneRows = await shotDash(
    "teamShotZones", "leaguedashteamshotlocations",
    { ...TEAM_DASH(season), MeasureType: "Base", PerMode: "Totals", DistanceRange: "By Zone", TeamID: "0" },
    ["TEAM_ID", "TEAM_NAME"]
  );
  const playerZoneRows = await shotDash(
    "playerShotZones", "leaguedashplayershotlocations",
    { ...PLAYER_DASH(season), MeasureType: "Base", PerMode: "Totals", DistanceRange: "By Zone", TeamID: "0" },
    ["PLAYER_ID", "PLAYER_NAME"]
  );

  // Shot action types. One request covers the season for every player and team
  // at once (~35k rows, ~9MB), so this is by far the cheapest dataset here per
  // unit of detail — but it is also the biggest response, hence the longer
  // timeout.
  let shotTypes = { byPlayer: new Map(), byTeam: new Map(), league: [], generic: 0 };
  // The same response also carries the event ids the play-by-play joins on, so
  // it is kept rather than discarded — see the assists section. Holding it costs
  // memory for the rest of the run; refetching it would cost a second ~9MB
  // request for data already in hand.
  let assistCtx = new Map();
  step("shotTypes");
  try {
    const shotChartJson = await statsFetch("shotchartdetail", SHOT_CHART(season), { timeoutMs: 60000 });
    shotTypes = shapeShotTypes(shotChartJson);
    assistCtx = shapeAssistContext(shotChartJson);
    if (!shotTypes.league.length) throw new Error("no shots returned");
    const total = shotTypes.league.reduce((a, b) => a + b.a, 0);
    done(`${total} shots · ${shotTypes.byPlayer.size} players`);
  } catch (e) {
    done(`FAILED — ${e.message}`);
    errLeague.shotTypes = e.message;
  }
  await sleep(DELAY_BETWEEN_CALLS_MS);

  // Defensive matchups, six requests (one per shot category). Seasons before
  // closest-defender tracking existed are skipped outright — the requests would
  // succeed and return nothing, which reads as a failure in the log and sends
  // --repair back to retry them every night.
  let defendByPlayer = new Map();
  // Category keys that didn't come back on a night when others did. The roster
  // loop back-fills just those from the last snapshot — otherwise one bad
  // request writes a player out with "Overall" missing, and every later night
  // that fails outright carries that hole forward.
  let defendGaps = [];
  if (season >= DEFEND_FIRST_SEASON) {
    step("shotDefend");
    const collected = [];
    const failures = [];
    for (const [category, key] of DEFEND_CATEGORIES) {
      try {
        const json = await statsFetch("leaguedashptdefend", DEFEND(season, category));
        const set = (json.resultSets || []).find((s) => s && s.name === "LeagueDashPTDefend");
        if (!set || !(set.rowSet || []).length) throw new Error("no rows");
        collected.push([key, set]);
      } catch (e) {
        failures.push(`${category}: ${e.message}`);
      }
      await sleep(DELAY_BETWEEN_CALLS_MS);
    }
    const shaped = shapeDefend(collected);
    defendByPlayer = shaped.byPlayer;
    if (!defendByPlayer.size) {
      const why = failures.length ? failures.join("; ") : "no rows returned";
      done(`FAILED — ${why}`);
      errLeague.shotDefend = why;
    } else {
      // A partial answer is still worth keeping: a player with five of six
      // categories is more useful than none, as long as the log says so.
      const kept = collected.length - shaped.skipped.length;
      const got = new Set(collected.map(([key]) => key).filter((key) => !shaped.skipped.includes(key)));
      defendGaps = DEFEND_CATEGORIES.map(([, key]) => key).filter((key) => !got.has(key));
      done(`${defendByPlayer.size} defenders · ${kept}/${DEFEND_CATEGORIES.length} categories`
        + (failures.length ? ` · ${failures.length} failed` : "")
        + (shaped.skipped.length ? ` · unreadable columns: ${shaped.skipped.join(", ")}` : ""));
    }
  }

  // ----- indexes -----
  const abbrById = new Map();
  const nameById = new Map();
  for (const r of teamRows) {
    if (r.TEAM_ID != null && !abbrById.has(r.TEAM_ID)) {
      abbrById.set(r.TEAM_ID, r.TEAM_ABBREVIATION || "");
      nameById.set(r.TEAM_ID, r.TEAM_NAME || "");
    }
  }
  const rowsByGame = new Map();
  for (const r of teamRows) {
    if (!rowsByGame.has(r.GAME_ID)) rowsByGame.set(r.GAME_ID, []);
    rowsByGame.get(r.GAME_ID).push(r);
  }

  const teamIds = [...nameById.keys()];
  console.log(`\nFound ${teamIds.length} teams.\n`);

  // League ranking (shared by all teams' Team tab).
  const teamRanks = ratingRows.length
    ? { teams: ratingRows.map((r) => ({
        teamId: r.TEAM_ID,
        name: r.TEAM_NAME,
        abbr: abbrById.get(r.TEAM_ID) || lastName(r.TEAM_NAME).slice(0, 3).toUpperCase(),
        // PACE_PER40, not PACE: the WNBA backend inherits the NBA's 48-minute
        // basis for PACE, so it reads ~97 for a league that plays 40-minute
        // games. PACE_PER40 is the same possessions on the right clock (~81).
        off: r1(r.OFF_RATING), def: r1(r.DEF_RATING), net: r1(r.NET_RATING), pace: r1(r.PACE_PER40),
      })) }
    : null;

  // The league-wide sets, and a record of which of them had to come from the
  // previous snapshot. The ranking is back-filled here rather than with the
  // rest at the end, because the upcoming-opponent rows below read net ratings
  // out of it — otherwise a failed ratings call would blank that column too.
  const league = { teamRanks };
  const expired = new Set(); // keys dropped for being older than MAX_STALE_DAYS
  const leagueStale = carryOver(league, prev, ["teamRanks"], {
    prevAt,
    prevStale: (prev && prev.stale) || {},
    errors: { teamRanks: errLeague.ratings },
    expired, final,
  });

  // Current W-L (from played games) and net rating, keyed by team — used to
  // annotate each upcoming opponent.
  const recordByTeam = new Map();
  for (const r of teamRows) {
    const rec = recordByTeam.get(r.TEAM_ID) || { w: 0, l: 0 };
    if (r.WL === "W") rec.w++;
    else if (r.WL === "L") rec.l++;
    recordByTeam.set(r.TEAM_ID, rec);
  }
  const rankedTeams = (league.teamRanks && league.teamRanks.teams) || [];
  const netByTeam = new Map(rankedTeams.map((t) => [t.teamId, t.net]));

  // ----- schedule → each team's upcoming (not-yet-played) games -----
  // A completed season has nothing upcoming, so that request is simply skipped.
  const upcomingByTeam = new Map();
  // The league-wide slate around today — what the home page's scoreboard reads.
  // Both halves come out of the same response as `upcoming`.
  let scoreboard = [];
  // Every postseason game on the schedule, however far off — see buildPlayoffs.
  const playoffGames = [];
  let scheduleErr = null;
  if (!final) {
  step("schedule");
  try {
    const sched = await statsFetch("scheduleleaguev2", { LeagueID: "10", Season: String(season) });
    const gameDates = (sched && sched.leagueSchedule && sched.leagueSchedule.gameDates) || [];
    const cutoff = Date.now() - 18 * 3600 * 1000; // keep games from ~today onward
    const annotate = (oppTeam) => {
      const oppId = oppTeam.teamId;
      const rec = recordByTeam.get(oppId);
      return {
        opp: abbrById.get(oppId) || oppTeam.teamTricode || "",
        oppEmoji: emojiFor(nameById.get(oppId) || `${oppTeam.teamCity || ""} ${oppTeam.teamName || ""}`),
        oppW: rec ? rec.w : oppTeam.wins ?? 0,
        oppL: rec ? rec.l : oppTeam.losses ?? 0,
        oppNet: netByTeam.has(oppId) ? netByTeam.get(oppId) : null,
      };
    };
    // The scoreboard's window. Bounded on both sides on purpose: the home page
    // only ever shows the days around today, and the whole 350-game schedule
    // would be ~45KB in a file every page of the site downloads. A team's full
    // remaining schedule still lives in its own file, as `upcoming`.
    //
    // The forward bound comes off once the season's run-in is small enough to
    // carry whole — counted the way `upcoming` counts it just below, so "what's
    // left to play" means the same thing in both halves of this block.
    let remaining = 0;
    for (const gd of gameDates) {
      for (const g of gd.games || []) {
        if (g.gameStatus !== 1) continue;
        const ts = Date.parse(g.gameDateEst || g.gameDateTimeEst || gd.gameDate);
        if (!Number.isFinite(ts) || ts >= cutoff) remaining++;
      }
    }
    const from = Date.now() - SCOREBOARD_BACK_DAYS * 86400000;
    const to = remaining > 0 && remaining <= SCOREBOARD_TAIL_GAMES
      ? Infinity
      : Date.now() + SCOREBOARD_FWD_DAYS * 86400000;

    let count = 0;
    for (const gd of gameDates) {
      for (const g of gd.games || []) {
        const ts = Date.parse(g.gameDateEst || g.gameDateTimeEst || gd.gameDate);
        const home = g.homeTeam, away = g.awayTeam;
        if (!home || !away) continue;

        // --- the league-wide slate around today ---
        // Keyed by the ET calendar date the WNBA schedules against, so the app
        // can ask "what's on today?" in the league's own timezone rather than
        // the visitor's. `tip` is the real kickoff instant, for local times.
        const row = {
          id: g.gameId,
          date: String(g.gameDateEst || gd.gameDate).slice(0, 10),
          tip: g.gameDateTimeUTC || null,
          status: g.gameStatus, // 1 = scheduled, 2 = live, 3 = final
          statusText: g.gameStatusText || "",
          home: home.teamId,
          away: away.teamId,
          homeScore: g.gameStatus === 1 ? null : n(home.score),
          awayScore: g.gameStatus === 1 ? null : n(away.score),
          tv: (g.broadcasters?.nationalBroadcasters || [])
            .map((b) => b.broadcasterDisplay).filter(Boolean)[0] || null,
        };
        if (Number.isFinite(ts) && ts >= from && ts <= to) scoreboard.push(row);

        // --- every postseason game, outside the window ---
        // The bracket needs a series' whole history, and the Finals are weeks
        // past the scoreboard's forward bound when the first round tips.
        if (PLAYOFF_GAME.test(String(g.gameId))) playoffGames.push(row);

        // --- each team's own upcoming list ---
        if (g.gameStatus !== 1) continue; // 1 = scheduled, 2 = live, 3 = final
        if (Number.isFinite(ts) && ts < cutoff) continue;
        const date = fmtDate(g.gameDateEst || gd.gameDate);
        const sortTs = Number.isFinite(ts) ? ts : 0;
        const hList = upcomingByTeam.get(home.teamId) || [];
        hList.push({ date, ts: sortTs, home: true, ...annotate(away) });
        upcomingByTeam.set(home.teamId, hList);
        const aList = upcomingByTeam.get(away.teamId) || [];
        aList.push({ date, ts: sortTs, home: false, ...annotate(home) });
        upcomingByTeam.set(away.teamId, aList);
        count++;
      }
    }
    for (const list of upcomingByTeam.values()) {
      list.sort((a, b) => a.ts - b.ts);
      list.forEach((x) => delete x.ts); // sorting key only; keep the JSON tidy
    }
    scoreboard.sort((a, b) => (a.date === b.date ? String(a.tip).localeCompare(String(b.tip)) : a.date.localeCompare(b.date)));
    done(`${count} upcoming games · ${scoreboard.length} on the scoreboard`);
  } catch (e) {
    scheduleErr = e.message;
    done(`FAILED — ${e.message}`);
  }
  await sleep(DELAY_BETWEEN_CALLS_MS);
  }

  // Final (OT-inclusive) team score for a game = sum of that team's players'
  // points. The player log is only consulted for this and for the rosters; every
  // team-level rate now comes from stats.wnba.com already computed, so the
  // box-score totals that used to be built here are gone — along with the team
  // turnovers they silently dropped (a player row can't carry a shot-clock
  // violation, so those totals ran ~40 turnovers per team per season light).
  const ptsByGameTeam = new Map(); // key: `${gameId}|${teamId}` -> points
  for (const r of playerRows) {
    const key = `${r.GAME_ID}|${r.TEAM_ID}`;
    ptsByGameTeam.set(key, (ptsByGameTeam.get(key) || 0) + n(r.PTS));
  }
  const scoreOf = (gameId, tid) => ptsByGameTeam.get(`${gameId}|${tid}`) || 0;

  // Shooting & possession profile per team, per 100 possessions, exactly as
  // stats.wnba.com publishes it. 2P is the only arithmetic left, and it's a
  // subtraction of two counted numbers rather than an estimate.
  const factorsByTeam = new Map(factorRows.map((r) => [r.TEAM_ID, r]));
  const teamProfiles = profileRows.map((r) => {
    const ff = factorsByTeam.get(r.TEAM_ID);
    return {
      teamId: r.TEAM_ID,
      abbr: abbrById.get(r.TEAM_ID) || lastName(r.TEAM_NAME || "").slice(0, 3).toUpperCase(),
      gp: n(r.GP),
      fg3m: r1(r.FG3M),
      fg3a: r1(r.FG3A),
      fg2m: r1(n(r.FGM) - n(r.FG3M)),
      fg2a: r1(n(r.FGA) - n(r.FG3A)),
      ftm: r1(r.FTM),
      fta: r1(r.FTA),
      oreb: r1(r.OREB),
      tov: r1(r.TOV),
      // A rate, so it's pace-independent and the same in every PerMode.
      efg: ff ? pctOf(ff.EFG_PCT) : 0,
    };
  });

  // The four factors, team and opponent, as published. Note these are
  // stats.wnba.com's definitions: turnover % is TOV/possessions (not Dean
  // Oliver's TOV/(FGA + 0.44*FTA + TOV)), and its rebound percentages sit on a
  // different base than OREB/(OREB + opponent DREB). Both read higher than the
  // Basketball-Reference versions — same factor, different convention.
  const fourFactorsByTeam = new Map(
    factorRows.map((r) => [r.TEAM_ID, {
      team: { efg: pctOf(r.EFG_PCT), tov: pctOf(r.TM_TOV_PCT), oreb: pctOf(r.OREB_PCT), ftRate: pctOf(r.FTA_RATE) },
      opp: { efg: pctOf(r.OPP_EFG_PCT), tov: pctOf(r.OPP_TOV_PCT), oreb: pctOf(r.OPP_OREB_PCT), ftRate: pctOf(r.OPP_FTA_RATE) },
    }])
  );

  const advByTeam = new Map();
  for (const r of advRows) {
    if (!advByTeam.has(r.TEAM_ID)) advByTeam.set(r.TEAM_ID, []);
    advByTeam.get(r.TEAM_ID).push(r);
  }

  // Shot-zone indexes (team + player), and league totals per zone for the
  // efficiency-vs-league baseline the court chart compares against.
  const shotZonesByTeam = new Map(teamZoneRows.map((r) => [r.TEAM_ID, r.zones]));
  const shotZonesByPlayer = new Map(playerZoneRows.map((r) => [r.PLAYER_ID, r.zones]));
  const leagueZoneAgg = new Map(SHOT_ZONES.map(([, key]) => [key, { z: key, m: 0, a: 0 }]));
  for (const r of teamZoneRows) {
    for (const zn of r.zones || []) {
      const agg = leagueZoneAgg.get(zn.z);
      if (agg) { agg.m += zn.m; agg.a += zn.a; }
    }
  }
  // Left empty (rather than a row of zeroes) when the request failed, so the
  // fallback below can tell "no data" apart from "genuinely zero attempts".
  const leagueShotZones = teamZoneRows.length ? [...leagueZoneAgg.values()] : [];

  // League standings and the league leaderboard — what the home page opens on.
  // Both are rollups of rows already fetched, so neither costs a request.
  const standings = buildStandings(teamRows, teamIds, rowsByGame, scoreOf);
  const leaders = buildLeaders(playerRows, new Map(standings.map((t) => [t.teamId, t.gp])));
  const playoffs = buildPlayoffs(playoffGames, standings, prev && prev.playoffs);

  // League-wide win% + zone shooting per team, for the "shooting profile vs
  // winning" scatter on the Team tab (does shot selection track with winning?).
  const teamZoneWins = teamIds
    .map((tid) => {
      const rec = recordByTeam.get(tid) || { w: 0, l: 0 };
      const gp = rec.w + rec.l;
      return {
        teamId: tid,
        abbr: abbrById.get(tid) || lastName(nameById.get(tid) || "").slice(0, 3).toUpperCase(),
        winPct: gp > 0 ? Math.round((rec.w / gp) * 1000) / 10 : 0,
        zones: shotZonesByTeam.get(tid) || null,
      };
    })
    .filter((t) => t.zones);

  // League-wide win% + the four factors per team (own and opponent's), for the
  // "four factors vs winning" scatter on the home page. Same rows the team
  // pages already carry, gathered here so the home page needn't load every file.
  const teamFactorWins = teamIds
    .map((tid) => {
      const ff = fourFactorsByTeam.get(tid);
      if (!ff) return null;
      const rec = recordByTeam.get(tid) || { w: 0, l: 0 };
      const gp = rec.w + rec.l;
      return {
        teamId: tid,
        abbr: abbrById.get(tid) || lastName(nameById.get(tid) || "").slice(0, 3).toUpperCase(),
        winPct: gp > 0 ? Math.round((rec.w / gp) * 1000) / 10 : 0,
        team: ff.team,
        opp: ff.opp,
      };
    })
    .filter(Boolean);

  // Player position by id (from each team's roster), used to build per-position
  // zone baselines (guards vs forwards) so a player's shot profile is compared
  // against peers at the same position rather than the whole league.
  const playerPosById = new Map();

  // ----- rotations (one request per game, cached forever) -----
  // Anything already on disk is reused, so this is a long one-off backfill the
  // first time a season is fetched and a handful of requests every night after.
  let rotationByTeam = new Map();
  let rotationErr = null;
  if (rotations) {
    const gameIds = [...rowsByGame.keys()];
    // "LVA @ SEA · Aug 12" for a game id, so the log says which matchup is on
    // the wire rather than an opaque 1022600001.
    const gameLabel = makeGameLabel(rowsByGame, abbrById);
    begin(`  • ${season} rotations … `);
    // Running totals across the pass, so each reckoning line can say what the
    // run collected rather than only how far along it is.
    let runPlayers = 0, runStints = 0, runOk = 0;
    const stepStartedAt = Date.now();
    try {
      const res = await fetchRotations(outDir, season, gameIds, {
        limit: rotationLimit,
        onPlan: ({ total, cached, missing, queued, deferred, retries, estMs }) => {
          if (!missing) {
            logDuring(`      ${season} rotations: all ${total} games already on disk — nothing to fetch.`);
            return;
          }
          const held = deferred ? ` · ${deferred} held for later runs (cap ${rotationLimit}/run)` : "";
          // A cold game takes the origin half a minute either way, so the
          // estimate is a worst case, not a promise — say so rather than
          // implying a run that lands in a minute.
          const again = retries ? `, ${retries} of them tried before` : "";
          logDuring(
            `      ${season} rotations: ${total} games on the schedule · ${cached} already on disk · ` +
              `${missing} still missing → fetching ${queued} now${again}` +
              ` (up to ~${Math.max(1, Math.round(estMs / 60000))} min; a cold game is ~30s either way)${held}`
          );
          runPlayers = 0; runStints = 0; runOk = 0;
        },
        // One permanent line per game, in a terminal as well as a log. Each one
        // is tens of seconds of wall clock, so this isn't chatty — it's the
        // difference between a run you can watch move and one that looks hung.
        onProgress: ({ done: done_, total, failed, id, ok, error, tries, ms, players, stints, deadline }) => {
          const label = gameLabel(id);
          const secs = (ms / 1000).toFixed(1);
          // This endpoint is bimodal because of edge caching, and which mode a
          // game landed in explains the whole step's runtime.
          const temp = ms < 3000 ? "warm" : ms < 20000 ? "tepid" : "cold";
          const retried = tries > 1 ? ` · ${tries} tries` : "";

          if (ok) {
            runOk++; runPlayers += players; runStints += stints;
            logDuring(
              `      [${stamp()}] ${season} rotations ${String(done_).padStart(2)}/${total}  ${label.padEnd(20)} … ` +
                `${players} players · ${stints} stints · ${temp} ${secs}s${retried}`
            );
          } else {
            logDuring(
              `      [${stamp()}] ${season} rotations ${String(done_).padStart(2)}/${total}  ${label.padEnd(20)} … ` +
                `FAILED ${error || "unknown"} · ${temp} ${secs}s${retried} — requeued`
            );
          }

          if (done_ % 10 === 0 || done_ === total) {
            const left = total - done_;
            const perGame = (Date.now() - stepStartedAt) / done_;
            const eta = Math.min(left * perGame, Math.max(0, deadline - Date.now()));
            logDuring(
              `      ── ${done_}/${total} attempted · ${runOk} answered, ${failed} failed · ` +
                `${runStints} stints across ${runPlayers} player-games · ` +
                `${left ? `~${Math.max(1, Math.round(eta / 60000))} min left` : "done"}`
            );
          }
        },
      });
      // Each team's schedule in date order — the same sort buildGames uses, so
      // a block boundary here lands on the same game the Results table calls
      // number 11. Unplayed games have no rotation rows, so they can't shift a
      // boundary by sitting in the list.
      const orderByTeam = new Map(
        teamIds.map((tid) => [
          tid,
          teamRows
            .filter((r) => r.TEAM_ID === tid)
            .sort((a, b) => (a.GAME_DATE < b.GAME_DATE ? -1 : 1))
            .map((r) => r.GAME_ID),
        ])
      );
      rotationByTeam = aggregateRotations(res.byGame, teamIds, orderByTeam);
      const bits = [`${res.byGame.size}/${gameIds.length} games`];
      if (res.cached) bits.push(`${res.cached} cached`);
      if (res.fetched) bits.push(`${res.fetched} new`);
      if (res.failed.length) bits.push(`${res.failed.length} failed — requeued behind the untried games`);
      if (res.ranOut) bits.push(`${res.ranOut} left for next run (${Math.round(ROTATION_BUDGET_MS / 60000)}min budget)`);
      if (res.deferred) bits.push(`${res.deferred} queued for later runs (cap ${rotationLimit}/run)`);
      const summary = bits.join(" · ");
      // In a terminal logDuring restores the ticker, so done() redraws the label
      // itself and the summary must not repeat it. In a log the label line is
      // long gone, so the summary has to carry it.
      done(lineWasBroken() ? `  • ${season} rotations … ${summary}` : summary);

      if (res.failed.length) {
        // Grouped by reason with a count, not one line per game: this endpoint
        // fails in clusters and the pattern (all of them, or three of two
        // hundred) is what matters. The matchups follow so a failure is
        // identifiable without matching game ids by hand.
        const byReason = new Map();
        for (const f of res.failed) byReason.set(f.error, (byReason.get(f.error) || 0) + 1);
        const reasons = [...byReason].map(([why, n]) => `${n}× ${why}`).join(" / ");
        console.log(`      ${res.failed.length} game${res.failed.length === 1 ? "" : "s"} didn't answer: ${reasons}`);
        const labels = res.failed.slice(0, 8).map((f) => gameLabel(f.id));
        const more = res.failed.length - labels.length;
        // " / " between games: the labels have their own "·" in them.
        console.log(`      ${labels.join(" / ")}${more > 0 ? ` / +${more} more` : ""}`);
        console.log(`      They go to the back of the queue; the next run tries the untried games first.`);
      }

      // What the season's rotations now cover, so a thin team is visible here
      // rather than only as an empty heat map on the site.
      const built = [...rotationByTeam.values()];
      if (built.length) {
        const games = built.map((t) => t.games).sort((a, b) => a - b);
        // Teams don't all play the same number of games, so the coverage is a
        // range over teams rather than a fraction of one team's schedule.
        console.log(
          `      built: ${built.length}/${teamIds.length} teams · ` +
            `${games[0]}-${games[games.length - 1]} games each`
        );
      }
      if (!res.byGame.size) rotationErr = "No games returned rotation data.";
    } catch (e) {
      abandon();
      rotationErr = e.message;
    }
  }

  // ----- assists (one request per game, cached forever) -----
  // Same backfill shape as rotations above, and the same expectation: a nightly
  // nibble that fills a season in over several nights. It needs the shot chart
  // to place an event on a team, so a run where that request failed produces
  // nothing here and the previous snapshot carries the section instead.
  let assistsByTeam = new Map();
  let assistsErr = null;
  if (assists) {
    if (!assistCtx.size) {
      assistsErr = errLeague.shotTypes
        ? `the shot chart failed this run (${errLeague.shotTypes}), and assists are placed on a team through it`
        : "the shot chart returned no makes to match assists against";
    } else {
      const gameIds = [...rowsByGame.keys()];
      const gameLabel = makeGameLabel(rowsByGame, abbrById);
      begin(`  • ${season} assists … `);
      // Running totals across the whole pass, so each reckoning line can say
      // what the run has actually collected rather than just how far it is.
      let runMade = 0, runAssisted = 0, runPairs = 0, runOk = 0;
      const stepStartedAt = Date.now();
      try {
        const res = await fetchAssistEvents(outDir, season, gameIds, {
          limit: assistLimit,
          // Unlike rotations, this reports every game on its own permanent
          // line in a terminal too. A thirty-game pass is eight minutes of
          // mostly-waiting, and a single overwriting ticker throws away the one
          // thing worth watching — whether the endpoint is answering warm,
          // stalling cold, or handing back 500s in a row.
          onPlan: ({ total, cached, missing, queued, deferred, retries, estMs }) => {
            if (!missing) {
              logDuring(`      ${season} assists: all ${total} games already on disk — nothing to fetch.`);
              return;
            }
            const again = retries ? `, ${retries} of them tried before` : "";
            const held = deferred ? ` · ${deferred} held for later runs (cap ${assistLimit}/run)` : "";
            logDuring(
              `      ${season} assists: ${total} games on the schedule · ${cached} already on disk · ` +
                `${missing} still missing → fetching ${queued} now${again}` +
                ` (up to ~${Math.max(1, Math.round(estMs / 60000))} min; a cold game is ~30s either way)${held}`
            );
            runMade = 0; runAssisted = 0; runPairs = 0; runOk = 0;
          },
          onProgress: ({ done: done_, total, failed, id, ok, error, tries, ms, made, assisted, pairs, deadline }) => {
            const label = gameLabel(id);
            const secs = (ms / 1000).toFixed(1);
            // The edge cache makes this endpoint bimodal, and which mode you
            // are in explains everything about how long the step will take —
            // so the line says which one it was rather than just a duration.
            const temp = ms < 3000 ? "warm" : ms < 20000 ? "tepid" : "cold";
            const retried = tries > 1 ? ` · ${tries} tries` : "";

            if (ok) {
              runOk++; runMade += made; runAssisted += assisted; runPairs += pairs;
              const share = made ? Math.round((assisted / made) * 100) : 0;
              logDuring(
                `      [${stamp()}] ${season} assists ${String(done_).padStart(2)}/${total}  ${label.padEnd(20)} … ` +
                  `${assisted}/${made} makes assisted (${share}%) · ${pairs} pairs · ${temp} ${secs}s${retried}`
              );
            } else {
              logDuring(
                `      [${stamp()}] ${season} assists ${String(done_).padStart(2)}/${total}  ${label.padEnd(20)} … ` +
                  `FAILED ${error || "unknown"} · ${temp} ${secs}s${retried} — requeued`
              );
            }

            // A periodic reckoning: where the run is, what it has collected, and
            // roughly how much longer, so a backfill left running overnight can
            // be judged from any single line of the log.
            if (done_ % 10 === 0 || done_ === total) {
              const left = total - done_;
              const perGame = (Date.now() - stepStartedAt) / done_;
              const eta = Math.min(left * perGame, Math.max(0, deadline - Date.now()));
              const rate = runMade ? Math.round((runAssisted / runMade) * 100) : 0;
              logDuring(
                `      ── ${done_}/${total} attempted · ${runOk} answered, ${failed} failed · ` +
                  `${runMade} makes, ${runAssisted} assisted (${rate}%), ${runPairs} pairs · ` +
                  `${left ? `~${Math.max(1, Math.round(eta / 60000))} min left` : "done"}`
              );
            }
          },
        });

        const orderByTeam = new Map(
          teamIds.map((tid) => [
            tid,
            teamRows
              .filter((r) => r.TEAM_ID === tid)
              .sort((a, b) => (a.GAME_DATE < b.GAME_DATE ? -1 : 1))
              .map((r) => r.GAME_ID),
          ])
        );
        // Display names for person ids. Last row wins, so a player traded
        // mid-season is named the same way the leaderboard names her.
        const playerNames = new Map();
        for (const r of playerRows) if (r.PLAYER_ID != null) playerNames.set(r.PLAYER_ID, r.PLAYER_NAME);

        const built = aggregateAssists(res.byGame, assistCtx, teamIds, orderByTeam, playerNames);
        assistsByTeam = built.byTeam;

        const bits = [`${res.byGame.size}/${gameIds.length} games`];
        if (res.cached) bits.push(`${res.cached} cached`);
        if (res.fetched) bits.push(`${res.fetched} new`);
        if (res.failed.length) bits.push(`${res.failed.length} failed — requeued behind the untried games`);
        if (res.ranOut) bits.push(`${res.ranOut} left for next run (${Math.round(PBP_BUDGET_MS / 60000)}min budget)`);
        if (res.deferred) bits.push(`${res.deferred} queued for later runs (cap ${assistLimit}/run)`);
        // In a terminal logDuring restores the ticker, so done() redraws the
        // label itself and the summary must not repeat it. In a log the label
        // line is long gone, so the summary has to carry it.
        const summary = bits.join(" · ");
        done(lineWasBroken() ? `  • ${season} assists … ${summary}` : summary);

        if (res.failed.length) {
          // Grouped by reason, then named, so a cluster of 500s reads as one
          // fact and the games stay identifiable without matching ids by hand.
          const byReason = new Map();
          for (const f of res.failed) byReason.set(f.error, (byReason.get(f.error) || 0) + 1);
          const reasons = [...byReason].map(([why, n]) => `${n}× ${why}`).join(" / ");
          console.log(`      ${res.failed.length} game${res.failed.length === 1 ? "" : "s"} didn't answer: ${reasons}`);
          const labels = res.failed.slice(0, 8).map((f) => gameLabel(f.id));
          const more = res.failed.length - labels.length;
          console.log(`      ${labels.join(" / ")}${more > 0 ? ` / +${more} more` : ""}`);
          console.log(`      They go to the back of the queue; the next run tries the untried games first.`);
        }

        // What the join actually produced. The match rate is the number to watch:
        // it should sit at 100%, and anything less means the shot chart and the
        // play-by-play have stopped agreeing about this season.
        const st = built.stats;
        if (st.events) {
          const rate = ((st.matched / st.events) * 100).toFixed(1);
          const misses = [];
          if (st.noShotRow) misses.push(`${st.noShotRow} with no shot-chart row`);
          if (st.foreignTeam) misses.push(`${st.foreignTeam} on a team not in this season`);
          console.log(
            `      join: ${st.matched}/${st.events} made field goals matched to a shot (${rate}%)` +
              (misses.length ? ` — ${misses.join(", ")}` : "")
          );
        }

        // And what each team ended up with, so a thin team is visible here
        // rather than only as an empty chart on the site.
        const covered = [...assistsByTeam.values()];
        if (covered.length) {
          const games = covered.map((t) => t.games).sort((a, b) => a - b);
          const pairs = covered.reduce((a, t) => a + t.network.length, 0);
          const playmakers = covered.reduce((a, t) => a + t.diet.length, 0);
          console.log(
            `      built: ${covered.length}/${teamIds.length} teams · ` +
              `${games[0]}-${games[games.length - 1]} games each · ` +
              `${pairs} passer→finisher pairs · ${playmakers} playmakers with a readable shot mix`
          );
        }
        if (!res.byGame.size) assistsErr = "No games returned play-by-play yet.";
      } catch (e) {
        abandon();
        assistsErr = e.message;
      }
    }
  }

  // ----- per-team loops (roster, on/off, lineups) -----
  console.log(`Per-team data for ${season} (roster · on/off · lineups) — ${teamIds.length} teams, 3 requests each:`);
  const teams = [];
  const data = {};

  // Per-team failures, grouped by request and message: one endpoint breaking for
  // every team should read as a line naming the teams, not fifteen lines.
  const teamFails = new Map(); // `${label}|${message}` -> { label, message, teams }
  function noteFail(label, message, teamName) {
    if (!message) return;
    const key = `${label}|${message}`;
    if (!teamFails.has(key)) teamFails.set(key, { label, message, teams: [] });
    teamFails.get(key).teams.push(teamName);
  }

  for (const [teamNo, teamId] of teamIds.entries()) {
    const fullName = nameById.get(teamId);
    const { teamName, city } = splitName(fullName);
    const abbr = abbrById.get(teamId) || "";
    const emoji = emojiFor(fullName);
    begin(`  • ${season} [${teamNo + 1}/${teamIds.length}] ${emoji} ${teamName} … `);

    const games = buildGames(teamRows, teamId, rowsByGame, scoreOf);
    const idToIndex = new Map(games.map((g) => [g.id, g.i]));

    const errors = {};
    if (errLeague.playeradv) errors.playerAdv = errLeague.playeradv;
    if (errLeague.ratings) errors.teamRanks = errLeague.ratings;
    if (scheduleErr) errors.schedule = scheduleErr;

    // roster meta (jersey/position), and the official roster itself.
    //
    // `roster` above is built from the game log, so it's everyone who played
    // for this team — including a player who has since moved on. `listed` is
    // who the league says is on the team right now, by player id, and it's what
    // the contract pages use to put a player on a team (scripts/build-salaries.mjs).
    const meta = new Map();
    let listed = [];
    try {
      const rosterRows = toObjects(
        await statsFetch("commonteamroster", { TeamID: String(teamId), Season: String(season), LeagueID: "10" }),
        "CommonTeamRoster"
      );
      for (const r of rosterRows) {
        meta.set(r.PLAYER_ID, { num: r.NUM, pos: r.POSITION });
        if (!playerPosById.has(r.PLAYER_ID)) playerPosById.set(r.PLAYER_ID, r.POSITION);
      }
      listed = rosterRows.map((r) => ({ playerId: r.PLAYER_ID, name: r.PLAYER }));
    } catch (e) {
      // Jersey/position are cosmetic, so this never fails the team — but it is
      // still a request that didn't answer, so the run gets to say so. `listed`
      // falls back to the last snapshot's below.
      errors.listed = e.message;
      noteFail("roster meta (jersey/position)", e.message, teamName);
    }
    await sleep(DELAY_BETWEEN_CALLS_MS);

    const roster = buildRoster(playerRows, teamId, idToIndex, meta);
    for (const p of roster) {
      p.shotZones = shotZonesByPlayer.get(p.playerId) || null;
      p.shotTypes = shotTypes.byPlayer.get(p.playerId) || null;
      // Null rather than [] for a player with no defensive rows: she may simply
      // never have been the closest defender on a tracked attempt, and the UI
      // needs to tell that apart from "this season has no tracking at all".
      p.shotDefend = defendByPlayer.get(p.playerId) || null;
    }

    // on/off
    let onOff = [];
    try {
      onOff = shapeOnOff(await statsFetch("teamplayeronoffdetails", { ...ONOFF(season), TeamID: String(teamId) }));
      if (!onOff.length) errors.onOff = "No rows returned.";
    } catch (e) { errors.onOff = e.message; }
    await sleep(DELAY_BETWEEN_CALLS_MS);

    // lineups
    let lineups = [];
    try {
      lineups = shapeLineups(
        toObjects(await statsFetch("leaguedashlineups", { ...LINEUP_DASH(season), MeasureType: "Advanced", PerMode: "Totals", TeamID: String(teamId) }), "Lineups")
      );
      if (!lineups.length) errors.lineups = "No rows returned.";
    } catch (e) { errors.lineups = e.message; }
    await sleep(DELAY_BETWEEN_CALLS_MS);

    const fourFactors = fourFactorsByTeam.get(teamId) || null;
    if (!fourFactors) errors.fourFactors = errLeague.factors || "No four-factor row returned for this team.";
    const playerAdv = shapePlayerAdv(advByTeam.get(teamId) || []);
    if (!playerAdv.length && !errors.playerAdv) errors.playerAdv = "No rows returned.";

    const shotZones = shotZonesByTeam.get(teamId) || null;
    if (!shotZones && errLeague.teamShotZones) errors.shotZones = errLeague.teamShotZones;

    const teamShotTypes = shotTypes.byTeam.get(teamId) || null;
    if (!teamShotTypes && errLeague.shotTypes) errors.shotTypes = errLeague.shotTypes;

    teams.push({ id: teamId, name: fullName, city, teamName, abbr, emoji });
    const upcoming = upcomingByTeam.get(teamId) || [];
    const rotation = rotationByTeam.get(teamId) || null;
    if (!rotation && rotations) errors.rotation = rotationErr || "No rotation data for this team yet.";

    const teamAssists = assistsByTeam.get(teamId) || null;
    if (!teamAssists && assists) errors.assists = assistsErr || "No play-by-play for this team's games yet.";

    const bundle = { games, roster, listed, onOff, fourFactors, playerAdv, lineups, shotZones, shotTypes: teamShotTypes, rotation, assists: teamAssists, upcoming, errors };

    // Back-fill this team's empty datasets from the last snapshot.
    const prevBundle = prev ? prev.data[teamId] : null;
    const prevStale = (prevBundle && prevBundle.stale) || {};
    const stale = {};

    // A player's game logs index into `games` by position, so the roster and the
    // game list are only meaningful together — carry both or neither, never one
    // snapshot's logs against the other's games. (This is the player game log
    // failing; both are built from it.)
    if (isEmpty(bundle.roster) && prevBundle) {
      const pair = { games: [], roster: [] };
      const carried = carryOver(pair, prevBundle, ["games", "roster"], {
        prevAt, prevStale, expired, final,
        errors: { games: playerLogErr, roster: playerLogErr },
      });
      if (carried.games && carried.roster) {
        Object.assign(bundle, pair);
        Object.assign(stale, carried);
      }
    }

    // Per-player shot types and defensive matchups hang off roster entries, so
    // the whole-dataset carryOver below can't reach them: a night where the
    // player game log succeeds but shotchartdetail fails produces a fresh roster
    // with every breakdown nulled out. Back-fill those two fields player by
    // player from the last snapshot instead, keyed by id so a roster that
    // changed between runs still lines up.
    for (const [key, failed] of [["shotTypes", errLeague.shotTypes], ["shotDefend", errLeague.shotDefend]]) {
      if (!failed || !prevBundle) continue;
      const prevById = new Map((prevBundle.roster || []).map((p) => [p.playerId, p[key]]));
      let kept = 0;
      for (const p of bundle.roster) {
        if (p[key] || !prevById.get(p.playerId)) continue;
        p[key] = prevById.get(p.playerId);
        kept++;
      }
      if (kept) stale[key] = { at: prevAt, reason: failed };
    }
    // Same idea one level down: some defend categories failed but not all, so
    // top up each player's list with the missing categories from last time.
    if (defendGaps.length && !errLeague.shotDefend && prevBundle) {
      const order = new Map(DEFEND_CATEGORIES.map(([, key], i) => [key, i]));
      const prevById = new Map((prevBundle.roster || []).map((p) => [p.playerId, p.shotDefend || []]));
      let kept = 0;
      for (const p of bundle.roster) {
        const old = (prevById.get(p.playerId) || []).filter((r) => defendGaps.includes(r.c));
        if (!old.length) continue;
        p.shotDefend = [...(p.shotDefend || []), ...old].sort((a, b) => order.get(a.c) - order.get(b.c));
        kept++;
      }
      if (kept) stale.shotDefend = { at: prevAt, reason: `no fresh ${defendGaps.join(", ")} rows` };
    }

    const fallbackKeys = ["listed", "onOff", "fourFactors", "playerAdv", "lineups", "shotZones", "shotTypes", "rotation", "assists"];
    // An empty schedule is legitimate once a season ends, so only reuse the old
    // one when the schedule request actually failed.
    if (scheduleErr) fallbackKeys.push("upcoming");
    Object.assign(stale, carryOver(bundle, prevBundle, fallbackKeys, {
      prevAt, prevStale, expired, final,
      errors: {
        ...errors,
        upcoming: scheduleErr,
        rotation: rotations ? errors.rotation : "rotations were skipped this run (--no-rotations)",
        assists: assists ? errors.assists : "assists were skipped this run (--no-assists)",
      },
    }));
    if (Object.keys(stale).length) bundle.stale = stale;
    data[teamId] = bundle;

    // The two per-team requests get a three-state mark rather than a tick: it
    // came back (✓), it failed but the last snapshot covers it (↺), or it failed
    // and that section is now empty (✗). A ✓ should only ever mean fresh.
    noteFail("on/off", errors.onOff, teamName);
    noteFail("lineups", errors.lineups, teamName);
    // (a completed season back-fills without marking anything stale — its old
    // numbers are simply the right ones — so ask the bundle, not just `stale`.)
    const mark = (key) => (!errors[key] ? "✓" : isEmpty(bundle[key]) ? "✗" : "↺");

    const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    // onOff/lineups already say their own state above, so the kept-list covers
    // the rest (roster, playerAdv, shot zones, upcoming).
    const carried = Object.keys(stale).filter((k) => k !== "onOff" && k !== "lineups");
    const flags = [
      plural(bundle.games.length, "game"),
      plural(bundle.roster.length, "player"),
      `${bundle.upcoming.length} upcoming`,
      `on/off ${mark("onOff")}`,
      `lineups ${mark("lineups")}`,
    ];
    if (carried.length) flags.push(`↺ kept ${carried.join(", ")}`);
    done(flags.join(" · "));
  }

  teams.sort((a, b) => a.name.localeCompare(b.name));

  // Per-position zone baselines: aggregate every player's zones into a guard or
  // forward bucket (by the first letter of their listed position; centers count
  // as forwards). Players whose position is unknown are left out of the
  // baselines (the UI falls back to the whole-league baseline for them).
  const posAgg = {
    G: new Map(SHOT_ZONES.map(([, key]) => [key, { z: key, m: 0, a: 0 }])),
    F: new Map(SHOT_ZONES.map(([, key]) => [key, { z: key, m: 0, a: 0 }])),
  };
  for (const r of playerZoneRows) {
    const pos = String(playerPosById.get(r.PLAYER_ID) || "").trim().toUpperCase();
    if (!pos) continue;
    const group = pos.charAt(0) === "G" ? "G" : "F";
    for (const zn of r.zones || []) {
      const agg = posAgg[group].get(zn.z);
      if (agg) { agg.m += zn.m; agg.a += zn.a; }
    }
  }
  const positionShotZones = playerZoneRows.length
    ? { G: [...posAgg.G.values()], F: [...posAgg.F.values()] }
    : null; // null, not zeroes — see leagueShotZones above

  // Per-position shot-type baselines. Three buckets here rather than the zones'
  // two, because shot type is exactly where a centre stops looking like a
  // forward: the league average is a third spot-up threes, which is not a shot
  // most centres take at all, so measuring one against it says little more than
  // "she is a centre". Splitting them out asks the question worth asking —
  // is she getting good shots for a centre?
  //
  // Bucketed on the first letter of the listed position, so a hyphenated
  // "F-C" counts as a forward and "C-F" as a centre. Players with no listed
  // position are left out (the UI falls back to the league baseline for them).
  const TYPE_POS_GROUPS = ["G", "F", "C"];
  const typePosAgg = { G: new Map(), F: new Map(), C: new Map() };
  for (const [playerId, buckets] of shotTypes.byPlayer) {
    const pos = String(playerPosById.get(playerId) || "").trim().toUpperCase();
    const group = pos.charAt(0);
    if (!TYPE_POS_GROUPS.includes(group)) continue;
    for (const b of buckets) {
      const agg = typePosAgg[group].get(b.t) || { t: b.t, m: 0, a: 0 };
      agg.m += b.m; agg.a += b.a;
      typePosAgg[group].set(b.t, agg);
    }
  }
  // Only publish a bucket set that actually has shots behind it: an archived
  // season whose roster feed never returned positions would otherwise ship
  // three empty arrays, which the UI can't tell from a real zero.
  const positionShotTypes = shotTypes.byPlayer.size
    ? Object.fromEntries(
        TYPE_POS_GROUPS
          .map((g) => [g, [...typePosAgg[g].values()].sort((x, y) => y.a - x.a)])
          .filter(([, list]) => list.length)
      )
    : null;

  // League-wide action-type totals: the baseline a player's own breakdown is
  // read against, since "44% on spot-up threes" only means something next to
  // what the league shoots on them. The buckets travel with the generic share
  // that qualifies them (see shapeShotTypes) as one object, so a run that loses
  // the shot chart carries over both together or neither — a fresh 0% generic
  // sitting next to last week's buckets would read as a clean season.
  const leagueShotTypes = shotTypes.league.length
    ? { buckets: shotTypes.league, generic: shotTypes.generic }
    : null;

  // Back-fill the rest of the league-wide sets (the ranking was done above).
  Object.assign(league, { standings, leaders, scoreboard, playoffs, teamProfiles, leagueShotZones, leagueShotTypes, positionShotZones, positionShotTypes, teamZoneWins, teamFactorWins });
  Object.assign(
    leagueStale,
    carryOver(
      league,
      prev,
      [
        "teamProfiles", "leagueShotZones", "leagueShotTypes", "positionShotZones", "positionShotTypes", "teamZoneWins", "teamFactorWins", "leaders",
        // A completed season has no slate to show, so an empty scoreboard is the
        // right answer there rather than something to back-fill.
        ...(final ? [] : ["scoreboard", "playoffs"]),
      ],
      {
        prevAt,
        prevStale: (prev && prev.stale) || {},
        expired, final,
        errors: {
          teamProfiles: errLeague.profiles,
          leagueShotZones: errLeague.teamShotZones,
          leagueShotTypes: errLeague.shotTypes,
          positionShotZones: errLeague.playerShotZones,
          positionShotTypes: errLeague.shotTypes,
          teamZoneWins: errLeague.teamShotZones,
          teamFactorWins: errLeague.factors,
          leaders: playerLogErr,
          scoreboard: scheduleErr,
          playoffs: scheduleErr,
        },
      }
    )
  );

  const payload = {
    meta: { generatedAt: new Date().toISOString(), season, final: Boolean(final) },
    teams,
    ...league,
    stale: leagueStale,
    data,
  };

  console.log("");
  begin(`Writing ${join(outDir, String(season))} … `);
  const entry = await writeSeason(outDir, payload);
  done(`${teams.length} teams, ${entry.games} games — season done in ${elapsed(startedAt)}`);

  // ----- what failed -----
  // stats.wnba.com fails a request or two most nights, and until now the only
  // trace was a FAILED scrolled far up the run. Collected here instead: one line
  // per broken request with the reason it gave, and for the per-team ones, which
  // teams it broke for. What the site actually shows as a result is the
  // carried-over / not-kept lines below.
  const named = (list, cap = 6) =>
    list.length > cap ? `${list.slice(0, cap).join(", ")} +${list.length - cap} more` : list.join(", ");

  const failures = []; // { line, calls } — one line per request, however many teams
  for (const [label, message] of [
    ["player game log", playerLogErr],
    ["schedule", scheduleErr],
    ...Object.entries(errLeague),
  ]) {
    if (message) failures.push({ line: `  • ${label} (league-wide) … ${message}`, calls: 1 });
  }
  for (const f of teamFails.values()) {
    failures.push({
      line: `  • ${f.label} … ${f.message} — ${f.teams.length} of ${teams.length} teams: ${named(f.teams)}`,
      calls: f.teams.length,
    });
  }
  const failedCalls = failures.reduce((a, f) => a + f.calls, 0);

  if (failures.length) {
    console.log(`\n  ${failedCalls} failed request${failedCalls === 1 ? "" : "s"} for ${season}:`);
    for (const f of failures) console.log(f.line);
  } else {
    console.log(`\n  No failures — every ${season} request answered.`);
  }

  const leagueCarried = Object.keys(leagueStale);
  const teamsCarried = Object.values(data).filter((b) => b.stale).length;
  if (final && prev) {
    console.log(`  (completed season — anything the API didn't return was taken from the earlier fetch)`);
  } else if (leagueCarried.length || teamsCarried) {
    console.log(
      `  kept from ${prevAt}: ${leagueCarried.length ? leagueCarried.join(", ") : "no league-wide sets"}` +
        `${teamsCarried ? ` · per-team sets for ${teamsCarried} of ${teams.length} teams` : ""}`
    );
    console.log(`  (those sections stay on the page, labelled with the date they came from)`);
  }
  if (expired.size) {
    console.log(
      `  NOT kept (older than ${MAX_STALE_DAYS} days): ${[...expired].join(", ")}` +
        ` — those sections now show as unavailable`
    );
  }
  if (entry.missing) {
    console.log(`  ${entry.missing} dataset${entry.missing === 1 ? "" : "s"} still missing — retry with: npm run fetch -- --repair`);
  }
  return { ...entry, failed: failedCalls };
}

// ----- CLI -------------------------------------------------------------------

/**
 * Season selectors, in the forms the usage note advertises:
 *   "2019"            one season
 *   "17-19" / "2017-2019"   an inclusive range (two-digit years allowed)
 *   "2017,2019,2024"  an explicit list (what a failed run prints to retry)
 */
function parseSeasonRange(text) {
  if (text == null) throw new Error("--season/--seasons needs a year, range or list after it.");
  const full = (y) => (Number(y) < 100 ? 2000 + Number(y) : Number(y));
  const out = new Set();
  for (const part of String(text).split(",").map((x) => x.trim()).filter(Boolean)) {
    const [a, b] = part.split(/[-–:]/).map((x) => full(x.trim()));
    if (!Number.isFinite(a)) throw new Error(`Not a season or range: "${part}"`);
    const to = Number.isFinite(b) ? b : a;
    const [lo, hi] = a <= to ? [a, to] : [to, a];
    for (let y = lo; y <= hi; y++) out.add(y);
  }
  if (!out.size) throw new Error(`No seasons in "${text}".`);
  return [...out].sort((a, b) => a - b);
}

function parseArgs(argv) {
  const opts = { seasons: null, mode: "current", outDir: DEFAULT_OUT_DIR, rotations: true, rotationLimit: ROTATION_MAX_PER_RUN, assists: true, assistLimit: PBP_MAX_PER_RUN };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--season" || arg === "--seasons") {
      opts.seasons = parseSeasonRange(argv[++i]);
      opts.mode = "explicit";
    } else if (arg === "--missing") {
      opts.mode = "missing";
    } else if (arg === "--repair") {
      opts.mode = "repair";
    } else if (arg === "--out") {
      opts.outDir = argv[++i];
    } else if (arg === "--no-rotations") {
      opts.rotations = false;
    } else if (arg === "--rotation-limit") {
      const raw = argv[++i];
      const limit = Number(raw);
      if (!Number.isInteger(limit) || limit < 0) {
        throw new Error(`--rotation-limit needs a whole number of games (0 for no cap), not "${raw}".`);
      }
      opts.rotationLimit = limit;
    } else if (arg === "--no-assists") {
      opts.assists = false;
    } else if (arg === "--assist-limit") {
      const raw = argv[++i];
      const limit = Number(raw);
      if (!Number.isInteger(limit) || limit < 0) {
        throw new Error(`--assist-limit needs a whole number of games (0 for no cap), not "${raw}".`);
      }
      opts.assistLimit = limit;
    } else if (arg === "--all") {
      opts.seasons = parseSeasonRange(`${OLDEST_SEASON}-${CURRENT_SEASON}`);
      opts.mode = "explicit";
    } else {
      throw new Error(`Unknown argument "${arg}". See the usage note at the top of this file.`);
    }
  }
  return opts;
}

/**
 * Which seasons this run should actually fetch. Completed seasons are expensive
 * (~45 requests each) and never change, so --missing and --repair exist to fetch
 * only what's absent or broken rather than redoing the archive every time.
 */
async function planSeasons(opts) {
  const index = await readIndex(opts.outDir);
  const known = new Map(index.seasons.map((s) => [Number(s.season), s]));
  const range = () => parseSeasonRange(`${OLDEST_SEASON}-${CURRENT_SEASON}`);

  if (opts.mode === "explicit") return opts.seasons;
  if (opts.mode === "current") return [CURRENT_SEASON];
  if (opts.mode === "missing") return range().filter((y) => !known.has(y));
  // repair: seasons we have but that still have holes in them, plus any missing
  return range().filter((y) => !known.has(y) || (known.get(y).missing || 0) > 0);
}

async function readIndex(dir) {
  try {
    const index = JSON.parse(await readFile(indexPath(dir), "utf8"));
    if (index && Array.isArray(index.seasons)) return index;
  } catch (_) { /* no index yet */ }
  return { currentSeason: CURRENT_SEASON, seasons: [] };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const seasons = await planSeasons(opts);

  console.log(`\nWNBA Analytics — fetching from stats.wnba.com`);
  if (!seasons.length) {
    console.log(`\nNothing to do: every season from ${OLDEST_SEASON} to ${CURRENT_SEASON} is already complete.\n`);
    return;
  }
  console.log(`Seasons: ${seasons.join(", ")}  →  ${opts.outDir}`);

  const runStartedAt = Date.now();
  const failures = [];
  const degraded = []; // seasons that were written, but with requests that failed
  for (const [i, season] of seasons.entries()) {
    // Only the season in progress can change; everything before it is history.
    const final = season < CURRENT_SEASON;
    try {
      const entry = await fetchSeason(season, {
        outDir: opts.outDir, final, nth: i + 1, of: seasons.length,
        rotations: opts.rotations, rotationLimit: opts.rotationLimit,
        assists: opts.assists, assistLimit: opts.assistLimit,
      });
      if (entry.failed) degraded.push({ season, failed: entry.failed, missing: entry.missing });
    } catch (e) {
      // One bad season must not abandon the rest of a 10-season backfill.
      abandon(); // whichever step threw still has its line open
      failures.push({ season, message: e.message });
      console.error(`\n  ${season} FAILED — ${e.message}`);
      console.error(`  Nothing was written for ${season}; any existing files for it are untouched.`);
    }
  }

  console.log(`\n${"─".repeat(64)}`);
  const written = seasons.length - failures.length;
  console.log(`Done: ${written} of ${seasons.length} season${seasons.length === 1 ? "" : "s"} written in ${elapsed(runStartedAt)}.`);
  if (failures.length) {
    for (const f of failures) console.log(`  ${f.season}: ${f.message}`);
    console.log(`Retry those with: npm run fetch -- --seasons ${failures.map((f) => f.season).join(",")}`);
    process.exitCode = 1;
  }
  // A season can be written and still be missing pieces, which the per-season
  // detail above spells out — this is the "did anything go wrong tonight?" line,
  // so it survives however far the log has scrolled.
  if (degraded.length) {
    for (const d of degraded) {
      console.log(
        `  ${d.season}: ${d.failed} failed request${d.failed === 1 ? "" : "s"}` +
          (d.missing ? ` · ${d.missing} dataset${d.missing === 1 ? "" : "s"} unavailable` : " · every section still filled")
      );
    }
    // (a single season already printed this hint above its own detail)
    if (seasons.length > 1 && degraded.some((d) => d.missing)) {
      console.log(`Retry the gaps with: npm run fetch -- --repair`);
    }
  } else if (!failures.length) {
    console.log(`Every request answered — no failures.`);
  }
  console.log("");
}

// Only run when invoked as a command. Importing this file (the rotation tests
// do) should not kick off a fetch.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    abandon();
    console.error(`\nFatal: ${e.message}\n`);
    process.exit(1);
  });
}

export { shapeRotation, aggregateRotations, summariseRotation, REGULATION_MIN, SEGMENT_GAMES };
