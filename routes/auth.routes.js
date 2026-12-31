const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { google } = require('googleapis');
const User = require('../models/user.model');
const OauthState = require('../models/oauthState.model');
const { auth, isCoordinator } = require('../middleware/auth.middleware');

// ---------- OAuth state hardening ----------
// The browser redirect to Google/Microsoft cannot carry our JWT, so instead the
// client first fetches a connect URL from an authenticated endpoint. The URL's
// state param is itself a signed, 10-minute, single-use token — the callback
// verifies the signature and consumes the nonce, so links can't be forged,
// shared, or replayed.

const mintOAuthState = async (type, userId) => {
    const nonce = crypto.randomBytes(16).toString('hex');
    await OauthState.create({ nonce });
    return jwt.sign({ type, userId, nonce }, process.env.JWT_SECRET, { expiresIn: '10m' });
};

// Returns the state payload, or null if invalid/expired/replayed/alien.
// findOneAndDelete makes consumption atomic — the nonce dies on first use.
const consumeOAuthState = async (state, expectedType) => {
    if (!state) return null;
    let payload;
    try {
        payload = jwt.verify(state, process.env.JWT_SECRET);
    } catch {
        return null;
    }
    if (payload.type !== expectedType || !payload.nonce) return null;
    const consumed = await OauthState.findOneAndDelete({ nonce: payload.nonce });
    return consumed ? payload : null;
};

const invalidStateResponse = (res) =>
    res.status(400).send('<h1>Invalid or expired connection link</h1><p>Please start the connection again from the app — links are single-use and expire after 10 minutes.</p>');

// Get current user profile
router.get('/me', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select('-password');
        res.json(user);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Login route
router.post('/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const user = await User.findOne({ email });
        if (!user || !(await user.comparePassword(password))) {
            return res.status(401).json({ message: 'Invalid email or password' });
        }

        const token = jwt.sign(
            { id: user._id, email: user.email, role: user.role },
            process.env.JWT_SECRET,
            { expiresIn: '24h' }
        );

        res.json({
            token,
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                role: user.role,
                googleTokens: user.googleTokens
            }
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
});

const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
);

// Issue a Google consent URL for the logged-in user (guides link their own calendar).
// The client navigates to the returned URL directly — there is no open redirect endpoint.
router.post('/google/connect-url', auth, async (req, res) => {
    try {
        const state = await mintOAuthState('google-cal', req.user._id.toString());
        const url = oauth2Client.generateAuthUrl({
            access_type: 'offline',
            scope: ['https://www.googleapis.com/auth/calendar.events'],
            prompt: 'consent',
            state
        });
        res.json({ url });
    } catch (err) {
        console.error('Error creating Google connect URL:', err);
        res.status(500).json({ message: 'Could not start Google connection' });
    }
});

// Auth callback
router.get('/google/callback', async (req, res) => {
    const { code, state } = req.query;
    const payload = await consumeOAuthState(state, 'google-cal');
    if (!payload) return invalidStateResponse(res);
    try {
        const { tokens } = await oauth2Client.getToken(code);

        const user = await User.findById(payload.userId);
        if (!user) return res.status(404).send('User not found to save tokens.');

        user.googleTokens = tokens;
        await user.save();

        // Trigger catch-up sync for all existing assigned tours
        const calendarService = require('../services/calendar.service');
        await calendarService.syncAllUserTours(payload.userId);

        res.send(`<h1>Authentication successful for ${user.name}!</h1><p>Your calendar is being synchronized. You can close this tab.</p>`);
    } catch (err) {
        console.error('Error during Google Auth:', err);
        res.status(500).send('Authentication failed.');
    }
});

// ---------- Microsoft mail connection (delegated OAuth) ----------

// Issue a Microsoft consent URL — coordinator-only, since the mailbox is shared
// infrastructure. The client navigates to the returned URL directly.
router.post('/microsoft/connect-url', auth, isCoordinator, async (req, res) => {
    try {
        const mailService = require('../services/mail.service');
        const state = await mintOAuthState('ms-mail', req.user._id.toString());
        res.json({ url: mailService.getAuthUrl(state) });
    } catch (err) {
        console.error('Error creating Microsoft connect URL:', err);
        res.status(500).json({ message: 'Could not start mailbox connection' });
    }
});

router.get('/microsoft/callback', async (req, res) => {
    const { code, state, error, error_description } = req.query;
    if (error) {
        return res.status(400).send(`<h1>Microsoft auth denied</h1><p>${error_description || error}</p>`);
    }
    const payload = await consumeOAuthState(state, 'ms-mail');
    if (!payload) return invalidStateResponse(res);
    try {
        const mailService = require('../services/mail.service');
        const account = await mailService.connectFromCode(code, payload.userId);
        const base = process.env.FRONTEND_URL || '';
        res.redirect(`${base}/settings?mailConnected=${encodeURIComponent(account.email)}`);
    } catch (err) {
        console.error('Error during Microsoft auth:', err);
        res.status(500).send('Microsoft authentication failed.');
    }
});

// Disconnect Google Calendar
router.post('/disconnect', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        if (user) {
            user.googleTokens = undefined;
            await user.save();
            return res.json({ message: 'Calendar disconnected' });
        }
        res.status(404).json({ message: 'User not found' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
