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

## Database migrations

- The API applies pending [Goose](https://pressly.github.io/goose/documentation/provider/) migrations before accepting requests. 
- SQL migrations are in [backend/internal/database/migrations](./backend/internal/database/migrations) and are embedded into the binary. 

## Sessions and production

- Set `APP_ENV=production`, `SECURE_SESSION_COOKIE=true`, HTTPS frontend/callback URLs, Google credentials, and an explicit random `JWT_SECRET` of at least 32 characters.
- Generate a secret with `openssl rand -hex 32`; 
- The development fallback and example placeholder are rejected in production. Frontend and API must share the same site (for example `app.example.com` and `api.example.com`) because session cookies use `SameSite=Strict`.
