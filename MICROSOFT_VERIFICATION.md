# Microsoft publisher verification — checklist

Nexus is a multi-tenant Microsoft app (personal Outlook.com/Hotmail/Live
accounts and work or school Microsoft 365 accounts). Microsoft has no
Google-style restricted-scope review or CASA assessment, but there are two
things to do before inviting real users:

1. **Publisher domain** — so the consent screen shows the Nexus domain
   instead of "unverified".
2. **Publisher verification** (the blue "verified" badge) — without it,
   many work and school tenants block users from consenting to a
   multi-tenant app at all ("Need admin approval"). Personal accounts
   aren't affected, but they also see an "unverified" warning.

Both are free. Do them in this order.

## Before you start

- [ ] A domain you own, serving Nexus over HTTPS (the same one Google
      verification uses), with `/privacy` and `/terms` live on it.
- [ ] `lib/site.ts` filled in: legal entity name and contact emails.
- [ ] The Nexus app registration lives in an **organizational** Microsoft
      Entra tenant (one tied to your company and domain). Microsoft's
      publisher verification doesn't support app registrations made under
      a personal Microsoft account. If yours was registered with a
      personal account (SETUP.md says that works for development), create
      a tenant for your company, register the app there, and update
      `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET`.
- [ ] Multi-factor authentication on the admin account you'll use.

## 1. Publisher domain

Entra admin center → **App registrations** → Nexus → **Branding &
properties** → **Publisher domain** → **Update domain** → *Verify a new
domain*.

- [ ] Create `public/.well-known/microsoft-identity-association.json` in
      the Nexus repo:

      ```json
      {
        "associatedApplications": [
          { "applicationId": "<MICROSOFT_CLIENT_ID>" }
        ]
      }
      ```

      `applicationId` is the **Application (client) ID** — not the object
      ID. Deploy, then check
      `https://<your-domain>/.well-known/microsoft-identity-association.json`
      loads and is served as JSON (`Content-Type: application/json`); a
      wrong content type is the most common reason verification fails.
- [ ] Click **Verify and save domain**.

Alternatively, if the domain is already DNS-verified as a custom domain in
your Entra tenant, select it from the list instead.

## 2. Microsoft AI Cloud Partner Program account

Formerly the Microsoft Partner Network (MPN). Sign up at Partner Center
with an account in the same organizational tenant.

- [ ] Enroll in the Cloud Partner Program. Use your **business** details;
      Microsoft vets them (legal business profile and partner info both
      need to reach "authorized"/"success", which can take days).
- [ ] The primary contact's email domain must match the publisher domain
      from step 1.
- [ ] Note your **Partner One ID** for the **partner global account**
      (Partner Center → Account settings → Identifiers). A partner
      *location* ID is rejected.
- [ ] The person doing step 3 needs, in Partner Center, the **Cloud
      Partner Program Admin** or **Accounts Admin** role, and in Entra,
      rights to edit the Nexus app registration.

## 3. Verify the publisher

- [ ] Entra admin center → App registrations → Nexus → **Branding &
      properties** → **Add Partner One ID to verify publisher** → enter
      the ID → **Verify and save**.
- [ ] Check the consent screen (connect Microsoft from a fresh account):
      it should show the blue verified badge and your domain.

Common errors and their fixes are in Microsoft's "Troubleshoot publisher
verification" page (e.g. `MPNGlobalAccountNotFound` = a location ID was
used; "not completed the vetting process" = Partner Center verification
still pending).

## 4. Branding (shown on the consent screen)

- [ ] Name "Nexus", logo, home page URL, **terms of service** URL
      (`/terms`) and **privacy statement** URL (`/privacy`), all on the
      verified domain.

## Permissions, and why each is needed

All **delegated** (Nexus acts only as the signed-in user, only on their
own mailbox and calendar). No application permissions. Mail permissions
are requested only when the user turns on Outlook mail.

| Permission | Why | Why nothing narrower works |
|---|---|---|
| `openid`, `profile`, `email` | Sign-in: which Microsoft account is connected | — |
| `offline_access` | Keeps the connection alive past an hour (refresh token) | — |
| `User.Read` | The connected account's email address and id, shown in the UI and used to tell the user's own messages apart | Self only, read-only |
| `Calendars.ReadWrite` | Read events for the brief; create, edit and delete events the user asks for, with undo | `Calendars.Read` can't create or change events |
| `Mail.ReadWrite` | Read the inbox for the brief, triage and chat; save reply **drafts**; move messages to Archive or Deleted Items and back (undo); add categories | `Mail.Read` can't create drafts or move messages; Graph has no narrower drafts-only or move-only permission. It does not allow sending |
| `MailboxSettings.ReadWrite` | Create, list and delete inbox rules (filters); add categories to the master list | Graph's message rules require it; `MailboxSettings.Read` can't create rules |

Never requested: `Mail.Send` (Nexus never sends mail), `Mail.ReadWrite.Shared`
(other people's mailboxes), anything requiring admin consent.

## Work and school tenants

Even after verification, a tenant's admin can require admin approval for
any third-party app. Users there see "Need admin approval"; their admin
can approve Nexus for the whole organization from the Entra admin center
(Enterprise applications → consent requests). Nexus needs nothing extra
for that. Some tenants also restrict inbox rules; Outlook then rejects
rule creation, and Nexus shows the error rather than pretending it worked.

## What Microsoft does not require (unlike Google)

- No restricted-scope review and no third-party security assessment
  (CASA) for `Mail.ReadWrite`.
- No demo video.

The privacy policy still has to say what Nexus reads and stores from
Outlook, and how to delete it — `/privacy` covers this.
