import { loadConfig } from '../packages/api/src/config.ts';
import { runMigrations } from '../packages/api/src/migrate.ts';

const config = loadConfig();
runMigrations(config.databaseUrl).catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
