# Memento

Travel souvenirs as keys to the trip's photos. Point your phone at a souvenir and the trip plays: a recap with dates, distance and a route map, a message from whoever gave it, then the photos.

## How it works

- **Accounts:** everyone signs in with email and password. Each person has their own trips, shelf and groups.
- **Trips:** upload photos from your camera roll. Dates and GPS build the recap (days, distance, places, route map). Hide any photo; hidden photos are never shown to anyone else and are left out of the map, places and dates.
- **Mementos:** a souvenir the camera has learned, linked to one trip. Recognition runs on the phone (DINOv2-small, about 25 MB, downloaded once); camera frames never leave the device.
- **Gifting:** create a memento as a gift, teach the camera, then share the invite link. The recipient signs up or signs in and claims it. It moves to their shelf and they can watch that trip's visible photos.
- **Owner control:** for each memento the trip owner can share or cancel an invite, remove or restore the holder's access, take the memento back, re-teach it, or delete it. Recipients can send a note back.
- **Shelf and groups:** every memento you hold in one grid, with groups (e.g. "Christmas ornaments") to filter by.
- **Scan:** matches the mementos on your shelf, narrowed by your saved home location. Recipients can teach the camera again in their own home.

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
| `BETA_CODE` | Optional. If set, new accounts need this code, unless they arrive through a gift invite |

Data created before accounts existed is given to the first account that signs up.

## Not built yet

Password reset and email verification (needs an email service), photo storage on Cloudflare R2, video clips, Google Photos import, native apps.
