# Play launch — where we stopped (4 Nov 2026)

Resume sheet. Everything below was verified in Play Console or on the build
machine on 4 Nov 2026. Pick this file up first; nothing else needs re-deriving.

## State: closed testing is LIVE

| Item | Value |
| --- | --- |
| App id | `com.mtltrader.app` |
| Track version | **1.0.4**, version code **5** uploaded to Closed testing – Alpha on 4 Nov 2026, but **still in Google review** at 19:20 the same evening — testers keep receiving **1.0.3 / code 4** until it is approved |
| Built | **1.0.4**, code **5** — release-signed `app-release.aab`, 64,216,166 bytes, built 4 Nov 2026 18:48 |
| Track | Closed testing – Alpha (Active, 178 countries) |
| Published | 4 Nov 2026 (Console: "Last published on November 4, 2026") |
| Testers | Google Group `mtl-trader-testers@googlegroups.com` |
| Feedback email | `support@mtlledger.com` |
| Play Billing products | 4 subscriptions **Active** (4 Nov 2026), each with one activated, priced base plan |
| Play API access | Service account `play-billing@mtl-trader.iam.gserviceaccount.com` **Active**; its JSON key is in Vercel (Production) |
| Production track | Inactive — awaiting the 14-day rule |
| Database | Migrated through `20261116` (signup trigger); `/api/health` reports every RPC ready and none missing |
| Git | `main` pushed to `origin`, tree clean — production verified serving the pushed commit |

## 1 Dec 2026 — production release rejected: accessibility not described in the listing

Play's Policy status reads **Accessibility API policy: Missing description in
Play Listing**, enforced 1 Dec 2026, with the previous version still serving
users:

> We were unable to approve your app because the app description on the play
> store does not reflect the use of AccessibilityService API.

This is the listing, not the declaration. **App content → Accessibility
services** was already answered, but the long description only mentioned the
service in one clause of the "Daily stop" bullet, which is not a description of
the API's use.

Fixed in `docs/PLAY_LISTING.md`: the description now carries a dedicated
`ACCESSIBILITY SERVICE (ANDROID)` section near the top that names the
`AccessibilityService` API, says the MT5 freezer is the only feature using it,
that it compares the foreground package name and never reads screen content,
that nothing is collected or shared, that it is opt-in (in-app disclosure →
Agree → Android Settings) and can be switched off at any time, and that no
other policy purpose applies. It also states plainly that the journal works
without it — the same claims `_FreezerDisclosureDialog` makes in the app and
`mt5_freeze_service.xml` declares (`canRetrieveWindowContent="false"`,
`isAccessibilityTool="false"`).

Still to do, in the Console: paste the new description, confirm the
Accessibility services answers still match it, then resubmit from Policy status.
No new bundle is needed for a listing change.

## 16 Nov 2026 — the freezer cannot fire until the web app is deployed

The 1.0.8 phone build asks `/api/day-state` on every tick and production answers
**404**: `src/app/api/day-state/` and `src/lib/daily-stop.ts` are still
uncommitted, so the deployed commit predates them. Consequences observed on a
Pixel 7a against production:

- No soft-lock banner ever appears, whatever the loss. `/api/prop-rules` (401
  without a token) and `/api/import` are live, so only the daily-stop route is
  missing.
- Pointed at `next dev` on this machine the same build reads
  `rules.limit = 50` and `state.breached = true` correctly.

So the recording of the accessibility declaration has to wait for a deploy that
carries `/api/day-state`. Two app bugs surfaced while filming and are fixed in
the working tree: the gate wraps the Navigator, so `showDialog` from it threw and
the banner's Unfreeze/disclosure did nothing (now routed through
`dayGateNavigatorKey`), and the disclosure's tap target covered the tab bar.

## 15 Nov 2026 — the 1.0.8+9 draft is blocked on permission declarations

Play refuses to save the closed-testing release with **2 Errors**, both reading
*"This release includes permissions that haven't been declared. Go to Sensitive
app permissions to update your permission declarations."* The uploaded bundle's
manifest is fine — it requests `INTERNET`, `RECORD_AUDIO`,
`SYSTEM_ALERT_WINDOW`, `ACCESS_NETWORK_STATE`, `BIND_JOB_SERVICE`, `DUMP`, plus
`BIND_ACCESSIBILITY_SERVICE` on the freezer service. Two capabilities are new
since the 1.0.4+5 bundle that passed review, and they are what the console is
asking about:

| Capability | Declared in | Where the declaration goes |
| --- | --- | --- |
| Accessibility service (`Mt5FreezeService`) | `<service>` in `AndroidManifest.xml` + `res/xml/mt5_freeze_service.xml` | App content → Sensitive app permissions → **Accessibility API** |
| Display over other apps (`SYSTEM_ALERT_WINDOW`) | `uses-permission` in `AndroidManifest.xml` | The same page, if it lists the permission; users grant it in Settings either way |

Open **App content → Sensitive app permissions** first: it names the flagged
permissions with an alert, so there is nothing to guess. No manifest edit clears
this error other than deleting the feature, and the freezer is what makes the
soft lock real on the phone.

Use this for the accessibility declaration: *"MTL Ledger is a trading journal.
Its optional 'MT5 freezer' lets a trader block their own MetaTrader 5 app for
the rest of a day after a self-set loss limit is hit. The service only detects
which package is in the foreground and draws a cover over MT5; it does not
read screen content (`canRetrieveWindowContent=false`), collect, or transmit
data. It is switched on by the trader in Android Settings, can be switched off
there at any time, and the journal works without it."*

Two things the review expects, now in place:

- a prominent in-app disclosure before the permissions are requested —
  `_FreezerDisclosureDialog` in `lib/screens/day_lock_gate.dart`, shown on the
  banner's *Freezer is off* tap; Settings opens only after **Agree**;
- `android:isAccessibilityTool="false"` in `mt5_freeze_service.xml` — the
  service is an app blocker, not a disability tool, and claiming otherwise is
  what Play rejects.

### The declaration form, field by field

The form is **App content → Accessibility services** (linked from the release
error). Answers, on 15 Nov 2026:

| Field | Answer |
| --- | --- |
| Usage — why does the app need the AccessibilityServices API | **App functionality** only. Nothing else applies: the service feeds no analytics, sends no communications, serves no ads, and is not fraud prevention, personalisation or account management. Extra ticks are a rejection cause, not a safety margin. |
| Sensitive data — do you collect and/or share personal or sensitive user data using the API | **No.** The only thing the service reads is the foreground package name, it is compared on-device and kept in `SharedPreferences` for this app's own use; nothing is sent to Supabase or anywhere else. If a future release ever syncs which app was in front, this becomes **Yes** and needs the data type, purpose and a privacy-policy line. |
| Prominent disclosure — video link | Unlisted YouTube (link sharing on, no sign-in, ≤ 3 min). Shot list below. |
| Video requirements acknowledgement | Tick it. |

The video has to show, in this order:

1. the app being opened on the phone;
2. the normal-usage route to the disclosure — the soft-lock banner's *Freezer
   is off — tap to turn it on*;
3. the `_FreezerDisclosureDialog` read in full, scrolling slowly if needed;
4. consent: **Agree** → Android Accessibility settings → enable *MT5 freezer* →
   back → tap again → **Display over other apps** granted;
5. the feature working: MT5 open, covered by the freeze sheet, tapping *Open
   MTL Ledger to unfreeze* landing in the journal;
6. non-consent: tap the link again, press **Not now** (Settings does not open),
   then tap a second time to show the disclosure comes back.

To get the banner on screen, use a test account with `lock_mode = 'soft'` and a
small `daily_loss_limit`, then log a losing trade past it. Record it from the
1.0.8+10 build, not the older one from Play — the disclosure does not exist in
those bundles. Keep the link current: Play asks for a fresh video with each new
submission that changes this flow.

Then reopen the draft (no new bundle: the declaration is app-level and applies
to every later release). Accessibility declarations are reviewed by hand, so
allow days. Leave the production track alone until it passes.

## Version codes already burned

`1` (old internal 1.0.0), `2` (1.0.1, had the photo permission), `3` (1.0.2,
discarded draft), `4` (1.0.3), `5` (1.0.4, the Play-billing build — uploaded and
rolled out to Alpha 4 Nov 2026), `6`–`17` (through the 1.0.15 release), `18`
(1.0.16, refused on upload 4 Dec 2026 with *Version code 18 has already been
used*). The next code after it is `19`, which is what `pubspec.yaml` now carries.

Play never re-releases a version code, *including* codes from drafts that were
discarded before rollout. Do not upload the same AAB twice and do not discard a
draft after its bundle is accepted.

## What changed for this release

- `mobile_flutter/pubspec.yaml` — `version: 1.0.3+4`
- `mobile_flutter/android/app/src/main/AndroidManifest.xml` — removed
  `READ_MEDIA_IMAGES`. Remaining permissions: `INTERNET`, `RECORD_AUDIO`,
  `ACCESS_NETWORK_STATE`, `BIND_JOB_SERVICE`, `DUMP`.
- `mobile_flutter/README.md` — permission note updated.
- The Play **Photo and video permissions** declaration was submitted with a
  truthful statement (permission removed in 1.0.2/1.0.3; the app only uses the
  Android system photo picker). Without submitting it the release could not be
  saved at all — the error appears even when the uploaded bundle no longer
  requests the permission, because an older bundle in the app still does.

## Build command (unchanged)

```bash
cd mobile_flutter
flutter build appbundle --release \
  --dart-define-from-file=dart_defines.json \
  --dart-define=PLAY_BUILD=true
```

Flutter lives at `/c/Users/JeyMTLL/Desktop/ZANGA/flutter_sdk/bin/flutter`.
Output: `build/app/outputs/bundle/release/app-release.aab` (~61 MB).

Verify before uploading:

```bash
M=$(find build/app/intermediates -name AndroidManifest.xml -path "*merged*release*" | head -1)
grep -o 'versionCode="[0-9]*"' "$M"; grep -o 'versionName="[^"]*"' "$M"
unzip -p build/app/outputs/bundle/release/app-release.aab base/manifest/AndroidManifest.xml | grep -c READ_MEDIA
```

`grep -c` printing `0` exits 1 — that is a pass, not a failure.

**The 1.0.4+5 bundle passed all three on 4 Nov 2026:** `versionCode="5"`,
`versionName="1.0.4"`, `READ_MEDIA` count `0`, and `keytool -printcert -jarfile`
reports `CN=MTL Trader, O=MTL Trader, L=Nairobi, C=KE`, SHA384withRSA — the
release key, not the debug fallback. The app now sells every subscription through
Google Play in all builds, so `--dart-define=PLAY_BUILD=true` is optional: it is
harmless if your build line already passes it, but nothing reads it any more.

## How a tester installs

Two links, group first:

1. `https://groups.google.com/g/mtl-trader-testers` — Join group (setting is
   *Anyone can join*; if it shows **Ask to join**, approve them under
   People → Pending members).
2. `https://play.google.com/apps/testing/com.mtltrader.app` — Become a tester →
   Download it on Google Play.

The testing link fails if opened before joining (or while Google has not yet
synced the membership, ~2–5 min), and it only works for the account that joined
the group and is signed into Play on the phone. The public store URL
(`play.google.com/store/apps/details?id=com.mtltrader.app`) is not the testing
link.

Testers must stay opted in and keep the app installed. Uninstalling or leaving
the program resets their contribution.

## Why the phone still shows 1.0.3 (4 Nov 2026)

Uploaded is not available. On the Alpha *Releases* tab the new release reads
**5 (1.0.4) — In review**, while **4 (1.0.3)** reads *Available to selected
testers · Released Nov 4 2:48 AM*. Google has to approve the bundle before any
tester — the publisher account included — can install it, so:

- the testing link says *You are a tester* (correct),
- the app page offers only **Open**, and
- **Updates available** in Play lists nothing, because Play has no approved
  newer build for that account.

Nothing to fix: the release simply has not cleared review. Review length is the
only unknown (hours, occasionally a day or more) and Play notifies by email when
the release goes live. Confirm by the release line changing to *Available to
selected testers*; the update then appears in Play within minutes.

The `edits/{id}/tracks` API reports the release as `status: completed` while it
is still in review — `completed` means the rollout reached 100%, not that Google
approved it. Review state exists only in the Console, so never read `completed`
as "testers can install it".

## The 14-day clock

Play requires **≥12 testers opted in continuously for 14 days** before production
access can be requested. Clock started 4 Nov 2026, so the earliest application is
**18 Nov 2026** — and only if 12 distinct accounts have been opted in the whole
time.

Check progress: Play Console → Dashboard → *Production access* card, or
Closed testing – Alpha → Testers tab (it shows how many are opted in).

Then: **Dashboard → Apply for production access** → answer the questionnaire
(how you recruited testers, what they tested, what you fixed) → submit →
Create production release with the same AAB approach (bump the version code
first) → roll out in stages.

## Signup: "Database error saving new user" — fixed 4 Nov 2026

One account could not be created. Supabase Auth answers that generic message for
*any* failure of its own `auth.users` insert, which is why the client error said
nothing useful. The profile trigger was the fault: an invoker function cannot
write `public.users` past RLS and the revoked INSERT grant (`20261019`), and a
leftover row holding the email could abort the same insert on the unique key.

`public.handle_new_user()` now runs `SECURITY DEFINER` with a pinned
`search_path` and inserts with `ON CONFLICT DO NOTHING`, and any hand-made
trigger on `auth.users` is dropped first. Applied by hand to the live project as
`supabase/migrations/20261116_new_user_profile_trigger.sql`; a real sign-in
immediately afterwards proved it. `20261117_backfill_missing_profiles.sql` is a
guard for databases built fresh — it inserted nothing here, where the
missing-profile count was 0.

## Still to do after production (Play Billing is not testable yet)

Billing cannot be exercised until the app is installed **from Play** with a
licence-tester account, and until the Console/API pieces exist:

1. Payments profile active on the developer account.
2. ~~Monetise with Play → Products → Subscriptions~~ — **done 4 Nov 2026.** All
   four exist with the ids from `docs/ANDROID_RELEASE.md` (`basic_month` /
   `basic-month`, `basic_year` / `basic-year`, `pro_month` / `pro-month`,
   `pro_year` / `pro-year`), each base plan **Active** and priced from the USD
   list price ($12 / $120 / $29 / $290), 7-day grace, automatic account hold,
   all countries. Activating a base plan is what makes a product visible to
   Play Billing; a draft one is simply absent from `queryProductDetails`.
3. ~~Service account~~ — **done 4 Nov 2026.** Cloud project `mtl-trader` (org
   `jfx064-org`) with the **Google Play Android Developer API** enabled, service
   account `play-billing@mtl-trader.iam.gserviceaccount.com`, JSON key created.
   Granted *View financial data, orders, and cancellation survey responses* +
   *Manage orders and subscriptions* through **Users and permissions → Invite new
   users**: the page is `/console/developers/<developer-id>/api-access`, the new
   menu has no *Settings* item, and linking the Cloud project to Play is not
   required. The org constraint `iam.disableServiceAccountKeyCreation` blocked
   key creation and had to be unenforced at project scope first:
   `gcloud alpha resource-manager org-policies disable-enforce
   iam.disableServiceAccountKeyCreation --project=mtl-trader`, which needs
   `roles/orgpolicy.policyAdmin` granted at the **organization**, not the project.
4. ~~Vercel env~~ — **done 4 Nov 2026.** `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (raw
   JSON, Production only, marked sensitive) and
   `GOOGLE_PLAY_PACKAGE_NAME=com.mtltrader.app`, then a redeploy. A paste Vercel
   has mangled is not silently guessed at: `serviceAccount()` returns null and
   the route answers `503 Google Play billing is not configured yet`, so the
   base64 form (`base64 -w0 key.json`) is the fallback if that ever appears.

   **Proven on 4 Nov 2026:** the downloaded key signs a JWT that Google exchanges
   for an access token (`200`), and `androidpublisher/v3/applications/com.mtltrader.app/subscriptions`
   lists all four products with their base plans. That covers the three things a
   purchase would otherwise have to discover: the key is valid, the *Google Play
   Android Developer API* is enabled, and the Play permission grant is right.
5. ~~License testing~~ — **not needed for the publisher account.** Google treats
   the publishing account as a licence tester automatically; the test phone is
   signed in as `jfx064@gmail.com`. Configured at *Manage account → Play apps
   settings → Monetization settings → License testing* (there is no *Settings*
   item in the app-scoped sidebar, which is what made it unfindable). The
   Android Publisher API's `testers` resource only accepts `googleGroups` —
   `emails` is rejected with *Unknown name "emails"* — so Alpha testers exist
   solely as the group `mtl-trader-testers@googlegroups.com`, verified
   `200 {googleGroups: [...]}` on 4 Nov 2026.
6. Buy each plan once from the Play-installed build; confirm the row in
   `google_play_subscriptions` gets `acknowledged = true` and the plan unlocks.

## Console items still open

- **Data safety** form (App content) — not yet completed.
- Store listing: AI-generated asset label — choose *Label assets as created or
  edited using AI* and tick only the five phone screenshots, not the icon or
  feature graphic.
- Production release has never been created.

## Files worth knowing

| Path | Why |
| --- | --- |
| `docs/ANDROID_RELEASE.md` | keystore, signing, build, billing setup detail |
| `docs/PLAY_LISTING.md` | listing copy, screenshots, product ids |
| `mobile_flutter/lib/services/play_billing.dart` | purchase flow |
| `src/app/api/billing/google/verify/route.ts` | server-side verification + ack |
| `src/lib/google-play.ts`, `src/lib/google-billing.ts` | Google API client |
| `supabase/migrations/20261115_google_play_billing.sql` | `google_play_subscriptions` |
| `supabase/migrations/20261116_new_user_profile_trigger.sql` | profile row created on every signup |
| `store/` | icon, feature graphic, mockups |

## Git and deploy state

The launch push is committed and pushed to `origin/main`, and the Vercel deploy
was confirmed by polling `/api/health` until its `commit` field stopped reporting
the old `04e96d8`. The app's Play purchase verification route is therefore live:
`POST /api/billing/google/verify` answers `401 Unauthorized` (it checks the
session before the Play credentials), `GET` answers `405`.

The 4 Nov redeploy that carried the Play credentials serves `commit: c0eff7b`,
which is live and answers `200`. `/api/health` still cannot date an
environment-only change, so the key itself was checked directly instead — see
the access-token proof in step 4 above. If a paste ever gets mangled the symptom
is `503 Google Play billing is not configured yet`, not a failed purchase.

Unrelated quirk seen that evening: this machine could not open TCP to the
project's anycast addresses (`216.198.79.131`, `64.29.17.131`, ports 80 and 443)
while the sibling `.3` addresses in the same ranges opened instantly, and an
independent fetch of the same URL returned `200`. The deployment was healthy
throughout; reaching it from the dev machine is what failed.

`/api/health` on 4 Nov 2026: database ok, 24 of 24 RPCs ready, no missing
migrations, `config` complete, Paddle live with all four price ids, AI resolved
to Gemini, `features.avatars` ready.

## Open outside the Play Console

- **Hosted sync is enabled for the phone → PC test.** `MT5_HOSTED_SYNC_ENABLED
  = true` (see `src/lib/features.ts`) and `kMt5SyncEnabled = true` on mobile, so
  the broker-connect card is live. It only works while
  `supervisor/mt5_supervisor.py` runs on this PC; without it a connection queues
  as `pending` and never claims. Fund a real supervisor host before public
  launch. The desktop EA path is independent and does not need it.
