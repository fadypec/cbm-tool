# CBM Facility Explorer

Extracts structured data from BWC Confidence-Building Measure (CBM) PDF submissions
and serves it via a REST API + interactive web dashboard.

## Commands

```bash
# Activate venv (always required)
source .venv/bin/activate

# Extraction pipeline (run in order)
python3 scripts/01_catalogue.py --skip-download   # check for new entries
python3 scripts/01_catalogue.py                    # download new PDFs
python3 scripts/02_extract_text.py                 # OCR + text extraction
python3 scripts/03_segment_forms.py                # split into form sections
python3 scripts/04_extract_structured.py           # Form A1 (research facilities)
python3 scripts/04_extract_structured.py --form-g  # Form G (vaccine facilities)
python3 scripts/04_extract_structured.py --form-a2 # Form A2 (defence programmes)
python3 scripts/04_extract_structured.py --form-f  # Form F (past programmes)
python3 scripts/04_extract_structured.py --form-e  # Form E (legislation)
python3 scripts/05_assemble_output.py              # build all CSVs/JSON

# Database
export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
bash db/migrate.sh                                 # apply migrations to LOCAL database
DATABASE_URL="$SUPABASE_URL" bash db/migrate.sh    # apply migrations to PRODUCTION (Supabase)
python3 scripts/06_load_database.py --dry-run      # preview which new documents would be added
python3 scripts/06_load_database.py                # add new documents only (incremental, safe)
python3 scripts/07_geocode.py                      # geocode rows with no geom yet
python3 scripts/06_load_database.py --full         # DESTRUCTIVE wipe + rebuild (asks to type 'wipe')
python3 scripts/dedup_entities.py --apply          # only straight after a --full rebuild

# Annual update (runs full pipeline interactively)
bash scripts/annual_update.sh

# API + dashboard
uvicorn api.main:app --port 8000 --reload
# Then open http://localhost:8000

# Tests (mocked database: no PostgreSQL needed)
pytest tests -q
```

## Architecture

```
cbm-tool/
├── scripts/          01–07: extraction pipeline
│   ├── dedup_entities.py   entity merges keyed on 05's IDs (only after 06 --full)
│   └── annual_update.sh    interactive pipeline runner for annual updates
├── api/
│   ├── main.py       FastAPI app: REST endpoints + serves dashboard/
│   └── bwc_membership.json  BWC signatories / non-parties shown on the map (review yearly)
├── dashboard/
│   ├── index.html
│   └── static/       app.js, style.css, countries.geojson (choropleth base)
├── db/
│   └── migrations/   001–026 SQL migrations (applied via db/migrate.sh)
├── data/
│   ├── raw_pdfs/
│   ├── extracted_text/
│   ├── segmented/
│   ├── structured/   per-document JSON from script 04
│   └── output/       final CSVs/JSON
├── Dockerfile        Railway deployment (CMD uses $PORT env var)
├── requirements-api.txt   API-only deps (used in Docker)
└── requirements.txt       full dev deps (includes OCR tools)
```

## Key technical facts about CBM documents

CBM PDFs are submitted annually by BWC states parties. The 2011 revised
template (used from 2012 onwards) has these forms:
- Form 0: Cover page with "nothing to declare" table
- Form A Part 1: Research centres and laboratories (PRIORITY)
- Form A Part 2: National biological defence programmes
- Form B: Outbreaks (deferred — free-text, no use case)
- Form C: Publications
- Form E: Legislation
- Form F: Past offensive/defensive programmes
- Form G: Vaccine production facilities (PRIORITY)

Form A Part 1 facility entries use numbered fields 1–7 (name, org, address,
financing, containment units + size, highest BSL if no max-containment, activity/organisms).
Multiple facilities appear sequentially, each restarting at field 1.

Primary PDF source: bwc-cbm.un.org — public JSON search API (no auth required)
  - Enumerate: POST https://bwc-cbm.un.org/api/search/ with {from, size, search:"", filter:{country:[]}}
  - Download: POST https://cms-bwc-cbm.un.org/api/getDocument with {reportId: <int>, language: null}
  - 517 public records; China/France/Russia/India absent (restricted — not a pipeline failure)
  - bwcimplementation.org is dead (empty HTML, JS-rendered) — do not use

## API (api/main.py)

FastAPI + psycopg2 ThreadedConnectionPool (1–10 connections). The pool is
initialized in a lifespan context manager and accessed via `cursor()` /
`cursor_write()` context managers.

Key endpoints:
- `GET /health` — lightweight healthcheck (no DB), used by Railway
- `GET /api/stats` — global summary counts
- `GET /api/countries` — all submitting countries
- `GET /api/country/{iso3}` — compliance history + facility list
- `GET /api/map/facilities` — GeoJSON for choropleth (A1)
- `GET /api/map/compliance[/{form}]` — per-country submission rates
- `GET /api/search?q=` — facility search (max 400 chars)
- `GET /api/entity/{id}` — canonical facility history
- `POST /api/natural-query` — AI facility search (rate-limited 10/min)
- `GET /api/bwc-membership` — signatories / non-parties, read from `api/bwc_membership.json`
- `POST /api/entity/{id}/flag/{year}` — flag for review (requires X-Review-Key)
- `GET /api/flagged` — review queue (requires X-Review-Key)
- `GET /metrics` — request counters (requires X-Review-Key)

Security: CSP, X-Frame-Options, HSTS-compatible headers via SecurityHeadersMiddleware.
Rate limiting via slowapi, keyed on Railway's X-Real-IP header (rightmost X-Forwarded-For
only as a fallback: on Railway it is not one stable value per visitor);
the three cached map layers allow 120/min per address. Ten wrong review keys from
one address lock it out for 15 minutes. Request bodies over 10 KB get 413.
The pool asks for a 10 s statement_timeout (DB_STATEMENT_TIMEOUT_MS).
The response cache is keyed on the parameters each endpoint uses and capped at 64 entries.
AI-search questions are not written to the log (only their length and classified type).
Docs disabled in production (set ENVIRONMENT=dev to enable /api/docs).

## Database (PostgreSQL 17 + PostGIS)

12 data tables: `documents`, `facilities`, `facility_years`, `vaccine_facilities`,
`vaccine_facility_years`, `defence_programmes`, `defence_facilities`,
`defence_entities`, `past_programmes`, `legislation`, `form_compliance`,
`outbreaks` (Form B; not served by the API), plus `schema_migrations`
(created by db/migrate.sh to record applied migrations).

Geom columns on `facility_years` + `defence_facilities` (EPSG:4326, Nominatim geocoding).
Script 06 is incremental by default: it adds only documents missing from the DB,
matching new rows to existing entities by name (05's fuzzy rules) or giving them
fresh IDs that never reuse retired ones. Existing rows, the manual corrections in
migrations (014–018, 024, 026), entity merges and geocodes are never touched. `--full` rebuilds
from the CSVs and reverts all of that (geocodes restored by document + facility name).

Entity resolution: Union-Find within-country on `facility_name` using rapidfuzz
token_sort_ratio ≥ 85. Canonical IDs: `{ISO3}_{N:03d}`.

## Deployment

- **Production**: Railway (Amsterdam) — auto-deploys from GitHub `main`
- **Database**: Supabase PostgreSQL (EU West / Ireland) — connection string in `.env` as `SUPABASE_URL`
- **Env vars required**: `DATABASE_URL`, `ANTHROPIC_API_KEY`, `REVIEW_API_KEY`
- **Healthcheck**: Railway checks `GET /health` (set in Railway service settings)
- **Port**: Dockerfile CMD uses `${PORT:-8000}`; Railway injects `$PORT`

## Database deployment workflow (CRITICAL)

**Database changes must be applied to both local AND Supabase, just as code changes are pushed to GitHub.**

After writing any new migration file in `db/migrations/`:

```bash
export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
# 1. Apply locally
bash db/migrate.sh
# 2. Apply to production
DATABASE_URL="$SUPABASE_URL" bash db/migrate.sh
```

`SUPABASE_URL` is set in `.env` (gitignored). Never skip the production step.

**Before running any migration that DELETEs or TRUNCATEs rows on production:**
1. State exactly what will be deleted and how many rows
2. Get explicit confirmation before proceeding
3. Consider taking a Supabase backup first (Dashboard → Database → Backups)

## Dashboard (dashboard/)

Leaflet 1.9 + Bootstrap 5 (CDN), plain JS (no build step).
Choropleth loaded from `/static/countries.geojson`.
Colours: CLTR design-system tokens, set once per theme as named variables at the top of
`static/style.css` (no colours in app.js). BSL levels are an ordered light-to-dark ramp,
BSL-4 larger and ringed; defence markers are squares, vaccine markers diamonds.
Fonts: Google substitutes imported at the top of style.css (allowed in the CSP in api/main.py).
Choropleth styles are module-level constants (CHORO_STYLE_*) in app.js.

## Extraction model

`claude-sonnet-5-5` with server-side fallback (`scripts/model_config.py`), MAX_TOKENS=16000 (includes thinking), CHUNK_MAX_CHARS=4000,
RATE_LIMIT_DELAY=10s (≤6 RPM). `parse_json_response` returns `dict | None`.

## Data safety

**Always ask for explicit confirmation before any operation that could overwrite or delete existing data.** This includes:
- Running `python3 scripts/06_load_database.py --full` or `--table` (truncates and reloads; reverts corrections)
- Running the default incremental `06_load_database.py` against Supabase (run `--dry-run` first and show the output)
- Running `python3 scripts/dedup_entities.py --apply` (rewrites canonical IDs)
- Any SQL `DELETE`, `TRUNCATE`, or `UPDATE` that touches more than a handful of rows
- Any migration that deletes data before applying it to Supabase (state row count, get confirmation)
- Any pipeline step that overwrites files in `data/structured/` or `data/output/`

Before proceeding, state what data will be affected and wait for an explicit "yes, go ahead".

## Gotchas

- **Script 04 is incremental**: skips documents whose output JSON already exists.
  Use `--force` to re-extract. Re-run script 05 after any re-extraction.
- **dedup_entities.py**: its merge lists use script 05's positional IDs, so only run
  it straight after `06_load_database.py --full`, never after an incremental load.
- **PostgreSQL PATH**: Homebrew pg17 requires `export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"`.
- **China/France/Russia/India** have no public CBM data — this is expected, not a bug.
- **Year regex** in 01_catalogue.py uses `(?<!\d)(20\d{2})(?!\d)` not `\b`
  (underscore counts as `\w` so `\b` fails on filenames like `GBR_2023.pdf`).
- **OCR correction** (script 02): every page is sent to Claude for error correction
  after Tesseract. Use `--correct-ocr` flag to backfill already-OCR'd docs.
- **Form E**: no truncation (`FORM_E_MAX_CHARS = None`) because some countries use
  literal "Yes/No" strings requiring full law listings for inference.
- **Non-English docs**: French (26), Russian (7) use char-split fallback in script 04.
- **Geocoding**: ~2 hrs for a full run; 97.3% match rate (191 no-address skips).
