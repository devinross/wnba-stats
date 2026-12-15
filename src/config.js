// ---------------------------------------------------------------------------
// Site-wide config for the WNBA stats subdomain. Mirrors the shape of
// highlight-factory-promo-site/src/config.js so the two stay easy to diff.
//
// This site is a subdomain of the Highlight Factory brand: the header, footer
// and cross-links below are what tie it back to the main site, so keep the URLs
// here in sync with the marketing site's own nav (its Layout links to
// SITE.url below under "More → WNBA Stats").
// ---------------------------------------------------------------------------

export const SITE = {
  name: "WNBA Stats",
  parentName: "Highlight Factory",
  url: "https://wnba.highlightfactory.app",
  parentUrl: "https://highlightfactory.app",
  // Sibling subdomains — the NBA and NCAA builds of this same stats site.
  nbaUrl: "https://nba.highlightfactory.app",
  ncaaUrl: "https://ncaa.highlightfactory.app",
  tagline: "Every WNBA team, broken down — shot zones, four factors, lineups and on/off impact.",
  description:
    "WNBA team and player analytics from Highlight Factory: shot-zone maps, four factors, lineup net ratings, on/off impact and league-wide rankings, refreshed nightly.",
  // The current Highlight Factory app (id6733216494 is the Legacy app). Link
  // through appStoreLink() so installs show up per placement in App Store
  // Connect → Analytics → Acquisition → Campaigns.
  appStoreUrl: "https://apps.apple.com/app/apple-store/id6822484641",
  // App Store Connect provider token (the `pt` in a campaign link).
  appStoreProviderToken: "52135800",
  contactEmail: "hello@highlightfactory.app",
};

// App Store link tagged with this site's campaign (`ct`, max 40 chars), e.g.
// "wnba-site-nav", so each download button is counted on its own.
export const appStoreLink = (placement) =>
  `${SITE.appStoreUrl}?pt=${SITE.appStoreProviderToken}&ct=wnba-site-${placement}&mt=8`;

// Right-aligned in the header, followed by the main-site pill button.
export const NAV_LINKS = [
  { href: SITE.nbaUrl, label: "NBA Stats" },
  { href: SITE.ncaaUrl, label: "NCAA Stats" },
];

// Absolute URL helper for canonical + og:url.
export const abs = (path = "/") =>
  SITE.url.replace(/\/$/, "") + (path.startsWith("/") ? path : `/${path}`);
