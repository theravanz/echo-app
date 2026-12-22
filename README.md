[English](README.md) | [Русский](README.ru.md)

# Echo Messenger

Cross-platform end-to-end-encrypted messenger with voice/video calls, group chats, OTA-updatable frontend and FCM push notifications. Built with Next.js 16 + React 19 + Tauri 2 (Rust) + Supabase.

> Status: active development, version `0.3.3`. See [CHANGELOG.md](CHANGELOG.md) for the full history.

## Features

- **E2EE messaging** — X25519 + `crypto_box`, BIP-39 seed phrase; message content is never stored in plaintext.
- **Encrypted local database** — the entire `echo.db` is encrypted with SQLCipher (device-bound key via Argon2id + HKDF-SHA256); a separate Vault layer encrypts sensitive rows (seed, tokens, OTP).
- **Authentication** — Supabase Auth (phone / email), keys held in the encrypted Vault; 12-word recovery key.
- **Real-time chats** — Supabase Realtime with a polling fallback and an offline outbox queue (local temp-id).
- **Cache-first startup** — chat list and history render instantly from the SQLCipher cache; network sync happens afterwards and is skipped entirely when offline.
- **Group chats** — roles (owner/admin/member), group management, adding members to existing groups, group media, and server-side invite privacy (`everyone / contacts / nobody`).
- **Mutual contacts** — invite permissions based on mutually saved contacts, enforced on the server.
- **QR device pairing** — desktop ↔ mobile via ephemeral X25519.
- **WebRTC calls** — SVC (`L3T3_KEY`), codec priority AV1 > VP9 > H.264, min 500 kbps; call logs stored as `messages.type = call_log`.
- **FCM data-only push** — high-priority, content-free notifications for messages and incoming calls (Supabase Edge Functions + FCM HTTP v1).
- **Secure media** — media encrypted with a DH-derived key; private storage buckets with signed-URL fallback for legacy files.
- **Themes & UI** — CSS-variable theming, glassmorphism, chat wallpapers, color overrides, light/dark.
- **Stickers** — `webp`, `tgs` (zstd), `webm`, `png`, decoded in Rust and rendered on `<canvas>`.
- **Link previews** — YouTube + Microlink.
- **Public profiles** — `/p?u=<username>`.
- **OTA frontend updates** — signed (minisign) bundles delivered via `tauri-plugin-hotswap`, no native rebuild required (see [OTA.md](OTA.md)).
## Tech Stack

- **Frontend**: Next.js 16, React 19, TypeScript
- **UI**: Tailwind CSS 4, shadcn/ui (Radix UI), Framer Motion, `three` / `@react-three/fiber`
- **Desktop/Mobile runtime**: Tauri 2 (Rust, edition 2021, **Rust 1.88+**)
- **Backend**: Supabase (PostgreSQL + Realtime + Auth + Edge Functions + Storage)
- **Local storage**: `rusqlite` (bundled SQLCipher) + `@tauri-apps/plugin-sql`
- **Crypto**: `x25519-dalek`, `crypto_box`, `bip39`, `argon2`, `aes-gcm`, `hkdf`
- **Push**: Supabase Edge Functions + FCM HTTP v1
- **OTA**: `tauri-plugin-hotswap` + minisign signatures

## Quick Start

### Requirements

- Node.js >= 18 and [pnpm](https://pnpm.io)
- Rust 1.88+ (required by `tauri-plugin-hotswap`)
- A Supabase project
- Platform Tauri prerequisites (e.g. Xcode for macOS/iOS, Android NDK/SDK for Android)

### Install

```bash
pnpm install
```

### Configure `.env`

Create `.env.local` in the project root (it is git-ignored — never commit it):

```env
# Supabase
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon-key>

# Service role key — build/CI machine ONLY, never NEXT_PUBLIC_*
SUPABASE_SERVICE_ROLE_KEY=<service-role-key>

# Public app domain (profile links / sharing / metadataBase)
NEXT_PUBLIC_APP_DOMAIN=https://echo-mes.vercel.app

# OTA (optional; bucket must match plugins.hotswap.endpoint in tauri.conf.json)
SUPABASE_BUCKET_NAME=echo-ota
NEXT_PUBLIC_OTA_BUCKET=echo-ota
OTA_SIGNING_KEY_PATH=~/.tauri/echo-ota.key
OTA_SIGNING_KEY_PASSWORD=

# Firebase / FCM (client)
NEXT_PUBLIC_FIREBASE_API_KEY=
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=
```
### Database & Edge Functions

```bash
supabase migration up

supabase functions deploy send-message-push
supabase functions deploy send-call-push
supabase functions deploy create-group
supabase functions deploy qr-issue-session

# Secrets for push (server-side)
supabase secrets set FIREBASE_PROJECT_ID=echo-mes
supabase secrets set FIREBASE_ACCESS_TOKEN=...
```

> `send-message-push` is legacy: the client no longer invokes it. Message pushes
> are delivered by the `echo-messaging-service` push worker from
> `message_outbox` (presence-aware, coalesced); configure `PUSH_*` and
> `FIREBASE_*` in its environment.

### Run

```bash
pnpm dev          # Next.js dev server (http://localhost:3000)
pnpm tauri dev    # Tauri desktop app (dev)
pnpm build        # Next.js static export → out/
pnpm tauri build  # Tauri desktop bundle (prod)
pnpm lint         # ESLint
```

## Usage

- **Desktop / Mobile**: run `pnpm tauri dev` for development or `pnpm tauri build` for a production bundle. The frontend is a static export (`out/`) consumed by Tauri.
- **Web preview**: `pnpm dev` serves the same frontend in a browser (Tauri-only features are no-ops outside the native shell).
- **Deep links**: `echomes://<username>` opens the requested chat (cold and warm start).
- **OTA publishing**: `pnpm deploy:ota` builds, signs and uploads a frontend bundle; `pnpm deploy:ota:dry` for a dry run. Full details in [OTA.md](OTA.md).

## Project Structure

```
.
├── app/                  # Next.js App Router (page, layout, auth, app, p, components)
├── components/           # React components (echo/, ui/, auth/)
├── hooks/                # React hooks (echo/ feature hooks, settings)
├── lib/                  # Core logic (crypto, db, supabase, ota, media, themes, groups, contacts)
├── public/               # Static assets
├── scripts/              # publish-ota.mjs (OTA build & publish)
├── supabase/             # migrations/ (0001–0019), functions/ (edge functions), config.toml
├── src-tauri/            # Rust backend (src/), Tauri config, migrations/, capabilities/
├── CHANGELOG.md          # Release history
├── OTA.md                # OTA pipeline documentation
└── package.json
```

## Configuration

Key runtime configuration lives in:

- `src-tauri/tauri.conf.json` — product name, version, CSP, deep-link scheme, OTA (`plugins.hotswap`) endpoint and public key.
- `next.config.ts` — static export (`output: 'export'`), `allowedDevOrigins`, image settings.
- `supabase/migrations/` — 19 versioned SQL migrations.
- Environment variables — see `.env` section above.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the complete release history and the latest unreleased changes.

## Contributing

Contributions are welcome. Please open an issue to discuss significant changes before submitting a pull request, keep commits focused, and update [CHANGELOG.md](CHANGELOG.md) accordingly.

## License

GNU General Public License v3.0 — see [LICENSE](LICENSE).
