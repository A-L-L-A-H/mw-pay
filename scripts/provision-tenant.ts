import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { loadConfig } from '../packages/api/src/config.ts';
import { PgStore } from '../packages/api/src/pg-store.ts';

async function main() {
  const [appId, tenantId, tenantName, credentialName] = process.argv.slice(2);
  if (!appId || !tenantId || !tenantName || !credentialName) {
    console.error('Usage: bun run scripts/provision-tenant.ts <app_id> <tenant_id> <tenant_name> <credential_name>');
    process.exit(1);
  }

  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, max: 5 });
  const store = new PgStore(pool);

  try {
    await pool.query(
      'INSERT INTO apps (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name',
      [appId, tenantName],
    );
    await pool.query(
      'INSERT INTO tenants (id, app_id, name) VALUES ($1, $2, $3) ON CONFLICT (app_id, id) DO UPDATE SET name = EXCLUDED.name',
      [tenantId, appId, tenantName],
    );
    await store.seedTenantAccounts(appId, tenantId);

    const rawToken = process.env.PROVISION_TOKEN ?? `mwp_${randomUUID().replace(/-/g, '')}`;
    const tokenSha256 = createHash('sha256').update(rawToken).digest('hex');
    await pool.query(
      `INSERT INTO service_credentials (id, app_id, tenant_id, name, token_sha256, scopes)
       VALUES ($1, $2, $3, $4, $5, ARRAY['read','write'])
       ON CONFLICT (token_sha256) DO UPDATE SET name = EXCLUDED.name, revoked_at = NULL`,
      [`cred_${randomUUID()}`, appId, tenantId, credentialName, tokenSha256],
    );

    console.log(JSON.stringify({ appId, tenantId, credentialName, tokenSha256 }));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Provisioning failed:', error);
  process.exit(1);
});
