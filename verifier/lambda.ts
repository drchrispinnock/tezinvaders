// AWS Lambda handler (Function URL or API Gateway HTTP API, payload v2). Bundle with
// `npm run verifier:bundle`, upload verifier/dist/lambda.mjs (deploy/verifier-deploy.sh).
//
// Keys come from the Secrets Manager secret named by VERIFIER_SECRET_ARN (JSON, see
// keysFromJson; deploy/verifier-secret.sh writes it from .env), because the Quantumnet key is
// ML-DSA and larger than a Lambda environment allows. Without that variable the handler falls
// back to VERIFIER_SECRET_KEY in the environment, which is enough for ed25519-only setups.

import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { MemoryLimiter, handle, keysFromEnv, keysFromJson, type Limiter, type VerifierKeys } from "./http.ts";

interface Event { requestContext: { http: { method: string; path: string; sourceIp?: string } }; body?: string; isBase64Encoded?: boolean }

/**
 * Request counts in the DynamoDB table named by LIMITS_TABLE (partition key `k`, TTL attribute `ttl`), shared
 * by every concurrent execution: one item per key and window, incremented while under the limit. If the table
 * cannot be reached the request goes through (the limiter protects capacity; it must not take the verifier down).
 */
class DynamoLimiter implements Limiter {
  private db = new DynamoDBClient({});
  constructor(private table: string) {}
  async take(key: string, limit: number, windowS = 60): Promise<boolean> {
    const window = Math.floor(Date.now() / 1000 / windowS);
    try {
      await this.db.send(new UpdateItemCommand({
        TableName: this.table,
        Key: { k: { S: `${key}#${windowS}#${window}` } },
        UpdateExpression: "ADD n :one SET #ttl = if_not_exists(#ttl, :ttl)",
        ConditionExpression: "attribute_not_exists(n) OR n < :limit",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: { ":one": { N: "1" }, ":limit": { N: String(limit) }, ":ttl": { N: String((window + 2) * windowS) } },
      }));
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      console.error("limiter unavailable", e);
      return true;
    }
  }
}

const limiter: Limiter = process.env.LIMITS_TABLE ? new DynamoLimiter(process.env.LIMITS_TABLE) : new MemoryLimiter();

let keys: Promise<VerifierKeys> | undefined;

async function loadKeys(): Promise<VerifierKeys> {
  const arn = process.env.VERIFIER_SECRET_ARN;
  if (!arn) return keysFromEnv();
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }));
  if (!out.SecretString) throw new Error("the verifier secret has no string value");
  return keysFromJson(out.SecretString);
}

export async function handler(event: Event): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  keys ??= loadKeys().catch((e: unknown) => { keys = undefined; throw e; });
  const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) : "";
  const { method, path, sourceIp } = event.requestContext.http;
  const r = await handle(method, path, body, await keys, { ip: sourceIp ?? "unknown", limiter });
  // The function URL adds the CORS headers itself; sending them here too would duplicate them,
  // which browsers reject. Log outcomes (never bodies: they hold the game) for diagnosis.
  if (r.status !== 200 && r.status !== 204) console.log(`${method} ${path} -> ${r.status} ${r.body.slice(0, 200)}`);
  else if (method === "POST") console.log(`${method} ${path} -> ${r.status}`);
  return { statusCode: r.status, headers: { "Content-Type": "application/json" }, body: r.body };
}
