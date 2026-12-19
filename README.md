# <img src="public/postbox.svg" width="36" height="36" alt=""> Postbox

**Self-hosted social media management for multiple brands, built for humans and AI agents.**

Collect ideas from your team or an [automated feed](docs/api.md). Write a version for each channel, review the copy, and see which brands still need posts this week. A person approves every draft before handoff or publication.

![A week at two fictional brands, with open days, a fare alert and a draft awaiting review](docs/images/week.png)

## Start with Docker Compose and PostgreSQL

From a checkout with Docker and the Compose plugin, run

```sh
docker compose up --build --wait
docker compose exec app node cli.mjs setup-code
```

Open [Postbox](http://127.0.0.1:3080) on the Docker host. No social account is required.

1. [Claim Postbox](docs/images/setup.png) with your setup code. Run the command again if the code expires after 15 minutes or five attempts fail.
2. [Save the owner token](docs/images/setup-token.png) in your password manager. You’ll need it to sign in again.
3. [Add your first brand](docs/images/setup-brand.png) with a name and timezone, or choose **Skip for now**. You can [start with an empty planner](docs/images/setup-empty.png) and connect another workspace instead. Postbox generates the brand ID for you.

Compose creates a private PostgreSQL 17 database and generates its passwords. Only the app port is published, on loopback. Keep the database, connection and configuration volumes together. **Do not run `docker compose down -v` on a real installation.** This deletes the volumes.

- Open [Settings](docs/images/brands.png) to add brands, edit names and timezones or keep a busy brand separate.
- Use **Channels** for manual destinations, Buffer, Metricool or [direct connections](docs/direct.md) to your own social accounts.
- Optionally, open **Settings → Writing & images** to [connect an assistant](docs/assistant.md) for drafting, rewriting and image work.
- [Connect another Postbox](docs/hosting.md#connect-instances) to plan across installations. Pick a workspace to act on its drafts or view [all calendars together](docs/images/workspaces.png).
- Open **New idea** to create your first post. Your access token stays in browser memory until sign-out or reload.

See the [hosting guide](docs/hosting.md) for Coolify, frequent releases, backups, recovery, migration from SQLite and [read-only federation](docs/images/federation.png).

## Try fictional data from source

Use Node.js 22.23+ or Node 24. The demo uses local SQLite. Run in a fresh checkout without database environment variables.

```sh
npm ci --ignore-scripts
node cli.mjs init --demo
npm start
```

Open [Postbox](http://127.0.0.1:3080). Move the access key from `data/owner.key` to a password manager, remove the plaintext file, and paste the key at [sign-in](docs/images/signin.png). The browser holds it in memory. Reloading the page requires signing in again.

1. Pick **Tide Atlas**. Open the fare alert to see its source brief and expiry. Try two channel drafts for the same idea, or start with **New idea**.
2. Open a draft, submit for review, and approve or request changes. The owner can review their own work. Editing approved copy clears approval and the scheduled time.
3. [Schedule in the brand’s timezone](docs/images/schedule-local.png). The preview shows the corresponding UTC time. If the clocks go back, choose the earlier or later occurrence. Postbox rejects skipped times.
4. Copy the text into the channel's own tools. After passing it on, confirm manual handoff. [The recorded handoff and activity](docs/images/handoff.png) show who handled it. Copying alone leaves the status unchanged.

Use **Previous week**, **Today** and **Next week** to browse. An open slot means a brand has no qualifying item that day. Start an idea there to prefill the brand and suggest that date when scheduling in the same session. Select a reminder to filter the draft queue and **Clear filter** to see all variants.

A schedule is a reminder. Nothing is sent automatically. With direct publishing enabled, the owner can explicitly publish approved posts. Email stays manual. Reminders live in the dashboard. Each brand has its own rolling seven days, which can span eight dates in the combined view. [See the phone layout](docs/images/mobile.png).

## Provision users from source

For scripted setup, install dependencies as above and choose a **new** data directory. Set `DATABASE_URL` for PostgreSQL. Without it, native development uses SQLite. The Docker image requires PostgreSQL. Stop the server before offline CLI changes.

```sh
export POSTBOX_DATA="$HOME/.postbox"
node cli.mjs init tide "Tide Atlas" America/Los_Angeles
node cli.mjs add copydesk editor tide
node cli.mjs add fare-feed agent tide
node cli.mjs add overview reader tide
npm start
```

Each user gets a separate `<user>.key` file. Transfer it privately and remove the file. Keep the directory private. Postbox uses SHA-256 hashes to verify these user keys.

| Role | Access |
| --- | --- |
| owner | All brands, reviews, scheduling, archive, delivery and reconciliation |
| editor | Assigned brands, ideas, drafting, editing drafts or review copies, submitting for review |
| agent | Assigned brands, read state and create ideas and new drafts |
| reader | Only summary counts for assigned brands |

Settings changes apply immediately. To find a permanent brand ID for integrations or collaborators, open **Settings → Edit brand → [Advanced](docs/images/brand-advanced.png)**. Stop the process before editing configuration files directly. In `$POSTBOX_DATA/config.json`, add a brand to `brands` with a unique permanent ID, display name and IANA timezone, for example `{"id":"fern","name":"Fern & Fold","timezone":"Europe/London"}`. Use comma-separated IDs like `tide,fern` with `add`, or edit an existing user's `brandIds`. Keep the single owner. Remove a collaborator's user entry to revoke their key. Restart for changes to take effect. Never reuse a brand ID for a different business.

- Run one process per data directory on a local filesystem. Back up the whole directory while stopped, including SQLite side files. Protect backups like the original. Keep the database and its config together.
- For an independent business use a fresh directory, separate OS access, keys, provider settings and `PORT`. For counts alone, use a distinct summary reader per instance. For remote drafting or review, grant access to specific brands from Settings. [API v1](docs/api.md) describes the read model.
- Native startup listens on IPv4 loopback by default. For remote use, put an authenticated HTTPS reverse proxy in front, restrict network access, rate limit requests and keep authorization headers and bodies out of logs. This first release targets small trusted teams. State snapshots include all accessible copy and the last 50 draft events per brand.

## Upgrade from Growth

Stop the server and back up the entire data directory. For native SQLite, start Postbox with the same directory and existing access keys. To switch to PostgreSQL, [import the stopped database first](docs/hosting.md#move-from-sqlite). Skip `init` on upgrades.

- Set `POSTBOX_DATA` to your existing path or keep `GROWTH_DATA`. The default is still `data/`.
- Postbox opens an existing `growth.sqlite` in place. New SQLite instances use `postbox.sqlite`. If both files exist, startup stops so you can verify which database belongs with your configuration.
- Named accounts use `POSTBOX_BUFFER_…` and `POSTBOX_METRICOOL_…`. Existing `GROWTH_` variables still work when the corresponding new variable is unset. An explicitly blank new token disables that account's provider access. The API routes and account IDs are unchanged.

### Rolling back to Growth

Growth cannot open PostgreSQL. For SQLite, stop Postbox and take a separate backup of the current directory first. Growth only reads `GROWTH_DATA` and `growth.sqlite`. Starting it against a Postbox-only database can create an empty second store. Keep new Postbox installations on Postbox.

For an upgraded installation, point `GROWTH_DATA` at the original directory with the existing `growth.sqlite`, configuration and SQLite side files. If both database names exist, keep the service offline until you identify the authoritative copy and reconcile any later work. Remove or revoke legacy provider tokens for disabled accounts before restart. Growth ignores blank `POSTBOX_` overrides. Verify drafts, approvals and outstanding handoffs before reopening access.

## Keep a busy brand separate

In Settings, edit the brand and clear **Include in Overview**. The equivalent entry in `config.json` is shown below. By default every brand is included.

```json
{ "id": "tide", "name": "Tide Atlas", "timezone": "America/Los_Angeles", "overview": false }
```

When some brands are separate, sign-in opens [**Overview**](docs/images/overview.png). Its calendar, inbox, draft queue and reminders cover only included brands. Choose [**Tide Atlas**](docs/images/separate.png) to review that brand by itself, or **All brands** to combine everything you can access. If all your brands are separate, Postbox opens on the first one.

This is a shared display preference. Permissions and API results stay the same. Check separate brands for due items and unresolved handoffs, or use the summary API for counts across all authorized brands.

## Add destinations and provider accounts

An owner can open [**Channels**](docs/images/accounts.png) and choose **Add destination** as often as needed. For example, give one brand two newsletters and three community groups. Choose **Custom** for another manual workflow. Use distinct names within a brand. Each draft keeps its original destination. Archive an incorrect mapping and make a new one. Archiving a mapping leaves the provider connection unchanged. Archiving an account removes its saved token file. Revoke the token at the provider separately.

To use a provider account you already manage, follow these steps for each independent account.

1. Choose **Add provider account**. Enter a display name and the account identifier for your provider. You can change the suggested local ID in **Advanced server settings** before saving. Choose the plan for Buffer. This saves a local profile. It does not connect a social network or purchase a plan.
2. Choose [**Set token**](docs/images/provider-token.png). This saves a private file on the server and takes effect immediately. Alternatively, set the server environment variable shown under **Advanced account details** and restart Postbox. Environment variables take precedence. For example, a Buffer profile named `harbour` uses `POSTBOX_BUFFER_HARBOUR`. A Metricool profile named `print` uses `POSTBOX_METRICOOL_PRINT`. Keep keys out of config files, screens and source control. A configured key still needs the right provider permissions.
3. Choose **Discover targets** to request the current list. Postbox saves the matching names and IDs locally. Refresh discovery after provider changes. Only the owner can browse the account list. Authorized collaborators see the account and target labels for their brand's mapped destinations.
4. In **Add destination**, choose the brand, network, account and target. Select that destination when creating a new draft. Verify the destination before approving.

### Direct publishing

Connect accounts you manage with credentials from your own developer apps. Use [the setup guide](docs/direct.md) to find each account ID, verify the profile and [assign a destination](docs/images/direct-destination.png). You can mix direct, manual and Buffer destinations within one brand.

Public posting is **off by default**. With `POSTBOX_ENABLE_PUBLISH=1`, the owner or a delegate with explicit publishing permission can [confirm publication](docs/images/direct-confirm.png) for an approved post or a scheduled post that is due. Check the provider if the [outcome is uncertain](docs/images/direct-resolve.png). Postbox never retries automatically.

### Buffer drafts

After approval, the owner or a delegate with delivery permission can choose [**Send to Buffer drafts**](docs/images/buffer.png) immediately or after scheduling. Postbox sends one text draft to the chosen account via the [official draft mutation](https://developers.buffer.com/examples/create-draft-post.html) with `saveToDraft: true`. A [successful response](docs/images/saved.png) records its Buffer ID. No automatic posting, thread splitting, retries or account switching.

Each profile marked Free permits up to three active Buffer destinations across all brands. This is a local check against the declared plan. Buffer controls actual connected channels, lifetime limits, [plan access](https://support.buffer.com/en-us/articles/buffer-pricing-and-features-6pJrOPuzIt) and [API quotas](https://developers.buffer.com/guides/api-limits.html). Postbox only maps existing channels. A definite rejection restores the prior approval or schedule. For an uncertain outcome, [check Buffer and record whether the draft exists](docs/images/reconcile.png) before any retry.

Existing `brand.buffer` mappings for Threads and LinkedIn with `BUFFER_TOKEN` still work separately as Default Buffer. Use named accounts for new mappings. Avoid mixing the two configuration methods for the same account.

### Text limits

The editor shows the remaining allowance while you type. Expand **Counting details** for the units and any link adjustments. You can save [over-limit work](docs/images/limit.png), but must shorten it before approval or delivery. Postbox applies [Buffer’s API counting rules](https://developers.buffer.com/guides/character-limits.html) for text drafts. Use explicit HTTP or HTTPS links with a full hostname. Bare domains and single-label names count as ordinary text. Postbox leaves URLs untouched and never visits them. The same LinkedIn and Bluesky estimates appear for manual destinations. Direct connections count the full text including links. These local checks are estimates. Providers can impose additional limits.

For example, a 100-character link on [LinkedIn](docs/images/linkedin-links.png) uses 24 units. On [Bluesky](docs/images/bluesky-links.png) the host counts in full, plus up to 16 more graphemes for the path, query and fragment. The separate Bluesky byte check still uses the original text. Facebook and Threads count the full URL.

| Network | Default limit | Handoff |
| --- | --- | --- |
| Threads | 500 UTF-16 units via Buffer, 500 UTF-8 bytes for direct and manual copy | Direct, Buffer draft or manual |
| LinkedIn | 3,000 UTF-16 units | Direct for personal profiles, Buffer draft or manual |
| Facebook Pages | 5,000 UTF-16 units | Direct, Buffer draft or manual |
| Bluesky | [300 graphemes and 3,000 UTF-8 bytes](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/feed/post.json) | Direct, Buffer draft or manual |
| Instagram | 2,200 caption characters | Direct with one public JPEG URL for professional accounts, or manual |
| Mastodon | 500 characters | Direct or manual |
| Facebook Groups | 5,000 UTF-16 units | Manual |
| Reddit, email, custom | Set an optional local limit | Manual |

Buffer's [general help guide](https://support.buffer.com/en-us/articles/character-limits-for-each-social-network-mNDqsEV9Nf) lists a byte limit for Threads, while its API guide specifies UTF-16. Postbox uses the API guide for Buffer destinations and keeps the byte limit for manual Threads drafts.

A destination may specify a tighter limit. The editor also caps copy at 8,000 UTF-16 code units. Check media, links, topic, subject line and community rules in the destination tool. Provider-specific counting and policies can change.

### Metricool

Metricool accounts support manual handoff with an optional [read-only brand lookup](https://help.metricool.com/basic-guide-for-api-integration-r97af). [Select a discovered brand](docs/images/metricool.png) or use the account label alone. API access depends on the [Metricool plan](https://help.metricool.com/plans-add-ons-and-api-access-explained-xux1u). MCP access is separate. Postbox makes no Metricool write calls.

## Verify

```sh
npm ci --ignore-scripts
npm test
npx --no-install playwright-core install chromium
npm run test:browser
docker compose pull db
npm run test:postgres
npm run test:compose
```

The last three commands need Docker. The PostgreSQL suite uses a disposable database for migration, recovery and Chromium tests. The Compose suite builds the local image, tests first-run setup, confirms backup and restart behavior, and removes its isolated project. The browser test starts a temporary loopback server, exercises the workflow in Chromium and closes it. Set `POSTBOX_SCREENSHOTS=1` to regenerate the fictional screenshots. No provider account is required.
