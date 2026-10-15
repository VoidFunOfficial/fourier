# Meme/image source adapter research

Checked 2026-10-14 against the primary sources linked below. This is an implementation guide, not evidence that configured credentials or production API access have been tested. No account creation, paid calls, or credential changes were performed.

## Product boundaries

- X and Reddit have documented search APIs, but require credentials and platform-authorized access. Do not silently replace them with unauthenticated scraping.
- Discord supports documented **guild-scoped message search** as well as channel history and guild sticker listing. Do not describe this as global Discord search.
- No documented public WeChat-wide sticker-search API was verified in this research. Ship user-imported sticker images as a clearly labeled local library, not a claimed WeChat integration.
- Wikimedia Commons is a separate, public, no-key source suitable for an immediately useful optional adapter. Results must be labeled Commons, with attribution and license links, never relabeled X/Reddit/Discord/WeChat.

## X

**Request:** `GET https://api.x.com/2/tweets/search/recent` with `Authorization: Bearer <app bearer token>`. Search the last seven days; use a query such as `(cat) has:images -is:retweet`. Approved developer account, Project/App, and tokens are prerequisites. Full-archive search is separately documented at `/2/tweets/search/all` for pay-per-use/Enterprise access. [Search overview](https://docs.x.com/x-api/posts/search/introduction)

**Pagination and media:** `max_results` is 10–100; pass the returned `meta.next_token` as `next_token` (or `pagination_token`, not both). Ask for `expansions=attachments.media_keys`, `tweet.fields=attachments,created_at,author_id,possibly_sensitive`, and `media.fields=media_key,type,url,preview_image_url,alt_text,width,height`. Join each post's `attachments.media_keys` to `includes.media[].media_key`. Use `url` for photos; `preview_image_url` is a poster for non-photo media, not the animated asset. Link back to `https://x.com/i/web/status/{id}`. The endpoint reference allows a broader query bound than the overview's standard-tier 512 characters; enforce the conservative 512-character bound unless the deployed plan is verified. [Endpoint reference](https://docs.x.com/x-api/posts/search-recent-posts)

**Cost:** Current published Post read price is USD $0.005 per resource, with pay-per-use plans capped at 3 million Post reads per billing cycle. Credits and spending limits can block requests. Prices can change. Keep the adapter disabled without configured credentials and explicit budget-aware operational setup; do not make an unbounded fan-out request. [Pricing](https://docs.x.com/x-api/getting-started/pricing)

## Reddit

**Access:** Explicit Reddit approval is required before API data access. Non-commercial developers are directed toward Devvit; unsupported use cases require a request. Commercial use requires written approval. Do not assume owning an OAuth client alone authorizes an external meme-search product. [Responsible Builder Policy](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy)

**Request:** Use approved OAuth with `read` scope and `GET https://oauth.reddit.com/search?q=...&type=link&limit=...`; optionally use `/r/{subreddit}/search` and `restrict_sr=true`. The documented search parameters include `q` (512 characters maximum), `sort`, `t`, `limit` (maximum 100), and listing cursors `after`/`before`. Read posts from `data.children[].data`; pass returned `data.after` unchanged. `type=link` is a conventional request restriction, while the official endpoint itself is documented as searching links. [API reference](https://www.reddit.com/dev/api/#GET_search)

**Operations:** Supply a unique descriptive User-Agent. Eligible free-access clients have a documented 100 QPM per OAuth client ID allowance, subject to response rate-limit headers and approved scope. Deleted content must be removed; the Wiki recommends routinely deleting stored user content within 48 hours. Legacy API documents can be outdated. [Data API Wiki](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki). Commercial or above-limit access may require a separate agreement; no universal external-app price is established by the terms. [Data API terms](https://redditinc.com/policies/data-api-terms)

**Images:** Official current Devvit models expose `Post.gallery`, `Post.thumbnail`, and `Post.url`; gallery data can represent several images or a first preview/GIF variant. Thumbnail placeholders are not image URLs. [Post model](https://developers.reddit.com/docs/api/redditapi/models/classes/Post). For a raw OAuth adapter, defensively support direct image `url`, `preview.images[].source.url`, and gallery `media_metadata`/`gallery_data` only when actually present; HTML-decode URL entities, validate HTTPS image hosts/content types, retain the permalink, and fixture-test these optional legacy payload fields. This extraction strategy is an implementation recommendation, not a guarantee that every field is part of a complete current raw-API schema.

## Discord

**Messages:** Use a server-side bot token and an explicit guild/channel allowlist. Current docs include `GET /guilds/{guild.id}/messages/search`: requires `READ_MESSAGE_HISTORY` and applicable `MESSAGE_CONTENT` privileged intent. Parameters include `content`, repeatable `channel_id`, `has=image` or `has=sticker`, `limit` 1–25, `offset` up to 9975, and min/max message IDs. Results contain `messages` as nested arrays plus `total_results`; flatten the nested arrays. An HTTP 202 response means indexing is pending: honor `retry_after`, do not report zero matches. Counts may vary, so page termination cannot rely only on array length. Channel-history fallback is `GET /channels/{id}/messages` with `limit` 1–100 and mutually exclusive `before`/`after`/`around`; requires `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY`. Attachments/embeds can be empty without Message Content access. Extract image attachments and embed image URLs; preserve message links and filter by the approved channel allowlist. [Message reference](https://docs.discord.com/developers/resources/message)

**Stickers:** `GET /guilds/{guild.id}/stickers` returns the guild sticker array, with no pagination documented. Locally match name/description/tags. `GET /sticker-packs` lists available standard packs; that is different from discovering every guild's custom stickers. Read-only sticker listing does not need create/manage expression permission merely to obtain normal sticker fields. Additional creator-user fields depend on those permissions. Inspect `format_type`: PNG, APNG, Lottie, and GIF require different rendering. [Sticker reference](https://docs.discord.com/developers/resources/sticker)

**Authentication, CDN, limits:** Requests use `Authorization: Bot <token>` against API v10. Follow official sticker CDN extension rules, and treat attachment CDN URLs as expiring signed URLs: refresh source metadata rather than treating URLs as permanent identifiers. [API/CDN reference](https://docs.discord.com/developers/reference). Honor route/global rate-limit headers and HTTP 429 `retry_after`; do not hardcode a universal request allowance. No per-search billing price was found in the consulted endpoint documentation; this is not a blanket guarantee of free service. [Rate limits](https://docs.discord.com/developers/topics/rate-limits)

## WeChat stickers

The official Tencent platform overview describes WeChat login, sharing, payment, Official Accounts and Mini Programs; it does not establish a global sticker-search API. [Tencent Open Platform](https://open.tencent.com/?firstCateId=100000). The official [WeChat sticker platform](https://sticker.weixin.qq.com/) and [WeChat developer documentation](https://developers.weixin.qq.com/doc/offiaccount/Getting_Started/Overview.html) could not be fetched by the research tool. Therefore the precise finding is **no publicly documented global sticker-search endpoint verified**, not proof that no private/partner API exists.

Implementation: accept user-selected image files and optional names/tags into a local private library. Label it “Imported stickers” or “WeChat-style sticker library”; never request WeChat account/session credentials or invent official API endpoints. Import does not create redistribution rights. Preserve source/license notes where supplied. API credential, pagination, quota, and pricing details are not applicable to this local adapter.

## Optional public source: Wikimedia Commons

Use the public MediaWiki Action API at `https://commons.wikimedia.org/w/api.php`. Commons documents programmatic content access and reminds developers that individual files have their own licenses. [Commons API](https://commons.wikimedia.org/wiki/Commons:API)

Suggested GET parameters: `action=query`, `format=json`, `generator=search`, `gsrsearch=<query>`, `gsrnamespace=6`, `gsrlimit=12`, `prop=imageinfo`, `iiprop=url|mime|extmetadata`, `iiurlwidth=400`, and `origin=*` for anonymous browser CORS. Search supports generator use and continuation; replay the returned continuation object including `gsroffset` unchanged. [Search documentation](https://www.mediawiki.org/wiki/API:Search)

Extract `query.pages[*].imageinfo[0].url`, `thumburl`, `descriptionurl`, `mime`, and `extmetadata`. Filter to supported image MIME types. Retain author/license/source information; sanitize HTML-valued metadata before rendering. `extmetadata` is documented as expensive, so keep pages small or fetch it lazily. The requested thumbnail width is not guaranteed to be the exact returned width. [Imageinfo documentation](https://www.mediawiki.org/wiki/API:Imageinfo)

**Verification limitation:** Official documentation was retrieved successfully. A live JSON request was attempted, but the execution environment could not start the network check because its transport disconnected, and the web tool could not fetch the JSON endpoint. Do not describe the endpoint as smoke-tested from this environment. A deployment acceptance test should search `meme`, confirm real Commons image URLs, open at least one returned thumbnail, and exercise continuation and upstream-error UI.

## Default public source: Imgflip popular templates

`GET https://api.imgflip.com/get_memes` is the documented free, no-credential catalogue endpoint. It returns `{success:true,data:{memes:[...]}}`; template objects include `id`, `name`, `url`, `width`, `height`, and `box_count`. The public catalogue is documented as roughly 100 popular templates, with size/order subject to change. It is not every Imgflip meme or a global query search. No pagination is documented for this endpoint. Fetch/cache the catalogue, then apply transparent local name matching/ranking. Label results “Imgflip templates” and disclose the finite catalogue. A keyword miss is a genuine catalogue miss, not an upstream API failure. Imgflip's separately documented premium `search_memes` is not enabled merely by using `get_memes`. [Official API documentation](https://imgflip.com/api)

**Verified:** The research web tool successfully retrieved the live [public JSON endpoint](https://api.imgflip.com/get_memes) on 2026-10-14. Application-environment network access and image rendering still need their own smoke tests. API availability does not establish that every template is public domain; retain attribution/source links and avoid claiming unrestricted reuse rights.

## Shared implementation checks

- Secrets stay on the server; never embed bot/OAuth/bearer tokens in browser JavaScript or logs.
- Show per-source status: ready, unconfigured, authorization required, rate-limited, unavailable, or successful with zero matches.
- Preserve source labels and canonical links; never turn demo fixtures into claimed live search results.
- Bound timeouts, requests, retries and page sizes; handle partial provider failure without discarding successful sources.
- Render upstream strings as text; allowlist image URL protocols, sanitize metadata, and avoid unrestricted server-side URL fetching/SSRF.
- Use mock HTTP fixtures for pagination, missing media, 401/403/429, Discord 202, expiring URLs, and malformed responses before credentialed integration tests.
