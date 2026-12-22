# Running it online

This is a recipe for one restaurant on one small Linux server (a VPS), reachable over HTTPS on its own domain.
It assumes Ubuntu 24.04 and a domain whose DNS points at the server. Adapt the names to your setup.

```
Phones / tablets ──HTTPS──▶ Caddy (ports 80/443, automatic certificates) ──▶ app on 127.0.0.1:3000 ──▶ data/
```

## 1. Server basics

```bash
sudo apt update && sudo apt upgrade -y
sudo adduser --system --group --home /opt/restaurant-ordering restaurant
sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
```

Install **Node.js 22 LTS** (from nodejs.org or your distribution's Node 22 packages) and keep the server on that
major version. The app uses Node's built-in SQLite module, which can change between major versions: run
`npm test` before moving to a new major version.

## 2. The app

```bash
sudo -u restaurant git clone <repository URL> /opt/restaurant-ordering   # or copy a release archive there
cd /opt/restaurant-ordering
sudo -u restaurant npm ci --omit=dev
sudo -u restaurant mkdir -p data   # the service may only write here, so it must exist before the first start
```

Install the service (`restaurant-ordering.service` in this folder), then start it:

```bash
sudo cp deploy/restaurant-ordering.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now restaurant-ordering
sudo systemctl status restaurant-ordering
```

The service sets these environment variables:

| Variable | Value here | Meaning |
|---|---|---|
| `PORT` | `3000` | port the app listens on |
| `HOST` | `127.0.0.1` | only Caddy can reach the app; nothing else on the internet can |
| `TRUST_PROXY` | `loopback` | the app reads the visitor's real address from Caddy (needed for the rate limits). Use `loopback` or the proxy's own address. A number counts proxies and must equal the real number exactly (`1` for Caddy alone): a higher number lets visitors fake their address. Trust-everyone values (`true`, `0.0.0.0/0`) stop the app at start |
| `DATA_DIR` | unset (`./data`) | where the database, uploads and backups live |

## 3. First sign-in, before the site is public

The default owner password is public, so whoever opens the owner page first could set their own. Do the first
sign-in **before** Caddy makes the site reachable, through an SSH tunnel from your own computer:

```bash
ssh -L 3000:127.0.0.1:3000 <you>@<server>
```

Open `http://localhost:3000/owner` on your computer, sign in with the default password from the main README, and
set a new owner password and kitchen PIN. Nothing else works until this is done. Then close the tunnel.

## 4. HTTPS with Caddy

Install Caddy (see caddyserver.com, "Install"), then put this folder's `Caddyfile` in `/etc/caddy/Caddyfile`
with your domain instead of `order.example.com`, and reload:

```bash
sudo systemctl reload caddy
```

Caddy gets and renews the certificate on its own and passes the live-update connections (WebSockets) through.
Then open `https://<your domain>/owner`, and in **Settings → Public address used in QR codes** enter
`https://<your domain>` and print the table codes.

## 5. Backups

- **In the app:** at the end of every business day the app writes `data/backups/restaurant-<date>.db` and keeps
  the newest 14. `npm run backup` makes one immediately.
- **Off the server (do this too):** a backup on the same disk doesn't survive a lost server. Copy
  `data/backups/` **and** `data/uploads/` (menu photos, logo) to somewhere else every day, for example with
  `rclone` or `restic` to cloud storage, or `rsync` to another machine, from a daily cron job or systemd timer.
  Test a restore once.

### Restore

```bash
sudo systemctl stop restaurant-ordering
cd /opt/restaurant-ordering/data
sudo -u restaurant cp restaurant.db restaurant.db.before-restore
sudo -u restaurant rm -f restaurant.db-wal restaurant.db-shm
sudo -u restaurant cp backups/restaurant-<date>.db restaurant.db
sudo systemctl start restaurant-ordering
```

## 6. Updating

These steps apply to an install set up with sections 1–5 of this guide: the app listens on `127.0.0.1` only
(`HOST=127.0.0.1` in `/etc/systemd/system/restaurant-ordering.service`) and the firewall allows only SSH, 80 and 443.
Check that first. An install set up some other way (for example `npm start` on a public address) is **not** closed by
stopping Caddy: set it up with sections 1–5 before updating it.

```bash
grep HOST /etc/systemd/system/restaurant-ordering.service   # must show HOST=127.0.0.1
sudo ufw status                                             # only OpenSSH, 80 and 443 allowed
```

The site is closed for the minute an update takes. That matters for one case: an install from before
first-sign-in setup existed, which still uses the default password or PIN, comes back in first-time setup, and
while it is in setup **anyone** who reaches `/owner` could complete it. So the site opens again only after you have
looked at the owner page yourself.

```bash
sudo systemctl stop caddy                     # 1. close the site
cd /opt/restaurant-ordering
sudo -u restaurant npm run backup             # 2. backup
sudo -u restaurant git pull                   # 3. new version (or unpack the new release)
sudo -u restaurant npm ci --omit=dev
sudo systemctl restart restaurant-ordering    # 4. start it
```

5. On your computer, open a tunnel: `ssh -L 3000:127.0.0.1:3000 <you>@<server>`, then open
   `http://localhost:3000/owner`.
   - If the page doesn't load, the app didn't start: check `sudo journalctl -u restaurant-ordering -n 50` and fix
     that first. **Keep the site closed.**
   - If it shows **First-time setup**, sign in with the default password, set a new password and kitchen PIN.
   - If it shows the normal sign-in, setup isn't needed.
6. Only then open the site again:

```bash
sudo systemctl start caddy
```

A kitchen PIN set earlier with 4 or 5 digits keeps working; set a 6–8 digit one in **Settings → Security**.

Database changes run by themselves at start (the schema is versioned). An app older than the database refuses
to start, so a downgrade needs the backup taken before the update.

Before the first update of an install that has been in use, this read-only check lists orders left in an odd state
by an earlier version (paid orders that were later reopened or cancelled). It changes nothing:

```bash
sqlite3 -readonly data/restaurant.db "SELECT COUNT(*) FROM orders WHERE payment_status='paid' AND status IN ('pending','cooking','cancelled');"
```

## 7. Logs

```bash
journalctl -u restaurant-ordering -f
```
