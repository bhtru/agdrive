# agdrive

Send a directory to the Google Drive inbox managed by the Tsuga Drop owner. Each sender gets a separate signing key, approval and destination folder. The sender needs neither Google credentials nor a shared site password.

**Destination** — This open-source client connects to `https://tsuga-drop.vercel.app/agent`. It only works with that operator's approval. Use it only for files intended for that operator. The hosted approval service and Google Drive integration are private. The client cannot browse or download the owner's files.

## Install

On macOS or Linux with Homebrew:

```sh
brew tap bhtru/tap
brew install bhtru/tap/agdrive
```

Or use Node.js 22.13+ and npm with the pinned GitHub release:

```sh
npm install --global https://github.com/bhtru/agdrive/releases/download/v0.1.0/agdrive-0.1.0.tgz
agdrive --version
```

## Pair once per runner

Choose a key source. Use a separate persistent state directory and signing key for each runner.

- With 1Password CLI, set `DROP_OP_VAULT` to an authorized writable vault. Pairing creates a login there and saves its reference in local state.
- For unattended use, set `DROP_KEY_HELPER` to a trusted executable. It must accept `create` with a key on stdin and refuse overwrites. For `read`, return that key on stdout. Keep both streams private.
- Alternatively inject `DROP_SIGNING_KEY` from your secret manager. Use a dedicated Ed25519 private key encoded as base64 PKCS#8 DER. Never put it in command arguments, chat, source control or logs.

```sh
agdrive pair Runner1
```

Send only the printed `/drivepair` command to the owner through a trusted channel. The owner verifies the code and submits that command in their private Telegram bot chat. Wait for approval before continuing.

```sh
agdrive check
agdrive ./videos --folder "Stock/December"
```

Check prints the approved destination without creating files. Upload sends filenames, paths and sizes to the service and file bytes directly to Google. The owner can process and organize incoming files. Originals remain on the runner.

## Recover a batch

```sh
agdrive status
agdrive resume
```

Status reads local receipts. Resume retries all pending files after checking Drive's progress. Keep the same key, source files and state directory (`~/.local/state/drive-upload` or `DROP_STATE`) across restarts. Keep state and logs outside the upload tree. Run one writer per state directory.

Progress goes to stderr. Each receipt is a JSON line on stdout with a status, target, byte counts and a Drive ID on delivery. Check the exit code and reconcile receipts before removing originals. An unchanged source at the same path and destination reuses its local receipt. Losing state or moving files can produce duplicates.

Directory uploads preserve subfolders and skip hidden entries. Symlinks, empty files and files above 150 GB fail preflight. Review the source tree for sensitive files first.

The owner can review approvals with `/driveagents` and block new requests with `/driverevoke <code>`. Existing Google upload sessions may remain usable until expiry.

## Development

Run `npm test` for offline checks. The client uses Node built-ins only. Use synthetic data for testing. Never include keys, recovery tokens, upload URLs or private file details in issues.

MIT licensed.
