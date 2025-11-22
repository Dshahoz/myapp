require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const path = require('path');

const app = express();
app.use(cors());
// Allow larger JSON bodies so logo (base64) can be uploaded
app.use(express.json({ limit: '10mb' }));

// Serve static frontend files from the project root (one level above lesson-backend)
const publicRoot = path.join(__dirname, '..');
app.use(express.static(publicRoot));

// Root route: serve index.html so http://localhost:4001/ works
app.get('/', (_req, res) => {
  res.sendFile(path.join(publicRoot, 'index.html'));
});

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'lesson_manager',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

async function query(sql, params) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  try {
    const rows = await query(
      'SELECT id, username, role FROM users WHERE username = ? AND password = ?',
      [username, password]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const user = rows[0];
    return res.json({ user });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Replace the list of classes assigned to a given username
app.put('/api/user-classes', async (req, res) => {
  const { username, classes } = req.body || {};
  const uname = (username || '').toString();
  const classIds = Array.isArray(classes)
    ? classes.map((c) => parseInt(c, 10)).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  if (!uname) {
    return res.status(400).json({ error: 'username is required' });
  }

  try {
    const rows = await query('SELECT id FROM users WHERE username = ? LIMIT 1', [uname]);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ error: 'user not found' });
    }
    const userId = rows[0].id;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM user_classes WHERE user_id = ?', [userId]);
      if (classIds.length > 0) {
        const values = classIds.map((cid) => [userId, cid]);
        await conn.query('INSERT INTO user_classes (user_id, class_id) VALUES ?', [values]);
      }
      await conn.commit();
    } catch (innerErr) {
      await conn.rollback();
      throw innerErr;
    } finally {
      conn.release();
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Update user-classes error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Replace the list of subjects assigned to a given username
// Expects body: { username: string, subjects: string[] } where subjects are subject NAMES
// Uses tables: users(id, username), subjects(id, name), user_subjects(user_id, subject_id)
app.put('/api/user-subjects', async (req, res) => {
  const { username, subjects } = req.body || {};
  const uname = (username || '').toString();
  const subjNames = Array.isArray(subjects)
    ? subjects.map((s) => (s || '').toString()).filter((s) => s.length > 0)
    : [];

  if (!uname) {
    return res.status(400).json({ error: 'username is required' });
  }

  try {
    // Find user id
    const usersRows = await query('SELECT id FROM users WHERE username = ? LIMIT 1', [uname]);
    if (!usersRows || usersRows.length === 0) {
      return res.status(404).json({ error: 'user not found' });
    }
    const userId = usersRows[0].id;

    // If no subjects provided, just clear assignments
    if (subjNames.length === 0) {
      await query('DELETE FROM user_subjects WHERE user_id = ?', [userId]);
      return res.json({ success: true });
    }

    // Fetch subject IDs for the provided names
    const placeholders = subjNames.map(() => '?').join(',');
    const subjRows = await query(
      `SELECT id, name FROM subjects WHERE name IN (${placeholders})`,
      subjNames
    );
    const nameToId = new Map(subjRows.map((r) => [r.name, r.id]));
    const subjectIds = subjNames
      .map((n) => nameToId.get(n))
      .filter((id) => Number.isInteger(id));

    try {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM user_subjects WHERE user_id = ?', [userId]);
        for (const sid of subjectIds) {
          await conn.query(
            'INSERT INTO user_subjects (user_id, subject_id) VALUES (?, ?)',
            [userId, sid]
          );
        }
        await conn.commit();
      } catch (innerErr) {
        await conn.rollback();
        throw innerErr;
      } finally {
        conn.release();
      }
    } catch (txErr) {
      throw txErr;
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Update user-subjects error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Global forbidden words list (shared filter across all users)
app.get('/api/forbidden-words', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1',
      ['forbiddenWords']
    );
    let words = [];
    if (rows && rows.length > 0 && rows[0].value) {
      try {
        const parsed = JSON.parse(rows[0].value);
        if (Array.isArray(parsed)) {
          words = parsed.map((w) => (w || '').toString()).filter(Boolean);
        }
      } catch (e) {
        console.error('Parse forbiddenWords setting error:', e);
      }
    }
    return res.json({ words });
  } catch (err) {
    console.error('Get forbidden-words error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/forbidden-words', async (req, res) => {
  try {
    const { words } = req.body || {};
    const safeArr = Array.isArray(words)
      ? words.map((w) => (w || '').toString()).filter(Boolean)
      : [];
    const payload = JSON.stringify(safeArr);

    await pool.query(
      'INSERT INTO app_settings(`key`, `value`) VALUES(?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      ['forbiddenWords', payload]
    );

    return res.json({ success: true });
  } catch (err) {
    console.error('Set forbidden-words error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Simple client info endpoint to expose IP address for logging/exports
app.get('/api/client-info', (req, res) => {
  try {
    const xff = (req.headers['x-forwarded-for'] || '').toString();
    const ipFromHeader = xff.split(',')[0].trim();
    const ip = ipFromHeader || req.ip || req.connection?.remoteAddress || '';
    return res.json({ ip });
  } catch (err) {
    console.error('Client-info error:', err);
    return res.json({ ip: '' });
  }
});

// Get list of class IDs assigned to a given username
app.get('/api/user-classes', async (req, res) => {
  const username = (req.query.username || '').toString();
  if (!username) {
    return res.status(400).json({ error: 'username is required' });
  }

  try {
    const rows = await query(
      'SELECT uc.class_id FROM user_classes uc JOIN users u ON u.id = uc.user_id WHERE u.username = ? ORDER BY uc.class_id ASC',
      [username]
    );
    const classes = rows.map((r) => r.class_id);
    return res.json({ classes });
  } catch (err) {
    console.error('Get user-classes error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Get list of subject NAMES assigned to a given username
// Uses user_subjects(user_id, subject_id) + subjects(id,name)
app.get('/api/user-subjects', async (req, res) => {
  const username = (req.query.username || '').toString();
  if (!username) {
    return res.status(400).json({ error: 'username is required' });
  }

  try {
    const rows = await query(
      'SELECT s.name AS subject_name ' +
      'FROM user_subjects us ' +
      'JOIN users u ON u.id = us.user_id ' +
      'JOIN subjects s ON s.id = us.subject_id ' +
      'WHERE u.username = ? ORDER BY s.name ASC',
      [username]
    );
    const subjects = rows.map((r) => r.subject_name);
    return res.json({ subjects });
  } catch (err) {
    console.error('Get user-subjects error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Simple app setting: online drawer mode (onlineOnly | allUsers)
app.get('/api/online-mode', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1',
      ['onlineDrawerMode']
    );
    const mode = rows && rows.length > 0 ? rows[0].value : 'onlineOnly';
    return res.json({ mode });
  } catch (err) {
    console.error('Get online mode error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/online-mode', async (req, res) => {
  const { mode } = req.body || {};
  const allowed = ['onlineOnly', 'allUsers'];
  if (!allowed.includes(mode)) {
    return res.status(400).json({ error: 'invalid mode' });
  }

  try {
    await pool.query(
      'INSERT INTO app_settings(`key`, `value`) VALUES(?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      ['onlineDrawerMode', mode]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('Set online mode error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Global session policy: remember | require
app.get('/api/session-policy', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1',
      ['sessionPolicy']
    );
    const policy = rows && rows.length > 0 ? rows[0].value : 'remember';
    return res.json({ policy });
  } catch (err) {
    console.error('Get session-policy error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/session-policy', async (req, res) => {
  const { policy } = req.body || {};
  const allowed = ['remember', 'require'];
  if (!allowed.includes(policy)) {
    return res.status(400).json({ error: 'invalid policy' });
  }

  try {
    await pool.query(
      'INSERT INTO app_settings(`key`, `value`) VALUES(?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      ['sessionPolicy', policy]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('Set session-policy error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Global registration toggle: whether self-registration is enabled
app.get('/api/registration-enabled', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1',
      ['registrationEnabled']
    );
    const enabled = rows && rows.length > 0 ? rows[0].value === '1' : false;
    return res.json({ enabled });
  } catch (err) {
    console.error('Get registration-enabled error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/registration-enabled', async (req, res) => {
  const { enabled } = req.body || {};
  const value = enabled ? '1' : '0';

  try {
    await pool.query(
      'INSERT INTO app_settings(`key`, `value`) VALUES(?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      ['registrationEnabled', value]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('Set registration-enabled error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Simple registration endpoint for creating new users
// NOTE: this stores passwords as plain text, matching the existing login logic.
// In a real production app you should hash passwords.
// Optionally accepts an array of class IDs in `classes` to assign the user to classes.
app.post('/api/register', async (req, res) => {
  const { username, password, role, classes, subjects } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  const safeRole = role || 'student';

  try {
    // Check if username already exists
    const existing = await query(
      'SELECT id FROM users WHERE username = ?',
      [username]
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    const [result] = await pool.query(
      'INSERT INTO users (username, password, role) VALUES (?, ?, ?)',
      [username, password, safeRole]
    );

    const userId = result.insertId;

    // If classes were provided, persist user->class mappings
    const classIds = Array.isArray(classes)
      ? classes
          .map((c) => parseInt(c, 10))
          .filter((n) => Number.isInteger(n) && n > 0)
      : [];

    if (classIds.length > 0) {
      // Bulk insert (ignore duplicates via unique key on table if defined)
      const values = classIds.map((cid) => [userId, cid]);
      await pool.query(
        'INSERT INTO user_classes (user_id, class_id) VALUES ? ON DUPLICATE KEY UPDATE class_id = class_id',
        [values]
      );
    }

    // If subjects (by name) were provided, persist user->subject mappings
    const subjNames = Array.isArray(subjects)
      ? subjects.map((s) => (s || '').toString()).filter((s) => s.length > 0)
      : [];

    if (subjNames.length > 0) {
      // Map subject names to ids
      const placeholders = subjNames.map(() => '?').join(',');
      const subjRows = await query(
        `SELECT id, name FROM subjects WHERE name IN (${placeholders})`,
        subjNames
      );
      const nameToId = new Map(subjRows.map((r) => [r.name, r.id]));
      const subjectIds = subjNames
        .map((n) => nameToId.get(n))
        .filter((id) => Number.isInteger(id));

      if (subjectIds.length > 0) {
        const values = subjectIds.map((sid) => [userId, sid]);
        await pool.query(
          'INSERT INTO user_subjects (user_id, subject_id) VALUES ? ON DUPLICATE KEY UPDATE subject_id = subject_id',
          [values]
        );
      }
    }

    return res.status(201).json({
      user: {
        id: result.insertId,
        username,
        role: safeRole
      }
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// List all users (for admin user list)
app.get('/api/users', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT username, role FROM users ORDER BY username ASC',
      []
    );
    return res.json(rows);
  } catch (err) {
    console.error('Get users error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Update a user's role and/or password
app.put('/api/users/:username', async (req, res) => {
  const username = (req.params.username || '').toString();
  const { password, role } = req.body || {};

  if (!username) {
    return res.status(400).json({ error: 'username is required' });
  }

  if (!role && !password) {
    return res.status(400).json({ error: 'nothing to update' });
  }

  const allowedRoles = ['admin', 'student', 'superadmin'];
  if (role && !allowedRoles.includes(role)) {
    return res.status(400).json({ error: 'invalid role' });
  }

  try {
    // Build dynamic update statement
    const fields = [];
    const params = [];

    if (password) {
      fields.push('password = ?');
      params.push(password);
    }

    if (role) {
      fields.push('role = ?');
      params.push(role);
    }

    params.push(username);

    const sql = `UPDATE users SET ${fields.join(', ')} WHERE username = ?`;
    await pool.query(sql, params);

    return res.json({ success: true });
  } catch (err) {
    console.error('Update user error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Delete a user and related mappings
app.delete('/api/users/:username', async (req, res) => {
  const username = (req.params.username || '').toString();
  if (!username) {
    return res.status(400).json({ error: 'username is required' });
  }

  let conn;
  try {
    // Find user id
    const rows = await query('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ error: 'user not found' });
    }
    const userId = rows[0].id;

    conn = await pool.getConnection();
    await conn.beginTransaction();

    // Remove class and subject mappings first, then the user
    await conn.query('DELETE FROM user_subjects WHERE user_id = ?', [userId]);
    await conn.query('DELETE FROM user_classes WHERE user_id = ?', [userId]);
    await conn.query('DELETE FROM users WHERE id = ?', [userId]);

    await conn.commit();
    return res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error('Delete user error:', err);
    return res.status(500).json({ error: 'Server error' });
  } finally {
    if (conn) conn.release();
  }
});

// Layout settings (header/footer/logo)
app.get('/api/layout', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT id, header_left, header_right, CAST(header_logo AS CHAR) AS header_logo, footer_global_note, footer_use_global, announcement_text FROM layout_settings WHERE id = 1',
      []
    );

    if (!rows || rows.length === 0) {
      // ensure a default row exists
      await pool.query(
        'INSERT INTO layout_settings (id, header_left, header_right, header_logo, footer_global_note, footer_use_global, announcement_text) VALUES (1, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id',
        ['', '', null, '', 0, '']
      );
      return res.json({
        headerLeft: '',
        headerRight: '',
        headerLogo: null,
        footerGlobalNote: '',
        footerUseGlobal: false,
        announcementText: ''
      });
    }

    const row = rows[0];
    return res.json({
      headerLeft: row.header_left || '',
      headerRight: row.header_right || '',
      headerLogo: row.header_logo || null,
      footerGlobalNote: row.footer_global_note || '',
      footerUseGlobal: !!row.footer_use_global,
      announcementText: row.announcement_text || ''
    });
  } catch (err) {
    console.error('Get layout error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/layout', async (req, res) => {
  const {
    headerLeft,
    headerRight,
    headerLogo,
    footerGlobalNote,
    footerUseGlobal,
    announcementText
  } = req.body || {};

  const useGlobal = footerUseGlobal ? 1 : 0;

  try {
    await pool.query(
      'INSERT INTO layout_settings (id, header_left, header_right, header_logo, footer_global_note, footer_use_global, announcement_text) VALUES (1, ?, ?, ?, ?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE header_left = VALUES(header_left), header_right = VALUES(header_right), header_logo = VALUES(header_logo), footer_global_note = VALUES(footer_global_note), footer_use_global = VALUES(footer_use_global), announcement_text = VALUES(announcement_text)',
      [
        headerLeft || '',
        headerRight || '',
        headerLogo || null,
        footerGlobalNote || '',
        useGlobal,
        announcementText || ''
      ]
    );

    return res.json({ success: true });
  } catch (err) {
    console.error('Update layout error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// === Announcement read tracking (per user, per message) ===
// Check if a user has already seen a particular announcement hash
app.get('/api/announcement-read', async (req, res) => {
  const userId = parseInt(req.query.userId, 10);
  const hash = (req.query.hash || '').toString();
  if (!userId || !hash) {
    return res.status(400).json({ error: 'userId and hash are required' });
  }

  try {
    const rows = await query(
      'SELECT 1 FROM announcement_reads WHERE user_id = ? AND announcement_hash = ? LIMIT 1',
      [userId, hash]
    );
    const seen = rows && rows.length > 0;
    return res.json({ seen });
  } catch (err) {
    console.error('Get announcement-read error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Mark that a user has seen a particular announcement hash
app.post('/api/announcement-read', async (req, res) => {
  const { userId, hash } = req.body || {};
  const idNum = parseInt(userId, 10);
  const safeHash = (hash || '').toString();
  if (!idNum || !safeHash) {
    return res.status(400).json({ error: 'userId and hash are required' });
  }

  try {
    await pool.query(
      'INSERT IGNORE INTO announcement_reads (user_id, announcement_hash) VALUES (?, ?)',
      [idNum, safeHash]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('Set announcement-read error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/classes', async (_req, res) => {
  try {
    const classes = await query(
      'SELECT id, name FROM classes ORDER BY id ASC',
      []
    );
    res.json(classes);
  } catch (err) {
    console.error('Get classes error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/classes', async (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const [result] = await pool.query(
      'INSERT INTO classes (name) VALUES (?)',
      [name]
    );
    res.status(201).json({ id: result.insertId, name });
  } catch (err) {
    console.error('Add class error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Replace classes table with provided ordered list of class names.
// This is used to keep the database view in sync with the app's local class list.
app.put('/api/classes-sync', async (req, res) => {
  const names = (req.body && Array.isArray(req.body.names)) ? req.body.names : [];

  try {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Temporarily disable foreign key checks so we can rebuild classes table
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      await conn.query('TRUNCATE TABLE classes');

      for (let i = 0; i < names.length; i++) {
        const name = names[i] || '';
        const id = i + 1; // keep ids aligned with app's 1-based class index
        await conn.query('INSERT INTO classes (id, name) VALUES (?, ?)', [id, name]);
      }
      await conn.commit();
      // Re-enable foreign key checks
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    } catch (innerErr) {
      await conn.rollback();
      throw innerErr;
    } finally {
      conn.release();
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Classes sync error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Per-class lesson counts for Summary tab
app.get('/api/classes-summary', async (_req, res) => {
  try {
    const rows = await query(
      'SELECT c.id AS class_id, c.name AS class_name, COUNT(l.id) AS rows_count ' +
        'FROM classes c ' +
        'LEFT JOIN lessons l ON l.class_id = c.id ' +
        'GROUP BY c.id, c.name ' +
        'ORDER BY c.id ASC',
      []
    );

    return res.json(rows);
  } catch (err) {
    console.error('Classes summary error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Danger: clear all data (all lessons and classes)
app.post('/api/reset-all', async (_req, res) => {
  try {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      // Only clear lesson rows; keep classes so existing structure remains
      await conn.query('TRUNCATE TABLE lessons');
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.commit();
    } catch (innerErr) {
      await conn.rollback();
      throw innerErr;
    } finally {
      conn.release();
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Reset all data error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/lessons', async (req, res) => {
  const classId = parseInt(req.query.classId, 10);
  if (!classId) return res.status(400).json({ error: 'classId is required' });

  try {
    const lessons = await query(
      'SELECT id, class_id, row_number, subject, studied, homework, owner, created_at FROM lessons WHERE class_id = ? ORDER BY row_number ASC',
      [classId]
    );
    res.json(lessons);
  } catch (err) {
    console.error('Get lessons error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/lessons', async (req, res) => {
  const { classId, subject, studied, homework, owner } = req.body || {};
  const classIdNum = parseInt(classId, 10);
  if (!classIdNum) return res.status(400).json({ error: 'classId is required' });

  try {
    const rows = await query(
      'SELECT COALESCE(MAX(row_number), 0) AS maxRow FROM lessons WHERE class_id = ?',
      [classIdNum]
    );
    const nextRow = rows[0].maxRow + 1;

    const [result] = await pool.query(
      'INSERT INTO lessons (class_id, row_number, subject, studied, homework, owner) VALUES (?, ?, ?, ?, ?, ?)',
      [classIdNum, nextRow, subject || '', studied || '', homework || '', owner || null]
    );

    res.status(201).json({
      id: result.insertId,
      class_id: classIdNum,
      row_number: nextRow,
      subject: subject || '',
      studied: studied || '',
      homework: homework || '',
      owner: owner || null
    });
  } catch (err) {
    console.error('Add lesson error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/lessons/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { subject, studied, homework } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  try {
    await pool.query(
      'UPDATE lessons SET subject = ?, studied = ?, homework = ? WHERE id = ?',
      [subject || '', studied || '', homework || '', id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Update lesson error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/lessons/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  try {
    await pool.query('DELETE FROM lessons WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete lesson error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ===== SUBJECTS =====

// Get all subjects
app.get('/api/subjects', async (_req, res) => {
  try {
    const subjects = await query(
      'SELECT id, name FROM subjects ORDER BY name ASC',
      []
    );
    res.json(subjects);
  } catch (err) {
    console.error('Get subjects error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Add a new subject
app.post('/api/subjects', async (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  const trimmed = name.trim();

  try {
    const existing = await query(
      'SELECT id FROM subjects WHERE LOWER(name) = LOWER(?)',
      [trimmed]
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Already exists' });
    }

    const [result] = await pool.query(
      'INSERT INTO subjects (name) VALUES (?)',
      [trimmed]
    );

    res.status(201).json({ id: result.insertId, name: trimmed });
  } catch (err) {
    console.error('Add subject error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Delete ALL subjects
app.delete('/api/subjects', async (_req, res) => {
  try {
    await pool.query('TRUNCATE TABLE subjects');
    res.json({ success: true });
  } catch (err) {
    console.error('Clear subjects error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

const port = 4001;
const host = '0.0.0.0';
app.listen(port, host, () => {
  console.log(`Lesson backend running on http://${host}:${port}`);
});
