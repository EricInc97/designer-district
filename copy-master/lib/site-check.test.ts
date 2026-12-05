import assert from "node:assert/strict";
import test from "node:test";
import { checkSite, resolveCandidates } from "./site-check.ts";

/* The real failure this module exists to prevent. A live send told this spa
   "the only way to book is calling the listed number" while the page carried
   three booking links, one a direct Zenoti service URL. */
const ELASE_WESTCHASE = `
<header>
  <a href="https://elase.zenoti.com/webstoreNew/giftcards?x=1">Buy a Gift Card</a>
  <a href="/book/">Book Now</a>
</header>
<main>
  <h2>Contact</h2>
  <a href="tel:(813)%20365-7113">(813) 587-2280</a>
  <a href="mailto:Westchase@elase.com">Westchase@elase.com</a>
  <a href="https://elase.zenoti.com/webstoreNew/services/0c510d80-1341">Book Now</a>
  <a href="/book/">Start with a free consult</a>
</main>`;

const PHONE_ONLY = `
<main>
  <h2>Contact Us</h2>
  <p>Call the office to schedule. Hours Mon-Fri 8:00 AM - 5:00 PM.</p>
  <a href="tel:+15045551234">(504) 555-1234</a>
  <form action="/contact" method="post"><input name="email"></form>
</main>`;

test("a Zenoti link vetoes the lead", () => {
  const r = checkSite([{ url: "https://elase.com/locations/westchase/", html: ELASE_WESTCHASE }]);
  assert.equal(r.verdict, "online_booking_found");
  assert.equal(r.canClaimPhoneOnly, false);
  assert.ok(r.platforms.includes("Zenoti"));
  assert.match(r.skipReason, /Zenoti/);
});

test("the booking links are reported with evidence, not just a boolean", () => {
  const r = checkSite([{ url: "https://elase.com/locations/westchase/", html: ELASE_WESTCHASE }]);
  const platform = r.bookingLinks.filter((l) => l.via === "platform");
  assert.ok(platform.length >= 1, "the Zenoti service URL should be a platform hit");
  const finding = r.findings.find((f) => f.id === "booking-platform")!;
  assert.ok(finding.evidence.length > 0);
  assert.equal(finding.evidence[0].page, "https://elase.com/locations/westchase/");
});

test("a phone number on the same page does not rescue the claim", () => {
  const r = checkSite([{ url: "https://elase.com/locations/westchase/", html: ELASE_WESTCHASE }]);
  assert.ok(r.phoneLinks.length > 0, "the tel: link is still recorded");
  assert.equal(r.canClaimPhoneOnly, false, "but booking exists, so the pitch is dead");
});

test("genuine phone-only passes and may be claimed", () => {
  const r = checkSite([{ url: "https://example.com/contact/", html: PHONE_ONLY }]);
  assert.equal(r.verdict, "phone_only");
  assert.equal(r.canClaimPhoneOnly, true);
  assert.equal(r.skipReason, "");
  assert.ok(r.platforms.length === 0);
});

test("a form is reported as a form, not as booking", () => {
  const r = checkSite([{ url: "https://example.com/contact/", html: PHONE_ONLY }]);
  assert.deepEqual(r.contactFormPages, ["https://example.com/contact/"]);
  assert.equal(r.bookingLinks.length, 0);
});

test("an embedded widget counts even with no anchor", () => {
  const r = checkSite([
    {
      url: "https://spa.example/book",
      html: `<iframe src="https://www.vagaro.com/embed/spa"></iframe><a href="tel:+1555">call</a>`,
    },
  ]);
  assert.equal(r.verdict, "online_booking_found");
  assert.ok(r.platforms.includes("Vagaro"));
});

test("a header Book Now on the homepage is enough, which is what was missed", () => {
  const r = checkSite([
    { url: "https://spa.example/", html: `<a href="/schedule/">Schedule an appointment</a>` },
  ]);
  assert.equal(r.verdict, "online_booking_found");
  assert.equal(r.canClaimPhoneOnly, false);
});

test("wording alone is enough when the path is opaque", () => {
  const r = checkSite([
    { url: "https://spa.example/", html: `<a href="/x7f2">Book an appointment</a>` },
  ]);
  assert.equal(r.verdict, "online_booking_found");
  assert.equal(r.bookingLinks[0].via, "text");
});

test("a blog post about booking is not a booking link", () => {
  const r = checkSite([
    {
      url: "https://spa.example/contact/",
      html: `<a href="/blog/how-to-prepare">How to prepare for your visit</a>
             <a href="tel:+15551234567">call us</a>`,
    },
  ]);
  assert.equal(r.verdict, "phone_only");
  assert.equal(r.bookingLinks.length, 0);
});

test("nothing readable means unclear, never a guess", () => {
  const empty = checkSite([]);
  assert.equal(empty.verdict, "unclear");
  assert.equal(empty.canClaimPhoneOnly, false);
  assert.match(empty.skipReason, /nothing about this site has been verified/);

  const bare = checkSite([{ url: "https://spa.example/", html: "<p>Welcome</p>" }]);
  assert.equal(bare.verdict, "unclear");
  assert.equal(bare.canClaimPhoneOnly, false);
});

test("evidence is always attributed to the page it came from", () => {
  const r = checkSite([
    { url: "https://spa.example/", html: `<p>nothing here</p>` },
    { url: "https://spa.example/book/", html: `<a href="https://booksy.com/x">Book</a>` },
  ]);
  const f = r.findings.find((x) => x.id === "booking-platform")!;
  assert.equal(f.evidence[0].page, "https://spa.example/book/");
  assert.deepEqual(r.pagesChecked, ["https://spa.example/", "https://spa.example/book/"]);
});

test("candidate pages stay on the lead's own origin", () => {
  const urls = resolveCandidates("https://spa.example/locations/west/");
  assert.ok(urls.every((u) => u.startsWith("https://spa.example/")));
  assert.ok(urls.includes("https://spa.example/locations/west/"), "the given page is checked");
  assert.ok(urls.includes("https://spa.example/book/"));
  assert.equal(new Set(urls).size, urls.length, "no duplicates");
});

test("a bare domain still resolves", () => {
  const urls = resolveCandidates("spa.example");
  assert.ok(urls.includes("https://spa.example/book/"));
});

test("junk input yields no candidates rather than throwing", () => {
  assert.deepEqual(resolveCandidates("not a url at all %%%"), []);
});

test("a non-web scheme is refused, not coerced into a hostname", () => {
  // Prefixing https:// turned this into a host called "file", which only
  // failed because DNS said so. It must be rejected before any fetch.
  assert.deepEqual(resolveCandidates("file:///etc/passwd"), []);
  assert.deepEqual(resolveCandidates("ftp://example.com/x"), []);
  assert.deepEqual(resolveCandidates("javascript:alert(1)"), []);
  assert.deepEqual(resolveCandidates("data:text/html,<p>x"), []);
});

test("http and https seeds are both accepted", () => {
  assert.ok(resolveCandidates("http://spa.example/").length > 0);
  assert.ok(resolveCandidates("https://spa.example/").length > 0);
});

test("repeat calls on the same html agree", () => {
  const page = [{ url: "https://e.com/", html: ELASE_WESTCHASE }];
  const a = checkSite(page);
  const b = checkSite(page);
  assert.equal(a.verdict, b.verdict);
  assert.equal(a.bookingLinks.length, b.bookingLinks.length);
});
