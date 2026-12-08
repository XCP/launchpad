# Casa Tookan app

The app manifest is served at `/.well-known/wallet-app.json`. The PNGs under `/wallet-app/` provide its icon, banner and splash. Paths are root-relative so they resolve outside `/.well-known/`.

The manifest makes this site discoverable when a user saves it in Casa Tookan. It does not register the site in a curated directory or enable new signing methods. Bitcoin support is optional because browsing needs no wallet. The splash uses Casa Tookan's automatic readiness timeout.

Wallet connection support is an opt-in pilot; see below.

## Deployment check

- Fetch the manifest without cookies and confirm JSON, HTTP 200 and `Access-Control-Allow-Origin: *`.
- Fetch a missing `/.well-known/` path and a missing `/wallet-app/` image: each must return 404 with CORS, not the homepage.
- Fetch all three images: 1024Ã—1024 opaque icon, 1200Ã—630 banner, 200Ã—200 splash.
- Open the site in the native Casa Tookan browser, save it and reopen its app card. Check the title, artwork and splash dismissal.

Headers are configured in both Next (SSR/404) and Cloudflare Static Assets (public files). Production framing and CSP policies are unchanged; the development iframe bridge is not installed.

Format: https://docs.casatookan.com/apps.html

## Wallet connection pilot

Casa Tookan is included in the SDK chooser by default. Set `NEXT_PUBLIC_CASATOOKAN_ENABLED=false` at build time to disable it. The SDK is pinned to `v0.6.0` (`1548705932b6af1053aad27805753ce2ca0e7240`, XCP/wallet-sdk#13), including revoked-grant recovery, session-listener restart, Taproot compose and declared-fee support.

Mainnet Legacy, Native SegWit and BIP-86 Taproot accounts are supported. Ordinary compose flows use the SDK PSBT fallback. The adapter supports selected inputs, foreign signatures, non-ALL authorizations and one approval for up to 20 PSBTs. Every PSBT is limited to 64 KiB, with explicit prevouts. Nested SegWit, multisig and script-path commit/reveal remain unsupported. Casa does not validate application intents; existing site validation remains required.

`npm run test:casatookan` exercises the actual site connection UI with a deterministic test bridge, including signed proofs where the site requests them, rejection/retry, unsupported accounts, chooser selection, mobile late injection, disconnect and revoked grants after reload. `CASATOOKAN_TEST_ENABLED=false npm run test:casatookan` checks the disabled pilot (set the environment variable in the syntax for your shell). Tests use an unfunded fixture and never broadcast.

The SDK has separate live web-development-signer evidence in its PR. These site regressions are simulated-provider tests, not installed iOS/Android or funded-trade verification. Those checks remain required before enabling production.

## Local QA â€” 2026-10-20

Seven enabled browser checks and two disabled-pilot checks passed on `/es/profile`. The desktop and mobile header connects, signs the proof, restores, rejects unsupported accounts and disconnects. Web typecheck, ESLint, numeric checks and all locale checks passed; 26 session/signature tests passed. All lockfiles pass `npm ci --dry-run --ignore-scripts`.

The browser fixture signs deterministic test messages. Public API calls are blocked, so these runs do not prove live backend authentication or transaction composition. No production deployment or broadcast was performed.

An earlier local development run self-redirected `/profile`. Production checks subsequently returned `/profile` 200 (English), `/en/profile` 308 to `/profile`, and `/es/profile` 200 (Spanish). No production routing defect is established and this PR does not change the locale proxy.

## Expanded SDK support

Pinned SDK `v0.6.0` (`1548705932b6af1053aad27805753ce2ca0e7240`) passed 497 unit tests and a real dev-wallet check of Taproot proof signing, a shared PSBT v2 transaction, a reusable authorization and a twenty-transaction batch. Evidence is in XCP/wallet-sdk#13. These are unfunded signing checks; installed-phone lifecycle and funded settlement remain unverified.

Expanded site browser suite: 8 passing checks, including Taproot connection, restore/revocation and mobile discovery. The browser suite uses a deterministic injected bridge; separate live-wallet evidence is recorded in the SDK PR.

Web typecheck, ESLint, numeric checks and all locale checks pass; the pinned lockfile passes an npm ci dry run.

## Inscription boundary

The real Casa signer rejects both script-path variants and tree-bearing key-path
recovery. The create page requires the wallet's `commit-and-reveal` capability
before allowing a new inscription, and rechecks before uploading metadata.
Casa users can launch normally with a hosted image. A selected inscription is
not silently converted into a hosted launch on wallet change.

Pending launches remain stored. An unsigned reveal requires a capable wallet;
an already-signed reveal can still be resumed without asking Casa to sign it.

Inscription follow-up validation: 34 safety/recovery unit tests and four new
browser tests pass against the updated SDK. Browser coverage includes desktop
and mobile restrictions before upload/signing, retained unsigned reveals, and
resuming already-signed reveals. Web typecheck, ESLint, numeric checks, all ten
locale checks, and the lockfile dry run pass.
