// GET /api/energy: DK2 CO2 intensity (now + forecast) and day-ahead spot prices.
// Energi Data Service sends no CORS header, so the browser calls this endpoint instead.
const F = encodeURIComponent('{"PriceArea":["DK2"]}');
const EDS = "https://api.energidataservice.dk/dataset/";

export async function onRequest() {
  try {
    const start = new Date().toISOString().slice(0, 13) + ":00";
    const get = async (q) => {
      const r = await fetch(EDS + q, { cf: { cacheTtl: 120, cacheEverything: true } });
      if (!r.ok) throw new Error(`Energi Data Service HTTP ${r.status}`);
      return r.json();
    };
    const [co2, prices, prog] = await Promise.all([
      get(`CO2Emis?limit=1&filter=${F}&sort=Minutes5UTC%20DESC`),
      get(`DayAheadPrices?start=${start}&limit=200&filter=${F}&sort=TimeUTC%20ASC&timezone=UTC`),
      get(`CO2EmisProg?start=${start}&limit=400&filter=${F}&sort=Minutes5UTC%20ASC&timezone=UTC`),
    ]);
    return json({
      source: "Energi Data Service", fetched: new Date().toISOString(), live: true, count: prog.records.length,
      co2: co2.records[0],
      prices: prices.records.map((r) => ({ TimeUTC: r.TimeUTC, DayAheadPriceDKK: r.DayAheadPriceDKK })),
      co2prog: prog.records.map((r) => ({ Minutes5UTC: r.Minutes5UTC, CO2Emission: r.CO2Emission })),
    }, 120);
  } catch (e) {
    return json({ error: String(e.message || e) }, 0, 502);
  }
}

function json(body, maxAge, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${maxAge}` },
  });
}
