# Eitaa-to-Bale

Automatically mirror posts from a public **Eitaa** channel to the corresponding **Bale** channel —
running entirely on the **Cloudflare Workers** free tier (no computer/phone needed at runtime,
under-2-minute delay, all media types).

> 📖 **راهنمای فارسی صفر تا صد (برای کاربر غیر برنامه‌نویس): [GUIDE_FA.md](GUIDE_FA.md)**

## How it works

```
Eitaa channel ──(TL-over-HTTPS, self account)──▶ Cloudflare Worker (cron * * * * *)
                                                 │  • polls messages.getHistory
                                                 │  • downloads media (upload.getFile)
                                                 ▼
                                        Bale channel ◀──(Bot API: tapi.bale.ai)── Bale bot
```

- **Receive from Eitaa** with a self/user account — the Eitaa protocol is plain TL (layer 135)
  over HTTPS (`eitaaObject{token, imei, packed_data, layer, flags}` envelopes), so a small
  custom client runs fine inside a Worker. No Telegram libraries, no web-page scraping.
- **Send to Bale** with the Bale Bot API (`sendPhoto` / `sendVideo` / `sendAnimation` /
  `sendDocument` / `sendAudio` / `sendVoice` / `sendMessage` / `sendMediaGroup`), media
  streamed multipart.
- **Albums** (grouped photos/videos) are forwarded as a single Bale media group with one
  caption (`sendMediaGroup`, up to 10 items per group; Bale groups support photo/video only).
- **Edit & delete sync** — a per-channel mirror map (`hmap:<chid>` in KV) tracks mirrored
  messages; each tick `channels.getMessages` re-checks them and applies `editMessageText` /
  `editMessageCaption` / `deleteMessage` in Bale. Bale's `deleteMessage` defaults to a 48h
  deletion window, but a bot holding `can_delete_messages` in the channel (i.e. a channel
  admin bot — the usual setup here) may delete any message ([docs](https://docs.bale.ai/#deletemessage)).
- **State** (Eitaa session, per-channel cursors, big-file staging jobs, mirror map) lives in
  Workers KV. A short-lived KV tick lock keeps overlapping cron runs from ever sending the
  same message twice (a slow media tick can outlast the 60s cron interval).
- **Setup wizard** (Persian, RTL) served at the Worker URL: log in with the Eitaa account
  (code arrives in the Eitaa app; two-step passwords are computed in the browser), paste the
  Bale bot token, pair channels. The wizard also protects itself with a PIN / `SETUP_KEY`.

## Repository layout

| path | purpose |
|------|---------|
| `worker/worker.js` | **the deployable Worker** (single self-contained file) |
| `worker/schema.gen.js` | generated Eitaa TL decode table (layer 135) |
| `src/*.js` | worker sources (concatenated by `tools/build.sh`) |
| `tools/gen_schema.py` | builds the TL table from PyEitaa's `schema.json` |
| `tools/ref_gen.py` | emits reference TL blobs via PyEitaa for cross-testing |
| `tools/build.sh` | regenerates `worker/worker.js` |
| `wrangler.toml` | Wrangler config (cron `* * * * *`, KV binding `MIRROR`) |
| `GUIDE_FA.md` | the complete Persian setup guide |
| `tests/` | offline tests (byte-exact protocol + mocked end-to-end sync) |

## Development

```bash
# regenerate the single-file worker
bash tools/build.sh

# protocol cross-check against PyEitaa (needs a PyEitaa checkout at /tmp/PyEitaa)
python3 tools/ref_gen.py
node --test tests/protocol.test.mjs

# end-to-end sync tests with mocked transports
node --test tests/sync.test.mjs
```

The JS TL serializers are verified **byte-for-byte** against
[PyEitaa](https://github.com/Ho3einX/PyEitaa), and the decoder is verified against
PyEitaa-serialized responses (including `gzip_packed`).

## Deployment (short version — details in GUIDE_FA.md)

```bash
npm install -g wrangler
npx wrangler login
npx wrangler kv namespace create MIRROR     # paste the id into wrangler.toml
npx wrangler secret put SETUP_KEY           # recommended
npx wrangler deploy
```

Then open `https://eitaa-to-bale.<account>.workers.dev` on your phone and follow the wizard.

## Limits (Workers Free)

- 100k requests/day, 1,000 KV writes/day — fine for ordinary channels (< ~500 posts/day total)
- Bale file caps: 10 MB photos, 50 MB other files (larger files are announced instead)
- Polling every minute ⇒ delay stays under 2 minutes

## Credits

- [PyEitaa](https://github.com/Ho3einX/PyEitaa) — the reference Eitaa client this
  implementation is ported from (transport, TL runtime, login/refresh flows).
- [Bale Bot API docs](https://docs.bale.ai/)
