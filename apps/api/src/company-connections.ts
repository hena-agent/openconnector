import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AuthMode, ProviderId } from "./providers/catalog.js";
import { encryptCredential } from "./secrets.js";

export async function insertCompanyConnection(client: PoolClient, input: {
  workspaceId: string; projectId: string | null; provider: ProviderId; name: string; key: Buffer; credential: string; authMode?: AuthMode;
  oauthModels?: string[];
  apiKeyVerified?: boolean;
}) {
  const { workspaceId, projectId, provider, name, key, credential } = input;
  const id = randomUUID();
  const values = [id, workspaceId, provider, encryptCredential(key, id, credential), input.authMode ?? "api-key"];
  if (input.oauthModels) {
    await client.query(`INSERT INTO connections (id,workspace_id,provider,payer,credential,auth_mode,oauth_models)
      VALUES ($1,$2,$3,'company',$4,$5,$6)`, [...values, input.oauthModels]);
  } else if (input.apiKeyVerified) {
    await client.query(`INSERT INTO connections (id,workspace_id,provider,payer,credential,auth_mode,api_key_verified_at)
      VALUES ($1,$2,$3,'company',$4,$5,clock_timestamp())`, values);
  } else {
    await client.query(`INSERT INTO connections (id,workspace_id,provider,payer,credential,auth_mode)
      VALUES ($1,$2,$3,'company',$4,$5)`, values);
  }
  if (projectId) {
    await client.query(`
      INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name) VALUES ($1,$2,$3,$4,$5)
    `, [workspaceId, projectId, id, provider, name]);
  } else {
    await client.query(`
      INSERT INTO workspace_company_connections (workspace_id,connection_id,provider,name) VALUES ($1,$2,$3,$4)
    `, [workspaceId, id, provider, name]);
  }
  return id;
}
