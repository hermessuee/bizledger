if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is required to start the Neon API handler.');
}

import { app } from './apps/api/src/index';

export default app;
