require('dotenv').config();
const {
  initObservability,
  logEvent,
  captureException,
  setupExpressErrorHandler
} = require('./services/observability');

initObservability();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const bodyParser = require('body-parser');

const uploadsDir = path.join(__dirname, 'uploads', 'products');
fs.mkdirSync(uploadsDir, { recursive: true });

const productsRoutes = require('./routes/products');
const categoriesRoutes = require('./routes/categories');
const loyaltyRoutes = require('./routes/loyalty');
const dailySalesRoutes = require('./routes/dailySales');
const eventsRoutes = require('./routes/events');
const ticketsRoutes = require('./routes/tickets');
const distributorsRoutes = require('./routes/distributors');
const mediaRoutes = require('./routes/media');
const authRoutes = require('./routes/auth');
const emailCampaignsRoutes = require('./routes/emailCampaigns');
const emailUnsubscribeRoutes = require('./routes/emailUnsubscribe');
const { startEmailCampaignWorker } = require('./services/emailCampaignWorker');

function createApp() {
  const app = express();

  app.use(cors({
    origin: process.env.CORS_ORIGIN || '*',
    credentials: true
  }));
  app.use(bodyParser.json());
  app.use(bodyParser.urlencoded({ extended: true }));

  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const status = res.statusCode;
      const requestPath = req.path || '';
      const isApi = requestPath.startsWith('/api/');
      const isHealth = requestPath === '/api/health';
      if (isHealth && status < 500) return;
      if (!isApi && status < 500) return;
      logEvent('http.request', {
        method: req.method,
        path: requestPath,
        status,
        duration_ms: Date.now() - start
      }, status >= 500 ? 'error' : 'info');
    });
    next();
  });

  app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
  app.use(express.static(path.join(__dirname)));

  app.use('/api/media', mediaRoutes);
  app.use('/api/products', productsRoutes);
  app.use('/api/categories', categoriesRoutes);
  app.use('/api/loyalty', loyaltyRoutes);
  app.use('/api/daily-sales', dailySalesRoutes);
  app.use('/api/events', eventsRoutes);
  app.use('/api/tickets', ticketsRoutes);
  app.use('/api/distributors', distributorsRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/email-campaigns', emailCampaignsRoutes);
  app.use('/api/email', emailUnsubscribeRoutes);

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      message: 'FitPoint API está funcionando',
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/config/google-maps-key', (req, res) => {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'Google Maps API Key não configurada' });
    }
    res.json({ key: apiKey });
  });

  app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });

  app.get('/static/js/bundle.js', (req, res) => {
    res.status(204).send();
  });

  app.get('/assets/image/favicon-96x96.png', (req, res) => {
    res.redirect('/assets/logo.png');
  });

  app.get('/assets/image/favicon.svg', (req, res) => {
    res.redirect('/assets/logo.png');
  });

  app.use((req, res) => {
    if (req.path.endsWith('.html')) {
      const filePath = path.join(__dirname, req.path);
      if (fs.existsSync(filePath)) {
        return res.sendFile(filePath);
      }
    }
    res.status(404).json({ error: 'Rota não encontrada' });
  });

  setupExpressErrorHandler(app);

  app.use((err, req, res, next) => {
    captureException(err, {
      event: 'http.unhandled_error',
      method: req.method,
      path: req.path
    });
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Erro interno do servidor' });
  });

  return app;
}

function start() {
  const { ensureDatabase } = require('./config/database');
  const { ensureImagesMigrated } = require('./scripts/migrate-images-to-db');
  const PORT = process.env.PORT || 3000;
  const app = createApp();

  ensureDatabase()
    .then(() => ensureImagesMigrated())
    .then(() => {
      startEmailCampaignWorker();
      app.listen(PORT, () => {
        logEvent('app.started', { port: Number(PORT) || PORT });
      });
    })
    .catch((err) => {
      logEvent('app.startup_failed', {
        error: err && err.message ? err.message : 'erro'
      }, 'error');
      process.exit(1);
    });
}

if (require.main === module) {
  start();
}

module.exports = { createApp };
