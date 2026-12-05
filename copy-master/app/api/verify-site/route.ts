import { NextResponse } from "next/server";
import { checkSite, resolveCandidates, type Page } from "@/lib/site-check";

/**
 * Site verification for the outreach flow.
 *
 * Fetches the pages a visitor trying to book would actually land on and reports
 * only what the markup proves. The flow should treat `can_claim_phone_only` as
 * a gate: when it is false there is no verified friction, and the lead is
 * skipped rather than written about.
 *
 * This endpoint fetches a URL supplied by the caller, so it refuses anything
 * that is not a public http(s) host.
 */

const MAX_PAGES = 5;
const PER_PAGE_TIMEOUT_MS = 6_000;
const MAX_BYTES = 600_000;

/* A neutral client name. The caller's identity is never sent to the site. */
const USER_AGENT =
  "Mozilla/5.0 (compatible; SiteCheck/1.0; +https://example.invalid/bot)";

function unauthorized(request: Request): boolean {
  const expected = process.env.COPY_MASTER_API_KEY;
  // Unset means open, which is fine locally. Set it in production.
  if (!expected) return false;

  const header = request.headers.get("authorization") ?? "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  return token !== expected;
}

/**
 * Refuse hosts that are not publicly routable. The lead list is the user's own,
 * but this endpoint still takes a URL over the wire, and a server that will
 * fetch any address on request is a liability.
 */
function blockedHost(url: URL): string | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `only http and https are fetched, not ${url.protocol}`;
  }
  const host = url.hostname.toLowerCase();

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal"
  ) {
    return `refusing a non-public host (${host})`;
  }

  /* Literal IPv4 in a private or reserved range. */
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    const priv =
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254) ||
      a >= 224;
    if (priv) return `refusing a private address (${host})`;
  }
  if (host.includes(":") || host.startsWith("[")) {
    return "refusing a literal IPv6 address";
  }
  return null;
}

/** Fetch one page, capped in time and size. Failures are reported, not thrown. */
async function fetchPage(
  url: string,
): Promise<{ page?: Page; error?: { url: string; reason: string } }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { error: { url, reason: "not a valid URL" } };
  }
  const blocked = blockedHost(parsed);
  if (blocked) return { error: { url, reason: blocked } };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PER_PAGE_TIMEOUT_MS);
  try {
    const response = await fetch(parsed.toString(), {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml",
      },
    });

    if (!response.ok) {
      return { error: { url, reason: `HTTP ${response.status}` } };
    }
    const type = response.headers.get("content-type") ?? "";
    if (type && !/text\/html|application\/xhtml/i.test(type)) {
      return { error: { url, reason: `not HTML (${type.split(";")[0]})` } };
    }

    const body = await response.text();
    return {
      page: {
        // Report the URL actually served, so evidence cites the real page.
        url: response.url || parsed.toString(),
        html: body.slice(0, MAX_BYTES),
      },
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? `timed out after ${PER_PAGE_TIMEOUT_MS}ms`
        : error instanceof Error
          ? error.message
          : "fetch failed";
    return { error: { url, reason } };
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request: Request) {
  if (unauthorized(request)) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ ok: false, reason: "body must be JSON" }, { status: 400 });
  }

  const input = (payload ?? {}) as Record<string, unknown>;
  const website = typeof input.website === "string" ? input.website.trim() : "";
  const page = typeof input.page === "string" ? input.page.trim() : "";

  if (!website) {
    return NextResponse.json(
      { ok: false, reason: "website is required" },
      { status: 400 },
    );
  }

  /* The cited page first when one is given, then the usual booking suspects. */
  const seed = page && /^https?:\/\//i.test(page) ? page : website;
  const candidates = resolveCandidates(seed).slice(0, MAX_PAGES);

  if (candidates.length === 0) {
    return NextResponse.json(
      { ok: false, reason: `could not resolve any page from "${website}"` },
      { status: 400 },
    );
  }

  const results = await Promise.all(candidates.map(fetchPage));
  const pages = results.flatMap((r) => (r.page ? [r.page] : []));
  const errors = results.flatMap((r) => (r.error ? [r.error] : []));

  const report = checkSite(pages);

  return NextResponse.json({
    ok: true,
    website,
    verdict: report.verdict,
    /* The gate. False means there is no verified friction to write about. */
    can_claim_phone_only: report.canClaimPhoneOnly,
    skip_reason: report.skipReason,
    booking_platforms: report.platforms,
    booking_links: report.bookingLinks.slice(0, 10),
    phone_links: report.phoneLinks.slice(0, 5),
    contact_form_pages: report.contactFormPages,
    findings: report.findings,
    pages_checked: report.pagesChecked,
    pages_failed: errors,
  });
}
