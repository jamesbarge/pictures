# Pictures London

[Browse the programme](https://pictures.london) · [Architecture](ARCHITECTURE.md) · [Scraper playbook](src/scrapers/SCRAPING_PLAYBOOK.md) · [Release notes](RECENT_CHANGES.md)

Find a 35mm print, a late show near home or the one screening of a film you missed. Pictures brings London's independent cinemas and selected chains into one calendar. Browse posters or a compact timetable, save films in your browser and book directly with the cinema.

## How a listing becomes a film

A cinema might advertise *Dracula (1958) on 35mm + Q&A*. Someone searching for *Dracula* needs the right adaptation. Someone booking it needs the print format, the event and the time.

That distinction shapes the data model. A **film** has an identity and credits. A **screening** has a venue, a London start time, a booking link and the details of that particular performance. A source identifier lets a venue move a screening without changing which film it belongs to.

| Start here | What to look for |
| --- | --- |
| [Venue adapters](src/scrapers/registry.ts) | How one interface covers a single screen, several branches and whole chains |
| [Ingestion](src/scrapers/pipeline.ts) | Time validation, metadata extraction, deduplication and writes |
| [Film matching](src/lib/tmdb/match.ts) | How year, director and runtime help distinguish namesakes |
| [Screenings API](src/app/api/screenings/route.ts) | Validated filters and cursor pagination |
| [Public calendar](frontend/src/routes/+page.svelte) | Server-rendered listings, client filters and poster or text views |

## Run the site

Use Node 22.22+ on the 22.x line or Node 24. The public site runs independently of the API. These commands use the public listings API with local analytics disabled. No database or credentials are needed.

```sh
git clone https://github.com/jamesbarge/pictures.git
cd pictures/frontend
npm ci
cp .env.example .env.local
npm run dev
```

Open [localhost:5173](http://localhost:5173). See the [frontend guide](frontend/README.md) to connect a local API or run browser tests.

## Work on the API or scrapers

From the repository root, install the separate backend dependencies. These checks run without production credentials.

```sh
npm ci
npm run test:run
npm run lint
npx tsc --noEmit
```

To explore a single adapter offline, try `npm run test:run -- src/scrapers/cinemas/arzner.test.ts`. For database-backed development, see [local setup and write boundaries](ARCHITECTURE.md#local-development).

**Running a scraper writes to the configured database.** The unified run is operator-initiated. Coverage depends on the venue's booking window and the most recent successful collection. Always check the cinema for changes and seat availability.

## Contributing

For a listing problem, include the cinema, film, London date and time, and a public programme link. For a parser change, add a small regression fixture and test, then document the source in the [playbook](src/scrapers/SCRAPING_PLAYBOOK.md). Leave credentials, raw exports and local run reports out of pull requests.

## Credits

The [MIT licence](LICENSE) covers the code. Programme information comes from venues and listing sources including [L-CUT](https://lcutlondon.com/). Film metadata and artwork come from [The Movie Database](https://www.themoviedb.org/). This product uses the TMDB API but is not endorsed or certified by TMDB.
