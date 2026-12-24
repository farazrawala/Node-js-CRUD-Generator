# Social inbox (Facebook Messenger + Instagram Direct)

A company-scoped inbox for Facebook Page Messenger conversations and Instagram
Direct conversations of an Instagram Professional account linked to that Page.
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
3. Add **Messenger** → Webhooks for the **Page** object:
   - Callback URL: `https://<api-origin>/pos_admin/api/social-inbox/webhook`
   - Verify token: the value of `META_VERIFY_TOKEN`
   - Fields: `messages`, `messaging_postbacks`, `message_deliveries`, `message_reads`, `message_echoes`
4. Add **Instagram** (Messenger API for Instagram) → Webhooks for the **Instagram** object,
   same callback URL and verify token, field `messages` (plus `messaging_postbacks`, `message_reactions` optional).
5. In the Instagram app settings, the account must be **Professional** and linked to the Page,
   and *Allow access to messages* must be on (Instagram app → Settings → Privacy → Messages → Connected tools).

The backend subscribes each connected Page to the app (`POST /{page-id}/subscribed_apps`) when it connects.

### Permissions

`pages_show_list`, `pages_manage_metadata`, `pages_messaging`, `pages_read_engagement`,
`business_management`, `instagram_basic`, `instagram_manage_messages`.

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
| POST | `/api/social-inbox/connect-page` | `{ pending_id, page_id }` |
| POST | `/api/social-inbox/disconnect` | `{ connection_id? }` (all Pages when omitted) |
| POST | `/api/social-inbox/sync` | `{ connection_id? }` pulls up to 50 conversations × 25 messages per channel |
| GET | `/api/social-inbox/conversations?platform=messenger\|instagram&search=&page=&limit=` | Includes `unread` totals |
| GET | `/api/social-inbox/conversations/:id/messages?page=&limit=` | Oldest first within the page |
| POST | `/api/social-inbox/conversations/:id/reply` | JSON `{ text, attachment: { url } }` or multipart `text` + `file` (Messenger only) |
| POST | `/api/social-inbox/conversations/:id/read` | Clears the unread count |

Public (allowlisted in `middlewares/auth.js`):

| Method | Path | Check |
| --- | --- | --- |
| GET | `/api/social-inbox/webhook` | `hub.verify_token` = `META_VERIFY_TOKEN` |
| POST | `/api/social-inbox/webhook` | `X-Hub-Signature-256` HMAC of the raw body with `META_APP_SECRET` |
| GET | `/api/social-inbox/callback` | Signed, expiring `state` |

## Data

- `social_connection` — one row per company + Page (unique). Encrypted `page_access_token` (`select: false`).
- `social_conversation` — unique per company + connection + platform + customer id (PSID / IGSID), and per company + platform + Meta conversation id.
- `social_message` — unique per company + Meta message id, so webhook, echo and sync never duplicate.
- `social_oauth_pending` — encrypted user token while the shopkeeper picks a Page; TTL 15 min.

Disconnect keeps history but hides it from the inbox and clears the token.

## Reply rules

Replies use `messaging_type: RESPONSE`. Meta allows them only within 24 hours of the
customer's last message. The API returns `can_reply` / `reply_window_ends_at` per conversation,
refuses late replies with `422 reply_window_closed`, and maps Meta's window errors to the same code.
Failed sends are stored with `status: failed` and Meta's error message.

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
7. **Sync now** in settings imports existing conversations.

Tests: `node --test tests/socialInbox.test.js` (database tests use local MongoDB,
`SOCIAL_INBOX_TEST_MONGO_URI` to override; they are skipped when it is unreachable).
