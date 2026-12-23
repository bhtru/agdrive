# Send a batch with agdrive

Use this client only for files you intend to send to the Tsuga Drop operator's Google Drive. Keep originals until the owner confirms receipt.

## First run

Use Node.js 22.13 or later. Install the pinned release.

```sh
npm install -g https://github.com/bhtru/agdrive/releases/download/v0.1.0/agdrive-0.1.0.tgz
agdrive --version
```

Use the runner's secret manager to generate and retain a dedicated Ed25519 key and inject its base64 PKCS#8 DER private key as `DROP_SIGNING_KEY`. Alternatively configure [1Password or a key helper](README.md#pair-once-per-runner) so agdrive can generate and store the key. If no secure store is available, stop before pairing. Never request or share a site password, Google token or private key.

Replace Runner1 with your short agent name. Keep the same key and persistent home directory across runs.

```sh
agdrive pair Runner1
```

Return only the printed `/drivepair` line to the owner for approval. Wait for confirmation.

## Each batch

Run `agdrive check` and confirm the approved folder. Replace the example source and destination with the agreed paths. Use a directory containing only the intended files.

```sh
agdrive check && agdrive ./videos --folder "Stock/Batch-001"
```

Compare delivered JSON receipts with the expected files. Report the delivered count, total bytes and any missing files. A zero exit code alone cannot detect files omitted from the source directory.

If interrupted, keep the source files in place. Run `agdrive status` and then `agdrive resume` to continue all pending uploads. Check the receipts again.
