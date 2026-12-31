# social-gas

A Google Apps Script web app for Google Analytics 4 (GA4) and social media data. It uses the owner's Google account to call the GA4 Data API (`runReport`) and the social media APIs. It returns JSON. Muse can connect directly to APIs only if they use a single domain for OAuth. Google uses more than one domain, so Muse uses this Apps Script app instead.

`collectSnsCounts` collects data every hour and writes it to a history spreadsheet. The `/social` dashboard reads from that spreadsheet instead of calling GA4, Meta, or YouTube when a page loads. Only the collector and the public `music_count` and `top_articles` actions call GA4 directly. Both public actions use CacheService for about an hour.

## Find the web app URL

In the production Apps Script project, open **Deploy → Manage deployments**. Copy the web app URL ending in `/exec`. Keep this URL out of public posts and other repositories. The deployment uses `ANYONE_ANONYMOUS`. If the sign-in settings below are missing, anyone with the URL can read reports. Set both properties before use.

## Sign-in and temporary share links

The sign-in setup matches health, asset, and tweet.

- Set `GOOGLE_OAUTH_CLIENT_ID` to the same OAuth client as health. Set `AVAILABLE_GMAILS` to a comma-separated list of allowed email addresses. Sign-in checks are on only while both Script Properties are set.
- ID tokens are verified locally (RS256 against Google's published signing keys, cached in the managed `GOOGLE_JWKS_JSON` Script Property with an embedded snapshot as fallback). UrlFetch is spent only when a token arrives with an unknown `kid`, to refresh the keys once, so sign-in keeps working while the account-wide UrlFetch quota is exhausted. Do not set `GOOGLE_JWKS_JSON` by hand.
- To read data, send a verified Google ID token as `id_token` or in the `Authorization: Bearer` header. You can also send a temporary link token as `share_token`.
- Call `action=issue_share` with an ID token to create a token that lasts 30 days. Creating a new token disables the old one. Call `action=revoke_share` to disable it immediately. The front end passes it in the URL fragment `#share=`, so it does not go to servers or appear in referrer headers.
- Script Properties store only the SHA-256 hash (`SHARE_TOKEN_HASH`) and the expiry time (`SHARE_EXPIRES_AT`). They do not keep the raw token.
- To make the first link from the Apps Script editor, run `issueShareToken`. The link will appear in the log.

## Report parameters

The default report reads from the history spreadsheet. It supports the four report shapes used by `/social`:

| Report | Parameters |
| --- | --- |
| Totals | Empty `dimensions`; use the default metrics |
| Daily page views | `dimensions=date` and `metrics=screenPageViews` |
| Top pages | `dimensions=pagePath` (default) |
| Top traffic sources | `dimensions=sessionDefaultChannelGroup` |

Other dimension and metric combinations, and requests with `filter`, return `ok: false` with the message `unsupported report parameters`.

The response still has `ok`, `property`, `startDate`, `endDate`, `metrics`, `dimensions`, `filters`, `offset`, `_share`, and `data`. The app builds `data.rows` from the sheet in the GA4 format (`dimensionValues` and `metricValues`). If the sheet has no data yet, the response is `ok: false` with the message `blog data has not been collected into the history sheet yet`. CacheService keeps the report for a few minutes.

- `start` (default `28daysAgo`) and `end` (default `today`) set the date range for the daily report. You can also use dates in `YYYY-MM-DD` format.
- `metrics`: Comma-separated. Default: `screenPageViews,activeUsers,sessions`.
- `dimensions`: Comma-separated. Default: `pagePath`. Set this to an empty value for totals only.
- `limit`: Default: 25.
- `offset`: Default: 0. Use this with `limit` to get the next page.
- `filter`: The app checks its format, but it does not serve reports with filters.
- `action=music_count`: No sign-in is needed. The shared site header uses this for the play count of the Songs of Kawaguchi (「川口の歌」). It returns only the total `eventCount` for `music_play` since 2026-11-08 and when that total was updated. CacheService keeps it for about an hour to cut GA4 calls.
- `action=comments_rss&source=instagram|threads&token=…`: An RSS 2.0 feed for `/reader`. It returns up to 50 comments or replies on your own posts, newest first, from `ig_comments` or `threads_replies`. It does not call the social media API during the request. The feed includes comment text, so `token` must match `COMMENTS_RSS_TOKEN`. The feed returns nothing if the token is missing or wrong. If the property is not set, the app rejects every request, so deploying the code alone does not expose the feed. The `guid` is the platform's comment or reply ID. The `pubDate` uses RFC 822.

- `action=statusboard_summary&token=...`: A small read-only summary for the StatusBoard widget, computed from the history spreadsheet only (no platform API call). It returns `{ok, followers, followersDelta, newComments, reactions, reactionsBySns, commentsBySns, asOf}`. `asOf` is the newest complete `account` row's `collected_at` in `+09:00` (a row is complete when `total_followers`, `ig_followers`, `threads_followers`, `youtube_subscribers`, and `x_followers` are all numbers, so a partial collection never becomes the snapshot). `followers` is that row's `total_followers`; `followersDelta` is the change against the newest complete row at or before 24 hours earlier (`null` until such a row exists). `newComments` counts `ig_comments` (excluding your own replies) plus `threads_replies` posted in the trailing 24 hours ending at request time (or at the latest snapshot if later). `commentsBySns` returns `{x, instagram, threads}`: the same Instagram comments and Threads replies, plus X rows strictly of kind `reply` first collected in that window; likes, retweets, quotes and follows are not comments. `reactionsBySns` and all earlier fields retain their original meanings. `reactions` is `newComments` plus the `x_reactions` rows of kind `like` / `retweet` / `reply` / `quote` first collected in the same window; Instagram / Threads likes, shares, and saves have no per-event rows (only rolling 30-day totals), so they are not counted. With no complete `account` row yet, every figure and `asOf` are `null`. The `token` must match the dedicated `STATUSBOARD_TOKEN` Script Property; if the property is not set, the app rejects every request, and an authentication failure returns exactly `{ok: false}`.
- `action=urlfetch_stats&token=...`: The UrlFetch consumption counts (`{ok, counts}` by Pacific-time day), for the dedicated `URLFETCH_STATS_TOKEN` Script Property only (GET `token`, or POST JSON `{action, token}`). That token reads the counts only and unlocks nothing else; while the property is unset or empty, the token entry rejects every request and the counts stay behind the owner authentication. A share session cannot read them either way.

## Public follower counts (`action=sns_counts`)

The Apps Script app collects YouTube, Instagram, and Threads follower counts on a schedule. The public request `?action=sns_counts` reads only selected fields from the saved data. It does not include tokens or the private details below. The only GA4 field it returns is `site_views_28d`.

### Collect and store the data

- Run `setupSnsTriggers` once in the Apps Script editor. Deployment does not create the hourly trigger for `collectSnsCounts`.
- The app saves the counts and the collection time (`collected_at`) in the Script Property `SNS_COUNTS_SNAPSHOT`.
- **YouTube:** Enable YouTube Data API v3 in the Google Cloud project. The Apps Script advanced service gets subscriber counts.
- **Instagram and Threads:** The app uses the Graph API and the long-lived Meta user token in `META_ACCESS_TOKEN`. If you set `META_APP_ID` and `META_APP_SECRET`, it uses `fb_exchange_token` to renew a token near its expiry. It records the expiry in `META_TOKEN_EXPIRES_AT`.
- For a separate Threads token, set `META_THREADS_ACCESS_TOKEN`. Otherwise the app uses `META_ACCESS_TOKEN`. It records the separate expiry in `META_THREADS_TOKEN_EXPIRES_AT` and renews the token with `th_refresh_token`.
- If a service has no token or its token has expired, its values are `null`. The app still collects data from the other services.

### Set up a separate Threads app

If the Threads app uses the **Access the Threads API** use case, you can get its token in Apps Script.

1. Set `THREADS_APP_ID` and `THREADS_APP_SECRET` in Script Properties. Use the Threads app ID shown at the top of the Threads API Settings page. It is not the Meta app ID.
2. On that Settings page, add this web app's `/exec` URL to **Redirect Callback URLs**.
3. Run `threadsAuthorizeUrl` from the Apps Script editor. Open the URL from the log to grant access. The callback saves a long-lived token to `META_THREADS_ACCESS_TOKEN`.

The required scopes are `threads_basic,threads_manage_insights,threads_read_replies`. Follower counts come from `threads_insights`, not from the profile. Replies need read access. If you add scopes, grant access again. Renewing a token does not add permissions. The app records when it got the token in `THREADS_TOKEN_AT`. After 50 days, `refreshThreadsTokenIfNeeded` renews it before collection. If it fails, `threads.threads_error` in the saved data contains a summary.

### Other public numbers

- The `instagram` section holds data for the main account only. `media_count` is the number of posts. The `instagram_basic` scope can read it. `views_30d` is the total views over 30 days, and `non_follower_pct` is the share of those views from non-followers, rounded to one decimal place. These two fields stay `null` until `META_ACCESS_TOKEN` has `instagram_manage_insights`. They fill in by themselves once access is granted.
- On an Instagram insights error, `instagram.insights_error` shows the HTTP status and the Graph API code, subcode, and message without secrets. It also records when the app falls back to adding daily totals. On success, this field is `null`.
- The home page also uses `reach_30d` (accounts reached over 30 days) and `saves_30d` (the saved `interactions_30d.saves` value). These are the same stored values used in the private report.
- The home page's `site_views_28d` is the `views` value in the `28d` row of `blog_totals`. It counts `screenPageViews` for the whole GA4 property, not just the blog, over `28daysAgo..today`. If the sheet or row is missing, this field is `null`. The other fields are not affected.

## Private social media details (`action=sns_detail`)

The `/social` admin page calls `?action=sns_detail` with an ID token or a temporary share link. The app builds the response from the latest `account` row and the `media`, `daily`, `threads_media`, `youtube_media`, `ig_demographics`, `threads_account`, and `x_media` tabs. It uses the same shape as the saved snapshot and caches this response for a few minutes.

If it cannot read the sheet or the `account` tab has no rows, the app uses the saved snapshot. If neither is available, all fields are `null`. The sheet does not store per-run errors, so sheet-based responses always return `null` for fields such as `insights_error`, `detail_error`, and `media_error`. Sheet-based `daily_follows` lists only dates with at least one value. The app builds the URL for each `youtube.recent_videos` entry from its `video_id`; it does not save the URL in the sheet.

The collector fetches each set of data on its own. If a fetch fails, its fields are `null` and that section's error field gets a short summary without secrets. The collector writes the results to the snapshot and history sheet.

### Instagram account data

For the main account, over the past 30 days:

- `reach_30d`
- `accounts_engaged_30d`
- `interactions_30d` (total, likes, comments, shares, saves)
- `profile_links_taps_30d`
- `follows_30d` and `unfollows_30d` (the `follow_type` breakdown of `follows_and_unfollows`)
- `daily_follows` (follows and unfollows by day)

Fetch errors go in `instagram.detail_error`, except errors for `daily_follows`, which go in `instagram.daily_follows_error`.

`daily_follows` is a list of `{date, follows, unfollows}` records, oldest date first. Dates use `YYYY-MM-DD` in `Asia/Tokyo`. The Instagram tab in `/social` shows post dates beside the daily follow chart. Meta does not report how many follows came from each post, so the chart shows them by date instead.

In the production debug run on 2026-11-09, a plain `period=day` request for `follows_and_unfollows` returned HTTP 400. A `metric_type=total_value` request returns a `follow_type` breakdown only for the whole window. To make a daily series, the collector requests `total_value` with `breakdown=follow_type` once for each of the last 30 days. Each request uses the day's JST window (00:00:00 to 23:59:59 as Unix seconds). Today's numbers are partial; the next run updates them. If one day fails, both values stay `null`, and `daily_follows_missing_days` counts the missing days. A partial failure is not an error. If all days fail, the series is `null` and `daily_follows_error` has a summary. Missing labels count as unreported (`null`), not zero. Run `debugInstagramDailyFollows()` from the editor to see the actual response format.

For `profile_links_taps_30d`, the app tries `total_value` first. On `null` or zero, it adds up 30 days of daily `values`. The `profile_links_taps_source` field is `"total_value"` or `"daily_sum"`. This fallback was added after the first production run on 2026-11-09 returned a misleading zero.

In the same debug run, `follows_and_unfollows` returned the breakdown only with `metric_type=total_value` and `breakdown=follow_type`. Labels show the result: `FOLLOWER` gives `follows_30d`, and `NON_FOLLOWER` gives `unfollows_30d`. The app looks for these exact labels first, ignoring case. If neither matches, `instagram.detail_error` includes the labels as `follows_and_unfollows labels: [...]`.

For lifetime follower demographics, `instagram.demographics` contains `age_gender` (a descending list of `{key, value}` records with keys such as `25-34/F`), `top_cities`, and `top_countries` (up to 10 of each). Errors are combined in `instagram.detail_error`.

### Instagram posts

`instagram.recent_media[]` holds up to 30 posts, newest first:

```
{id, type, posted_at, caption（80字まで）, permalink, views, reach, likes, comments, shares, saves, avg_watch_sec, total_watch_sec, duration_sec}
```

The caption is at most 80 characters. The app converts Reels watch times from milliseconds to seconds. If a request fails because different media types support different metrics, the app retries with fewer metrics. Errors go in `instagram.media_error`.

`duration_sec` is the video length in seconds for Reels and videos. The Graph API has no length field. The app reads the MP4 `mvhd` box for the timescale and duration. In fragmented MP4 files, `mvhd` has a duration of 0, so the app checks the `mehd` box inside `mvex` instead. It uses the timescale from `mvhd`. The collector sends a Range request to `media_url` for the first 512 KB and checks the last 512 KB if needed. It reuses lengths already stored in the `media` tab. This limits extra UrlFetch calls to new videos that have not been measured. A failed measurement stays `null`.

### YouTube

`youtube.total_views` gives all-time views and `youtube.video_count` gives the number of videos. `youtube.recent_videos[]` has up to 10 videos, newest first, with `{id, title, published_at, views, likes, comments, url}`. Errors go in `youtube.youtube_error`.

### Threads

- **Account, past 30 days:** `threads.views_30d` and `threads.interactions_30d` (total, likes, replies, reposts, quotes). The app gets each metric from `threads_insights`. It uses `total_value` when it is present and otherwise adds up the daily `values`. The follower count is a current value and is still collected separately. Errors go in `threads.detail_error`.
- **Posts:** `threads.recent_posts[]` has up to 30 posts, newest first. Each entry has `{id, type, posted_at, text（全文、上限2000字）, permalink, views, likes, replies, reposts, quotes}`. The full text is capped at 2,000 characters. The app reads your own `threads` edge for the list and media insights for each post's metrics. If insights are unavailable, such as for a repost of someone else's post, the metrics stay `null` and `threads.posts_error` reports the number of failures.

### X

The app collects `x.followers` and up to 50 posts in `x.recent_posts[]`, newest first. A post has `{id, posted_at, text（上限2000字）, url, views, likes, reposts, replies}`. Text is capped at 2,000 characters.

**Only tweet-gas holds the X API keys.** In each run, social-gas sends `{ action: "sns_snapshot", sync_token }` as a POST to tweet-gas to get the counts. It uses the same service-to-service token setup as alarm-gas and time-table-gas. Set `TWEET_GAS_EXEC_URL` to the tweet-gas `/exec` URL and `TWEET_GAS_SYNC_TOKEN` to the value of tweet-gas's `SYNC_TOKEN`.

If these properties are missing, all X fields are `null` and there is no error. For a failed connection, `x.x_error` and `x.posts_error` get the same summary. For data collection errors returned by tweet-gas, the app keeps its `x_error` and `posts_error` as-is. The app builds a post's `url` from `post_id` and does not save the URL in the sheet. It keeps `x.username` only in the snapshot.

## History spreadsheet

The app replaces the snapshot each time it collects data. To keep history, `collectSnsCounts` also writes to the Google spreadsheet named by `SNS_HISTORY_SHEET_ID` in Script Properties. It skips history if the property is missing. Do not put the sheet ID in code.

The `account` tab adds a new row for each run. The other tabs keep one row for each key and update that row when new data comes in. This update is called an upsert.

### Social media tabs

- **`account`:** The follower chart uses these rows, so the app keeps each run. Columns: `collected_at`, `ig_followers`, `ig_anemone_followers`, `threads_followers`, `youtube_subscribers`, `total_followers` (main Instagram account, Threads, YouTube, and X), `media_count`, `views_30d`, `non_follower_pct`, `reach_30d`, `accounts_engaged_30d`, `interactions_total` / `likes` / `comments` / `shares` / `saves`, `profile_links_taps_30d`, `profile_links_taps_source`, `follows_30d`, `unfollows_30d`, `yt_total_views`, `yt_video_count`, and `x_followers`. The app leaves cells blank for `null` values. `x_followers` is a newer column at the end. The app reads and writes it by position even when it is missing from an older header. `sns_history` fills in missing headers from their known positions.
- **`media` (key `media_id`):** One row per `recent_media` post. Columns: `collected_at`, `media_id`, `posted_at`, `type`, `caption`, `permalink`, `views`, `reach`, `likes`, `comments`, `shares`, `saves`, `avg_watch_sec`, `total_watch_sec`, `thumbnail_url`, and `duration_sec`. The last two columns were added later. The app uses their positions even if an older header is missing them.
- **`daily` (key `date`):** Instagram follows by day. Columns: `date`, `follows`, `unfollows`, and `collected_at`. Each collection fetches 30 days of `daily_follows` and updates those dates. Older dates stay. If both daily values are `null`, the app does not add a new row or delete an existing one.
- **`threads_media` (key `post_id`):** One row per `threads.recent_posts` post. Columns: `collected_at`, `post_id`, `posted_at`, `type`, `text`, `permalink`, `views`, `likes`, `replies`, `reposts`, and `quotes`.
- **`youtube_media` (key `video_id`):** One row per `youtube.recent_videos` video. Columns: `collected_at`, `video_id`, `published_at`, `title`, `views`, `likes`, and `comments`. These numbers come from the upload list the app already fetches each run, up to 10 videos. Writing history does not make another fetch.
- **`ig_demographics` (key `breakdown_key`):** Instagram follower demographics. Columns: `breakdown_key`, `breakdown`, `key`, `value`, and `collected_at`. The three breakdowns are `age_gender` (for example `25-34/F`), `city` (top cities), and `country` (top countries). Each key gets one row. If a breakdown fails, the app leaves its old rows in place and adds no new ones.
- **`threads_account` (key `metric`):** Threads account metrics for the past 30 days. Columns: `metric`, `value`, and `collected_at`. Metrics: `views_30d`, `interactions_total` / `likes` / `replies` / `reposts` / `quotes`. The app writes a row only if it got a number.
- **`ig_comments` (key `comment_id`):** Comments and replies on your own Instagram posts. Columns: `comment_id`, `media_id`, `parent_comment_id`, `username`, `text`, `posted_at`, `like_count`, `permalink`, and `collected_at`. Each hour the app fetches comments and replies only for posts whose comment count in `media` has gone up. As it fetches a post's comments for the first time, it keeps only those added after the previous run saw the post, so earlier comments do not fill the feed. On later fetches it uses the oldest saved comment as the cutoff.
- **`threads_replies` (key `reply_id`):** Replies to your own Threads posts. Columns: `reply_id`, `post_id`, `username`, `text`, `posted_at`, `permalink`, and `collected_at`. The app reads the conversation only for posts whose reply count in `threads_media` has gone up. It skips your own replies and uses the same cutoff as `ig_comments`.
- The app removes comment and reply rows whose `posted_at` is more than 60 days old on each run. This matches the retention period in `/reader`. Instagram needs `instagram_manage_comments` on the Meta token. Threads needs `threads_read_replies` in the authorization scopes. Grant access again after adding a scope.
- **`x_media` (key `post_id`):** One row per `x.recent_posts` post. Columns: `collected_at`, `post_id`, `posted_at`, `text`, `views`, `likes`, `reposts`, and `replies`. The app builds the URL from `post_id` when reading instead of saving it.

### GA4 tabs

The app writes these five tabs only if `SNS_HISTORY_SHEET_ID` and `GA4_PROPERTY_ID` are both set. If a GA4 request fails, the app skips that tab and logs one line. The run can still succeed and write social media data.

- **`blog_daily` (key `date`):** Daily blog metrics come from GA4, not the saved snapshot. Columns: `date`, `views`, `users`, `sessions`, `avg_speed_ms`, `music_plays`, and `collected_at`. Each run refreshes the full window of 29 calendar days, from `28daysAgo` through `today`. This picks up later GA4 changes; today's numbers are partial. `avg_speed_ms` uses the average value of the `wv_lcp` event (`eventValue / eventCount`, in milliseconds) to measure page speed. `music_plays` is the daily `music_play` event count.
- **`blog_posts` (key `path`):** One row per blog post. Columns: `path`, `title`, `views_28d`, and `collected_at`. The app combines `/<id>` and `/blog/<id>` under `/blog/<id>`, as the front-end ranking does. It checks which IDs are blog posts in the same way as `action=top_articles`. `views_28d` is the last 28 days of views. `title` comes from GA4's `pageTitle`.
- **`blog_pages` (key `path`):** Like `blog_posts`, but it includes pages outside the blog. Columns: `path`, `title`, `views_28d`, and `collected_at`. Blog post paths are combined as above; all other paths, such as the home page and app pages, stay as they are. The UI page rankings include both blog posts and other pages.
- **`blog_totals` (key `window`):** One total row. Columns: `window` (always `28d`), `views`, `users`, `sessions`, and `collected_at`. Adding daily users would double-count people who came back on another day. The app uses GA4's full-window report without any dimensions.
- **`blog_sources` (key `channel`):** Page views by traffic source. Columns: `channel`, `views_28d`, and `collected_at`. The channel comes from `sessionDefaultChannelGroup`.

### How the app writes rows

For tabs updated by key, the app reads the whole tab and merges rows by key. New values replace old values, but a new `null` leaves the old value in place. The app writes the header and one row per key, then removes extra rows. This also removes duplicate `media` rows left over from the old append-only method, which added up to 30 rows for every run.

The app creates missing tabs. It writes column names only when the first row is empty and does not replace an existing header. A failed write does not fail data collection. The app logs one line in the form `SNS history append failed: <要約>` (summary without secrets or URLs).

### Read the history

Call `?action=sns_history` with the same sign-in or share link as `sns_detail`. The `/social` charts use this. The app returns up to the latest 2,400 `account` rows (about 100 days at one run per hour), oldest `collected_at` first. It returns these 14 fields: `collected_at`, `ig_followers`, `threads_followers`, `youtube_subscribers`, `total_followers`, `media_count`, `views_30d`, `non_follower_pct`, `reach_30d`, `interactions_total`, `follows_30d`, `unfollows_30d`, `yt_total_views`, and `x_followers`. Blank values become `null`. If the property or sheet is missing, or the sheet is empty, the app returns `rows: []` instead of an error.

`action=sns_detail` and the default report also read from the sheet. For `blog_pages` and `blog_sources`, the app uses only the batch with the latest `collected_at`. This keeps old `views_28d` counts out of the current rankings. It uses the `date` key for the current `blog_daily` window.

## Troubleshooting

Run the functions below manually from the Apps Script editor. They do not run from a trigger or `doGet`, and they do not change the saved snapshot. The media checks also do not run during collection or change the sheet.

### `debugSnsInsights`

Use this when Instagram counts look wrong. It logs up to the first 3,000 characters of each raw response for `follows_and_unfollows` and `profile_links_taps`, without tokens. It tries six kinds of requests:

- A: The current `breakdown=follow_type` request.
- B: Without `breakdown`.
- C: Without `metric_type`.
- D: The current `total_value` request.
- E: Without `metric_type`, with the count and sum of `values`.
- F: With `period=lifetime`.

A production check on 2026-11-09 confirmed that `FOLLOWER` means follows and `NON_FOLLOWER` means unfollows. In both current request forms, `profile_links_taps` returned zero. Use this function to trace why.

### `debugThreadsFollowers` and `debugThreadsPosts`

Use these when Threads numbers are missing. `debugThreadsFollowers` logs the raw response for `followers_count` from `threads_insights`. `debugThreadsPosts` logs raw responses for the combined account metrics, the post list with a limit of 3, and media insights for the first post. It also logs the values the production parser reads from those responses. Both hide tokens.

### `debugMediaDuration`, `debugMediaDurationMissing`, and `debugMediaUrlMissing`

Use `debugMediaDuration` for a missing video length (`duration_sec`). Pass a `media_id`, or leave it out to use a recent video. The function requests the first and last 512 KB from `media_url`. For each range it logs the HTTP status, byte count, and whether the `moov`, `mvhd`, `mvex`, or `mehd` byte patterns are present. It also logs the raw `mvhd` timescale and duration, the raw `mehd` duration, and the parse result. It does not log the media URL or token.

The default choice in `debugMediaDuration` might already have a measured length. To check unmeasured videos instead, run `debugMediaDurationMissing` with no arguments. It reads `media` like the collector does and picks up to five REELS or VIDEO entries without a length. It gets `media_url` from the Graph API because the sheet does not store it. It runs the same checks for each entry, logs any error, and continues with the rest.

Use `debugMediaUrlMissing` to check why the Graph API leaves out `media_url`. In a production run of `debugMediaDurationMissing` on 2026-11-15, all five entries reported `media has no media_url to probe`. The Graph API objects did not have the URL, so the code could not start parsing.

With no arguments, `debugMediaUrlMissing` checks up to five unmeasured REELS or VIDEO entries. For each one it logs:

1. Whether the recent-list object has `media_url` and which keys are present. It hides the values except for the identifying fields `media_type`, `media_product_type`, and `status`.
2. Whether direct lookup (`GET /{media-id}`) returns the URL, and which keys it returns. It tries without `fields` and with `fields=media_url,media_type,media_product_type`.
3. The result in seconds from `fetchMediaDurationSec_`, if direct lookup returned a URL.

The function never logs the media URL value or the token.

## Setup

- The Google Cloud project already has the Google Analytics Data API enabled. The OAuth consent screen is External in testing mode, with the owner's account as a test user. Link it to both the production and staging Apps Script projects.
- Set `GA4_PROPERTY_ID` to the GA4 property ID for freddiefujiwara.com in both projects.
- `appsscript.json` sets the scopes: `analytics.readonly`, `script.external_request`, `script.scriptapp`, `spreadsheets`, and `youtube.readonly`. The spreadsheet scope lets the app write the history. A project that just added this scope may need to grant access again on its first run.

## Develop and deploy

This project uses the same CI setup as the other `-gas` projects.

- `npm test` runs Vitest with coverage.
- The source is split into modules under `src/*.js`. `src/Code.js` re-exports them. The `MODULES` list in `build.js` sets their order.
- `npm run build` joins the modules in `dist/Code.gs` and copies `appsscript.json` to `dist/`.
- `.github/workflows/node.yaml` runs tests on every branch.
- Pushes outside `main` deploy to staging, using `STAGING_SCRIPT_ID` and `STAGING_DEPLOYMENT_ID`.
- Pushes to `main` (including PR merges) deploy to production, using `DEPLOYMENT_ID`. The `scriptId` in `.clasp.json` is for production.
- The `CLASPRC_JSON` secret holds the clasp credentials.

## Notes

- Apps Script access can expire without warning. If `/exec` returns an error or a sign-in page, run `doGet` from the editor and grant access again.
- The production Apps Script project moved from the My Drive root to `API` on 2026-11-06. The `social-gas-staging` project was created that day (Script ID: `1fHczPxzhetaG4QC2whqGfUGwMuOXWY9o3p-1dquqIcKuv7IatyGp7xiU`). The `freddiefujiwara/social-gas` repository manages both deployments.
