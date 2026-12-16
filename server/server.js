// Load .env first: pool.js reads DATABASE_URL and session-middleware reads
// SERVER_SESSION_SECRET and NODE_ENV as soon as they are required, and
// ./app requires the routers, which require pool.js. dotenv looks for .env in
// the current working directory; everything else resolves from this file.
require('dotenv').config();

const { createApp, getHealthChecks } = require('./app');
const pool = require('./modules/pool');
const { registerShutdownHandlers } = require('./modules/shutdown');
const sessionMiddleware = require('./modules/session-middleware');
const { createEmailVerificationRouter } = require('./routes/email-verification.router');
const passport = require('./strategies/user.strategy');

const PORT = process.env.PORT || 8080;

// createApp mounts the WP-01C shutdown gate first and the health v2
// endpoints (WP-02H.3B) before session and passport.
const app = createApp({
  env: process.env,
  sessionMiddleware,
  passport,
  emailVerification: createEmailVerificationRouter({ pool, env: process.env }),
  pool,
});

// Process lifecycle (WP-01C) stays in this entry point. Shutdown stops
// health v2 startup verification retries before draining and closing the
// pool.
const server = app.listen(PORT, () => {
  console.log(`Server listening on port: ${PORT}`);
});
registerShutdownHandlers({ server, pool, stopHealthChecks: getHealthChecks(app).stop });
