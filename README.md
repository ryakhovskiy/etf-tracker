# Holdings

A small Go + Next.js app with Google login/signup, SQLite-backed users and refresh tokens, JWT access tokens, and private portfolios with a search-driven stock/ETF picker.

See [Implemented feature facts](docs/feature-facts.md) for the concise agent reference, current provider roles, and implementation status across the feature specs.

## Setup

Requires Go 1.27.3 or newer and Node.js 22.18 or newer (including native TypeScript support for the frontend tests).

1. Create OAuth credentials in Google Cloud Console. Add `http://localhost:8080/auth/google/callback` as an authorized redirect URI.
2. Copy `.env.example` to `.env` and fill in the Google credentials.
3. Start the API:

   ```sh
   cd backend && go run ./cmd/api
   ```

4. Start the web app in a second terminal:

   ```sh
   cd frontend && npm install && npm run dev
   ```

Open http://localhost:3000. Google OAuth handles both new-user signup and returning-user login. Users and hashed refresh tokens are persisted in `DATABASE_PATH` (default: `data/holdings.db`); access and refresh tokens are issued only as HttpOnly cookies.

## Docker deployment

Install Docker Engine with the Compose plugin on the Linux server. From the repository root, copy `.env.example` to `.env` if needed and set your real credentials and public HTTPS URLs, for example:

```dotenv
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
JWT_SECRET=your-random-secret-at-least-32-characters
FRONTEND_URL=https://holdings.example.com
GOOGLE_REDIRECT_URL=https://holdings.example.com/auth/google/callback
```

Generate `JWT_SECRET` with `openssl rand -hex 32` and register the exact `GOOGLE_REDIRECT_URL` in Google Cloud Console. If the public HTTPS URL includes `:9443`, include that port in both URLs above. Keep the other provider settings in `.env` as needed. Compose sets `APP_ENV=production`, `SECURE_SESSION_COOKIE=true`, `PORT=9000`, and the container database path automatically, overriding local development values.

Build both production images and start both containers with one command:

```sh
docker compose up -d --build --wait
```

To build images without starting containers:

```sh
docker compose build
```

Both Dockerfiles use multiple stages. The backend runtime contains the stripped Go binary, CA certificates, and timezone data; migrations and mock market data are embedded in the binary. The frontend runtime contains Node.js, the [Next.js standalone output](https://nextjs.org/docs/app/api-reference/config/next-config-js/output), static assets, and any `public` assets. Build tools, source trees, local `.env` files, and the full development dependency tree are excluded from the final images. Both services run as unprivileged users.

The two containers join the dedicated `holdings-network` bridge network. The frontend listens on container port **9443**, published only on the server's loopback interface as **`127.0.0.1:9443`**, so it is not reachable from the network directly and Docker's port publishing cannot bypass the host firewall. It forwards `/api/*` and `/auth/*` to **`backend:9000`** over that network, so the browser uses the frontend origin for API requests and cookies. The backend listens on **9000** and is accessible only within the Docker network. `NEXT_PUBLIC_API_URL` is compiled as an empty string in the Docker build; no frontend environment file or server-specific image rebuild is needed.

Port 9443 serves **HTTP inside this setup**. Configure your HTTPS reverse proxy to forward the entire public site to `http://127.0.0.1:9443`; the public URLs in `.env` must match the browser-facing HTTPS origin. A port number alone does not enable TLS. The API requires HTTPS URLs and secure cookies in production.

SQLite files persist in the `holdings_holdings-data` named volume at `/app/data`. The volume is initialized with permissions for the backend service user. Existing host databases are not imported automatically; copy any existing database into that volume while the backend is stopped and preserve ownership `10001:10001`. Back up the volume before upgrades. `docker compose down` preserves it; `docker compose down -v` deletes it.

Check service health and logs with `docker compose ps` and `docker compose logs -f`. The frontend starts after the backend health check passes. After pulling source updates, run the same `docker compose up -d --build --wait` command to rebuild and recreate the services.

## Automatic deployment with GitHub Actions

[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml) checks every pull request to `main` and every push to `main`. After a push passes **Backend checks**, **Frontend checks**, and **Browser checks**, **Publish and deploy** publishes both `linux/amd64` images to Docker Hub as `latest`, connects to the server over SSH, and verifies the public service-worker build ID. Merging a PR also pushes to `main` and follows this sequence. **Run workflow** can redeploy the current `main` through the same gate.

Backend checks include `go vet`, unit and race tests, golangci-lint **v2.15.0**, and gosec **v2.30.0**. Frontend checks use Node **22.22.0** for a clean install, unit tests, typecheck, and production build. Browser checks run the responsive Chromium projects on their own dev server, followed by the PWA projects on a freshly built standalone server. All checks use `CI=true` and `MARKETDATA_MODE=mock`; no market-data credentials or Google login are needed. Nothing is published or deployed until all three jobs pass.

The following is a one-time setup. Run local commands on your own machine and server commands in an existing administrative SSH session. Replace every `<placeholder>` with your own value. The server needs Docker Engine, the Compose plugin, the existing application configuration and persistent volume, and an HTTPS public site forwarding to the frontend. GitHub-hosted runners must be able to reach the SSH host and port from the internet; a private LAN address alone will not work.

### 1. Prepare Docker Hub

In Docker Hub, open **Account settings → Personal access tokens**, create a dedicated token with **Read & Write** permissions, and save it for the GitHub setup below. Use an access token, not your Docker Hub password. The account must have push access to these existing repositories:

- `kryakhovskiy/etracker-backend`
- `kryakhovskiy/etracker-frontend`

Only `latest` is published. Both images target `linux/amd64`, matching the x86_64 server. Local `build.sh` remains available for manual use and is not called by Actions.

### 2. Create a dedicated deploy key locally

On your local machine:

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/etracker_deploy -N "" -C github-deploy
cat ~/.ssh/etracker_deploy.pub
```

Use a new filename if that key already exists; do not overwrite another key. `etracker_deploy.pub` is the public half, which goes on the server. `etracker_deploy` is the private half: keep the original private file protected on your machine and supply it only to the GitHub secret `DEPLOY_SSH_KEY`. Do not put it in the repository or copy it to the server. The empty passphrase lets an unattended job use the key; the server restriction below limits what it can do.

### 3. Restrict the key on the server

Log in using your existing administrative access, as the user that normally runs `~/etracker/restart.sh`. Set up that user's SSH directory:

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
chmod u+x ~/etracker/restart.sh
```

Append **one line** to `~/.ssh/authorized_keys`, replacing `AAAA…` with the full public-key data from step 2. Keep any existing administrative keys:

```text
command="cd ~/etracker && ./restart.sh",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA… github-deploy
```

This forces every connection using this key to run the existing restart script, then disconnect. It disallows a terminal and SSH forwarding. Leave `restart.sh` unchanged if it already meets these requirements: it must work without prompts or `sudo` password requests, pull both `latest` images, recreate/start the services, and exit non-zero if any operation fails. A successful SSH exit code must mean the restart succeeded. The deploy user must already have the required Docker permissions. The script is server-local and is not supplied or changed by this repository.

Confirm that the SSH daemon permits public-key authentication (`PubkeyAuthentication yes`) on the public port and that the host firewall and any upstream firewall permit it. On Ubuntu, inspect the effective settings with `sudo sshd -T` and the service with `sudo systemctl status ssh`. Keep your current administrative session open while changing SSH settings. Optional hardening includes disabling password authentication after verifying administrative key access, and applying firewall restrictions or fail2ban appropriate to your server.

### 4. Verify the server host key and test the forced command

On the local machine, set these values once:

```sh
DEPLOY_HOST='<host>'
DEPLOY_PORT='<port>'
DEPLOY_USER='<user>'
ssh-keyscan -p "$DEPLOY_PORT" -t ed25519 "$DEPLOY_HOST" > /tmp/etracker_known_hosts
ssh-keygen -lf /tmp/etracker_known_hosts
```

`ssh-keyscan` retrieves the key but does not establish that it belongs to your server. In the existing trusted server session, obtain the fingerprint independently:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Compare the SHA256 fingerprints. Continue only if they match. The complete `/tmp/etracker_known_hosts` file, including the `[host]:port` prefix for a non-default port, will become `DEPLOY_SSH_KNOWN_HOSTS`. Do not replace strict host verification with `StrictHostKeyChecking=no`.

Test from the local machine. **This executes the real `restart.sh` and restarts the server stack**:

```sh
ssh -T -i ~/.ssh/etracker_deploy \
  -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile=/tmp/etracker_known_hosts \
  -p "$DEPLOY_PORT" "$DEPLOY_USER@$DEPLOY_HOST"
```

It should run the restart script, return success, and close without a shell or prompt. Fix this test before enabling automatic deployment.

### 5. Configure GitHub

In the repository's **Settings → Environments**, create **production**. Under **Deployment branches and tags**, select a branch rule allowing only `main`. Environment branch restrictions enforce this in addition to the workflow's branch check. Required reviewers are optional; enabling them makes each production release wait for approval.

Open the **production** environment's **Environment secrets** and add all seven secrets below. Under **Environment variables**, add `PUBLIC_URL`. Environment secrets are available only to **Publish and deploy**, which declares `environment: production`; pull requests and test jobs receive none of them. Repository secrets of the same names also work, but the environment keeps the production configuration together.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `DOCKERHUB_USERNAME` | Docker Hub account with push access to both image repositories |
| Secret | `DOCKERHUB_TOKEN` | Dedicated Docker Hub Read & Write access token |
| Secret | `DEPLOY_SSH_HOST` | Public SSH hostname or IP, without a scheme |
| Secret | `DEPLOY_SSH_PORT` | Public SSH port, for example `22` |
| Secret | `DEPLOY_SSH_USER` | Server user owning the restricted `authorized_keys` entry |
| Secret | `DEPLOY_SSH_KEY` | Full private deploy key, including BEGIN/END lines and line breaks |
| Secret | `DEPLOY_SSH_KNOWN_HOSTS` | Verified full output file from step 4 |
| Variable | `PUBLIC_URL` | Browser-facing HTTPS site URL, for example `https://<public-host>`, without `/sw.js` |

Alternatively, install the GitHub CLI locally, run `gh auth login`, and run the following from the repository checkout. Secret commands without a file redirection prompt for the value without putting it in the shell command history:

```sh
gh secret set DOCKERHUB_USERNAME --env production
gh secret set DOCKERHUB_TOKEN --env production
gh secret set DEPLOY_SSH_HOST --env production
gh secret set DEPLOY_SSH_PORT --env production
gh secret set DEPLOY_SSH_USER --env production
gh secret set DEPLOY_SSH_KEY --env production < ~/.ssh/etracker_deploy
gh secret set DEPLOY_SSH_KNOWN_HOSTS --env production < /tmp/etracker_known_hosts
gh variable set PUBLIC_URL --env production --body 'https://<public-host>'
```

Create the environment and branch restriction in the UI first. For repository-level secrets instead, omit `--env production`; the same flag must also be omitted for a repository-level variable. Do not copy the application's server configuration or OAuth/provider credentials into these CI secrets.

Recommended: in **Settings → Rules → Rulesets** (or **Branches → Branch protection rules**), protect `main`, require pull requests if appropriate, and require these exact status-check names:

- **Backend checks**
- **Frontend checks**
- **Browser checks**

GitHub may need one workflow run before these checks appear in the selector. Do not require **Publish and deploy** on PRs: it intentionally does not run there. Branch protection prevents accepting a red change; the workflow also gates releases when a direct push is permitted.

### 6. First run, redeployment and rollback

After the setup, push `main` or merge a PR. In **Actions → CI and deployment**, open the run and watch the three gate jobs. **Release eligibility** then checks that the run's SHA is still the current `main` HEAD before it can join the release queue. **Publish and deploy** checks again after acquiring the release lock, builds and pushes both images, invokes the restricted SSH key, and polls the public `/sw.js` every five seconds for up to three minutes. Success requires its exact `const VERSION` to equal the run's full git SHA. A successful container restart alone does not pass this check. Browser failures attach the Playwright HTML report, screenshots, traces, and available standalone-server log for seven days.

The first rollout of this change also includes migration **00019**, which permanently removes duplicate quote rows. Migrations run automatically when the backend starts. This workflow does not create database backups; reverting application code does not restore deleted rows.

To redeploy manually, open **Actions → CI and deployment → Run workflow**, select branch **main**, and run it. The same checks and deployment guard apply. Selecting another branch does not release it.

With `latest` only, roll back by reverting the bad commit on `main`, then push the revert (or merge a revert PR). For example, from an up-to-date local checkout:

```sh
git switch main
git pull --ff-only
git revert <bad-commit-sha>
git push origin main
```

The revert receives a new SHA and passes through the full workflow before replacing `latest` and restarting the server. There are no immutable image tags to select in this setup; a revert is an application rollback, not a database restore.

### Troubleshooting

| Symptom | What to check |
| --- | --- |
| Release waits for approval or is rejected by an environment rule | Confirm `production` exists, allows branch `main`, and has the intended reviewer settings. |
| Successful run says `newer commit on main; skipping`, or release is skipped | Expected when `main` moved while an older run was testing or queued. **Release eligibility** filters stale runs before they enter the queue, so an older slow gate cannot displace a newer pending release; a stale result shows **Publish and deploy** (`release`) as skipped. The in-lock check repeats this after any queue wait and skips privileged steps if main moved again. Both checks fail closed on lookup errors and also apply to manual runs. Follow the current `main` run. |
| A pending release is replaced or canceled | Gate jobs run independently for every main commit. A single `deploy-main` lock covers image publication, SSH restart, and public verification together. GitHub allows one running and one pending job in a concurrency group; a newer pending job may replace the older pending one. Running releases are not canceled. PR checks cancel older checks for that PR. If in the rare case no run deployed the current main HEAD, use **Run workflow** on **main** to retry it through all checks. |
| Host key verification fails | Independently reverify the server fingerprint, host and port, then update `DEPLOY_SSH_KNOWN_HOSTS`. A changed host key needs investigation before replacing the secret. |
| `Permission denied (publickey)` | Check the username, matching key pair, public-key line, file ownership, directory/file modes, and SSH daemon authentication log. The private key secret needs its complete multiline contents. |
| SSH succeeds but release fails | Run the existing restart script through trusted administrative access and inspect its output and Docker permissions. It must not prompt and must propagate failed pulls/starts as a non-zero exit code. |
| Docker Hub 401/denied | Check the username, token expiry, Read & Write permissions, and access to both fixed image repository names. |
| The public SHA check times out | Check `PUBLIC_URL`, DNS, TLS, reverse proxy, server pull/recreate logs, and the public `/sw.js`. A CDN must respect its no-cache headers. It must serve the expected SHA, rather than an old image or an access/login page. A private site access challenge must allow this endpoint to be fetched by Actions. |
| One image push fails after the other succeeds | The server restart is skipped, but one `latest` tag may already have changed. Fix the push failure and rerun the current main workflow to publish a matching pair before any manual restart. |
| A gate is red | Open its log first. Fix the failing test, typecheck, lint or browser issue; the release cannot bypass the gate. |

The workflow and local checks cannot verify Docker Hub access, GitHub environment settings, public SSH reachability, or the real server restart until this setup is complete and the first real Actions run executes.

## Database migrations

The API applies pending [Goose](https://pressly.github.io/goose/documentation/provider/) migrations before accepting requests. SQL migrations live in [backend/internal/database/migrations](./backend/internal/database/migrations) and are embedded into the binary. Goose records applied versions in `goose_db_version`; restarting the API does not reapply them. Add a new numbered SQL file with `-- +goose Up` and `-- +goose Down` sections for each schema change, then rebuild the API. Do not edit already applied migrations.

The initial migration adopts the previous schema without deleting users. The session migration invalidates existing sessions because legacy refresh tokens do not record their family history; users must sign in again once after upgrading. Back up the database before upgrading. Run only one API instance against a database file and keep its directory writable only by the service owner.

## Sessions and production

Set `APP_ENV=production`, `SECURE_SESSION_COOKIE=true`, HTTPS frontend/callback URLs, Google credentials, and an explicit random `JWT_SECRET` of at least 32 characters. Generate a secret with `openssl rand -hex 32`; the development fallback and example placeholder are rejected in production. Frontend and API must share the same site (for example `app.example.com` and `api.example.com`) because session cookies use `SameSite=Strict`.

Access tokens expire after 15 minutes and are checked against server-side sessions on every request. Sessions expire at most 30 days after login. Logout and refresh-token replay revoke the whole session immediately, including its access tokens. Storage failures return 503; failed logout preserves cookies so the user can retry. The frontend serializes refresh and logout across tabs with Web Locks where available, with a same-tab fallback queue.

Run backend checks from [backend](./backend): `go test ./...`, `go vet ./...`, and `go run golang.org/x/vuln/cmd/govulncheck@latest ./...`. Run `CGO_ENABLED=1 go test -race ./...` where a C compiler is available.

Run frontend checks from [frontend](./frontend): `npm ci`, `npm test`, `npm run typecheck`, `npm run build`, and `npm audit`. The frontend uses patched Next.js 16 and React 19; the obsolete `next lint` command was replaced with a type-check script. See the [Next.js upgrade guide](https://nextjs.org/docs/app/guides/upgrading/version-16) for framework changes.

## Portfolios and instruments

Signed-in users can create, rename, delete, and open their own portfolios. The portfolio picker searches a seeded instrument catalog by name, ticker, ISIN, or WKN after three characters. Select instruments and add them in one atomic batch. Portfolio membership removal is currently available through the API only.

New Goose migrations create the portfolio tables and seed 21 stocks and ETFs. Every SQLite connection enables foreign keys; portfolio deletion cascades to its items. All `/api/portfolios` and `/api/instruments/search` routes require a valid session and hide other users’ portfolios with 404 responses.

Optional positive integer environment variables `MAX_USERS` (10), `MAX_PORTFOLIOS_PER_USER` (10), and `MAX_ITEMS_PER_PORTFOLIO` (30) override the defaults at API startup. Count checks and inserts use `BEGIN IMMEDIATE` transactions. Existing users can still sign in when signups are full. Add-item requests accept at most 30 ids per batch, including when the configured portfolio capacity is higher.

`SEARCH_ONLINE_DELAY_MS` (default `1000`, allowed 0–10000) is the pause after the last keystroke before the search box starts the online search by itself. The backend serves it, with the 3-character minimum, at `GET /api/config/search`, so changing it needs a backend restart but no image rebuild.

Frontend tests include DOM interaction tests for portfolio limits, search cancellation, keyboard selection, and batch adds. Run them with `npm test` from [frontend](./frontend).

## CSV imports

Each portfolio has an **Import** tab for CSV and text files up to 1 MB and 5,000 data rows. The defaults read German Excel exports: semicolon delimiter, comma decimals, dot thousands separators, euro suffixes, and `DD.MM.YYYY` dates. Encoding detection accepts valid UTF-8 (including BOM) and otherwise uses Windows-1252. Reference files in both encodings live in [testdata/import](./testdata/import).

Configure column mappings and parsing, review and edit the paginated preview, and decide whether to skip or import duplicates. Amount means units; Total € means money invested. Editing units or price recalculates the total; editing total recalculates units. A mismatch from the broker's original total is a warning. Known instruments are added to the portfolio automatically; unknown instruments require a valid ISIN. Imports obey the portfolio item limit and create one CSV transaction per date, preserving each row's units, price, and total.

Configuration is saved per user in SQLite, either explicitly with **Save configuration** or atomically with a successful import. Files are never persisted. The import transaction creates instruments, portfolio items, transactions, and settings together; any failure rolls everything back. Migration 6 adds the settings table and instrument source.

Authenticated endpoints are `GET/PUT /api/users/me/csv-settings`, `POST /api/portfolios/{id}/imports/parse` (multipart file and settings), `/imports/validate` (JSON rows), and `/imports` (JSON rows and settings). Parse and validation responses include a `revision`; send that revision with the final import to confirm the exact validated result. A changed result returns `409 IMPORT_STALE` with a fresh `error.preview` for review. JSON numbers are decimal strings with dot separators; dates use `YYYY-MM-DD`.

## Prices, symbol linking and FX

On the **Transactions** tab, link each instrument to an Alpha Vantage listing, select rows, then use **Fetch prices**. The estimate shows the maximum AV request cost before starting a background job. Fetching is available for today or the previous weekday in Europe/Berlin. Applying a quote preserves the invested total and recalculates units. Quotes fetched today are shared across users; a shared non-EUR quote is re-converted at the ECB rate for each job's transaction date without another AV request, so every line uses the FX of its own date. Saved quote defaults compete with purchase prices by their trading dates.

`MARKETDATA_MODE=mock` (the default) uses embedded AV and FX fixtures without network access, so searches only find the fixture listings (e.g. "SAP", "tesco"). Set `MARKETDATA_MODE=live` to call `https://www.alphavantage.co/query?function=SYMBOL_SEARCH&keywords=…&apikey=…` and `function=GLOBAL_QUOTE&symbol=…`; live mode requires `ALPHAVANTAGE_API_KEY`. The public `demo` key only answers Alpha Vantage's example queries (e.g. keywords `tesco`); other queries return a notice that is reported as `UPSTREAM_ERROR`. The default AV limits are 5/minute, 25 per rolling 24 hours globally, and 10 per user; configure them with `AV_MAX_PER_MINUTE`, `AV_MAX_PER_DAY`, and `AV_MAX_PER_USER_PER_DAY`. SQLite stores reservations and provider backoff across restarts. Calls queue through a single worker; failed calls still consume budget. `AV_LIMIT_BACKOFF` defaults to `1h`. API keys stay on the server and provider errors never expose their request URLs.

Yahoo price requests run in parallel: `YAHOO_MAX_CONCURRENCY` (default `10`) caps the requests in flight and `YAHOO_MIN_INTERVAL` (default `0s`) is the minimum gap between request starts; `YAHOO_MAX_CONCURRENCY=1` with `YAHOO_MIN_INTERVAL=300ms` restores one request at a time. Alpha Vantage stays sequential.

Non-EUR quotes use ECB rates from Frankfurter, independently of AV quota. `FRANKFURTER_BASE_URL` defaults to `https://api.frankfurter.dev/v2`; `FX_PROVIDER` defaults to `ECB`. Publications are stored permanently, with the latest available rate on or before the transaction date accepted for at most seven calendar days. London pence listings use GBP rates after dividing prices by 100. Committing an unchanged quoted price preserves its original price, currency, rate, and publication date. Unlinking deletes cached quotes while retaining committed transaction details.

Authenticated routes include `GET /api/market-data/budget`, `GET /api/portfolios/{id}/price-fetch/estimate`, `POST /api/portfolios/{id}/price-fetch-jobs`, and `GET /api/price-fetch-jobs/{jobId}`. Jobs belong to their initiating user and expire after one hour. Successful quotes are saved immediately. If the API restarts, the UI reports the interruption and reloads the prices already saved. Symbol linking uses `GET /api/instruments/{id}/av-symbol/search?q=` and `PUT/DELETE /api/instruments/{id}/av-symbol`. Alpha Vantage searches symbols and names, not ISINs or WKNs, so the Link dialog pre-fills an editable search term: the ticker without a Yahoo-style exchange suffix (`ISPA.DE` → `ISPA`), or the fund name without share-class words when the ticker is an ISIN/WKN. ISIN/WKN terms are rejected before spending a request. In mock mode, searches only match the small embedded fixture. The instrument picker offers an explicit, quota-bearing AV keyword search only after OpenFIGI returns no results or fails.


## Dashboard performance and current value

The Dashboard shows total invested, holdings valued at purchase prices, and purchase-price performance in EUR. **Fetch current value** estimates the AV cost before starting the existing price-fetch job for today in Europe/Berlin. Fresh shared quotes are free; when the daily budget is insufficient, instruments with the highest holdings value at purchase prices are fetched first. Progress and the next available request time appear beside the figures.

Current value and performance are rebuilt from stored quotes on every dashboard load. Each held instrument uses its newest quote unless its latest purchase is newer, in which case it uses that purchase price. A partial badge lists fallback instruments and reasons. No current figures appear until at least one instrument uses a quote. The figures include quote dates and fetch time; a dashed chart extension appears only when the newest quote date is after the last transaction. Fetching from either tab refreshes the mounted views, while transaction fields with edited prices retain those edits.

`GET /api/portfolios/{id}/performance` retains its historical fields and adds `atPurchase` and nullable `current` valuations, including per-instrument sources and FX provenance. Values and percentages use exact arithmetic with half-up rounding; percentages are null for zero investment. Price-fetch job requests accept optional `priority: "HOLDINGS_VALUE"` to order held instruments by their purchase-price value. No new database tables are required.

## Dividend calendar

The **Dividends** tab shows a 12-month calendar per year, from the year of the portfolio's first transaction through next year (`‹ ›`, the year stays in the URL as `?year=`). Every item currently in the portfolio contributes its dividends, placed in the month of their **pay-date**. Yahoo only provides ex-dates, so the pay-date is estimated: ex-date + the instrument's **pay-date delay** (0–90 days, set per user and instrument under **Manage items → In the portfolio**, default 0, one value across all of the user's portfolios), moved forward to the next German working day (weekends and the nine nationwide public holidays; regional holidays are not considered). A payment can therefore land in the next month or the next year. A dividend that goes ex in one month and is paid in a later one also appears, faded, as an ex-date marker in its ex-date month; markers are not counted in any total. Received means the pay-date has passed; everything else is Expected. Amounts are gross and in EUR: the per-share amount in the listing currency times the ECB rate of the latest publication on or before the pay-date (the latest rate while the pay-date is in the future; pence listings use GBP ÷ 100), rounded to 4 decimals; totals multiply that by the units held from lines traded **before** the ex-date and round half-up to cents. Yield is the per-share amount divided by the close of the last trading day before the ex-date. A past event with no units held is shown as "not held" with 0,00 €; a currency the ECB does not publish shows "–" with a reason.

Below the calendar a bar chart shows 24 stacked bars: per month, the dividends going ex (translucent grey, one shade per instrument) and the payments (the dashboard's instrument colors; expected payments hatched), one segment per dividend. Hovering, focusing or tapping a segment highlights it and shows its details. The pay-date logic lives in the backend (`marketdata.PayDate`) so it can be refined without frontend changes.

Future months show forecasts: every actual event of the last 365 days repeats every 12 months, unless the date is not after today or an actual event lies within ±20 days. Forecasts use current units, the latest ECB rate and the latest close, and carry the ex-date they are based on.

Dividend events, closes and the listing currency come from Yahoo Finance (one chart request with `events=div` per instrument, no fallback provider) and are cached in `dividend_events` / `dividend_sync` (migration 13), shared by all users. Opening the tab renders the cache at once and syncs, in the background, instruments never synced, synced more than 7 days ago, or synced from a later date than the portfolio needs (1 January of the year before its first transaction). Later syncs refetch from 400 days before the last sync, upsert corrected amounts and delete events that disappeared from the covered range. **Refresh dividends** syncs every item. A failed instrument keeps its cached data and appears in an error banner. A `429` from Yahoo lets the requests in flight finish; the instruments that have not started fail with the rate-limit message without a request. FX publications for all needed dates load with one Frankfurter time-series request per currency, and the calendar requests the currencies concurrently.

Authenticated endpoints: `GET /api/portfolios/{id}/dividends?year=` (400 `INVALID_YEAR` outside the bounds), `POST /api/portfolios/{id}/dividend-sync` with optional `{"scope":"ALL"|"STALE"}` → `202 {jobId}` (`409 SYNC_RUNNING` with the running `jobId` while one runs for the portfolio; the instruments are fetched in parallel, at most `YAHOO_MAX_CONCURRENCY` requests at once, and finish in any order), and `GET /api/dividend-sync-jobs/{jobId}[?since=<version>]` → `{status, done, total, items, version}`. The job `version` is an integer that starts at 1 and grows with every change (an item finishing, `DONE`); with `?since=N` the request is answered at once if `version > N` or the job is `DONE`, and otherwise waits up to 10 s for a change (long polling, the same contract as the price jobs; a malformed `since` is `400 VALIDATION_ERROR`). The UI re-requests with the last `version` and reloads the calendar when the job is done. Each entry carries `exDate`, `payDate`, `payDateShifted`, `payDelayDays` and `paid`; each month has `entries`/`total` (payments) and `exEntries`/`exTotal` (ex-date markers). `GET /api/portfolios/{id}/items` lists the portfolio's items with their latest stored quote (EUR, no provider call) and the user's delay; `PUT /api/users/me/instruments/{instrumentId}/pay-delay` with `{"payDelayDays":0..90}` stores it (`instrument_pay_delays`, migration 14; 404 for instruments not in any of the user's portfolios).
