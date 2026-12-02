# Security Model

Canto encrypts all journal data at rest using a two-tier architecture. This document describes how your data is protected, what cryptographic primitives are used, and what the known limitations are.

## Threat Model

Canto is designed to protect your journal data against:

- **Device theft or loss** — All data is encrypted at rest. Without the device key (and optionally your password), stored files are unreadable.
- **File system access** — Even if an attacker gains access to the app's data directory, all journal content is AES-256-GCM ciphertext.
- **Backup interception** — Exported `.canto.zip` archives are independently encrypted with a user-chosen password.
- **Brute-force password attacks** — PBKDF2 key derivation with configurable iterations (50k–1M) and persistent, per-journal escalating rate limits.
- **Shoulder surfing / app switcher snapshots** — content is covered whenever the app leaves the foreground, the iOS app switcher shows a blurred snapshot, Android recents thumbnails are hidden, and an optional **Block screenshots** setting prevents screenshots and screen recording (native platforms).

Canto does **not** protect against:

- **A compromised operating system** — If the OS itself is compromised (e.g., rooted device with malware), the attacker may be able to extract keys from the secure store.
- **Screen capture on Web** — browsers offer no screenshot protection; the Web build covers content on blur but cannot block captures.
- **Memory forensics** — JavaScript runtime limitations mean key material may persist in memory after `fill(0)` due to garbage collection (per OWASP guidance).

## Encryption Layers

### Tier 1: Device Encryption (always active)

A 256-bit AES-GCM key is generated on first launch and stored in the OS secure store:

- **Android**: Android Keystore (hardware-backed on supported devices)
- **iOS**: Keychain Services with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` accessibility (never synced to iCloud or restored to another device)
- **Web**: localStorage (with console security warning — web is inherently less secure)

All data written to disk is encrypted with this key via native `expo-crypto` (JSI bridge). The key never leaves the device and never travels over the network.

**Ciphertext format**: `base64([12-byte nonce][ciphertext][16-byte GCM tag])`

Each encryption operation generates a unique 12-byte nonce using the platform's CSPRNG.

### Tier 2: Password Encryption (optional, per journal)

When a journal is password-protected, a second AES-256-GCM key is derived from the user's password using:

- **Algorithm**: PBKDF2-SHA256
- **Salt**: 16 bytes, cryptographically random, stored alongside the journal metadata
- **Iterations**: User-configurable (50,000 / 100,000 / 200,000 / 600,000 / 800,000 / 1,000,000)

Data is double-encrypted: `plaintext → password encrypt → device encrypt → stored ciphertext`

On decryption, the layers are reversed: `stored ciphertext → device decrypt → password decrypt → plaintext`

## Key Management

### Device Key

- Stored in `expo-secure-store` (backed by OS keychain/keystore), validated as exactly 64 hex characters on every read
- Can be **rotated** — all journals, pages, and attachments are re-encrypted atomically with the new key; rotation fails closed (it never invents a replacement for a missing or invalid key) and the previous key is kept until the new data's durable commit proof exists
- Rotation is recommended if the device may have been compromised

### Password-Derived Keys

- Derived from user password + salt via PBKDF2-SHA256 (new journals default to 50,000 iterations; a journal that stores no iteration count also uses 50,000, and only backup manifests without one fall back to the legacy 20,000)
- **Cached in memory** while the journal is unlocked; screens hold a _lease_ bound to the key's epoch and stop writing the moment it is revoked
- **Zeroed** (`Uint8Array.fill(0)`) on lock or auto-lock, after unsaved drafts have been flushed encrypted; sync, export and re-encryption work on private copies that are zeroed when they finish
- JavaScript GC limitations mean this zeroing is best-effort — the runtime may retain copies

### Biometric Gate

Journals can optionally require biometric authentication (`expo-local-authentication`):

- For password-protected journals the derived key is stored in `expo-secure-store` with `requireAuthentication: true` (hardware-backed, released only after a successful biometric prompt) and `WHEN_UNLOCKED_THIS_DEVICE_ONLY`.
- Enabling or disabling biometrics requires a fresh biometric confirmation; changing or removing the password updates or clears the stored key.
- The gate is enforced per route (journal, calendar and page screens), so deep links cannot bypass it. Biometrics never replace the password-based encryption itself.

## Session Security

### Auto-Lock

Derived keys are cleared from memory after a configurable inactivity timeout:

- 1 minute / 5 minutes / 15 minutes / Off

An exact deadline timer tracks foreground inactivity (touches, and on Web keyboard, pointer and wheel input). Returning from the background locks when either the time spent away or the time since the last activity exceeds the timeout. When auto-lock starts, every screen hides its content immediately; unsaved drafts are flushed encrypted, then all cached keys are zeroed and the user must re-authenticate. On Web, blurring the window covers the content as well.

### Rate Limiting

Failed password attempts trigger escalating, per-journal lockouts. Attempts accumulate across lockouts (an expired lockout does not reset the count) and are persisted, so restarting the app does not reset them:

- 6th failed attempt → 30 second lockout
- 11th failed attempt → 5 minute lockout
- 16th and later failed attempts → 30 minute lockout

A successful unlock resets that journal's counter. The same rate limit guards the current-password checks for deleting a journal and changing its password.

## Storage

Local storage uses `expo-file-system` (native) or IndexedDB (web) with a structured virtual path layout:

- Each journal and its pages are stored as encrypted JSON files
- Attachments (images, files) are stored alongside entries with optional per-file encryption
- File writes use an **atomic temp-file pattern** — data is written to a temporary file first, then renamed, preventing corruption from interrupted writes

## Data-Preservation Handling (Support Staff)

The app treats journal files and directories as the authoritative user data.
`journals.json` (the index) and `page-catalog.json` are projections only and are
**never** treated as proof that missing records were deleted.

- **Never treat an unreadable index/catalog as an empty library.** A missing
  device key, an undecryptable index, or an unreadable page fails closed into
  the recovery state; the app does not publish an empty/reduced view and does
  not rebuild the projection from a partial scan.
- **Never create or replace a device key when encrypted data already exists.**
  A fresh install is the only state in which a missing device key means an
  empty library. The first-install marker must never be written over existing
  content.
- **Export is read-only with respect to journal data** and fails closed with a
  typed diagnostic: unreadable journal data, archive construction/storage
  failure, or Android share-sheet failure.
- **Recovery guidance for users:** keep the app installed, do not clear app
  data or reinstall, and preserve the app-private storage and any logcat.
  Collection of logcat plus `canto/` app-private storage before any reinstall
  is the only way to diagnose an integrity event.
- **Physical Android validation:** integrity behavior must be validated on an
  API-29 Huawei/EMUI-class device before release; API level differences in
  `expo-secure-store` and file-system behavior can change the failure surface.

## Data Collection

Canto collects **no data**:

- No analytics or telemetry
- No crash reporting
- No usage tracking
- No network requests except user-initiated Google Drive sync
- No third-party SDKs that phone home

Your journal data never leaves your device unless you explicitly choose to:

1. Export a backup (`.canto.zip` file you control — encrypted or unencrypted, depending on the export password you choose)
2. Sync via Google Drive (all journal content is encrypted with AES-256-GCM before upload — see [Google Drive Sync](#google-drive-sync) below)

## Google Drive Sync

When you enable Google Drive sync, all journal content is encrypted **before** it leaves your device using AES-256-GCM. No plain-text journal data is ever stored on Google Drive.

### Sync Encryption Key

Every journal has a **sync key** derived from its salt:

- **Password-protected journals**: The sync key is derived from your password + salt via PBKDF2-SHA256 (same key used for local password encryption)
- **Non-password journals**: The sync key is derived from the salt alone (empty password + salt via PBKDF2-SHA256). This protects against passive scraping of Google Drive data — someone with access to your Drive would need to understand the key derivation scheme and extract the salt to decrypt.

### What is encrypted on Google Drive

| Data              | Encrypted? | Notes                                                                                                        |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------ |
| Journal metadata  | Yes        | Title, icon, settings — all AES-256-GCM encrypted                                                            |
| Page content      | Yes        | Markdown text, tags, comments, dates — all encrypted                                                         |
| Attachments       | Yes        | Images and files — encrypted before upload                                                                   |
| Journal registry  | No         | Journal ID, title, and salt stored in app-private `appDataFolder` for sync discovery                         |
| Sync index        | No         | Page IDs, modification timestamps, and deleted flags — used for efficient sync without decrypting every page |
| File/folder names | No         | Page IDs as filenames, journal IDs as folder names (UUIDs, no semantic content)                              |

The journal registry is stored in Google Drive's `appDataFolder` (a hidden, app-private space not visible in the user's Drive UI). The sync index leaks page count and access patterns but not content.

### Encryption Flow

```
Upload: local plaintext → AES-256-GCM encrypt (sync key) → upload ciphertext to GDrive
Download: download ciphertext from GDrive → AES-256-GCM decrypt (sync key) → local plaintext
```

Encryption and decryption happen in the sync engine before data reaches the network layer. The Google Drive store only handles opaque ciphertext blobs.

## Backup Encryption

Exported `.canto.zip` archives can be encrypted or exported in plain text — you choose when you create the export. An encrypted export protects all content (metadata, pages, attachments) with AES-256-GCM under the journal's password-derived key; the archive's plaintext manifest holds only format metadata (app version, salt, KDF iterations, title). If you export without encryption, the data is unencrypted. **This is the only way journal data can exist in plain text outside your device.** Exported archives are deleted from the app cache once shared, and imports enforce ZIP size, entry-count and compression-ratio limits.

## Cryptographic Dependencies

| Library                                                                                              | Purpose                                      | Audit Status                                                                     |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| [`expo-crypto`](https://docs.expo.dev/versions/latest/sdk/crypto/)                                   | AES-256-GCM encryption via native JSI        | Maintained by Expo team                                                          |
| [`@noble/hashes`](https://github.com/paulmillr/noble-hashes)                                         | PBKDF2-SHA256 key derivation, SHA-256        | [Audited](https://github.com/nicolo-ribaudo/noble-hashes-audit), zero-dependency |
| [`@noble/ciphers`](https://github.com/paulmillr/noble-ciphers)                                       | AES-GCM in the Jest environment only (tests) | Not shipped in the app bundle                                                    |
| [`react-native-get-random-values`](https://github.com/nicolo-ribaudo/react-native-get-random-values) | CSPRNG polyfill for `crypto.getRandomValues` | Standard polyfill                                                                |

## Open Source

Canto is licensed under GPLv3. The entire codebase — including all encryption, storage, and sync code — is publicly auditable on [GitHub](https://github.com/pboueke/canto).

If you find a security vulnerability, please report it by opening a GitHub issue or contacting the maintainer directly.

## Dependency Advisories

`npm audit --omit=dev` is part of CI (failing on critical advisories). As of 0.21.6 the remaining advisories are transitive dependencies of the Expo SDK 55 toolchain (CLI, config plugins, router query parsing) whose fixes require an Expo SDK major upgrade, plus `markdown-it`/`linkify-it` through `react-native-markdown-display`, which has no patched release. Most are build or development-server tooling; at runtime only Expo Router's deep-link query parsing (denial-of-service class) and the Markdown renderer (which renders only the user's own text) are reachable.
