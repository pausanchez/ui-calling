# Keep uploaded files in a bucket

Use it when people upload photos or documents and you'd rather not keep the bytes in your database: several instances, serverless, or files that add up. The files go to an S3-compatible bucket (S3, R2, MinIO, Supabase Storage); everything else stays in your store.

Builds on [`file-upload`](file-upload.md): the contract, the screen and the agent's turns don't change. Only the store does.

## Setup

```bash
npm install @ui-calling/s3 @aws-sdk/client-s3
```

Wrap the store you already have:

```ts
// ui-calling/store.ts
import { S3Client } from "@aws-sdk/client-s3";
import { objectStorageFiles } from "@ui-calling/core";
import { postgresStore } from "@ui-calling/postgres";
import { s3Bucket } from "@ui-calling/s3";

const s3 = new S3Client({ region: process.env.S3_REGION });   // R2 or MinIO: add endpoint (and forcePathStyle: true for MinIO)
export const store = objectStorageFiles(postgresStore(pool), s3Bucket(s3, process.env.S3_BUCKET!, { prefix: "ui-calling/" }));
```

`createUiCalling({ store })` stays as it was. The client reads its credentials the usual way (environment, a role); the bucket can stay private and should: screens get files only through `GET /sessions/:token/files/:id`, which checks the link, and never from the bucket.

The credentials need `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` on that bucket (and prefix).

## What goes where

- **The bucket** holds each file's bytes, as `<prefix><sessionId>/<fileId>` with its content type.
- **The store** holds the rest: name, type, size, slot, which place it takes in the slot. Listing, `maxFiles`, which link may use a file (every event that names files, every delete) and `ui.removedImages` read the store, not the bucket. Only reading the file downloads it: the screen showing it, or the agent's turn when it attaches the image.
- An upload writes the object first, then the store's row, so a listed file always has its bytes. If the bucket refuses, the upload fails and the screen shows it, like any failed upload.
- A delete removes the object first. If the bucket refuses, the file stays listed and deleting it again works: nothing points at an object you think is gone.

## Deleting a user's data

`ui.forget({ subject })` (or `{ conversationId }`, `{ expiredBefore }`) deletes, in this order:
1. the objects of the files the store lists for those sessions, in requests of up to 1000 keys. If the bucket refuses, nothing in the store is deleted yet, and the same `forget` again finds everything;
2. the store's sessions, events and file rows;
3. every object under each session's prefix: an upload that landed meanwhile, or one an upload left behind when it failed. An upload still running deletes its own object once it sees its session is gone. If this pass fails, `forget` logs the prefixes it couldn't sweep and still returns what it deleted.

The store needs `listSessions` for this: the built-in stores have it. A retention job (`{ expiredBefore }`) skips step 3 for links expired over 5 minutes ago, so it makes no list request per session; an object a failed upload left behind on one of those stays. If the store fails after step 1, those files read as gone: they were being deleted.

## Another object storage

`objectStorageFiles` takes any `ObjectBucket`: `put(key, bytes, type)`, `get(key)` (`undefined` when there's no such object; throw for anything else), `delete(keys)` (throw if any is left) and `list(prefix)` (every key, past any page limit). For Google Cloud Storage or Azure Blob, write those four on their SDK and pass that instead of `s3Bucket(...)`.

## Watch out

- **Files uploaded before you wrapped the store** have their bytes in the database and no object, so they read as gone. Copy each one to `<prefix><sessionId>/<fileId>` before switching, or switch on a new store.
- **A lifecycle rule that deletes objects** makes files vanish under the store: the screen and the agent then see them as gone (`getFile` returns nothing rather than an empty file). Keep rules longer than your longest `ttlSeconds` plus your retention, or use `forget({ expiredBefore })` instead.
- **No signed URLs.** Bytes still go through your server, which checks the link on every request. That's on purpose for now: a signed URL works for whoever has it until it expires.
- **`deleteBatchSize`:** some S3-compatible services take fewer than S3's 1000 keys per delete request; lower it there. A service without multi-object delete can't take a `forget` that deletes several files.
- **Checksums:** recent SDK versions send CRC checksums some S3-compatible services refuse. If uploads or deletes fail there with a checksum error, create the client with `requestChecksumCalculation: "WHEN_REQUIRED"`.
- **A bucket that doesn't exist** (a typo in the name) is an error on every upload and read, not files that look gone.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- The helper: [`object-storage.ts`](../../../packages/core/src/object-storage.ts); the S3 bucket: [`index.ts`](../../../packages/s3/src/index.ts)
- The checks: the store contract and the bucket's own cases in [`test-store.ts`](../../../scripts/test-store.ts) (`memory + s3`, `postgres + s3`, `s3:`), and the uploads and forget guarantees in [`test-guarantees.ts`](../../../scripts/test-guarantees.ts), on an S3 simulated in process behind the real SDK: [`fake-s3.ts`](../../../scripts/fake-s3.ts)
