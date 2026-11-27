/* Copenhagen Radar: a live map of the city.
 * Every source below is public and keyless. Browser-callable sources are
 * fetched live; flights and bikes come from snapshots written by a GitHub
 * Action (data/*.json) because those APIs do not send CORS headers.
 * Code does the joins and arithmetic; nothing is invented. */
"use strict";

const CPH = [12.568, 55.683];
const TZ = "Europe/Copenhagen";
const BBOX = { s: 55.58, w: 12.42, n: 55.76, e: 12.70 };
const STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
const KK = "https://wfs-kbhkort.kk.dk/k101/ows?service=WFS&version=1.0.0&request=GetFeature&outputFormat=json&SRSNAME=EPSG:4326";
const DMI = "https://opendataapi.dmi.dk/v2";

// Fictional plans for the demo: the owner's real calendar never goes on a public map.
const DEMO_PLANS = [
  { name: "Harbour swim", place: "Islands Brygge Havnebad", lat: 55.6633, lon: 12.5767, hour: 16, icon: "🏊" },
  { name: "Coffee with Sara", place: "Torvehallerne", lat: 55.6837, lon: 12.5698, hour: 15, icon: "☕" },
  { name: "Evening run", place: "Fælledparken", lat: 55.7006, lon: 12.5722, hour: 18, icon: "🏃" },
];

/* ---------- small helpers ---------- */
const $ = (id) => document.getElementById(id);
const fmtTime = (d) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ }).format(d);
const fmtDay = (d) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: TZ }).format(d);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ago = (d) => { const m = Math.round((Date.now() - d) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const toRad = (x) => (x * Math.PI) / 180;
function distKm(a, b) {
  const R = 6371, dLat = toRad(b[1] - a[1]), dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function lineDistKm(pt, coords) { return Math.min(...coords.map((c) => distKm(pt, c))); }
function centroid(geom) {
  if (!geom) return null;
  const pts = [];
  const walk = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(walk));
  walk(geom.coordinates);
  if (!pts.length) return null;
  if (geom.type === "LineString" || geom.type === "MultiLineString") return pts[Math.floor(pts.length / 2)];
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}
function flatCoords(geom) { const pts = []; const walk = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(walk)); walk(geom.coordinates); return pts; }
const fc = (features) => ({ type: "FeatureCollection", features });
const pointF = (lon, lat, props) => ({ type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: props });

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/* ---------- source registry (shown in the connectors panel) ---------- */
const SOURCES = {};
function source(key, label, detail) { SOURCES[key] = { label, detail, status: "loading", note: "", at: null }; renderSources(); }
function ok(key, note, at = new Date()) { Object.assign(SOURCES[key], { status: "ok", note, at }); renderSources(); }
function fail(key, err) { Object.assign(SOURCES[key], { status: "err", note: String(err.message || err) }); renderSources(); console.warn(key, err); }
function renderSources() {
  const list = Object.values(SOURCES);
  const okN = list.filter((s) => s.status === "ok").length, errN = list.filter((s) => s.status === "err").length;
  $("sources-dots").innerHTML = `<i class="${errN ? "err" : okN === list.length ? "ok" : ""}"></i>${okN}/${list.length} live`;
  $("sources-list").innerHTML = list.map((s) => `
    <li><span class="st ${s.status}"></span>
      <span>${esc(s.label)}<small>${esc(s.detail)}${s.note ? " · " + esc(s.note) : ""}</small></span>
      <span class="t">${s.at ? fmtTime(s.at) : s.status === "loading" ? "…" : "–"}</span></li>`).join("");
}

/* ---------- state ---------- */
const S = {
  weather: null, // Open-Meteo forecast at the centre
  air: null, // grid of air-quality points
  radarFrames: [], radarHost: "",
  stations: [], waterTemps: [], marine: null,
  baths: [], events: [], notices: [], flights: null, bikes: null,
  co2: null, prices: [], co2prog: [], lightning: [],
  timeIndex: 0, steps: [],
};

/* ---------- map ---------- */
const map = new maplibregl.Map({
  container: "map", style: STYLE, center: CPH, zoom: 12.3, minZoom: 9, maxZoom: 18,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), "bottom-right");

const LAYERS = [
  { id: "happening", label: "Happening", color: "#f2b33d", on: true },
  { id: "rain", label: "Rain", color: "#5aa9ff", on: true },
  { id: "air", label: "Air", color: "#4fd1b5", on: false },
  { id: "water", label: "Water", color: "#1f6fd1", on: true },
  { id: "weather", label: "Stations", color: "#e8eef3", on: true },
  { id: "flights", label: "Flights", color: "#ff9f6b", on: true },
  { id: "bikes", label: "Bikes", color: "#7ee081", on: false },
  { id: "roadworks", label: "Roadworks", color: "#ff6b5a", on: false },
  { id: "chargers", label: "EV chargers", color: "#5aa9ff", on: false },
  { id: "toilets", label: "Toilets", color: "#b9c4cf", on: false },
  { id: "discover", label: "Discover", color: "#cdb8ff", on: false },
  { id: "plans", label: "Demo plans", color: "#f2b33d", on: true },
  { id: "lens", label: "◎ Lens", color: "#ffffff", on: false },
];
const layerOn = Object.fromEntries(LAYERS.map((l) => [l.id, l.on]));
const glLayers = {}; // layer id -> [maplibre layer ids]
const htmlMarkers = {}; // layer id -> [Marker]

function renderChips() {
  $("chips").innerHTML = LAYERS.map((l) => `<button class="chip" data-id="${l.id}" aria-pressed="${layerOn[l.id]}" style="--c:${l.color}"><span class="sw"></span>${l.label}</button>`).join("");
}
$("chips").addEventListener("click", (e) => {
  const b = e.target.closest(".chip"); if (!b) return;
  const id = b.dataset.id; layerOn[id] = !layerOn[id]; b.setAttribute("aria-pressed", layerOn[id]);
  applyVisibility(id);
  if (layerOn[id] && LAZY[id]) LAZY[id]();
});
function applyVisibility(id) {
  if (id === "lens") return toggleLens(layerOn.lens);
  (glLayers[id] || []).forEach((lid) => map.getLayer(lid) && map.setLayoutProperty(lid, "visibility", layerOn[id] ? "visible" : "none"));
  (htmlMarkers[id] || []).forEach((m) => (m.getElement().style.display = layerOn[id] ? "" : "none"));
}
function setGeo(srcId, data) { const s = map.getSource(srcId); if (s) s.setData(data); else map.addSource(srcId, { type: "geojson", data }); }
function addGL(group, layer, before) { if (!map.getLayer(layer.id)) map.addLayer({ ...layer, layout: { ...(layer.layout || {}), visibility: layerOn[group] ? "visible" : "none" } }, before); (glLayers[group] ||= []).includes(layer.id) || glLayers[group].push(layer.id); }
function clearMarkers(group) { (htmlMarkers[group] || []).forEach((m) => m.remove()); htmlMarkers[group] = []; }
function addMarker(group, lngLat, html, cls, popupHtml) {
  const el = document.createElement("div"); el.className = "pin " + cls; el.innerHTML = html;
  const m = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(lngLat);
  if (popupHtml) m.setPopup(new maplibregl.Popup({ offset: 14, maxWidth: "290px" }).setHTML(popupHtml));
  m.addTo(map); if (!layerOn[group]) el.style.display = "none";
  (htmlMarkers[group] ||= []).push(m); return m;
}
function popupOnClick(layerId, html) {
  map.on("click", layerId, (e) => { const f = e.features[0]; new maplibregl.Popup({ offset: 8, maxWidth: "290px" }).setLngLat(e.lngLat).setHTML(html(f.properties, f)).addTo(map); });
  map.on("mouseenter", layerId, () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", layerId, () => (map.getCanvas().style.cursor = ""));
}
const srcLine = (s) => `<div class="popup-src">${esc(s)}</div>`;

/* "For you": join any point against the fictional demo plans and the forecast. */
function forYou(lngLat, coords) {
  const near = DEMO_PLANS.map((p) => ({ p, d: coords ? lineDistKm([p.lon, p.lat], coords) : distKm(lngLat, [p.lon, p.lat]) }))
    .sort((a, b) => a.d - b.d)[0];
  if (!near || near.d > 0.8) return "";
  return `<div class="for-you">✦ ${Math.round(near.d * 1000)} m from your demo plan “${esc(near.p.name)}” at ${esc(near.p.place)} (${near.p.hour}:00).</div>`;
}

/* ---------- loaders ---------- */
async function loadWeather() {
  source("weather", "Forecast", "Open-Meteo (DMI HARMONIE + ECMWF)");
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${CPH[1]}&longitude=${CPH[0]}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&hourly=temperature_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code&minutely_15=precipitation&daily=sunrise,sunset&forecast_days=2&past_hours=3&timeformat=unixtime&wind_speed_unit=ms&timezone=GMT`;
    S.weather = await getJSON(u);
    ok("weather", `${S.weather.current.temperature_2m}°C now`);
  } catch (e) {
    try { // Open-Meteo rate-limits per IP; fall back to the Action's copy.
      S.weather = await getJSON(`data/weather.json?t=${Math.floor(Date.now() / 60000)}`);
      ok("weather", `snapshot ${ago(new Date(S.weather.fetched))} (live call: ${e.message})`, new Date(S.weather.fetched));
    } catch { fail("weather", e); }
  }
}

const AIR_GRID = (() => { const pts = []; for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) pts.push([BBOX.w + (j + 0.5) * (BBOX.e - BBOX.w) / 6, BBOX.s + (i + 0.5) * (BBOX.n - BBOX.s) / 6]); return pts; })();
async function loadAir() {
  source("air", "Air quality", "Open-Meteo / CAMS Europe, 36-point grid");
  try {
    const lat = AIR_GRID.map((p) => p[1].toFixed(3)).join(","), lon = AIR_GRID.map((p) => p[0].toFixed(3)).join(",");
    let d;
    try { d = await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&hourly=european_aqi,pm2_5,nitrogen_dioxide&forecast_days=2&past_days=1&timeformat=unixtime&timezone=GMT`); }
    catch { d = (await getJSON(`data/air.json?t=${Math.floor(Date.now() / 60000)}`)).points; } // rate-limited: use the Action's copy
    S.air = (Array.isArray(d) ? d : [d]).map((r, i) => ({ lon: AIR_GRID[i][0], lat: AIR_GRID[i][1], h: r.hourly }));
    drawAir();
    const now = airAt(Date.now() / 1000);
    ok("air", `AQI ${Math.min(...now.map((p) => p.aqi))}–${Math.max(...now.map((p) => p.aqi))}`);
  } catch (e) { fail("air", e); }
}
function airAt(t) {
  return S.air.map((p) => {
    let k = p.h.time.findIndex((x) => x > t) - 1; if (k < 0) k = 0;
    return { lon: p.lon, lat: p.lat, aqi: p.h.european_aqi[k] ?? 0, pm25: p.h.pm2_5[k], no2: p.h.nitrogen_dioxide[k] };
  });
}
function drawAir(t = currentT()) {
  if (!S.air) return;
  const data = fc(airAt(t).map((p) => pointF(p.lon, p.lat, p)));
  setGeo("air", data);
  const color = ["interpolate", ["linear"], ["get", "aqi"], 0, "#2bd4a4", 20, "#4fd1b5", 40, "#f2d33d", 60, "#f2913d", 80, "#ff5a5a", 100, "#b04ad6"];
  addGL("air", { id: "air-glow", type: "circle", source: "air", paint: { "circle-color": color, "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 9, 30, 12, 110, 14, 420], "circle-blur": 1, "circle-opacity": 0.42 } }, firstSymbol());
  if (lensReady) lensSetData("air", lensAir(t));
}

async function loadRadar() {
  source("radar", "Rain radar", "RainViewer composite, last 2 h");
  try {
    const d = await getJSON("https://api.rainviewer.com/public/weather-maps.json");
    S.radarHost = d.host; S.radarFrames = d.radar.past;
    S.radarFrames.forEach((f, i) => {
      const id = "radar-" + i;
      map.addSource(id, { type: "raster", tiles: [`${d.host}${f.path}/256/{z}/{x}/{y}/4/1_1.png`], tileSize: 256, maxzoom: 7, attribution: "Radar © RainViewer" });
      addGL("rain", { id, type: "raster", source: id, paint: { "raster-opacity": 0, "raster-opacity-transition": { duration: 0 }, "raster-fade-duration": 0 } }, firstSymbol());
    });
    ok("radar", `${S.radarFrames.length} frames`, new Date(S.radarFrames.at(-1).time * 1000));
  } catch (e) { fail("radar", e); }
}

async function loadStations() {
  source("dmi", "Weather stations", "DMI metObs, latest hour");
  try {
    const [obs, wind, meta] = await Promise.all([
      getJSON(`${DMI}/metObs/collections/observation/items?parameterId=temp_dry&bbox=11.9,55.3,13.0,56.1&period=latest-hour&limit=500`),
      getJSON(`${DMI}/metObs/collections/observation/items?parameterId=wind_speed&bbox=11.9,55.3,13.0,56.1&period=latest-hour&limit=500`),
      getJSON(`${DMI}/metObs/collections/station/items?bbox=11.9,55.3,13.0,56.1&status=Active&limit=300`),
    ]);
    const names = {}; meta.features.forEach((f) => (names[f.properties.stationId] = f.properties.name));
    const latest = (fcol) => { const m = {}; fcol.features.forEach((f) => { const p = f.properties; if (!m[p.stationId] || p.observed > m[p.stationId].properties.observed) m[p.stationId] = f; }); return m; };
    const t = latest(obs), w = latest(wind);
    S.stations = Object.values(t).map((f) => ({ id: f.properties.stationId, name: names[f.properties.stationId] || f.properties.stationId, temp: f.properties.value, wind: w[f.properties.stationId]?.properties.value, observed: new Date(f.properties.observed), lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
    clearMarkers("weather");
    S.stations.forEach((s) => addMarker("weather", [s.lon, s.lat], `${s.temp.toFixed(1)}°`, "temp",
      `<div class="popup-title">${esc(s.name)}</div><div class="popup-sub">DMI station ${esc(s.id)}</div>
       <div style="margin-top:6px">${s.temp.toFixed(1)} °C${s.wind != null ? ` · wind ${s.wind.toFixed(1)} m/s` : ""}</div>${srcLine("DMI Open Data · observed " + fmtTime(s.observed))}`));
    ok("dmi", `${S.stations.length} stations`, S.stations.length ? new Date(Math.max(...S.stations.map((s) => s.observed))) : new Date());
    if (lensMap) lensSetData("heat", stationHeat());
  } catch (e) { fail("dmi", e); }
}
function normalise(rows, key) {
  const vals = rows.map((r) => r[key]).filter((v) => v != null), lo = Math.min(...vals), hi = Math.max(...vals);
  return { lo, hi, rows: rows.map((r) => ({ ...r, v: hi > lo ? (r[key] - lo) / (hi - lo) : 0.5 })) };
}
const LEGEND = {};
function stationHeat() { const n = normalise(S.stations, "temp"); LEGEND.heat = `${n.lo.toFixed(1)}° → ${n.hi.toFixed(1)}° across ${S.stations.length} DMI stations`; updateLegend(); return fc(n.rows.map((s) => pointF(s.lon, s.lat, { v: s.v }))); }
function lensAir(t) { const n = normalise(airAt(t), "no2"); LEGEND.air = `NO₂ ${n.lo.toFixed(0)} → ${n.hi.toFixed(0)} µg/m³ (CAMS model grid)`; updateLegend(); return fc(n.rows.map((p) => pointF(p.lon, p.lat, { v: p.v }))); }
function updateLegend() { const el = document.getElementById("lens-legend"); if (el) el.textContent = lensMode === "rain" ? "Rain radar, bright palette" : LEGEND[lensMode] || ""; }

async function loadWater() {
  source("baths", "Harbour baths", "Copenhagen Municipality (kk.dk WFS)");
  source("seatemp", "Water temperature", "DMI oceanObs harbour gauges");
  source("marine", "Sea state", "Open-Meteo Marine (Øresund)");
  const [baths, ocean, oceanMeta, marine] = await Promise.allSettled([
    getJSON(`${KK}&typeName=k101:badesteder`),
    getJSON(`${DMI}/oceanObs/collections/observation/items?parameterId=tw&bbox=12.3,55.5,12.9,55.95&period=latest-day&limit=2000`),
    getJSON(`${DMI}/oceanObs/collections/station/items?bbox=12.3,55.5,12.9,55.95&limit=100`),
    getJSON("https://marine-api.open-meteo.com/v1/marine?latitude=55.70&longitude=12.66&current=wave_height,sea_surface_temperature&timeformat=unixtime&timezone=GMT"),
  ]);
  if (ocean.status === "fulfilled") {
    const names = {}; if (oceanMeta.status === "fulfilled") oceanMeta.value.features.forEach((f) => (names[f.properties.stationId] = f.properties.name));
    const m = {}; ocean.value.features.forEach((f) => { const p = f.properties; if (!m[p.stationId] || p.observed > m[p.stationId].observed) m[p.stationId] = { ...p, coords: f.geometry.coordinates }; });
    S.waterTemps = Object.values(m).map((p) => ({ id: p.stationId, name: names[p.stationId] || p.stationId, temp: p.value, observed: new Date(p.observed), lon: p.coords[0], lat: p.coords[1] }));
    ok("seatemp", `${S.waterTemps.length} gauges`, new Date(Math.max(...S.waterTemps.map((w) => w.observed))));
  } else fail("seatemp", ocean.reason);
  if (marine.status === "fulfilled") { S.marine = marine.value.current; ok("marine", `waves ${S.marine.wave_height} m`); }
  else {
    try { const m = await getJSON(`data/marine.json?t=${Math.floor(Date.now() / 60000)}`); S.marine = m.current; ok("marine", `waves ${S.marine.wave_height} m · snapshot ${ago(new Date(m.fetched))}`, new Date(m.fetched)); }
    catch { fail("marine", marine.reason); }
  }
  if (baths.status === "fulfilled") {
    S.baths = baths.value.features.map((f) => ({ name: f.properties.navn, type: f.properties.type, addr: `${f.properties.adresse}, ${f.properties.postnr} ${f.properties.postdistr}`, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
    setGeo("baths", fc(S.baths.map((b) => { const w = nearestWater([b.lon, b.lat]); return pointF(b.lon, b.lat, { ...b, wt: w ? w.temp.toFixed(1) : "", wn: w?.name || "", wd: w ? w.d.toFixed(1) : "", wo: w ? fmtTime(w.observed) : "" }); })));
    addGL("water", { id: "baths", type: "circle", source: "baths", paint: { "circle-color": "#3d8bff", "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 15, 8], "circle-stroke-color": "#cfe3ff", "circle-stroke-width": 1.5 } });
    addGL("water", { id: "baths-label", type: "symbol", source: "baths", minzoom: 13, layout: { "text-field": ["concat", "≈ ", ["get", "wt"], "°  ", ["get", "name"]], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top", "text-max-width": 9, "text-optional": true }, paint: { "text-color": "#8fbfff", "text-halo-color": "#0b1117", "text-halo-width": 1.6 } });
    popupOnClick("baths", (b) => `<div class="popup-title">🏊 ${esc(b.name)}</div><div class="popup-sub">${esc(b.type)} · ${esc(b.addr)}</div>
      ${b.wt ? `<div style="margin-top:6px">Water ${b.wt} °C at DMI gauge “${esc(b.wn)}”, ${b.wd} km away</div>` : ""}
      ${S.marine ? `<div>Øresund: waves ${S.marine.wave_height} m, sea ${S.marine.sea_surface_temperature} °C</div>` : ""}
      ${forYou([+b.lon, +b.lat])}${srcLine("kk.dk badesteder · DMI oceanObs " + b.wo + " · Open-Meteo Marine")}`);
    ok("baths", `${S.baths.length} bathing spots`);
  } else fail("baths", baths.reason);
}
function nearestWater(ll) {
  if (!S.waterTemps.length) return null;
  return S.waterTemps.map((w) => ({ ...w, d: distKm(ll, [w.lon, w.lat]) })).sort((a, b) => a.d - b.d)[0];
}

async function loadHappening() {
  source("events", "City events", "kk.dk permits for events on public space");
  source("notices", "Traffic notices", "kk.dk: demonstrations, events, roadworks");
  const now = new Date(), today = now.toISOString().slice(0, 10), week = new Date(now.getTime() + 7 * 864e5).toISOString().slice(0, 10);
  const [ev, tm] = await Promise.allSettled([
    getJSON(`${KK}&typeName=k101:raaden_over_vej_events_anonym_aktuelt&propertyName=arrangementnavn,kategori,lokation,aktivitet_start,aktivitet_slut,forventet_deltagerantal,arrangement_beskrivelse,wkb_geometry&CQL_FILTER=${encodeURIComponent("arrangementnavn IS NOT NULL")}`),
    getJSON(`${KK}&typeName=k101:trafikmelding&CQL_FILTER=${encodeURIComponent(`sluttidspunkt > '${now.toISOString().slice(0, 19)}Z'`)}`),
  ]);
  clearMarkers("happening");
  if (ev.status === "fulfilled") {
    // Keep events active within the next 7 days; one pin per event name + place.
    const seen = new Set();
    S.events = ev.value.features.filter((f) => {
      const p = f.properties, s = (p.aktivitet_start || "").slice(0, 10), e = (p.aktivitet_slut || "").slice(0, 10);
      if (!s || s > week || (e && e < today)) return false;
      if (/fodhvilere|plantekasser|juleudsmykning/i.test(p.arrangementnavn)) return false; // permanent street furniture, not happenings
      const k = p.arrangementnavn + "|" + (p.lokation || "").split(/[ (]/)[0];
      if (seen.has(k)) return false; seen.add(k); return Boolean(f.geometry);
    }).map((f) => ({ ...f.properties, c: centroid(f.geometry) }));
    setGeo("events", fc(S.events.map((p) => pointF(p.c[0], p.c[1], {
      name: p.arrangementnavn, cat: p.kategori, loc: p.lokation, start: (p.aktivitet_start || "").slice(0, 10), end: (p.aktivitet_slut || "").slice(0, 10),
      crowd: p.forventet_deltagerantal || "", desc: (p.arrangement_beskrivelse || "").slice(0, 220), today: (p.aktivitet_start || "").slice(0, 10) <= today ? 1 : 0,
    }))));
    addGL("happening", { id: "events-dot", type: "circle", source: "events", paint: {
      "circle-color": ["case", ["==", ["get", "today"], 1], "#f2b33d", "rgba(242,179,61,0.35)"],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3, 15, 8], "circle-stroke-color": "#1b1305", "circle-stroke-width": 1.5 } });
    addGL("happening", { id: "events-label", type: "symbol", source: "events", minzoom: 13.6, layout: {
      "text-field": ["get", "name"], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 11.5, "text-offset": [0, 1.1], "text-anchor": "top", "text-max-width": 10, "text-optional": true },
      paint: { "text-color": "#f2c766", "text-halo-color": "#0b1117", "text-halo-width": 1.6 } });
    popupOnClick("events-dot", (p) => `<div class="popup-title">${esc(p.name)}</div><div class="popup-sub">${esc(p.cat)} · ${esc(p.loc)}</div>
      <div style="margin-top:6px">${p.start === p.end ? fmtDay(new Date(p.start)) : `${fmtDay(new Date(p.start))} → ${fmtDay(new Date(p.end))}`}${p.crowd ? ` · ~${esc(p.crowd)} expected` : ""}</div>
      ${p.desc ? `<div class="popup-sub" style="margin-top:4px">${esc(p.desc)}</div>` : ""}${srcLine("Københavns Kommune · permit for use of public space")}`);
    ok("events", `${S.events.length} this week`);
  } else fail("events", ev.reason);
  if (tm.status === "fulfilled") {
    S.notices = tm.value.features.filter((f) => f.geometry).map((f) => ({ ...f.properties, geom: f.geometry }));
    const special = S.notices.filter((n) => n.haendelsestype !== "Vejarbejde");
    const works = S.notices.filter((n) => n.haendelsestype === "Vejarbejde" && n.starttidspunkt <= now.toISOString());
    setGeo("notices", fc(special.map((n) => ({ type: "Feature", geometry: n.geom, properties: { kind: n.haendelsestype } }))));
    addGL("happening", { id: "notice-lines", type: "line", source: "notices", paint: { "line-color": ["match", ["get", "kind"], "Demonstration", "#ff6b5a", "#f2b33d"], "line-width": 5, "line-opacity": 0.85, "line-dasharray": [1.5, 1] } }, firstSymbol());
    special.forEach((n) => {
      const c = centroid(n.geom), s = new Date(n.starttidspunkt), e = new Date(n.sluttidspunkt);
      addMarker("happening", c, `${n.haendelsestype === "Demonstration" ? "📣" : "🎪"} ${fmtDay(s).split(" ")[0]} ${fmtTime(s)}`, "plan demo",
        `<div class="popup-title">${esc(n.haendelsestype)}</div><div class="popup-sub">${esc(n.stedfaestelse)}</div>
         <div style="margin-top:6px">${fmtDay(s)} ${fmtTime(s)}–${fmtTime(e)} · ${esc(n.trafikalt_restriktion || "")}</div>
         ${n.yderligere_information ? `<div class="popup-sub" style="margin-top:4px">${esc(n.yderligere_information).slice(0, 220)}</div>` : ""}
         ${forYou(c, flatCoords(n.geom))}${srcLine("Københavns Kommune · trafikmelding")}`);
    });
    setGeo("works", fc(works.map((n) => ({ type: "Feature", geometry: n.geom, properties: { where: n.stedfaestelse, restr: n.trafikalt_restriktion, until: n.sluttidspunkt } }))));
    addGL("roadworks", { id: "works", type: "line", source: "works", paint: { "line-color": "#ff6b5a", "line-width": ["interpolate", ["linear"], ["zoom"], 11, 2, 16, 7], "line-opacity": 0.8 } }, firstSymbol());
    popupOnClick("works", (p) => `<div class="popup-title">Roadworks</div><div class="popup-sub">${esc(p.where)}</div><div style="margin-top:6px">${esc(p.restr)} · until ${fmtDay(new Date(p.until))}</div>${srcLine("Københavns Kommune · trafikmelding")}`);
    ok("notices", `${special.length} demos/events · ${works.length} roadworks`);
  } else fail("notices", tm.reason);
}

async function loadSnapshot(name, label, detail) {
  source(name, label, detail);
  try {
    const d = await getJSON(`data/${name}.json?t=${Math.floor(Date.now() / 60000)}`);
    S[name] = d; ok(name, `${d.count} · snapshot ${ago(new Date(d.fetched))}`, new Date(d.fetched)); return d;
  } catch (e) { fail(name, e); }
}
async function loadFlights() {
  const d = await loadSnapshot("flights", "Flights", "adsb.lol ADS-B, via GitHub Action");
  if (!d) return;
  setGeo("flights", fc(d.aircraft.map((a) => pointF(a.lon, a.lat, { ...a, altTxt: a.alt === "ground" ? "on ground" : `${a.alt} ft`, rot: a.track ?? 0 }))));
  addGL("flights", { id: "flights", type: "symbol", source: "flights", layout: { "icon-image": "plane", "icon-size": ["interpolate", ["linear"], ["zoom"], 9, 0.55, 14, 0.9], "icon-rotate": ["get", "rot"], "icon-rotation-alignment": "map", "icon-allow-overlap": true } });
  popupOnClick("flights", (p) => `<div class="popup-title">✈ ${esc(p.flight || p.reg || p.hex)}</div><div class="popup-sub">${esc([p.type, p.reg].filter(Boolean).join(" · "))}</div>
    <div style="margin-top:6px">${esc(p.altTxt)}${p.gs != null && p.gs !== "null" ? ` · ${Math.round(p.gs)} kt` : ""}${p.track != null && p.track !== "null" ? ` · heading ${Math.round(p.track)}°` : ""}</div>${srcLine("adsb.lol (ODbL) snapshot " + fmtTime(new Date(d.fetched)))}`);
}
async function loadBikes() {
  const d = await loadSnapshot("bikes", "Bikes", "Donkey Republic GBFS, via GitHub Action");
  if (!d) return;
  setGeo("bikes", fc(d.stations.map((s) => pointF(s.lon, s.lat, s))));
  addGL("bikes", { id: "bikes", type: "circle", source: "bikes", paint: { "circle-color": "#7ee081", "circle-opacity": 0.85, "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 15, ["+", 3, ["min", ["get", "bikes"], 8]]], "circle-stroke-color": "#0b1117", "circle-stroke-width": 0.5 } });
  popupOnClick("bikes", (p) => `<div class="popup-title">🚲 ${esc(p.name)}</div><div style="margin-top:4px">${p.bikes} bike${p.bikes == 1 ? "" : "s"} available</div>${srcLine("Donkey Republic GBFS snapshot " + fmtTime(new Date(d.fetched)))}`);
}

async function loadEnergy() {
  const d = await loadSnapshot("energy", "Electricity", "Energi Data Service DK2, via GitHub Action");
  if (!d) return;
  S.co2 = d.co2; S.prices = d.prices; S.co2prog = d.co2prog;
  SOURCES.energy.note = `${Math.round(S.co2.CO2Emission)} g CO₂/kWh · snapshot ${ago(new Date(d.fetched))}`; renderSources();
}

async function loadLightning() {
  source("lightning", "Lightning", "DMI lightning sensors, last 24 h");
  try {
    const since = new Date(Date.now() - 864e5).toISOString().slice(0, 19) + "Z";
    const d = await getJSON(`${DMI}/lightningdata/collections/observation/items?bbox=10.5,54.5,14.5,56.6&datetime=${since}/..&limit=1000`);
    S.lightning = d.features;
    setGeo("lightning", d);
    addGL("weather", { id: "lightning", type: "circle", source: "lightning", paint: { "circle-color": "#ffe14d", "circle-radius": 4, "circle-blur": 0.4 } });
    ok("lightning", `${d.features.length} strikes near Zealand`);
  } catch (e) { fail("lightning", e); }
}

const LAZY = {
  chargers: once(async () => {
    source("chargers", "EV chargers", "kk.dk, municipal chargers in operation");
    try {
      const d = await getJSON(`${KK}&typeName=k101:elbil_ladestander_i_drift&propertyName=vejnavn,husnr,ladestandertype,antal_udtag,operatoer,wkb_geometry`);
      setGeo("chargers", d);
      addGL("chargers", { id: "chargers", type: "circle", source: "chargers", paint: { "circle-color": "#5aa9ff", "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 16, 6], "circle-stroke-color": "#0b1117", "circle-stroke-width": 0.5 } });
      popupOnClick("chargers", (p) => `<div class="popup-title">⚡ ${esc(p.vejnavn)} ${esc(p.husnr)}</div><div class="popup-sub">${esc(p.operatoer)}</div><div style="margin-top:4px">${esc(p.ladestandertype)} · ${esc(p.antal_udtag)} outlets</div>${greenLine()}${srcLine("Københavns Kommune · Energi Data Service")}`);
      ok("chargers", `${d.features.length} chargers`);
    } catch (e) { fail("chargers", e); }
  }),
  toilets: once(async () => {
    source("toilets", "Public toilets", "kk.dk toiletafdelinger");
    try {
      const d = await getJSON(`${KK}&typeName=k101:toiletafdelinger&propertyName=kaldenavn_lokation,vejnavn_husnummer,bydel,wkb_geometry`);
      setGeo("toilets", d);
      addGL("toilets", { id: "toilets", type: "circle", source: "toilets", paint: { "circle-color": "#b9c4cf", "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 2, 16, 6] } });
      popupOnClick("toilets", (p) => `<div class="popup-title">🚻 ${esc(p.kaldenavn_lokation)}</div><div class="popup-sub">${esc(p.vejnavn_husnummer)} · ${esc(p.bydel)}</div>${srcLine("Københavns Kommune")}`);
      ok("toilets", `${d.features.length} toilets`);
    } catch (e) { fail("toilets", e); }
  }),
  discover: once(async () => {
    source("wiki", "Discover", "Wikipedia geosearch");
    try {
      const c = map.getCenter();
      const d = await getJSON(`https://en.wikipedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${c.lat}|${c.lng}&ggsradius=10000&ggslimit=80&prop=coordinates|extracts|pageimages&exintro=1&explaintext=1&exsentences=2&exlimit=max&piprop=thumbnail&pithumbsize=240&format=json&origin=*`);
      const pages = Object.values(d.query?.pages || {}).filter((p) => p.coordinates);
      setGeo("wiki", fc(pages.map((p) => pointF(p.coordinates[0].lon, p.coordinates[0].lat, { title: p.title, extract: p.extract || "", img: p.thumbnail?.source || "" }))));
      addGL("discover", { id: "wiki", type: "circle", source: "wiki", paint: { "circle-color": "#cdb8ff", "circle-radius": 5, "circle-stroke-color": "#2a1f45", "circle-stroke-width": 1.5 } });
      popupOnClick("wiki", (p) => `${p.img ? `<img src="${esc(p.img)}" alt="" style="width:100%;border-radius:8px;margin-bottom:6px">` : ""}<div class="popup-title">${esc(p.title)}</div><div class="popup-sub">${esc(p.extract).slice(0, 260)}</div><div class="popup-src"><a style="color:#cdb8ff" target="_blank" rel="noopener" href="https://en.wikipedia.org/wiki/${encodeURIComponent(p.title)}">Read on Wikipedia ↗</a></div>`);
      ok("wiki", `${pages.length} places`);
    } catch (e) { fail("wiki", e); }
  }),
};
function once(fn) { let p; return () => (p ||= fn()); }

function drawPlans() {
  clearMarkers("plans");
  DEMO_PLANS.forEach((p) => {
    const t = todayAt(p.hour), w = weatherAt(t / 1000);
    const water = nearestWater([p.lon, p.lat]);
    addMarker("plans", [p.lon, p.lat], `${p.icon} ${String(p.hour).padStart(2, "0")}:00`, "plan mine",
      `<div class="popup-title">${esc(p.name)} <span class="popup-sub">(demo plan)</span></div><div class="popup-sub">${esc(p.place)} · ${p.hour}:00</div>
       ${w ? `<div class="for-you">✦ Forecast then: ${w.temp.toFixed(0)}°, ${w.precip > 0.05 ? `${w.precip.toFixed(1)} mm rain` : "dry"}, wind ${w.wind.toFixed(0)} m/s.</div>` : ""}
       ${p.icon === "🏊" && water ? `<div class="for-you">✦ Water ${water.temp.toFixed(1)} °C at ${esc(water.name)}.</div>` : ""}
       ${srcLine("Fictional plan for the demo · Open-Meteo · DMI")}`);
  });
}
function tzOffsetMin(d) {
  const n = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(d).find((p) => p.type === "timeZoneName").value;
  const m = n.match(/GMT([+-]\d+)(?::(\d+))?/); return m ? +m[1] * 60 + Math.sign(+m[1]) * +(m[2] || 0) : 0;
}
function todayAt(h) { // epoch ms for h:00 today, Copenhagen time
  const off = tzOffsetMin(new Date()), local = new Date(Date.now() + off * 60000);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h) - off * 60000;
}
function weatherAt(t) {
  const h = S.weather?.hourly; if (!h) return null;
  let k = h.time.findIndex((x) => x > t) - 1; if (k < 0) k = 0;
  return { temp: h.temperature_2m[k], precip: h.precipitation[k], prob: h.precipitation_probability?.[k], wind: h.wind_speed_10m[k], code: h.weather_code[k], t: h.time[k] };
}
function greenLine() {
  if (!S.co2prog.length) return "";
  const nowT = Date.now();
  const upcoming = S.co2prog.filter((r) => new Date(r.Minutes5UTC + "Z") > nowT).slice(0, 12 * 12);
  if (!upcoming.length) return "";
  const best = upcoming.reduce((a, b) => (b.CO2Emission < a.CO2Emission ? b : a));
  return `<div class="for-you">✦ Greenest charging in the next 12 h: ${fmtTime(new Date(best.Minutes5UTC + "Z"))} (${Math.round(best.CO2Emission)} g CO₂/kWh vs ${Math.round(S.co2.CO2Emission)} now).</div>`;
}

/* ---------- header line ---------- */
const WMO = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Snow", 73: "Snow", 75: "Heavy snow", 80: "Showers", 81: "Showers", 82: "Heavy showers", 95: "Thunderstorm" };
function renderNow(t = currentT()) {
  const parts = [];
  const isNow = Math.abs(t * 1000 - Date.now()) < 20 * 60000;
  if (S.weather) {
    const w = isNow ? { temp: S.weather.current.temperature_2m, precip: S.weather.current.precipitation, wind: S.weather.current.wind_speed_10m, code: S.weather.current.weather_code } : weatherAt(t);
    parts.push(`<b>${Math.round(w.temp)}°</b> ${WMO[w.code] || ""}${w.precip > 0 ? ` ${w.precip.toFixed(1)} mm` : ""} · wind ${Math.round(w.wind)} m/s`);
  } else if (S.stations.length) {
    const s = S.stations.map((s) => ({ ...s, d: distKm(CPH, [s.lon, s.lat]) })).sort((a, b) => a.d - b.d)[0];
    parts.push(`<b>${s.temp.toFixed(1)}°</b> at DMI ${esc(s.name)}`);
  }
  if (S.air) { const a = airAt(t), avg = Math.round(a.reduce((s, p) => s + p.aqi, 0) / a.length); parts.push(`air ${avg <= 20 ? "good" : avg <= 40 ? "fair" : avg <= 60 ? "moderate" : "poor"} (AQI ${avg})`); }
  const w = S.waterTemps.find((w) => /Københavns Havn/.test(w.name)) || S.waterTemps[0];
  if (w) parts.push(`harbour ${w.temp.toFixed(1)}°`);
  if (S.co2) parts.push(`grid ${Math.round(S.co2.CO2Emission)} g CO₂/kWh`);
  if (S.lightning.length) parts.push(`⚡ ${S.lightning.length} strikes 24 h`);
  if (S.weather?.daily && isNow) parts.push(`sunset ${fmtTime(new Date(S.weather.daily.sunset[0] * 1000))}`);
  $("now-line").innerHTML = parts.join(" · ") || "Live data unavailable right now";
}

/* ---------- time slider: real radar frames (past) then hourly forecast ---------- */
function buildSteps() {
  const steps = S.radarFrames.map((f, i) => ({ t: f.time, radar: i }));
  const last = steps.at(-1)?.t ?? Date.now() / 1000;
  const firstHour = Math.ceil(last / 3600) * 3600;
  for (let k = 0; k <= 12; k++) steps.push({ t: firstHour + k * 3600, radar: null });
  S.steps = steps;
  const slider = $("slider");
  slider.max = steps.length - 1;
  S.timeIndex = Math.max(0, S.radarFrames.length - 1);
  slider.value = S.timeIndex;
  const tk = [0, S.radarFrames.length - 1, steps.length - 7, steps.length - 1].filter((i, j, a) => i >= 0 && a.indexOf(i) === j);
  $("ticks").innerHTML = tk.map((i) => `<span>${i === S.radarFrames.length - 1 ? "now" : fmtTime(new Date(steps[i].t * 1000))}</span>`).join("");
  showStep(S.timeIndex);
}
function currentT() { return S.steps[S.timeIndex]?.t ?? Date.now() / 1000; }
function showStep(i) {
  S.timeIndex = +i; const st = S.steps[i]; if (!st) return;
  S.radarFrames.forEach((_, k) => map.getLayer("radar-" + k) && map.setPaintProperty("radar-" + k, "raster-opacity", k === st.radar ? 0.75 : 0));
  if (lensMap) lensShowRadar(st.radar);
  $("clock").textContent = fmtTime(new Date(st.t * 1000));
  if (st.radar !== null) {
    $("time-note").textContent = st.radar === S.radarFrames.length - 1 ? "Latest radar frame" : `Radar ${Math.round((Date.now() / 1000 - st.t) / 60)} min ago`;
  } else {
    const w = weatherAt(st.t);
    $("time-note").textContent = w ? `Forecast · ${w.precip > 0.05 ? `${w.precip.toFixed(1)} mm rain` : "dry"}${w.prob != null ? ` (${w.prob}%)` : ""}` : "Forecast";
  }
  drawAir(st.t); renderNow(st.t);
}
$("slider").addEventListener("input", (e) => { stopPlay(); showStep(e.target.value); });
let playTimer = null;
function stopPlay() { clearInterval(playTimer); playTimer = null; $("play").textContent = "▶"; }
$("play").addEventListener("click", () => {
  if (playTimer) return stopPlay();
  $("play").textContent = "❚❚"; let i = 0;
  playTimer = setInterval(() => { showStep(i); $("slider").value = i; i = (i + 1) % S.steps.length; }, 650);
});

/* ---------- the lens: a second map, clipped to a draggable circle ---------- */
let lensReady = false, lensMap = null, lensMode = "air", lensPos = null, lensR = Math.min(140, Math.round(window.innerWidth * 0.3));
function toggleLens(on) {
  if (on && !lensMap) createLens();
  $("lens-wrap").hidden = !on;
  if (on) { lensSync(); placeLens(); }
}
function createLens() {
  const wrap = document.createElement("div"); wrap.id = "lens-wrap";
  wrap.innerHTML = `<div id="lens-map"></div><div id="lens-ring" tabindex="0" aria-label="Drag the lens"><div class="lens-modes">
    <button data-m="air" class="on">Air NO₂</button><button data-m="rain">Rain</button><button data-m="heat">Temperature</button></div><div id="lens-legend"></div></div>`;
  document.body.appendChild(wrap);
  lensMap = new maplibregl.Map({ container: "lens-map", style: STYLE, interactive: false, attributionControl: false, center: map.getCenter(), zoom: map.getZoom() });
  lensMap.on("load", () => {
    lensMap.getStyle().layers.forEach((l) => { if (l.type === "symbol") lensMap.setLayoutProperty(l.id, "visibility", "none"); });
    lensMap.addLayer({ id: "dim", type: "background", paint: { "background-color": "#05080b", "background-opacity": 0.35 } });
    const glow = (id) => {
      lensMap.addSource(id, { type: "geojson", data: fc([]) });
      lensMap.addLayer({ id, type: "circle", source: id, layout: { visibility: "none" }, paint: {
        "circle-color": ["interpolate", ["linear"], ["get", "v"], 0, id === "heat" ? "#2b5bff" : "#19c3a0", 0.35, id === "heat" ? "#4fc3ff" : "#7be36b", 0.6, "#f2d33d", 0.8, "#f2913d", 1, "#ff3b3b"],
        "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 9, id === "heat" ? 60 : 45, 12, id === "heat" ? 420 : 330, 14, 1600],
        "circle-blur": 0.9, "circle-opacity": 0.75 } });
    };
    glow("air"); glow("heat");
    S.radarFrames.forEach((f, i) => {
      lensMap.addSource("r" + i, { type: "raster", tiles: [`${S.radarHost}${f.path}/256/{z}/{x}/{y}/6/1_1.png`], tileSize: 256, maxzoom: 7 });
      lensMap.addLayer({ id: "r" + i, type: "raster", source: "r" + i, layout: { visibility: "none" }, paint: { "raster-opacity": 0.95, "raster-fade-duration": 0 } });
    });
    if (S.air) lensSetData("air", lensAir(currentT()));
    if (S.stations.length) lensSetData("heat", stationHeat());
    lensReady = true;
    setLensMode(lensMode);
  });
  map.on("move", lensSync);
  const ring = $("lens-ring");
  let drag = null;
  ring.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) return; drag = { x: e.clientX - lensPos.x, y: e.clientY - lensPos.y }; ring.setPointerCapture(e.pointerId); });
  ring.addEventListener("pointermove", (e) => { if (!drag) return; lensPos = { x: e.clientX - drag.x, y: e.clientY - drag.y }; placeLens(); });
  ring.addEventListener("pointerup", () => (drag = null));
  ring.querySelector(".lens-modes").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setLensMode(b.dataset.m); });
  window.addEventListener("resize", placeLens);
}
function lensSync() { if (lensMap) lensMap.jumpTo({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }); }
function placeLens() {
  if (!lensPos) { const c = map.project(CPH); lensPos = { x: Math.min(Math.max(c.x, lensR), window.innerWidth - lensR), y: Math.min(Math.max(c.y, lensR + 60), window.innerHeight - lensR - 150) }; }
  $("lens-map").style.clipPath = `circle(${lensR}px at ${lensPos.x}px ${lensPos.y}px)`;
  const ring = $("lens-ring"); ring.style.left = lensPos.x - lensR + "px"; ring.style.top = lensPos.y - lensR + "px"; ring.style.width = ring.style.height = lensR * 2 + "px";
}
function setLensMode(m) {
  lensMode = m;
  document.querySelectorAll(".lens-modes button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
  if (!lensReady) return;
  lensMap.setLayoutProperty("air", "visibility", m === "air" ? "visible" : "none");
  lensMap.setLayoutProperty("heat", "visibility", m === "heat" ? "visible" : "none");
  lensShowRadar(S.steps[S.timeIndex]?.radar ?? S.radarFrames.length - 1);
  updateLegend();
}
function lensShowRadar(idx) {
  if (!lensReady) return;
  const show = idx ?? S.radarFrames.length - 1;
  S.radarFrames.forEach((_, k) => lensMap.getLayer("r" + k) && lensMap.setLayoutProperty("r" + k, "visibility", lensMode === "rain" && k === show ? "visible" : "none"));
}
function lensSetData(id, data) { const s = lensMap?.getSource(id); if (s) s.setData(data); }

/* ---------- Ask the city: answers computed in the browser from the live layers ---------- */
const NORREPORT = [12.5716, 55.6833];
const QUESTIONS = [
  { q: "Dry window for a run?", run: askRun },
  { q: "What's on in the city?", run: askHappening },
  { q: "Winter dip today?", run: askDip },
  { q: "Cleanest air right now?", run: askAir },
  { q: "Bike near Nørreport?", run: askBike },
  { q: "Greenest time to charge?", run: askCharge },
  { q: "What's flying overhead?", run: askFlights },
];
function renderAsk() {
  $("ask-options").innerHTML = QUESTIONS.map((x, i) => `<button data-i="${i}">${esc(x.q)}</button>`).join("");
}
$("ask-options").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#ask-options button").forEach((x) => x.classList.toggle("active", x === b));
  const box = $("ask-answer"); box.hidden = false; box.innerHTML = "<span class='popup-sub'>Working it out from the live layers…</span>";
  try { const a = await QUESTIONS[+b.dataset.i].run(); box.innerHTML = `<div class="headline">${a.headline}</div>${a.body || ""}<div class="evidence">${(a.evidence || []).map((x) => `<span>${esc(x)}</span>`).join("")}</div>`; }
  catch (err) { box.innerHTML = `<div class="headline">Can't answer right now</div><div class="popup-sub">${esc(err.message)}</div>`; }
});
function ensure(cond, msg) { if (!cond) throw new Error(msg); }
function showLayer(id) { if (!layerOn[id]) { layerOn[id] = true; document.querySelector(`.chip[data-id="${id}"]`)?.setAttribute("aria-pressed", "true"); applyVisibility(id); LAZY[id]?.(); } }

async function askRun() {
  ensure(S.weather, "The forecast source is unavailable.");
  const h = S.weather.hourly, now = Date.now() / 1000, sunset = S.weather.daily.sunset[0], sunrise2 = S.weather.daily.sunrise[1];
  const slots = h.time.map((t, k) => ({ t, p: h.precipitation[k], pr: h.precipitation_probability?.[k] ?? 0, w: h.wind_speed_10m[k], temp: h.temperature_2m[k] }))
    .filter((s) => s.t >= now - 900 && s.t <= now + 18 * 3600);
  const daylight = (s) => s.t < sunset || s.t >= sunrise2;
  const score = (s) => s.p * 10 + s.pr / 20 + Math.max(0, s.w - 6) + (daylight(s) ? 0 : 1.5);
  const best = slots.slice(0, -1).map((s, i) => ({ s, sc: score(s) + score(slots[i + 1]) })).sort((a, b) => a.sc - b.sc)[0].s;
  const rainSoon = (S.weather.minutely_15?.precipitation || []).map((p, k) => ({ p, t: S.weather.minutely_15.time[k] })).find((x) => x.t > now && x.p > 0.1);
  showLayer("rain"); map.flyTo({ center: [12.5722, 55.7006], zoom: 13.3 });
  return {
    headline: `Best two hours: <em>${fmtTime(new Date(best.t * 1000))}–${fmtTime(new Date((best.t + 7200) * 1000))}</em>`,
    body: `<ol><li>${best.p > 0.05 ? best.p.toFixed(1) + " mm" : "Dry"}, ${Math.round(best.temp)}°, wind ${Math.round(best.w)} m/s, rain chance ${best.pr}%.</li>
      <li>${rainSoon ? `Next rain in the 15-minute forecast: around ${fmtTime(new Date(rainSoon.t * 1000))}.` : "No rain in the 15-minute forecast for the next hours."}</li>
      <li>Sunset ${fmtTime(new Date(sunset * 1000))}; daylight slots are preferred.</li></ol>`,
    evidence: ["Open-Meteo hourly + 15-min", "Radar frame " + fmtTime(new Date(S.radarFrames.at(-1)?.time * 1000 || Date.now()))],
  };
}
async function askHappening() {
  showLayer("happening");
  const today = new Date().toISOString().slice(0, 10);
  const todays = S.events.filter((e) => (e.aktivitet_start || "").slice(0, 10) <= today);
  const demos = S.notices.filter((n) => n.haendelsestype !== "Vejarbejde");
  const pts = [...todays.map((e) => e.c), ...demos.map((d) => centroid(d.geom))].filter(Boolean);
  if (pts.length) { const b = new maplibregl.LngLatBounds(pts[0], pts[0]); pts.forEach((p) => b.extend(p)); map.fitBounds(b, { padding: 90, maxZoom: 14 }); }
  return {
    headline: `<em>${todays.length}</em> events on now, <em>${demos.length}</em> demonstrations or street events coming`,
    body: `<ol>${todays.slice(0, 4).map((e) => `<li><b>${esc(e.arrangementnavn)}</b>, ${esc(e.lokation)}</li>`).join("")}
      ${demos.slice(0, 3).map((d) => `<li>${d.haendelsestype === "Demonstration" ? "📣" : "🎪"} ${fmtDay(new Date(d.starttidspunkt))} ${fmtTime(new Date(d.starttidspunkt))}: ${esc(d.stedfaestelse.slice(0, 70))}</li>`).join("")}</ol>`,
    evidence: ["kk.dk råden over vej", "kk.dk trafikmelding"],
  };
}
async function askDip() {
  ensure(S.baths.length && S.waterTemps.length, "Bath or water-temperature data is missing.");
  showLayer("water");
  const ranked = S.baths.map((b) => ({ ...b, w: nearestWater([b.lon, b.lat]) })).sort((a, b) => a.w.d - b.w.d);
  const b = ranked[0], w = b.w;
  const air = S.weather?.current?.temperature_2m, wind = S.weather?.current?.wind_speed_10m;
  map.flyTo({ center: [b.lon, b.lat], zoom: 14 });
  const verdict = w.temp < 6 ? "Proper winter-bathing cold" : w.temp < 12 ? "Cold, short dip" : "Swimmable";
  return {
    headline: `${verdict}: water <em>${w.temp.toFixed(1)} °C</em>`,
    body: `<ol><li>Measured at DMI gauge “${esc(w.name)}”, ${fmtTime(w.observed)}; closest bath with a gauge: <b>${esc(b.name)}</b>.</li>
      ${air != null ? `<li>Air ${air.toFixed(0)}°, wind ${wind.toFixed(0)} m/s: ${air - (wind > 6 ? 4 : 2) < 3 ? "get dressed fast after." : "comfortable for drying off."}</li>` : ""}
      ${S.marine ? `<li>Øresund waves ${S.marine.wave_height} m, sea surface ${S.marine.sea_surface_temperature} °C.</li>` : ""}
      <li>${S.baths.length} official bathing spots on the map. Water quality is not in this feed: check the bath's flag on site.</li></ol>`,
    evidence: ["DMI oceanObs", "kk.dk badesteder", "Open-Meteo Marine"],
  };
}
async function askAir() {
  ensure(S.air, "Air-quality source is unavailable.");
  showLayer("air");
  const a = airAt(Date.now() / 1000).sort((x, y) => x.aqi - y.aqi || x.no2 - y.no2), best = a[0], worst = a.at(-1);
  map.flyTo({ center: [best.lon, best.lat], zoom: 12.5 });
  return {
    headline: `Cleanest: around <em>${best.lat.toFixed(3)}, ${best.lon.toFixed(3)}</em> (AQI ${best.aqi})`,
    body: `<ol><li>Best grid cell: NO₂ ${best.no2?.toFixed(0)} µg/m³, PM2.5 ${best.pm25?.toFixed(0)} µg/m³.</li><li>Worst: AQI ${worst.aqi}, NO₂ ${worst.no2?.toFixed(0)} µg/m³.</li>
      <li>Try the ◎ Lens on "Air NO₂" to see the gradient. The model grid is coarse (≈10 km), so read it as a trend, not street level.</li></ol>`,
    evidence: ["Open-Meteo Air Quality (CAMS)", "36 grid points"],
  };
}
async function askBike() {
  ensure(S.bikes, "The bike snapshot is unavailable.");
  showLayer("bikes");
  const near = S.bikes.stations.map((s) => ({ ...s, d: distKm(NORREPORT, [s.lon, s.lat]) })).sort((a, b) => a.d - b.d).slice(0, 3);
  setGeo("route", fc(near.map((s) => ({ type: "Feature", geometry: { type: "LineString", coordinates: [NORREPORT, [s.lon, s.lat]] }, properties: {} }))));
  addGL("bikes", { id: "route", type: "line", source: "route", paint: { "line-color": "#7ee081", "line-width": 2, "line-dasharray": [1, 1.5] } });
  map.flyTo({ center: NORREPORT, zoom: 15.5 });
  return {
    headline: `<em>${Math.round(near[0].d * 1000)} m</em> to ${near[0].bikes} bike${near[0].bikes > 1 ? "s" : ""} at ${esc(near[0].name)}`,
    body: `<ol>${near.map((s) => `<li>${esc(s.name)}: ${s.bikes} bikes, ${Math.round(s.d * 1000)} m (≈${Math.max(1, Math.round(s.d * 1000 / 80))} min walk)</li>`).join("")}</ol>`,
    evidence: [`Donkey Republic snapshot ${ago(new Date(S.bikes.fetched))}`],
  };
}
async function askCharge() {
  ensure(S.co2prog.length, "The electricity source is unavailable.");
  showLayer("chargers");
  const nowT = Date.now(), up = S.co2prog.filter((r) => new Date(r.Minutes5UTC + "Z") > nowT).slice(0, 144);
  const best = up.reduce((a, b) => (b.CO2Emission < a.CO2Emission ? b : a));
  const bt = new Date(best.Minutes5UTC + "Z");
  const price = (t) => S.prices.find((p) => { const s = new Date(p.TimeUTC + "Z"); return s <= t && t - s < 15 * 60000; });
  const pNow = price(new Date()), pBest = price(bt);
  map.flyTo({ center: CPH, zoom: 13 });
  return {
    headline: `Charge at <em>${fmtTime(bt)}</em>: ${Math.round(best.CO2Emission)} g CO₂/kWh`,
    body: `<ol><li>Now: ${Math.round(S.co2.CO2Emission)} g CO₂/kWh${pNow ? `, spot ${(pNow.DayAheadPriceDKK / 1000).toFixed(2)} kr/kWh` : ""}.</li>
      <li>At ${fmtTime(bt)}: ${Math.round((1 - best.CO2Emission / S.co2.CO2Emission) * 100)}% less CO₂${pBest ? `, spot ${(pBest.DayAheadPriceDKK / 1000).toFixed(2)} kr/kWh` : ""}.</li>
      <li>Municipal chargers are now on the map (blue).</li></ol>`,
    evidence: ["Energi Data Service CO2EmisProg", "DayAheadPrices DK2", "kk.dk chargers"],
  };
}
async function askFlights() {
  ensure(S.flights, "The flight snapshot is unavailable.");
  showLayer("flights");
  const c = map.getCenter().toArray();
  const air = S.flights.aircraft.filter((a) => a.alt !== "ground").map((a) => ({ ...a, d: distKm(c, [a.lon, a.lat]) })).sort((a, b) => a.d - b.d).slice(0, 3);
  ensure(air.length, "No airborne aircraft in the latest snapshot.");
  map.flyTo({ center: [air[0].lon, air[0].lat], zoom: 10.5 });
  return {
    headline: `<em>${esc(air[0].flight || air[0].reg || air[0].hex)}</em>, ${air[0].d.toFixed(0)} km away at ${air[0].alt} ft`,
    body: `<ol>${air.map((a) => `<li>${esc(a.flight || a.hex)} ${a.type ? "(" + esc(a.type) + ")" : ""}: ${a.alt} ft, ${a.d.toFixed(0)} km</li>`).join("")}</ol>
      <div class="popup-sub">${S.flights.count} aircraft within 60 km in the snapshot.</div>`,
    evidence: [`adsb.lol snapshot ${ago(new Date(S.flights.fetched))}`],
  };
}

/* ---------- boot ---------- */
function firstSymbol() { return map.getStyle().layers.find((l) => l.type === "symbol")?.id; }
function planeIcon() {
  const s = 48, c = document.createElement("canvas"); c.width = c.height = s; const g = c.getContext("2d");
  g.translate(s / 2, s / 2); g.fillStyle = "#ff9f6b"; g.strokeStyle = "#0b1117"; g.lineWidth = 2;
  g.beginPath(); g.moveTo(0, -20); g.lineTo(3, -6); g.lineTo(18, 2); g.lineTo(18, 6); g.lineTo(3, 2); g.lineTo(2, 13); g.lineTo(7, 17); g.lineTo(7, 20);
  g.lineTo(0, 18); g.lineTo(-7, 20); g.lineTo(-7, 17); g.lineTo(-2, 13); g.lineTo(-3, 2); g.lineTo(-18, 6); g.lineTo(-18, 2); g.lineTo(-3, -6); g.closePath(); g.stroke(); g.fill();
  return g.getImageData(0, 0, s, s);
}

renderChips(); renderAsk();
map.on("load", async () => {
  map.addImage("plane", planeIcon(), { pixelRatio: 2 });
  // Water first (plans and baths use it), weather alongside.
  await Promise.all([loadRadar(), loadWeather(), loadAir(), loadStations(), loadWater(), loadEnergy(), loadLightning()]);
  buildSteps(); drawPlans();
  await Promise.all([loadHappening(), loadFlights(), loadBikes()]);
  renderNow();
  // Refresh live layers every 5 minutes while the page is open.
  setInterval(() => { loadStations(); loadFlights(); loadEnergy(); }, 5 * 60000);
});

$("sources-btn").addEventListener("click", () => ($("sources").hidden = !$("sources").hidden));
$("sources-close").addEventListener("click", () => ($("sources").hidden = true));
