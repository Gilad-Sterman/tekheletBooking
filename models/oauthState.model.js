const mongoose = require('mongoose');

/**
 * Single-use nonce store for OAuth state tokens.
 * The state itself is a signed JWT carrying type/userId/nonce — this collection
 * exists only to enforce single-use: the nonce is created at mint time and
 * consumed (deleted) in the callback. A replayed or never-issued nonce fails.
 * The TTL index cleans up unconsumed states after 10 minutes.
 */
const oauthStateSchema = new mongoose.Schema({
    nonce: { type: String, required: true, unique: true },
    createdAt: { type: Date, default: Date.now, expires: 600 }
});

module.exports = mongoose.model('OauthState', oauthStateSchema);
