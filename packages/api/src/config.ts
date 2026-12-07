import type { MidtransConfig } from '../../gateway/src/midtrans.ts';

export interface AppConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly logLevel: string;
  readonly isProduction: boolean;
  readonly autoMigrate: boolean;
  readonly midtrans?: MidtransConfig;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const clientKey = env.MIDTRANS_CLIENT_KEY ?? '';
  const serverKey = env.MIDTRANS_SERVER_KEY ?? '';
  const signatureSecretKey = env.MIDTRANS_SIGNATURE_SECRET_KEY ?? '';
  const midtransConfigured = Boolean(clientKey && serverKey && signatureSecretKey);

  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    port: Number(env.PORT ?? 8080),
    logLevel: env.LOG_LEVEL ?? 'info',
    isProduction: env.NODE_ENV === 'production' || env.MIDTRANS_IS_PRODUCTION === 'true',
    autoMigrate: env.AUTO_MIGRATE === 'true',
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
