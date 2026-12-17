# @ui-calling/s3

> **Experimental.** This package is tested in CI but may change in any preview or minor release, without the deprecation path the core packages get. Pin its version. [What that means](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/GUIDE.md#whats-stable).

Keep the files people upload on ui-calling screens in an S3-compatible bucket (S3, R2, MinIO, Supabase Storage), and the rest in your store. Bring your own `@aws-sdk/client-s3` client.

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { objectStorageFiles } from "@ui-calling/core";
import { s3Bucket } from "@ui-calling/s3";

export const store = objectStorageFiles(postgresStore(pool), s3Bucket(new S3Client({ region }), "uploads", { prefix: "ui-calling/" }));
```

- Objects are `<prefix><sessionId>/<fileId>`, with the file's content type. Names, sizes and slots stay in the store.
- `ui.forget(...)` deletes the objects of the sessions it deletes, uploads still running included.
- Keep the bucket private: screens get files only through ui-calling's route, which checks the link.
- `deleteBatchSize` (default 1000, S3's limit): lower it for a service that takes fewer keys per delete request.

The whole setup, and what to watch out for: [the `files-in-a-bucket` recipe](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/recipes/files-in-a-bucket.md).

MIT licensed.
