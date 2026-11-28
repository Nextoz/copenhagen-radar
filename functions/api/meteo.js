// GET /api/meteo?kind=weather|air|marine: cached Open-Meteo copy, used only when a
// visitor's own Open-Meteo call is rate-limited. Fixed upstream URLs, so this is not an open proxy.
const GRID = (() => {
  const B = { s: 55.58, w: 12.42, n: 55.76, e: 12.70 }, pts = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) pts.push([B.w + (j + 0.5) * (B.e - B.w) / 6, B.s + (i + 0.5) * (B.n - B.s) / 6]);
  return pts;
})();
const URLS = {
  weather: "https://api.open-meteo.com/v1/forecast?latitude=55.683&longitude=12.568&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&hourly=temperature_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code,cloud_cover&minutely_15=precipitation&daily=sunrise,sunset&forecast_days=2&past_hours=3&timeformat=unixtime&wind_speed_unit=ms&timezone=GMT",
  air: `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${GRID.map((p) => p[1].toFixed(3)).join(",")}&longitude=${GRID.map((p) => p[0].toFixed(3)).join(",")}&hourly=european_aqi,pm2_5,nitrogen_dioxide&forecast_days=2&past_days=1&timeformat=unixtime&timezone=GMT`,
  marine: "https://marine-api.open-meteo.com/v1/marine?latitude=55.70&longitude=12.66&current=wave_height,sea_surface_temperature&timeformat=unixtime&timezone=GMT",
};

export async function onRequest({ request }) {
  const kind = new URL(request.url).searchParams.get("kind");
  if (!URLS[kind]) return json({ error: "kind must be weather, air or marine" }, 0, 400);
  try {
    const r = await fetch(URLS[kind], { cf: { cacheTtl: 900, cacheEverything: true } });
    if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
    const d = await r.json();
    const body = kind === "air" ? { points: d } : d;
    return json({ ...body, source: "Open-Meteo", fetched: new Date().toISOString() }, 600);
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
