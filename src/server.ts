import dotenv from 'dotenv';
dotenv.config();

import app from './app';
import { connectDB } from './config/database';
import { logger } from './utils/logger';
import { startWorker } from './workers/dmWorker';
import { validateSecretsAtBoot } from './config/secrets';

const PORT = Number(process.env.PORT) || 3000;

async function bootstrap() {
  try {
    // Fail closed on missing/weak secrets in production (audit C2/C3).
    validateSecretsAtBoot();
    await connectDB();
    startWorker();
    app.listen(PORT, '0.0.0.0', () => {
      logger.info(`🚀 DynamoDM API server running on http://0.0.0.0:${PORT}`);
      logger.info(`📌 Environment: ${process.env.NODE_ENV || 'development'}`);
    });
  } catch (err) {
    logger.error('Failed to start server:', err);
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err);
  process.exit(1);
});

bootstrap();
