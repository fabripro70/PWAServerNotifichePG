import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import webpush from 'web-push';
import http from "http";
import https from 'https';
import pg from 'pg';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// Config
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;   // default: 3443
const HTTP_PORT  = process.env.PORT || 3000;         // opzionale per redirect
const CERT_PATH  = process.env.CERT_PATH || path.join(__dirname, 'cert.pem');
const KEY_PATH   = process.env.KEY_PATH  || path.join(__dirname, 'key.pem');

const STATIC_DIR = process.env.STATIC_DIR || path.join(__dirname, '..', 'frontend');

const CORS_ALLOWED = (process.env.CORS_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

// Web Push (VAPID)
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:example@example.com';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('⚠️ VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY non configurate: le push notifications non funzioneranno.');
}

const app = express();

// Carica certificato SSL
let sslOptions = {};
try {
  sslOptions = {
    key: fs.readFileSync(KEY_PATH),
    cert: fs.readFileSync(CERT_PATH)
  };
  console.log("🔐 Certificato SSL caricato correttamente");
} catch (err) {
  console.error("❌ Errore nel caricare SSL key/cert:", err.message);
  process.exit(1);
}


// Postgres
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || undefined,
  host: process.env.PGHOST || undefined,
  port: process.env.PGPORT ? Number(process.env.PGPORT) : undefined,
  user: process.env.PGUSER || undefined,
  password: process.env.PGPASSWORD || undefined,
  database: process.env.PGDATABASE || undefined,
  ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined,
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      cognome TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id BIGSERIAL PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE,
      data JSONB NOT NULL,
      login TEXT,      
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

app.use(express.json());

if (CORS_ALLOWED.length) {
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (CORS_ALLOWED.includes(origin)) return cb(null, true);
      return cb(new Error('Origin not allowed by CORS'), false);
    },
    credentials: true
  }));
} else {
  app.use(cors());
}

app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// API
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, ts: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'db error' });
  }
});

app.post('/api/users', async (req, res) => {
  const { nome, cognome } = req.body || {};
  if (!nome || !cognome) return res.status(400).json({ error: 'nome e cognome sono richiesti' });

  const result = await pool.query(
    'INSERT INTO users (nome, cognome) VALUES ($1, $2) RETURNING id',
    [String(nome).trim(), String(cognome).trim()]
  );
  res.status(201).json({ id: result.rows[0].id, nome, cognome });
});

app.get('/api/users', async (req, res) => {
  const result = await pool.query('SELECT id, nome, cognome, created_at FROM users ORDER BY id DESC LIMIT 200');
  res.json(result.rows);
});

// Push
app.get('/api/push/vapid-key', (req, res) => {
  if (!VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'VAPID_PUBLIC_KEY non configurata' });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push/subscribe', async (req, res) => {
  console.log(req);
  const subscription = req.body && req.body.subscription;
  const login = req.body.payload.login;  
  if (!subscription || !subscription.endpoint) return res.status(400).json({ error: 'subscription non valida' });

  await pool.query(
    `INSERT INTO subscriptions (endpoint, data, login)
     VALUES ($1, $2, $3)
     ON CONFLICT(endpoint) DO UPDATE SET data = EXCLUDED.data, login=EXCLUDED.login`,
    [String(subscription.endpoint), subscription, login]
  );
  res.status(201).json({ ok: true });
});

app.post('/api/push/mysubscription', async (req, res) => {

  //creo il record con il login o altri parametri utili per la query.
  const record = {
    login: req.body.login
  };

  //leggo per login.
  const row =await pool.query(
    `SELECT id, endpoint, data, created_at FROM subscriptions where login=$1`,
    [record.login]
  );

  var status = "";

  if (!row) {
    status = "ko";
    res.json({status: status, res: "Nessuna subscription trovata per " + record.login});
  }
  else{
    status="ok"
    res.json({status: status, res: row});
  }
  
});

app.get('/api/push/subscriptions', async (req, res) => {
  const result = await pool.query('SELECT id, endpoint, created_at FROM subscriptions ORDER BY id DESC LIMIT 200');
  res.json(result.rows);
});


app.post('/api/push/test', async (req, res) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return res.status(503).json({ error: 'VAPID non configurato' });

  const { title = 'Notifica di prova', body = 'Questa è una notifica push dalla tua PWA.', url = '/' } = req.body || {};
  const subs = await pool.query('SELECT endpoint, data FROM subscriptions');
  let sent = 0;
  let removed = 0;

  await Promise.all(subs.rows.map(async (row) => {
    const subscription = row.data;
    const payload = JSON.stringify({ title, body, url });
    try {
      await webpush.sendNotification(subscription, payload);
      sent++;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await pool.query('DELETE FROM subscriptions WHERE endpoint = $1', [row.endpoint]);
        removed++;
      } else {
        console.error('Errore invio push:', err.statusCode, err.body);
      }
    }
  }));

  res.json({ ok: true, sent, removed });
});


//invio notifica a tutti.
app.post('/api/push/sendNotificaAll', async (req, res) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return res.status(503).json({ error: 'VAPID non configurato' });
  }

  const Titolo = "";
  const Descrizione = "";

  //Passiamo la richiesta attraverso il body. quindi titolo e descrizione non servono.
  const { title = Titolo, body = Descrizione, url = '/' } = req.body || {};

  //al momento la notifica viene inviata a tutti coloro che hanno fatto la submit.
  const subs = await pool.query('SELECT id, endpoint, data, created_at FROM subscriptions ORDER BY id DESC');

  console.log(subs)
  let sent = 0;
  let removed = 0;

  await Promise.all(subs.map(async (row) => {
    const subscription = JSON.parse(row.data);
    const payload = JSON.stringify({ title, body, url });
    try {
      await webpush.sendNotification(subscription, payload);
      sent++;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        deleteSubByEndpointStmt.run(subscription.endpoint);
        removed++;
      } else {
        console.error('Errore nell\'invio push:', err.statusCode, err.body);
      }
    }
  }));

  res.json({ ok: true, sent, removed });
});

//invio notifica solo all'utente richiesto. 
app.post('/api/push/sendNotificaUte', async (req, res) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return res.status(503).json({ error: 'VAPID non configurato' });
  }

  const Titolo = "";
  const Descrizione = "";

  //Passiamo la richiesta attraverso il body. quindi titolo e descrizione non servono.
  const { title = Titolo, body = Descrizione, url = '/' } = req.body || {};

  //bisogna inviarla solo a un utente.
  //const subs = listSubsStmt.all();

  const record = {
    userid: req.body.iduser
  }

   //leggo per login.
  const subs = await pool.query(
    `SELECT id, endpoint, data, created_at FROM subscriptions where id=$1`,
    [record.userid]
  );

  console.log(subs)
  let sent = 0;
  let removed = 0;

  

  if (!subs) {
    //in questo caso non trova l'user e non invia nulla, torna solo il json finale.
  }else{
      const subscription = JSON.parse(subs.data);
      const payload = JSON.stringify({ title, body, url });
      try {
        await webpush.sendNotification(subscription, payload);
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          deleteSubByEndpointStmt.run(subscription.endpoint);
          removed++;
        } else {
          console.error('Errore nell\'invio push:', err.statusCode, err.body);
        }
      }
  } 
  res.json({ ok: true, sent, removed });
});

//eliminazione subscription.
app.post('/api/push/deleteSubs', async (req, res) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return res.status(503).json({ error: 'VAPID non configurato' });
  }

  const record = {
    userid: req.body.iduser
  }

  console.log(record.userid)

   //leggo per login.
  const subs = await pool.query(
    `SELECT endpoint FROM subscriptions where id=$1`,
    [record.userid]
  );

  console.log(subs)

  if (!subs) {
    //in tal caso è un errore perchè non trova l'utente.
    res.json({ res : "Errore nell\'eliminazione subscription, utente non trovato."});
  }else{
      const subscription = JSON.parse(subs.data);
      try {
        await pool.query('DELETE FROM subscriptions WHERE endpoint = $1', [subscription.endpoint]);
        res.json({ res : "ok" });
      } catch (err) {
        res.json({ res : "Errore nell\'eliminazione subscription"});
      }
  } 
  
});
// Servi frontend statico
async function main() {
  await migrate();

  https.createServer(sslOptions, app).listen(HTTPS_PORT, () => {
    console.log(`🚀 Server HTTPS in ascolto su https://localhost:${HTTPS_PORT}`);
  });
  // --- Avvio HTTP (opzionale) per redirect automatico ---
  http.createServer((req, res) => {
    const host = req.headers.host.replace(/:\d+$/, '');
    res.writeHead(301, { Location: `https://${host}:${HTTPS_PORT}${req.url}` });
    res.end();
  }).listen(HTTP_PORT, () => {
    console.log(`➡️  Redirect HTTP → HTTPS su http://localhost:${HTTP_PORT}`);
  });

}
main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
