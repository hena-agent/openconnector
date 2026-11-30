import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { BucketLocationConstraint } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface AssetStore {
  put(key: string, contentType: string, data: Buffer): Promise<void>;
  read(key: string, bytes: number, signal: AbortSignal): Promise<Buffer>;
  sign(key: string): Promise<{ url: string; expiresAt: Date }>;
}

export function assetKey(projectId: string, jobId: string) {
  return `projects/${projectId}/generated/${jobId}`;
}

export function s3FromEnv(env: NodeJS.ProcessEnv) {
  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) return undefined;
  const endpoint = env.S3_ENDPOINT?.trim() || undefined;
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new Error("Set both S3 credentials or neither");
  const client = new S3Client({
    endpoint, region: env.S3_REGION?.trim() || "us-east-1",
    forcePathStyle: Boolean(endpoint), maxAttempts: 1,
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
  });
  const store: AssetStore = {
    async put(key, contentType, data) {
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: data, ContentType: contentType, CacheControl: "private, no-store",
      }), { abortSignal: AbortSignal.timeout(30_000) });
    },
    async read(key, bytes, signal) {
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 24 * 1024 * 1024) throw new Error("Invalid asset size");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: deadline,
      });
      if (!result.Body) throw new Error("Asset unavailable");
      const reader = result.Body.transformToWebStream().getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      deadline.addEventListener("abort", cancel, { once: true });
      const buffer = Buffer.alloc(bytes);
      let offset = 0;
      try {
        deadline.throwIfAborted();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value.length + offset > bytes) throw new Error("Asset size mismatch");
          buffer.set(chunk.value, offset);
          offset += chunk.value.length;
        }
        deadline.throwIfAborted();
        if (offset !== bytes) throw new Error("Asset size mismatch");
        return buffer;
      } finally {
        deadline.removeEventListener("abort", cancel);
        await reader.cancel().catch(() => {});
      }
    },
    async sign(key) {
      const signingDate = new Date(Math.floor(Date.now() / 1000) * 1000);
      const expiresIn = 300;
      const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { signingDate, expiresIn });
      return { url, expiresAt: new Date(signingDate.getTime() + expiresIn * 1000) };
    },
  };
  return { bucket, client, store };
}

export async function createBucketIfMissing(config: NonNullable<ReturnType<typeof s3FromEnv>>) {
  const { client, bucket } = config;
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(10_000) });
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 404) throw error;
    const region = await client.config.region();
    await client.send(new CreateBucketCommand({
      Bucket: bucket,
      ...(region === "us-east-1" ? {} : { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
    }), { abortSignal: AbortSignal.timeout(10_000) });
  }
}
