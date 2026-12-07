import type { MidtransConfig } from '../../gateway/src/midtrans.ts';

export interface AppConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly logLevel: string;
  readonly isProduction: boolean;
  readonly autoMigrate: boolean;
  readonly adminApiKey?: string;
  readonly outboxWebhookUrl?: string;
  readonly outboxSecret?: string;
  readonly mwLedgerUrl?: string;
  readonly midtrans?: MidtransConfig;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** DATABASE_URL wins; otherwise assemble from the Postgres service env used by compose. */
function resolveDatabaseUrl(env: NodeJS.ProcessEnv): string {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const password = required(env, 'POSTGRES_PASSWORD');
  const user = encodeURIComponent(env.POSTGRES_USER ?? 'mwpay');
  const db = encodeURIComponent(env.POSTGRES_DB ?? 'mwpay');
  const host = env.DATABASE_HOST ?? 'db';
  const port = env.DATABASE_PORT ?? '5432';
  return `postgres://${user}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const clientKey = env.MIDTRANS_CLIENT_KEY ?? '';
  const serverKey = env.MIDTRANS_SERVER_KEY ?? '';
  const signatureSecretKey = env.MIDTRANS_SIGNATURE_SECRET_KEY ?? '';
  const midtransConfigured = Boolean(clientKey && serverKey && signatureSecretKey);

  return {
    databaseUrl: resolveDatabaseUrl(env),
    port: Number(env.PORT ?? 8080),
    logLevel: env.LOG_LEVEL ?? 'info',
    isProduction: env.NODE_ENV === 'production' || env.MIDTRANS_IS_PRODUCTION === 'true',
    autoMigrate: env.AUTO_MIGRATE !== 'false',
    adminApiKey: env.ADMIN_API_KEY || undefined,
    outboxWebhookUrl: env.OUTBOX_WEBHOOK_URL || undefined,
    outboxSecret: env.OUTBOX_SECRET || undefined,
    mwLedgerUrl: env.MW_LEDGER_URL || undefined,
    midtrans: midtransConfigured
      ? {
          isProduction: env.MIDTRANS_IS_PRODUCTION === 'true',
          clientKey,
          serverKey,
          signatureSecretKey,
        }
      : undefined,
  };
}
