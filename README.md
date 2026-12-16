# Growth

A self-hosted editorial desk for people managing several brands. Turn a tip from a feed or a handwritten idea into channel drafts, review the copy, then decide when and where to pass it on.

![A week at two fictional brands, with open days, a fare alert and a draft awaiting review](docs/images/week.png)

## Try the desk

Use Node.js 22.23 or a current LTS with built-in SQLite. The app has no runtime package dependencies. Node 22 may print an experimental SQLite warning.

```sh
node cli.mjs init --demo
npm start
```

Open [the local desk](http://127.0.0.1:3080). Move the access key from `data/owner.key` to a password manager, remove the plaintext file, and paste the key at sign-in. The browser holds it in memory. Reloading the page requires signing in again.

1. Pick **Tide Atlas**. Open the fare alert to see its source brief and expiry. Try two channel drafts for the same idea, or start with **New idea**.
2. Open a draft, submit for review, and approve or request changes. The owner can review their own work. Editing approved copy clears approval and the scheduled time.
3. Schedule in UTC. Check the brand-local preview, including the date. A gap means a brand has no qualifying item that day. Due items stay visible until handled or expired. **Refresh** updates the desk.
4. Copy the text into the channel's own tools. After passing it on, confirm manual handoff. [The recorded handoff and activity](docs/images/handoff.png) show who handled it. Copying alone leaves the status unchanged.

A schedule is a reminder. Growth never posts, sends email, or verifies publication. Reminders live in the dashboard. Each brand has its own rolling seven days, which can span eight dates in the combined view. [See the phone layout](docs/images/mobile.png).

## Start a private instance

Run from the checkout in a private account. Choose a **new** data directory. The demo above uses `data` by default.

```sh
export GROWTH_DATA="$HOME/.growth-desk"
node cli.mjs init tide "Tide Atlas" America/Los_Angeles
node cli.mjs add copydesk editor tide
node cli.mjs add fare-feed agent tide
node cli.mjs add overview reader tide
npm start
```

Each user gets a separate `<user>.key` file. Transfer it privately and remove the file. Keep the directory private. Only the SHA-256 hashes of randomly generated keys are needed at runtime.

| Role | Access |
| --- | --- |
| owner | All brands, reviews, scheduling, archive, delivery and reconciliation |
| editor | Assigned brands, ideas, drafting, editing drafts or review copies, submitting for review |
| agent | Assigned brands, read state and create ideas and new drafts |
| reader | Only summary counts for assigned brands |

Stop the process before changing configuration. In `$GROWTH_DATA/config.json`, add a brand to `brands` with a unique permanent ID, display name and IANA timezone, for example `{"id":"fern","name":"Fern & Fold","timezone":"Europe/London"}`. Use comma-separated IDs like `tide,fern` with `add`, or edit an existing user's `brandIds`. Keep the single owner. Remove a collaborator's user entry to revoke their key. Restart for changes to take effect. Never reuse a brand ID for a different business.

- Run one process per data directory on a local filesystem. Back up the whole directory while stopped, including SQLite side files. Protect backups like the original. Keep the database and its config together.
- For an independent business use a fresh directory, separate OS access, keys, provider settings and `PORT`. Use a distinct summary reader for each authorized instance. [API v1](docs/api.md) describes the read model.
- The service listens on IPv4 loopback. For remote use, put an authenticated HTTPS reverse proxy in front, restrict network access, rate limit requests and keep authorization headers and bodies out of logs. This first release targets small trusted teams. State snapshots include all accessible copy and the last 50 draft events per brand.

## Keep a busy brand separate

Set `overview` to `false` on that brand in `config.json` and restart. By default every brand is included.

```json
{ "id": "tide", "name": "Tide Atlas", "timezone": "America/Los_Angeles", "overview": false }
```

When some brands are separate, sign-in opens [**Overview**](docs/images/overview.png). Its calendar, inbox, draft queue and reminders cover only included brands. Choose [**Tide Atlas**](docs/images/separate.png) to review that brand by itself, or **All brands** to combine everything you can access. If all your brands are separate, the desk opens on the first one.

This is a shared display preference. Permissions and API results stay the same. Check separate brands for due items and unresolved handoffs, or use the summary API for counts across all authorized brands.

## Add destinations and provider accounts

An owner can open [**Channels**](docs/images/accounts.png) and choose **Add destination** as often as needed. For example, give one brand two newsletters and three community groups. Choose **Custom** for another manual workflow. Use distinct names within a brand. Each draft keeps its original destination. Archive an incorrect mapping and make a new one. Archiving a mapping in Growth leaves the provider connection unchanged.

To use a provider account you already manage, follow these steps for each independent account.

1. Choose **Add provider account**. Enter a short local ID, a display name and either a Buffer organization ID and plan or a Metricool user ID. This saves a local profile. It does not connect a social network or purchase a plan.
2. Set the server environment variable shown for that profile and restart Growth. For example, a Buffer profile named `harbour` uses `GROWTH_BUFFER_HARBOUR`. A Metricool profile named `print` uses `GROWTH_METRICOOL_PRINT`. Keep keys out of config files, screens and source control. A configured key still needs the right provider permissions.
3. Choose **Discover targets** to request the current list. Growth saves the matching names and IDs locally. Refresh discovery after provider changes. Only the owner can browse the account list. Authorized collaborators see the account and target labels for their brand's mapped destinations.
4. In **Add destination**, choose the brand, network, account and target. Select that destination when creating a new draft. Verify the destination before approving.

### Buffer drafts

After approval, the owner can choose [**Send to Buffer drafts**](docs/images/buffer.png) immediately or after scheduling. Growth sends one text draft to the chosen account via the [official draft mutation](https://developers.buffer.com/examples/create-draft-post.html) with `saveToDraft: true`. A [successful response](docs/images/saved.png) records its Buffer ID. No automatic posting, thread splitting, retries or account switching.

Each profile marked Free permits up to three active Buffer destinations across all brands. This is a local check against the declared plan. Buffer controls actual connected channels, lifetime limits, [plan access](https://support.buffer.com/en-us/articles/buffer-pricing-and-features-6pJrOPuzIt) and [API quotas](https://developers.buffer.com/guides/api-limits.html). Growth only maps existing channels. A definite rejection restores the prior approval or schedule. For an uncertain outcome, [check Buffer and record whether the draft exists](docs/images/reconcile.png) before any retry.

Existing `brand.buffer` mappings for Threads and LinkedIn with `BUFFER_TOKEN` still work separately as Default Buffer. Use named accounts for new mappings. Avoid mixing the two configuration methods for the same account.

### Text limits

The editor counts while you type. You can save [over-limit work](docs/images/limit.png), but must shorten it for approval and Buffer handoff. Growth applies [Buffer’s API counting rules](https://developers.buffer.com/guides/character-limits.html) for text drafts. Use explicit HTTP or HTTPS links with a full hostname. Bare domains and single-label names count as ordinary text. Growth leaves URLs untouched and never visits them. The same LinkedIn and Bluesky estimates appear for manual destinations. Native editors may differ.

For example, a 100-character link on [LinkedIn](docs/images/linkedin-links.png) uses 24 units. On [Bluesky](docs/images/bluesky-links.png) the host counts in full, plus up to 16 more graphemes for the path, query and fragment. The separate Bluesky byte check still uses the original text. Facebook and Threads count the full URL.

| Network | Default limit | Handoff |
| --- | --- | --- |
| Threads | 500 UTF-16 units via Buffer, 500 UTF-8 bytes for manual copy | Buffer draft or manual |
| LinkedIn | 3,000 UTF-16 units | Buffer draft or manual |
| Facebook Pages | 5,000 UTF-16 units | Buffer draft or manual |
| Bluesky | [300 graphemes and 3,000 UTF-8 bytes](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/feed/post.json) | Buffer draft or manual |
| Instagram | 2,200 caption characters | Manual with media in the destination tool |
| Facebook Groups | 5,000 UTF-16 units | Manual |
| Reddit, email, custom | Set an optional local limit | Manual |

Buffer's [general help guide](https://support.buffer.com/en-us/articles/character-limits-for-each-social-network-mNDqsEV9Nf) lists a byte limit for Threads, while its API guide specifies UTF-16. Growth uses the API guide for Buffer destinations and keeps the byte limit for manual Threads drafts.

A destination may specify a tighter limit. The editor also caps copy at 8,000 UTF-16 code units. Check media, links, topic, subject line and community rules in the destination tool. Provider-specific counting and policies can change.

### Metricool

Metricool accounts support manual handoff with an optional [read-only brand lookup](https://help.metricool.com/basic-guide-for-api-integration-r97af). Select a discovered brand or use the account label alone. API access depends on the [Metricool plan](https://help.metricool.com/plans-add-ons-and-api-access-explained-xux1u). MCP access is separate. Growth makes no Metricool write calls.

## Verify

```sh
npm test
npm ci --ignore-scripts
npx --no-install playwright-core install chromium
npm run test:browser
```

The browser test starts a temporary loopback server, exercises the workflow in Chromium and closes it. Set `GROWTH_SCREENSHOTS=1` to regenerate the fictional screenshots. No provider account is required.
