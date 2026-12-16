# Pictures · public site

SvelteKit and Svelte 5 render the programme. Tailwind CSS and [app.css](src/app.css) define the typography and layout. The [API and admin](../ARCHITECTURE.md) live in the parent package.

## Develop

Run these commands from `frontend/` with Node 22.22+ on the 22.x line or Node 24. Copy the example on first setup only.

```sh
npm ci
cp .env.example .env.local
npm run dev
```

[Open the site](http://localhost:5173). The example uses the public API. To use a local backend, set `API_PROXY_TARGET` to `http://localhost:3000` in `.env.local` and restart Vite. Keep `PUBLIC_POSTHOG_KEY` defined and empty to disable analytics.

## Check a change

The type checker reads Node types from the root package for Vite and Playwright. Install the root dependencies once with `(cd .. && npm ci)` before running the checks below from `frontend/`.

```sh
npm run check
npm test
npx playwright install chromium webkit
npm run test:e2e:ci
```

The last command builds the site and starts a preview server. E2E tests need the listings API. For a focused run against the dev server use `npm run test:e2e -- tests/mobile.spec.ts`.

## Follow the data

[Routes](src/routes) load data through [server fetches](src/lib/server/api.ts). The [calendar filter](src/lib/calendar-filter.ts) groups screenings. [Stores](src/lib/stores) hold filters, preferences and locally saved films. Start with the [poster hydration test](tests/poster-hydration.spec.ts) when changing the initial render.
