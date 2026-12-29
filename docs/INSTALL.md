# Installing

This sets up the server, the plugin and an empty synced vault. **To bring in
notes you already have, do steps 1 to 3 and go on with
[MIGRATE.md](MIGRATE.md).**

You need Docker on the server, and a reverse proxy that serves HTTPS.

## 1. Start the server

Put [docker-compose.yml](../docker-compose.yml) in a folder of its own, e.g.
`/srv/vaultd`, and start it there:

```bash
mkdir -p data secrets
sudo chown -R 10001:10001 data secrets  # the user vaultd runs as
docker compose up -d
curl http://localhost:8384/healthz      # ok
```

(If your NAS runs Docker apps from its web page, you can paste it in there
instead; write the full paths for `./data` and `./secrets`.) The image is
private, so log in once with `docker login ghcr.io` and a token that can read
packages.

The first start creates an empty vault in `data`. vaultd doesn't run as root,
so anything you put in these two folders yourself has to belong to 10001 too.

## 2. Point the reverse proxy at it

Send a hostname of its own, e.g. `https://vault.example.com`, to port 8384.
The proxy has to:

- **serve HTTPS with a certificate your devices trust.** On an iPhone, large
  attachments can't be sent over plain HTTP;
- **accept bodies up to 512 MB** (vaultd's own limit, `VAULTD_MAX_UPLOAD_MB`);
- **wait up to 5 minutes for an answer**, for large pushes;
- **pass requests on unchanged**, with the `Authorization` header and
  `OPTIONS` requests. No login page in front, and no CORS headers of its own:
  vaultd checks each device's token and sends those headers itself.

In nginx, for example, that is `client_max_body_size 512m;` and
`proxy_read_timeout 300s;`. Caddy needs no more than `reverse_proxy`.

Only the proxy should reach port 8384, since traffic there isn't encrypted.
Keep the hostname on your LAN and VPN.

```bash
curl https://vault.example.com/healthz  # ok
```

## 3. Add your devices

```bash
docker exec vaultd vaultctl device add Mac
docker exec vaultd vaultctl device add iPhone
```

Each prints a token, once. Use a token on one device and in one vault only.

## 4. Install the plugin

On each device, in a **new, empty vault outside iCloud** (on the iPhone,
leave "Store in iCloud" off):

1. Install BRAT from Community plugins. In its settings add a GitHub token
   with read-only Contents access to `matthauck/obsidian-vault`, as the repo is
   private. Then choose "Add beta plugin" and enter `matthauck/obsidian-vault`.
2. In Vault Sync's settings enter the server URL and the device's token, and
   press Check.

Only notes and attachments are synced. Settings, hotkeys, themes and plugins
(`.obsidian`) stay on each device, so set those up on each. The server has no
copy of them, so make sure the device's own backup does.

The Mac's status bar shows "✓ Synced". Phones have no status bar: tap the
sync button in the side ribbon instead. A note made on one device should be
on the other within about a minute.

<details>
<summary>Without BRAT</summary>

- **Mac:** put `main.js` and `manifest.json` from the latest release into
  `<vault>/.obsidian/plugins/vaultsync/`, then turn on Vault Sync under
  Community plugins.
- **iPhone:** on the Mac, run
  `scripts/make-starter-vault.sh https://vault.example.com Notes`, AirDrop
  `vault-starter.zip` to the phone, and unzip it in Files under On My iPhone >
  Obsidian. Open that vault and turn off Restricted mode when asked.

</details>

## 5. Mirror to GitHub (recommended)

A second copy of the vault and its history, outside your home. **If you are
going to migrate a vault, do this at the end of that**; the guide says when.

1. Create an empty private repo, e.g. `you/notes`.
2. In the server's folder, make a key. Add `secrets/notes_deploy_key.pub` to
   that repo as a deploy key with write access:
   ```bash
   sudo ssh-keygen -t ecdsa -b 384 -N '' -C vaultd -f secrets/notes_deploy_key
   sudo chown -R 10001:10001 secrets
   sudo cat secrets/notes_deploy_key.pub
   ```
3. Uncomment the two `VAULTD_MIRROR_` lines in `docker-compose.yml` and run
   `docker compose up -d` again. Changes are pushed about a minute after they
   arrive. `docker exec vaultd vaultctl status` shows the last push or error.
4. Try the restore once, so you know that it works: follow "The NAS died" in
   [RESTORE.md](RESTORE.md) in a scratch folder, up to `vaultctl check`.

## Looking after it

- **Weekly:** run `docker exec vaultd vaultctl check` from a cron job. It
  checks all history and attachments, and exits non-zero on a problem.
- **Snapshots:** periodic ZFS snapshots of the server's folder are a good
  copy beside the mirror.
- **Updating:** `docker compose pull && docker compose up -d` for the server;
  BRAT offers updates of the plugin.
- **If you installed before vaultd stopped running as root** (December 2026),
  give it its folders once, with the next update:
  ```bash
  docker compose pull && docker compose down
  sudo chown -R 10001:10001 data secrets
  docker compose up -d
  ```
- **"⛔ Sync stopped":** a device tried to delete or empty many files at once.
  Look with `docker exec vaultd vaultctl quarantine list` and
  `… quarantine show <id>`, then `accept` or `reject` it.
- **"⚠ Synced, see details":** the details say what is wrong, for example
  that the mirror has failed for a day or a device hasn't synced for a week.
- **Losing a device:** `docker exec vaultd vaultctl device remove <name>`.
- **Getting something back:** [RESTORE.md](RESTORE.md).
