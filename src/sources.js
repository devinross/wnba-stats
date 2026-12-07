// ---------------------------------------------------------------------------
// Where every number on this site comes from.
//
// scripts/fetch-data.mjs pulls from the stats.wnba.com JSON endpoints, but each
// of those endpoints has a human-readable page on the same site showing the
// same rows with the same filters. This module maps one to the other so every
// section can name the page behind it — collected into one list at the foot of
// the page (src/PageSources.jsx) — and you can open it and check the numbers by
// hand.
//
// The query strings here deliberately mirror the parameter sets in
// fetch-data.mjs (COMMON / TEAM_DASH / PLAYER_DASH / ONOFF / LINEUP_DASH). If
// you change a PerMode or a MeasureType there, change it here too, or the
// footnote will point at a view that doesn't reconcile.
//
// `formula` is filled in only where we compute something stats.wnba.com does
// not publish directly — those are the numbers worth double-checking, because
// the arithmetic is ours, not theirs.
// ---------------------------------------------------------------------------

export const STATS_HOST = "https://stats.wnba.com";

const qs = (params) =>
  new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null && v !== "")
  ).toString();

// Shared filters: every request the fetch script makes is regular season only.
const SEASON = (season) => ({ Season: String(season), SeasonType: "Regular Season" });

const SOURCES = {
  // --- league-wide -------------------------------------------------------
  // Taken as published, in wnba.com's own per-100 mode: their possession count
  // comes from play-by-play, where the classic box-score estimate
  // (FGA + 0.44×FTA − OREB + TOV) runs ~2% high. The linked page shows these
  // exact numbers, so it reconciles cell-for-cell.
  teamProfiles: ({ season }) => ({
    label: "Teams · Traditional (per 100 possessions)",
    url: `${STATS_HOST}/teams/traditional/?${qs({ ...SEASON(season), PerMode: "Per100Possessions" })}`,
    formula: "Shown as published. 2P is the only arithmetic — FGA minus 3PA, both counted.",
  }),

  // Both of these are rollups of the team / player game logs rather than a
  // published table, so they point at the game-log pages they're summed from.
  standings: ({ season }) => ({
    label: "Teams · Box Scores (game by game)",
    url: `${STATS_HOST}/teams/boxscores-traditional/?${qs(SEASON(season))}`,
    formula:
      "Ours, from every team's game log: W-L, points for and against per game, last 10, current streak, " +
      "and games behind the leader on the usual half-game basis. Regular season only.",
  }),

  leaders: ({ season }) => ({
    label: "Players · Traditional (per game)",
    url: `${STATS_HOST}/players/traditional/?${qs({ ...SEASON(season), PerMode: "PerGame" })}`,
    formula:
      "Ours, from the player game log. Qualified players only — a player has to have appeared in 70% of " +
      "her team's games to be listed, which is the WNBA's own leaderboard cutoff.",
  }),

  scoreboard: () => ({
    label: "WNBA schedule",
    url: "https://www.wnba.com/schedule",
  }),

  playoffs: () => ({
    label: "WNBA schedule (postseason)",
    url: "https://www.wnba.com/playoffs",
    formula: "Ours, from the league schedule: series scores are counted from its final scores. Seeds are the final regular-season standings.",
  }),

  fourFactors: ({ season }) => ({
    label: "Teams · Four Factors",
    url: `${STATS_HOST}/teams/four-factors/?${qs({ ...SEASON(season), PerMode: "Totals" })}`,
    formula:
      "Shown as published, in wnba.com's definitions — turnover % is turnovers ÷ possessions, and the " +
      "rebound percentages sit on a different base than Basketball-Reference's, so both read higher there.",
  }),

  teamRanks: ({ season }) => ({
    label: "Teams · Advanced",
    url: `${STATS_HOST}/teams/advanced/?${qs({ ...SEASON(season), PerMode: "PerGame" })}`,
    formula:
      "Pace is the PACE_PER40 column — possessions per 40 minutes. wnba.com's headline PACE is on the " +
      "NBA's 48-minute basis and reads about 20% higher for the same game.",
  }),

  teamShotZones: ({ season }) => ({
    label: "Teams · Shooting (by zone)",
    url: `${STATS_HOST}/teams/shooting/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
      DistanceRange: "By Zone",
    })}`,
  }),

  teamZoneWins: ({ season }) => ({
    label: "Teams · Shooting (by zone)",
    url: `${STATS_HOST}/teams/shooting/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
      DistanceRange: "By Zone",
    })}`,
    formula: "Win% is from the team game log; zone accuracy is ours, plotted against it.",
  }),

  teamFactorWins: ({ season }) => ({
    label: "Teams · Four Factors",
    url: `${STATS_HOST}/teams/four-factors/?${qs({ ...SEASON(season), PerMode: "Totals" })}`,
    formula: "Win% is from the team game log; each factor is plotted against it as published.",
  }),

  // --- per team ----------------------------------------------------------
  games: ({ season, teamId }) => ({
    label: "Team · Box Scores",
    url: `${STATS_HOST}/team/${teamId}/boxscores-traditional/?${qs(SEASON(season))}`,
  }),

  roster: ({ season, teamId }) => ({
    label: "Team · Players Traditional",
    url: `${STATS_HOST}/team/${teamId}/players-traditional/?${qs({
      ...SEASON(season),
      PerMode: "PerGame",
    })}`,
  }),

  teamShooting: ({ season, teamId }) => ({
    label: "Team · Players Traditional (season totals)",
    url: `${STATS_HOST}/team/${teamId}/players-traditional/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
    })}`,
    formula:
      "Summed across the roster, then eFG% = (FGM + 0.5×3PM) ÷ FGA and TS% = PTS ÷ (2 × (FGA + 0.44×FTA)).",
  }),

  scoringShare: ({ season, teamId }) => ({
    label: "Team · Players Traditional (season totals)",
    url: `${STATS_HOST}/team/${teamId}/players-traditional/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
    })}`,
    formula: "Each player's points ÷ the roster's combined points.",
  }),

  playmaking: ({ season, teamId }) => ({
    label: "Team · Players Traditional (season totals)",
    url: `${STATS_HOST}/team/${teamId}/players-traditional/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
    })}`,
    formula:
      "Assists and turnovers per game are each player's season total ÷ games played; the ratio is total assists ÷ total turnovers.",
  }),

  // The three assist breakdowns share one derivation: each game's play-by-play
  // names the scorer and the assister on every made field goal, and the season
  // shot chart says what kind of shot it was — the two join on the event id.
  // wnba.com publishes play-by-play per game rather than per season, so the
  // link goes to the box-score list those games hang off.
  assistNetwork: ({ season, teamId }) => ({
    label: "Team · Box Scores (play-by-play)",
    url: `${STATS_HOST}/team/${teamId}/boxscores-traditional/?${qs(SEASON(season))}`,
    formula:
      "Every made field goal in each game's play-by-play, counted by the pair of players on it — the assister and the scorer. Pairs that connected fewer than three times are left out.",
  }),

  assistDiet: ({ season, teamId }) => ({
    label: "Team · Box Scores (play-by-play)",
    url: `${STATS_HOST}/team/${teamId}/boxscores-traditional/?${qs(SEASON(season))}`,
    formula:
      "Each assisted make is matched to its shot chart row by event id, and that row's action type is bucketed the same way the shot-type breakdown buckets it. Shown as each playmaker's share of her own assists.",
  }),

  assistedShare: ({ season, teamId }) => ({
    label: "Team · Box Scores (play-by-play)",
    url: `${STATS_HOST}/team/${teamId}/boxscores-traditional/?${qs(SEASON(season))}`,
    formula:
      "A player's made field goals that carried an assister, ÷ all her made field goals, across the games play-by-play has been fetched for.",
  }),

  playerAdv: ({ season, teamId }) => ({
    label: "Players · Advanced",
    url: `${STATS_HOST}/players/advanced/?${qs({
      ...SEASON(season),
      PerMode: "PerGame",
      TeamID: teamId,
    })}`,
  }),

  // Anything drawn game-by-game (a player's scoring line, their TS% trend, the
  // game log itself) comes from the player game log, so it points at the
  // game-by-game page rather than the season-averages one.
  playerLog: ({ season, teamId }) => ({
    label: "Players · Box Scores (game by game)",
    url: `${STATS_HOST}/players/boxscores-traditional/?${qs({
      ...SEASON(season),
      TeamID: teamId,
    })}`,
  }),

  playerShotZones: ({ season, teamId }) => ({
    label: "Players · Shooting (by zone)",
    url: `${STATS_HOST}/players/shooting/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
      DistanceRange: "By Zone",
      TeamID: teamId,
    })}`,
  }),

  // Shot action types have no published page: wnba.com's shooting tables split
  // by zone and distance, never by how the shot was created. The numbers come
  // from the shot chart behind the team's own shooting page, one row per
  // attempt, so that's what this points at — the closest thing to a view you
  // can check these against by eye.
  shotTypes: ({ season, teamId }) => ({
    label: "Team · Shooting (shot detail)",
    url: `${STATS_HOST}/team/${teamId}/shooting/?${qs({ ...SEASON(season), PerMode: "Totals" })}`,
    formula:
      "Ours, from every attempt's ACTION_TYPE label: spot-up, pull-up, floater, drive, cut, putback, " +
      "post and layup, with pull-ups and spot-ups split either side of the arc. There is no Synergy " +
      "play-type data for the WNBA and no feed records screens, so there is no pick-and-roll split — " +
      "\"pull-up\" is off the dribble generally, ball screen or isolation alike.",
  }),

  playerShotTypes: ({ season, teamId }) => ({
    label: "Players · Shooting (shot detail)",
    url: `${STATS_HOST}/players/shooting/?${qs({ ...SEASON(season), PerMode: "Totals", TeamID: teamId })}`,
    formula:
      "Ours, from every attempt's ACTION_TYPE label. Shares are her cut of her own attempts, compared " +
      "with the same cut taken by every WNBA player at her listed position — guard, forward or center, " +
      "on the first letter of the position, so an \"F-C\" counts as a forward. A player with no listed " +
      "position is compared with the league instead.",
  }),

  shotDefend: ({ season }) => ({
    label: "Players · Defense Dashboard (closest defender)",
    url: `${STATS_HOST}/players/defense-dash-overall/?${qs({ ...SEASON(season), PerMode: "Totals" })}`,
    formula:
      "Shown as published: FG% allowed with her as the closest defender, the shooters' normal FG% from " +
      "the same range, and the gap. Tracking starts in 2023 — earlier seasons have none.",
  }),

  onOff: ({ season, teamId }) => ({
    label: "Team · On/Off Court Advanced",
    url: `${STATS_HOST}/team/${teamId}/onoffcourt-advanced/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
    })}`,
  }),

  lineups: ({ season, teamId }) => ({
    label: "Team · Lineups Advanced (5-player)",
    url: `${STATS_HOST}/team/${teamId}/lineups-advanced/?${qs({
      ...SEASON(season),
      PerMode: "Totals",
      GroupQuantity: "5",
    })}`,
  }),

  // The only per-game dataset on the site. There is no season-level page to
  // link to — wnba.com serves rotations one game at a time — so this points at
  // the team's game list, which is where you'd click through to check one.
  rotation: ({ season, teamId }) => ({
    label: "Team · Box Scores (rotations, game by game)",
    url: `${STATS_HOST}/team/${teamId}/boxscores-traditional/?${qs(SEASON(season))}`,
    formula:
      "Ours. Every game's substitution log (each player's in/out clock times) summed across the " +
      "season: shading is her on-court seconds in that minute ÷ 60 × the games she appeared in. " +
      "Minutes per game include overtime; the 40 columns don't.",
  }),

  upcoming: () => ({
    label: "WNBA schedule",
    url: "https://www.wnba.com/schedule",
  }),

  // --- contracts ---------------------------------------------------------
  // The one source that isn't wnba.com: stats.wnba.com publishes no contract
  // data. Same URL as SOURCE in scripts/build-salaries.mjs, which is where the
  // hand-maintained data/salaries/<season>.csv is copied from.
  salaries: ({ season }) => ({
    site: "herhoopstats.com",
    label: "WNBA salary cap sheet",
    url: "https://herhoopstats.com/salary-cap-sheet/wnba/players/highest_salary/",
    formula:
      `Each player's ${season} cap figure, copied by hand, so it can lag a signing. A player on two ` +
      "contracts in a season (a hardship deal, then a rest-of-season one) is shown at their sum.",
  }),
};

// Keys whose URL is team-scoped, so they can't be built before the team is
// known. Listed explicitly rather than sniffed off the builder's source, which
// a minifier would rewrite.
const TEAM_SCOPED = new Set([
  "games", "roster", "teamShooting", "scoringShare", "playmaking",
  "assistNetwork", "assistDiet", "assistedShare",
  "playerAdv", "playerLog", "playerShotZones", "onOff", "lineups", "rotation",
  "shotTypes", "playerShotTypes",
]);

/**
 * The wnba.com page behind a dataset, or null if the key is unknown or the
 * context it needs (a team id, a season) hasn't arrived yet.
 */
export function sourceFor(key, { season, teamId } = {}) {
  const build = SOURCES[key];
  if (!build || season == null) return null;
  if (TEAM_SCOPED.has(key) && teamId == null) return null;
  return build({ season, teamId });
}
