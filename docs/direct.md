# Publish from accounts you manage

Postbox can publish directly to six networks. Each installation uses its own provider credentials. A single brand can have several profiles on one network and can also use Buffer drafts or manual handoff. The direct integrations use the provider APIs. No Postbox cloud account is involved.

**Start with publishing disabled.** You can verify an account, map it to a brand and prepare drafts before enabling any posts. Discovery contacts the network to check identity. It does not test write permission.

## Connect a profile

1. In **Channels → Add provider account**, choose the network marked **direct**. Give the profile a recognizable name. Postbox suggests a local ID, which you can change under **Advanced server settings**. The [last field](images/direct-account.png) identifies the actual remote account. Find it in the table below.
2. Save the account, then choose **Set token** to enter a provider access token or Bluesky app password. Use HTTPS or loopback. Use a credential issued to your account by your own app. Keep application secrets and account passwords out of Postbox.
3. Choose **Discover targets**. Confirm the returned identity. A mismatch or expired token stops discovery. Check the account ID and permissions at the provider before trying again.
4. Choose [**Add destination**](images/direct-destination.png), select the brand and network, then choose the account and its verified target. Give the destination a unique name. A direct target can belong to only one active destination per installation.
5. Open an idea for that brand and select the new destination. The default channel with the same network name still uses its previous delivery method. Submit your copy for human review.

Use each provider's developer tools or your existing authorized app to obtain the token and identity fields below. Postbox does not perform OAuth consent or automatic token renewal. Do not paste keys into URLs or third-party token tools.

| Network and provider ID | Account identifier | What to authorize |
| --- | --- | --- |
| [Bluesky](https://docs.bsky.app/docs/tutorials/creating-a-post) · `bluesky` | Lowercase handle without the initial @ | Create a dedicated [app password](https://bsky.app/settings/app-passwords). Sign-in uses bsky.social. Postbox pins the discovered DID and checks it again before writing. Plain text only, without rich link or mention annotations. |
| [Mastodon](https://docs.joinmastodon.org/client/token/) · `mastodon` | Numeric ID from [verify_credentials](https://docs.joinmastodon.org/methods/accounts/#verify_credentials) followed by @ and the instance hostname, for example `42@social.example` | Allow the server first as described below. Use a user token with `read:accounts` and [`write:statuses`](https://docs.joinmastodon.org/methods/statuses/#create). |
| [LinkedIn personal](https://learn.microsoft.com/linkedin/consumer/integrations/self-serve/share-on-linkedin) · `linkedin` | The `sub` value from `GET /v2/userinfo` for the authorized member | Enable Sign In with LinkedIn using OpenID Connect and Share on LinkedIn. Request `openid`, `profile` and `w_member_social`. Posts use the member as author. Organization Pages need separate permissions and are unsupported here. |
| [Threads](https://developers.facebook.com/documentation/threads/posts) · `threads` | Numeric Threads user ID from `/me?fields=id,username` | Use a Threads user token with `threads_basic` and `threads_content_publish`. Text only. |
| [Facebook Pages](https://developers.facebook.com/docs/graph-api/reference/page/feed/) · `facebook_page` | Numeric Page ID | Use a Page token for a Page where you can create content, with `pages_manage_posts` and `pages_read_engagement`. Personal timelines and Groups are excluded. |
| [Instagram](https://developers.facebook.com/documentation/instagram-platform/content-publishing) · `instagram` | The professional account's `user_id` from `/me?fields=user_id,username` on graph.instagram.com | Use Instagram Login for a Business or Creator account with `instagram_business_basic` and `instagram_business_content_publish`. One public JPEG URL and a caption. |

Owning an account does not grant access to every API. For Meta, check your app roles, access level and product permissions in the [app dashboard](https://developers.facebook.com/apps/). Connecting people outside your app roles may require [additional review](https://developers.facebook.com/docs/resp-plat-initiatives/app-review/introduction/).

## Configure the installation

For Mastodon, set `POSTBOX_MASTODON_HOSTS` to the exact lowercase hostnames of trusted servers, separated by commas. Use hostnames only, such as `social.example,community.example`. Postbox connects over HTTPS. By default no Mastodon server is allowed.

To enable direct posts, set `POSTBOX_ENABLE_PUBLISH=1` on the server. With Compose, set the variables in the project's private `.env` file and run `docker compose up -d --wait`. With Coolify, use runtime environment variables and redeploy the application. Remove the publishing setting or set it to `0` and restart with the new configuration to disable new requests. This will not cancel requests already in progress.

The owner can save a token file under the private data directory or set the environment variable shown in Channels, such as `POSTBOX_THREADS_COAST`. A runtime variable overrides the file even when blank. If using Compose, explicitly pass per-account variables to the app service via an override file. Protect the data directory and its backups. Replace expiring tokens manually and run discovery again. Remove old credentials at the provider.

## Review and publish

For [Instagram](images/direct-instagram.png), use a stable, publicly accessible JPEG. Choose **Open image** to review the file on its host. Postbox does not load remote images automatically. Meta fetches the file when publishing. Everyone with access to this draft can read the URL. Avoid private links or credentials in it. Review the actual image separately and use immutable URLs because changing the content behind a URL cannot be detected by Postbox.

Approve the draft. You can publish it now or schedule a reminder. A scheduled draft becomes eligible when due. The owner or a [delegate with publishing permission](hosting.md#connect-instances) must still [confirm the brand, profile and copy](images/direct-confirm.png), check the box and press **Publish publicly now**. Treat every post as public. No background worker posts on your behalf. Editing the copy or image clears approval and scheduling.

- **Published** records the [remote identifier](images/direct-published.png) returned by the provider. A Bluesky post with a recognized record URI also has a **View post** link. A manually confirmed post may have no identifier.
- **Rejected** returns to the prior approval or schedule. Check the credential, identity, provider limits and content before another attempt.
- **Public post unconfirmed** means the write may have succeeded. Check the exact profile on the network, including recent posts, before [recording the outcome](images/direct-resolve.png). If the post is missing but processing may still be underway, leave it unresolved. Confirming absence permits a new attempt. Postbox never retries by itself.

The adapters are tested with simulated provider responses. Real account permissions, content policies and API versions can affect delivery.
