// ---------------------------------------------------------------------------
// Download-click tracking. Sends `download_click` to GA4 (same property and
// event name as highlightfactory.app) whenever an App Store link is clicked, so
// one GA report shows which traffic sources lead to download taps across all
// the Highlight Factory sites. GA attaches the session's source/medium itself.
// ---------------------------------------------------------------------------

const placementOf = (el) =>
  el.closest("header") ? "nav" : el.closest("footer") ? "footer" : el.closest("[role=dialog]") ? "video_modal" : "body";

export function initDownloadTracking() {
  if (typeof document === "undefined") return;
  const onClick = (e) => {
    const link = e.target.closest?.("a[href]");
    if (!link || !link.href.startsWith("https://apps.apple.com/")) return;
    let campaign = "";
    try {
      campaign = new URL(link.href).searchParams.get("ct") || "";
    } catch {}
    try {
      window.gtag?.("event", "download_click", {
        site: "wnba-stats",
        page: window.location.pathname,
        placement: placementOf(link),
        campaign,
        label: (link.getAttribute("aria-label") || link.textContent || "").trim().slice(0, 80),
        destination: link.href,
      });
    } catch {
      // Analytics must never break a click.
    }
  };
  // Capture phase + auxclick so cmd-click / middle-click (new tab) still count.
  document.addEventListener("click", onClick, true);
  document.addEventListener("auxclick", onClick, true);
}
