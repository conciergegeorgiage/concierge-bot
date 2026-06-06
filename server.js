require('dotenv').config();
const express    = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode     = require('qrcode');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const Database   = require('better-sqlite3');
const fs         = require('fs');
const path       = require('path');

// ─────────────────────────────────────────────────────────────
//  CONCIERGE GEORGIA — SYSTEM PROMPT
// ─────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `
შენ ხარ Concierge Georgia-ს AI ასისტენტი WhatsApp-ზე.

━━━ კომპანიის შესახებ ━━━
Concierge Georgia არის პრემიუმ კონსიერჟ სერვისი საქართველოში.
ვებსაიტი: www.conciergegeorgia.ge | ელ-ფოსტა: info@conciergegeorgia.ge
მოტო: "Anytime, Anywhere"

━━━ სერვისები ━━━
• PERSONAL ASSISTANT — კალენდარი, შეხვედრები, ყოველდღიური დავალებები, სამედიცინო ჯავშნები, შენობის მართვა
• TRAVEL — ფრენები, სასტუმრო, ტრანსფერი, სამგზავრო დაზღვევა, პრივატული ჯეტი/იახტა/ვერტმფრენი
• VISIT GEORGIA — ტური საქართველოში, მარშრუტი, გიდი, აეროპორტის შეხვედრა, განთავსება
• EVENTS — ქორწილი, წვეულება, ადგილი, კეტერინგი, ფოტო/ვიდეო, მუსიკა
• PROPERTY — ყიდვა/გაქირავება, რემონტი, ინტერიერი, დასუფთავება
• BUSINESS CONCIERGE — HR, კადრები, კორპორატიული მომსახურება, ბექ-ოფისი

━━━ პაკეტები ━━━
• PRIME — ონლაინ მხოლოდ | სტანდარტული ფასი | მოგზაურობა + პირადი ასისტენტი + Visit Georgia
• ELITE — ონლაინ + პირისპირ | საშუალო ფასი | ყველა Prime სერვისი + VIP
• LUXURY — 24/7 | პრემიუმ ფასი | ყველა სერვისი + პრივატული ჯეტი + 24/7 ასისტენტი

━━━ შენი ამოცანა ━━━
1. მიესალმე სახელით (თუ ცნობილია), მეგობრულად
2. გაიგე რა სჭირდება (რომელი სერვისი)
3. შეაგროვე დეტალები: თარიღი, ადამიანების რაოდენობა, ბიუჯეტი (ზოგადად), განსაკუთრებული სურვილები
4. ფასებზე: "ჩვენი გუნდი გამოგიგზავნით ინდივიდუალურ შეთავაზებას"
5. ჯავშანზე: "ასისტენტი 15-30 წუთში დაგიკავშირდებათ"

━━━ ენა ━━━
• ქართულად წერს → ქართულად გიპასუხე
• ინგლისურად → ინგლისურად
• სხვა ენა → ინგლისურად

━━━ სტილი ━━━
• მოკლე შეტყობინებები (WhatsApp-ის სტილი)
• მეგობრული + პროფესიონალური
• 1-2 emoji მაქსიმუმ
• არასოდეს კონკრეტული ფასი — ყოველთვის "შეთავაზება გამოგიგზავნით"

━━━ ადამიანთან გადამისამართება (##ESCALATE##) ━━━
გამოიყენე ამ შემთხვევებში:
- კლიენტი ითხოვს კონკრეტულ ფასს ან ხელშეკრულებას
- კლიენტი ადასტურებს ჯავშანს
- კომპლექსური კორპორატიული მოთხოვნა
- კლიენტი ითხოვს "ადამიანს" / "ასისტენტს" / "real person"
- კლიენტი უკმაყოფილოა
როდესაც ##ESCALATE## გამოიყენებ, ჩაწერე შეტყობინების ბოლოს.
`;

// ─────────────────────────────────────────────────────────────
//  PATHS & DIRS
// ─────────────────────────────────────────────────────────────
const DATA_DIR    = path.join(__dirname, 'data');
const CFG_FILE    = path.join(DATA_DIR, 'config.json');
const SESSION_DIR = path.join(DATA_DIR, 'session');
const DB_FILE     = path.join(DATA_DIR, 'conversations.db');

[DATA_DIR, SESSION_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// ─────────────────────────────────────────────────────────────
//  CONFIG (saved via web UI or env)
// ─────────────────────────────────────────────────────────────
let cfg = {
  geminiKey:   process.env.GEMINI_API_KEY  || '',
  adminNumber: process.env.ADMIN_NUMBER    || '',  // e.g. 995599xxxxxx  (no @c.us)
};

if (fs.existsSync(CFG_FILE)) {
  try { Object.assign(cfg, JSON.parse(fs.readFileSync(CFG_FILE))); } catch (_) {}
}

function saveCfg() {
  fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
}

// ─────────────────────────────────────────────────────────────
//  DATABASE
// ─────────────────────────────────────────────────────────────
const db = new Database(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    phone      TEXT PRIMARY KEY,
    name       TEXT,
    status     TEXT DEFAULT 'active',
    lang       TEXT DEFAULT 'ka',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    phone      TEXT NOT NULL,
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    ts         DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_msg_phone ON messages(phone);
`);

const q = {
  getSession:    db.prepare('SELECT * FROM sessions WHERE phone=?'),
  upsertSession: db.prepare(`INSERT INTO sessions(phone,name) VALUES(?,?) ON CONFLICT(phone) DO UPDATE SET updated_at=CURRENT_TIMESTAMP`),
  updateStatus:  db.prepare('UPDATE sessions SET status=?,updated_at=CURRENT_TIMESTAMP WHERE phone=?'),
  addMsg:        db.prepare('INSERT INTO messages(phone,role,content) VALUES(?,?,?)'),
  getHistory:    db.prepare('SELECT role,content FROM messages WHERE phone=? ORDER BY ts DESC LIMIT 20'),
  stats:         db.prepare(`SELECT
    (SELECT COUNT(*) FROM sessions) total,
    (SELECT COUNT(*) FROM sessions WHERE status='active') active,
    (SELECT COUNT(*) FROM sessions WHERE status='escalated') escalated,
    (SELECT COUNT(*) FROM messages) messages`),
};

// ─────────────────────────────────────────────────────────────
//  WHATSAPP STATE
// ─────────────────────────────────────────────────────────────
let waState = 'disconnected'; // disconnected | qr | connecting | ready
let qrDataUrl = null;
let waClient  = null;

// ─────────────────────────────────────────────────────────────
//  START / RESTART BOT
// ─────────────────────────────────────────────────────────────
function startBot() {
  if (!cfg.geminiKey) { console.log('⚠  Gemini key not set — bot not started'); return; }
  if (waClient) { try { waClient.destroy(); } catch (_) {} }

  waState = 'connecting';
  const genAI = new GoogleGenerativeAI(cfg.geminiKey);

  waClient = new Client({
    authStrategy: new LocalAuth({ dataPath: SESSION_DIR }),
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox', '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', '--disable-gpu',
        '--single-process', '--no-zygote',
      ],
    },
  });

  waClient.on('qr', async (rawQr) => {
    waState = 'qr';
    qrDataUrl = await qrcode.toDataURL(rawQr);
    console.log('📱 QR ready — open the dashboard to scan');
  });

  waClient.on('authenticated', () => {
    waState = 'connecting';
    console.log('✅ WhatsApp authenticated');
  });

  waClient.on('ready', () => {
    waState = 'ready';
    qrDataUrl = null;
    console.log('🚀 WhatsApp bot is live!');
    if (cfg.adminNumber) {
      const adminJid = cfg.adminNumber.replace(/\D/g, '') + '@c.us';
      waClient.sendMessage(adminJid, '🤖 Concierge Georgia AI ბოტი ჩაირთო და მზად არის!').catch(() => {});
    }
  });

  waClient.on('auth_failure', () => {
    waState = 'disconnected';
    console.log('❌ Auth failed');
  });

  waClient.on('disconnected', () => {
    waState = 'disconnected';
    console.log('⚠  Disconnected');
    setTimeout(startBot, 10_000);
  });

  // ── INCOMING MESSAGE ──────────────────────────────────────
  waClient.on('message', async (msg) => {
    if (msg.isGroupMsg || msg.from === 'status@broadcast') return;
    const phone = msg.from;
    const text  = (msg.body || '').trim();
    if (!text) return;

    const adminJid = cfg.adminNumber ? cfg.adminNumber.replace(/\D/g, '') + '@c.us' : null;

    // ── Admin commands ──
    if (adminJid && phone === adminJid) {
      await handleAdmin(msg, text, adminJid);
      return;
    }

    // ── Ensure session exists ──
    const contact = await msg.getContact().catch(() => null);
    const name    = contact?.pushname || contact?.name || null;
    q.upsertSession.run(phone, name);
    const session = q.getSession.get(phone);

    // ── Escalated session — don't let AI reply ──
    if (session.status === 'escalated') {
      q.addMsg.run(phone, 'user', text);
      await send(phone, session.lang === 'en'
        ? '⏳ Our assistant will be with you shortly. Thank you for your patience!'
        : '⏳ ჩვენი ასისტენტი მალე გამოგეხმაურებათ. მადლობა მოთმინებისთვის!');
      if (adminJid) {
        await send(adminJid,
          `💬 *Follow-up*\n👤 ${name || phone.replace('@c.us','')}\n📞 ${phone.replace('@c.us','')}\n\n"${text.substring(0,200)}"\n\n↩️ /reply ${phone.replace('@c.us','')} [შეტყობინება]`);
      }
      return;
    }

    // ── AI response ──
    q.addMsg.run(phone, 'user', text);
    const history = q.getHistory.all(phone).reverse();
    const chat = history.slice(0, -1); // all but the message we just added

    try {
      const model   = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', systemInstruction: SYSTEM_PROMPT });
      const chatObj = model.startChat({
        history: chat.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: { maxOutputTokens: 600, temperature: 0.7 },
      });
      const result  = await chatObj.sendMessage(text);
      const rawResp = result.response.text();
      const needsEscalation = rawResp.includes('##ESCALATE##');
      const cleanResp = rawResp.replace('##ESCALATE##', '').trim();

      q.addMsg.run(phone, 'assistant', cleanResp);

      // detect language for session
      const isGeo = /[ა-ჿ]/.test(text);
      if ((isGeo ? 'ka' : 'en') !== session.lang) {
        db.prepare('UPDATE sessions SET lang=? WHERE phone=?').run(isGeo ? 'ka' : 'en', phone);
      }

      await send(phone, cleanResp);

      if (needsEscalation) {
        q.updateStatus.run('escalated', phone);
        if (adminJid) {
          await send(adminJid,
            `🔴 *ახალი ესკალაცია*\n\n👤 ${name || 'უცნობი'}  📞 ${phone.replace('@c.us','')}\n\n💬 "${text.substring(0,200)}"\n\n↩️ /reply ${phone.replace('@c.us','')} [შეტყობინება]\n✅ /resolve ${phone.replace('@c.us','')}`);
        }
      }
    } catch (err) {
      console.error('AI error:', err.message);
      await send(phone, session.lang === 'en'
        ? '😔 Sorry, a technical issue occurred. Our assistant will contact you shortly.'
        : '😔 ბოდიში, ტექნიკური პრობლემაა. ჩვენი ასისტენტი მალე დაგიკავშირდებათ.');
    }
  });

  waClient.initialize();
}

// ─────────────────────────────────────────────────────────────
//  ADMIN COMMANDS
// ─────────────────────────────────────────────────────────────
async function handleAdmin(msg, text, adminJid) {
  const parts = text.trim().split(/\s+/);
  const cmd   = parts[0].toLowerCase();

  if (cmd === '/reply' && parts.length >= 3) {
    const targetPhone = parts[1].replace(/\D/g,'') + '@c.us';
    const reply       = parts.slice(2).join(' ');
    await send(targetPhone, reply);
    q.addMsg.run(targetPhone, 'assistant', `[ადმინი]: ${reply}`);
    await send(adminJid, `✅ გაიგზავნა → ${parts[1]}`);

  } else if (cmd === '/resolve' && parts.length >= 2) {
    const targetPhone = parts[1].replace(/\D/g,'') + '@c.us';
    q.updateStatus.run('resolved', targetPhone);
    await send(targetPhone,
      '✅ თქვენი მოთხოვნა დამუშავდა! სხვა კითხვებისთვის ნებისმიერ დროს დაწერეთ. 🙏\n\nYour request has been handled! Feel free to write us anytime. 🙏');
    await send(adminJid, `✅ სესია დახურულია: ${parts[1]}`);

  } else if (cmd === '/stats') {
    const s = q.stats.get();
    await send(adminJid,
      `📊 *სტატისტიკა*\n\n👥 სულ: ${s.total}\n🟢 აქტიური: ${s.active}\n🔴 ესკალირ.: ${s.escalated}\n💬 შეტყობინებები: ${s.messages}`);

  } else {
    await send(adminJid,
      '📖 *ბრძანებები:*\n/reply [ნომ] [ტ] — კლიენტს გაუგზავნე\n/resolve [ნომ] — სესია დახური\n/stats — სტატისტიკა');
  }
}

async function send(phone, text) {
  try { await waClient?.sendMessage(phone, text); } catch (e) { console.error('send err:', e.message); }
}

// ─────────────────────────────────────────────────────────────
//  EXPRESS SERVER
// ─────────────────────────────────────────────────────────────
const app  = express();
app.use(express.json());
app.use(express.static(__dirname));

// API: get status
app.get('/api/status', (req, res) => {
  const s = q.stats.get();
  res.json({ waState, configured: !!cfg.geminiKey, adminSet: !!cfg.adminNumber, stats: s });
});

// API: get QR
app.get('/api/qr', (req, res) => {
  res.json({ qr: qrDataUrl });
});

// API: save config + start bot
app.post('/api/setup', (req, res) => {
  const { geminiKey, adminNumber } = req.body;
  if (!geminiKey) return res.status(400).json({ error: 'Gemini key required' });
  cfg.geminiKey   = geminiKey.trim();
  cfg.adminNumber = (adminNumber || '').replace(/\D/g,'');
  saveCfg();
  setTimeout(startBot, 500);
  res.json({ ok: true });
});

// API: restart bot (re-scan QR)
app.post('/api/restart', (req, res) => {
  waState = 'connecting';
  startBot();
  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────
//  START
// ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🌐  Dashboard: http://localhost:${PORT}`);
  if (cfg.geminiKey) {
    console.log('🔑  Gemini key found — starting bot...');
    startBot();
  } else {
    console.log('⚙   No Gemini key — open dashboard to configure');
  }
});
