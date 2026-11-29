// The three Google APIs Nexus uses, and nothing else.
//
// This used to be `import { google } from "googleapis"`, which is every
// Google API there is — 339 of them, 240 MB on disk — bundled into the
// server and loaded on every cold start of every route that touches
// Gmail, Calendar or Contacts. Loading it took about 1.7 seconds before
// a single request was made, and in development each route had to
// compile it.
//
// Google publishes each API as its own package with identical types and
// call signatures, so this object is a drop-in for the old `google`:
// `google.gmail({ version: "v1", auth })` works exactly as before.
import { gmail } from "@googleapis/gmail";
import { calendar } from "@googleapis/calendar";
import { people } from "@googleapis/people";
import { OAuth2Client } from "google-auth-library";

export const google = {
  gmail,
  calendar,
  people,
  auth: { OAuth2: OAuth2Client },
};
