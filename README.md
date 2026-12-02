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

## Automatic deployment with GitHub Actions

- [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml) triggers on pull requests targeting main, pushes to main (including PR merges), and manual runs.
- **Backend checks**, **Frontend checks**, and **Browser checks** run in parallel. 
- **Release eligibility** requires all three checks to pass and the commit to still be the current main commit.
- **Publish and deploy** rechecks the commit, then:
  - Publishes the backend and frontend linux/amd64 images to Docker Hub as latest.
  - Connects to the server over SSH to trigger the restart.
- Checks **PUBLIC_URL** up to 60 times, with a 0.5-second pause between attempts.

### 1. Prepare Docker Hub

In Docker Hub, 
- **Account settings → Personal access tokens**, create a dedicated token with **Read & Write** permissions, and save it for the GitHub setup below. 

- `kryakhovskiy/etracker-backend`
- `kryakhovskiy/etracker-frontend`

Only `latest` is published. Both images target `linux/amd64`, matching the x86_64 server. 

### 2. Create a dedicated deploy key locally

On your local machine:

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/etracker_deploy -N "" -C github-deploy
cat ~/.ssh/etracker_deploy.pub
```

- `etracker_deploy.pub` goes on the server
- `etracker_deploy` goes to the GitHub secret `DEPLOY_SSH_KEY`. 

### 3. Restrict the key on the server

Log in using your existing administrative access, as the user that normally runs `~/etracker/restart.sh`. Set up that user's SSH directory:

```sh
sudo adduser --disabled-password ghdep
sudo chown ghdep:ghdep /opt/etracker/restart.sh
sudo chmod 750 /opt/etracker/restart.sh
sudo vi /etc/ssh/sshd_config
```
add the following config:

```sh
Match User ghdep
    ForceCommand /opt/etracker/restart.sh
    AllowTcpForwarding no
    X11Forwarding no
```

```sh
sudo systemctl restart ssh
mkdir -p /home/ghdep/.ssh
sudo chmod 700 /home/ghdep/.ssh
sudo chown ghdep:ghdep /home/ghdep/.ssh
sudo vi /home/ghdep/.ssh/authorized_keys
```
add the public key to the `/home/ghdep/.ssh/authorized_keys`
```sh
sudo chown ghdep:ghdep /home/ghdep/.ssh/authorized_keys
sudo chmod 600 /home/ghdep/.ssh/authorized_keys
```

### 4. Verify the server host key and test the forced command

On the local machine, set these values once:

```sh
DEPLOY_HOST='<host>'
DEPLOY_PORT='<port>'
DEPLOY_USER='<user>'
ssh-keyscan -p "$DEPLOY_PORT" -t ed25519 "$DEPLOY_HOST" > /tmp/etracker_known_hosts
cat /tmp/etracker_known_hosts
```

 The content of `/tmp/etracker_known_hosts` file, including the `[host]:port` prefix for a non-default port, goes to `DEPLOY_SSH_KNOWN_HOSTS`. Do not replace strict host verification with `StrictHostKeyChecking=no`.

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

1. **Settings → Environments**, create **production**. 
2. **Deployment branches and tags**, select a branch rule allowing only `main`.
3. Open the **production** environment's **Environment secrets** and add all seven secrets below. 
4. Under **Environment variables**, add `PUBLIC_URL`. Environment secrets are available only to **Publish and deploy**, which declares `environment: production`; pull requests and test jobs receive none of them. 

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

5. Recommended: in **Settings → Rules → Rulesets** (or **Branches → Branch protection rules**), protect `main`, require pull requests if appropriate, and require these exact status-check names:

- **Backend checks**
- **Frontend checks**
- **Browser checks**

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

- The API applies pending [Goose](https://pressly.github.io/goose/documentation/provider/) migrations before accepting requests. 
- SQL migrations are in [backend/internal/database/migrations](./backend/internal/database/migrations) and are embedded into the binary. 

## Sessions and production

- Set `APP_ENV=production`, `SECURE_SESSION_COOKIE=true`, HTTPS frontend/callback URLs, Google credentials, and an explicit random `JWT_SECRET` of at least 32 characters.
- Generate a secret with `openssl rand -hex 32`; 
- The development fallback and example placeholder are rejected in production. Frontend and API must share the same site (for example `app.example.com` and `api.example.com`) because session cookies use `SameSite=Strict`.
