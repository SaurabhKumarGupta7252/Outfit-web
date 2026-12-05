# Google Play credit purchases: setup guide

How purchases work, what is already built, and the one-time setup you do in Google Play
Console and on the server. Plans (credit packs) are managed only in the admin panel
(**Credit plans**); the app shows exactly the plans that are switched on there.

## How a purchase works

1. The app loads the plans from `GET /api/v1/store/products` and asks Google Play for each
   plan's price (`productId`). Plans Google doesn't know yet are hidden.
2. The user taps **Buy**. Google Play takes the payment and gives the app a purchase token.
3. The app sends `{productId, purchaseToken}` to `POST /api/v1/store/purchases`.
4. The server asks Google about the token. If it is paid, the plan's credits are added
   **once** (ledger key `play:<token>`), and the purchase is marked `credited`.
5. Only then does the app complete (consume) the purchase, so the plan can be bought again.

### When something goes wrong

| What happened | What the system does |
| --- | --- |
| Payment still pending (e.g. cash/UPI pending) | Stored as `pending`; credits are added when Google confirms. |
| App crashed or lost connection after paying | The purchase stays unfinished in Google Play. Next time the app starts it sends it again and the credits are added. Nothing is charged twice. |
| Google says it was cancelled / token invalid | Stored as `failed`, no credits. The app does not complete it, so Google refunds it automatically within 3 days. |
| User got a refund or chargeback from Google | Every 6 hours (and on **Sync refunds now**) the server reads Google's voided purchases and takes the credits back (purchased credits first, never below zero). Status `revoked`. |
| You refund someone yourself / abuse | Admin → Purchases → **Take back** on that purchase. |
| A purchase is stuck in pending or failed | Admin → Purchases → **Check again** asks Google and credits it if it is now paid. |
| A generation fails | Already automatic: its credits are refunded when it fails. |

## One-time setup

### 1. Upload a build with billing to a testing track
Billing only works for apps published to at least a testing track.
Build a release bundle from the `play-billing` branch and upload it to **Internal testing**
(Play Console → Testing → Internal testing → Create release).

### 2. Create the in-app products
Play Console → **Monetize → Products → In-app products → Create product**, one per plan:

| Product ID (must match the admin panel exactly) | Credits | Suggested price |
| --- | --- | --- |
| `credits_50` | 50 | set your price |
| `credits_100` | 100 | |
| `credits_250` | 250 | |
| `credits_500` | 500 | |
| `credits_1000` | 1000 | |

These five plans already exist in the admin panel. Change their names, credits, badges and
order there anytime; add new plans there and create the same product ID in Play Console.
Activate each product in Play Console.

### 3. Create a service account for the server
1. Google Cloud Console → the project linked to Play Console → **IAM & Admin → Service accounts → Create**.
   No roles are needed in Cloud. Then **Keys → Add key → JSON** and download it.
2. Enable the **Google Play Android Developer API** for that Cloud project.
3. Play Console → **Users and permissions → Invite new users** → the service account's email.
   App permissions for this app: **View financial data, orders, and cancellation survey responses**
   and **Manage orders and subscriptions**.
   (Permissions can take up to 24 hours to start working.)

### 4. Configure the server (Render → Environment)
```
GOOGLE_PLAY_PACKAGE_NAME=ai.outfit.studio
GOOGLE_PLAY_SERVICE_ACCOUNT_JSON=<the whole JSON file, or the file base64-encoded>
```
Redeploy. The admin panel's **Credit plans** page then shows "Google Play is connected",
and the app's Buy button switches on.

### 5. Test without real money
Play Console → **Settings → License testing** → add the Google accounts of your testers.
Their purchases are free test orders (shown as "test" in Admin → Purchases).
Install the app from the internal testing link (not a debug build from Android Studio).

## Database
Run `npm run db:migrate` (migration `0011_play_purchases`: `purchases` table, `badge` and
`description` on `credit_packages`).
