# Loans & Savings — Cloudflare Worker + D1

Same server and app as `venusystem/mahogany` (branch `claude/festive-faraday-bahjk5`, v3.3),
including the subscription lock and the super admin page, plus the fixes listed below.

| Path | What it is |
|---|---|
| `public/` | The app (`index.html`), super admin page (`super.html`), staff manual, PWA files |
| `src/index.js` | Worker entry: `/api/*` to the API, everything else from `public/` |
| `src/api.js` | Server: logins, every save, live sync, activity log, subscription |
| `wrangler.toml` | Worker `loans-saving`, D1 `venus-loans-db` bound as `DB` |

## Deploy
This replaces the old Cloudflare **Pages** pilot (`functions/api/[[path]].js`). It is now a **Worker**.

1. Workers & Pages → Create → Worker → connect Git: repository `venusystem/loans-saving`,
   branch `main`, build command empty, deploy command `npx wrangler deploy`.
2. Settings → Variables and Secrets → add secret **`SUPER_ADMIN_PASSWORD`** (the supplier's password for `/super`).
3. Check `https://<worker>/api/info` returns JSON like `{"hasPin":false,...}`.
4. Settings → Domains & Routes → Custom domain `saving.venusdatasystems.com`
   (first remove the domain from the old Pages project, and any hand-made DNS record for it).
5. Tables are created automatically on the first request (`schema.sql` is for reference).

## Moving existing data in
The old pilot stored everything in table `app_state`; the new server does not read it.
On the old app: **Settings → Download backup** (.json). On the new site: create the admin PIN,
log in as `Admin`, **Settings → Restore**, choose the file. Restore replaces everything.

## Subscription
- The first request starts a 30-day subscription. When it lapses, all staff logins and saves are refused
  with a "contact Venus Data Systems" lock screen. Data is kept, never auto-deleted.
- Renew, lock or unlock at `https://<domain>/super` with `SUPER_ADMIN_PASSWORD`.
- Kept in its own table, so restoring a backup cannot change it.

## Changes on top of mahogany v3.3
- **Late penalty could be wiped by the payment date.** A payment dated on or before an installment's due date
  counts as paying it on time, so its penalty disappears. In v3.3 any staff member could pick the date, and the
  server accepted any date. Now: only the admin can date a payment before today (and must confirm the penalty
  amount that will be removed); everyone else's payments are dated today by the server; only the admin can
  change a recorded payment's date or amount; future dates are refused; each payment records the day it was
  entered and by whom, and the payment list marks back-dated entries.
- **Tellers can register new clients and open savings accounts** (Savings tab → "+ New client & account",
  or right-click a client without an account). Tellers still cannot change an existing client's details.
