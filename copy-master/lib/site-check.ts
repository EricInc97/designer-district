/**
 * Site verification.
 *
 * The outreach flow used to ask a language model "is there an after-hours
 * booking gap?" and believe the answer. That produced claims no one had
 * checked: one live send told a med spa "the only way to book is calling the
 * listed number" while that very page carried three booking links, one of them
 * a direct Zenoti service URL. A model summarising a page is not the same as a
 * visitor looking at it.
 *
 * This module looks at the actual markup a visitor would be served and reports
 * only what it can point at. Every finding carries the page it came from and
 * the snippet that proves it, so the copy can quote evidence instead of
 * inferring a story. Where the evidence does not support the pitch, it says so
 * and the lead should be skipped -- a skip is cheap, a false claim is not.
 *
 * It is deliberately a signal extractor, not a judge of design. It answers one
 * question: can a visitor book without phoning, and can we prove it either way?
 */

/* -------------------------------------------------------------------------- */
/* Fingerprints                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Hosts that only appear when a business runs real online booking. A hit here
 * is the strongest signal available and settles the question on its own: these
 * platforms take appointments around the clock, so an after-hours booking gap
 * cannot be claimed.
 */
const BOOKING_PLATFORMS: ReadonlyArray<readonly [string, RegExp]> = [
  ["Zenoti", /\bzenoti\.com\b/i],
  ["Mindbody", /\b(mindbodyonline\.com|mindbody\.io|clients\.mindbodyonline)\b/i],
  // Mindbody's Booker product. Found on a live lead only via link wording,
  // which is exactly the kind of near miss a fingerprint should cover.
  ["Booker", /\bbooker\.com\b/i],
  ["Aesthetics Pro", /\baestheticspro\.com\b/i],
  ["PatientNow", /\b(patientnow\.com|rxphoto\.com)\b/i],
  ["Podium", /\bpodium\.com\b/i],
  ["Vagaro", /\bvagaro\.com\b/i],
  ["Boulevard", /\b(boulevard\.io|joinblvd\.com|blvd\.app)\b/i],
  ["Acuity", /\b(acuityscheduling\.com|squareup\.com\/appointments)\b/i],
  ["Square Appointments", /\b(square\.site|squareup\.com\/appointments)\b/i],
  ["Booksy", /\bbooksy\.com\b/i],
  ["Jane", /\b(janeapp\.com|jane\.app)\b/i],
  ["Calendly", /\bcalendly\.com\b/i],
  ["Schedulicity", /\bschedulicity\.com\b/i],
  ["Phorest", /\bphorest\.(com|me)\b/i],
  ["Aesthetic Record", /\baestheticrecord\.com\b/i],
  ["Symplast", /\bsymplast\.com\b/i],
  ["Nextech", /\bnextech\.com\b/i],
  ["SimplePractice", /\bsimplepractice\.com\b/i],
  ["Setmore", /\bsetmore\.com\b/i],
  ["Fresha", /\bfresha\.com\b/i],
  ["StyleSeat", /\bstyleseat\.com\b/i],
  ["Zocdoc", /\bzocdoc\.com\b/i],
  ["GlossGenius", /\bglossgenius\.com\b/i],
  ["Timely", /\bgettimely\.com\b/i],
  ["Moego", /\bmoego\.pet\b/i],
];

/** Paths that a booking flow lives at often enough to be worth believing. */
const BOOKING_PATHS =
  /\/(book|booking|book-now|book-online|schedule|scheduling|schedule-appointment|appointment|appointments|request-appointment|reserve|consultation|consult|book-a-consult)(\/|$|\?|#)/i;

/** Anchor text that a visitor would read as "you can book here". */
const BOOKING_TEXT =
  /\b(book now|book online|book an? (appointment|consult|visit)|schedule (an? )?(appointment|consult|visit|online)|request an? appointment|reserve (your|a) (spot|appointment)|make an? appointment|book your)\b/i;

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface Evidence {
  /** The page URL this was seen on. */
  page: string;
  /** The literal snippet, so a claim can be quoted rather than paraphrased. */
  quote: string;
}

export interface SiteFinding {
  id: string;
  label: string;
  detail: string;
  evidence: Evidence[];
}

export interface BookingLink {
  page: string;
  href: string;
  text: string;
  /** Why this counted: a platform host, a known path, or the link's wording. */
  via: "platform" | "path" | "text";
  platform?: string;
}

export type SiteVerdict = "online_booking_found" | "phone_only" | "unclear";

export interface SiteCheckReport {
  verdict: SiteVerdict;
  /**
   * True only when the evidence actually supports the pitch: a phone or form
   * path and no way to book online. The agent must not claim a booking gap
   * when this is false.
   */
  canClaimPhoneOnly: boolean;
  /** Set whenever the lead should be skipped, in words fit for a log. */
  skipReason: string;
  platforms: string[];
  bookingLinks: BookingLink[];
  phoneLinks: Evidence[];
  contactFormPages: string[];
  findings: SiteFinding[];
  pagesChecked: string[];
}

export interface Page {
  url: string;
  html: string;
}

/* -------------------------------------------------------------------------- */
/* Extraction                                                                 */
/* -------------------------------------------------------------------------- */

const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const IFRAME = /<iframe\b([^>]*)>/gi;
const FORM = /<form\b([^>]*)>/gi;
const HREF = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/i;
const SRC = /\bsrc\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/i;

function attr(tag: string, re: RegExp): string {
  const m = tag.match(re);
  if (!m) return "";
  return (m[2] ?? m[3] ?? m[4] ?? "").trim();
}

/** Anchor inner HTML to readable text, collapsed. */
function textOf(inner: string): string {
  return inner
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function platformOf(value: string): string | null {
  for (const [name, re] of BOOKING_PLATFORMS) if (re.test(value)) return name;
  return null;
}

/** Truncate a snippet so a report stays readable. */
function clip(value: string, max = 160): string {
  const s = value.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/* -------------------------------------------------------------------------- */
/* The check                                                                  */
/* -------------------------------------------------------------------------- */

export function checkSite(pages: Page[]): SiteCheckReport {
  const bookingLinks: BookingLink[] = [];
  const phoneLinks: Evidence[] = [];
  const contactFormPages: string[] = [];
  const platforms = new Set<string>();
  const platformEvidence: Evidence[] = [];
  const pagesChecked: string[] = [];

  for (const page of pages) {
    if (!page || typeof page.html !== "string") continue;
    pagesChecked.push(page.url);
    const html = page.html;

    /* Anchors: the main source of truth for what a visitor can click. */
    for (const m of html.matchAll(ANCHOR)) {
      const tag = m[1] ?? "";
      const href = attr(tag, HREF);
      if (!href) continue;
      const text = textOf(m[2] ?? "");

      if (/^tel:/i.test(href)) {
        phoneLinks.push({ page: page.url, quote: clip(text || href) });
        continue;
      }

      const platform = platformOf(href);
      if (platform) {
        platforms.add(platform);
        platformEvidence.push({ page: page.url, quote: clip(href) });
        bookingLinks.push({ page: page.url, href, text, via: "platform", platform });
        continue;
      }
      if (BOOKING_PATHS.test(href)) {
        bookingLinks.push({ page: page.url, href, text, via: "path" });
        continue;
      }
      if (text && BOOKING_TEXT.test(text)) {
        bookingLinks.push({ page: page.url, href, text, via: "text" });
      }
    }

    /* Embedded booking widgets. */
    for (const m of html.matchAll(IFRAME)) {
      const src = attr(m[1] ?? "", SRC);
      if (!src) continue;
      const platform = platformOf(src);
      if (platform) {
        platforms.add(platform);
        platformEvidence.push({ page: page.url, quote: clip(src) });
        bookingLinks.push({
          page: page.url,
          href: src,
          text: "(embedded widget)",
          via: "platform",
          platform,
        });
      }
    }

    /* A platform referenced anywhere else in the markup still counts. */
    const bare = platformOf(html);
    if (bare && !platforms.has(bare)) {
      platforms.add(bare);
      platformEvidence.push({ page: page.url, quote: bare + " referenced in page markup" });
    }

    if (FORM.test(html)) contactFormPages.push(page.url);
    FORM.lastIndex = 0;
  }

  /*
   * Navigation repeats on every page, so the same booking link shows up once
   * per page read -- one live site produced 65 hits for what a visitor sees as
   * a handful of buttons. The verdict does not care, but the agent reading the
   * evidence does, so collapse to one entry per page and target.
   */
  const dedupe = <T>(items: T[], key: (item: T) => string): T[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const k = key(item);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  const uniqueBooking = dedupe(bookingLinks, (l) => `${l.page}|${l.href}`);
  const uniquePhones = dedupe(phoneLinks, (p) => `${p.page}|${p.quote}`);
  bookingLinks.length = 0;
  bookingLinks.push(...uniqueBooking);
  phoneLinks.length = 0;
  phoneLinks.push(...uniquePhones);

  /* ---- findings, each one pointing at evidence ---- */
  const findings: SiteFinding[] = [];

  if (platforms.size > 0) {
    findings.push({
      id: "booking-platform",
      label: "Online booking platform",
      detail:
        `Runs ${[...platforms].join(", ")}, which takes appointments at any hour. ` +
        "An after-hours booking gap cannot be claimed for this business.",
      evidence: platformEvidence.slice(0, 4),
    });
  }

  const nonPlatform = bookingLinks.filter((l) => l.via !== "platform");
  if (nonPlatform.length > 0) {
    findings.push({
      id: "booking-link",
      label: "Booking link on the site",
      detail: `${nonPlatform.length} link${nonPlatform.length === 1 ? "" : "s"} offering to book or schedule.`,
      evidence: nonPlatform
        .slice(0, 4)
        .map((l) => ({ page: l.page, quote: clip(`${l.text || "(no text)"} -> ${l.href}`) })),
    });
  }

  if (phoneLinks.length > 0) {
    findings.push({
      id: "phone-path",
      label: "Phone number offered",
      detail: `${phoneLinks.length} tel: link${phoneLinks.length === 1 ? "" : "s"} on the pages checked.`,
      evidence: phoneLinks.slice(0, 3),
    });
  }

  if (contactFormPages.length > 0) {
    findings.push({
      id: "contact-form",
      label: "Form on the page",
      detail:
        "A form is present. A form is not booking: it is a request someone has to answer, " +
        "which is a fair thing to describe as long as it is described as a form.",
      evidence: contactFormPages.slice(0, 3).map((p) => ({ page: p, quote: "<form> element" })),
    });
  }

  /* ---- verdict ---- */
  let verdict: SiteVerdict;
  let skipReason = "";

  if (pagesChecked.length === 0) {
    verdict = "unclear";
    skipReason = "No page could be read, so nothing about this site has been verified.";
  } else if (platforms.size > 0 || bookingLinks.length > 0) {
    verdict = "online_booking_found";
    skipReason = platforms.size
      ? `Online booking via ${[...platforms].join(", ")}. The after-hours premise is false for this lead.`
      : `Booking link present (${clip(bookingLinks[0].href, 80)}). The after-hours premise is not supported.`;
  } else if (phoneLinks.length > 0 || contactFormPages.length > 0) {
    verdict = "phone_only";
  } else {
    verdict = "unclear";
    skipReason =
      "No booking link, no phone link and no form was found, so there is no verified friction to write about.";
  }

  return {
    verdict,
    canClaimPhoneOnly: verdict === "phone_only",
    skipReason,
    platforms: [...platforms],
    bookingLinks,
    phoneLinks,
    contactFormPages,
    findings,
    pagesChecked,
  };
}

/* -------------------------------------------------------------------------- */
/* Which pages to look at                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Candidate pages a visitor trying to book would land on, in the order worth
 * trying. The homepage comes first because the global header is where a "Book
 * Now" button usually lives, and that single link is what the old pipeline
 * kept missing.
 */
export function candidatePaths(): string[] {
  return ["/", "/book/", "/booking/", "/schedule/", "/appointments/", "/contact/", "/contact-us/"];
}

/** Resolve a candidate against the lead's site, dropping anything off-origin. */
export function resolveCandidates(siteUrl: string, paths = candidatePaths()): string[] {
  let origin: URL;
  try {
    /*
     * A bare domain is assumed https, but a seed that already names a scheme
     * must name a web one. Blindly prefixing "https://" turned
     * "file:///etc/passwd" into a host called "file", which failed only because
     * DNS said so -- near enough to working to be worth refusing outright.
     */
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(siteUrl);
    if (hasScheme && !/^https?:/i.test(siteUrl)) return [];
    origin = new URL(hasScheme ? siteUrl : `https://${siteUrl}`);
  } catch {
    return [];
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of [origin.pathname, ...paths]) {
    try {
      const url = new URL(path, origin.origin);
      if (url.origin !== origin.origin) continue;
      const key = url.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    } catch {
      /* skip a path that will not resolve */
    }
  }
  return out;
}
