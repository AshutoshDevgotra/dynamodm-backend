# Auto-deploy to EC2 (GitHub Actions)

Every push to `master` now deploys automatically: GitHub Actions SSHes into
the EC2 instance, pulls the latest code, builds, restarts the app under pm2,
and checks `GET /health`. If the health check fails, the workflow fails and
prints the last pm2 logs.

You only need to do the one-time setup below. **Never paste your private key
into chat, email, or anywhere except the GitHub secret form.**

---

## 1. Convert your PuTTY key to OpenSSH format

GitHub Actions cannot use a PuTTY `.ppk` file directly.

1. Open **PuTTYgen** on your computer.
2. **Load** your existing `.ppk` key (enter its passphrase if it has one).
3. Menu: **Conversions → Export OpenSSH key** (use the newer format if asked).
4. Save it somewhere private, e.g. `dynamodm-ec2.pem`. You will paste its
   contents into GitHub in step 3, then you can delete the local copy if you
   like — PuTTY keeps using the original `.ppk`.

> If your key has a passphrase, the exported OpenSSH key keeps it, and the
> workflow cannot type it. In PuTTYgen, clear the passphrase fields before
> exporting (or generate a separate passphrase-less key pair just for deploys
> and add its public key to `~/.ssh/authorized_keys` on the instance — that
> is the cleaner option, because you can revoke deploy access without
> touching your own login key).

## 2. Prepare the EC2 instance (one time, via PuTTY)

```bash
# pm2 (process manager the workflow restarts)
npm install -g pm2

# The app directory must be a git clone of this repo, e.g.:
cd ~
git clone https://github.com/AshutoshDevgotra/dynamodm-backend.git
cd dynamodm-backend

# .env must exist here with production values. Required by the app:
#   JWT_SECRET      (32+ characters)
#   ENCRYPTION_KEY  (64 hex chars — generate: openssl rand -hex 32)
#   PORT            (optional, defaults to 3000)
# The deploy aborts before restarting if JWT_SECRET / ENCRYPTION_KEY
# are missing or too weak, so the running app is never killed by a bad .env.

# First start under pm2 (after this, deploys restart it automatically)
npm ci || npm install
npm run build
pm2 start dist/server.js --name dynamodm-backend
pm2 save
pm2 startup   # follow the printed command so pm2 survives reboots
```

Also check the **security group**: inbound port **22 (SSH)** must be open.
GitHub Actions runners come from changing IP addresses, so SSH cannot be
locked to a single IP unless you use a self-hosted runner. Keep key-only
login (disable password auth in `/etc/ssh/sshd_config`:
`PasswordAuthentication no`) since port 22 is reachable.

## 3. Add the four GitHub secrets

Repo → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret        | Value                                                        |
|---------------|--------------------------------------------------------------|
| `EC2_HOST`    | Public IP or DNS of the instance, e.g. `ec2-xx-xx-xx-xx.compute.amazonaws.com` |
| `EC2_USER`    | SSH user, `ec2-user` (Amazon Linux)                     |
| `EC2_SSH_KEY` | Full contents of the exported OpenSSH private key file, including the `-----BEGIN ...-----` and `-----END ...-----` lines |
| `EC2_APP_DIR` | Absolute path of the app clone, e.g. `/home/ec2-user/dynamodm-backend` |

## 4. First run

1. Merge the PR that adds `.github/workflows/deploy-ec2.yml`.
2. Go to the repo's **Actions** tab → **Deploy to EC2** → **Run workflow**
   (manual trigger) to test without pushing code.
3. Watch the log: pull → env check → install → build → pm2 restart →
   health check. Green = deployed.
4. From now on, every push/merge to `master` deploys by itself.

## Rollback

If a deploy breaks production, SSH in with PuTTY and roll back to the
previous commit:

```bash
cd ~/dynamodm-backend          # your EC2_APP_DIR
git --no-pager log --oneline -5   # find the last good commit
git reset --hard <good-commit-sha>
npm ci || npm install
npm run build
pm2 restart dynamodm-backend --update-env
curl http://127.0.0.1:3000/health
```

Note: the next push to `master` will deploy `master` again, so fix or revert
the bad commit on GitHub too (`git revert <sha>` and push).

## Troubleshooting

- **`EC2_SSH_KEY is not a valid OpenSSH private key`** — a `.ppk` was pasted,
  or the key has a passphrase. Redo step 1.
- **SSH timeout** — security group port 22 closed, wrong `EC2_HOST`, or the
  instance's public IP changed after a stop/start (use an Elastic IP to keep
  it stable).
- **Env check abort** — `JWT_SECRET` / `ENCRYPTION_KEY` in the server `.env`
  are missing/weak. Fix `.env` on the instance, re-run the workflow.
- **Health check fails** — the workflow prints `pm2 logs` output; usually a
  missing env var or the app listening on a different `PORT` than `.env` says.
