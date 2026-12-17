// S3 in process, for the tests: the real @aws-sdk/client-s3 client with a request handler that answers like S3, so
// what the SDK builds and parses is the real thing. Path-style requests on one endpoint, the five calls s3Bucket
// makes (put, get, delete, list v2, delete many), and S3's own limits made small so paging shows up in a test.
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";

type Req = { method: string; path: string; query?: Record<string, string | string[] | null>; headers: Record<string, string>; body?: unknown };

export type FakeS3 = {
  client: S3Client;
  /** Every stored object, by bucket and key. */
  objects: Map<string, { bytes: Uint8Array; type?: string }>;
  /** Keys stored in a bucket, sorted as S3 lists them. */
  keys(bucket: string): string[];
  /** Calls made, as "METHOD what", in order. */
  calls: string[];
  /** Make the next calls of a kind fail with a 503 (e.g. { put: 1 }). */
  failNext: Partial<Record<"put" | "get" | "delete" | "list", number>>;
  /** Buckets that don't exist: every request to one answers 404 NoSuchBucket, like S3. */
  missingBuckets: Set<string>;
  /** Keys a delete-many leaves in place, reported in its answer's Errors (S3 answers 200 for those). */
  undeletable: Set<string>;
};

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

async function bytesOf(body: unknown): Promise<Uint8Array> {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return new Uint8Array(body);
  const chunks: Buffer[] = [];
  for await (const c of body as AsyncIterable<Buffer | string>) chunks.push(Buffer.from(c));
  return new Uint8Array(Buffer.concat(chunks));
}

/** `pageSize`: keys per list page (S3: 1000). `deleteMax`: keys per delete-many request (S3: 1000). */
export function fakeS3({ pageSize = 1000, deleteMax = 1000 } = {}): FakeS3 {
  const objects = new Map<string, { bytes: Uint8Array; type?: string }>();
  const calls: string[] = [];
  const failNext: FakeS3["failNext"] = {};
  const missingBuckets = new Set<string>();
  const undeletable = new Set<string>();
  const keys = (bucket: string) => [...objects.keys()].filter((k) => k.startsWith(`${bucket}/`)).map((k) => k.slice(bucket.length + 1)).sort();
  const reply = (statusCode: number, body = "", headers: Record<string, string> = {}) => ({
    response: { statusCode, headers: { "content-type": "application/xml", ...headers }, body: Readable.from([Buffer.from(body)]) },
  });
  const error = (statusCode: number, code: string) => reply(statusCode, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
  const failing = (kind: keyof FakeS3["failNext"]) => {
    if (!failNext[kind]) return false;
    failNext[kind]!--;
    return true;
  };

  const handle = async (req: Req) => {
    const [, bucket = "", ...rest] = req.path.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const q = req.query ?? {};
    if (missingBuckets.has(bucket)) return error(404, "NoSuchBucket");
    const one = (name: string) => (Array.isArray(q[name]) ? (q[name] as string[])[0] : (q[name] as string | undefined)) ?? undefined;
    if (req.method === "PUT" && key) {
      calls.push(`put ${key}`);
      if (failing("put")) return error(503, "SlowDown");
      objects.set(`${bucket}/${key}`, { bytes: await bytesOf(req.body), type: req.headers["content-type"] });
      return reply(200, "", { etag: '"x"' });
    }
    if (req.method === "GET" && key) {
      calls.push(`get ${key}`);
      if (failing("get")) return error(503, "SlowDown");
      const o = objects.get(`${bucket}/${key}`);
      if (!o) return error(404, "NoSuchKey");
      return { response: { statusCode: 200, headers: { "content-type": o.type ?? "application/octet-stream", "content-length": String(o.bytes.length) }, body: Readable.from([Buffer.from(o.bytes)]) } };
    }
    if (req.method === "DELETE" && key) {
      calls.push(`delete ${key}`);
      if (failing("delete")) return error(503, "SlowDown");
      objects.delete(`${bucket}/${key}`);
      return reply(204);
    }
    if (req.method === "GET" && one("list-type") === "2") {
      const prefix = one("prefix") ?? "";
      calls.push(`list ${prefix}`);
      if (failing("list")) return error(503, "SlowDown");
      const all = keys(bucket).filter((k) => k.startsWith(prefix));
      const start = Number(one("continuation-token") ?? 0);
      const page = all.slice(start, start + pageSize);
      const more = start + pageSize < all.length;
      return reply(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ""}${page.map((k) => `<Contents><Key>${xml(k)}</Key><Size>1</Size></Contents>`).join("")}</ListBucketResult>`);
    }
    if (req.method === "POST" && "delete" in q) {
      const body = new TextDecoder().decode(await bytesOf(req.body));
      const asked = [...body.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => unxml(m[1]!));
      calls.push(`delete-many ${asked.length}`);
      if (failing("delete")) return error(503, "SlowDown");
      if (asked.length > deleteMax) return error(400, "MalformedXML");
      // The SDK must send a checksum: S3 refuses a DeleteObjects without one.
      if (!Object.keys(req.headers).some((h) => /^(content-md5|x-amz-checksum-)/i.test(h))) return error(400, "InvalidRequest");
      const kept = asked.filter((k) => undeletable.has(k));
      for (const k of asked) if (!undeletable.has(k)) objects.delete(`${bucket}/${k}`);
      return reply(200, `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${kept.map((k) => `<Error><Key>${xml(k)}</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`).join("")}</DeleteResult>`);
    }
    return error(400, "NotImplemented");
  };

  const client = new S3Client({
    region: "us-east-1",
    endpoint: "http://s3.test",
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    // No retries: a failure the test asks for reaches the code under test.
    maxAttempts: 1,
    requestHandler: { handle } as never,
  });
  return { client, objects, keys, calls, failNext, missingBuckets, undeletable };
}
