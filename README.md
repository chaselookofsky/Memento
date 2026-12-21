# Memento

Travel souvenirs as keys to the trip's photos. Tap a souvenir's NFC tag, or point your camera at it, and the trip plays: a recap with dates, distance and a route map, an optional message from whoever gave it, then the photos.

## What's in this prototype

- **Trips:** upload photos from your camera roll. Dates and GPS from each photo build the recap (days, distance, places, route map). Photos are resized and stored on the server.
- **Guest-safe photos:** hide any photo; guests and gift recipients never see hidden ones.
- **Gift tags (NFC):** each gift gets a short link like `https://your-app.onrender.com/k/ab12cd34`. Write it to an NFC sticker and a tap opens the trip in the phone's browser; no app needed. A printable QR code is the backup.
- **Messages and replies:** each gift shows its own message before the photos; recipients can send a note back, which appears on the trip page.
- **Shelf souvenirs (camera):** teach the camera a souvenir by filming it for a few seconds. The **Scan a souvenir** page recognizes it and opens its trip. Recognition runs on the phone (DINOv2-small, about 25 MB, downloaded once); frames never leave the device. Your saved home location narrows the search.
- **TV:** the player is full screen; the TV button explains screen mirroring for iPhone, Android and Chrome.

Single owner for now: one password protects the owner pages. Guest links work without signing in.

## Run locally

```bash
npm install
npm run dev        # password: test123
```

Open http://localhost:3000. The camera needs HTTPS on a phone, so test recognition on the deployed site.

## Deploy on Render

1. In Render, choose **New → Blueprint** and pick this repo. Render reads `render.yaml`.
2. Fill in `OWNER_PASSWORD` (your sign-in password) and `CONTACT_EMAIL` (sent to OpenStreetMap with place lookups).
3. Create. It runs on the Starter plan with a 5 GB persistent disk at `/var/data` holding the photos and the SQLite database, so nothing is lost on redeploys.

## Writing an NFC tag

1. Buy NTAG213 stickers (for metal souvenirs, get "on-metal" tags).
2. Install **NFC Tools** (free, iPhone and Android).
3. Write → Add a record → URL → paste the gift's link → Write, and hold the phone on the sticker.
4. Stick it under the souvenir. Any recent phone tapped on it opens the trip.

## Configuration

| Variable | Purpose |
| --- | --- |
| `OWNER_PASSWORD` | Owner sign-in password |
| `SESSION_SECRET` | Signs the sign-in cookie (Render generates it) |
| `DATA_DIR` | Where photos and the database are stored |
| `CONTACT_EMAIL` | Identifies the app to OpenStreetMap's place lookup |

## Not built yet

Multiple users and accounts, claiming a gift into the recipient's own collection, voice and video messages, video clips in trips, moving photo storage to Cloudflare R2, native apps.
