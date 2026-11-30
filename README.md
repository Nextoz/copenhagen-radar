# Copenhagen Radar

A live, dark map of Copenhagen. Rain radar, air quality, harbour water, city events and demonstrations, flights, weather stations and the electricity grid on one map. Three extras:

- **Time slider:** the last two hours of real radar frames, then hourly forecast. Air and weather follow the slider.
- **Ask the city:** six questions answered in the browser by joining the live layers (dry run window, what's on, winter dip, cleanest air, greenest time to charge, what's flying). Every answer lists its sources.
- **The lens:** drag a circle over the city to reveal a hidden layer: NO₂, rain or temperature.

Static site plus a few small Cloudflare Pages Functions in `functions/api/`. The functions hold the camera API keys and add browser access (CORS) to feeds that lack it, so flights and electricity are live. Without the functions (e.g. on GitHub Pages) the page falls back to the snapshots in `data/`, refreshed by a scheduled GitHub Action.

## Data sources

| Layer | Source | How |
|---|---|---|
| Rain radar | RainViewer | live in browser |
| Forecast, 15-min rain | Open-Meteo | live, Action snapshot as fallback |
| Air quality (6×6 grid) | Open-Meteo / CAMS | live, Action snapshot as fallback |
| Sea state | Open-Meteo Marine | live, Action snapshot as fallback |
| Weather stations, lightning, harbour water temperature | DMI Open Data | live |
| Events on public space, demonstrations, roadworks, harbour baths, toilets | Københavns Kommune WFS (wfs-kbhkort.kk.dk) | live |
| Discover | Wikipedia geosearch | live |
| Flights | adsb.lol (ODbL) | `/api/flights`, live every 20 s; snapshot fallback |
| CO₂ and spot price, DK2 | Energi Data Service | `/api/energy` (often HTTP 429 from Cloudflare's IPs; no browser CORS), snapshot fallback |
| Public webcams (~78 within 80 km) | Windy Webcams API v3 | `/api/webcams`, needs `WINDY_API_KEY` |
| Road cameras, Øresund side | Trafikverket | `/api/trafikcams`, needs `TRAFIKVERKET_API_KEY` |
| Øresund Bridge pylon cameras (2), Herlev and Karlstrup weather-station cameras | Øresundsbron, Webcam Galore | fixed image URLs in `app.js` (`FIXED_CAMS`), live in browser, no key |
| Scout picks (events) | Owner's event scouts (Songkick, Meetup, Luma, IDA, KU, venues), places from OpenStreetMap Nominatim, AI estimates (DeepSeek or Claude) | `data/scout-events.json`, exported from the vault; AI values are labelled as estimates |
| Places: libraries, culture houses, recycling, playgrounds, dog areas | Københavns Kommune WFS | live |
| Northern lights (Kp) | NOAA SWPC planetary Kp forecast | live |
| Basemap | © OpenStreetMap contributors, © CARTO | tiles |

Everything on the map is real public data. Scout picks reflect the owner's interests and are published by choice; AI-estimated fields are always marked as estimates. All layers are on from the first load. The "for you" lines join each pin with the nearest live event or demonstration.

## Run locally

```bash
node scripts/fetch-snapshots.mjs
```

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Open-Meteo rate-limits per IP, so after many reloads the forecast and air layers fall back to the snapshots.

## Deploy (Cloudflare Pages)

1. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git → this repo, branch `main`.
2. Build settings: framework preset **None**, build command empty, build output directory `/`.
3. Settings → Variables and Secrets → add **secrets** `WINDY_API_KEY` and (optionally) `TRAFIKVERKET_API_KEY`, then redeploy.

Local run with the functions: put the keys in `.dev.vars` (git-ignored) and run `npx wrangler pages dev .`.

The GitHub Pages workflow in `.github/workflows/pages.yml` still deploys a static mirror without the Windy and Trafikverket cameras (the fixed cameras work there too).

MapLibre GL JS 4.7.1 is vendored in `vendor/` (BSD-3-Clause).
