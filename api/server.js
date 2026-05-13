const express = require('express');
const session = require('express-session');
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const GitHubStrategy = require('passport-github2').Strategy;
const FacebookStrategy = require('passport-facebook').Strategy;
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Pool } = require('pg');
const quickUploadRouter = require('./routes/quick-upload');
const userSpaceRouter = require('./routes/user-space');

const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || '0.0.0.0';

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5433,
  database: process.env.PG_DATABASE || 'blnq',
  user: process.env.PG_USER || 'jobrant',
  password: process.env.PG_PASSWORD || 'jobrant_dev_password'
});

async function query(text, params) {
  const result = await pool.query(text, params);
  return result;
}

async function initDb() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id VARCHAR(100) PRIMARY KEY,
      provider VARCHAR(50) NOT NULL,
      email TEXT,
      name TEXT,
      avatar TEXT,
      password_hash TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  // Add password_hash column if it doesn't exist (migration from before it was added)
  try {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
  } catch (e) {
    // ignore if already exists
  }
  // User files table for 1GB space
  await query(`
    CREATE TABLE IF NOT EXISTS user_files (
      id VARCHAR(100) PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      username VARCHAR(100) NOT NULL,
      filename VARCHAR(255) NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      path VARCHAR(500) NOT NULL,
      size_bytes INT NOT NULL,
      mime_type VARCHAR(100),
      is_public BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP
    )
  `);
  // Add indexes if they don't exist
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_user_files_user ON user_files(user_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_user_files_public ON user_files(is_public)`);
  } catch (e) { /* ignore */ }
  console.log('Database initialized');
}

initDb();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(passport.initialize());
app.use(passport.session());

app.use('/api', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  next();
});

app.use('/api/space', userSpaceRouter);

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try {
    const result = await query('SELECT * FROM users WHERE id = $1', [id]);
    done(null, result.rows[0] || null);
  } catch (err) {
    done(err, null);
  }
});

async function findOrCreateUser(userData) {
  const existing = await query('SELECT * FROM users WHERE id = $1', [userData.id]);
  if (existing.rows.length === 0) {
    await query(
      'INSERT INTO users (id, provider, email, name, avatar) VALUES ($1, $2, $3, $4, $5)',
      [userData.id, userData.provider, userData.email, userData.name, userData.avatar]
    );
  }
  return userData;
}

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/google/callback`
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `google_${profile.id}`,
      provider: 'google',
      email: profile.emails?.[0]?.value,
      name: profile.displayName,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
  passport.use(new GitHubStrategy({
    clientID: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/github/callback`
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `github_${profile.id}`,
      provider: 'github',
      email: profile.emails?.[0]?.value || `${profile.username}@github.local`,
      name: profile.displayName || profile.username,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

if (process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET) {
  passport.use(new FacebookStrategy({
    clientID: process.env.FACEBOOK_APP_ID,
    clientSecret: process.env.FACEBOOK_APP_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/facebook/callback`,
    profileFields: ['id', 'displayName', 'email', 'photos']
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `facebook_${profile.id}`,
      provider: 'facebook',
      email: profile.emails?.[0]?.value,
      name: profile.displayName,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

// Local email/password strategy
passport.use(new LocalStrategy({
  usernameField: 'email',
  passwordField: 'password'
}, async (email, password, done) => {
  try {
    const result = await query('SELECT * FROM users WHERE email = $1 AND provider = $2', [email, 'local']);
    if (result.rows.length === 0) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash || '');
    if (!valid) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    done(null, user);
  } catch (err) {
    done(err, false);
  }
}));

function requireAuth(req, res, next) {
  if (req.isAuthenticated()) return next();
  res.status(401).json({ error: 'Authentication required' });
}

function optionalAuth(req, res, next) {
  next();
}

app.get('/api/auth/providers', (req, res) => {
  res.json({
    local: true,
    google: !!process.env.GOOGLE_CLIENT_ID,
    github: !!process.env.GITHUB_CLIENT_ID,
    facebook: !!process.env.FACEBOOK_APP_ID
  });
});

app.get('/api/auth/google', passport.authenticate('google', { scope: ['profile', 'email'] }));
app.get('/api/auth/google/callback', passport.authenticate('google', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

app.get('/api/auth/github', passport.authenticate('github', { scope: ['user:email'] }));
app.get('/api/auth/github/callback', passport.authenticate('github', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

app.get('/api/auth/facebook', passport.authenticate('facebook', { scope: ['email'] }));
app.get('/api/auth/facebook/callback', passport.authenticate('facebook', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

// Registration endpoint
app.post('/api/auth/register', async (req, res) => {
  const { email, password, name } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  try {
    const existing = await query('SELECT * FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Email already in use' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = `local_${crypto.randomBytes(8).toString('hex')}`;
    const displayName = name || email.split('@')[0];

    await query(
      'INSERT INTO users (id, provider, email, name, password_hash) VALUES ($1, $2, $3, $4, $5)',
      [userId, 'local', email, displayName, passwordHash]
    );

    const user = { id: userId, provider: 'local', email, name: displayName };
    req.login(user, (err) => {
      if (err) return res.status(500).json({ error: 'Login after registration failed' });
      res.status(201).json(user);
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Login endpoint
app.post('/api/auth/login', (req, res, next) => {
  passport.authenticate('local', (err, user, info) => {
    if (err) {
      console.error('Login error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
    if (!user) {
      return res.status(401).json({ error: info?.message || 'Invalid email or password' });
    }
    req.login(user, (loginErr) => {
      if (loginErr) {
        console.error('Session error:', loginErr);
        return res.status(500).json({ error: 'Login failed' });
      }
      res.json(user);
    });
  })(req, res, next);
});

app.get('/api/auth/logout', (req, res) => {
  req.logout(() => res.json({ success: true }));
});

app.get('/api/user/me', requireAuth, async (req, res) => {
  try {
    const votesResult = await query('SELECT COUNT(*) FROM votes WHERE user_id = $1', [req.user.id]);
    const submissionsResult = await query('SELECT COUNT(*) FROM submissions WHERE user_id = $1', [req.user.id]);
    const editsResult = await query('SELECT COUNT(*) FROM edits WHERE user_id = $1', [req.user.id]);
    
    res.json({
      ...req.user,
      votes: parseInt(votesResult.rows[0].count),
      submissions: parseInt(submissionsResult.rows[0].count),
      editsProposed: parseInt(editsResult.rows[0].count)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/edits', requireAuth, async (req, res) => {
  const { status = 'pending', toolId } = req.query;
  
  try {
    let queryText = 'SELECT e.*, u.name as user_name, u.avatar as user_avatar FROM edits e LEFT JOIN users u ON e.user_id = u.id WHERE 1=1';
    const params = [];
    let paramCount = 0;
    
    if (status !== 'all') {
      paramCount++;
      queryText += ` AND e.status = $${paramCount}`;
      params.push(status);
    }
    if (toolId) {
      paramCount++;
      queryText += ` AND e.tool_id = $${paramCount}`;
      params.push(toolId);
    }
    
    queryText += ' ORDER BY e.created_at DESC';
    
    const result = await query(queryText, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/edits/history/:toolId', async (req, res) => {
  const { toolId } = req.params;
  
  try {
    const result = await query(
      'SELECT h.*, u.name as user_name FROM edit_history h LEFT JOIN users u ON h.user_id = u.id WHERE h.tool_id = $1 ORDER BY h.timestamp DESC',
      [toolId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/edits', requireAuth, async (req, res) => {
  const { toolId, changes, reason } = req.body;
  
  if (!toolId || !changes) {
    return res.status(400).json({ error: 'toolId and changes are required' });
  }
  
  const allowedFields = ['name', 'url', 'tagline', 'description', 'category', 'tags', 'icon'];
  const changeKeys = Object.keys(changes);
  const validChanges = changeKeys.filter(k => allowedFields.includes(k));
  
  if (validChanges.length === 0) {
    return res.status(400).json({ error: 'No valid fields to change' });
  }
  
  try {
    const existing = await query(
      'SELECT * FROM edits WHERE tool_id = $1 AND user_id = $2 AND status = $3',
      [toolId, req.user.id, 'pending']
    );
    
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'You already have a pending edit for this tool' });
    }
    
    const editId = `edit_${crypto.randomBytes(8).toString('hex')}`;
    const edit = {
      id: editId,
      tool_id: toolId,
      user_id: req.user.id,
      user_name: req.user.name,
      changes: JSON.stringify(changes),
      previous_values: JSON.stringify({}),
      new_values: JSON.stringify(changes),
      reason: reason || '',
      status: 'pending',
      created_at: new Date().toISOString()
    };
    
    await query(
      `INSERT INTO edits (id, tool_id, user_id, user_name, changes, previous_values, new_values, reason, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [edit.id, edit.tool_id, edit.user_id, edit.user_name, edit.changes, edit.previous_values, edit.new_values, edit.reason, edit.status, edit.created_at]
    );
    
    res.status(201).json(edit);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/edits/:id/approve', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { note } = req.body;
  
  try {
    const editResult = await query('SELECT * FROM edits WHERE id = $1', [id]);
    if (editResult.rows.length === 0) {
      return res.status(404).json({ error: 'Edit not found' });
    }
    
    const edit = editResult.rows[0];
    if (edit.status !== 'pending') {
      return res.status(400).json({ error: 'Edit already processed' });
    }
    
    const historyId = `hist_${crypto.randomBytes(8).toString('hex')}`;
    await query(
      `INSERT INTO edit_history (id, tool_id, edit_id, user_id, user_name, action, changes, previous_values, new_values, approved_by, approved_by_name, note, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [historyId, edit.tool_id, edit.id, edit.user_id, edit.user_name, 'approved', edit.changes, edit.previous_values, edit.new_values, req.user.id, req.user.name, note || '', new Date().toISOString()]
    );
    
    await query(
      "UPDATE edits SET status = 'approved', reviewed_at = $1, reviewer_id = $2, reviewer_note = $3 WHERE id = $4",
      [new Date().toISOString(), req.user.id, note || '', id]
    );
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/edits/:id/reject', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { note } = req.body;
  
  try {
    const editResult = await query('SELECT * FROM edits WHERE id = $1', [id]);
    if (editResult.rows.length === 0) {
      return res.status(404).json({ error: 'Edit not found' });
    }
    
    const edit = editResult.rows[0];
    if (edit.status !== 'pending') {
      return res.status(400).json({ error: 'Edit already processed' });
    }
    
    const historyId = `hist_${crypto.randomBytes(8).toString('hex')}`;
    await query(
      `INSERT INTO edit_history (id, tool_id, edit_id, user_id, user_name, action, rejected_by, rejected_by_name, note, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [historyId, edit.tool_id, edit.id, edit.user_id, edit.user_name, 'rejected', req.user.id, req.user.name, note || '', new Date().toISOString()]
    );
    
    await query(
      "UPDATE edits SET status = 'rejected', reviewed_at = $1, reviewer_id = $2, reviewer_note = $3 WHERE id = $4",
      [new Date().toISOString(), req.user.id, note || '', id]
    );
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tools/:toolId/rollback/:historyId', requireAuth, async (req, res) => {
  const { toolId, historyId } = req.params;
  
  try {
    const historyResult = await query(
      'SELECT * FROM edit_history WHERE id = $1 AND tool_id = $2',
      [historyId, toolId]
    );
    
    if (historyResult.rows.length === 0) {
      return res.status(404).json({ error: 'History entry not found' });
    }
    
    const rollbackId = `hist_${crypto.randomBytes(8).toString('hex')}`;
    await query(
      `INSERT INTO edit_history (id, tool_id, user_id, user_name, action, rolled_back_to, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [rollbackId, toolId, req.user.id, req.user.name, 'rollback', historyId, new Date().toISOString()]
    );
    
    res.json({ success: true, rollback: { id: rollbackId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/submissions', optionalAuth, async (req, res) => {
  const { status = 'pending', sort = 'votes', category } = req.query;
  
  try {
    let queryText = 'SELECT s.*, COALESCE(v.type, NULL) as user_vote FROM submissions s LEFT JOIN votes v ON s.id = v.submission_id AND v.user_id = $1 WHERE 1=1';
    const params = [req.user?.id || null];
    let paramCount = 1;
    
    if (status !== 'all') {
      paramCount++;
      queryText += ` AND s.status = $${paramCount}`;
      params.push(status);
    }
    if (category) {
      paramCount++;
      queryText += ` AND s.category = $${paramCount}`;
      params.push(category);
    }
    
    if (sort === 'votes') {
      queryText += ' ORDER BY (s.upvotes - s.downvotes) DESC';
    } else if (sort === 'newest') {
      queryText += ' ORDER BY s.created_at DESC';
    } else if (sort === 'controversial') {
      queryText += ' ORDER BY (s.upvotes + s.downvotes) DESC';
    }
    
    const result = await query(queryText, params);
    const submissions = result.rows.map(s => ({
      ...s,
      score: s.upvotes - s.downvotes
    }));
    
    res.json(submissions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/submissions', requireAuth, async (req, res) => {
  const { name, url, tagline, category, description } = req.body;
  
  if (!name || !url || !category) {
    return res.status(400).json({ error: 'Name, URL, and category are required' });
  }
  
  try {
    new URL(url);
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }
  
  try {
    const existing = await query('SELECT * FROM submissions WHERE LOWER(url) = LOWER($1)', [url]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'This URL has already been submitted' });
    }
    
    const submissionId = `sub_${crypto.randomBytes(8).toString('hex')}`;
    await query(
      `INSERT INTO submissions (id, user_id, user_name, user_avatar, name, url, tagline, category, description, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [submissionId, req.user.id, req.user.name, req.user.avatar, name, url, tagline || '', category, description || '', 'pending', new Date().toISOString()]
    );
    
    const submission = {
      id: submissionId,
      user_id: req.user.id,
      user_name: req.user.name,
      user_avatar: req.user.avatar,
      name,
      url,
      tagline: tagline || '',
      category,
      description: description || '',
      status: 'pending',
      upvotes: 0,
      downvotes: 0,
      created_at: new Date().toISOString()
    };
    
    res.status(201).json(submission);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/submissions/:id/vote', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { type } = req.body;
  
  try {
    const subResult = await query('SELECT * FROM submissions WHERE id = $1', [id]);
    if (subResult.rows.length === 0) {
      return res.status(404).json({ error: 'Submission not found' });
    }
    
    const submission = subResult.rows[0];
    
    if (submission.user_id === req.user.id) {
      return res.status(400).json({ error: "Can't vote on your own submission" });
    }
    
    const existingVote = await query(
      'SELECT * FROM votes WHERE user_id = $1 AND submission_id = $2',
      [req.user.id, id]
    );
    
    if (type === null) {
      if (existingVote.rows.length > 0) {
        const oldVote = existingVote.rows[0];
        if (oldVote.type) {
          await query('UPDATE submissions SET upvotes = upvotes - 1 WHERE id = $1', [id]);
        } else {
          await query('UPDATE submissions SET downvotes = downvotes - 1 WHERE id = $1', [id]);
        }
        await query('DELETE FROM votes WHERE user_id = $1 AND submission_id = $2', [req.user.id, id]);
      }
    } else if (existingVote.rows.length > 0) {
      const oldVote = existingVote.rows[0];
      if (oldVote.type !== type) {
        if (type) {
          await query('UPDATE submissions SET upvotes = upvotes + 1, downvotes = downvotes - 1 WHERE id = $1', [id]);
        } else {
          await query('UPDATE submissions SET downvotes = downvotes + 1, upvotes = upvotes - 1 WHERE id = $1', [id]);
        }
        await query('UPDATE votes SET type = $1 WHERE user_id = $2 AND submission_id = $3', [type, req.user.id, id]);
      }
    } else {
      await query(
        'INSERT INTO votes (user_id, submission_id, type, created_at) VALUES ($1, $2, $3, $4)',
        [req.user.id, id, type, new Date().toISOString()]
      );
      if (type) {
        await query('UPDATE submissions SET upvotes = upvotes + 1 WHERE id = $1', [id]);
      } else {
        await query('UPDATE submissions SET downvotes = downvotes + 1 WHERE id = $1', [id]);
      }
    }
    
    const updated = await query('SELECT * FROM submissions WHERE id = $1', [id]);
    res.json({
      ...updated.rows[0],
      score: updated.rows[0].upvotes - updated.rows[0].downvotes,
      userVote: type
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/geo', async (req, res) => {
  // Try all common proxy headers to find real client IP
  const cfConnectingIp = req.headers['cf-connecting-ip'];
  const xForwardedFor = req.headers['x-forwarded-for'];
  const xRealIp = req.headers['x-real-ip'];
  const via = req.headers['via'];

  let clientIp = cfConnectingIp || xRealIp || (xForwardedFor ? xForwardedFor.split(',')[0].trim() : null);

  // Fall back to socket if no proxy header found
  if (!clientIp) {
    clientIp = req.socket?.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1';
  }

  // Skip private/local IPs - show friendly message instead
  const isPrivate = clientIp === '127.0.0.1' ||
    clientIp === '::1' ||
    clientIp === '::ffff:127.0.0.1' ||
    clientIp.startsWith('10.') ||
    clientIp.startsWith('192.168.') ||
    clientIp.startsWith('172.16.') ||
    clientIp.startsWith('172.17.') ||
    clientIp.startsWith('172.18.') ||
    clientIp.startsWith('172.19.') ||
    clientIp.startsWith('172.2') ||
    clientIp.startsWith('172.30.') ||
    clientIp.startsWith('172.31.');

  if (isPrivate) {
    // If we can't get real IP, just show approximate location based on Cloudflare/Caddy
    // For now, return a message that we couldn't determine location
    res.json({
      ip: '(unknown)',
      city: null,
      country: null,
      countryCode: null,
      message: 'Location unavailable'
    });
    return;
  }

  try {
    // Use ip-api.com (45 requests/minute free, no API key needed)
    const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,country,countryCode,city,regionName`);
    const geo = await geoResponse.json();

    if (geo.status === 'success') {
      res.json({
        ip: clientIp,
        city: geo.city,
        region: geo.regionName,
        country: geo.country,
        countryCode: geo.countryCode
      });
    } else {
      res.json({
        ip: clientIp,
        city: null,
        country: null,
        countryCode: null
      });
    }
  } catch (err) {
    res.json({
      ip: clientIp,
      city: null,
      country: null,
      countryCode: null
    });
  }
});

app.get('/api/stats', async (req, res) => {
  try {
    const pendingResult = await query("SELECT COUNT(*) FROM submissions WHERE status = 'pending'");
    const approvedResult = await query("SELECT COUNT(*) FROM submissions WHERE status = 'approved'");
    const pendingEditsResult = await query("SELECT COUNT(*) FROM edits WHERE status = 'pending'");
    const usersResult = await query('SELECT COUNT(*) FROM users');
    const votesResult = await query('SELECT COUNT(*) FROM votes');
    const submissionsResult = await query('SELECT COUNT(*) FROM submissions');
    
    res.json({
      totalSubmissions: parseInt(submissionsResult.rows[0].count),
      pendingSubmissions: parseInt(pendingResult.rows[0].count),
      approvedSubmissions: parseInt(approvedResult.rows[0].count),
      totalVotes: parseInt(votesResult.rows[0].count),
      totalUsers: parseInt(usersResult.rows[0].count),
      pendingEdits: parseInt(pendingEditsResult.rows[0].count)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Minimax AI Study endpoint
app.post('/api/minimax/study', async (req, res) => {
  const { filename, content } = req.body;

  if (!content) {
    return res.status(400).json({ error: 'No content to study' });
  }

  // Call Minimax API
  const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY;
  const MINIMAX_API_URL = 'https://api.minimax.chat/v1/text/chatcompletion_pro';

  if (!MINIMAX_API_KEY) {
    // Return mock response if no API key
    return res.json({
      analysis: `This is a mock analysis of ${filename}. In production, Minimax would analyze the content here. This is a test response for development.`
    });
  }

  try {
    const truncated = content.slice(0, 40000);
    const response = await fetch(`${MINIMAX_API_URL}?GroupId=${process.env.MINIMAX_GROUP_ID}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${MINIMAX_API_KEY}`
      },
      body: JSON.stringify({
        model: 'abab6.5s-chat',
        tokens_to_generate: 1024,
        temperature: 0.7,
        messages: [
          {
            role: 'user',
            content: `Analyze and verify the following document called "${filename}". Provide:\n1. A brief summary (2-3 sentences)\n2. Key points\n3. Any concerns or issues you notice\n\nDocument content:\n${truncated}`
          }
        ]
      })
    });

    const data = await response.json();
    const analysis = data.choices?.[0]?.text || data.choices?.[0]?.message?.content || 'Analysis unavailable';

    res.json({ analysis });
  } catch (err) {
    console.error('Minimax error:', err);
    res.status(500).json({ error: 'AI study failed' });
  }
});

app.use('/api/quick', quickUploadRouter);

app.use('/uploads', express.static(process.env.UPLOAD_DIR || '/var/www/vhosts/blnq.org/public_html/uploads'));

app.listen(PORT, HOST, () => {
  console.log(`BLNQ API running on ${HOST}:${PORT}`);
  console.log(`Using PostgreSQL database`);
});