// Load .env first: pool.js reads DATABASE_URL and session-middleware reads
// SERVER_SESSION_SECRET and NODE_ENV as soon as they are required, and
// ./app requires the routers, which require pool.js. dotenv looks for .env in
// the current working directory; everything else resolves from this file.
require('dotenv').config();

const { createApp } = require('./app');
const pool = require('./modules/pool');
const sessionMiddleware = require('./modules/session-middleware');
const { createEmailVerificationRouter } = require('./routes/email-verification.router');
const passport = require('./strategies/user.strategy');

const PORT = process.env.PORT || 8080;

const app = createApp({
  env: process.env,
  sessionMiddleware,
  passport,
  emailVerification: createEmailVerificationRouter({ pool, env: process.env }),
});

// Start server
app.listen(PORT, () => {
  console.log(`Server listening on port: ${PORT}`);
});
