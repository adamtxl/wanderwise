// Builds the Express app. server/server.js loads .env, builds the shared
// pieces and listens; tests call createApp with injected pieces.
//
// Middleware order (keep it exactly):
//  0a. shutdown gate (WP-01C): first, before any other work
//  0b. GET /healthz, /livez, /readyz (WP-02H.3B health v2): before cors,
//      session and passport
//  1. cors                 7. trust proxy (production only)
//  2. express.json         8. session
//  3. express.urlencoded   9. passport.initialize, passport.session
//  4. verification bodyErrorHandler (path-scoped)
//  5. verification disabledGate (path-scoped)
//  6. static files        10. verification router, then its errorHandler
//                             (both path-scoped)
//                         11. the existing routers
//                         12. catch-all GET serving index.html
//
// The process lifecycle (listen, registerShutdownHandlers) stays in
// server/server.js. The gate here and the handlers there share the
// module-level shutdownState in ./modules/shutdown. Health v2 starts its
// startup database verification when mounted (accepted WP-02H.3B
// behavior); getHealthChecks(app) returns its handlers so server.js can
// pass stop() to graceful shutdown.
//
// 4 and 5 sit before static files and the session middleware, so with
// EMAIL_VERIFICATION_ENABLED off a verification request never reaches the
// session store, and with it on neither does any method other than POST or
// an invalid /confirm. The verification entries are scoped to
// EMAIL_VERIFICATION_PATH and change nothing for any other path.
//
// cors (1) keeps its origin and credentials for every path and method, with
// one exception: it does not end OPTIONS requests on the verification paths
// with its own 204. Those go on to 4 and 5 like every other method, so they
// get 404 with the flag off and 405 with it on, with both security headers.
// The frontend calls the API same-origin (the Vite dev proxy, or this
// server in production), so it sends no CORS preflight there.
const path = require('path');

const cors = require('cors');
const express = require('express');

const { mountHealthRoute } = require('./modules/health');
const { shutdownGate: defaultShutdownGate } = require('./modules/shutdown');
const collaboratorsRouter = require('./routes/collaborators.router');
const itineraryRouter = require('./routes/itinerary.router');
const itineraryMapItemsRouter = require('./routes/itineraryMapItemsRouter');
const mapItemRouter = require('./routes/map.router');
const mapUpdateRouter = require('./routes/map.update.router');
const packingListRouter = require('./routes/packingList.router');
const todoRouter = require('./routes/todo.router');
const tripRouter = require('./routes/trip.router');
const tripCategoryRouter = require('./routes/tripCategory.router');
const uploadRouter = require('./routes/upload.router');
const userRouter = require('./routes/user.router');
const user_itemsRouter = require('./routes/userItems.router');

const EMAIL_VERIFICATION_PATH = '/api/user/email-verification';

// The paths app.use(EMAIL_VERIFICATION_PATH, ...) matches: case-insensitive,
// the path itself or anything below it.
const VERIFICATION_PATH_PATTERN = /^\/api\/user\/email-verification(?:\/|$)/i;

// Resolved from this file, not process.cwd(), so the server can be started
// from any directory.
const DEFAULT_BUILD_DIR = path.join(__dirname, '../build');

// app -> the health v2 handlers mountHealthRoute returned for it.
const healthChecksByApp = new WeakMap();

/**
 * The health v2 handlers createApp mounted on app: stop() ends startup
 * verification retries; isLatched() reports the startup latch.
 * @param {object} app
 * @returns {{ stop: Function, isLatched: Function }}
 */
function getHealthChecks(app) {
  const checks = healthChecksByApp.get(app);
  if (!checks) throw new TypeError('getHealthChecks needs an app built by createApp');
  return checks;
}

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   sessionMiddleware: Function,
 *   passport: { initialize: Function, session: Function },
 *   emailVerification: {
 *     router: Function,
 *     bodyErrorHandler: Function,
 *     disabledGate: Function,
 *     errorHandler: Function,
 *   },
 *   pool: { query: Function },
 *   shutdownGate?: Function,
 *   buildDir?: string,
 * }} options
 *
 * pool is the shared pool (./modules/pool); health v2 startup
 * verification and authenticated /readyz query it.
 * shutdownGate defaults to the module-level gate whose state
 * registerShutdownHandlers sets; tests may inject their own.
 */
function createApp({
  env,
  sessionMiddleware,
  passport,
  emailVerification,
  pool,
  shutdownGate = defaultShutdownGate,
  buildDir,
} = {}) {
  if (!env || typeof env !== 'object') throw new TypeError('createApp needs env');
  if (!pool || typeof pool.query !== 'function') throw new TypeError('createApp needs pool');
  if (typeof shutdownGate !== 'function') throw new TypeError('createApp needs shutdownGate');
  if (typeof sessionMiddleware !== 'function') {
    throw new TypeError('createApp needs sessionMiddleware');
  }
  if (!passport || typeof passport.initialize !== 'function') {
    throw new TypeError('createApp needs passport');
  }
  if (
    !emailVerification ||
    typeof emailVerification.router !== 'function' ||
    typeof emailVerification.bodyErrorHandler !== 'function' ||
    typeof emailVerification.disabledGate !== 'function' ||
    typeof emailVerification.errorHandler !== 'function'
  ) {
    throw new TypeError('createApp needs the email verification router');
  }
  const staticDir = buildDir ?? DEFAULT_BUILD_DIR;

  const app = express();

  // WP-01C shutdown gate first: requests arriving after shutdown
  // begins (including on existing keep-alive connections) get a
  // generic 503 before health, session, auth, or database work.
  app.use(shutdownGate);

  // Health v2 (WP-02H.3B): /healthz, /livez, /readyz, before cors,
  // session and passport so checks need no session and create none.
  // The single mount point; it starts startup verification.
  healthChecksByApp.set(app, mountHealthRoute(app, { pool }));

  // Enable CORS for development (adjust origin if needed)
  const corsMiddleware = cors({
    origin: 'http://localhost:5173', // Change to your frontend's origin if different
    credentials: true,
  });
  app.use(function corsExceptVerificationPreflight(req, res, next) {
    if (req.method === 'OPTIONS' && VERIFICATION_PATH_PATTERN.test(req.path)) return next();
    return corsMiddleware(req, res, next);
  });

  // Middleware for JSON and URL encoding
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Email verification: parser errors and the feature flag, before static
  // files and the session.
  app.use(EMAIL_VERIFICATION_PATH, emailVerification.bodyErrorHandler);
  app.use(EMAIL_VERIFICATION_PATH, emailVerification.disabledGate);

  // Serve static files from the 'build' directory
  app.use(express.static(staticDir));

  // On Fly, TLS ends at the proxy and requests reach Express over HTTP. Trusting
  // the first proxy lets Express see the original HTTPS request, which
  // express-session needs before it will set a `secure` cookie. It also makes
  // req.ip the rightmost X-Forwarded-For entry (the address Fly's proxy saw),
  // which the verification IP limits key on.
  if (env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }

  // Passport session configuration
  app.use(sessionMiddleware);
  app.use(passport.initialize());
  app.use(passport.session());

  // API Routes - Place all API routes here to ensure they are matched first.
  // The verification router comes before the user router, which shares its
  // /api/user prefix.
  app.use(EMAIL_VERIFICATION_PATH, emailVerification.router);
  app.use(EMAIL_VERIFICATION_PATH, emailVerification.errorHandler);
  app.use('/api/user', userRouter);
  app.use('/api/trips', tripRouter);
  app.use('/api/packing-list', packingListRouter);
  app.use('/api/itinerary', itineraryRouter);
  app.use('/api/user-items', user_itemsRouter);
  app.use('/api/map_item', mapItemRouter);
  app.use('/api/map-update', mapUpdateRouter);
  app.use('/api/upload-csv', uploadRouter);
  app.use('/api/collaborators', collaboratorsRouter);
  app.use('/api/trip-categories', tripCategoryRouter);
  app.use('/api/checklist', todoRouter);
  app.use('/api/itinerary_map_items', itineraryMapItemsRouter);

  // Catch-all handler to serve `index.html` for all other routes
  // Ensure this is the last route handler after all other routes
  app.get('*', (req, res) => {
    res.sendFile(path.join(staticDir, 'index.html'));
  });

  return app;
}

module.exports = { createApp, getHealthChecks, DEFAULT_BUILD_DIR, EMAIL_VERIFICATION_PATH };
