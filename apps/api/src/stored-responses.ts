import type OpenAI from "openai";
import type { Pool } from "pg";
import { maxResponseItems, maxTextBodyBytes } from "./providers/openai-schemas.js";
import type { ResponsesRequest } from "./providers/openai-schemas.js";
import { decryptScopedValue, encryptScopedValue } from "./secrets.js";
import type { ProjectAuth } from "./store.js";

type Response = OpenAI.Responses.Response;
type InputItem = Exclude<OpenAI.Responses.ResponseInputItem, OpenAI.Responses.ResponseInputItem.ItemReference>;
type OutputItem = Response["output"][number];
type Scope = Pick<ProjectAuth, "workspace_id" | "project_id">;

const maxStoredResponseBytes = 4 * 1024 * 1024;
const scopeValues = (auth: Scope) => [auth.workspace_id, auth.project_id];
const aad = (auth: Scope, id: string, field: string, itemId?: string) =>
  JSON.stringify(["responses", ...scopeValues(auth), id, field, itemId]);

function inputItems(input: ResponsesRequest["input"]): OpenAI.Responses.ResponseInput {
  if (typeof input === "string") return [{ type: "message", role: "user", content: input }];
  return input ?? [];
}

export class ResponseContextError extends Error {
  constructor(readonly code: string, readonly param: "input" | "previous_response_id", message: string) {
    super(message);
  }
}

export async function resolveResponseInput(pool: Pool, key: Buffer, auth: Scope, body: ResponsesRequest) {
  const items = inputItems(body.input);
  const references = [...new Set(items.flatMap((item) => item.type === "item_reference" ? [item.id] : []))];
  const previousId = body.previous_response_id;
  if (!previousId && !references.length) return body.input;

  const previous: InputItem[] = [];
  if (previousId) {
    const row = await readStoredResponse(pool, auth, previousId);
    if (!row) throw new ResponseContextError("response_not_found", "previous_response_id", "The previous response is unavailable.");
    previous.push(...JSON.parse(decryptScopedValue(key, aad(auth, previousId, "input"), row.input_ciphertext)),
      ...decodeResponse(key, auth, previousId, row.response_ciphertext).output as InputItem[]);
  }

  const resolved = new Map<string, OutputItem>();
  if (references.length) {
    const { rows } = await pool.query<{ response_id: string; item_id: string; ciphertext: string | null }>(`
      SELECT response_id, item_id,
             CASE WHEN sum(octet_length(ciphertext)) OVER () <= $4 THEN ciphertext END AS ciphertext
      FROM (
        SELECT i.response_id, i.item_id, i.ciphertext
        FROM stored_response_items i JOIN stored_responses r
          ON (r.workspace_id,r.project_id,r.id)=(i.workspace_id,i.project_id,i.response_id)
        WHERE i.workspace_id=$1 AND i.project_id=$2 AND i.item_id=ANY($3::text[]) AND r.expires_at>now()
        LIMIT $5
      ) matches
    `, [...scopeValues(auth), references, 3 * maxTextBodyBytes, references.length + 1]);
    if (rows.length !== references.length) throw missingItem();
    for (const row of rows) {
      if (resolved.has(row.item_id)) throw missingItem();
      if (row.ciphertext === null) throw contextTooLarge();
      resolved.set(row.item_id, JSON.parse(decryptScopedValue(key, aad(auth, row.response_id, "item", row.item_id), row.ciphertext)));
    }
  }

  const expanded = [...previous, ...items.map((item) => item.type === "item_reference" ? resolved.get(item.id)! as InputItem : item)];
  if (expanded.length > maxResponseItems) throw contextTooLarge();
  let bytes = 2;
  for (const item of expanded) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > maxTextBodyBytes) throw contextTooLarge();
  }
  return expanded;
}

function missingItem() {
  return new ResponseContextError("item_not_found", "input", "A referenced response item is unavailable.");
}

function contextTooLarge() {
  return new ResponseContextError("response_context_too_large", "input", "Resolved conversation history exceeds the input limit.");
}

export async function storeResponse(pool: Pool, key: Buffer, auth: Scope, input: ResponsesRequest["input"], response: Response) {
  const { id } = response;
  const serialized = JSON.stringify(response);
  if (Buffer.byteLength(serialized) > maxStoredResponseBytes || response.output.length > maxResponseItems) {
    throw new Error("Response exceeds the storage limit");
  }
  const items = new Map<string, string>();
  for (const item of response.output) {
    if (!item.id || item.id.length > 512 || item.id.includes("\0")) continue;
    if (items.has(item.id)) throw new Error("Duplicate response item ID");
    items.set(item.id, encryptScopedValue(key, aad(auth, id, "item", item.id), JSON.stringify(item)));
  }
  await pool.query(`
    WITH saved AS (
      INSERT INTO stored_responses (workspace_id,project_id,id,input_ciphertext,response_ciphertext)
      VALUES ($1,$2,$3,$4,$5) RETURNING workspace_id,project_id,id
    )
    INSERT INTO stored_response_items (workspace_id,project_id,response_id,item_id,ciphertext)
    SELECT saved.workspace_id,saved.project_id,saved.id,item_id,ciphertext
    FROM saved CROSS JOIN unnest($6::text[], $7::text[]) AS items(item_id,ciphertext)
  `, [...scopeValues(auth), id, encryptScopedValue(key, aad(auth, id, "input"), JSON.stringify(inputItems(input))),
    encryptScopedValue(key, aad(auth, id, "response"), serialized), [...items.keys()], [...items.values()]]);
}

async function readStoredResponse(pool: Pool, auth: Scope, id: string) {
  const { rows: [row] } = await pool.query<{ input_ciphertext: string; response_ciphertext: string }>(`
    SELECT input_ciphertext,response_ciphertext FROM stored_responses
    WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND expires_at>now()
  `, [...scopeValues(auth), id]);
  return row;
}

function decodeResponse(key: Buffer, auth: Scope, id: string, ciphertext: string): Response {
  return JSON.parse(decryptScopedValue(key, aad(auth, id, "response"), ciphertext));
}

export async function retrieveResponse(pool: Pool, key: Buffer, auth: Scope, id: string) {
  const row = await readStoredResponse(pool, auth, id);
  return row && decodeResponse(key, auth, id, row.response_ciphertext);
}

export async function deleteResponse(pool: Pool, auth: Scope, id: string) {
  const result = await pool.query(`
    DELETE FROM stored_responses WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND expires_at>now()
  `, [...scopeValues(auth), id]);
  return Boolean(result.rowCount);
}

export async function purgeExpiredResponses(pool: Pool) {
  await pool.query(`
    WITH expired AS (
      SELECT workspace_id,project_id,id FROM stored_responses WHERE expires_at<=now() ORDER BY expires_at LIMIT 1000
    )
    DELETE FROM stored_responses r USING expired e WHERE (r.workspace_id,r.project_id,r.id)=(e.workspace_id,e.project_id,e.id)
  `);
}
