// Import dependencies
const express = require('express');
const app = express();
require('dotenv').config();
const path = require('path');
const cors = require('cors');
const PORT = process.env.PORT || 8080;

// WP-01C shutdown gate first: requests arriving after shutdown
// begins (including on existing keep-alive connections) get a
// generic 503 before health, session, auth, or database work.
// WW-02B.2 app.js extraction: keep this as the first middleware.
app.use(require('./modules/shutdown').shutdownGate);

// WP-01B health endpoint, mounted before session/passport so checks
// need no auth and create no session. WW-02B.2 app.js extraction:
// move this call into app.js, keeping it before session middleware.
require('./modules/health').mountHealthRoute(app, {
  pool: require('./modules/pool'),
});

// Enable CORS for development (adjust origin if needed)
app.use(
  cors({
    origin: 'http://localhost:5173', // Change to your frontend's origin if different
    credentials: true,
  })
);

// Middleware for JSON and URL encoding
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files from the 'build' directory
app.use(express.static(path.join(__dirname, '../build'))); // Ensure path to 'build' is correct

// On Fly, TLS ends at the proxy and requests reach Express over HTTP. Trusting
// the first proxy lets Express see the original HTTPS request, which
// express-session needs before it will set a `secure` cookie.
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// Passport session configuration
const sessionMiddleware = require('./modules/session-middleware');
const passport = require('./strategies/user.strategy');

app.use(sessionMiddleware);
app.use(passport.initialize());
app.use(passport.session());

// API Routes - Place all API routes here to ensure they are matched first
const userRouter = require('./routes/user.router');
const tripRouter = require('./routes/trip.router');
const packingListRouter = require('./routes/packingList.router');
const itineraryRouter = require('./routes/itinerary.router');
const user_itemsRouter = require('./routes/userItems.router');
const mapItemRouter = require('./routes/map.router');
const mapUpdateRouter = require('./routes/map.update.router');
const uploadRouter = require('./routes/upload.router');
const collaboratorsRouter = require('./routes/collaborators.router');
const tripCategoryRouter = require('./routes/tripCategory.router');
const todoRouter = require('./routes/todo.router');
const itineraryMapItemsRouter = require('./routes/itineraryMapItemsRouter');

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
  res.sendFile(path.join(__dirname, '../build', 'index.html')); // Double-check path
});

// Process lifecycle (WP-01C) stays in this entry point when app
// construction moves to server/app.js in WW-02B.2.
const server = app.listen(PORT, () => {
  console.log(`Server listening on port: ${PORT}`);
});
require('./modules/shutdown').registerShutdownHandlers({
  server,
  pool: require('./modules/pool'),
});
