# Nexus — what happens next (Microsoft + iPhone app)

Written 29 November 2026, right after Outlook Calendar went live.
This is the working plan. The older plans it builds on:
`MICROSOFT_PLAN.md` (how Outlook Calendar was built),
`MICROSOFT_VERIFICATION.md` (Microsoft's paperwork),
`LAUNCH_CHECKLIST.md` (everything else before real users) and
`ROADMAP.md` (the product arc).

Each step says who does it: **You** (accounts, money, legal: only
you can) or **Claude** (code, tests, deploys).

---

## Where things stand today

**Live on production** (nexus-sage-one-19.vercel.app):

- Outlook Calendar alongside Google and iCloud: connect, read, create,
  edit, delete, undo, one merged calendar with duplicates removed.
- Landing and sign-in pages mention Outlook.
- Commit `68d911f` on branch `claude/microsoft-outlook-calendar`.
  The August build can still be restored from Vercel in about a minute.

**Sitting in the folder, not committed, not live:**

- Outlook **Mail** work started in another session: `lib/mail/`,
  `app/api/microsoft/mail/`, `supabase/migrations/006-microsoft-mail.sql`,
  six new test files, and changes to about 30 existing files (Gmail
  routes, chat, brief, filters). Nobody has reviewed or tested it yet.

**Not done yet:**

- Outlook Calendar hasn't been tried with real all-day events,
  recurring series, Teams meeting links, or deleting an event you were
  invited to (rather than one you created).
- Microsoft shows an "unverified" warning on its consent screen. Work
  and school accounts may be blocked entirely until publisher
  verification is done.
- Production still uses Clerk **test** keys ("Development mode" on the
  sign-in page) and a `.vercel.app` address.
- There's no iPhone app.

---

## Phase 0 — Tidy up (this week)

- [ ] **Claude:** create a `main` branch from `68d911f` and make it the
      GitHub default and Vercel's production branch. Right now
      production comes from a feature branch and the repo's default is
      an old setup branch, which makes future pushes easy to get wrong.
- [ ] **Claude:** delete the three helper launchers (`Set Microsoft
      secret.command`, `Start Nexus dev.command`, `Push Microsoft
      branch.command`) once you've confirmed you don't need them.
- [ ] **You:** decide on the Outlook Mail work: keep and finish it
      (Phase 1b) or set it aside on its own branch.

## Phase 1 — Finish Microsoft

### 1a. Prove Outlook Calendar on real data
- [ ] **Claude** (with you signed in): create an all-day event, a
      weekly series, and a Teams meeting in Outlook, then check that Nexus
      shows, edits, deletes and undoes each correctly. Also delete an
      event you were invited to. Fix anything that breaks.

### 1b. Outlook Mail (if kept)
- [ ] **Claude:** review the uncommitted mail code, run the tests, fix
      failures, and test it live against your Outlook inbox: brief, triage,
      drafts, archive and undo, filters.
- [ ] **You:** run `supabase/migrations/006-microsoft-mail.sql` in Supabase.
- [ ] **You:** add the `Mail.ReadWrite` and `MailboxSettings.ReadWrite`
      permissions to the Nexus app in Entra. Nexus never asks for
      `Mail.Send`; it only saves drafts.
- [ ] **Claude:** preview deploy → check → production, same as Calendar.

## Phase 2 — Launch foundation (both Microsoft and Apple need this)

Both Microsoft verification and the App Store need a real domain,
production sign-in and finished legal pages. Do these once and both
tracks unblock.

- [ ] **You:** buy a domain (for example `getnexus.app`) and attach it
      to the Vercel project.
- [ ] **You:** create a Clerk **production** instance on that domain and
      paste the `pk_live_` / `sk_live_` keys into Vercel. **Turn on Sign
      in with Apple at the same time** (the App Store needs it; see
      Phase 4).
- [ ] **Claude:** switch `NEXT_PUBLIC_APP_URL`, `GOOGLE_REDIRECT_URI` and
      `MICROSOFT_REDIRECT_URI` to the new domain. **You** add the new
      redirect URLs in Google Cloud and Entra.
- [ ] **You:** fill in `lib/site.ts` (legal name, contact email), and
      have someone qualified review `/privacy` and `/terms`.
- [ ] **Claude:** update `/privacy` to cover Outlook data and the iPhone
      app (push tokens, on-device calendar access).

## Phase 3 — Microsoft verification

All steps are in `MICROSOFT_VERIFICATION.md`. In short:

- [ ] **You:** make sure the Nexus app registration is in an
      **organizational** Entra tenant tied to your company and domain.
      If it isn't, re-register it there. **Claude** updates the client ID
      and secret afterwards; you paste the new secret.
- [ ] **Claude:** add `/.well-known/microsoft-identity-association.json`
      and deploy it. **You:** click *Verify and save domain* in Entra.
- [ ] **You:** enroll in Microsoft's AI Cloud Partner Program (free, but
      business vetting takes days), then enter the Partner One ID in
      Entra to get the blue "verified" badge.
- [ ] **Claude:** test connecting from a fresh personal account and a
      work account; the consent screen should show your domain and the
      badge.

Free; mostly waiting. Start the Partner Program enrollment as soon as
the domain exists.

## Phase 4 — The iPhone app

### The approach

A **native iPhone app** (Swift / SwiftUI) with every web feature, as
decided on 29 November 2026. It starts in **January 2027**, after the
web launch. It talks to the same backend the website uses (the existing
`/api/...` routes) and signs in through Clerk's iOS SDK, so nothing on
the server is duplicated.

Being native also avoids Apple's main rejection reason for web-based
apps: guideline 4.2 (minimum functionality) turns down apps that offer
nothing beyond the website in Safari. Nexus adds things the website
can't do:

1. **Push notifications.** Stage 3 of `ROADMAP.md` ("it notices"):
   "You promised Sarah the deck 3 days ago", "Meeting in 15 min, no
   prep read". Needs an Apple Push key and a small server change.
2. **Home-screen and lock-screen widget.** Today's brief headline and
   the next event. Written in Swift (WidgetKit), fed by a small API
   endpoint.
3. **On-device calendars (EventKit).** Read the calendars already on
   the phone, including iCloud, without the iCloud app-specific password.
   That alone fixes the clunkiest part of today's setup.
4. **Native voice.** The talk-to-Nexus orb using the iPhone's audio
   session, so it keeps working with the screen locked and handles
   AirPods properly.

Optional later: a share extension ("send this to Nexus") and Siri
shortcuts.

### Rules the app must meet

- **Sign-in screens open in the system browser sheet, not inside the
  app.** Google blocks its sign-in page inside embedded web views.
  Google, Microsoft and Clerk sign-in all go through Apple's
  authentication sheet, then return to the app via a universal link
  on the new domain.
- **Sign in with Apple** (guideline 4.8). Apps that offer Google sign-in
  must also offer an equivalent privacy-focused login. Clerk supports
  it, so turn it on in Phase 2.
- **Delete account inside the app** (guideline 5.1.1). Nexus already
  has this in Settings. Make sure it's reachable in the app.
- **Privacy:** fill in the App Store privacy "nutrition label" and add a
  privacy manifest file to the Xcode project.
- **A reviewer login.** Apple's reviewers have to be able to sign in and
  see real-looking data. Make a demo account with sample mail and
  calendar events. While Google verification is pending, that Google
  account must be on the test-user list.
- **Payments:** Stripe isn't built yet. Before charging inside the app,
  check Apple's current in-app purchase rules for subscriptions; they've
  changed in the US recently. Not needed for a free launch.

### Steps

- [ ] **You:** join the Apple Developer Program ($99/year). Enrolling as a
      company needs a D-U-N-S number (free, can take a week or two);
      enrolling as an individual is faster but shows your own name on
      the App Store.
- [ ] **You:** install Xcode on your Mac.
- [ ] **Claude:** create the native iOS project (`ios/`, SwiftUI) with
      Clerk sign-in and screens for brief, email, calendar, reminders,
      assistant, activity, memory and settings, calling the existing API
      routes. Set up universal links
      (`/.well-known/apple-app-site-association`).
- [ ] **Claude:** open the Google and Microsoft connect flows in the
      system authentication sheet (ASWebAuthenticationSession).
- [ ] **Claude:** push notifications end to end: device registration,
      a `push_tokens` table (new migration), sending from the hourly brief
      job, and a settings toggle. **You:** create the Apple Push key in
      the developer portal and paste it into Vercel.
- [ ] **Claude:** EventKit calendar source (a fourth calendar provider,
      merged and de-duplicated like the other three).
- [ ] **Claude:** home-screen widget.
- [ ] **Claude:** app icon, splash screen and screenshots (Nexus already
      has an iOS home-screen icon).
- [ ] **You + Claude:** TestFlight beta for yourself and a few friends for
      a week or two.
- [ ] **You:** submit for review with the demo account and review notes
      explaining the native features. **Claude** drafts the notes and
      listing text.

---

## Order and rough timing

| When | What | Blocking on |
|---|---|---|
| Now | Phase 0 tidy-up; 1a Outlook real-data test | nothing |
| Next | 1b Outlook Mail | your decision; migration 006 |
| As soon as possible | Phase 2: domain, Clerk production, Sign in with Apple | you buying the domain |
| After domain | Phase 3 Microsoft verification (days of vetting) | domain, org tenant |
| January 2027 | Phase 4 native iPhone app (the biggest piece of work) | web launch, Apple Developer account, domain |
| In parallel | Google verification (`GOOGLE_VERIFICATION.md`), the longest wait of all | domain, demo video |

**The domain unblocks almost everything.** If you do one thing this
week, buy it.
