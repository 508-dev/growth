# Hosting Postbox

One installation has one owner, one running Postbox process, one PostgreSQL database and one persistent configuration directory. It can serve many brands. Use separate installations when people need independent control over accounts, access or backups.

## Docker Compose

From the checkout, use Docker with Compose v2 or newer. The first build needs registry access. The bundled database has no published port. No credentials or provider subscriptions are needed to start.

```sh
docker compose up --build --wait
docker compose exec app node cli.mjs setup-code
```

Open [the setup page](http://127.0.0.1:3080). A fresh installation waits for the code even when its health check passes. The local command issues a new 15-minute code and invalidates the previous one. Five incorrect attempts require another code. Save the owner token when shown. Reloading signs you out. The installation stays claimed even if you skip adding a brand or restart the server. You can add one later in **Settings**. If you need to run an older build that requires a local brand, add a brand before downgrading.

The default browser address is local to the Docker host. For a remote machine, use an SSH tunnel or an access-controlled HTTPS proxy. Never expose the database or send keys over plain HTTP on the network. Use a modern Docker release and check the host firewall. Change `POSTBOX_PORT` to select a different host port. Keep the Compose project name stable so the same volumes are reused.

| Volume | Contents |
| --- | --- |
| `database` | PostgreSQL 17 cluster and administrator credential |
| `connection` | Generated password for the limited Postbox database role |
| `config` | Instance ID, brands, user key hashes, provider token files, optional assistant profiles, workspace grants and links, and storage marker |

The app runs as UID 1000. It receives the connection volume read-only. Keep all three volumes private. Provider token files, workspace link credentials and [assistant keys](assistant.md) are plaintext with mode 0600, so protect the disk and encrypt backups. An environment setting for a named account takes priority over the saved file, even when the setting is explicitly empty. Remove or revoke superseded credentials separately.

### Upgrades and images

For a source install, back up, check out the desired revision, then run `docker compose up --build --wait`. This can interrupt service briefly. The app refuses a second active writer. It exits on loss of its PostgreSQL session so the container supervisor can restart it. Check outstanding Buffer outcomes after unexpected interruptions.

The [release workflow](../.github/workflows/container.yml) builds AMD64 and ARM64 images for stable `vMAJOR.MINOR.PATCH` tags reachable from main. It publishes version, `latest` and `sha-<full commit>` tags. A manual main-branch build publishes only the commit tag. A package admin must make the first GHCR package public and verify an anonymous pull before distributing the standalone Compose file.

Once a version is published, download that release's `compose.yaml`. Set `POSTBOX_IMAGE` in a private deployment environment to `ghcr.io/508-dev/postbox:<version>` or a verified digest. Run `docker compose pull` and `docker compose up --no-build --wait`. A source checkout is unnecessary in this mode. Keep the prior image reference for rollback.

## Coolify

For frequent changes, use a [Dockerfile application](https://coolify.io/docs/applications/builds/dockerfile) with a separate PostgreSQL resource. Use a dedicated database and database owner for each installation. Do not share a configuration volume, PostgreSQL database or provider tokens between installations.

1. Select the repository, desired branch and root Dockerfile. Enable [auto-deploy](https://coolify.io/docs/applications/sources/github/auto-deploy) for a development environment. Disable untrusted previews with persistent data or production credentials.
2. Set the runtime secret `DATABASE_URL` to the internal PostgreSQL URL. Use a direct connection with a persistent session, since Postbox holds a PostgreSQL advisory lock. Avoid transaction pooling. Use a private network and verified TLS for remote database access.
3. Mount a writable persistent volume at `/data`. For a bind mount, provision the directory with owner UID 1000 and mode 0700. Set the internal port to `3080`, use an HTTPS domain, and check `GET /api/v1/health`.
4. Use a single replica and a unique fixed container name per application to select [stop then start](https://coolify.io/docs/core/build-deployment-model). A rolling replacement would wait for a lock held by the old container.
5. In the app terminal run `node cli.mjs setup-code` once and finish in the browser.

For a production installation, promote the exact tested revision with an [image deployment](https://coolify.io/docs/applications/deployments/docker-image) pinned to its digest or a separately controlled release branch. Keep secrets in runtime settings. Never bake them into a build. Test upgrades and restores on isolated data first.

## Move from SQLite

Stop the old server cleanly. Back up the **whole** data directory, including any SQLite side files. Keep the original untouched. With a copy of that directory on local storage, run from a checkout with `npm ci --ignore-scripts` and Node 22.23+ or 24.

1. Point `POSTBOX_DATA` to the copy. Set `DATABASE_URL` privately to a new, empty PostgreSQL database.
2. Run `node cli.mjs migrate-postgres` before starting the app. This reads either `growth.sqlite` or `postbox.sqlite`. Two candidate databases, a mismatched instance, an existing migration marker or a populated target stop the import.
3. Start with the same data directory and database. Keep `config.json`, `postgres.enabled` and any provider files together. In Docker mount the migrated directory at `/data` and make it private to UID 1000. Verify the brand counts, schedules and history. Resolve uncertain Buffer drafts with the provider before any retry.

The importer leaves the SQLite source in place. After migration Postbox refuses to fall back to SQLite. A pre-migration backup can only be used for rollback after accounting for later changes. Do not remove the marker to bypass a database mismatch.

## Back up and restore

For Compose, stop writes and use a private directory outside the checkout. Replace the example backup path with an unused location. Run the following from the project directory.

```sh
umask 077
backup=$(mktemp -d "$HOME/postbox-backup.XXXXXXXX")
echo "$backup"
docker compose stop app
docker compose exec -T db pg_dump -U postbox -Fc postbox > "$backup/postbox.dump"
docker compose run --rm --no-deps -T app tar -cf - -C /data . > "$backup/config.tar"
docker compose start app
```

Check both commands succeeded and secure the backup. The logical dump and configuration are a pair. Use the equivalent database dump and volume snapshot for a managed PostgreSQL installation. For a full cold volume backup, stop both services and snapshot all three volumes together.

Restore into a **fresh** isolated project with a new database. Keep the same PostgreSQL major version for the initial restore. In a checkout with the backup path set, use

```sh
docker compose -p restored build app
docker compose -p restored up --wait db
docker compose -p restored exec -T db pg_restore -U postbox --exit-on-error --no-owner -d postbox < "$backup/postbox.dump"
docker compose -p restored run --rm --no-deps -T app tar -xf - -C /data < "$backup/config.tar"
POSTBOX_PORT=3081 docker compose -p restored up --no-build --wait
```

Confirm the original owner can sign in, check drafts, schedules and unresolved handoffs, and keep the test installation isolated from live provider actions. Never operate two live copies of one installation.

## Users and recovery

Stop the app before editing `config.json` or issuing offline CLI commands. For Compose use `docker compose stop app` and `docker compose run --rm --no-deps app node cli.mjs add colleague editor tide` for a brand whose ID is `tide`. Use `reader` for federation and `agent` for intake. A comma-separated list scopes access to multiple IDs. Retrieve the resulting `/data/colleague.key` privately, remove it after secure transfer, then `docker compose start app`.

To replace a lost owner token, use the same stopped-app procedure with `node cli.mjs reset-owner`. It invalidates the old token and writes a private `<owner>-recovery.key` file without overwriting an existing one. Keep key files out of source control and logs.

## Connect instances

### Work with another team’s posts

For example, the owner of Harbour Studio can let Alex at River House schedule posts for Tide Atlas. Both installations need a claimed owner and a version of Postbox that supports invitation inspection. The receiving server must be able to reach the granting server directly over public HTTPS.

1. At Harbour Studio, open **Settings → Connected Postbox instances**. In [Invite a workspace](images/workspaces-invite.png), enter an audit label such as **Alex via River House** and choose the brands to share. Select only the permissions you want to grant.
2. Choose **Create invitation**. Share the single-use code privately with the receiving owner. It expires in 15 minutes. Anyone with the code can redeem it during that time.
3. At River House, open the same settings. Under **Connect a workspace**, name the workspace **Harbour Studio**, verify the granting server address and enter its code. An example address is `https://studio.example`. Select a local agent only if the granting owner has allowed it. Choose **Connect workspace**.
4. Choose **Harbour Studio** in the planner to work directly on its posts. Check the workspace and host shown in the drawer. The original server keeps the data, checks permissions on each request and records [draft activity](images/workspaces-scheduled.png) under the audit label.
5. Choose **All workspaces** for the [combined planner](images/workspaces.png) or [mobile view](images/workspaces-mobile.png). Opening an item switches to its workspace and loads it again. Use **Refresh** for current remote reminders. Unavailable workspaces are listed separately. Return to **Local workspace** to manage connections.

| Permission | Access on the selected brands |
| --- | --- |
| Read, always included | Brand destinations, ideas, draft text, schedules, reminders and recent activity |
| Draft | Create ideas and drafts, edit drafts in progress or review, and submit them |
| Review | Approve, request changes and schedule |
| Deliver | Confirm manual handoff, create Buffer drafts and reconcile Buffer outcomes |
| Publish publicly | Confirm a live post and reconcile public outcomes. The source must also enable direct publishing |
| Agent access | Let one explicitly assigned receiving agent read the shared brands and create ideas and new drafts. Its activity adds ` (agent)` to the label |

Choose a different audit label for each recipient. The receiving owner acts under that label. A connection grants no access to another workspace through this one. Archiving, provider and brand administration, assistant use, and grant management stay local. Scheduling never sends a post on its own.

If the source moved to a new hostname, unlink its old address before connecting again. A duplicate connection leaves the invitation usable until it expires. If a connection or unlink succeeds but the planner fails to refresh, choose [Retry loading](images/workspaces-retry.png) to reload without repeating the change. In [All workspaces](images/workspaces-fallback.png), opening a cached local item [reloads it locally](images/workspaces-recovered.png). A [workspace storage warning](images/workspaces-storage.png) means local work can continue while the operator checks the file, its permissions and the instance ID. Preserve the original file and check backups before making repairs.

**To stop access**, choose **Revoke** on the granting server. This invalidates a pending code or blocks future requests for that grant, including agent access. It cannot cancel an already accepted provider request. **Unlink** on the receiving server removes its saved connection only. Revoke and pair again to change scope. If pairing was interrupted, inspect outgoing grants and revoke any unused grant before issuing another invitation.

The receiving server supports up to eight distinct connections. Use a public HTTPS DNS name with no path, credentials, query or fragment. All resolved addresses must be public. Redirects, local hosts and private networks are refused. A proxy requiring interactive sign-in ahead of the API will block pairing. No environment changes or restarts are needed to pair.

Protect `workspaces.json` in the private configuration volume. The granting side stores hashes of codes and access keys. The receiving side stores scoped credentials in this file with mode 0600. Review grants after restoring a backup because older configuration can restore previously revoked grants. Keep owner keys and provider secrets on their own installations.

### Counts only

The owner can also open **Settings → Connected Postbox instances** for a [read-only summary](images/federation.png). Each peer needs its own brand-scoped reader key. An unavailable peer does not hide healthy ones. No remote draft copy, provider keys or editing permissions are requested.

On the receiving server, set `POSTBOX_PEERS_FILE` to the path of a private JSON file readable by the app, for example `/data/peers.json`. Supply a list of up to 32 objects. Each object has a display `name`, an HTTPS `origin` without a path, and the scoped reader `token` from that installation. Use only trusted origins. HTTP is accepted solely for loopback testing. Redirects are refused.

```json
[
  {"name":"Harbour studio","origin":"https://studio.example","token":"<brand-scoped reader token>"}
]
```

Restart after setting the path. Subsequent file changes are picked up by **Refresh summaries**. The view reports due, review, gap and reconciliation counts separately per instance. Revoking the reader at the source stops future access.
