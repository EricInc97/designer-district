/* Run the site check against real med spa sites we have emailed or drafted for.
   usage: node --experimental-strip-types scripts/site-check-live.ts */
import { checkSite, resolveCandidates, type Page } from "../lib/site-check.ts";

const SITES = [
  // Emailed on the last run, told "the only way to book is calling".
  "https://elase.com/locations/westchase/",
  // Drafted, claimed "rescheduling and cancelling after hours has no visible option".
  "https://primeivhydration.com/locations/texas/mockingbird-lane-dallas-75206/",
  // From run 212's drafts.
  "https://viomedspa.com/contact-us",
  // Enriched lead that produced a real contact.
  "https://birminghamskin.com/",
];

const UA = "Mozilla/5.0 (compatible; SiteCheck/1.0; +https://example.invalid/bot)";

async function grab(url: string): Promise<Page | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": UA, accept: "text/html" },
    });
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    if (type && !/text\/html|application\/xhtml/i.test(type)) return null;
    return { url: res.url || url, html: (await res.text()).slice(0, 600_000) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

for (const site of SITES) {
  const candidates = resolveCandidates(site).slice(0, 5);
  const fetched = (await Promise.all(candidates.map(grab))).filter(
    (p): p is Page => p !== null,
  );
  const r = checkSite(fetched);

  console.log("\n============================================================");
  console.log(site);
  console.log("  pages read      : " + r.pagesChecked.length + "/" + candidates.length);
  console.log("  VERDICT         : " + r.verdict);
  console.log("  may claim pitch : " + r.canClaimPhoneOnly);
  if (r.skipReason) console.log("  skip reason     : " + r.skipReason);
  if (r.platforms.length) console.log("  platforms       : " + r.platforms.join(", "));
  console.log("  booking links   : " + r.bookingLinks.length);
  for (const l of r.bookingLinks.slice(0, 4)) {
    console.log(
      "      [" + l.via + (l.platform ? ":" + l.platform : "") + "] " +
        (l.text || "(no text)").slice(0, 38).padEnd(38) + " " + l.href.slice(0, 70),
    );
  }
  console.log("  phone links     : " + r.phoneLinks.length);
  console.log("  forms on        : " + r.contactFormPages.length + " page(s)");
}
