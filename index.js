const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const cron = require('node-cron');
require('dotenv').config();

// Never fall back to a hardcoded secret — anyone who read the public repo
// could forge tokens. If unset, boot with a random ephemeral secret instead:
// secure by default, existing sessions are logged out once, and the service
// stays up until a real secret is configured.
if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = require('crypto').randomBytes(32).toString('hex');
    console.warn('WARNING: JWT_SECRET is not set — using a random ephemeral secret. All sessions expire on restart. Set JWT_SECRET in the server environment.');
}

const app = express();
const PORT = process.env.PORT || 5001;

const path = require('path');

const logger = require('./middleware/logger.middleware');

// Middleware
app.use(logger);
app.use(cors());
app.use(express.json());

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/tourBooking')
    .then(async () => {
        console.log('Connected to MongoDB');
        
        // Run automatic seeding after successful DB connection
        const autoSeed = require('./scripts/autoSeed');
        await autoSeed();
    })
    .catch(err => console.error('MongoDB connection error:', err));

// Routes
app.get('/api/status', (req, res) => {
    res.json({ message: 'Tour Management API is running...' });
});

// Import routes
const tourRoutes = require('./routes/tour.routes');
const authRoutes = require('./routes/auth.routes');
const userRoutes = require('./routes/user.routes');
const configRoutes = require('./routes/config.routes');
const guideRoutes = require('./routes/guide.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const infoMessageRoutes = require('./routes/infoMessage.routes');
const mailRoutes = require('./routes/mail.routes');

// Use routes
app.use('/api/tours', tourRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/config', configRoutes);
app.use('/api/guides', guideRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/info-messages', infoMessageRoutes);
app.use('/api/mail', mailRoutes);

// Catch-all to serve React app for SPA routing
app.get(/^(?!\/api).+/, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);

    // Phase C: sweep sent drafts into their group folders every 30 minutes.
    // Runs entirely within this process — no separate worker needed.
    const { sweepSentDrafts, runScheduledEmails, reapStaleQueued } = require('./services/automation.service');
    cron.schedule('*/30 * * * *', () => {
        sweepSentDrafts().catch(e => console.error('[sweep] Cron error:', e.message));
        reapStaleQueued().catch(e => console.error('[reaper] Cron error:', e.message));
    });
    console.log('[sweep] Filed-drafts sweep scheduled (every 30 min)');

    // Phase C: pre-tour reminders + post-tour thank-yous, hourly at :05.
    cron.schedule('5 * * * *', () => {
        runScheduledEmails().catch(e => console.error('[automation] Scheduled emails error:', e.message));
    });
    console.log('[automation] Scheduled emails job running (hourly at :05)');
});

module.exports = app;
