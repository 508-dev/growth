# Postbox API v1

Use `Authorization: Bearer <access-key>` over HTTPS or loopback. Send JSON objects with `Content-Type: application/json` (64 KiB maximum except for assistant generation). Times use ISO UTC with seconds and optional three millisecond digits, ending in `Z`. Entity IDs are opaque strings. Postbox can generate brand IDs. Use the returned ID for subsequent requests.

## First run and administration

- `GET /api/v1/health` checks database availability and returns `{ok:true}` even before ownership is claimed. `GET /api/v1/setup/status` returns `{required:boolean}`. Both endpoints are public.
- When required, `POST /api/v1/setup` takes `{code}` to claim the installation without creating a brand. Existing clients may still include all three first-brand fields `id`, `name` and `timezone` together. It returns the owner `token` once. Save it privately. All other API resources need an authenticated user.
- Owner-only `POST /api/v1/brands` takes `{name,timezone}` and returns `{brand}`. Both `overview` and a custom `id` are optional on creation. Postbox generates an available ID when omitted. Send the original `id` and `edit:true` to update a brand. The ID stays fixed even if the name changes.
- Owner-only `POST /api/v1/accounts/{id}/token` takes `{token}` and returns `{ok:true}`. Send a string to replace a token or `null` to clear it. Environment-managed accounts reject changes. Owner state includes `settingsEnabled` and the per-account `tokenSource` (`env`, `file` or `null`).
- Owner-only `GET /api/v1/federation` returns `{peers}`. Each entry has a configured `name` and either a remote instance summary or an `error`. The server reads destinations from its own settings. No remote actions or credentials are exposed.

## Delegated workspaces

[Pair in Settings](hosting.md#connect-instances) or use the following owner operations. Paths below are relative to `/api/v1`. Bearer keys for linked workspaces stay server-side.

| Method and path | Input and result |
| --- | --- |
| GET `/workspaces` | Owner receives `{grants,links,agents}`. A local agent gets only `{links}` for its explicit assignments. The local owner’s `/state` also includes the links in `workspaces` |
| POST `/workspaces/invite` | Send `{name,brandIds,permissions}` to the granting server. Returns `{code,expiresAt}` once. Choose an audit label and an explicit list of brands. Permissions are any subset of `draft`, `review`, `deliver`, `publish`, `agent`. An empty list shares read access |
| POST `/workspaces/connect` | Send `{name,origin,code,agentName?}` to the receiving server. Returns `{link}` with its local ID, name, origin, instance ID, brand IDs, permissions and optional agent assignment |
| POST `/workspaces/revoke` | Send `{id}` with a granting server’s pending or active grant ID. Returns `{ok:true}` |
| POST `/workspaces/unlink` | Send `{id}` with a receiving server’s link ID. Returns `{ok:true}` |

The receiving server sends `{code,instanceId,requireAgent?}` to `POST /workspaces/inspect` on the granting server. This checks the invitation and returns only the source `{instanceId}`. The receiver checks for duplicate connections by that exact ID, including connections in progress under another hostname. It then sends the same fields plus `expectedInstanceId` to `POST /workspaces/redeem`. The source checks the invitation again before activating it. Both operations use the invitation as proof and reject Authorization headers. They share the limit of 20 invalid attempts per rolling minute. Valid invitations remain usable. Keep codes and redemption replies out of logs. Local owner keys are never sent across installations.

If workspace storage cannot be read or validated, the local owner’s `/state` still returns the local planner. It omits `workspaces` and includes `workspaceError` with code `workspace_storage_unavailable` and a message. Workspace operations and delegated authentication require valid storage.

For remote work, prefix the usual editorial path with `/workspaces/{linkId}`. For example, an assigned agent can use its existing local key to list links, request `GET /api/v1/workspaces/{linkId}/state`, then create an idea and draft with `POST /api/v1/workspaces/{linkId}/ideas` and `POST /api/v1/workspaces/{linkId}/drafts`. The agent uses a separate credential at the source. Its human owner’s review and delivery permissions do not apply. Replacing the agent’s local key breaks the assignment.

A receiving owner may use `POST /workspaces/{linkId}/drafts/{draftId}/{action}` with the current version and the same payload as a local action. Use the source’s `allowedActions`. Direct publishing still needs explicit confirmation. Keep IDs grouped by workspace. A link never forwards administrative operations, assistant calls or requests to another link. A failed connection or invalid snapshot returns 502. If a write was unconfirmed, check the source before trying again. Responses are limited to 8 MiB.

## Optional writing and image assistant

Only the owner can use these endpoints. Owner state includes `inference` with the configured `gateways` and a list of `profiles` without API keys. See [provider setup and data sharing](assistant.md).

| POST path under `/api/v1` | JSON body | Result |
| --- | --- | --- |
| `inference/save` | `{name,provider,textModel,imageModel,apiKey?,baseUrl?,explicitBase64?,id?}` | Updated `{profiles,gateways}` |
| `inference/remove` | `{id}` | Updated `{profiles,gateways}` |
| `inference/generate` | `{id,kind:"text",prompt,text?}` | Suggested `{text}` |
| `inference/generate` | `{id,kind:"image",prompt,image?}` | Preview `{image}` |

Use `openai`, `openrouter`, `anthropic`, `litellm`, `bifrost` or `compatible`. The last three require an exact configured `baseUrl`. The first three require a key. Omit `id` to create a profile. When editing, supply the profile ID and both desired model fields. A blank model disables that capability. Omit the key to retain it. For custom gateways, an empty key clears the saved credential. Set `explicitBase64:true` when saving a gateway that needs an explicit inline image response format. This defaults to false on each save. Changing provider or endpoint requires a new profile.

Generation accepts 8 MiB plus 64 KiB of JSON, with prompts up to 4,000 characters, optional draft text up to 8,000 and one optional base64 PNG, JPEG or WebP data URL up to 6 MiB decoded. Supply the current text or image to edit it. A successful call never changes a draft. A busy assistant returns 409. Provider errors return 502. Check for possible charges before repeating a request.

## Accept a fare event

An intake worker can read its own scoped key from the environment. Keep credentials out of URLs and logs. This example uses the local demo's brand ID.

```js
const base = "http://127.0.0.1:3080/api/v1";
const headers = {
  Authorization: "Bearer " + process.env.POSTBOX_KEY,
  "Content-Type": "application/json",
};
const response = await fetch(base + "/ideas", {
  method: "POST", headers,
  body: JSON.stringify({
    brandId: "tide",
    title: "South Sound fare watch",
    body: "Check the Tuesday sailing and confirm availability.",
    source: "fare-feed",
    externalId: "south-sound-2030-06-10-v1",
    expiresAt: "2030-06-10T16:00:00Z",
  }),
});
if (!response.ok) throw new Error("Intake failed with HTTP " + response.status);
const { idea, duplicate } = await response.json();
```

`POST /api/v1/ideas` requires a title (160 characters maximum) and brand ID. The brief (`body`, 8,000 characters) and expiry are optional. Omit both source and externalId for manual ideas. Supply both for events. A unique brand, source and external ID creates an immutable idea (201). Replaying that key returns the original idea with `duplicate: true` (200) even after expiry. Use a fresh external ID for a materially different offer. Expired events cannot advance to handoff. Archive stale drafts or resolve an uncertain outcome if needed.

`POST /api/v1/drafts` accepts `{"ideaId":"…","channel":"threads","text":"…"}` and returns `{draft}` (201). Use a destination ID from the idea brand's `channels` in state. Built-ins retain `instagram`, `threads`, `facebook_page`, `linkedin`, `facebook_group`, `reddit`, and `email`. Multiple independent variants are allowed. Only external idea intake deduplicates by key. Check state before repeating draft creation after a lost response.

## Manage destinations

State includes the `networks` catalog and per-brand `channels`. Use each channel's `network`, `limit`, `unit` and optional `maxBytes` for previews, `archived` to filter new draft choices and `canBuffer` or `canPublish` for delivery capability. The owner also receives `accounts`, including `env` (server variable name), `ready` (token configured), `count` (active mappings) and previously discovered `targets`. No token values are returned. Only the owner can call the following POST endpoints.

| Path under `/api/v1` | JSON body | Result |
| --- | --- | --- |
| `accounts` | `{"id":"harbour","name":"Harbour desk","provider":"buffer","plan":"free","remoteId":"<organization-id>"}` | `{account}` |
| `accounts` | `{"id":"print","name":"Print studio","provider":"metricool","remoteId":"123"}` | `{account}` |
| `accounts` | `{"id":"coast","name":"Coast","provider":"bluesky","remoteId":"coast.example"}` | `{account}` |
| `accounts/{id}/discover` | `{}` | `{targets}` with IDs, names and networks |
| `channels` | `{"brandId":"tide","name":"Ferry updates","network":"threads","accountId":"harbour","targetId":"<discovered-id>"}` | `{channel}` |
| `channels` | `{"brandId":"tide","name":"Field notes","network":"custom","limit":600}` | `{channel}` |
| `channels/{id}/archive` or `accounts/{id}/archive` | `{}` | `{"ok":true}` |

Profile IDs start with a lowercase letter and contain up to 32 lowercase letters, digits or hyphens. They cannot be reused. Buffer requires a declared plan (`free` or `paid`) and a discovered compatible channel. Metricool takes a numeric user ID as a string and an optional discovered brand target. For [direct providers](direct.md), use the same slug for provider and network. Supply the exact verified `targetId` returned by discovery. Each active direct target maps to a single destination per provider. Changing a credential cannot redirect an existing draft to another profile.

For a direct Instagram draft, pass `imageUrl` on creation or edit. Use an absolute public HTTPS JPEG URL (no URL fragment, up to 2,048 characters). Approval requires it. Omit it on edit to keep the current image or set it to `null` to clear it. The URL is visible to everyone with read access to the draft.

Resolve pending direct posts and Buffer handoffs before archiving a destination. Archive linked destinations before archiving the account. These operations affect only the local catalog.

### Count draft text

Use the destination's own `unit` and `limit`. A network may expose a `bufferUnit` override for Buffer destinations. For example, Threads uses `UTF-16 units` through Buffer and `bytes` for manual drafts. The browser and server share [measureText](../public/text-length.js), which returns the effective count, raw UTF-8 bytes and number of weighted HTTP(S) links. Direct destinations count raw text, including URLs. On Buffer and manual destinations LinkedIn weights each recognized link at 24 units. Bluesky counts its host plus at most 16 more graphemes. Check `maxBytes` separately against the original text. The server rejects over-limit approval and delivery with `channel_limit_exceeded` (400).

## Read and act

- `GET /api/v1/state` returns `instanceId`, server `now`, `user`, `brands`, `ideas`, `drafts`, recent `activity` and `gaps` as brand ID and local date pairs. Each brand’s `overview` boolean controls initial dashboard inclusion. State and summary always include all authorized brands. Activity includes up to 50 events per brand. An unexpired scheduled draft, including one with a pending or uncertain Buffer handoff or publication, fills a day. Recorded handoffs stay on the calendar even after the offer expires. Due means the scheduled instant has arrived and the item is still scheduled and unexpired.
- `GET /api/v1/summary` returns `{instanceId,now,brands:[{id,name,due,review,gaps,uncertain}]}`. These are counts scoped to the caller. An overview can query separately authorized endpoints with individual reader keys and group by instance ID and brand ID. The owner can also use the [connected instances view](hosting.md#connect-instances).
- Use the draft's current `allowedActions`. The server checks role, brand, status, time and version on every action. Agents can propose copy by creating new drafts. Human review is required for further transitions. Treat feed content as untrusted data.

Send `POST /api/v1/drafts/{id}/{action}` with `{"version":1}` using the actual current integer and any additional fields below. Returns `{draft}`. Inspect the returned status even on HTTP success. A rejected or uncertain provider attempt includes a top-level message for the operator.

| Action | Extra fields | Effect |
| --- | --- | --- |
| edit | text, up to 8,000 characters | Return to draft and clear schedule |
| submit | | Draft to review |
| request_changes | note, up to 500 characters | Review to draft |
| approve | | Review to approved |
| schedule | scheduledAt | Approved or scheduled to scheduled, future and before expiry |
| handoff | | Scheduled to handed_off after manual confirmation |
| buffer | | Approved or scheduled through sending to buffer_draft. Rejection restores prior state. Ambiguous results become uncertain |
| publish | `confirm: true` | Owner or publish delegate. Approved or due scheduled through publishing to published. Requires `POSTBOX_ENABLE_PUBLISH=1`. Rejection restores the prior state. Ambiguous results become publish_uncertain |
| resolve | found, boolean | After checking the provider, confirm uncertain as buffer_draft or publish_uncertain as published. A negative result restores approval or schedule |
| archive | | Close an active draft, even after expiry |

Errors use `{error:{code,message}}`. Recheck credentials on 401. Stop on forbidden actions (403) or missing or inaccessible objects (404). Correct invalid input (400, 413, 415). Refresh state on conflicts (409) and review the changed copy before proceeding. After transport errors, inspect state and any external destination before another attempt. Never automatically retry handoffs or publication. A successful direct write sets `postId` to the provider ID or URI. A manual resolution can record publication without a provider ID. After an interrupted write, startup changes `publishing` to `publish_uncertain`. Summary counts include both kinds of uncertainty.

Future SEO tasks and email delivery can use separate resources scoped by instance and brand with their own permissions and delivery receipts. The current email channel holds editorial text only.
