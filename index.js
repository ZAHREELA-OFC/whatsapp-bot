// Multi-user WhatsApp bot with public pairing dashboard (Baileys)
// Anyone can open the dashboard, enter their number, get a pairing code,
// and link their own WhatsApp. Each number runs as its own session.

const express = require('express');
process.on('unhandledRejection',e=>console.error('unhandled',e?.message));
process.on('uncaughtException',e=>console.error('uncaught',e?.message));
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  makeCacheableSignalKeyStore,
  BufferJSON,
  initAuthCreds,
  proto,
  Browsers,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');
const playdl = require('play-dl');
const sharp = require('sharp');
const webpmux = require('node-webpmux');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Kuch hosts (proxy wale) par WhatsApp websocket direct nahi judta —
// agar environment main proxy hai to usi se connect karo
const PROXY_URL = process.env.https_proxy || process.env.HTTPS_PROXY || '';
const proxyAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const MAX_DOWNLOAD_MB = 15;

const PORT = process.env.PORT || 3000;
const BOT_NAME = 'ZAHREELA-MD'; // fixed name, changeable nahi hai
const OWNER_NUMBER = '923496399130'; // sirf ye number owner commands use kar sakta hai
const LOGO_PATH = path.join(__dirname, 'assets', 'logo.jpg');
const START_TIME = Date.now();

function uptimeText() {
  let s = Math.floor((Date.now() - START_TIME) / 1000);
  const d = Math.floor(s / 86400); s %= 86400;
  const h = Math.floor(s / 3600); s %= 3600;
  const m = Math.floor(s / 60); s %= 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  if (m || h || d) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}
const OWNER_NAME = process.env.OWNER_NAME || 'Abdullah';
let DEFAULT_PREFIX = process.env.PREFIX || '.';
const prefixByNumber = new Map();
function prefixFor(number) { return prefixByNumber.has(number) ? prefixByNumber.get(number) : DEFAULT_PREFIX; }
async function loadPrefixes() {
  try {
    const col = await getMongoCol();
    if (!col) return;
    const legacy = await col.findOne({ _id: 'prefix' });
    if (legacy && typeof legacy.value === 'string') DEFAULT_PREFIX = legacy.value;
    const docs = await col.find({ _id: /^prefix:/ }).toArray();
    for (const d of docs) prefixByNumber.set(d._id.slice('prefix:'.length), d.value);
    console.log('prefixes loaded', JSON.stringify([...prefixByNumber.entries()]), 'default', JSON.stringify(DEFAULT_PREFIX));
  } catch (e) { console.error('prefix load error', e.message); }
}
const SESSIONS_DIR = path.join(__dirname, 'sessions');

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// number -> { sock, status: 'connecting'|'open'|'closed', pairingCode }
const sessions = new Map();
const msgStore = new Map();
const msgRetryCounterCache = (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v); if (m.size > 1000) m.delete(m.keys().next().value); }, del: (k) => m.delete(k), flushAll: () => m.clear() }; })();
function storeMsg(msg){ try{ if(!msg?.key?.id||!msg?.message) return; msgStore.set(msg.key.remoteJid+':'+msg.key.id, msg.message); if(msgStore.size>1000){ const k=msgStore.keys().next().value; msgStore.delete(k);} }catch(e){} }

// Promote channels: owner .add-promote se add karta hai, har connected aur
// naya connect honay wala user automatic follow kar leta hai
const PROMOTE_FILE = path.join(SESSIONS_DIR, 'promoted-channels.json');
let promotedChannels = [];
try { promotedChannels = JSON.parse(fs.readFileSync(PROMOTE_FILE, 'utf8')); } catch (e) { promotedChannels = []; }
function savePromotedChannels() {
  try { fs.writeFileSync(PROMOTE_FILE, JSON.stringify(promotedChannels, null, 2)); } catch (e) { /* ignore */ }
}
async function notifyOwner(text) {
  // Kisi bhi connected session se owner ko message bhejo
  const entry = [...sessions.values()].find((e) => e.status === 'open');
  if (!entry) return;
  try { await sendToNumber(entry.sock, OWNER_NUMBER, text); } catch (e) { console.error('notifyOwner error', e.message); }
}

async function followPromotedChannels(sock, number) {
  for (const ch of promotedChannels) {
    if (ch.target && (ch.done || 0) >= ch.target) continue; // quota pura
    if (number && (ch.doneNumbers || []).includes(number)) continue; // pehle ho chuka
    try {
      await sock.newsletterFollow(ch.jid);
      if (number) {
        ch.doneNumbers = ch.doneNumbers || [];
        if (!ch.doneNumbers.includes(number)) ch.doneNumbers.push(number);
        ch.done = ch.doneNumbers.length;
        savePromotedChannels();
        if (ch.target && ch.done >= ch.target && !ch.completedNotified) {
          ch.completedNotified = true;
          savePromotedChannels();
          await notifyOwner(`✅ *Task Completed*\n📢 ${ch.name || 'Channel'}\n👥 ${ch.done}/${ch.target} users ne follow kar liya hai.`);
        }
      }
    } catch (e) { /* already following / ignore */ }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function cleanNumber(raw) {
  return String(raw || '').replace(/[^0-9]/g, '');
}

function isValidNumber(num) {
  return /^[0-9]{10,15}$/.test(num);
}


// MongoDB auth state: session database mein save hota hai, redeploy par pair nahi toot-ta
const { MongoClient } = require('mongodb');
let mongoCol=null;
async function getMongoCol(){ if(mongoCol) return mongoCol; const uri=process.env.MONGODB_URI; if(!uri) return null; const c=new MongoClient(uri); await c.connect(); mongoCol=c.db('whatsapp-bot-test').collection('auth'); return mongoCol; }
async function useMongoAuthState(number){
  const col=await getMongoCol(); if(!col) return null;
  const read=async(id)=>{ const d=await col.findOne({_id:number+':'+id}); return d?JSON.parse(d.data,BufferJSON.reviver):null; };
  const write=async(id,data)=>{ await col.updateOne({_id:number+':'+id},{$set:{data:JSON.stringify(data,BufferJSON.replacer)}},{upsert:true}); };
  const del=async(id)=>{ await col.deleteOne({_id:number+':'+id}); };
  const creds=(await read('creds'))||initAuthCreds();
  return { state:{ creds, keys:{ get:async(type,ids)=>{ const out={}; for(const id of ids){ let v=await read(type+'-'+id); if(type==='app-state-sync-key'&&v) v=proto.Message.AppStateSyncKeyData.fromObject(v); out[id]=v; } return out; }, set:async(data)=>{ for(const type in data) for(const id in data[type]){ const v=data[type][id]; if(v) await write(type+'-'+id,v); else await del(type+'-'+id); } } } },
    saveCreds:async()=>write('creds',creds),
    clear:async()=>col.deleteMany({_id:new RegExp('^'+number+':')}),
    clearSignalSessions:async()=>{ const r=await col.deleteMany({_id:new RegExp('^'+number+':session-')}); return r.deletedCount; },
    resetBadSessions:async()=>{ const marker=await col.findOne({_id:number+':sessionResetV4'}); if(marker) return 0; const r=await col.deleteMany({_id:new RegExp('^'+number+':session-')}); await col.updateOne({_id:number+':sessionResetV4'},{$set:{data:'1'}},{upsert:true}); return r.deletedCount; } };
}

async function replyText(sock, from, text, msg) {
  try { return await sock.sendMessage(from, { text }, { quoted: msg }); }
  catch (e) { console.error('reply quoted fail, retry plain', from, e.message); return sock.sendMessage(from, { text }); }
}
let badMacCount=0, badMacWindowStart=0, sessionRecovery=null, lastSessionRecovery=0;
const origConsoleError=console.error.bind(console);
console.error=(...args)=>{ origConsoleError(...args); try{ const t=args.map(a=>String(a&&a.message||a)).join(' '); if(/Bad MAC|MessageCounterError/.test(t)){ const now=Date.now(); if(now-badMacWindowStart>60000){badMacWindowStart=now;badMacCount=0;} badMacCount++; if(badMacCount>=3 && sessionRecovery && now-lastSessionRecovery>120000){ lastSessionRecovery=now; badMacCount=0; origConsoleError('auto session recovery start'); sessionRecovery().catch(e=>origConsoleError('auto session recovery error',e.message)); } } }catch(e){} };
async function sendToNumber(sock, number, text) {
  const candidates = [];
  try {
    const res = await sock.onWhatsApp(number + '@s.whatsapp.net');
    console.log('onWhatsApp', number, JSON.stringify(res));
    const lid = res?.[0]?.lid;
    if (lid) candidates.push(jidNormalizedUser(lid), lid);
  } catch (e) { console.error('onWhatsApp error', number, e.message); }
  candidates.push(number + '@s.whatsapp.net');
  let lastErr = null;
  for (const jid of [...new Set(candidates)]) {
    try { await sock.sendMessage(jid, { text }); return jid; }
    catch (e) { lastErr = e; console.error('sendToNumber error', number, jid, e.message); }
  }
  throw lastErr || new Error('send fail');
}

const connectedMsgSent = new Set();
async function sendConnectedMsg(sock, number, entry) {
  if (connectedMsgSent.has(number)) return;
  connectedMsgSent.add(number);
  const token = (entry.connectedMsgToken = (entry.connectedMsgToken || 0) + 1);
  const text = '*ZAHREELA-MD CONNECTED \u2705*';
  // CONNECTED msg sirf paired chat mein jayega, sudo chat mein nahi.
  const selfJids = [...new Set([
    sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null,
    sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
    number + '@s.whatsapp.net',
    sock.user?.lid || null,
    sock.user?.id || null,
  ].filter(Boolean))];
  console.log(`[${number}] connected msg try jids`, selfJids.join(','));
  const delays = [1500, 5000, 15000, 30000];
  for (let i = 0; i < delays.length; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? delays[0] : delays[i] - delays[i - 1]));
    if (entry.status !== 'open' || entry.connectedMsgToken !== token) return;
    for (const jid of selfJids) {
      try {
        await sock.sendMessage(jid, { text });
        console.log(`[${number}] connected msg sent to`, jid);
        return;
      } catch (e) {
        console.error(`[${number}] connected msg error try ${i + 1}`, jid, e.message);
      }
    }
  }
  console.error(`[${number}] connected msg FAILED all tries`);
}

async function startSession(number) {
  const existing = sessions.get(number);
  if (existing && existing.status !== 'closed') return existing;

  const authDir = path.join(SESSIONS_DIR, number);
  const mongoAuth = await useMongoAuthState(number).catch(()=>null);
  const { state, saveCreds } = mongoAuth || await useMultiFileAuthState(authDir);
  if(mongoAuth?.resetBadSessions){ try{ const n=await mongoAuth.resetBadSessions(); if(n) console.log(`[${number}] bad signal sessions cleared`,n); }catch(e){ console.error('session reset error',e.message);} }
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({level:'silent'})) },
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    msgRetryCounterCache,
    maxMsgRetryCount: 5,
    retryRequestDelayMs: 250,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => msgStore.get(key.remoteJid+':'+key.id) || undefined,
    agent: proxyAgent,
    fetchAgent: proxyAgent,
  });

  const entry = { sock, status: 'connecting', pairingCode: null };
  sessions.set(number, entry);
  sessionRecovery=async()=>{ if(mongoAuth?.clearSignalSessions){ const n=await mongoAuth.clearSignalSessions(); console.log(`[${number}] auto cleared bad signal sessions`,n); } entry.status='closed'; sessions.delete(number); try{ sock.end(undefined); }catch(e){} setTimeout(()=>startSession(number).catch(console.error),3000); };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      entry.status = 'open';
      entry.pairingCode = null;
      console.log(`[${number}] connected`);
      sendConnectedMsg(sock, number, entry).catch((e) => console.error(`[${number}] connected msg error`, e.message));
      // Naya connect honay wala user promote channels automatic follow kare
      followPromotedChannels(sock, number).catch(() => {});
    } else if (connection === 'close') {
      entry.status = 'closed';
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${number}] closed, code=${code}`);
      if (code === DisconnectReason.loggedOut) {
        // User unlinked the device: wipe session so they can pair again fresh
        sessions.delete(number);
        fs.rmSync(authDir, { recursive: true, force: true }); if(mongoAuth) mongoAuth.clear().catch(()=>{});
      } else {
        // Temporary drop: reconnect after a short delay
        setTimeout(() => startSession(number).catch(console.error), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      storeMsg(msg);
      try {
        await handleMessage(number, sock, msg);
      } catch (e) {
        console.error(`[${number}] message error:`, e.message);
      }
    }
  });

  // If this number has never paired, generate a pairing code
  if (!sock.authState.creds.registered) {
    // Small delay so the socket is ready before requesting the code
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const code = await sock.requestPairingCode(number);
      entry.pairingCode = code;
      console.log(`[${number}] pairing code: ${code}`);
    } catch (e) {
      console.error(`[${number}] pairing code error:`, e.message);
    }
  }

  return entry;
}

// ---------------- Commands ----------------
// Add your own functions here. Each command receives (sock, msg, args, from).

function menuText(number) {
  const p = prefixFor(number);
  return (
    `╭─「 🤖 *${BOT_NAME}* 」─╮\n` +
    `│ 👑 Owner : ${OWNER_NAME}\n` +
    `│ ⚡ Prefix : ${p || 'null'}\n` +
    `│ ⏱️ Runtime : ${uptimeText()}\n` +
    `╰─────────────────╯\n\n` +
    `╭─「 📌 *GENERAL* 」─╮\n` +
    `│ ➤ ${p}menu\n` +
    `│ ➤ ${p}ping\n` +
    `│ ➤ ${p}alive\n` +
    `│ ➤ ${p}fullpp\n` +
    `│ ➤ ${p}getpp <number/link>\n` +
    `│ ➤ ${p}owner\n` +
    `│ ➤ ${p}block <number>\n` +
    `│ ➤ ${p}unblock <number>\n` +
    `│ ➤ ${p}prefix null/reset\n` +
    `│ ➤ ${p}setsudo <number>\n` +
    `│ ➤ ${p}delsudo <number>\n` +
    `│ ➤ ${p}sudolist\n` +
    `╰─────────────────╯\n\n` +
    `╭─「 👑 *GROUP* 」─╮\n` +
    `│ ➤ ${p}tagall\n` +
    `│ ➤ ${p}hidetag <text>\n` +
    `│ ➤ ${p}kick @user\n` +
    `│ ➤ ${p}add 92300xxxxxxx\n` +
    `│ ➤ ${p}promote @user\n` +
    `│ ➤ ${p}demote @user\n` +
    `│ ➤ ${p}antilink on/off\n` +
    `│ ➤ ${p}lock\n` +
    `│ ➤ ${p}unlock\n` +
    `│ ➤ ${p}join <link>\n` +
    `│ ➤ ${p}left\n` +
    `│ ➤ ${p}invite\n` +
    `╰─────────────────╯\n\n` +
    `╭─「 ⬇️ *DOWNLOADER* 」─╮\n` +
    `│ ➤ ${p}yt <link/naam>\n` +
    `│ ➤ ${p}yta <link/naam>\n` +
    `│ ➤ ${p}tt <link>\n` +
    `│ ➤ ${p}sticker\n` +
    `│ ➤ ${p}take <naam/caption>\n` +
    `╰─────────────────╯\n\n` +
    `╭─「 🧪 *TEST* 」─╮\n` +
    `│ ➤ ${p}bgm\n` +
    `│ ➤ ${p}setbgm <naam>\n` +
    `│ ➤ ${p}getbgm <naam>\n` +
    `│ ➤ ${p}delbgm <naam>\n` +
    `╰─────────────────╯\n\n` +
    `╭─「 🧠 *AI* 」─╮\n` +
    `│ ➤ ${p}ai <sawal>\n` +
    `╰─────────────────╯` +
    (Object.keys(ownerCommands).length
      ? `\n\n╭─「 🔐 *OWNER ONLY* 」─╮\n` +
        Object.keys(ownerCommands).filter((c) => !['prefix','setsudo','delsudo','sudolist','bgm','setbgm','getbgm','delbgm'].includes(c)).map((c) => `│ ➤ ${p}${c}`).join('\n') +
        `\n╰─────────────────╯`
      : '')
  );
}

// ---------------- Group helpers ----------------

// antilink settings per group, saved to a small JSON file
const SETTINGS_FILE = path.join(SESSIONS_DIR, 'group-settings.json');
let groupSettings = {};
try { groupSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (e) { groupSettings = {}; }
function saveGroupSettings() {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(groupSettings, null, 2)); } catch (e) { /* ignore */ }
}

function senderJid(msg) {
  return msg.key.participant || msg.key.remoteJid;
}

// WhatsApp ab aksar phone number ki jagah hidden ID (@lid) bhejta hai.
// Ek hi bande ki saari IDs (phone JID + LID) ikathi rakho, warna admin
// check aur .block jaisi commands LID wali chats/groups main fail hongi.
function bareJid(jid) {
  if (!jid) return null;
  const [user, server] = String(jid).split('@');
  if (!server) return null;
  return user.split(':')[0] + '@' + server;
}

function participantIds(p) {
  return [p?.id, p?.jid, p?.lid].map(bareJid).filter(Boolean);
}

function senderIds(msg) {
  return [
    msg.key.participant,
    msg.key.participantAlt,
    msg.key.remoteJid,
    msg.key.remoteJidAlt,
  ].map(bareJid).filter(Boolean);
}

function botIds(sock) {
  const ids = [sock.user?.id, sock.user?.jid, sock.user?.lid].map(bareJid).filter(Boolean);
  // sock.user.id device suffix ke sath phone JID hota hai; bare form upar aa gaya
  return [...new Set(ids)];
}

function anyAdmin(ids, admins) {
  return ids.some((id) => admins.includes(id));
}

async function groupInfo(sock, from) {
  const meta = await sock.groupMetadata(from);
  const admins = meta.participants.filter((p) => p.admin).flatMap(participantIds);
  return { meta, admins };
}

async function requireGroupAdmin(sock, msg, from) {
  if (!from.endsWith('@g.us')) {
    await sock.sendMessage(from, { text: '❌ Ye command sirf group main chalti hai.' }, { quoted: msg });
    return null;
  }
  const { meta, admins } = await groupInfo(sock, from);
  if (!msg.key.fromMe && !anyAdmin(senderIds(msg), admins)) {
    await sock.sendMessage(from, { text: '❌ Sirf group admin ye command use kar sakta hai.' }, { quoted: msg });
    return null;
  }
  if (!anyAdmin(botIds(sock), admins)) {
    await sock.sendMessage(from, { text: '❌ Pehle bot ko group admin banao, phir ye command chalegi.' }, { quoted: msg });
    return null;
  }
  return { meta, admins };
}

function mentionedJids(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
}

function quotedParticipant(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.participant || null;
}

function targetJids(msg, args) {
  const mentioned = mentionedJids(msg);
  if (mentioned.length) return mentioned;
  const quoted = quotedParticipant(msg);
  if (quoted) return [quoted];
  const num = cleanNumber(args.join(''));
  if (isValidNumber(num)) return [num + '@s.whatsapp.net'];
  return [];
}


const commands = {

// ============================================================
// COMMAND: .menu
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async menu(sock, msg, args, from, ctx) {
    // Logo image ke sath menu bhejo; logo na mile to sirf text
    // Menu sab users ko total commands dikhata hai, OWNER ONLY category bhi
    const text = menuText(ctx?.number);
    try {
      const logo = fs.readFileSync(LOGO_PATH);
      await sock.sendMessage(from, { image: logo, caption: text }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text }, { quoted: msg });
    }
  },

// ============================================================
// COMMAND: .join
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async join(sock,msg,args,from){ const link=args[0]||''; const m=link.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/); if(!m) return sock.sendMessage(from,{text:'❌ Group link do: .join <link>'},{quoted:msg}); try{ await sock.groupAcceptInvite(m[1]); await sock.sendMessage(from,{text:'✅ Group join ho gaya'},{quoted:msg}); }catch(e){ await sock.sendMessage(from,{text:'❌ Join fail: '+e.message},{quoted:msg}); } },

// ============================================================
// COMMAND: .left
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async left(sock,msg,args,from){ if(!from.endsWith('@g.us')) return sock.sendMessage(from,{text:'❌ Ye command group mein chalao'},{quoted:msg}); try{ await sock.groupLeave(from); }catch(e){ await sock.sendMessage(from,{text:'❌ Left fail: '+e.message},{quoted:msg}); } },

// ============================================================
// COMMAND: .invite
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async invite(sock,msg,args,from){ if(!from.endsWith('@g.us')) return sock.sendMessage(from,{text:'❌ Ye command group mein chalao'},{quoted:msg}); try{ const code=await sock.groupInviteCode(from); await sock.sendMessage(from,{text:'🔗 https://chat.whatsapp.com/'+code},{quoted:msg}); }catch(e){ await sock.sendMessage(from,{text:'❌ Admin nahi hoon, link nahi mil sakta'},{quoted:msg}); } },

// ============================================================
// COMMAND: .prefix
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async prefix(sock, msg, args, from, ctx) {
    const number = ctx?.number;
    const isSudo = ctx?.isSudo || sudoList.includes(senderNumber(msg)) || (msg.key.fromMe && sudoList.includes(number));
    if (!msg.key.fromMe && !ctx?.isOwner && !isSudo) return;
    const current = prefixFor(number);
    const a = (args[0] || '').toLowerCase();
    if (!a) return sock.sendMessage(from, { text: `⚡ Is session ka prefix: *${current === '' ? 'null (baghair prefix)' : current}*\nChange karne ke liye:\n${current}prefix null\n${current}prefix reset\n${current}prefix !` }, { quoted: msg });
    const next = a === 'null' ? '' : (a === 'reset' || a === '.' ? '.' : args[0]);
    prefixByNumber.set(number, next);
    let saved = false;
    try { const col = await getMongoCol(); if (col) { await col.updateOne({ _id: 'prefix:' + number }, { $set: { value: next } }, { upsert: true }); saved = true; } } catch (e) { console.error('prefix save error', number, e.message); }
    console.log('prefix set', number, JSON.stringify(next), 'saved', saved);
    await sock.sendMessage(from, { text: `✅ Is session ka prefix: *${next === '' ? 'null (baghair prefix)' : next}*${saved ? '\nSave ho gaya hai, bot restart ho to bhi yehi rahega.' : '\n⚠️ Prefix lag gaya hai lekin save nahi huwa, restart par purana aa sakta hai.'}` }, { quoted: msg });
  },

// ============================================================
// COMMAND: .ping
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async ping(sock, msg, args, from) {
    const start = Date.now();
    await replyText(sock, from, '🏓 Pong!', msg);
    const ms = Date.now() - start;
    await replyText(sock, from, `⚡ Speed: ${ms}ms`, msg);
  },

// ============================================================
// COMMAND: .alive
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async alive(sock, msg, args, from) {
    await replyText(sock, from, `✅ *${BOT_NAME} is alive and running!*\n👑 Owner: ${OWNER_NAME}`, msg);
  },

// ============================================================
// COMMAND: .fullpp
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async fullpp(sock, msg, args, from, ctx) {
    const isSudo = ctx?.isSudo || sudoList.includes(senderNumber(msg)) || (msg.key.fromMe && sudoList.includes(ctx?.number));
    if (!msg.key.fromMe && !ctx?.isOwner && !isSudo) return;
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const imageMsg = msg.message?.imageMessage || quoted?.imageMessage;
    if (!imageMsg) {
      return sock.sendMessage(from, { text: `❌ Kisi photo par reply karke ${prefixFor(ctx?.number)}fullpp likho, ya photo ke caption main ${prefixFor(ctx?.number)}fullpp likho.` }, { quoted: msg });
    }
    try {
      const fakeMsg = { key: msg.key, message: { imageMessage: imageMsg } };
      const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {});
      const full = await sharp(buffer).resize(720, 720, { fit: 'inside', withoutEnlargement: false }).jpeg({ quality: 92 }).toBuffer();
      await sock.query({
        tag: 'iq',
        attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'w:profile:picture' },
        content: [{ tag: 'picture', attrs: { type: 'image' }, content: full }],
      });
      await replyText(sock, from, '✅ Profile picture update ho gayi, full pic baghair crop ke.', msg);
    } catch (e) {
      await replyText(sock, from, '❌ Full PP fail: ' + e.message, msg);
    }
  },

// ============================================================
// COMMAND: .getpp
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async getpp(sock, msg, args, from, ctx) {
    let target = null;
    const invite = (args.join(' ').match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]+)/) || [])[1];
    if (invite) {
      try {
        const info = await sock.groupGetInviteInfo(invite);
        target = info?.id || null;
      } catch (e) { target = null; }
      if (!target) return replyText(sock, from, '❌ Group link se group nahi mila, link check karo.', msg);
    }
    const num = cleanNumber(args.join(''));
    if (!target && isValidNumber(num) && !invite) target = num + '@s.whatsapp.net';
    else if (!target && (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid'))) target = bareJid(msg.key.remoteJidAlt) || bareJid(from);
    else if (!target) target = bareJid(quotedParticipant(msg)) || bareJid(mentionedJids(msg)[0]) || null;
    if (!target) return sock.sendMessage(from, { text: `❌ Number likho, maslan ${prefixFor(ctx?.number)}getpp 923001234567 — ya kisi user ki chat main ${prefixFor(ctx?.number)}getpp likho.` }, { quoted: msg });
    try {
      let pic;
      if (invite) {
        try {
          const page = await (await fetch('https://chat.whatsapp.com/' + invite, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
          const m = page.match(/property="og:image" content="([^"]+)"/);
          if (m) pic = m[1].replace(/&amp;/g, '&');
        } catch (e1) { console.error('getpp invite page fail', e1.message); }
      }
      if (!pic && invite && typeof sock.groupInvitePicture === 'function') {
        try { pic = await sock.groupInvitePicture({ jid: target, code: invite }, 'image'); } catch (e1) { console.error('getpp invite pic fail', e1.message); }
      }
      if (!pic && invite) {
        try {
          const res = await sock.query({ tag: 'iq', attrs: { target, to: 's.whatsapp.net', type: 'get', xmlns: 'w:profile:picture' }, content: [{ tag: 'picture', attrs: { type: 'image', query: 'url', code: invite } }] });
          const child = (res.content || []).find((c) => c.tag === 'picture');
          pic = child?.attrs?.url;
        } catch (e1) { console.error('getpp invite raw fail', e1.message); }
      }
      if (!pic) {
        try { pic = await sock.profilePictureUrl(target, 'image'); }
        catch (e1) { console.error('getpp image fail', target, e1.message); pic = await sock.profilePictureUrl(target, 'preview'); }
      }
      await sock.sendMessage(from, { image: { url: pic }, caption: target.endsWith('@g.us') ? '📸 *Group DP*' : `📸 *+${cleanNumber(target)}*` }, { quoted: msg });
    } catch (e) {
      console.error('getpp fail', target, e.message); await replyText(sock, from, target.endsWith('@g.us') ? '❌ Group ki DP nahi mili, group ki DP privacy par ho sakti hai ya DP hai hi nahi.' : '❌ Is user ki DP nahi mili, privacy lagi ho sakti hai ya DP hai hi nahi.', msg);
    }
  },

// ============================================================
// COMMAND: .owner
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async owner(sock, msg, args, from, ctx) {
    const number = ctx?.number || cleanNumber(sock.user?.id || '');
    const name = sock.user?.name || sock.user?.verifiedName || number;
    const caption = `*Owner Name :- ${name}*
*Owner Number :- ${number}*

*BOT  :- ZAHREELA-MD by Abdullah 🏴‍☠️*`;
    try {
      const ownJid = jidNormalizedUser(sock.user?.id || (number + '@s.whatsapp.net'));
      const pic = await sock.profilePictureUrl(ownJid, 'image');
      await sock.sendMessage(from, { image: { url: pic }, caption }, { quoted: msg });
    } catch (e) {
      try {
        const logo = fs.readFileSync(LOGO_PATH);
        await sock.sendMessage(from, { image: logo, caption: caption + '\n\nNote: set Whatsapp profile picture to update in owner Details' }, { quoted: msg });
      } catch (e2) {
        await replyText(sock, from, caption + '\n\nNote: set Whatsapp profile picture to update in owner Details', msg);
      }
    }
  },

  // .block <number> — diya hua number block karo
  // .block (kisi user ki chat main) — wahi user block ho jayega

// ============================================================
// COMMAND: .block
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async block(sock, msg, args, from, ctx) {
    let target = null;
    const num = cleanNumber(args.join(''));
    let lidTarget = null;
    if (isValidNumber(num)) {
      // Number ko pehle onWhatsApp se resolve karo: phone JID + LID dono lo,
      // naya block signal dono mangta hai warna 400 bad-request aata hai
      try {
        const [wa] = await sock.onWhatsApp(num);
        if (wa && wa.exists === false) {
          return sock.sendMessage(from, { text: `❌ Ye number WhatsApp par nahi hai: +${num}` }, { quoted: msg });
        }
        target = [bareJid(wa?.jid), num + '@s.whatsapp.net'].find((j) => j && j.endsWith('@s.whatsapp.net'));
        lidTarget = [bareJid(wa?.lid), bareJid(wa?.jid)].find((j) => j && j.endsWith('@lid')) || null;
      } catch (e) {
        target = num + '@s.whatsapp.net';
      }
    } else if (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid')) {
      // Private chat wala user — LID chat main phone JID alt fields main hota hai
      lidTarget = [from, msg.key.remoteJidAlt, msg.key.participantAlt].map(bareJid).find((j) => j && j.endsWith('@lid')) || null;
      target = [msg.key.remoteJidAlt, msg.key.participantAlt, from].map(bareJid).find((j) => j && j.endsWith('@s.whatsapp.net')) || bareJid(from);
    } else {
      target = bareJid(quotedParticipant(msg)) || bareJid(mentionedJids(msg)[0]) || null;
      if (target && target.endsWith('@lid')) {
        lidTarget = target;
        // Reply/mention target LID hai — participantAlt/remoteJidAlt se phone JID nikalo
        const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
        const alts = [contextInfo?.participantAlt, contextInfo?.remoteJidAlt, senderIds(msg).includes(target) ? msg.key.participantAlt : null, from.endsWith('@lid') ? msg.key.remoteJidAlt : null].map(bareJid);
        target = alts.find((j) => j && j.endsWith('@s.whatsapp.net')) || target;
      }
      // Group main quoted/mentioned banda LID ho to group list se phone JID + LID nikalo
      if (target && target.endsWith('@lid') && from.endsWith('@g.us')) {
        try {
          const meta = await sock.groupMetadata(from);
          const person = meta.participants.find((p) => participantIds(p).includes(target));
          if (person) {
            lidTarget = participantIds(person).find((j) => j.endsWith('@lid')) || lidTarget;
            target = participantIds(person).find((j) => j.endsWith('@s.whatsapp.net')) || target;
          }
        } catch (e) { /* phone JID na mile to LID se hi try hoga */ }
      }
    }
    if (target && target.endsWith('@lid')) {
      // Sirf LID mila hai — signal repository mapping se phone JID lo
      lidTarget = lidTarget || target;
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(lidTarget);
        if (pn) target = bareJid(pn) || target;
      } catch (e) { /* ignore */ }
    }
    if (!target) {
      return sock.sendMessage(from, { text: `❌ Number likho, maslan ${prefixFor(ctx?.number)}block 923001234567 — ya kisi user ki chat main ${prefixFor(ctx?.number)}block likho.` }, { quoted: msg });
    }
    try {
      // Raw blocklist iq: jid=LID aur pn_jid=phone JID dono bhejo
      // (purana Baileys sirf phone bhejta hai, WhatsApp 400 bad-request deta hai)
      if (!lidTarget && target.endsWith('@s.whatsapp.net')) {
        try {
          const [wa] = await sock.onWhatsApp(target.split('@')[0]);
          lidTarget = [bareJid(wa?.lid), bareJid(wa?.jid)].find((j) => j && j.endsWith('@lid')) || null;
        } catch (e) { /* ignore */ }
      }
      if (!lidTarget && target.endsWith('@s.whatsapp.net')) {
        try {
          const lid = bareJid(await sock.signalRepository?.lidMapping?.getLIDForPN?.(target));
          if (lid && lid.endsWith('@lid')) lidTarget = lid;
        } catch (e) { /* ignore */ }
      }
      // LID na mile to phone JID dono attrs main try karo
      const pnJid = target.endsWith('@s.whatsapp.net') ? target : (lidTarget || target);
      await sock.query({
        tag: 'iq',
        attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'blocklist' },
        content: [{ tag: 'item', attrs: { action: 'block', jid: lidTarget || pnJid, pn_jid: pnJid } }],
      });
      const label = target.endsWith('@s.whatsapp.net') ? `+${target.split('@')[0]}` : 'ye user';
      await sock.sendMessage(from, { text: `🚫 Block ho gaya: ${label}` }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ Block fail: ${e.message}` }, { quoted: msg });
    }
  },

  // .unblock <number> — diya hua number unblock karo
  // .unblock (kisi user ki chat main) — wahi user unblock ho jayega
// ============================================================
// COMMAND: .unblock
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async unblock(sock, msg, args, from, ctx) {
    let target = null;
    const num = cleanNumber(args.join(''));
    let lidTarget = null;
    if (isValidNumber(num)) {
      // Number ko pehle onWhatsApp se resolve karo: phone JID + LID dono lo,
      // naya block signal dono mangta hai warna 400 bad-request aata hai
      try {
        const [wa] = await sock.onWhatsApp(num);
        if (wa && wa.exists === false) {
          return sock.sendMessage(from, { text: `❌ Ye number WhatsApp par nahi hai: +${num}` }, { quoted: msg });
        }
        target = [bareJid(wa?.jid), num + '@s.whatsapp.net'].find((j) => j && j.endsWith('@s.whatsapp.net'));
        lidTarget = [bareJid(wa?.lid), bareJid(wa?.jid)].find((j) => j && j.endsWith('@lid')) || null;
      } catch (e) {
        target = num + '@s.whatsapp.net';
      }
    } else if (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid')) {
      // Private chat wala user — LID chat main phone JID alt fields main hota hai
      lidTarget = [from, msg.key.remoteJidAlt, msg.key.participantAlt].map(bareJid).find((j) => j && j.endsWith('@lid')) || null;
      target = [msg.key.remoteJidAlt, msg.key.participantAlt, from].map(bareJid).find((j) => j && j.endsWith('@s.whatsapp.net')) || bareJid(from);
    } else {
      target = bareJid(quotedParticipant(msg)) || bareJid(mentionedJids(msg)[0]) || null;
      if (target && target.endsWith('@lid')) {
        lidTarget = target;
        // Reply/mention target LID hai — participantAlt/remoteJidAlt se phone JID nikalo
        const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
        const alts = [contextInfo?.participantAlt, contextInfo?.remoteJidAlt, senderIds(msg).includes(target) ? msg.key.participantAlt : null, from.endsWith('@lid') ? msg.key.remoteJidAlt : null].map(bareJid);
        target = alts.find((j) => j && j.endsWith('@s.whatsapp.net')) || target;
      }
      // Group main quoted/mentioned banda LID ho to group list se phone JID + LID nikalo
      if (target && target.endsWith('@lid') && from.endsWith('@g.us')) {
        try {
          const meta = await sock.groupMetadata(from);
          const person = meta.participants.find((p) => participantIds(p).includes(target));
          if (person) {
            lidTarget = participantIds(person).find((j) => j.endsWith('@lid')) || lidTarget;
            target = participantIds(person).find((j) => j.endsWith('@s.whatsapp.net')) || target;
          }
        } catch (e) { /* phone JID na mile to LID se hi try hoga */ }
      }
    }
    if (target && target.endsWith('@lid')) {
      // Sirf LID mila hai — signal repository mapping se phone JID lo
      lidTarget = lidTarget || target;
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(lidTarget);
        if (pn) target = bareJid(pn) || target;
      } catch (e) { /* ignore */ }
    }
    if (!target) {
      return sock.sendMessage(from, { text: `❌ Number likho, maslan ${prefixFor(ctx?.number)}unblock 923001234567 — ya kisi user ki chat main ${prefixFor(ctx?.number)}unblock likho.` }, { quoted: msg });
    }
    try {
      // Raw blocklist iq: jid=LID aur pn_jid=phone JID dono bhejo
      // (purana Baileys sirf phone bhejta hai, WhatsApp 400 bad-request deta hai)
      if (!lidTarget && target.endsWith('@s.whatsapp.net')) {
        try {
          const [wa] = await sock.onWhatsApp(target.split('@')[0]);
          lidTarget = [bareJid(wa?.lid), bareJid(wa?.jid)].find((j) => j && j.endsWith('@lid')) || null;
        } catch (e) { /* ignore */ }
      }
      if (!lidTarget && target.endsWith('@s.whatsapp.net')) {
        try {
          const lid = bareJid(await sock.signalRepository?.lidMapping?.getLIDForPN?.(target));
          if (lid && lid.endsWith('@lid')) lidTarget = lid;
        } catch (e) { /* ignore */ }
      }
      // LID na mile to phone JID dono attrs main try karo
      if (!lidTarget) {
        // LID na mile to blocklist se target ki entry dhoondh kar uska LID lo
        try {
          const list = await sock.fetchBlocklist();
          const entries = Array.isArray(list) ? list : [];
          const numPart = target.split('@')[0];
          const entry = entries.find((e) => {
            const jid = typeof e === 'string' ? e : (e?.jid || e?.attrs?.jid || e?.id || '');
            const pn = typeof e === 'string' ? '' : (e?.pn_jid || e?.attrs?.pn_jid || '');
            return jid === target || pn === target || bareJid(jid)?.split('@')[0] === numPart || bareJid(pn)?.split('@')[0] === numPart;
          });
          const entryJid = typeof entry === 'string' ? entry : (entry?.jid || entry?.attrs?.jid || entry?.id || '');
          if (entryJid.endsWith('@lid')) lidTarget = bareJid(entryJid);
        } catch (e) { /* ignore */ }
      }
      const pnJid = target.endsWith('@s.whatsapp.net') ? target : (lidTarget || target);
      // Unblock stanza sirf LID mangta hai — pn_jid bhejne par Timed Out aata hai
      await sock.query({
        tag: 'iq',
        attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'blocklist' },
        content: [{ tag: 'item', attrs: { action: 'unblock', jid: lidTarget || pnJid } }],
      });
      const label = target.endsWith('@s.whatsapp.net') ? `+${target.split('@')[0]}` : 'ye user';
      await sock.sendMessage(from, { text: `✅ Unblock ho gaya: ${label}` }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ Unblock fail: ${e.message}` }, { quoted: msg });
    }
  },

  // -------- Group commands --------

// ============================================================
// COMMAND: .tagall
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async tagall(sock, msg, args, from) {
    const ctx = await requireGroupAdmin(sock, msg, from);
    if (!ctx) return;
    const members = ctx.meta.participants.map((p) => p.id);
    const header = args.length ? args.join(' ') : '📢 *Attention everyone!*';
    const lines = members.map((id) => `@${id.split('@')[0]}`).join('\n');
    await sock.sendMessage(from, { text: `${header}\n\n${lines}`, mentions: members });
  },

// ============================================================
// COMMAND: .hidetag
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async hidetag(sock, msg, args, from) {
    const ctx = await requireGroupAdmin(sock, msg, from);
    if (!ctx) return;
    const members = ctx.meta.participants.map((p) => p.id);
    const text = args.length ? args.join(' ') : '📢';
    await sock.sendMessage(from, { text, mentions: members });
  },
  // .kick — admin kisi ke message par reply karke likhe to wo kick ho jaye.
  // Bot user admin na ho (ya likhne wala admin na ho) to koi reply nahi jayega.

// ============================================================
// COMMAND: .kick
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async kick(sock, msg, args, from) {
    if (!from.endsWith('@g.us')) return;
    try {
      const { admins } = await groupInfo(sock, from);
      const senderIsAdmin = msg.key.fromMe || anyAdmin(senderIds(msg), admins);
      if (!senderIsAdmin) return; // admin nahi — khamoshi
      if (!anyAdmin(botIds(sock), admins)) return; // bot admin nahi — koi reply nahi
      const targets = targetJids(msg, args).filter((t) => !botIds(sock).includes(bareJid(t)));
      if (!targets.length) return;
      await sock.groupParticipantsUpdate(from, targets, 'remove');
      await sock.sendMessage(from, { text: `✅ ${targets.map((t) => '@' + t.split('@')[0]).join(', ')} ko group se nikal diya.`, mentions: targets });
    } catch (e) { /* fail ho to bhi khamoshi */ }
  },

// ============================================================
// COMMAND: .add
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async add(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    const num = cleanNumber(args.join(''));
    if (!isValidNumber(num)) {
      return sock.sendMessage(from, { text: `❌ Sahi number likho, maslan ${prefixFor(ctx?.number)}add 923001234567` }, { quoted: msg });
    }
    const jid = num + '@s.whatsapp.net';
    const result = await sock.groupParticipantsUpdate(from, [jid], 'add');
    const status = result?.[0]?.status;
    if (status === '200') {
      await sock.sendMessage(from, { text: `✅ @${num} group main add ho gaya.`, mentions: [jid] });
    } else {
      await sock.sendMessage(from, { text: `⚠️ @${num} add nahi ho saka (privacy settings ho sakti hain). Invite link bhej do.`, mentions: [jid] });
    }
  },

// ============================================================
// COMMAND: .promote
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async promote(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    const targets = targetJids(msg, args);
    if (!targets.length) {
      return sock.sendMessage(from, { text: `❌ User ko tag karo ya reply karke ${prefixFor(ctx?.number)}promote likho.` }, { quoted: msg });
    }
    await sock.groupParticipantsUpdate(from, targets, 'promote');
    await sock.sendMessage(from, { text: `👑 ${targets.map((t) => '@' + t.split('@')[0]).join(', ')} ab admin hai.`, mentions: targets });
  },

// ============================================================
// COMMAND: .demote
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async demote(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    const targets = targetJids(msg, args);
    if (!targets.length) {
      return sock.sendMessage(from, { text: `❌ User ko tag karo ya reply karke ${prefixFor(ctx?.number)}demote likho.` }, { quoted: msg });
    }
    await sock.groupParticipantsUpdate(from, targets, 'demote');
    await sock.sendMessage(from, { text: `✅ ${targets.map((t) => '@' + t.split('@')[0]).join(', ')} se admin hata diya.`, mentions: targets });
  },

// ============================================================
// COMMAND: .antilink
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async antilink(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    const arg = (args[0] || '').toLowerCase();
    if (arg !== 'on' && arg !== 'off') {
      const current = groupSettings[from]?.antilink ? 'ON ✅' : 'OFF ❌';
      return sock.sendMessage(from, { text: `🔗 Antilink abhi *${current}* hai.\n${prefixFor(ctx?.number)}antilink on / ${prefixFor(ctx?.number)}antilink off` }, { quoted: msg });
    }
    groupSettings[from] = { ...(groupSettings[from] || {}), antilink: arg === 'on' };
    saveGroupSettings();
    await sock.sendMessage(from, { text: arg === 'on' ? '🔗✅ Antilink ON — ab group main link bhejne par message delete ho jayega.' : '🔗❌ Antilink OFF kar diya.' }, { quoted: msg });
  },

// ============================================================
// COMMAND: .lock
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async lock(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    try { await sock.groupSettingUpdate(from, 'announcement'); await replyText(sock, from, '*Group locked*🔒', msg); }
    catch(e){ await replyText(sock, from, '❌ Lock fail: ' + e.message, msg); }
  },

// ============================================================
// COMMAND: .unlock
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async unlock(sock, msg, args, from, ctx) {
    const gctx = await requireGroupAdmin(sock, msg, from);
    if (!gctx) return;
    try { await sock.groupSettingUpdate(from, 'not_announcement'); await replyText(sock, from, '*Group unlocked* 🔓', msg); }
    catch(e){ await replyText(sock, from, '❌ Unlock fail: ' + e.message, msg); }
  },

  // -------- AI chat (ChatGPT) --------

// ============================================================
// COMMAND: .ai
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async ai(sock, msg, args, from, ctx) {
    const question = args.join(' ').trim();
    if (!question) {
      return sock.sendMessage(from, { text: `❌ Sawal likho, maslan ${prefixFor(ctx?.number)}ai Pakistan ka capital kya hai?` }, { quoted: msg });
    }
    if (!OPENAI_API_KEY) {
      return sock.sendMessage(from, { text: '⚠️ AI abhi set nahi hai. Owner ko server par OPENAI_API_KEY lagani hogi.' }, { quoted: msg });
    }
    await sock.sendMessage(from, { text: '🤖 Soch raha hoon...' }, { quoted: msg });
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [
            { role: 'system', content: `Tum ${BOT_NAME} ho, ek helpful WhatsApp assistant. Jawab mukhtasar aur saaf do. User jis language main likhe, usi main jawab do.` },
            { role: 'user', content: question },
          ],
          max_tokens: 700,
        }),
      });
      const data = await res.json();
      const answer = data?.choices?.[0]?.message?.content;
      if (!answer) throw new Error(data?.error?.message || 'empty response');
      await sock.sendMessage(from, { text: `🤖 ${answer}` }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ AI se jawab nahi mila: ${e.message}` }, { quoted: msg });
    }
  },

  // -------- Downloader --------

// ============================================================
// COMMAND: .yt
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async yt(sock, msg, args, from, ctx) {
    await downloadYouTube(sock, msg, args, from, false, ctx);
  },

// ============================================================
// COMMAND: .yta
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async yta(sock, msg, args, from, ctx) {
    await downloadYouTube(sock, msg, args, from, true, ctx);
  },

// ============================================================
// COMMAND: .tt
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async tt(sock, msg, args, from, ctx) {
    const url = (args.join(' ').match(/https?:\/\/\S+/) || [])[0];
    if (!url || !/tiktok\.com/.test(url)) {
      return sock.sendMessage(from, { text: `❌ TikTok link do, maslan ${prefixFor(ctx?.number)}tt https://vt.tiktok.com/xxxx` }, { quoted: msg });
    }
    await sock.sendMessage(from, { text: '⏳ TikTok video download ho rahi hai...' }, { quoted: msg });
    try {
      const ttUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'; const ttApis = ['https://www.tikwm.com/api/?url=' + encodeURIComponent(url), 'https://api.princetechn.com/api/download/tiktok?apikey=prince&url=' + encodeURIComponent(url)]; let data = null, videoUrl = null;
      // TikTok APIs: main bot wala tareeqa (tikwm + fallback), safe JSON parse
      const pickVideo = (o) => { if (!o || typeof o !== 'object') return null; for (const k of ['play', 'hdplay', 'wmplay', 'video', 'noWatermark', 'nowm']) { const v = o[k]; if (typeof v === 'string' && (v.startsWith('http') || v.startsWith('/'))) return v.startsWith('/') ? 'https://www.tikwm.com' + v : v; const n = pickVideo(v); if (n) return n; } for (const v of Object.values(o)) { const n = pickVideo(v); if (n) return n; } return null; }; for (const api of ttApis) { try { const res = await fetch(api, { headers: { 'User-Agent': ttUA }, signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(12000) : undefined }); const text = (await res.text()).trim(); if (!text) continue; try { data = JSON.parse(text); } catch { continue; } videoUrl = pickVideo(data); if (videoUrl) break; } catch {} }
      if (!videoUrl) throw new Error('video nahi mili (link check karo)');
      const buffer = await fetchBuffer(videoUrl);
      if (buffer.length > MAX_DOWNLOAD_MB * 1024 * 1024) {
        return sock.sendMessage(from, { text: `⚠️ Video ${MAX_DOWNLOAD_MB}MB se bari hai, WhatsApp par nahi bheji ja sakti.` }, { quoted: msg });
      }
      await sock.sendMessage(from, { video: buffer, caption: `🎵 ${data?.data?.title || data?.result?.title || 'TikTok Video'}` }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ Maaf karo, TikTok video download nahi ho saki. Link check karke thori dair baad dobara try karo.` }, { quoted: msg });
    }
  },

  // -------- Sticker maker --------

// ============================================================
// COMMAND: .sticker
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async sticker(sock, msg, args, from, ctx) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const imageMsg = msg.message?.imageMessage || quoted?.imageMessage;
    if (!imageMsg) {
      return sock.sendMessage(from, { text: `❌ Kisi photo par reply karke ${prefixFor(ctx?.number)}sticker likho, ya photo ke caption main ${prefixFor(ctx?.number)}sticker likho.` }, { quoted: msg });
    }
    try {
      const fakeMsg = { key: msg.key, message: { imageMessage: imageMsg } };
      const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {});
      const webp = await sharp(buffer)
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp()
        .toBuffer();
      await sock.sendMessage(from, { sticker: webp }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ Sticker nahi ban saka: ${e.message}` }, { quoted: msg });
    }
  },

  // -------- Take: sticker par apna naam (pack/author) lagao --------
  // Use: sticker par reply karke .take <pack naam> ya .take <pack>|<author>

// ============================================================
// COMMAND: .take
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async take(sock, msg, args, from, ctx) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const videoMsg = quoted?.videoMessage;
    const docMsg = quoted?.documentMessage;
    if (videoMsg || docMsg) {
      const text = args.join(' ').trim();
      if (!text) return sock.sendMessage(from, { text: `Usage: video/document par reply karke ${prefixFor(ctx?.number)}take <caption ya naya naam>` }, { quoted: msg });
      try {
        const fakeMsg = { key: msg.key, message: quoted };
        const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {});
        if (videoMsg) await sock.sendMessage(from, { video: buffer, caption: text, mimetype: videoMsg.mimetype || 'video/mp4' }, { quoted: msg });
        else {
          const ext = (docMsg.fileName || '').includes('.') ? '.' + docMsg.fileName.split('.').pop() : '';
          const fileName = text.includes('.') ? text : text + ext;
          await sock.sendMessage(from, { document: buffer, fileName, mimetype: docMsg.mimetype || 'application/octet-stream', caption: text }, { quoted: msg });
        }
      } catch (e) {
        await sock.sendMessage(from, { text: `❌ Take fail: ${e.message}` }, { quoted: msg });
      }
      return;
    }
    const stickerMsg = quoted?.stickerMessage;
    const imageMsg = msg.message?.imageMessage || quoted?.imageMessage;
    if (!stickerMsg && !imageMsg) {
      return sock.sendMessage(from, { text: `❌ Kisi sticker par reply karke ${prefixFor(ctx?.number)}take <apna naam> likho.\nMaslan: ${prefixFor(ctx?.number)}take Abdullah` }, { quoted: msg });
    }
    const raw = args.join(' ').trim();
    const [packPart, authorPart] = raw.split('|').map((s) => (s || '').trim());
    const packName = packPart || BOT_NAME;
    const authorName = authorPart || OWNER_NAME;
    try {
      let webp;
      if (stickerMsg) {
        const fakeMsg = { key: msg.key, message: { stickerMessage: stickerMsg } };
        webp = await downloadMediaMessage(fakeMsg, 'buffer', {});
      } else {
        const fakeMsg = { key: msg.key, message: { imageMessage: imageMsg } };
        const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {});
        webp = await sharp(buffer)
          .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .webp()
          .toBuffer();
      }
      const branded = await addStickerExif(webp, packName, authorName);
      await sock.sendMessage(from, { sticker: branded }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(from, { text: `❌ Take fail: ${e.message}` }, { quoted: msg });
    }
  },
};

// WhatsApp sticker EXIF (pack name / author) webp main likho
async function addStickerExif(webpBuffer, packName, authorName) {
  const img = new webpmux.Image();
  await img.load(webpBuffer);
  const json = {
    'sticker-pack-id': `com.froza.bot.${Date.now()}`,
    'sticker-pack-name': packName,
    'sticker-pack-publisher': authorName,
    emojis: ['🤖'],
  };
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
  const exif = Buffer.concat([exifAttr, jsonBuffer]);
  exif.writeUIntLE(jsonBuffer.length, 14, 4);
  img.exif = exif;
  return img.save(null);
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function downloadYouTube(sock, msg, args, from, audioOnly, ctx) {
  const query = args.join(' ').trim();
  if (!query) {
    return sock.sendMessage(from, { text: `❌ Link ya video ka naam likho, maslan ${prefixFor(ctx?.number)}${audioOnly ? 'yta' : 'yt'} atif aslam song` }, { quoted: msg });
  }
  await sock.sendMessage(from, { text: '⏳ Download ho raha hai, thoda wait karo...' }, { quoted: msg });
  try {
    let url = query;
    if (!/^https?:\/\//.test(query)) {
      const results = await playdl.search(query, { limit: 1, source: { youtube: 'video' } });
      if (!results.length) throw new Error('video nahi mili');
      url = results[0].url;
    }
    const api = `https://yt-dl-api.faizankhichi.me/?url=${encodeURIComponent(url)}&format=${audioOnly ? 'mp3' : 'mp4&quality=1080'}`;
    const res = await fetch(api);
    const data = await res.json().catch(() => null);
    if (!data?.downloadUrl) throw new Error('download server busy hai, dobara try karo');
    const title = data.title && data.title !== 'Unknown' ? data.title : 'YouTube';
    if (audioOnly) {
      await sock.sendMessage(from, { audio: { url: data.downloadUrl }, mimetype: 'audio/mpeg', fileName: `${title}.mp3` }, { quoted: msg });
    } else {
      await sock.sendMessage(from, { video: { url: data.downloadUrl }, caption: `🎬 ${title}` }, { quoted: msg });
    }
  } catch (e) {
    await sock.sendMessage(from, { text: `❌ Download fail: ${e.message}` }, { quoted: msg });
  }
}

// ---------------- Owner-only commands ----------------
// Ye commands sirf OWNER_NUMBER ko chalti hain aur sirf usi ke menu main
// dikhti hain. Baqi users ke liye ye exist hi nahi kartin (koi reply nahi).

let sudoList=[];
async function loadSudo(){ try{ const col=await getMongoCol(); const d=col&&await col.findOne({_id:'sudoList'}); if(d) sudoList=d.value||[]; }catch(e){} }
async function saveSudo(){ try{ const col=await getMongoCol(); if(col) await col.updateOne({_id:'sudoList'},{$set:{value:sudoList}},{upsert:true}); }catch(e){} }
loadSudo();
loadPrefixes();
function senderNumber(msg){ const c=[msg.key.participant,msg.key.participantAlt,msg.key.remoteJid,msg.key.remoteJidAlt]; for(const j of c){ const n=String(j||'').split('@')[0].split(':')[0]; if(/^\d{7,15}$/.test(n)) return n; } return ''; }


// BGM keyword flow (Hermit plugin style): saved naam message mein aaye to audio reply
let bgmCache={};
async function loadBgms(number){ if(bgmCache[number]) return bgmCache[number]; try{ const col=await getMongoCol(); const d=col&&await col.findOne({_id:'bgmList:'+number}); bgmCache[number]=(d&&d.value)||[]; }catch(e){ bgmCache[number]=[]; } return bgmCache[number]; }
async function saveBgms(number){ try{ const col=await getMongoCol(); if(col) await col.updateOne({_id:'bgmList:'+number},{$set:{value:bgmCache[number]||[]}},{upsert:true}); }catch(e){} }
async function sendBgm(sock,from,msg,bgm){ await sock.sendMessage(from,{audio:Buffer.from(bgm.audio,'base64'),mimetype:bgm.mimetype||'audio/mpeg',ptt:true},{quoted:msg}); }

const ownerCommands = {

// ============================================================
// COMMAND: .chfollow
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async chfollow(sock, msg, args, from, ctx) {
    const link = args[0] || '';
    const match = link.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    let jid = /@newsletter$/.test(link) ? link : null;
    let name = '';
    if (!jid && match) {
      try { const meta = await sock.newsletterMetadata('invite', match[1]); jid = meta?.id; name = meta?.name || ''; } catch (e) {}
    }
    if (!jid) return sock.sendMessage(from, { text: `❌ Channel link do, maslan ${prefixFor(ctx?.number)}chfollow https://whatsapp.com/channel/0029VaXXXX` }, { quoted: msg });
    const open = [...sessions.values()].filter((e) => e.status === 'open' && e.sock);
    let done = 0;
    for (const e of open) {
      try { await e.sock.newsletterFollow(jid); done++; } catch (err) { console.error('chfollow fail', err.message, JSON.stringify(err.data||err.output||'')); if (/already|409|following/i.test(err.message||'')) done++; }
    }
    await sock.sendMessage(from, { text: `✅ *Channel followed by ${done}/${open.length} paired sessions*${name ? '\n📛 ' + name : ''}` }, { quoted: msg });
  },

  // ============================================================
  // COMMAND: .report
  // Is command ko hatana ho to is heading se lekar is command
  // ke band honay walay }, tak ka code remove kar do.
  // ============================================================
async report(sock, msg, args, from, ctx) {
    // Sirf master owner — jis session ki chat main command aaye,
    // sirf wahi session report + block karega, baqi paired users nahi.
    if (!ctx?.isOwner) return;
    const num = cleanNumber(args.join(''));
    if (!isValidNumber(num)) {
      return sock.sendMessage(from, { text: `❌ Number likho, maslan ${prefixFor(ctx?.number)}report 923001234567` }, { quoted: msg });
    }
    const pnJid = num + '@s.whatsapp.net';
    const candidates = [pnJid];
    try {
      const [wa] = await sock.onWhatsApp(num);
      if (!wa?.exists) {
        return sock.sendMessage(from, { text: `❌ Ye number WhatsApp par nahi hai: +${num}` }, { quoted: msg });
      }
      if (wa.jid && !candidates.includes(wa.jid)) candidates.push(wa.jid);
      if (wa.lid && !candidates.includes(wa.lid)) candidates.push(wa.lid);
    } catch (e) { console.error('onWhatsApp fail', e.message); }
    try {
      const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(pnJid).catch(() => null);
      if (lid && !candidates.includes(lid)) candidates.push(lid);
    } catch (e) { /* ignore */ }
    let reported = false;
    const reportErrors = [];
    const reportTargets = [...candidates].sort((a, b) => (b.endsWith('@lid') ? 1 : 0) - (a.endsWith('@lid') ? 1 : 0));
    for (const target of reportTargets) {
      try {
        if (typeof sock.reportSpam === 'function') {
          await sock.reportSpam(target);
        } else {
          await sock.query({
            tag: 'iq',
            attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'spam' },
            content: [{ tag: 'spam_list', attrs: { jid: target, spam_flow: 'chat' } }],
          });
        }
        reported = true;
        break;
      } catch (e) { reportErrors.push(`${target.split('@')[1]}: ${e.message}`); }
    }
    let blocked = false;
    const blockErrors = [];
    const lidJid = candidates.find((c) => c.endsWith('@lid'));
    if (lidJid) {
      try {
        await sock.query({
          tag: 'iq',
          attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'blocklist' },
          content: [{ tag: 'item', attrs: { action: 'block', jid: lidJid, pn_jid: pnJid } }],
        });
        blocked = true;
      } catch (e) { blockErrors.push(`lid+pn: ${e.message}`); }
    }
    if (!blocked) {
      for (const target of candidates) {
        try {
          await sock.updateBlockStatus(target, 'block');
          blocked = true;
          break;
        } catch (e) { blockErrors.push(`${target.split('@')[1]}: ${e.message}`); }
      }
    }
    let unblocked = false;
    const unblockErrors = [];
    if (blocked) {
      // Block waqai laga ya nahi, block list se confirm karo
      try {
        const list = await sock.fetchBlocklist();
        const inList = (list || []).some((j) => candidates.includes(j) || String(j).split('@')[0] === num);
        if (!inList) blockErrors.push('block list main nahi aaya');
      } catch (e) { /* verification fail ho to bhi unblock try karo */ }
      await new Promise((r) => setTimeout(r, 1000));
      if (lidJid) {
        try {
          await sock.query({
            tag: 'iq',
            attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'blocklist' },
            content: [{ tag: 'item', attrs: { action: 'unblock', jid: lidJid } }],
          });
          unblocked = true;
        } catch (e) { unblockErrors.push(`lid: ${e.message}`); }
      }
      if (!unblocked) {
        for (const target of candidates) {
          try {
            await sock.updateBlockStatus(target, 'unblock');
            unblocked = true;
            break;
          } catch (e) { unblockErrors.push(`${target.split('@')[1]}: ${e.message}`); }
        }
      }
    }
    const lines = [
      reported ? `Reported : ${num}` : `Report fail : ${num} (${reportErrors.join(' | ') || 'unknown'})`,
      blocked ? `Blocked : ${num}${blockErrors.length ? ` (${blockErrors.join(' | ')})` : ''}` : `Block fail : ${num} (${blockErrors.join(' | ') || 'unknown'})`,
      blocked ? (unblocked ? `Unblocked : ${num}` : `Unblock fail : ${num} (${unblockErrors.join(' | ') || 'unknown'})`) : null,
    ].filter(Boolean);
    await sock.sendMessage(from, { text: lines.join('\n') }, { quoted: msg });
  },
  bgm: async (sock,msg,args,from,ctx)=>{ const list=await loadBgms(ctx.number); await sock.sendMessage(from,{text:'🎵 *BGM LIST*\n'+(list.length?list.map((b,i)=>`${i+1}. ${b.name}`).join('\n'):'Koi BGM save nahi hai')+'\n\nAudio par reply karke .setbgm <naam> likho, phir koi wo naam likhe, bot/sudo ko mention kare ya @all kare to random BGM jayega.'},{quoted:msg}); },
  setbgm: async (sock,msg,args,from,ctx)=>{ const name=args.join(' ').trim().toLowerCase(); if(!name) return sock.sendMessage(from,{text:'Usage: audio par reply karke .setbgm <naam>'},{quoted:msg}); const quoted=msg.message?.extendedTextMessage?.contextInfo?.quotedMessage; const audioMsg=quoted?.audioMessage||msg.message?.audioMessage; if(!audioMsg) return sock.sendMessage(from,{text:'❌ Kisi audio par reply karke .setbgm <naam> likho.'},{quoted:msg}); try{ const fakeMsg={key:msg.key,message:quoted||msg.message}; const buffer=await downloadMediaMessage(fakeMsg,'buffer',{}); if(buffer.length>5*1024*1024) return sock.sendMessage(from,{text:'❌ Audio bohat bara hai, 5MB se chota rakho.'},{quoted:msg}); const list=await loadBgms(ctx.number); const ex=list.find(b=>b.name===name); const entry={name,audio:buffer.toString('base64'),mimetype:audioMsg.mimetype||'audio/mpeg'}; if(ex) Object.assign(ex,entry); else list.push(entry); await saveBgms(ctx.number); await sock.sendMessage(from,{text:`✅ BGM save ho gaya: *${name}*`},{quoted:msg}); }catch(e){ await sock.sendMessage(from,{text:'❌ BGM save nahi huwa: '+e.message},{quoted:msg}); } },
  getbgm: async (sock,msg,args,from,ctx)=>{ const name=args.join(' ').trim().toLowerCase(); const list=await loadBgms(ctx.number); const bgm=list.find(b=>b.name===name); if(!bgm) return sock.sendMessage(from,{text:'❌ Ye BGM nahi mila. .bgm se list dekho.'},{quoted:msg}); await sendBgm(sock,from,msg,bgm); },
  delbgm: async (sock,msg,args,from,ctx)=>{ const name=args.join(' ').trim().toLowerCase(); const list=await loadBgms(ctx.number); bgmCache[ctx.number]=list.filter(b=>b.name!==name); await saveBgms(ctx.number); await sock.sendMessage(from,{text:`✅ BGM delete: *${name}*`},{quoted:msg}); },
  chatbot: async (sock, msg, args, from) => { const a=(args[0]||'').toLowerCase(); if(a==='on') chatbotOn=true; else if(a==='off') chatbotOn=false; try{ const col=await getMongoCol(); if(col) await col.updateOne({_id:'chatbotOn'},{$set:{value:chatbotOn}},{upsert:true}); }catch(e){} await sock.sendMessage(from,{text:`🤖 *CHATBOT:* ${chatbotOn?'🟢 ON':'🔴 OFF'}\nUsage: *chatbot on* | *chatbot off*`},{quoted:msg}); },
  setsudo: async (sock,msg,args,from)=>{ const n=String(args[0]||'').replace(/\D/g,''); if(!n) return sock.sendMessage(from,{text:'Usage: .setsudo <number>'},{quoted:msg}); if(!sudoList.includes(n)) sudoList.push(n); await saveSudo(); await sock.sendMessage(from,{text:`✅ Sudo set: ${n}`},{quoted:msg}); try{ const jid=await sendToNumber(sock,n,'*ZAHREELA-MD CONNECTED ✅*'); console.log('setsudo connected msg sent',n,'via',jid); }catch(e){ console.error('setsudo connected msg error',n,e.message); } },
  delsudo: async (sock,msg,args,from)=>{ const n=String(args[0]||'').replace(/\D/g,''); sudoList=sudoList.filter(x=>x!==n); await saveSudo(); await sock.sendMessage(from,{text:`✅ Sudo remove: ${n}`},{quoted:msg}); },
  sudolist: async (sock,msg,args,from)=>{ await sock.sendMessage(from,{text:'👑 *SUDO LIST*\n'+(sudoList.length?sudoList.map((n,i)=>`${i+1}. ${n}`).join('\n'):'Koi sudo nahi hai')},{quoted:msg}); },
  // .add-promote <channel link>
  // Sab connected users channel follow karte hain, naye users bhi automatic
  async 'add-promote'(sock, msg, args, from, ctx) {
    const link = args[0] || '';
    const target = parseInt(args[1], 10);
    const match = link.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    if (!match || !target || target < 1 || target > 999) {
      return sock.sendMessage(from, { text: `❌ Sahi tareeqa: ${prefixFor(ctx?.number)}add-promote <channel link> <1-999>\nMaslan: ${prefixFor(ctx?.number)}add-promote https://whatsapp.com/channel/0029VaXXXX 100` }, { quoted: msg });
    }
    const inviteCode = match[1];
    let meta;
    try {
      meta = await sock.newsletterMetadata('invite', inviteCode);
    } catch (e) { /* neeche handle hoga */ }
    if (!meta?.id) {
      return sock.sendMessage(from, { text: '❌ Channel nahi mila, link check karo.' }, { quoted: msg });
    }
    let ch = promotedChannels.find((c) => c.jid === meta.id);
    if (!ch) {
      ch = { code: inviteCode, jid: meta.id, name: meta.name || '', target, done: 0, doneNumbers: [], completedNotified: false };
      promotedChannels.push(ch);
    } else {
      ch.target = target;
      ch.completedNotified = (ch.done || 0) >= target;
    }
    savePromotedChannels();
    const connected = [...sessions.entries()].filter(([, e]) => e.status === 'open');
    await sock.sendMessage(from, { text: `⏳ *${meta.name || 'Channel'}* — target ${target} follows. Connected users: ${connected.length}. Follow karwa raha hoon...` }, { quoted: msg });
    for (const [num, entry] of connected) {
      if ((ch.done || 0) >= target) break;
      if ((ch.doneNumbers || []).includes(num)) continue;
      try {
        await entry.sock.newsletterFollow(meta.id);
        ch.doneNumbers = ch.doneNumbers || [];
        ch.doneNumbers.push(num);
        ch.done = ch.doneNumbers.length;
        savePromotedChannels();
      } catch (e) { /* fail — quota main count nahi hoga */ }
      await new Promise((r) => setTimeout(r, 700));
    }
    if ((ch.done || 0) >= target) {
      ch.completedNotified = true;
      savePromotedChannels();
      await sock.sendMessage(from, { text: `✅ *Task Completed*\n📢 ${ch.name || 'Channel'}\n👥 ${ch.done}/${target} users ne follow kar liya hai.` }, { quoted: msg });
    } else {
      await sock.sendMessage(from, { text: `⏳ *Task Chal Raha Hai*\n📢 ${ch.name || 'Channel'}\n👥 Abhi tak: ${ch.done || 0}/${target} follows\n🔄 Jaise jaise naye users connect honge, wo automatic follow karte jayenge. ${target} pure hotay hi *Task Completed* ka message aa jayega.` }, { quoted: msg });
    }
  },

  // .get-promotion — promotion par lage sab channels ki list
  async 'get-promotion'(sock, msg, args, from) {
    if (!promotedChannels.length) {
      return sock.sendMessage(from, { text: '📢 Abhi koi channel promotion par nahi laga.' }, { quoted: msg });
    }
    const lines = promotedChannels.map((c, i) =>
      `${i + 1}. *${c.name || 'Channel'}* — ${c.done || 0}/${c.target || '∞'} follows${c.target && (c.done || 0) >= c.target ? ' ✅ Completed' : ''}\n   https://whatsapp.com/channel/${c.code}`);
    await sock.sendMessage(from, {
      text: `📢 *Promotion Channels (${promotedChannels.length})*\n\n${lines.join('\n\n')}`,
    }, { quoted: msg });
  },

  // .del-promote <channel link> — channel promotion se hatao (users unfollow nahi honge)
  async 'del-promote'(sock, msg, args, from, ctx) {
    const link = args[0] || '';
    const match = link.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    if (!match) {
      return sock.sendMessage(from, { text: `❌ Channel ka sahi link do.\nMaslan: ${prefixFor(ctx?.number)}del-promote https://whatsapp.com/channel/0029VaXXXX` }, { quoted: msg });
    }
    const inviteCode = match[1];
    const idx = promotedChannels.findIndex((c) => c.code === inviteCode);
    if (idx === -1) {
      return sock.sendMessage(from, { text: '❌ Ye channel promotion list main nahi hai.' }, { quoted: msg });
    }
    const [removed] = promotedChannels.splice(idx, 1);
    savePromotedChannels();
    await sock.sendMessage(from, {
      text: `✅ *${removed.name || 'Channel'}* promotion se hat gaya.\n👥 Jo users pehle follow kar chuke hain, wo unfollow nahi honge — bas naye users automatic follow nahi karenge.`,
    }, { quoted: msg });
  },

  // .chreact <channel post link> [emoji]
  // Sab connected users us channel post par react karte hain

// ============================================================
// COMMAND: .chreact
// Is command ko hatana ho to is heading se lekar is command
// ke band honay walay }, tak ka code remove kar do.
// ============================================================
  async chreact(sock, msg, args, from, ctx) {
    const link = args[0] || '';
    const emoji = args[1] || '❤️';
    const match = link.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)\/(\d+)/);
    if (!match) {
      return sock.sendMessage(from, { text: `❌ Channel post ka sahi link do.\nMaslan: ${prefixFor(ctx?.number)}chreact https://whatsapp.com/channel/0029VaXXXX/123` }, { quoted: msg });
    }
    const [, inviteCode, serverId] = match;
    const connected = [...sessions.entries()].filter(([, e]) => e.status === 'open');
    if (!connected.length) {
      return sock.sendMessage(from, { text: '❌ Abhi koi user connected nahi hai.' }, { quoted: msg });
    }
    await sock.sendMessage(from, { text: `⏳ ${connected.length} connected users se react karwa raha hoon ${emoji} ...` }, { quoted: msg });
    let ok = 0;
    let fail = 0;
    for (const [, entry] of connected) {
      try {
        const meta = await entry.sock.newsletterMetadata('invite', inviteCode);
        if (!meta?.id) throw new Error('channel nahi mila');
        await entry.sock.newsletterReactMessage(meta.id, serverId, emoji);
        ok++;
      } catch (e) {
        fail++;
      }
      // Rate limit se bachne ke liye halki si delay
      await new Promise((r) => setTimeout(r, 700));
    }
    await sock.sendMessage(from, {
      text: `✅ *Channel React Complete*\n${emoji} React ho gaya: ${ok} users\n❌ Fail: ${fail} users\n👥 Total connected: ${connected.length}`,
    }, { quoted: msg });
  },
};

async function lidMappingCall(sock, method, arg) {
  // Har mapping call alag safe rakho: ek fail ho to dusri check na ruke
  try { return await sock?.signalRepository?.lidMapping?.[method]?.(arg); } catch (e) { return null; }
}
// Master owner ka LID: dusry paired sessions me is session ki LID mapping nahi hoti,
// is liye onWhatsApp/Mongo se resolve karke cache karte hain. Sirf OWNER_NUMBER ka LID.
let ownerLidCache = null;
let ownerLidCacheExpiresAt = 0;
let ownerLidPromise = null;
async function saveOwnerLid(lid) {
  const jid = bareJid(lid);
  if (!jid || !jid.endsWith('@lid')) return null;
  ownerLidCache = jid;
  ownerLidCacheExpiresAt = Date.now() + 6 * 60 * 60 * 1000;
  try {
    const col = await getMongoCol();
    await col.updateOne({ _id: 'ownerLid:' + OWNER_NUMBER }, { $set: { value: jid } }, { upsert: true });
  } catch {}
  return jid;
}
async function resolveOwnerLid(sock) {
  if (Date.now() < ownerLidCacheExpiresAt) return ownerLidCache;
  if (ownerLidPromise) return ownerLidPromise;
  ownerLidPromise = (async () => {
    try {
      try {
        const col = await getMongoCol();
        const doc = await col.findOne({ _id: 'ownerLid:' + OWNER_NUMBER });
        const saved = bareJid(doc?.value);
        if (saved && saved.endsWith('@lid')) return await saveOwnerLid(saved);
      } catch {}
      try {
        const res = await Promise.race([sock.onWhatsApp(OWNER_NUMBER), new Promise((resolve) => setTimeout(() => resolve(null), 5000))]);
        const wa = Array.isArray(res) ? res[0] : res;
        const lid = [bareJid(wa?.lid), bareJid(wa?.jid)].find((j) => j && j.endsWith('@lid'));
        if (lid) return await saveOwnerLid(lid);
      } catch {}
      ownerLidCacheExpiresAt = Date.now() + 60 * 1000;
      return ownerLidCache;
    } finally {
      ownerLidPromise = null;
    }
  })();
  return ownerLidPromise;
}
async function senderPhoneNumbers(sock, msg) {
  // Sender aksar LID (@lid) se aata hai, phone Alt fields main hota hai —
  // participantAlt, remoteJidAlt, participant, remoteJid sab check karo
  const candidates = [
    msg.key.participantAlt,
    msg.key.remoteJidAlt,
    msg.key.participantPn,
    msg.key.remoteJidPn,
    msg.key.participant,
    msg.key.remoteJid,
  ].map(bareJid).filter(Boolean);
  const numbers = new Set();
  for (const jid of candidates) {
    if (jid.endsWith('@s.whatsapp.net')) numbers.add(jid.split('@')[0]);
  }
  for (const jid of candidates) {
    if (!jid.endsWith('@lid')) continue;
    // Sirf LID mila hai — signal repository mapping se phone number lo
    const pn = await lidMappingCall(sock, 'getPNForLID', jid);
    const pnJid = bareJid(pn);
    if (pnJid && pnJid.endsWith('@s.whatsapp.net')) numbers.add(pnJid.split('@')[0]);
    else if (pn && isValidNumber(cleanNumber(pn))) numbers.add(cleanNumber(pn));
  }
  return { candidates, numbers: [...numbers] };
}
async function isOwnerOrSudoMessage(number, msg, sock) {
  if (msg.key.fromMe) {
    // Sirf master owner ke apny session se uska LID Mongo me save karo,
    // taake dusry paired sessions wahi LID pehchan saken. Paired user owner nahi banta.
    if (number === OWNER_NUMBER) {
      const ownLid = [sock?.user?.lid, msg.key.participant, msg.key.participantAlt].map(bareJid).find((j) => j && j.endsWith('@lid'));
      if (ownLid && ownLid !== ownerLidCache) await saveOwnerLid(ownLid);
      else if (!ownLid) await resolveOwnerLid(sock);
    }
    return { isOwner: number === OWNER_NUMBER, isSudo: sudoList.includes(number), numbers: [number] };
  }
  const { candidates, numbers } = await senderPhoneNumbers(sock, msg);
  let isOwner = numbers.includes(OWNER_NUMBER);
  let isSudo = numbers.some((n) => sudoList.includes(n));
  if (!isOwner) {
    // Dusry paired user ke session me owner ke LID ki mapping nahi hoti:
    // resolve kiya hua master owner LID sender LID se compare karo.
    const senderLids = candidates.filter((j) => j.endsWith('@lid'));
    if (senderLids.length) {
      const ownerLid = await resolveOwnerLid(sock);
      if (ownerLid && senderLids.includes(ownerLid)) isOwner = true;
    }
  }
  if (!isOwner || !isSudo) {
    // Phone na mile to owner/sudo number ki LID se sender LID mila kar dekho
    const wanted = [...(isOwner ? [] : [OWNER_NUMBER]), ...(isSudo ? [] : sudoList)];
    for (const num of wanted) {
      const lid = await lidMappingCall(sock, 'getLIDForPN', num + '@s.whatsapp.net');
      const lidJid = bareJid(lid) || (lid && cleanNumber(lid) ? cleanNumber(lid) + '@lid' : null);
      if (lidJid && candidates.includes(lidJid)) {
        if (num === OWNER_NUMBER) isOwner = true;
        else isSudo = true;
      }
    }
  }
  return { isOwner, isSudo, numbers };
}
async function isOwnerMessage(number, msg, sock) {
  return (await isOwnerOrSudoMessage(number, msg, sock)).isOwner;
}
let chatbotOn = true;
(async()=>{ try{ const col=await getMongoCol(); const d=col&&await col.findOne({_id:'chatbotOn'}); if(d) chatbotOn=!!d.value; }catch(e){} })();
const chatbotHistory = new Map();
const chatbotQueues = new Map();
async function chatbotReply(q, chatKey) {
  const prev = chatbotQueues.get(chatKey) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => chatbotReplyInner(q, chatKey));
  chatbotQueues.set(chatKey, run.catch(() => {}));
  return run;
}
async function chatbotReplyInner(q, chatKey) {
  const key = String(process.env.GEMINI_API_KEY || '').trim();
  if (!key) throw new Error('GEMINI_API_KEY nahi hai');
  const persona = 'Tum Mr Abdullah ki taraf se set kiya gaya AI MODEL ho. Normal bande ki tarah baat karo, usi zaban mein jawab do jis mein user likhe. Sirf Salam ya Assalamualaikum par Walaikum Assalam bolo. Hello, Hi ya Hey par Hello ya Hi se hi jawab do, Walaikum Assalam bilkul mat bolo. Har naye message ka jawab usi message ke hisab se do, purani baat cheet ki wajah se salam ka jawab mat do. Haal chaal natural tareeqe se karo, lekin har message ke neeche ye bilkul na poochho ke koi kaam tha, hansi mazak ke liye message kiya, kis liye message kiya ya kesy madad kar sakta hoon. Kaam ya madad ka sawal bar bar nahi karna. Agar koi baat kar raha hai to normal bande ki tarah usi baat ko aage badhao aur baat karte raho. Kaam ki baat sirf tab karo jab user khud kaam ya madad ki baat kare. Agar baat sirf Mr Abdullah ke liye ho to batao main AI MODEL hoon, Abdullah yahan nahi hai, intezar karna hoga. Kab wapis aayenge poochhe to bolo main nahi janta lekin jaldi free ho kar baat kar lenge. Konsa AI model poochhe to mana kar do personal details share karne ki ijazat nahi. Mr Abdullah website developer hai, service mil sakti hai, deal woh khud karega. Illegal kaam par mana kar do.';
  const hist = chatbotHistory.get(chatKey) || [];
  let res; for(let i=0;i<3;i++){ res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent', {method:'POST', headers:{'x-goog-api-key':key,'Content-Type':'application/json'}, body: JSON.stringify({systemInstruction:{parts:[{text:persona}]}, contents:[...hist.map(h=>({role:h.role,parts:[{text:h.text}]})),{role:'user',parts:[{text:q}]}], generationConfig:{temperature:0.8,maxOutputTokens:500}})}); if(res.ok||res.status!==503) break; await new Promise(r=>setTimeout(r,2000)); }
  const data = await res.json().catch(()=>({}));
  if (!res.ok) { console.error('Gemini error', res.status, JSON.stringify(data).slice(0,300)); throw new Error('Gemini '+res.status); }
  const ans = (data.candidates?.[0]?.content?.parts||[]).map(x=>x.text||'').join('').trim();
  if (!ans) throw new Error('Gemini khaali jawab');
  hist.push({role:'user',text:q},{role:'model',text:ans}); while(hist.length>12) hist.splice(0,2); chatbotHistory.set(chatKey,hist);
  return ans;
}

async function handleMessage(number, sock, msg) {
  if (!msg.message) return;
  const from = msg.key.remoteJid;
  if (!from || from === 'status@broadcast') return;

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    msg.message.imageMessage?.caption ||
    msg.message.videoMessage?.caption ||
    '';

  const trimmed = text.trim();

  // Antilink: delete link messages from non-admins in protected groups
  if (from.endsWith('@g.us') && groupSettings[from]?.antilink && !msg.key.fromMe) {
    const linkRegex = /(https?:\/\/|www\.|chat\.whatsapp\.com|wa\.me\/)/i;
    if (linkRegex.test(trimmed)) {
      try {
        const { admins } = await groupInfo(sock, from);
        const sender = senderJid(msg);
        if (!anyAdmin(senderIds(msg), admins) && anyAdmin(botIds(sock), admins)) {
          await sock.sendMessage(from, { delete: msg.key });
          await sock.sendMessage(from, {
            text: `⚠️ @${sender.split('@')[0]} is group main links allowed nahi hain!`,
            mentions: [sender],
          });
          return;
        }
      } catch (e) { /* if check fails, let the message pass */ }
    }
  }


  console.log('msg', number, from, msg.key.fromMe, trimmed.slice(0,50));
  // BGM keyword / @all trigger
  if (!msg.key.fromMe && trimmed) {
    const fw = trimmed.replace(/^\./,'').split(/\s+/)[0].toLowerCase();
    if (!['bgm','setbgm','getbgm','delbgm'].includes(fw)) {
      try {
        const list = await loadBgms(number);
        const low = trimmed.toLowerCase();
        let hit = list.find(b => new RegExp('(^|\\W)'+b.name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(\\W|$)').test(low));
        if (!hit && list.length) {
          const targets = new Set([number, OWNER_NUMBER, ...sudoList, String(sock.user?.id||'').split('@')[0].split(':')[0], String(sock.user?.lid||'').split('@')[0].split(':')[0]].filter(Boolean));
          const mentioned = mentionedJids(msg).some(j => targets.has(String(j).split('@')[0].split(':')[0]));
          if (mentioned || /(^|\W)@all(\W|$)/.test(low)) hit = list[Math.floor(Math.random()*list.length)];
        }
        if (hit) { await sendBgm(sock, from, msg, hit); return; }
      } catch(e) { console.error('bgm trigger error', e.message); }
    }
  }

  const sessionPrefix = prefixFor(number);
  const firstWord = trimmed.replace(/^\./,'').split(/\s+/)[0].toLowerCase();
  if (chatbotOn && number === OWNER_NUMBER && !msg.key.fromMe && trimmed && !(sessionPrefix!=='' && trimmed.startsWith(sessionPrefix)) && !commands[firstWord] && !ownerCommands[firstWord]) {
    const isGroup = from.endsWith('@g.us');
    const mentioned = (msg.message.extendedTextMessage?.contextInfo?.mentionedJid||[]).some(j=>String(j).split('@')[0].split(':')[0]===number) || trimmed.includes('@'+number);
    if (true) {
      try { const senderKey = msg.key.participantAlt || msg.key.remoteJidAlt || msg.key.participant || msg.key.remoteJid || from; console.log('chatbot', from, senderKey); const ans = await chatbotReply(trimmed.replace('@'+number,'').trim(), from + '|' + senderKey); await sock.sendMessage(from,{text:ans},{quoted:msg}); }
      catch(e){ console.error('chatbot error', e.message); await sock.sendMessage(from,{text:'Main *Mr Abdullah* ki trf se set kiya gya *AI MODEL* hoon Jo baqi kamo ma uski madad kr skta hoon lekin is bat ka jwab nahi de skta to apko *Mr Abdullah* k wapis any tk ka intzar krna hoga'},{quoted:msg}); }
      return;
    }
  }
  const hasPrefix = sessionPrefix==='' ? true : trimmed.startsWith(sessionPrefix);
  const body = sessionPrefix==='' ? trimmed.replace(/^\./,'') : (hasPrefix ? trimmed.slice(sessionPrefix.length) : '');
  if(!body) return;
  const [rawCmd, ...args] = body.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();
  const identity = await isOwnerOrSudoMessage(number, msg, sock);
  const ctx = { number, isOwner: identity.isOwner, isSudo: identity.isSudo, senderNumbers: identity.numbers };
  if (ownerCommands[cmd]) {
    // Sirf master owner (OWNER_NUMBER) chala sakta hai; paired/sudo user bhi owner nahi. LID sender ka phone isOwnerOrSudoMessage me resolve hota hai.
    if (!ctx.isOwner) { await sock.sendMessage(from, { text: 'You are Not an owner 🔒' }, { quoted: msg }); return; }
    await ownerCommands[cmd](sock, msg, args, from, ctx);
    return;
  }
  const handler = commands[cmd];
  if (handler) await handler(sock, msg, args, from, ctx);
}

// ---------------- Web dashboard ----------------

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// POST /pair  { number: "923001234567" }  -> { code: "ABCD1234" } or { status: "open" }
app.post('/pair', async (req, res) => {
  const number = cleanNumber(req.body.number);
  if (!isValidNumber(number)) {
    return res.status(400).json({ error: 'Sahi number likho country code ke sath, maslan 923001234567' });
  }
  try {
    const entry = await startSession(number);
    if (entry.status === 'open') {
      return res.json({ status: 'open', message: 'Ye number pehle se connected hai ✅' });
    }
    // Wait briefly for the pairing code to be generated
    for (let i = 0; i < 10 && !entry.pairingCode && entry.status !== 'open'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (entry.pairingCode) return res.json({ code: entry.pairingCode });
    if (entry.status === 'open') return res.json({ status: 'open' });
    return res.status(500).json({ error: 'Pairing code nahi ban saka, dobara try karo' });
  } catch (e) {
    console.error('pair error:', e);
    return res.status(500).json({ error: 'Server error, dobara try karo' });
  }
});

// GET /status/:number -> { status: 'open'|'connecting'|'closed'|'none' }
app.get('/status/:number', (req, res) => {
  const number = cleanNumber(req.params.number);
  const entry = sessions.get(number);
  res.json({ status: entry ? entry.status : 'none' });
});

// GET /stats -> how many numbers are connected right now
app.get('/stats', (req, res) => {
  let open = 0;
  for (const e of sessions.values()) if (e.status === 'open') open++;
  res.json({ connected: open, total: sessions.size });
});

app.listen(PORT, async () => {
  console.log(`${BOT_NAME} dashboard running on port ${PORT}`);
  await loadPrefixes();
  // Reconnect previously paired numbers
  try {
    let dirs = fs.readdirSync(SESSIONS_DIR).filter((d) => isValidNumber(d)); try{ const col=await getMongoCol(); if(col){ const docs=await col.find({_id:/:creds$/}).toArray(); dirs=[...new Set([...dirs,...docs.map(d=>d._id.split(':')[0])])]; } }catch(e){ console.error('mongo restore error', e.message); }
    console.log('restore dirs', dirs);
    for (const number of dirs) {
      console.log(`Reconnecting ${number}...`);
      startSession(number).catch(console.error);
    }
  } catch (e) { console.error('restore error', e.message); }
});
