// Fetches the two feeds that do not allow browser (CORS) calls and writes
// small JSON snapshots next to the site. Run by the GitHub Action every ~10 min.
// Node 18+; no dependencies.
import { writeFile, mkdir } from "node:fs/promises";

const OUT = new URL("../data/", import.meta.url);
const BBOX = { s: 55.55, w: 12.35, n: 55.80, e: 12.75 }; // Greater Copenhagen

async function getJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "copenhagen-radar-demo" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function flights() {
  const d = await getJson("https://api.adsb.lol/v2/lat/55.68/lon/12.57/dist/60");
  const aircraft = (d.ac || [])
    .filter((a) => typeof a.lat === "number" && typeof a.lon === "number")
    .map((a) => ({
      hex: a.hex,
      flight: (a.flight || "").trim() || null,
      reg: a.r || null,
      type: a.t || null,
      desc: a.desc || null,
      alt: a.alt_baro ?? null, // feet, or "ground"
      gs: a.gs ?? null, // knots
      track: a.track ?? a.true_heading ?? null,
      lat: +a.lat.toFixed(4),
      lon: +a.lon.toFixed(4),
      mil: Boolean(a.dbFlags & 1),
    }));
  return { source: "adsb.lol (ODbL)", fetched: new Date().toISOString(), count: aircraft.length, aircraft };
}

async function bikes() {
  const base = "https://stables.donkey.bike/api/public/gbfs/2/donkey_copenhagen/en/";
  const [info, status] = await Promise.all([
    getJson(base + "station_information.json"),
    getJson(base + "station_status.json"),
  ]);
  const byId = new Map(status.data.stations.map((s) => [s.station_id, s]));
  const stations = info.data.stations
    .filter((s) => s.lat > BBOX.s && s.lat < BBOX.n && s.lon > BBOX.w && s.lon < BBOX.e)
    .map((s) => {
      const st = byId.get(s.station_id) || {};
      return {
        id: s.station_id,
        name: s.name,
        lat: +s.lat.toFixed(5),
        lon: +s.lon.toFixed(5),
        bikes: st.num_bikes_available ?? 0,
      };
    })
    .filter((s) => s.bikes > 0);
  return { source: "Donkey Republic GBFS", fetched: new Date().toISOString(), count: stations.length, stations };
}

async function energy() {
  const f = encodeURIComponent('{"PriceArea":["DK2"]}');
  const start = new Date().toISOString().slice(0, 13) + ":00";
  const eds = (q) => getJson(`https://api.energidataservice.dk/dataset/${q}`);
  const [co2, prices, prog] = await Promise.all([
    eds(`CO2Emis?limit=1&filter=${f}&sort=Minutes5UTC%20DESC`),
    eds(`DayAheadPrices?start=${start}&limit=200&filter=${f}&sort=TimeUTC%20ASC&timezone=UTC`),
    eds(`CO2EmisProg?start=${start}&limit=400&filter=${f}&sort=Minutes5UTC%20ASC&timezone=UTC`),
  ]);
  return {
    source: "Energi Data Service", fetched: new Date().toISOString(), count: prog.records.length,
    co2: co2.records[0],
    prices: prices.records.map((r) => ({ TimeUTC: r.TimeUTC, DayAheadPriceDKK: r.DayAheadPriceDKK })),
    co2prog: prog.records.map((r) => ({ Minutes5UTC: r.Minutes5UTC, CO2Emission: r.CO2Emission })),
  };
}

// Fallback copy of the forecast, used only if a visitor's own Open-Meteo call fails.
async function weather() {
  const d = await getJson("https://api.open-meteo.com/v1/forecast?latitude=55.683&longitude=12.568&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&hourly=temperature_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code&minutely_15=precipitation&daily=sunrise,sunset&forecast_days=2&past_hours=3&timeformat=unixtime&wind_speed_unit=ms&timezone=GMT");
  return { ...d, source: "Open-Meteo", fetched: new Date().toISOString(), count: d.hourly.time.length };
}

async function marine() {
  const d = await getJson("https://marine-api.open-meteo.com/v1/marine?latitude=55.70&longitude=12.66&current=wave_height,sea_surface_temperature&timeformat=unixtime&timezone=GMT");
  return { ...d, source: "Open-Meteo Marine", fetched: new Date().toISOString(), count: 1 };
}

// Same 6x6 grid as app.js (AIR_GRID).
async function air() {
  const B = { s: 55.58, w: 12.42, n: 55.76, e: 12.70 }, pts = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) pts.push([B.w + (j + 0.5) * (B.e - B.w) / 6, B.s + (i + 0.5) * (B.n - B.s) / 6]);
  const lat = pts.map((p) => p[1].toFixed(3)).join(","), lon = pts.map((p) => p[0].toFixed(3)).join(",");
  const points = await getJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&hourly=european_aqi,pm2_5,nitrogen_dioxide&forecast_days=2&past_days=1&timeformat=unixtime&timezone=GMT`);
  return { source: "Open-Meteo Air Quality", fetched: new Date().toISOString(), count: points.length, points };
}

await mkdir(OUT, { recursive: true });
let failed = 0;
const jobs = [["flights", flights], ["bikes", bikes], ["energy", energy], ["weather", weather], ["marine", marine], ["air", air]];
for (const [name, fn] of jobs) {
  try {
    const data = await fn();
    await writeFile(new URL(`${name}.json`, OUT), JSON.stringify(data));
    console.log(`${name}: ${data.count}`);
  } catch (e) {
    failed++;
    console.error(`${name} failed: ${e.message}`);
  }
}
process.exit(failed === jobs.length ? 1 : 0);
