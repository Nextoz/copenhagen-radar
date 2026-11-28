// GET /api/flights: live aircraft within 60 km of Copenhagen (adsb.lol, ODbL).
// adsb.lol sends no CORS header, so the browser calls this same-origin endpoint instead.
export async function onRequest() {
  try {
    const r = await fetch("https://api.adsb.lol/v2/lat/55.68/lon/12.57/dist/60", {
      headers: { "User-Agent": "copenhagen-radar" },
      cf: { cacheTtl: 15, cacheEverything: true },
    });
    if (!r.ok) throw new Error(`adsb.lol HTTP ${r.status}`);
    const d = await r.json();
    const aircraft = (d.ac || [])
      .filter((a) => typeof a.lat === "number" && typeof a.lon === "number")
      .map((a) => ({
        hex: a.hex, flight: (a.flight || "").trim() || null, reg: a.r || null, type: a.t || null,
        alt: a.alt_baro ?? null, gs: a.gs ?? null, track: a.track ?? a.true_heading ?? null,
        lat: +a.lat.toFixed(4), lon: +a.lon.toFixed(4), mil: Boolean(a.dbFlags & 1),
      }));
    return json({ source: "adsb.lol (ODbL)", fetched: new Date().toISOString(), live: true, count: aircraft.length, aircraft }, 15);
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
