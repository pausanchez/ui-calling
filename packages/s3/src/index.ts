import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { ObjectBucket } from "@ui-calling/core";

export type S3BucketOptions = {
  /** Put every key under this prefix, e.g. `"ui-calling/"`, to share a bucket. Default: none. */
  prefix?: string;
  /** Keys per DeleteObjects request. Default 1000, S3's limit; lower it for a service that takes fewer. */
  deleteBatchSize?: number;
};

/**
 * An `ObjectBucket` on an S3-compatible bucket, through your own `S3Client` (S3, R2, MinIO, Supabase Storage: set
 * its `endpoint`, and `forcePathStyle` where the service needs it). Give it to `objectStorageFiles(store, bucket)`.
 * Keep the bucket private: screens get files only through the ui-calling route, which checks the link.
 */
export function s3Bucket(client: S3Client, bucket: string, { prefix = "", deleteBatchSize = 1000 }: S3BucketOptions = {}): ObjectBucket {
  const full = (key: string) => `${prefix}${key}`;
  return {
    async put(key, bytes, contentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: full(key), Body: bytes, ContentType: contentType }));
    },
    async get(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: full(key) }));
        return out.Body ? await out.Body.transformToByteArray() : new Uint8Array();
      } catch (err) {
        // No such key is no file; no such bucket (a typo, a deleted bucket) is an error, or every file looks gone.
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === "NoSuchKey" || (e.$metadata?.httpStatusCode === 404 && e.name !== "NoSuchBucket")) return undefined;
        throw err;
      }
    },
    async delete(keys) {
      // One key: DeleteObject, which every S3-compatible service has (some lack DeleteObjects).
      if (keys.length === 1) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: full(keys[0]!) }));
        return;
      }
      for (let i = 0; i < keys.length; i += deleteBatchSize) {
        const out = await client.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.slice(i, i + deleteBatchSize).map((k) => ({ Key: full(k) })), Quiet: true },
        }));
        // S3 answers 200 and lists per-key failures: those objects are still there.
        if (out.Errors?.length) throw new Error(`S3 didn't delete ${out.Errors.length} object(s): ${out.Errors.slice(0, 3).map((e) => `${e.Key} (${e.Code})`).join(", ")}`);
      }
    },
    async list(keyPrefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const out = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: full(keyPrefix), ContinuationToken: token }));
        for (const o of out.Contents ?? []) if (o.Key) keys.push(o.Key.slice(prefix.length));
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
  };
}
