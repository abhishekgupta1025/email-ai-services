require('dotenv').config();

const express = require('express');
const { google } = require('googleapis');
const mysql = require('mysql2/promise');
const { GoogleGenAI } = require('@google/genai');

const ai = new GoogleGenAI({});

// ─── Startup Guards ───────────────────────────────────────────────────────────

// fetch() is only available natively in Node 18+
const [nodeMajor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 18) {
  console.error(`[FATAL] Node.js 18+ required for native fetch. You are running v${process.versions.node}`);
  process.exit(1);
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PORT               = process.env.PORT               || 3000;
const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8001';

const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
];

const UPSERT_QUERY = `
  INSERT INTO user_activity (userid, provider, email, access_token, refresh_token, scope, expiry_date, dateTime)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON DUPLICATE KEY UPDATE
    provider      = VALUES(provider),
    access_token  = VALUES(access_token),
    refresh_token = COALESCE(VALUES(refresh_token), refresh_token),
    scope         = VALUES(scope),
    expiry_date   = VALUES(expiry_date),
    dateTime      = VALUES(dateTime)
`;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Creates a fresh OAuth2 client per-request to avoid token state being shared
 * across concurrent requests on the single module-level client instance.
 */
function createOAuthClient(credentials = null) {
  const client = new google.auth.OAuth2(
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET,
    process.env.REDIRECT_URI
  );
  if (credentials) client.setCredentials(credentials);
  return client;
}

// ─── MariaDB Connection Pool ──────────────────────────────────────────────────

const pool = mysql.createPool({
  host:             process.env.DB_HOST,
  user:             process.env.DB_USER,
  password:         process.env.DB_PASSWORD,
  database:         process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit:  10,
  queueLimit:       0,
});

// ─── Express App ──────────────────────────────────────────────────────────────

const app = express();
app.use(express.static('public'));

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * Initiates the Google OAuth2 flow. Redirects to Google's consent screen
 * requesting offline access so we receive a refresh token.
 */
app.get('/auth', (_req, res) => {
  const client  = createOAuthClient();
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    scope:       GMAIL_SCOPES,
    prompt:      'consent',
  });
  res.redirect(authUrl);
});

/**
 * OAuth2 callback. Exchanges the one-time auth code for tokens, fetches the
 * user profile, persists everything to the database, then redirects to the
 * dashboard.
 */
app.get('/oauth2callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ error: 'Authorization code is missing.' });

  try {
    const client = createOAuthClient();
    const { tokens } = await client.getToken(code);
    client.setCredentials(tokens);

    const userInfoApi = google.oauth2({ auth: client, version: 'v2' });
    const { data: profile } = await userInfoApi.userinfo.get();

    // tokens.expiry_date is a unix timestamp ms; it can be undefined for
    // implicit-flow tokens — guard to avoid inserting an Invalid Date.
    const expiryDate = tokens.expiry_date ? new Date(tokens.expiry_date) : null;

    const record = [
      profile.id,
      'google',
      profile.email,
      tokens.access_token,
      tokens.refresh_token ?? null,
      tokens.scope        ?? null,
      expiryDate,
      new Date(),
    ];

    await pool.execute(UPSERT_QUERY, record);

    res.redirect(`/dashboard.html?userid=${profile.id}`);
  } catch (err) {
    console.error('[oauth2callback]', err.message);
    res.status(500).json({ error: 'Authentication failed. Please try again.' });
  }
});

// ─── Microsoft Auth ───────────────────────────────────────────────────────────

const MS_SCOPES = 'User.Read Mail.Read offline_access';

app.get('/auth/microsoft', (req, res) => {
  const authUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${process.env.MS_CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent(process.env.MS_REDIRECT_URI)}&scope=${encodeURIComponent(MS_SCOPES)}`;
  res.redirect(authUrl);
});

app.get('/oauth2callback/microsoft', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ error: 'Authorization code is missing.' });

  try {
    const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.MS_CLIENT_ID,
        client_secret: process.env.MS_CLIENT_SECRET,
        scope: MS_SCOPES,
        code,
        redirect_uri: process.env.MS_REDIRECT_URI,
        grant_type: 'authorization_code'
      })
    });
    
    if (!tokenRes.ok) throw new Error(await tokenRes.text());
    const tokens = await tokenRes.json();

    const profileRes = await fetch('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    if (!profileRes.ok) throw new Error(await profileRes.text());
    const profile = await profileRes.json();

    const expiryDate = new Date(Date.now() + (tokens.expires_in * 1000));

    const record = [
      profile.id,
      'microsoft',
      profile.userPrincipalName || profile.mail,
      tokens.access_token,
      tokens.refresh_token ?? null,
      tokens.scope ?? null,
      expiryDate,
      new Date(),
    ];

    await pool.execute(UPSERT_QUERY, record);

    res.redirect(`/dashboard.html?userid=${profile.id}`);
  } catch (err) {
    console.error('[oauth2callback/microsoft]', err.message);
    res.status(500).json({ error: 'Microsoft authentication failed.' });
  }
});

/**
 * Fetches the user's latest N raw emails from Gmail and pipes each through the
 * Python token-reduction microservice. Returns aggregated results.
 *
 * Query params:
 *   userid {string} – The Google user ID stored in the database.
 *   count  {number} – Number of emails to fetch (1-50, default 1).
 */
app.get('/api/emails/fetch', async (req, res) => {
  const { userid, count: countParam, stage1, stage2, stage3, stage4, compression_rate, similarity_threshold } = req.query;
  if (!userid) return res.status(400).json({ error: 'Query param "userid" is required.' });

  const count = Math.max(1, Math.min(50, parseInt(countParam) || 1));

  try {
    // 1. Load stored credentials from the database
    const [rows] = await pool.execute(
      'SELECT provider, access_token, refresh_token FROM user_activity WHERE userid = ?',
      [userid]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'User not found. Please authenticate first.' });
    }

    let { provider, access_token, refresh_token } = rows[0];
    
    // In a production app, you would refresh tokens if they are expired here.
    
    let rawMessages = [];
    
    if (provider === 'microsoft') {
        const msgsRes = await fetch(`https://graph.microsoft.com/v1.0/me/messages?$top=${count}&$select=id`, {
            headers: { Authorization: `Bearer ${access_token}` }
        });
        if (!msgsRes.ok) throw new Error('Failed to fetch Microsoft messages: ' + await msgsRes.text());
        const msgsData = await msgsRes.json();
        
        for (const msg of msgsData.value) {
            const mimeRes = await fetch(`https://graph.microsoft.com/v1.0/me/messages/${msg.id}/$value`, {
                headers: { Authorization: `Bearer ${access_token}` }
            });
            if (!mimeRes.ok) continue;
            const mimeText = await mimeRes.text();
            // Convert to base64url equivalent for Python API
            const base64Mime = Buffer.from(mimeText, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            rawMessages.push({ id: msg.id, raw: base64Mime });
        }
    } else {
        const client = createOAuthClient({ access_token, refresh_token });
        const gmail  = google.gmail({ version: 'v1', auth: client });

        // 2. Fetch IDs of the most recent N messages
        const listRes  = await gmail.users.messages.list({ userId: 'me', maxResults: count });
        const messages = listRes.data.messages;

        if (!messages || messages.length === 0) {
          return res.json({ message: 'No messages found in inbox.' });
        }
        
        for (const msg of messages) {
            const { data: rawMessage } = await gmail.users.messages.get({
                userId: 'me',
                id:     msg.id,
                format: 'raw',
            });
            rawMessages.push({ id: msg.id, raw: rawMessage.raw });
        }
    }

    if (!rawMessages || rawMessages.length === 0) {
      return res.json({ message: 'No messages found or fetched successfully.' });
    }

    // Parse stage configurations (default to true if not provided)
    const isStageEnabled = (param) => param === undefined || param === 'true';
    const stageConfig = {
      stage1: isStageEnabled(stage1),
      stage2: isStageEnabled(stage2),
      stage3: isStageEnabled(stage3),
      stage4: isStageEnabled(stage4),
    };
    if (compression_rate !== undefined) stageConfig.compression_rate = parseFloat(compression_rate);
    if (similarity_threshold !== undefined) stageConfig.similarity_threshold = parseFloat(similarity_threshold);

    // 3. Process each email through the pipeline
    const allChunks   = [];
    let totalOriginal   = 0;
    let totalProcessed  = 0;
    let totalChunkCount = 0;
    const emailResults  = [];

    for (let i = 0; i < rawMessages.length; i++) {
      const payload = { raw_email_base64: rawMessages[i].raw, ...stageConfig };

      const serviceRes = await fetch(`${PYTHON_SERVICE_URL}/process_email`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(payload),
      });

      if (!serviceRes.ok) {
        const detail = await serviceRes.text();
        console.error(`[Pipeline] Email ${i + 1}/${messages.length} failed: ${detail}`);
        continue; // Skip failed emails, don't abort the whole batch
      }

      const result = await serviceRes.json();

      totalOriginal  += result.stats.original_chars;
      totalProcessed += result.stats.processed_chars;
      totalChunkCount += result.stats.num_chunks;
      allChunks.push(...result.chunks);

      const emailLink = provider === 'microsoft' 
          ? `https://outlook.live.com/mail/0/deeplink/read/${rawMessages[i].id}`
          : `https://mail.google.com/mail/u/0/#inbox/${rawMessages[i].id}`;
      const subject = result.metadata?.subject || "No Subject";
      const sender = result.metadata?.sender || "Unknown Sender";
      
      let summary = "";
      if (result.chunks && result.chunks.length > 0) {
        try {
          const prompt = `You are an expert email summarizer. Summarize the following email chunks concisely.
Email Subject: ${subject}
Sender: ${sender}
Link: ${emailLink}

Content Chunks:
${result.chunks.join("\n\n")}

Provide a concise summary of the core message.`;

          const response = await ai.models.generateContent({
            model: 'gemma-4-26B-A4B-it',
            contents: prompt,
            config: {
                responseMimeType: 'application/json',
                responseSchema: {
                    type: 'OBJECT',
                    properties: {
                        summary: { type: 'STRING', description: 'A concise summary of the email.' }
                    },
                    required: ['summary']
                }
            }
          });
          
          if (response.text) {
              const parsed = JSON.parse(response.text);
              summary = parsed.summary;
          }
        } catch (e) {
          console.error(`[Gemini] Summarization failed for ${rawMessages[i].id}:`, e.message);
          summary = "Summarization failed or unavailable. Please check your API key.";
        }
      } else {
          summary = "No meaningful content remained after token reduction.";
      }

      emailResults.push({
        messageId: rawMessages[i].id,
        link: emailLink,
        subject: subject,
        sender: sender,
        summary: summary,
        stats:     result.stats,
        chunks:    result.chunks,
      });
    }

    // 4. Aggregate stats
    const reductionPct = totalOriginal > 0
      ? Math.round(Math.max(0, (1 - totalProcessed / totalOriginal) * 100) * 10) / 10
      : 0;

    res.json({
      emails_processed: emailResults.length,
      emails_requested: rawMessages.length,
      pipeline_results: {
        status: 'success',
        stats: {
          original_chars:  totalOriginal,
          processed_chars: totalProcessed,
          num_chunks:      totalChunkCount,
          reduction_pct:   reductionPct,
        },
        chunks: allChunks,
      },
      per_email: emailResults,
    });
  } catch (err) {
    console.error('[/api/emails/fetch]', err.message);
    res.status(500).json({ error: 'Failed to fetch or process emails.' });
  }
});


// ─── Database Initialisation ──────────────────────────────────────────────────

async function initDb() {
  try {
    // Create the database if it doesn't exist first, using a bare connection
    // (the pool already targets a specific database which may not exist yet).
    const conn = await mysql.createConnection({
      host:     process.env.DB_HOST,
      user:     process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME}\``);
    await conn.end();

    await pool.execute(`
      CREATE TABLE IF NOT EXISTS user_activity (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        userid        VARCHAR(255) NOT NULL UNIQUE,
        provider      VARCHAR(50)  DEFAULT 'google',
        email         VARCHAR(255) NOT NULL,
        access_token  TEXT         NOT NULL,
        refresh_token TEXT,
        scope         TEXT,
        expiry_date   DATETIME,
        dateTime      DATETIME     NOT NULL
      )
    `);

    console.log('[DB] Initialized successfully.');
  } catch (err) {
    console.error('[DB] Initialization failed:', err.message);
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, async () => {
  console.log(`Server running → http://localhost:${PORT}`);
  await initDb();
});
