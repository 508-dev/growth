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

## Channel boundaries

Instagram, Threads, Facebook Pages, LinkedIn, Facebook Groups, Reddit and email all support manual text handoff. Include subject lines, community instructions and asset notes in the copy as appropriate. Check media, destination, current terms, character limits and time-sensitive claims in the destination tool. Growth stores text only.

**Optional Buffer drafts** are available for Threads and LinkedIn text. Leave disabled to stay fully local. To enable, set `BUFFER_TOKEN` privately in the service environment and add a `buffer` object to the corresponding brand in config, e.g. `"buffer": {"threads": "<channel-id>"}`. Verify the channel belongs to that brand. The owner has to explicitly send each scheduled draft. The server uses the [official draft mutation](https://developers.buffer.com/examples/create-draft-post.html) with `saveToDraft: true`. Only the draft text and destination go to Buffer. Scheduling in Growth does not schedule anything there.

Growth makes one request per attempt. Observe [Buffer's current limits](https://developers.buffer.com/guides/api-limits.html) across all clients sharing the key. A definite rejection leaves the item scheduled. After a timeout, uncertain response or interrupted request, check Buffer before resolving the item as found or absent. Inspect the correct account and allow time for a pending request to settle. An incorrect absent confirmation can lead to a duplicate on a subsequent manual retry. Tests use a simulated transport only.

**Metricool** provides an [MCP connector and a separate API with different plan requirements](https://help.metricool.com/plans-add-ons-and-api-access-explained-xux1u). MCP availability does not grant API access. Growth implements neither connection. Use manual handoff and follow the service's plan limits.

## Verify

```sh
npm test
npm ci --ignore-scripts
npx --no-install playwright-core install chromium
npm run test:browser
```

The browser test starts a temporary loopback server, exercises the workflow in Chromium and closes it. Set `GROWTH_SCREENSHOTS=1` to regenerate the fictional screenshots. No provider account is required.
