# Memento

Travel souvenirs as keys to the trip's photos. Point your phone at a souvenir and the trip plays: a recap with dates, distance and a route map, a message from whoever gave it, then the photos.

## How it works

- **Homepage (`/`):** explains Memento with a looping background video (`public/assets/hero.mp4`, drawn with code; replace it with real footage any time, keeping the same file name) and a scroll-through of the five steps.
- **Navigation:** Shelf, Albums and Account tabs at the top; a camera-style Scan memento button fixed at the bottom of every signed-in page.

- **Accounts:** everyone signs in with email and password. Each person has their own trips, shelf and groups.
- **Albums:** one per trip, event or occasion. Upload photos from your camera roll; dates and GPS build the recap (days, distance, places, route map). Hide any photo; hidden photos are never shown to anyone else and are left out of the map, places, dates and summary.
- **Opening summary:** every slideshow starts with a headline, a short summary and highlights, written by Claude from the album's facts and up to 8 visible photo thumbnails. Without an API key, a plain summary is built from dates and places. Owners can edit it or rewrite it; edits are never overwritten automatically.
- **Mementos:** a souvenir the camera has learned, linked to one album. Recognition runs on the phone (DINOv2-small, about 25 MB, downloaded once); camera frames never leave the device.
- **Gifting:** create a memento as a gift, teach the camera, then share the invite link. The recipient signs up or signs in and claims it. It moves to their shelf and they can watch that album's visible photos.
- **Owner control:** for each memento the trip owner can share or cancel an invite, remove or restore the holder's access, take the memento back, re-teach it, or delete it. Recipients can send a note back.
- **Shelf and groups:** every memento you hold in one grid, with groups (e.g. "Christmas ornaments") to filter by.
- **Scan:** always opens the camera. It matches the mementos on your shelf, plus any that a host has shared with guests at the home you're standing in. Recipients can teach the camera again in their own home.
- **Who can scan it:** each memento is **Only me** (default), **Anyone at my home**, or **Travels with me**. Guests need a Memento account and must be within 300 m of the holder's saved home; a successful scan, re-checked on the server, gives them a 6-hour pass to the album's visible photos. Guests never see hidden photos, the giver's private message, or anything about mementos they haven't scanned.
- **Travels with me / Share nearby:** for things worn or carried (a ring, a watch). Private until the holder taps **Share nearby** (30 min to 4 hours). That pins sharing to the phone's location; friends with Memento within about 150 m can scan it, and their access ends when sharing ends or the holder taps **Stop sharing**. While the Shelf page is open, the spot follows the phone every 2 minutes. In the native app, this should use the phone's own location services (including in the background) instead of the web page.

## Run locally

```bash
npm install
node server.js
```

Open http://localhost:3000 and create an account. The camera needs HTTPS on a phone, so test scanning on the deployed site.

## Deploy on Render

Uses `render.yaml`: a Starter web service with a 5 GB persistent disk at `/var/data` for photos and the SQLite database.

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs sign-in cookies (Render generates it) |
| `DATA_DIR` | Where photos and the database are stored |
| `CONTACT_EMAIL` | Identifies the app to OpenStreetMap's place lookup |
| `ADMIN_EMAIL` | The account that can use "Wipe all data" (default: the first account created) |
| `ANTHROPIC_API_KEY` | Optional. Lets Claude write album summaries (model set by `SUMMARY_MODEL`, default `claude-haiku-5-5`) |
| `BETA_CODE` | Optional. If set, new accounts need this code, unless they arrive through a gift invite |

Data created before accounts existed is given to the first account that signs up.

## Admin and support

- The account whose email matches `ADMIN_EMAIL` is always an admin and can make others admins (Admin → Users).
- Admins see a Consumer / Admin switch on the Account page. Admin mode shows Dashboard, Users and Activity. The switch only changes the screens; the server checks admin rights on every admin request.
- Admins never see customers' photos unless the customer taps "Let support see this album" on that album's page. That lasts 7 days, the customer can stop it anytime, and every look is logged in Activity.
- Revenue on the dashboard counts only paying subscribers, so it shows $0 until billing is connected. Cost estimates use the editable rates on the dashboard.
- Downloads: owners can save single photos, whole albums (zip) and everything (Account). Recipients can save only when the owner turns on "Let them save photos" for that memento; their copies have dates but not locations.

## Not built yet

Password reset and email verification (needs an email service), photo storage on Cloudflare R2, video clips, Google Photos import, native apps.
