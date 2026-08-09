/**
 * viator-proxy.js
 * A minimal Express proxy that sits between your Shopify theme and the
 * Viator Partner API. Keeps your API key server-side only.
 *
 * Deploy this anywhere that runs Node (Render, Railway, Fly.io, a small VPS).
 * Do NOT deploy this as Shopify theme code — it must run on its own server.
 */

const express = require("express");
const cors = require("cors");

const app = express();
app.use(express.json());

// ---- Config (set these as real environment variables in your host) ----
const VIATOR_API_KEY = process.env.VIATOR_API_KEY;
const VIATOR_API_BASE =
  process.env.VIATOR_API_BASE || "https://api.sandbox.viator.com/partner"; // switch to
  // https://api.viator.com/partner for production
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://your-store.myshopify.com";

app.use(cors({ origin: ALLOWED_ORIGIN }));

if (!VIATOR_API_KEY) {
  console.warn("WARNING: VIATOR_API_KEY is not set. Requests will fail.");
}

// Shared headers Viator requires on every call.
// NOTE: the version is part of BOTH the Accept header (GET/POST) and the
// Content-Type header (POST/PUT with a body) — confirmed against the
// official openapi.json, which declares request bodies under the media type
// "application/json;version=2.0", not plain "application/json".
function viatorHeaders({ withBody = false } = {}) {
  const headers = {
    "Accept": "application/json;version=2.0",
    "Accept-Language": "en-US",
    "exp-api-key": VIATOR_API_KEY,
  };
  if (withBody) headers["Content-Type"] = "application/json;version=2.0";
  return headers;
}

/**
 * GET /api/destinations
 * Returns Viator's destination list (used to populate the search bar /
 * "Popular Destinations" grid). Cache this response yourself — Viator
 * asks partners to cache reference data rather than call it on every load.
 */
app.get("/api/destinations", async (req, res) => {
  try {
    const r = await fetch(`${VIATOR_API_BASE}/destinations`, {
      headers: viatorHeaders(),
    });
    const data = await r.json();
    // Response shape (DestinationsResponse): { destinations: DestinationDetails[], totalCount }
    // NOTE: DestinationDetails has NO image field — only destinationId, name,
    // type, parentDestinationId, lookupId, destinationUrl (a link to the
    // destination's Viator listing page, not a photo), defaultCurrencyCode,
    // timeZone, iataCodes, center, etc. You'll need your own image source
    // (a curated local mapping, or a stock-photo API) for destination cards.
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch destinations" });
  }
});

/**
 * POST /api/products/search
 * Body: { destId: number, count?: number, tags?: number[] }
 * Returns a list of tour/experience products for a destination —
 * powers the "Popular Experiences" grid and Siem Reap listing page.
 *
 * Matches ProductSearchRequest from openapi.json:
 *   { filtering: { destination, tags? }, pagination: { start, count }, currency }
 * `filtering` and `currency` are both required. `pagination.count` maxes out
 * at 50 per Viator's spec.
 */
app.post("/api/products/search", async (req, res) => {
  try {
    const { destId, count = 12, tags } = req.body;
    const r = await fetch(`${VIATOR_API_BASE}/products/search`, {
      method: "POST",
      headers: viatorHeaders({ withBody: true }),
      body: JSON.stringify({
        filtering: {
          destination: String(destId),
          ...(tags ? { tags } : {}),
        },
        pagination: { start: 1, count: Math.min(count, 50) },
        currency: "USD",
      }),
    });
    const data = await r.json();
    res.json(data); // { products: ProductSummary[], totalCount }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to search products" });
  }
});

/**
 * GET /api/products/:code
 * Full product content (ActiveProduct) for the tour detail page —
 * description, itinerary, inclusions/exclusions, images, pricingInfo
 * (age bands), reviews summary. NOTE: this response does NOT include a
 * ready-to-display price — pricingInfo only lists age-band rules. Get an
 * actual "from" price from /api/products/:code/schedule (below) or from
 * /api/availability/check once a date is picked.
 */
app.get("/api/products/:code", async (req, res) => {
  try {
    const r = await fetch(`${VIATOR_API_BASE}/products/${req.params.code}`, {
      headers: viatorHeaders(),
    });
    const data = await r.json();
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch product" });
  }
});

/**
 * GET /api/products/:code/schedule
 * Wraps /availability/schedules/{product-code}. Use this to get a display
 * "from" price (response.summary.fromPrice) and to know which seasons/days
 * of week/start times a product option runs on. This is NOT a flat
 * date -> available/unavailable list — see the response shape note below.
 *
 * Response shape (ProductAvailabilitySchedule):
 *   { productCode, currency, summary: { fromPrice }, bookableItems: [
 *       { productOptionCode, seasons: [ { startDate, endDate, pricingRecords: [
 *           { daysOfWeek: [...], timedEntries: [ { startTime, unavailableDates: [{date, reason}] } ],
 *             pricingDetails: [ { ageBand, pricingPackageType, price: {...} } ] }
 *       ] } ] }
 *   ] }
 * i.e. it tells you the days-of-week/times a product *normally* runs, plus a
 * list of specific dates that are SOLD OUT for each time slot — not a simple
 * per-date flag. Good for building a calendar; NOT authoritative for "can I
 * book this exact date right now" — always confirm with /availability/check
 * immediately before placing a hold (Viator's own recommendation).
 */
app.get("/api/products/:code/schedule", async (req, res) => {
  try {
    const r = await fetch(
      `${VIATOR_API_BASE}/availability/schedules/${req.params.code}`,
      { headers: viatorHeaders() }
    );
    const data = await r.json();
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch availability schedule" });
  }
});

/**
 * POST /api/availability/check
 * Body: { productCode, productOptionCode?, startTime?, travelDate, paxMix: [{ageBand, numberOfTravelers}] }
 * The real-time check for one exact date/time/pax combination — this is
 * what Viator says to call right before showing "Reserve" as bookable, and
 * again right before requesting a hold. Returns per-bookableItem
 * available/unavailableReason plus a priced total (totalPrice.price).
 */
app.post("/api/availability/check", async (req, res) => {
  try {
    const { productCode, productOptionCode, startTime, travelDate, paxMix, currency = "USD" } = req.body;
    const r = await fetch(`${VIATOR_API_BASE}/availability/check`, {
      method: "POST",
      headers: viatorHeaders({ withBody: true }),
      body: JSON.stringify({
        productCode,
        ...(productOptionCode ? { productOptionCode } : {}),
        ...(startTime ? { startTime } : {}),
        travelDate,
        currency,
        paxMix,
      }),
    });
    const data = await r.json();
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to check availability" });
  }
});

/**
 * POST /api/bookings/cart/hold
 * Body: { partnerCartRef, currency, items: [{ partnerBookingRef, productCode,
 *          productOptionCode?, startTime?, travelDate, paxMix }] }
 * Places a temporary pricing/availability hold. Uses /bookings/cart/hold
 * (not /bookings/hold) because cart/hold is available to "Full Access +
 * Booking" affiliates as well as merchants — the single-item /bookings/hold
 * endpoint is merchant-only. Until your account has at least Full Access +
 * Booking, skip this and send the customer to Viator's product page instead
 * (the affiliate flow) — see product.productUrl.
 */
app.post("/api/bookings/cart/hold", async (req, res) => {
  try {
    const r = await fetch(`${VIATOR_API_BASE}/bookings/cart/hold`, {
      method: "POST",
      headers: viatorHeaders({ withBody: true }),
      body: JSON.stringify(req.body),
    });
    const data = await r.json();
    res.json(data); // { cartRef, items, totalHeldPrice, ... }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to hold booking" });
  }
});

/**
 * POST /api/bookings/cart/book
 * Body: { cartRef, bookerInfo: {firstName,lastName}, communication: {phone, email?},
 *          items: [{ bookingRef, languageGuide?, bookingQuestionAnswers? }], paymentToken? }
 * Confirms a held cart. `bookingQuestionAnswers` (traveler names, age bands,
 * pickup point, etc.) are REQUIRED per-product if that product declares them
 * in its `bookingQuestions` array from the product content response — this
 * minimal proxy passes through whatever the theme collects; a production
 * checkout needs a full booking-questions form built from that array. See:
 * https://docs.viator.com/partner-api/ section "Booking questions".
 */
app.post("/api/bookings/cart/book", async (req, res) => {
  try {
    const r = await fetch(`${VIATOR_API_BASE}/bookings/cart/book`, {
      method: "POST",
      headers: viatorHeaders({ withBody: true }),
      body: JSON.stringify(req.body),
    });
    const data = await r.json();
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to confirm booking" });
  }
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Viator proxy running on port ${PORT}`));
