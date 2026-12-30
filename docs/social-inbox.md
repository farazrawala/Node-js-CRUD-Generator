# Social inbox (Facebook Messenger, Instagram Direct and post comments)

A company-scoped inbox for Facebook Page Messenger conversations and Instagram
Direct conversations of an Instagram Professional account linked to that Page,
plus comments on that Page's posts and that Instagram account's media.
Official Meta Graph API only.

Code: `src/socialInbox/` (mounted at `/api/social-inbox` in `routes/api.js`).
Frontend: `ai-pos/src/routes/social_inbox/` (`/social-inbox`, `/social-inbox/settings`).
Permission module key: `social-inbox`.

## Meta app setup

1. In <https://developers.facebook.com/apps>, create an app of type **Business**.
2. Add **Facebook Login for Business**.
   - Valid OAuth Redirect URIs: the value of `META_OAUTH_REDIRECT_URL`,
     e.g. `https://pos.example.com/pos_admin/api/social-inbox/callback`
     (local: `http://localhost:8000/api/social-inbox/callback`; Meta allows `localhost` in development mode).
   - Optional: create a Login configuration with the permissions below and put its id in `META_LOGIN_CONFIG_ID`.
     When `META_LOGIN_CONFIG_ID` is set, the configuration decides the permissions, not the code:
     it **must** also include `pages_read_user_content`, `pages_manage_engagement` and
     `instagram_manage_comments`, or comments will not load and replies will fail.
3. Add **Messenger** → Webhooks for the **Page** object:
   - Callback URL: `https://<api-origin>/pos_admin/api/social-inbox/webhook`
   - Verify token: the value of `META_VERIFY_TOKEN`
   - Fields: `messages`, `messaging_postbacks`, `message_deliveries`, `message_reads`, `message_echoes`, `feed`
4. Add **Instagram** (Messenger API for Instagram) → Webhooks for the **Instagram** object,
   same callback URL and verify token, fields `messages` and `comments` (plus `messaging_postbacks`, `message_reactions` optional).
5. In the Instagram app settings, the account must be **Professional** and linked to the Page,
   and *Allow access to messages* must be on (Instagram app → Settings → Privacy → Messages → Connected tools).

The backend subscribes each connected Page to the app (`POST /{page-id}/subscribed_apps`) when it connects.

**After deploying comment support, every existing Page must be reconnected** (Social inbox →
Settings → Reconnect) so it grants the new permissions and is re-subscribed with `feed`.
Connections saved before this have `features_version < 2`; `GET /status` reports them with
`needs_reconnect: true` and the settings page shows a banner.

### Permissions

`pages_show_list`, `pages_manage_metadata`, `pages_messaging`, `pages_read_engagement`,
`business_management`, `instagram_basic`, `instagram_manage_messages`,
`pages_read_user_content`, `pages_manage_engagement`, `instagram_manage_comments` (comments).

In **development mode** only people with a role on the app (admin/developer/tester) and
their Pages work. Real customers need **Advanced Access** for each permission through
**App Review**, plus Business Verification.

## Environment (backend only)

Each company can enter its own App ID and App Secret on the POS Company page
(`company.meta_app_id` / `meta_app_secret`, secret encrypted). When both are set they
are used instead of `META_APP_ID` / `META_APP_SECRET`.

| Variable | Purpose |
| --- | --- |
| `META_APP_ID` | App id |
| `META_APP_SECRET` | App secret. Signs OAuth state, verifies `X-Hub-Signature-256`. Never in the frontend. |
| `META_VERIFY_TOKEN` | Random string typed into the webhook settings |
| `META_GRAPH_VERSION` | Default `v21.0` |
| `META_OAUTH_REDIRECT_URL` | Exact callback URL registered in Facebook Login |
| `META_LOGIN_CONFIG_ID` | Optional Login for Business configuration id |
| `SOCIAL_TOKEN_ENCRYPTION_KEY` | 32+ chars. Page tokens are AES-256-GCM at rest. Required in production. Changing it means reconnecting Pages. |
| `POS_FRONTEND_URL` | POS origin + base path for the post-login redirect, e.g. `https://pos.example.com/pos` |

Missing values return `503` with `code: social_inbox_not_configured` and the list of missing names;
`GET /status` reports them as `missing_config`.

## API

Authenticated (Bearer token, company from the token):

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/social-inbox/status` | Connections (no tokens) and config state |
| GET | `/api/social-inbox/connect-url` | Facebook Login URL with signed state (15 min) |
| GET | `/api/social-inbox/pending/:id` | Pages to choose from when the login shared several |
| GET | `/api/social-inbox/integrations` | Stores this company can link. One store maps to one connected Page. |
| POST | `/api/social-inbox/connect-page` | `{ pending_id, page_id, integration_id }` |
| PATCH | `/api/social-inbox/connections/:id` | `{ integration_id }` links the Page to one store |
| POST | `/api/social-inbox/connections/:id/resubscribe` | Retry Page webhook subscription |
| POST | `/api/social-inbox/disconnect` | `{ connection_id? }` (all Pages when omitted). Frees the store link. |
| POST | `/api/social-inbox/sync` | `{ connection_id? }` catch-up import. `{ live: true }` pulls only recent chats when webhooks are quiet. Live chat uses the webhook. |
| GET/PUT | `/api/social-inbox/connections/:id/bot-settings` | Per-Page bot on/off, suggest/auto, hours, handoff |
| GET/PUT | `/api/social-inbox/connections/:id/bot-prompt` | Per-store prompt, instructions, FAQ |
| POST | `/api/social-inbox/connections/:id/bot-prompt/preview` | `{ sample_customer_message }` draft only |
| GET | `/api/social-inbox/conversations/:id/bot-session` | bot / human / paused |
| POST | `/api/social-inbox/conversations/:id/handoff` | Staff takes over |
| POST | `/api/social-inbox/conversations/:id/resume-bot` | Bot may answer again |
| GET | `/api/social-inbox/bot-logs` | `connection_id`, `conversation_id` |
| GET | `/api/social-inbox/conversations?platform=messenger\|instagram&search=&page=&limit=` | Includes `unread` totals |
| GET | `/api/social-inbox/conversations/:id/messages?page=&limit=` | Oldest first within the page |
| POST | `/api/social-inbox/conversations/:id/reply` | JSON `{ text, attachment: { url } }` or multipart `text` + `file` (Messenger only) |
| POST | `/api/social-inbox/conversations/:id/read` | Clears the unread count |
| GET | `/api/social-inbox/comments?platform=messenger\|instagram&search=&page=&limit=` | Comment threads (one per top-level comment), with `unread` totals |
| GET | `/api/social-inbox/comments/:id` | `{ thread, data: [comments oldest first] }` |
| POST | `/api/social-inbox/comments/:id/reply` | `{ text }` — public reply on the top-level comment |
| POST | `/api/social-inbox/comments/:id/read` | Clears the thread's unread count |

Public (allowlisted in `middlewares/auth.js`):

| Method | Path | Check |
| --- | --- | --- |
| GET | `/api/social-inbox/webhook` | `hub.verify_token` = `META_VERIFY_TOKEN` |
| POST | `/api/social-inbox/webhook` | `X-Hub-Signature-256` HMAC of the raw body with `META_APP_SECRET` |
| GET | `/api/social-inbox/callback` | Signed, expiring `state` |
| GET | `/api/social-inbox/public-catchup?token=META_VERIFY_TOKEN` | Cron catch-up for missed webhooks |

## Data

- `social_connection` — one row per company + Page (unique). Encrypted `page_access_token` (`select: false`). `integration_id` links the Page to one store. Webhook health: `webhook_subscribed`, `last_webhook_at`.
- Live messages arrive on `POST /webhook`. The inbox reads the database. **Sync now** only imports older history or fills gaps.
- If `last_webhook_at` is empty or older than 2 minutes, the server also pulls recent conversations every 15 seconds and the open inbox asks for the same live catch-up. That keeps messages and auto-reply working while the Meta callback URL is being fixed.
- One connected Page maps to one `integration`. Example: Nightsuit.pk Page → Nightsuit.pk store. Bot lookups use that store's orders.
- `social_conversation` — unique per company + connection + platform + customer id (PSID / IGSID), and per company + platform + Meta conversation id.
- `social_message` — unique per company + Meta message id, so webhook, echo and sync never duplicate.
- `social_comment_thread` — one per top-level post comment, unique per company + platform + Meta comment id. `platform: messenger` means a Facebook Page post.
- `social_comment` — the top-level comment and its replies, unique per company + Meta comment id. Our own top-level comments are ignored; our own replies are stored under threads we track.
- `social_oauth_pending` — encrypted user token while the shopkeeper picks a Page; TTL 15 min.

Disconnect keeps history but hides it from the inbox and clears the token.

## Reply rules

Replies use `messaging_type: RESPONSE`. Meta allows them only within 24 hours of the
customer's last message. The API returns `can_reply` / `reply_window_ends_at` per conversation,
refuses late replies with `422 reply_window_closed`, and maps Meta's window errors to the same code.
Failed sends are stored with `status: failed` and Meta's error message.

Comment replies are **public** and have no 24-hour window. Facebook: `POST /{comment-id}/comments`;
Instagram: `POST /{ig-comment-id}/replies`, always on the thread's top-level comment.
Sync imports the comments of the 10 most recent posts / media (25 comments and 25 replies each).
Permission errors return `code: comment_permission_missing` with a reconnect hint.

## Local test

1. Set the env vars above in `.env`, run `npm run dev` (port 8000).
2. Expose the API for webhooks: `ngrok http 8000`, then use
   `https://<id>.ngrok-free.app/api/social-inbox/webhook` as the callback URL in Meta.
3. Run the POS (`npm run dev:local` in `ai-pos`), open **Social inbox → Settings**, click **Connect Facebook Page**,
   log in with an app admin/tester and pick a test Page.
4. Check the handshake:
   `curl "http://localhost:8000/api/social-inbox/webhook?hub.mode=subscribe&hub.verify_token=$META_VERIFY_TOKEN&hub.challenge=123"` → `123`.
5. From another (tester) account, message the Page on Messenger or the Instagram account;
   the conversation appears in **Social inbox** within a few seconds.
6. Reply from the POS; the message shows *sent*, then *delivered* / *read* as Meta reports it.
7. **Sync now** in settings imports existing conversations. After the Page is subscribed, a new customer reply appears without Sync.
8. Link the Page to one store, then optionally enable the auto-reply bot for that Page.

Tests: `node --test tests/socialInbox.test.js` (database tests use local MongoDB,
`SOCIAL_INBOX_TEST_MONGO_URI` to override; they are skipped when it is unreachable).
