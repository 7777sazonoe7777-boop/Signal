const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DEFAULT_ROOM = 'cy-4371';
const PUBLIC_ROOMS = new Set([DEFAULT_ROOM, 'hc-node', 'ma-club']);
const DEFAULT_TEXT_CHANNELS = ['игровая-комната', 'общий', 'знакомства', 'музыка'];
const DEFAULT_VOICE_CHANNELS = ['Ночной эфир'];
const MAX_HISTORY = 500, MAX_CHANNELS = 40, MAX_SERVERS = 100, MAX_MEMBERS = 500, MAX_FRIENDS = 200;
const MAX_BODY = 8 * 1024 * 1024, CODE_TTL_MS = 10 * 60 * 1000, ONLINE_TTL_MS = 60000;

const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
let telegramBotUsername = '', tgUpdateOffset = 0;

const serversMeta = Object.create(null), rooms = Object.create(null);
const tgCodes = Object.create(null), pendingTgTokens = Object.create(null), deviceLinkCodes = Object.create(null);
const users = Object.create(null), pidToUid = Object.create(null), userLastSeen = Object.create(null);
const tgIdToUid = Object.create(null), nickToUid = Object.create(null), members = Object.create(null);
let clients = [];
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const SEXUAL_RX = [/порн/i, /секс/i, /эротик/i, /интим/i, /хентай/i, /минет/i, /трах/i, /шлюх/i, /проститут/i, /сиськ/i, /вагин/i, /член/i, /голая/i, /голые/i, /обнажен/i, /porn/i, /nsfw/i, /xxx/i, /hentai/i, /onlyfans/i, /xvideos/i, /pornhub/i, /rule34/i, /nude/i, /boobs/i, /pussy/i, /dick/i];
const GORE_RX = [/расчлен/i, /кишки/i, /труп/i, /казнь/i, /пытк/i, /убийств/i, /самоубийств/i, /суицид/i, /резня/i, /кровопролит/i, /увечь/i, /жесть/i, /насили/i, /террор/i, /gore/i, /liveleak/i, /bestgore/i, /behead/i, /torture/i, /suicide/i, /murder/i];

const detectFlags = t => ({ sexual: SEXUAL_RX.some(r => r.test(String(t || ''))), gore: GORE_RX.some(r => r.test(String(t || ''))) });
const pidOf = uid => crypto.createHash('sha256').update(uid).digest('hex').slice(0, 10);
const uidFromTgId = id => crypto.createHash('sha256').update('signal-tg:' + String(id)).digest('hex').slice(0, 32);
const validUid = v => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
const validPid = v => typeof v === 'string' && /^[a-f0-9]{10}$/.test(v);
const pidList = a => Array.isArray(a) ? Array.from(new Set(a.filter(validPid))).slice(0, MAX_FRIENDS) : [];
const safeRoom = v => /^[\p{L}\p{N}_-]{1,32}$/u.test(String(v || '').trim()) ? String(v).trim() : DEFAULT_ROOM;
const roomList = a => Array.isArray(a) ? Array.from(new Set(a.filter(r => safeRoom(r) === r))).slice(0, MAX_SERVERS) : [];
const cleanChannelName = v => { const s = String(v || '').trim().replace(/\s+/g, '-').slice(0, 28); return /^[\p{L}\p{N}_-]{1,28}$/u.test(s) ? s : ''; };
const cleanNick = v => String(v || '').trim().slice(0, 24) || 'Гость';
const cleanText = (v, m = 160) => String(v || '').trim().slice(0, m);
const cleanColor = (v, def) => /^#[0-9a-fA-F]{6}$/.test(String(v || '').trim()) ? String(v).trim() : def;
const cleanPresence = v => ['online', 'idle', 'dnd', 'invisible'].includes(String(v || '').trim()) ? String(v).trim() : 'online';
const cleanImgData = (v, maxLen = 550000) => {
  const s = String(v || '').trim();
  return (s && (s.startsWith('data:image/') || s.startsWith('https://') || s.startsWith('/')) && s.length <= maxLen) ? s : '';
};

function defaultRoles() {
  return [
    { id: 'admin', name: 'Администратор', color: '#ff2a85', perms: { admin: true, manageServer: true, manageChannels: true, manageRoles: true } },
    { id: 'mod', name: 'Модератор', color: '#00f0ff', perms: { admin: false, manageServer: false, manageChannels: true, manageRoles: false } },
    { id: 'member', name: 'Участник', color: '#b4cde0', perms: { admin: false, manageServer: false, manageChannels: false, manageRoles: false } }
  ];
}

function hashPassword(pw, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return s + ':' + crypto.scryptSync(String(pw), s, 32).toString('hex');
}
function verifyPassword(pw, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const parts = stored.split(':');
  const test = crypto.scryptSync(String(pw), parts[0], 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(parts[1], 'hex'), Buffer.from(test, 'hex'));
}

function ensureServer(room, name, desc, icon, ownerUid) {
  const r = safeRoom(room);
  if (!serversMeta[r]) {
    const title = String(name || (r === DEFAULT_ROOM ? 'Ночной клуб' : r)).trim().slice(0, 28) || r;
    serversMeta[r] = {
      id: r, name: title,
      icon: String(icon || title.slice(0, 2)).trim().toUpperCase().slice(0, 3) || 'GK',
      desc: String(desc || 'Игры, идеи и разговоры после полуночи').trim().slice(0, 80),
      ownerUid: ownerUid || '',
      textChannels: DEFAULT_TEXT_CHANNELS.slice(),
      voiceChannels: DEFAULT_VOICE_CHANNELS.slice(),
      roles: defaultRoles(),
      memberRoles: Object.create(null)
    };
  }
  if (!Array.isArray(serversMeta[r].roles) || !serversMeta[r].roles.length) serversMeta[r].roles = defaultRoles();
  if (!serversMeta[r].memberRoles || typeof serversMeta[r].memberRoles !== 'object') serversMeta[r].memberRoles = Object.create(null);
  if (!rooms[r]) rooms[r] = Object.create(null);
  serversMeta[r].textChannels.forEach(ch => { if (!rooms[r][ch]) rooms[r][ch] = []; });
  return serversMeta[r];
}

function hasServerPerm(room, uid, perm) {
  const meta = ensureServer(room);
  const u = users[uid];
  if (!u || !u.verified) return false;
  if (!meta.ownerUid) { meta.ownerUid = uid; meta.memberRoles[u.pid] = ['admin']; scheduleSave(); }
  if (meta.ownerUid === uid) return true;
  const rIds = meta.memberRoles[u.pid] || [];
  return rIds.some(rid => {
    const role = (meta.roles || []).find(x => x.id === rid);
    return role && role.perms && (role.perms.admin || role.perms[perm]);
  });
}

function getRoom(r) { ensureServer(r); return rooms[r]; }
function safeChannel(r, c) { const m = ensureServer(r); return m.textChannels.includes(String(c || '').trim()) ? String(c).trim() : m.textChannels[0]; }
function safeVoiceChannel(r, c) {
  const s = String(c || '').trim();
  if (s.startsWith('__dm__')) return s.slice(0, 64);
  const m = ensureServer(r);
  return m.voiceChannels.includes(s) ? s : String(s || m.voiceChannels[0]).trim().slice(0, 40);
}

ensureServer(DEFAULT_ROOM, 'Ночной клуб', 'Игры, идеи и разговоры после полуночи', 'НК');
ensureServer('hc-node', 'Кибер Узел', 'Технологии, код и ночные эфиры', 'HC');
ensureServer('ma-club', 'Мастерская', 'Музыка, творчество и совместные проекты', 'MA');
if (!rooms[DEFAULT_ROOM]['игровая-комната'].length) {
  rooms[DEFAULT_ROOM]['игровая-комната'].push({
    author: 'СИСТЕМА GEEK', time: '00:00',
    text: 'Добро пожаловать в GEEK // CYBER.NET! Приватные серверы, самореанимация, стабильные звонки и анимированные рамки активны.'
  });
}

async function tgApi(method, body) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  const res = await fetch('https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(35000)
  });
  return res.json();
}

function generateTgCode(tgId, firstName, username) {
  Object.keys(tgCodes).forEach(k => { if (tgCodes[k].tgId === String(tgId) || tgCodes[k].expires < Date.now()) delete tgCodes[k]; });
  const code = Math.floor(1000 + Math.random() * 9000).toString();
  tgCodes[code] = { tgId: String(tgId), firstName: String(firstName || '').trim(), username: String(username || '').trim(), expires: Date.now() + CODE_TTL_MS };
  return code;
}

async function startTelegramBotPolling() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    await tgApi('deleteWebhook', { drop_pending_updates: false });
    const me = await tgApi('getMe', {});
    if (me && me.ok && me.result) telegramBotUsername = me.result.username || '';
  } catch (e) { return; }
  (async function loop() {
    while (true) {
      try {
        const d = await tgApi('getUpdates', { offset: tgUpdateOffset, timeout: 25, allowed_updates: ['message'] });
        if (d && d.ok && Array.isArray(d.result)) {
          for (const u of d.result) {
            tgUpdateOffset = u.update_id + 1;
            const m = u.message;
            if (!m || !m.from || !m.chat) continue;
            const tgId = String(m.from.id), firstName = String(m.from.first_name || m.from.username || 'Странник'), username = String(m.from.username || '');
            const code = generateTgCode(tgId, firstName, username);
            const txt = String(m.text || '').trim();
            if (txt.startsWith('/start')) {
              const p = (txt.split(/\s+/)[1] || '');
              if (p.startsWith('auth_')) {
                const pend = pendingTgTokens[p.slice(5)];
                if (pend && pend.expires > Date.now()) pend.completed = { tgId, firstName, username, code };
              }
            }
            await tgApi('sendMessage', { chat_id: m.chat.id, parse_mode: 'Markdown', text: '⚡ *GEEK // CYBER.NET*\n\n✅ Аккаунт подтверждён!\n🔑 Код: *' + code + '*' }).catch(() => {});
          }
        }
      } catch (e) { await new Promise(r => setTimeout(r, 3000)); }
    }
  })();
}

const REDIS_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');
const USE_REDIS = !!(REDIS_URL && REDIS_TOKEN);
const KEY = 'signal:';
const dirtyRooms = new Set();
let loaded = false, saveTimer = null, saving = false, resave = false;

async function redis(cmds) {
  const res = await fetch(REDIS_URL + '/pipeline', {
    method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds), signal: AbortSignal.timeout(8000)
  });
  const data = await res.json();
  return data.map(x => x.result);
}

function usersPart() {
  const o = {};
  Object.keys(users).forEach(uid => { if (users[uid] && users[uid].verified) o[uid] = Object.assign({}, users[uid]); });
  return o;
}

function scheduleSave(room) {
  if (room) dirtyRooms.add(room);
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 500);
}

async function saveNow() {
  if (!loaded) return;
  if (saving) { resave = true; return; }
  saving = true;
  try {
    if (USE_REDIS) {
      const rs = Array.from(dirtyRooms); dirtyRooms.clear();
      const cmds = [['SET', KEY + 'users', JSON.stringify(usersPart())], ['SET', KEY + 'members', JSON.stringify(members)], ['SET', KEY + 'rooms', JSON.stringify(Object.keys(rooms))], ['SET', KEY + 'servers', JSON.stringify(serversMeta)]];
      rs.forEach(r => { if (rooms[r]) cmds.push(['SET', KEY + 'msg:' + r, JSON.stringify(rooms[r])]); });
      await redis(cmds);
    } else {
      fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify({ users: usersPart(), members, servers: serversMeta, messages: rooms }));
      fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
    }
  } catch (e) {} finally {
    saving = false;
    if (resave) { resave = false; scheduleSave(); }
  }
}

function applyData(d) {
  if (!d || typeof d !== 'object') return;
  Object.keys(d.servers || {}).forEach(r => {
    if (safeRoom(r) !== r) return;
    const sm = d.servers[r] || {}, meta = ensureServer(r, sm.name, sm.desc, sm.icon, sm.ownerUid);
    if (sm.name) meta.name = String(sm.name).trim().slice(0, 28);
    if (sm.desc !== undefined) meta.desc = String(sm.desc).trim().slice(0, 80);
    if (sm.icon) meta.icon = String(sm.icon).trim().toUpperCase().slice(0, 3);
    if (sm.ownerUid) meta.ownerUid = String(sm.ownerUid);
    if (Array.isArray(sm.roles) && sm.roles.length) meta.roles = sm.roles;
    if (sm.memberRoles && typeof sm.memberRoles === 'object') meta.memberRoles = Object.assign(Object.create(null), sm.memberRoles);
    if (Array.isArray(sm.textChannels) && sm.textChannels.length) meta.textChannels = Array.from(new Set(sm.textChannels.map(cleanChannelName).filter(Boolean))).slice(0, MAX_CHANNELS);
    if (Array.isArray(sm.voiceChannels) && sm.voiceChannels.length) {
      const cleanV = sm.voiceChannels.map(v => String(v || '').trim().slice(0, 28)).filter(Boolean);
      meta.voiceChannels = Array.from(new Set(cleanV)).slice(0, MAX_CHANNELS);
    }
    meta.textChannels.forEach(ch => { if (!rooms[r][ch]) rooms[r][ch] = []; });
  });
  Object.keys(d.users || {}).forEach(uid => {
    if (!validUid(uid)) return;
    const u = d.users[uid] || {};
    if (!u.verified && String(u.nick || '').startsWith('Гость_')) return;
    const ex = users[uid] || {}, nick = cleanNick(u.nick || ex.nick);
    users[uid] = {
      pid: validPid(u.pid) ? u.pid : (ex.pid || pidOf(uid)), nick,
      tgId: String(u.tgId || ex.tgId || '').trim(), tgUsername: String(u.tgUsername || ex.tgUsername || '').trim(),
      passHash: String(u.passHash || ex.passHash || ''), verified: true,
      bio: cleanText(u.bio !== undefined ? u.bio : ex.bio, 220), interests: cleanText(u.interests !== undefined ? u.interests : ex.interests, 160),
      customStatus: cleanText(u.customStatus !== undefined ? u.customStatus : ex.customStatus, 60), presence: cleanPresence(u.presence || ex.presence),
      bannerColor: cleanColor(u.bannerColor || ex.bannerColor, '#00f0ff'), avatarColor: cleanColor(u.avatarColor || ex.avatarColor, '#3b82f6'),
      avatarImg: cleanImgData(u.avatarImg !== undefined ? u.avatarImg : ex.avatarImg),
      bannerImg: cleanImgData(u.bannerImg !== undefined ? u.bannerImg : ex.bannerImg),
      friends: pidList([].concat(ex.friends || [], u.friends || [])), incoming: pidList([].concat(ex.incoming || [], u.incoming || [])),
      outgoing: pidList([].concat(ex.outgoing || [], u.outgoing || [])), servers: roomList([].concat(ex.servers || [], u.servers || []))
    };
    pidToUid[users[uid].pid] = uid;
    if (users[uid].tgId) tgIdToUid[users[uid].tgId] = uid;
    if (nick) nickToUid[nick.toLowerCase()] = uid;
  });
  Object.keys(d.members || {}).forEach(r => {
    if (safeRoom(r) !== r || !Array.isArray(d.members[r])) return;
    ensureServer(r);
    const cur = members[r] || (members[r] = []);
    d.members[r].filter(u => validUid(u) && users[u] && users[u].verified).forEach(u => { if (!cur.includes(u) && cur.length < MAX_MEMBERS) cur.push(u); });
  });
  Object.keys(d.messages || {}).forEach(r => {
    if (safeRoom(r) !== r || !d.messages[r]) return;
    const meta = ensureServer(r), rm = getRoom(r);
    Object.keys(d.messages[r]).forEach(ch => {
      const c = cleanChannelName(ch);
      if (!c || !Array.isArray(d.messages[r][ch])) return;
      if (!c.startsWith('dm_') && !meta.textChannels.includes(c) && meta.textChannels.length < MAX_CHANNELS) meta.textChannels.push(c);
      const exList = rm[c] || [], seen = new Set(exList.map(m => m.author + '|' + m.time + '|' + String(m.text || '').slice(0, 120)));
      d.messages[r][ch].slice(-MAX_HISTORY).forEach(m => {
        const cm = { author: String(m.author || '').slice(0, 24), time: String(m.time || '').slice(0, 5), text: String(m.text || '').slice(0, 600000) };
        cm.flags = detectFlags(cm.text.length < 2000 ? cm.text : '');
        const k = cm.author + '|' + cm.time + '|' + cm.text.slice(0, 120);
        if (cm.text && !seen.has(k)) { seen.add(k); exList.push(cm); }
      });
      rm[c] = exList.slice(-MAX_HISTORY);
    });
  });
}

async function loadData() {
  if (USE_REDIS) {
    const first = await redis([['GET', KEY + 'users'], ['GET', KEY + 'members'], ['GET', KEY + 'rooms'], ['GET', KEY + 'servers']]);
    const rNames = (first[2] ? JSON.parse(first[2]) : []).filter(n => safeRoom(n) === n);
    const msgs = rNames.length ? await redis(rNames.map(n => ['GET', KEY + 'msg:' + n])) : [];
    const messages = {}; rNames.forEach((n, i) => { if (msgs[i]) messages[n] = JSON.parse(msgs[i]); });
    applyData({ users: first[0] ? JSON.parse(first[0]) : {}, members: first[1] ? JSON.parse(first[1]) : {}, servers: first[3] ? JSON.parse(first[3]) : {}, messages });
  } else if (fs.existsSync(DATA_FILE)) {
    applyData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  }
  loaded = true;
}

function ensureUser(uid, nick, ver) {
  let u = users[uid]; const n = cleanNick(nick);
  if (!u) {
    if (!ver) return { pid: pidOf(uid), nick: n, verified: false, bio: '', interests: '', customStatus: '', presence: 'online', bannerColor: '#00f0ff', avatarColor: '#3b82f6', avatarImg: '', bannerImg: '', friends: [], incoming: [], outgoing: [], servers: [] };
    u = users[uid] = { pid: pidOf(uid), nick: n, tgId: '', tgUsername: '', passHash: '', verified: true, bio: '', interests: '', customStatus: '', presence: 'online', bannerColor: '#00f0ff', avatarColor: '#3b82f6', avatarImg: '', bannerImg: '', friends: [], incoming: [], outgoing: [], servers: [] };
    pidToUid[u.pid] = uid; nickToUid[n.toLowerCase()] = uid; scheduleSave();
  } else if (ver && !u.verified) {
    u.verified = true; nickToUid[u.nick.toLowerCase()] = uid; scheduleSave();
  }
  return u;
}

function addMember(room, uid) {
  if (!users[uid] || !users[uid].verified) return;
  const r = safeRoom(room), arr = members[r] || (members[r] = []);
  if (!arr.includes(uid) && arr.length < MAX_MEMBERS) { arr.push(uid); scheduleSave(); }
  if (!users[uid].servers.includes(r)) { users[uid].servers.push(r); scheduleSave(); }
}

function restoreClientVault(v) {
  if (!v || typeof v !== 'object' || !validUid(v.uid) || !users[v.uid] || !users[v.uid].verified) return false;
  const me = users[v.uid];
  if (v.profile) {
    if (!me.bio && v.profile.bio) me.bio = cleanText(v.profile.bio, 220);
    if (!me.interests && v.profile.interests) me.interests = cleanText(v.profile.interests, 160);
    if (!me.customStatus && v.profile.customStatus) me.customStatus = cleanText(v.profile.customStatus, 60);
    if (!me.avatarImg && v.profile.avatarImg) me.avatarImg = cleanImgData(v.profile.avatarImg);
    if (!me.bannerImg && v.profile.bannerImg) me.bannerImg = cleanImgData(v.profile.bannerImg);
  }
  if (Array.isArray(v.friends) && !me.friends.length) {
    me.friends = pidList(v.friends.map(f => typeof f === 'string' ? f : (f && f.pid)));
  }
  if (Array.isArray(v.servers)) { const so = {}; v.servers.forEach(s => { if (s && s.id) so[s.id] = s; }); applyData({ servers: so }); }
  if (v.messages) applyData({ messages: v.messages });
  scheduleSave();
  return true;
}

function mergeAccount(prevUid, finalUid, nick, tgId, tgUsername, passHash) {
  const prev = (prevUid && users[prevUid]) ? users[prevUid] : {}, ex = users[finalUid] || {};
  const u = users[finalUid] = {
    pid: ex.pid || pidOf(finalUid), nick: cleanNick(ex.nick || nick || prev.nick),
    tgId: tgId || ex.tgId || prev.tgId || '', tgUsername: tgUsername || ex.tgUsername || prev.tgUsername || '',
    passHash: passHash || ex.passHash || prev.passHash || '', verified: true,
    bio: ex.bio || prev.bio || '', interests: ex.interests || prev.interests || '',
    customStatus: ex.customStatus || prev.customStatus || '', presence: ex.presence || prev.presence || 'online',
    bannerColor: ex.bannerColor || prev.bannerColor || '#00f0ff', avatarColor: ex.avatarColor || prev.avatarColor || '#3b82f6',
    avatarImg: ex.avatarImg || prev.avatarImg || '', bannerImg: ex.bannerImg || prev.bannerImg || '',
    friends: pidList([].concat(prev.friends || [], ex.friends || [])), incoming: pidList([].concat(prev.incoming || [], ex.incoming || [])),
    outgoing: pidList([].concat(prev.outgoing || [], ex.outgoing || [])), servers: roomList([].concat(prev.servers || [], ex.servers || []))
  };
  if (prevUid && prevUid !== finalUid) {
    Object.keys(members).forEach(r => { const i = members[r].indexOf(prevUid); if (i >= 0) { if (!members[r].includes(finalUid)) members[r][i] = finalUid; else members[r].splice(i, 1); } });
    delete users[prevUid];
  }
  pidToUid[u.pid] = finalUid; if (u.tgId) tgIdToUid[u.tgId] = finalUid; if (u.nick) nickToUid[u.nick.toLowerCase()] = finalUid;
  return u;
}

function touchUser(uid, room) {
  if (!validUid(uid)) return;
  userLastSeen[uid] = Date.now();
  if (room && users[uid] && users[uid].verified) addMember(room, uid);
}

function isUserOnline(uid) {
  const u = users[uid];
  if (!u || u.presence === 'invisible') return false;
  return clients.some(c => c.uid === uid) || (Date.now() - (userLastSeen[uid] || 0)) < ONLINE_TTL_MS;
}

function sendToUid(targetUid, type, payload) {
  const msg = 'data: ' + JSON.stringify({ type, payload }) + '\n\n';
  clients.forEach(c => { if (c.uid === targetUid) { try { c.res.write(msg); } catch (e) {} } });
}

function publicProfileOf(uid) {
  const u = users[uid]; if (!u) return null;
  const on = isUserOnline(uid);
  return { pid: u.pid, nick: u.nick, tgUsername: u.tgUsername || '', hasPassword: !!u.passHash, verified: !!u.verified, online: on, presence: on ? (u.presence || 'online') : 'offline', bio: u.bio || '', interests: u.interests || '', customStatus: u.customStatus || '', bannerColor: u.bannerColor || '#00f0ff', avatarColor: u.avatarColor || '#3b82f6', avatarImg: u.avatarImg || '', bannerImg: u.bannerImg || '' };
}

function sendSocial(uid) {
  const u = users[uid]; if (!u || !u.verified) return;
  const info = p => (pidToUid[p] && users[pidToUid[p]]) ? publicProfileOf(pidToUid[p]) : { pid: p, nick: 'Друг (' + p.slice(0, 4) + ')', online: false, presence: 'offline' };
  const payload = Object.assign({}, publicProfileOf(uid), { servers: u.servers || [], friends: u.friends.filter(p => p !== u.pid).map(info), incoming: u.incoming.filter(p => p !== u.pid).map(info), outgoing: u.outgoing.filter(p => p !== u.pid) });
  const msg = 'data: ' + JSON.stringify({ type: 'social', payload }) + '\n\n';
  clients.forEach(c => { if (c.uid === uid) { try { c.res.write(msg); } catch (e) {} } });
}

const notifyFriendsOf = uid => { if (users[uid]) users[uid].friends.forEach(p => { if (pidToUid[p]) sendSocial(pidToUid[p]); }); };
const broadcast = (r, type, payload) => { const d = 'data: ' + JSON.stringify({ type, payload }) + '\n\n'; clients.forEach(c => { if (c.room === r) { try { c.res.write(d); } catch (e) {} } }); };

function visibleServersFor(uid, activeRoom) {
  const u = validUid(uid) ? users[uid] : null;
  const allowed = new Set(PUBLIC_ROOMS);
  if (activeRoom && serversMeta[activeRoom]) allowed.add(activeRoom);
  if (u && Array.isArray(u.servers)) u.servers.forEach(r => allowed.add(r));
  return Object.values(serversMeta).filter(s => allowed.has(s.id) || (uid && s.ownerUid === uid));
}

function broadcastServers() {
  clients.forEach(c => {
    try {
      const list = visibleServersFor(c.uid, c.room);
      c.res.write('data: ' + JSON.stringify({ type: 'servers', payload: { list } }) + '\n\n');
    } catch (e) {}
  });
}

function memberList(room) {
  const r = safeRoom(room), voiceMap = new Map();
  clients.forEach(c => {
    if (!c.uid || !users[c.uid] || !users[c.uid].verified) return;
    touchUser(c.uid, c.room);
    const pr = voiceMap.get(c.uid), inThisVoice = (c.voiceRoom || c.room) === r && !!c.inVoice;
    voiceMap.set(c.uid, {
      inVoice: !!(pr && pr.inVoice) || inThisVoice,
      inScreen: !!(pr && pr.inScreen) || (inThisVoice && !!c.inScreen),
      inCam: !!(pr && pr.inCam) || (inThisVoice && !!c.inCam),
      voiceChannel: inThisVoice ? c.voiceChannel : (pr ? pr.voiceChannel : null),
      peerId: inThisVoice ? c.peerId : (pr ? pr.peerId : null)
    });
  });

  const rawUids = (members[r] || []).filter(uid => users[uid] && users[uid].verified);
  const byNick = new Map();
  rawUids.forEach(uid => {
    const key = String(users[uid].nick || '').toLowerCase(), prevUid = byNick.get(key);
    if (!prevUid || (!isUserOnline(prevUid) && isUserOnline(uid))) byNick.set(key, uid);
  });

  return Array.from(byNick.values()).map(uid => {
    const u = users[uid], o = voiceMap.get(uid), isOn = isUserOnline(uid);
    return { pid: u.pid, nick: u.nick, verified: true, online: isOn, presence: isOn ? (u.presence || 'online') : 'offline', customStatus: u.customStatus || '', bio: u.bio || '', interests: u.interests || '', bannerColor: u.bannerColor || '#00f0ff', avatarColor: u.avatarColor || '#3b82f6', avatarImg: u.avatarImg || '', bannerImg: u.bannerImg || '', inVoice: !!(o && o.inVoice), inScreen: !!(o && o.inScreen), inCam: !!(o && o.inCam), voiceChannel: o ? o.voiceChannel : null, peerId: o ? o.peerId : null };
  });
}

const broadcastUsers = r => broadcast(r, 'users', memberList(r));
const notifyAllRoomsOfUser = uid => Object.keys(members).forEach(r => { if (members[r] && members[r].includes(uid)) broadcastUsers(r); });

setInterval(() => {
  clients.forEach(c => {
    if (c.uid && users[c.uid] && users[c.uid].verified) touchUser(c.uid, c.room);
    try { c.res.write(': ping\n\n'); } catch (e) {}
  });
  Object.keys(rooms).forEach(r => broadcastUsers(r));
}, 15000);

const HTML_PAGE = String.raw`<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
<link rel="manifest" href="/manifest.json">
<link rel="icon" type="image/png" href="/icon-192.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="theme-color" content="#04070d">
<title>GEEK // CYBER.NET</title>
<script src="https://unpkg.com/peerjs@1.5.2/dist/peerjs.min.js"></script>
<style>
  :root {
    --bg-darkest:#04070d; --bg-servers:#050911; --bg-channels:#070d17; --bg-chat:#08101c;
    --bg-members:#070d17; --bg-userbar:#040810; --bg-card:rgba(10,19,32,0.9); --bg-input:#091320;
    --bg-hover:rgba(0,240,255,0.09); --bg-active:rgba(0,240,255,0.17);
    --brand:#00f0ff; --brand-hover:#66f7ff; --pink:#ff2a85; --green:#10b981; --red:#ff1e56; --yellow:#fcee09;
    --text-main:#e6f7ff; --text-normal:#b4cde0; --text-muted:#63809b; --text-dim:#3b536b;
    --border:rgba(0,240,255,0.16); --pink-border:rgba(255,42,133,0.48); --cyan-border:rgba(0,240,255,0.4);
    --chat-font-size:14px; --msg-gap:8px;
    --hex-regular:polygon(50% 0%, 93.3% 25%, 93.3% 75%, 50% 100%, 6.7% 75%, 6.7% 25%);
    --pcb:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140' viewBox='0 0 140 140'%3E%3Cg fill='none' stroke='%2300f0ff' stroke-width='0.8' stroke-opacity='0.05'%3E%3Cpath d='M0 20h30l15 15v30l15 15h40l20-20h20M20 0v25l20 20h35l15-15h50M0 95h25l20 20v25M80 140v-25l20-20h40'/%3E%3C/g%3E%3C/svg%3E");
  }
  :root[data-theme="edgerunner"] { --bg-darkest:#08070f; --bg-channels:#0d0b18; --bg-chat:#100d1e; --bg-card:rgba(20,16,36,0.92); --brand:#fcee09; --pink:#ff2a85; --border:rgba(252,238,9,0.22); --cyan-border:rgba(252,238,9,0.45); --bg-hover:rgba(252,238,9,0.1); --bg-active:rgba(252,238,9,0.18); }
  :root[data-theme="samurai"]    { --bg-darkest:#090406; --bg-channels:#110609; --bg-chat:#14070b; --bg-card:rgba(26,10,15,0.92); --brand:#ff1e56; --pink:#ff7b00; --border:rgba(255,30,86,0.24); --cyan-border:rgba(255,30,86,0.5); --bg-hover:rgba(255,30,86,0.11); --bg-active:rgba(255,30,86,0.2); }
  :root[data-theme="matrix"]     { --bg-darkest:#020a05; --bg-channels:#041209; --bg-chat:#05160b; --bg-card:rgba(6,24,13,0.92); --brand:#10b981; --pink:#00ff88; --border:rgba(16,185,129,0.24); --cyan-border:rgba(16,185,129,0.5); --bg-hover:rgba(16,185,129,0.11); --bg-active:rgba(16,185,129,0.2); }
  :root[data-theme="arasaka"]    { --bg-darkest:#090704; --bg-channels:#120e07; --bg-chat:#161108; --bg-card:rgba(28,22,10,0.92); --brand:#f59e0b; --pink:#fde047; --border:rgba(245,158,11,0.24); --cyan-border:rgba(245,158,11,0.5); --bg-hover:rgba(245,158,11,0.11); --bg-active:rgba(245,158,11,0.2); }
  :root[data-theme="void"]       { --bg-darkest:#06030d; --bg-channels:#0b0617; --bg-chat:#0e081d; --bg-card:rgba(18,11,34,0.92); --brand:#b829ff; --pink:#00f0ff; --border:rgba(184,41,255,0.24); --cyan-border:rgba(184,41,255,0.5); --bg-hover:rgba(184,41,255,0.11); --bg-active:rgba(184,41,255,0.2); }

  @keyframes eqPulse { 0%,100%{transform:scaleY(0.25);opacity:0.45;} 50%{transform:scaleY(1);opacity:1;} }
  @keyframes badgeFlow { 0%{background-position:0% 50%;} 50%{background-position:100% 50%;} 100%{background-position:0% 50%;} }
  @keyframes speakWave { 0%,100%{transform:scaleY(0.35);opacity:0.6;} 50%{transform:scaleY(1.15);opacity:1;} }
  @keyframes greenLightningRun { 0%{left:-45%;opacity:0;transform:skewX(-25deg) scaleY(0.9);} 15%{opacity:1;} 50%{opacity:1;transform:skewX(-25deg) scaleY(1.1);} 85%{opacity:1;} 100%{left:115%;opacity:0;transform:skewX(-25deg) scaleY(0.9);} }
  @keyframes cyberBorderSpin { 0%{transform:translate(-50%,-50%) rotate(0deg);} 100%{transform:translate(-50%,-50%) rotate(360deg);} }
  @keyframes petalFall { 0%{background-position:top right, 0 0;} 100%{background-position:top right, -40px 260px;} }
  @keyframes bulbBlink { 0%,100%{opacity:0.88;filter:brightness(1);} 50%{opacity:1;filter:brightness(1.35);} }
  @keyframes boltFlash { 0%,88%,100%{opacity:0.75;} 92%{opacity:1;filter:drop-shadow(0 0 8px #00f0ff);} 96%{opacity:0.4;} }

  * { box-sizing:border-box; margin:0; padding:0; -webkit-tap-highlight-color:transparent; }
  html, body { font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,sans-serif; background-color:var(--bg-darkest); background-image:var(--pcb); color:var(--text-main); width:100%; height:100vh; height:100dvh; display:flex; flex-direction:column; overflow:hidden; user-select:none; overscroll-behavior:none; padding-top:env(safe-area-inset-top, 0px); }

  .streamer-banner { display:none; background:#6d28d9; color:#fff; font-size:11px; font-weight:800; padding:4px 12px; text-align:center; letter-spacing:0.5px; flex-shrink:0; }
  body.streamer-mode .streamer-banner { display:flex; align-items:center; justify-content:space-between; }
  body.streamer-mode .tt-invite-btn, body.streamer-mode .link-box, body.streamer-mode #device-link-code-box { filter:blur(7px); pointer-events:none; }
  body.streamer-mode #tt-node-label { filter:blur(5px); }

  .hex-wrap { position:relative; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0 !important; aspect-ratio:1 / 1 !important; overflow:visible !important; }
  .hex-border { position:relative; width:100%; height:100%; clip-path:var(--hex-regular); background:rgba(0,240,255,0.35); display:flex; align-items:center; justify-content:center; padding:2px; overflow:hidden; z-index:1; }
  .hex-wrap.has-custom-frame .hex-border { width:82% !important; height:82% !important; margin:0 !important; clip-path:var(--hex-regular) !important; padding:0; background:transparent; }
  .hex-core { position:relative; z-index:1; width:100%; height:100%; clip-path:inherit; background:linear-gradient(145deg,#14253d,#08111e); color:#fff; font-weight:800; display:flex; align-items:center; justify-content:center; overflow:hidden; background-size:cover !important; background-position:center !important; }
  .hex-core img.ava-custom-img, .cds-user-core img.ava-custom-img { width:100%; height:100%; object-fit:cover; display:block; pointer-events:none; }
  .mini-frame-overlay { position:absolute; width:118% !important; height:118% !important; left:-9% !important; top:-9% !important; aspect-ratio:1 / 1 !important; object-fit:contain !important; mix-blend-mode:screen; pointer-events:none; z-index:4; }
  .hex-status-dot { position:absolute; right:-2px; bottom:-2px; width:10px; height:10px; clip-path:var(--hex-regular); background:var(--green); border:1.5px solid #04070d; z-index:6; }
  .hex-status-dot.idle { background:var(--yellow); }
  .hex-status-dot.dnd { background:var(--red); }
  .hex-status-dot.invisible,.hex-status-dot.offline,.hex-status-dot.off { background:var(--text-dim); }

  .cyber-badge { display:inline-flex; align-items:center; gap:3px; padding:1.5px 6px; border-radius:4px; font-size:9px; font-weight:900; letter-spacing:0.5px; text-transform:uppercase; white-space:nowrap; flex-shrink:0; background-size:200% 200%; animation:badgeFlow 2.5s ease infinite; }
  .cyber-badge.b-set1 { background-image:linear-gradient(90deg,#ff2a85,#ff99c8,#ff2a85); color:#fff; box-shadow:0 0 8px rgba(255,42,133,0.6); }
  .cyber-badge.b-set2 { background-image:linear-gradient(90deg,#ff6a00,#fcee09,#00f0ff); color:#04120c; box-shadow:0 0 8px rgba(255,106,0,0.65); }
  .cyber-badge.b-set3 { background-image:linear-gradient(90deg,#00f0ff,#ff1e56,#00f0ff); color:#fff; box-shadow:0 0 8px rgba(0,240,255,0.7); }

  .profile-surface { position:relative; background:#111214; border-radius:16px !important; padding:2.5px !important; overflow:hidden; box-shadow:0 16px 40px rgba(0,0,0,0.85); isolation:isolate; }
  #preview-surface, .profile-slide-drawer .profile-surface { width:100% !important; max-width:340px !important; min-height:470px !important; height:auto !important; margin:0 auto !important; display:flex !important; flex-direction:column !important; }
  .profile-surface[class*="theme-set"]::before { content:''; position:absolute; left:50%; top:50%; width:620px; height:620px; z-index:-1; animation:cyberBorderSpin 4.5s linear infinite; pointer-events:none; }
  .profile-surface.theme-set1::before { background:conic-gradient(from 0deg, #ff99c8, #ff2a85, #b829ff, transparent 60%, #ff99c8); }
  .profile-surface.theme-set2::before { background:conic-gradient(from 0deg, #fcee09, #ff7b00, #00f0ff, transparent 60%, #fcee09); }
  .profile-surface.theme-set3::before { background:conic-gradient(from 0deg, #00f0ff, #ff1e56, #00f0ff, transparent 55%, #00f0ff); }
  .profile-surface.theme-set1 { box-shadow:0 0 24px rgba(255,42,133,0.4); }
  .profile-surface.theme-set2 { box-shadow:0 0 24px rgba(252,238,9,0.35); }
  .profile-surface.theme-set3 { box-shadow:0 0 24px rgba(0,240,255,0.42); }

  .profile-custom-bg { position:relative !important; width:100% !important; height:108px !important; border-radius:13.5px 13.5px 0 0 !important; background:linear-gradient(135deg, #1b2436, #0d1017); background-size:cover !important; background-position:center !important; flex-shrink:0; z-index:1; }
  .profile-frame-overlay { position:absolute; inset:2.5px !important; border-radius:13.5px !important; overflow:hidden; pointer-events:none; z-index:8 !important; opacity:0; background-repeat:no-repeat; }
  .profile-surface[class*="theme-set"] .profile-frame-overlay { opacity:1; }

  .profile-surface.theme-set1 .profile-frame-overlay {
    background-image:
      url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 340 160'%3E%3Cpath d='M340 10 Q270 25 215 15 Q175 10 140 32' stroke='%235c2a3a' stroke-width='5' fill='none' stroke-linecap='round'/%3E%3Cpath d='M260 20 Q245 55 210 68' stroke='%235c2a3a' stroke-width='3' fill='none'/%3E%3Cg fill='%23ff99c8'%3E%3Ccircle cx='315' cy='18' r='11'/%3E%3Ccircle cx='295' cy='28' r='9' fill='%23ffc8dd'/%3E%3Ccircle cx='265' cy='20' r='12'/%3E%3Ccircle cx='235' cy='16' r='10' fill='%23ff70a6'/%3E%3Ccircle cx='210' cy='66' r='9' fill='%23ffc8dd'/%3E%3Ccircle cx='185' cy='24' r='8'/%3E%3Ccircle cx='150' cy='30' r='10' fill='%23ffc8dd'/%3E%3C/g%3E%3Cg fill='%23ff2a85'%3E%3Ccircle cx='315' cy='18' r='3'/%3E%3Ccircle cx='265' cy='20' r='3.5'/%3E%3Ccircle cx='235' cy='16' r='3'/%3E%3Ccircle cx='150' cy='30' r='3'/%3E%3C/g%3E%3C/svg%3E"),
      url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cellipse cx='25' cy='20' rx='6' ry='3.5' transform='rotate(35 25 20)' fill='%23ff99c8' fill-opacity='0.75'/%3E%3Cellipse cx='85' cy='55' rx='5' ry='3' transform='rotate(-25 85 55)' fill='%23ffc8dd' fill-opacity='0.7'/%3E%3Cellipse cx='50' cy='95' rx='6' ry='3' transform='rotate(50 50 95)' fill='%23ff70a6' fill-opacity='0.65'/%3E%3C/svg%3E");
    background-size:100% auto, 140px 140px;
    background-position:top right, 0 0;
    background-repeat:no-repeat, repeat;
    animation:petalFall 10s linear infinite;
  }
  .profile-surface.theme-set2 .profile-frame-overlay {
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 340 120'%3E%3Cpath d='M0 12 Q85 58 170 22 Q255 62 340 14' stroke='%23222' stroke-width='3' fill='none'/%3E%3Ccircle cx='42' cy='30' r='7' fill='%23ff2a85'/%3E%3Ccircle cx='95' cy='40' r='7' fill='%2300f0ff'/%3E%3Ccircle cx='148' cy='27' r='7' fill='%23fcee09'/%3E%3Ccircle cx='202' cy='34' r='7' fill='%23ff2a85'/%3E%3Ccircle cx='258' cy='42' r='7' fill='%2300f0ff'/%3E%3Ccircle cx='308' cy='26' r='7' fill='%23fcee09'/%3E%3C/svg%3E");
    background-size:100% auto;
    background-position:top center;
    animation:bulbBlink 2.2s ease-in-out infinite;
  }
  .profile-surface.theme-set3 .profile-frame-overlay {
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 340 470'%3E%3Cpath d='M12 10 L35 55 L18 60 L48 115' stroke='%2300f0ff' stroke-width='3' fill='none' stroke-linejoin='round'/%3E%3Cpath d='M328 15 L300 62 L316 68 L285 125' stroke='%23ff1e56' stroke-width='3' fill='none' stroke-linejoin='round'/%3E%3Cpath d='M10 340 L34 385 L18 392 L40 445' stroke='%2300f0ff' stroke-width='2.5' fill='none'/%3E%3Ccircle cx='310' cy='240' r='6' fill='none' stroke='%2300f0ff' stroke-width='2'/%3E%3Ccircle cx='28' cy='210' r='5' fill='none' stroke='%23ff1e56' stroke-width='2'/%3E%3C/svg%3E");
    background-size:100% 100%;
    animation:boltFlash 3s linear infinite;
  }

  .dp-body { padding:0 16px 16px 16px !important; border-radius:0 0 13.5px 13.5px !important; position:relative; z-index:6 !important; flex:1; display:flex; flex-direction:column; gap:10px; background:#111214; }
  .cyber-diode-scene { position:relative; width:92px !important; height:92px !important; margin:-46px 0 2px 0 !important; border-radius:50%; padding:3px; display:flex; align-items:center; justify-content:center; flex-shrink:0 !important; overflow:hidden; cursor:pointer; background:#111214; }
  .profile-surface[class*="theme-set"] .cyber-diode-scene::before { content:''; position:absolute; left:50%; top:50%; width:140px; height:140px; animation:cyberBorderSpin 3s linear infinite; z-index:1; }
  .profile-surface.theme-set1 .cyber-diode-scene::before { background:conic-gradient(#ff99c8, #ff2a85, #b829ff, #ff99c8); }
  .profile-surface.theme-set2 .cyber-diode-scene::before { background:conic-gradient(#fcee09, #ff7b00, #00f0ff, #fcee09); }
  .profile-surface.theme-set3 .cyber-diode-scene::before { background:conic-gradient(#00f0ff, #ff1e56, #00f0ff); }
  .cds-user-core { position:relative !important; left:auto !important; top:auto !important; width:100% !important; height:100% !important; border-radius:50% !important; clip-path:none !important; background:#1e1f22; background-size:cover !important; background-position:center !important; display:flex; align-items:center; justify-content:center; font-size:22px; font-weight:900; color:#fff; z-index:2; border:4px solid #111214 !important; box-shadow:none !important; overflow:hidden; }
  .cds-frame-img { display:none !important; }

  .dp-nick-line { display:flex; align-items:center; justify-content:flex-start; gap:7px; flex-wrap:wrap; text-align:left; }
  .dp-nick { font-size:20px; font-weight:800; color:#f2f3f5; }
  .dp-status { font-size:12.5px; color:#b5bac1; text-align:left; margin-top:-6px; }
  .dp-sec { background:#1e1f22 !important; border:1px solid rgba(255,255,255,0.06) !important; border-radius:10px; padding:10px 12px !important; }
  .dp-sec-title { font-size:10px !important; font-weight:800; color:#b5bac1; margin-bottom:4px !important; text-transform:uppercase; }
  .dp-bio { font-size:12.5px !important; line-height:1.4 !important; color:#dbdee1 !important; white-space:pre-wrap; max-height:60px; overflow-y:auto; }
  .dp-tags { display:flex; gap:5px; flex-wrap:wrap; margin-top:3px; }
  .dp-tag { background:#2b2d31; border:1px solid rgba(255,255,255,0.08); color:#f2f3f5; padding:2px 8px; border-radius:6px; font-size:10.5px; font-weight:600; }
  .dp-actions-col { display:flex; flex-direction:column; gap:7px; margin-top:auto; padding-top:4px; position:relative; z-index:10 !important; }
  .status-pill { font-size:9.5px; padding:2px 7px; border-radius:4px; font-weight:800; }
  .status-pill.on { background:rgba(35,165,90,0.2); color:#23a55a; }
  .status-pill.off { background:rgba(255,255,255,0.06); color:#949ba4; }

  .ch-edit-btn { opacity:0; background:transparent; border:none; color:var(--brand); font-size:12px; cursor:pointer; padding:2px 4px; margin-left:2px; transition:opacity 0.15s; z-index:4; }
  .ch-btn:hover .ch-edit-btn, .voice-ch-box:hover .ch-edit-btn { opacity:1; }
  .role-pill { display:inline-flex; align-items:center; gap:4px; font-size:9.5px; font-weight:800; padding:1.5px 6px; border-radius:4px; border:1px solid currentColor; background:rgba(0,0,0,0.45); }

  .theme-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
  .theme-card { padding:10px; border-radius:8px; border:1.5px solid var(--border); cursor:pointer; display:flex; flex-direction:column; gap:5px; background:#040810; transition:0.15s; }
  .theme-card.active { border-color:var(--brand); box-shadow:0 0 12px rgba(0,240,255,0.35); }
  .theme-dots { display:flex; gap:5px; }
  .theme-dot { width:14px; height:14px; border-radius:50%; }
  .icon-picker-grid { display:grid; grid-template-columns:repeat(6,1fr); gap:8px; }
  .app-icon-opt { height:44px; border-radius:8px; border:1.5px solid var(--border); background:#040810; font-size:20px; display:flex; align-items:center; justify-content:center; cursor:pointer; }
  .app-icon-opt.active { border-color:var(--brand); background:var(--bg-active); }

  .photo-upload-bar { display:grid; grid-template-columns:1fr 1fr; gap:10px; background:rgba(0,240,255,0.06); border:1.5px dashed var(--cyan-border); border-radius:10px; padding:12px; }
  .pub-col { display:flex; flex-direction:column; gap:6px; }
  .pub-title { font-size:11px; font-weight:800; color:var(--brand); text-transform:uppercase; }

  .top-telemetry-bar { height:42px; background:rgba(4,7,13,0.96); border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; padding:0 12px; gap:8px; flex-shrink:0; z-index:30; }
  .tt-left,.tt-right { display:flex; align-items:center; gap:8px; min-width:0; }
  .tt-logo { display:flex; align-items:center; gap:6px; font-weight:900; font-size:13px; letter-spacing:1px; color:#fff; white-space:nowrap; }
  .tt-cyber-tag { background:rgba(255,42,133,0.2); border:1px solid var(--pink-border); color:#ff7aa8; font-size:9px; font-weight:800; padding:2px 6px; border-radius:4px; }
  .tt-proto-pill { background:rgba(0,240,255,0.06); border:1px solid var(--border); color:var(--text-muted); font-size:10px; font-weight:700; padding:3px 10px; border-radius:4px; white-space:nowrap; }
  .tt-node-pill { display:flex; align-items:center; gap:6px; background:rgba(16,185,129,0.1); border:1px solid rgba(16,185,129,0.4); color:#6ee7b7; font-size:10.5px; font-weight:700; padding:4px 9px; border-radius:6px; white-space:nowrap; }
  .tt-node-dot { width:7px; height:7px; border-radius:50%; background:var(--green); box-shadow:0 0 8px var(--green); }
  .tt-invite-btn { background:linear-gradient(135deg,rgba(255,42,133,0.32),rgba(157,23,77,0.5)); border:1px solid var(--pink); color:#fff; font-size:10.5px; font-weight:800; padding:5px 11px; border-radius:6px; cursor:pointer; white-space:nowrap; }

  .sub-sync-bar { height:32px; background:rgba(6,11,20,0.92); border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; padding:0 12px; font-size:11px; flex-shrink:0; gap:8px; }
  .ss-left { display:flex; align-items:center; gap:6px; font-weight:700; color:var(--brand); white-space:nowrap; }
  .ss-right { display:flex; align-items:center; gap:6px; flex-shrink:0; }
  .ss-btn { background:rgba(0,240,255,0.07); border:1px solid var(--border); color:var(--text-main); font-size:10.5px; font-weight:700; padding:4px 10px; border-radius:5px; cursor:pointer; display:flex; align-items:center; gap:4px; white-space:nowrap; }

  .app-layout { flex:1; display:flex; width:100%; min-height:0; overflow:hidden; position:relative; }
  .servers-rail { width:68px; background:rgba(4,7,13,0.94); border-right:1px solid var(--border); display:flex; flex-direction:column; align-items:center; padding:12px 0; gap:10px; overflow-y:auto; flex-shrink:0; z-index:20; }
  .servers-rail::-webkit-scrollbar { display:none; }
  .srv-pill-wrap { position:relative; width:68px; display:flex; justify-content:center; align-items:center; }
  .srv-pill-bar { position:absolute; left:0; width:3px; height:10px; background:var(--brand); opacity:0; transition:0.18s; }
  .srv-pill-wrap.active .srv-pill-bar { opacity:1; height:36px; }
  .srv-ico { width:44px; height:44px; aspect-ratio:1 / 1; clip-path:var(--hex-regular); background:#0c1626; color:var(--text-normal); font-weight:800; font-size:13px; display:flex; align-items:center; justify-content:center; cursor:pointer; }
  .srv-ico:hover,.srv-pill-wrap.active .srv-ico { background:var(--brand); color:#031518; box-shadow:0 0 14px rgba(0,240,255,0.6); }
  .srv-ico.friends-hub-ico { background:linear-gradient(135deg,#0d1b2e,#1a1033); color:var(--brand); font-size:19px; border:1px solid var(--cyan-border); position:relative; }
  .srv-pill-wrap.active .srv-ico.friends-hub-ico { background:linear-gradient(135deg,var(--brand),var(--pink)); color:#fff; box-shadow:0 0 16px rgba(0,240,255,0.7); }
  .dm-total-badge { position:absolute; top:-3px; right:6px; background:var(--pink); color:#fff; font-size:9.5px; font-weight:900; padding:1px 5px; border-radius:999px; box-shadow:0 0 8px var(--pink); pointer-events:none; z-index:5; display:none; }
  .srv-ico-action { width:44px; height:44px; aspect-ratio:1 / 1; clip-path:var(--hex-regular); background:rgba(255,42,133,0.18); color:var(--pink); font-size:20px; font-weight:800; display:flex; align-items:center; justify-content:center; cursor:pointer; }

  .workspace { flex:1; display:grid; grid-template-columns:250px 1fr 245px; min-height:0; overflow:hidden; position:relative; }
  body.hide-members-panel .workspace { grid-template-columns:250px 1fr; }
  body.hide-members-panel .right-panel { display:none; }

  .channels-panel { background:rgba(6,11,20,0.92); border-right:1px solid var(--border); display:flex; flex-direction:column; overflow:hidden; height:100%; }
  .srv-header { padding:12px 14px 10px; border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .srv-sub-label { font-size:9px; font-weight:800; text-transform:uppercase; color:var(--brand); letter-spacing:0.8px; }
  .srv-title { font-size:16px; font-weight:900; color:#fff; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .srv-badge-open { background:rgba(0,240,255,0.08); border:1px solid var(--cyan-border); color:var(--brand); font-size:9.5px; font-weight:700; padding:3px 8px; border-radius:4px; cursor:pointer; }
  .packet-card { margin:8px 10px 4px; padding:8px 12px; background:linear-gradient(135deg,rgba(255,42,133,0.14),rgba(10,19,32,0.9)); border:1px solid var(--pink-border); border-radius:8px; display:flex; justify-content:space-between; align-items:center; }
  .pk-label { font-size:9px; font-weight:800; color:var(--text-normal); }
  .pk-val { font-size:11px; font-weight:800; color:#fff; font-family:monospace; }
  .pk-live { font-size:9.5px; font-weight:800; color:var(--pink); }
  .channels-scroll { flex:1; overflow-y:auto; padding:6px 10px 12px; }
  .channels-scroll::-webkit-scrollbar { width:4px; }
  .btn-create-ch-wide { width:100%; background:rgba(0,240,255,0.05); border:1px solid var(--border); color:var(--text-main); font-size:11px; font-weight:800; padding:8px 10px; border-radius:6px; cursor:pointer; display:flex; justify-content:space-between; align-items:center; margin:6px 0 10px; }
  .cat-header { display:flex; align-items:center; justify-content:space-between; padding:8px 4px 5px; font-size:10.5px; font-weight:800; text-transform:uppercase; color:var(--text-muted); }
  .cat-add-btn { background:rgba(0,240,255,0.08); border:1px solid var(--border); color:var(--brand); width:22px; height:22px; border-radius:4px; font-size:14px; font-weight:800; cursor:pointer; display:flex; align-items:center; justify-content:center; }

  .ch-btn,.voice-ch-box { display:flex; align-items:center; justify-content:space-between; padding:8px 10px; border-radius:6px; font-size:13px; font-weight:600; color:var(--text-normal); cursor:pointer; margin-bottom:3px; border:1px solid transparent; position:relative; overflow:hidden; }
  .ch-btn::after,.voice-ch-box::after { content:'⚡'; position:absolute; top:0; bottom:0; left:-45%; width:48px; display:flex; align-items:center; justify-content:center; font-size:13px; color:#10b981; text-shadow:0 0 8px #10b981, 0 0 16px #10b981, 0 0 24px #6ee7b7; background:linear-gradient(90deg,transparent,rgba(16,185,129,0.38),rgba(110,231,183,0.7),rgba(16,185,129,0.38),transparent); pointer-events:none; opacity:0; z-index:3; }
  .ch-btn:hover::after,.voice-ch-box:hover::after { animation:greenLightningRun 0.55s cubic-bezier(0.22,1,0.36,1) forwards; }
  .ch-btn:hover .ch-name-txt,.voice-ch-box:hover .ch-name-txt { color:#6ee7b7; text-shadow:0 0 8px rgba(16,185,129,0.65); transition:color 0.18s,text-shadow 0.18s; }
  .ch-btn:hover,.voice-ch-box:hover { background:var(--bg-hover); color:#fff; }
  .ch-btn.active { background:var(--bg-active); border-color:var(--cyan-border); color:#fff; }
  .voice-ch-box.active { background:rgba(16,185,129,0.15); border-color:rgba(16,185,129,0.45); color:#6ee7b7; }
  .ch-left { display:flex; align-items:center; gap:7px; min-width:0; flex:1; }
  .ch-hash { color:var(--brand); font-size:13px; font-weight:800; width:16px; text-align:center; }
  .ch-name-txt { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ch-unread-badge { background:var(--pink); color:#fff; font-size:10px; font-weight:800; padding:1px 6px; border-radius:999px; }
  .off-badge { font-size:9px; color:var(--text-muted); font-weight:800; }
  .off-badge.on { color:var(--green); }

  body.friends-hub-active #server-channels-section, body.friends-hub-active .packet-card, body.friends-hub-active .srv-badge-open { display:none !important; }
  body:not(.friends-hub-active) #dm-left-section { display:none !important; }

  .dm-item-btn { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 9px; border-radius:7px; cursor:pointer; margin-bottom:5px; border:1px solid transparent; background:rgba(10,18,30,0.55); transition:0.15s; }
  .dm-item-btn:hover { background:var(--bg-hover); border-color:var(--border); }
  .dm-item-btn.active { background:var(--bg-active); border-color:var(--cyan-border); }
  .dm-item-left { display:flex; align-items:center; gap:10px; min-width:0; flex:1; }
  .dm-item-nick { font-size:13px; font-weight:700; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .dm-item-sub { font-size:10px; color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }

  .voice-ch-group { display:flex; flex-direction:column; margin-bottom:3px; }
  .voice-ch-peers { display:flex; flex-direction:column; gap:5px; padding:3px 0 6px 18px; }
  .voice-ch-peers:empty { display:none; }

  .vc-user-row { position:relative; display:flex; align-items:center; gap:10px; padding:4px 8px; border-radius:6px; font-size:12px; color:var(--text-normal); cursor:pointer; border:1px solid transparent; transition:0.15s; }
  .vc-user-row:hover { background:var(--bg-hover); }
  .vc-user-row.is-speaking { background:rgba(16,185,129,0.16); border-color:rgba(16,185,129,0.55); box-shadow:0 0 12px rgba(16,185,129,0.25); color:#fff; }
  .vc-user-row.is-speaking .hex-wrap { filter:drop-shadow(0 0 7px #10b981) drop-shadow(0 0 12px #00f0ff) !important; }
  .vc-speak-indicator { display:inline-flex; align-items:center; gap:2px; height:12px; margin-left:auto; opacity:0; transition:opacity 0.12s; }
  .vc-user-row.is-speaking .vc-speak-indicator { opacity:1; }
  .vc-speak-bar { width:2.5px; height:10px; background:#10b981; border-radius:2px; box-shadow:0 0 6px #10b981; animation:speakWave 0.45s ease-in-out infinite; }
  .vc-speak-bar:nth-child(2) { animation-delay:0.15s; height:12px; }
  .vc-speak-bar:nth-child(3) { animation-delay:0.3s; height:8px; }

  .vc-user-popover { position:fixed; width:250px; background:rgba(6,11,20,0.98); border:1.5px solid var(--brand); box-shadow:0 10px 30px rgba(0,0,0,0.85), 0 0 18px rgba(0,240,255,0.28); border-radius:10px; padding:12px; z-index:1200; display:none; flex-direction:column; gap:9px; }
  .vc-user-popover.open { display:flex; }
  .vup-head { display:flex; align-items:center; gap:10px; border-bottom:1px solid var(--border); padding-bottom:8px; }
  .vup-vol-box { background:#040810; border:1px solid var(--border); border-radius:7px; padding:8px 10px; }
  .vup-vol-top { display:flex; justify-content:space-between; font-size:10.5px; font-weight:800; color:var(--brand); margin-bottom:4px; }
  .vup-actions { display:flex; flex-direction:column; gap:5px; }
  .vup-btn { width:100%; text-align:left; padding:7px 10px; background:rgba(0,240,255,0.08); border:1px solid var(--border); color:var(--text-main); border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; display:flex; align-items:center; gap:7px; }
  .vup-btn:hover { background:var(--bg-active); border-color:var(--brand); color:#fff; }

  .sidebar-voice-dock { display:none !important; background:rgba(6,16,26,0.96); border-top:1px solid var(--cyan-border); padding:9px 10px; flex-direction:column; gap:7px; flex-shrink:0; }
  body.voice-live .sidebar-voice-dock { display:flex !important; }
  .svd-top { display:flex; align-items:center; justify-content:space-between; gap:6px; }
  .svd-state-row { font-size:10.5px; font-weight:800; color:var(--green); text-transform:uppercase; }
  .svd-state-row.idle { color:var(--text-muted); }
  .svd-channel-name { font-size:12px; font-weight:700; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .svd-hangup-btn { background:rgba(255,42,133,0.22); border:1px solid var(--pink); color:#ff80a0; padding:5px 9px; border-radius:5px; font-size:11px; font-weight:800; cursor:pointer; }
  .svd-connect-btn { background:var(--brand); border:none; color:#031518; padding:5px 10px; border-radius:5px; font-size:10.5px; font-weight:800; cursor:pointer; }
  .return-call-btn { display:none; width:100%; background:linear-gradient(90deg,#10b981,#00f0ff); color:#031518; border:none; padding:6px 8px; border-radius:6px; font-size:11px; font-weight:900; cursor:pointer; text-transform:uppercase; }
  .return-call-btn.show { display:block; }
  .svd-actions { display:grid; grid-template-columns:1fr 1fr; gap:6px; }
  .svd-btn { background:#0d1829; border:1px solid var(--border); color:var(--text-normal); padding:6px 4px; border-radius:5px; font-size:11px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:4px; }
  .svd-btn.active-cam { background:rgba(16,185,129,0.25); border-color:var(--green); color:#6ee7b7; }
  .svd-btn.active-screen { background:rgba(255,42,133,0.25); border-color:var(--pink); color:#ffaec2; }

  .user-bar { height:58px; padding:0 10px; background:var(--bg-userbar); border-top:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; gap:6px; flex-shrink:0; overflow:visible; }
  .user-info { display:flex; align-items:center; gap:12px; padding:4px 6px; border-radius:6px; cursor:pointer; flex:1; min-width:0; overflow:visible; }
  .user-name-row { display:flex; align-items:center; gap:5px; min-width:0; }
  .user-name { font-size:13px; font-weight:800; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .user-sub { font-size:10px; color:var(--brand); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .user-bar-controls { display:flex; align-items:center; gap:4px; }
  .ub-ctrl-btn { width:32px; height:32px; aspect-ratio:1 / 1; clip-path:var(--hex-regular); background:#0d1829; border:none; color:var(--brand); font-size:13px; display:flex; align-items:center; justify-content:center; cursor:pointer; }
  .ub-ctrl-btn.off { background:rgba(255,42,133,0.25); color:var(--pink); }

  .main-chat { display:flex; flex-direction:column; min-width:0; min-height:0; height:100%; flex:1; }
  .audio-stream-header-card { margin:8px 12px 4px; padding:9px 12px; background:var(--bg-card); border:1px solid var(--border); border-radius:10px; display:flex; align-items:center; justify-content:space-between; gap:10px; flex-shrink:0; }
  .ash-left { display:flex; align-items:center; gap:8px; min-width:0; }
  .ash-label { font-size:9.5px; font-weight:800; color:var(--brand); text-transform:uppercase; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ash-channel { font-size:14px; font-weight:800; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ash-wave { flex:1; height:24px; display:flex; align-items:center; justify-content:center; gap:3px; overflow:hidden; max-width:260px; }
  .ash-bar { width:3px; height:100%; background:var(--brand); border-radius:2px; opacity:0.35; transform:scaleY(0.25); }
  body.voice-live .ash-bar { animation:eqPulse 0.9s ease-in-out infinite; }
  .ash-right { display:flex; align-items:center; gap:6px; flex-shrink:0; }

  .chat-search-wrap { display:flex; align-items:center; background:#050a12; border:1px solid var(--border); border-radius:6px; padding:0 8px; height:30px; }
  body.hide-search-bar .chat-search-wrap { display:none !important; }
  .chat-search-inp { background:transparent; border:none; color:#fff; font-size:12px; width:130px; outline:none; }

  .media-stage-dock { position:relative; margin:4px 12px; background:rgba(5,10,18,0.95); border:1px solid var(--cyan-border); border-radius:10px; padding:8px; display:none; flex-direction:column; gap:6px; height:var(--stage-height, 250px); min-height:42px; overflow:hidden; flex-shrink:0; }
  .media-stage-dock.show { display:flex; }
  .media-stage-dock.collapsed { height:42px !important; }
  .msd-header { display:flex; justify-content:space-between; align-items:center; gap:8px; border-bottom:1px solid var(--border); padding-bottom:5px; flex-wrap:wrap; flex-shrink:0; }
  .msd-title { font-size:10.5px; font-weight:800; color:var(--brand); text-transform:uppercase; }
  .msd-layout-btn { background:#0d1829; border:1px solid var(--border); color:var(--text-normal); padding:3px 8px; border-radius:4px; font-size:10px; font-weight:700; cursor:pointer; }
  .msd-layout-btn.active { background:var(--brand); color:#031518; border-color:var(--brand); }
  .screen-grid { flex:1; overflow-y:auto; min-height:0; display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:8px; width:100%; }
  .screen-grid.spotlight-mode { grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); }
  .screen-grid.spotlight-mode .screen-card.featured-tile { grid-column:1 / -1; }
  .screen-card { background:#04070d; border:1px solid var(--border); border-radius:8px; overflow:hidden; display:flex; flex-direction:column; cursor:pointer; }
  .screen-card.featured-tile { border-color:var(--brand); }
  .screen-card-head { display:flex; justify-content:space-between; align-items:center; padding:5px 8px; background:rgba(4,7,13,0.92); border-bottom:1px solid var(--border); font-size:10.5px; font-weight:700; color:var(--text-main); gap:5px; flex-wrap:wrap; }
  .screen-live-pill { background:var(--pink); color:#fff; font-size:8.5px; padding:1px 5px; border-radius:4px; margin-left:4px; }
  .screen-live-pill.cam { background:var(--green); color:#031518; }
  .screen-video-wrap { position:relative; width:100%; background:#000; display:flex; align-items:center; justify-content:center; min-height:110px; max-height:260px; overflow:hidden; flex:1; }
  .screen-card.featured-tile .screen-video-wrap { max-height:360px; }
  .screen-video-wrap video { width:100%; height:100%; max-height:360px; object-fit:contain; background:#000; display:block; }
  .screen-card.nsfw-masked .screen-video-wrap video { filter:blur(26px) brightness(0.3); }
  .media-nsfw-shield { position:absolute; inset:0; display:none; flex-direction:column; align-items:center; justify-content:center; gap:8px; background:rgba(4,7,13,0.85); color:var(--pink); font-size:11.5px; font-weight:800; z-index:5; cursor:pointer; }
  .screen-card.nsfw-masked .media-nsfw-shield { display:flex; }
  .btn-fs { background:#0d1829; border:1px solid var(--border); color:var(--brand); padding:3px 7px; border-radius:4px; font-size:10px; font-weight:700; cursor:pointer; }
  .stage-resize-handle { height:10px; width:100%; cursor:ns-resize; display:flex; align-items:center; justify-content:center; background:rgba(0,240,255,0.06); border-top:1px solid var(--border); flex-shrink:0; touch-action:none; }
  .stage-resize-handle::after { content:''; width:44px; height:4px; border-radius:4px; background:var(--brand); opacity:0.65; }

  .screen-video-wrap:fullscreen, .screen-video-wrap:-webkit-full-screen { width:100vw !important; height:100vh !important; max-height:100vh !important; background:#000 !important; display:flex !important; align-items:center !important; justify-content:center !important; padding:0 !important; margin:0 !important; }
  .screen-video-wrap:fullscreen video, .screen-video-wrap:-webkit-full-screen video { width:100% !important; height:100% !important; max-height:100vh !important; object-fit:contain !important; background:#000 !important; transform:none !important; filter:none !important; }

  .chat-scroll-area { flex:1; overflow-y:auto; padding:8px 12px; display:flex; flex-direction:column; gap:6px; min-height:0; }
  .messages-container { display:flex; flex-direction:column; gap:var(--msg-gap, 8px); }
  .msg-item { display:flex; gap:14px; padding:10px 12px; background:var(--bg-card); border:1px solid var(--border); border-radius:8px; overflow:visible; }
  body.compact-chat .msg-item { padding:6px 10px; }
  body.hide-timestamps .msg-time { display:none !important; }
  body.hide-inline-media .chat-inline-media, body.hide-inline-media .chat-inline-video { display:none !important; }
  .msg-head-line { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
  .msg-author { font-size:13.5px; font-weight:800; color:var(--brand); cursor:pointer; }
  .msg-time { font-size:10.5px; color:var(--text-muted); font-family:monospace; }
  .msg-text { font-size:var(--chat-font-size); color:var(--text-main); margin-top:3px; line-height:1.4; user-select:text; word-break:break-word; }
  .msg-text a { color:var(--brand); text-decoration:none; border-bottom:1px dashed var(--brand); }
  .chat-inline-media { max-width:min(100%,400px); max-height:240px; border-radius:6px; margin-top:6px; display:block; border:1px solid var(--cyan-border); }
  .chat-inline-video { max-width:min(100%,400px); max-height:250px; border-radius:6px; margin-top:6px; display:block; border:1px solid var(--cyan-border); background:#000; }
  .filtered-block-card { display:inline-flex; align-items:center; gap:8px; background:rgba(255,42,133,0.12); border:1px dashed var(--pink-border); color:#ff80a0; padding:6px 10px; border-radius:6px; font-size:12px; margin-top:4px; }
  .spoiler-blur-wrap { position:relative; display:inline-block; width:100%; background:#060b14; border:1px solid var(--pink-border); border-radius:6px; padding:8px 10px; margin-top:4px; cursor:pointer; }
  .spoiler-blur-content { filter:blur(8px); user-select:none; pointer-events:none; }
  .spoiler-blur-wrap.revealed .spoiler-blur-content { filter:none; user-select:text; pointer-events:auto; }
  .spoiler-badge { font-size:11px; font-weight:700; color:var(--pink); margin-bottom:4px; }
  .spoiler-blur-wrap.revealed .spoiler-badge { display:none; }

  .chat-bottom { padding:6px 12px 8px; flex-shrink:0; }
  .console-box { background:var(--bg-card); border:1px solid var(--cyan-border); border-radius:8px; padding:6px 10px 8px; display:flex; flex-direction:column; gap:5px; }
  .console-top-label { display:flex; justify-content:space-between; font-size:9px; font-weight:800; color:var(--text-muted); text-transform:uppercase; }
  .input-row { display:flex; align-items:center; gap:8px; }
  .chat-attach-btn { background:rgba(0,240,255,0.1); border:1px solid var(--cyan-border); color:var(--brand); width:36px; height:36px; border-radius:6px; font-size:17px; cursor:pointer; display:flex; align-items:center; justify-content:center; flex-shrink:0; }
  .chat-inp { flex:1; min-width:0; background:#050a12; border:1px solid var(--border); border-radius:6px; padding:8px 11px; color:var(--text-main); font-size:14px; outline:none; }

  .right-panel { width:245px; background:rgba(6,11,20,0.92); border-left:1px solid var(--border); padding:12px 10px; display:flex; flex-direction:column; gap:4px; overflow-y:auto; height:100%; }
  .telemetry-mini-card { background:var(--bg-card); border:1px solid var(--border); border-radius:8px; padding:9px 10px; margin-bottom:6px; font-size:10.5px; }
  .tm-row { display:flex; justify-content:space-between; color:var(--text-normal); margin-top:4px; font-family:monospace; }
  .tm-val { color:var(--brand); font-weight:700; }
  .right-sec-title { font-size:10.5px; text-transform:uppercase; color:var(--brand); font-weight:800; padding:8px 6px 4px; }
  .online-user-item { display:flex; align-items:center; gap:10px; padding:7px 8px; border-radius:6px; cursor:pointer; min-width:0; overflow:visible; }
  .online-user-item:hover { background:var(--bg-hover); }
  .member-text-col { flex:1; overflow:hidden; display:flex; flex-direction:column; min-width:0; }
  .member-nick-row { display:flex; align-items:center; gap:5px; font-size:13px; font-weight:700; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .member-status-sub { font-size:10px; color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .mini-btn { background:rgba(0,240,255,0.08); border:1px solid var(--border); color:var(--brand); padding:2px 7px; border-radius:4px; font-size:10px; font-weight:800; cursor:pointer; flex-shrink:0; }
  .friend-tag { font-size:9.5px; color:var(--green); font-weight:800; }

  .incoming-call-toast { position:fixed; top:52px; right:16px; width:310px; max-width:calc(100vw - 32px); background:rgba(6,12,24,0.98); border:2px solid var(--green); box-shadow:0 0 26px rgba(16,185,129,0.5); border-radius:12px; padding:14px; z-index:1050; display:none; flex-direction:column; gap:10px; }
  .incoming-call-toast.show { display:flex; }

  .profile-drawer-backdrop { position:fixed; inset:0; background:rgba(2,5,10,0.68); backdrop-filter:blur(3px); z-index:970; display:none; }
  .profile-drawer-backdrop.open { display:block; }
  .profile-slide-drawer { position:fixed; top:0; right:0; bottom:0; width:385px; max-width:96vw; z-index:975; transform:translateX(106%); transition:transform 0.26s cubic-bezier(0.16,1,0.3,1); display:flex; flex-direction:column; justify-content:center; align-items:center; padding:12px; overflow-y:auto; pointer-events:none; }
  .profile-slide-drawer.open { transform:translateX(0); pointer-events:auto; }
  .dp-close-x { position:absolute; top:14px; right:14px; width:32px; height:32px; border-radius:6px; background:rgba(4,7,13,0.88); border:1px solid var(--border); color:#fff; font-weight:800; cursor:pointer; z-index:12; }

  .bottom-status-footer { height:24px; background:#03060b; border-top:1px solid var(--border); padding:0 14px; display:flex; align-items:center; justify-content:space-between; font-size:10px; font-family:monospace; color:var(--text-muted); flex-shrink:0; }
  .bsf-green { color:var(--brand); font-weight:700; }

  .btn-cyan { background:var(--brand); color:#031518; border:none; padding:8px 14px; border-radius:6px; font-weight:800; font-size:11.5px; text-transform:uppercase; cursor:pointer; white-space:nowrap; }
  .btn-danger { background:var(--pink); color:#fff; border:none; padding:8px 12px; border-radius:6px; font-weight:800; font-size:11.5px; text-transform:uppercase; cursor:pointer; }
  .btn-login-mini { background:#0d1829; border:1px solid var(--border); color:var(--brand); padding:6px 10px; border-radius:6px; font-size:11px; font-weight:700; cursor:pointer; }
  .btn-tg { background:var(--brand); color:#031518; border:none; width:100%; padding:10px 14px; border-radius:6px; font-weight:800; font-size:12.5px; text-transform:uppercase; cursor:pointer; margin-bottom:10px; }

  .modal-backdrop { position:fixed; inset:0; background:rgba(2,5,10,0.86); backdrop-filter:blur(5px); display:none; align-items:center; justify-content:center; z-index:999; padding:10px; }
  .modal-backdrop.open { display:flex; }
  .modal-box { background:#070d17; border:1px solid var(--brand); border-radius:10px; padding:18px; width:410px; max-width:100%; }
  .modal-box input[type="text"],.modal-box input[type="password"],.modal-box textarea,.modal-box select { width:100%; padding:10px; background:#040810; border:1px solid var(--border); border-radius:6px; color:#fff; margin-bottom:10px; font-size:14px; outline:none; }
  .link-box { background:#040810; border:1px dashed var(--brand); padding:10px; color:var(--brand); font-size:12px; word-break:break-all; margin-bottom:10px; border-radius:6px; display:block; text-align:center; text-decoration:none; }
  .auth-tabs { display:grid; grid-template-columns:repeat(3,1fr); gap:5px; margin-bottom:12px; background:#040810; padding:4px; border-radius:6px; border:1px solid var(--border); }
  .auth-tab { padding:7px 4px; font-size:11px; font-weight:800; text-align:center; cursor:pointer; color:var(--text-muted); border-radius:4px; }
  .auth-tab.active { background:var(--brand); color:#031518; }

  .settings-modal-box { background:#070d17; border:1px solid var(--brand); border-radius:10px; width:900px; max-width:100%; height:640px; max-height:92dvh; display:grid; grid-template-columns:220px minmax(0,1fr); overflow:hidden; }
  .settings-nav { background:#050911; border-right:1px solid var(--border); padding:14px 10px; display:flex; flex-direction:column; gap:4px; overflow-y:auto; }
  .settings-nav-label { font-size:10px; font-weight:800; text-transform:uppercase; color:var(--brand); padding:6px 10px 3px; }
  .settings-nav-btn { padding:8px 10px; border-radius:6px; font-size:12.5px; font-weight:600; color:var(--text-muted); cursor:pointer; display:flex; align-items:center; gap:8px; white-space:nowrap; flex-shrink:0; }
  .settings-nav-btn.active { background:var(--bg-active); color:var(--brand); border-left:2px solid var(--brand); }
  .settings-content { padding:18px 20px; overflow-y:auto; display:flex; flex-direction:column; gap:14px; min-width:0; }
  .settings-pane { display:none; flex-direction:column; gap:12px; min-width:0; }
  .settings-pane.active { display:flex; }
  .settings-head { display:flex; justify-content:space-between; align-items:center; gap:10px; border-bottom:1px solid var(--border); padding-bottom:10px; flex-wrap:wrap; }
  .settings-head h3 { font-size:15px; font-weight:800; color:var(--brand); text-transform:uppercase; }
  .field-label { font-size:10.5px; font-weight:800; text-transform:uppercase; color:var(--brand); margin-bottom:6px; display:block; }
  .settings-card { background:rgba(4,8,16,0.9); border:1px solid var(--border); border-radius:8px; padding:14px; display:flex; flex-direction:column; gap:10px; }
  .settings-grid-2 { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:10px; }
  .settings-card input[type="text"],.settings-card input[type="password"],.settings-card textarea,.settings-card select { width:100%; padding:8px 10px; background:#03060c; border:1px solid var(--border); border-radius:6px; color:#fff; font-size:14px; outline:none; }
  .toggle-row { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:7px 0; border-bottom:1px solid var(--border); }
  .toggle-row:last-child { border-bottom:none; }
  .toggle-title { font-size:13px; font-weight:600; color:#fff; }
  .cyber-switch { position:relative; display:inline-block; width:40px; height:22px; flex-shrink:0; cursor:pointer; }
  .cyber-switch input { opacity:0; width:0; height:0; }
  .cyber-slider { position:absolute; inset:0; background:#101929; border:1px solid var(--border); border-radius:20px; transition:0.2s; }
  .cyber-slider::before { content:''; position:absolute; width:14px; height:14px; left:3px; top:3px; background:var(--text-muted); clip-path:var(--hex-regular); transition:0.2s; }
  .cyber-switch input:checked + .cyber-slider { background:rgba(0,240,255,0.22); border-color:var(--brand); }
  .cyber-switch input:checked + .cyber-slider::before { transform:translateX(18px); background:var(--brand); }
  .cyber-range { -webkit-appearance:none; appearance:none; width:100%; height:6px; background:#03060c; border:1px solid var(--border); border-radius:4px; outline:none; margin-top:4px; }
  .cyber-range::-webkit-slider-thumb { -webkit-appearance:none; width:16px; height:16px; clip-path:var(--hex-regular); background:var(--brand); cursor:pointer; }
  .color-swatches { display:flex; gap:8px; flex-wrap:wrap; }
  .color-swatch { width:26px; height:26px; aspect-ratio:1 / 1; clip-path:var(--hex-regular); cursor:pointer; }
  .mic-meter-wrap { width:100%; height:8px; background:#03060c; border:1px solid var(--border); border-radius:4px; overflow:hidden; }
  .mic-meter-bar { height:100%; width:0%; background:linear-gradient(90deg,var(--green),var(--brand),var(--pink)); transition:width 0.06s; }

  .fx-sets-grid { display:flex; flex-direction:column; gap:14px; }
  .fx-bundle-card { border-radius:12px; padding:14px 16px; display:flex; align-items:center; justify-content:space-between; gap:14px; border:1.5px solid var(--border); background:rgba(5,10,18,0.94); }
  .fx-bundle-card.set1-card { border-color:#ff2a85; box-shadow:0 0 20px rgba(255,42,133,0.28); background:linear-gradient(135deg,rgba(255,42,133,0.18),rgba(255,153,200,0.1),rgba(5,10,18,0.96)); }
  .fx-bundle-card.set2-card { border-color:#fcee09; box-shadow:0 0 20px rgba(252,238,9,0.24); background:linear-gradient(135deg,rgba(252,238,9,0.16),rgba(0,240,255,0.1),rgba(5,10,18,0.96)); }
  .fx-bundle-card.set3-card { border-color:#00f0ff; box-shadow:0 0 20px rgba(0,240,255,0.28); background:linear-gradient(135deg,rgba(0,240,255,0.18),rgba(255,30,86,0.12),rgba(5,10,18,0.96)); }
  .fxb-left { display:flex; align-items:center; gap:14px; min-width:0; flex:1; }
  .fxb-preview-pair { display:flex; align-items:center; gap:10px; flex-shrink:0; }

  .keybind-row { display:flex; justify-content:space-between; align-items:center; padding:9px 12px; background:#040810; border:1px solid var(--border); border-radius:6px; gap:10px; flex-wrap:wrap; }
  .kb-btn { background:#0d1829; border:1px solid var(--cyan-border); color:var(--brand); font-family:monospace; font-size:12px; font-weight:800; padding:6px 14px; border-radius:5px; cursor:pointer; min-width:130px; text-align:center; }
  .kb-btn.recording { background:rgba(255,42,133,0.25); border-color:var(--pink); color:#fff; }

  .mob-top-btn { display:none; background:rgba(0,240,255,0.08); border:1px solid var(--border); border-radius:6px; color:var(--brand); width:32px; height:32px; align-items:center; justify-content:center; font-size:17px; cursor:pointer; flex-shrink:0; }
  .mob-drawer-backdrop { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.74); z-index:940; }
  .mob-bottom-nav { display:none; height:calc(54px + env(safe-area-inset-bottom, 0px)); padding-bottom:env(safe-area-inset-bottom, 0px); background:#04070d; border-top:1px solid var(--border); grid-template-columns:repeat(5,1fr); align-items:center; flex-shrink:0; z-index:960; }
  .mob-nav-item { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px; height:100%; color:var(--text-muted); font-size:10px; font-weight:700; cursor:pointer; }
  .mob-nav-item.active { color:var(--brand); background:rgba(0,240,255,0.08); }

  @media (max-width:900px) {
    .tt-proto-pill,.tt-cyber-tag,.ash-wave,.bottom-status-footer,.ss-left span:first-child { display:none; }
    .top-telemetry-bar { height:44px; padding:0 10px; }
    .sub-sync-bar { height:34px; padding:0 10px; }
    .workspace { display:flex; flex-direction:column; flex:1; min-height:0; }
    .main-chat { flex:1; width:100%; height:100%; min-height:0; }
    .mob-top-btn { display:inline-flex; }
    .mob-bottom-nav { display:grid; }
    .servers-rail { position:fixed; top:0; bottom:calc(54px + env(safe-area-inset-bottom, 0px)); left:0; width:64px; z-index:955; transform:translateX(-340px); transition:transform 0.24s ease; }
    .channels-panel { position:fixed; top:0; bottom:calc(54px + env(safe-area-inset-bottom, 0px)); left:64px; width:calc(100vw - 64px); max-width:265px; z-index:955; transform:translateX(-340px); transition:transform 0.24s ease; box-shadow:8px 0 24px rgba(0,0,0,0.8); }
    body.mob-left-open .servers-rail, body.mob-left-open .channels-panel { transform:translateX(0); }
    .right-panel { position:fixed; top:0; bottom:calc(54px + env(safe-area-inset-bottom, 0px)); right:0; width:min(84vw,280px); z-index:955; transform:translateX(105%); transition:transform 0.24s ease; box-shadow:-8px 0 24px rgba(0,0,0,0.8); }
    body.mob-right-open .right-panel { transform:translateX(0); }
    body.mob-left-open .mob-drawer-backdrop, body.mob-right-open .mob-drawer-backdrop { display:block; }
    .audio-stream-header-card { margin:6px 10px 2px; padding:8px 10px; }
    .chat-search-inp { width:90px; }
    .chat-scroll-area { padding:6px 10px; }
    .chat-bottom { padding:4px 10px 6px; }
    .chat-inp { font-size:16px; padding:8px 10px; }
    .profile-slide-drawer { width:100vw; max-width:100vw; padding:12px; }
    .settings-modal-box { grid-template-columns:1fr; grid-template-rows:auto 1fr; width:100vw; height:100dvh; max-height:100dvh; border-radius:0; }
    .settings-nav { flex-direction:row; overflow-x:auto; padding:8px 10px; border-right:none; border-bottom:1px solid var(--border); gap:6px; }
    .settings-nav::-webkit-scrollbar { display:none; }
    .settings-nav-label { display:none; }
    .settings-nav-btn { border-left:none; border-bottom:2px solid transparent; padding:7px 10px; }
    .settings-nav-btn.active { border-left:none; border-bottom:2px solid var(--brand); }
    .settings-content { padding:14px; }
    .settings-grid-2,.photo-upload-bar,.fx-bundle-card,.fxb-left,.theme-grid { grid-template-columns:1fr; flex-direction:column; align-items:flex-start; }
    .fx-bundle-card button { width:100%; }
  }
</style>
</head>
<body>
  <div class="streamer-banner" id="streamer-banner">
    <span>🟣 РЕЖИМ СТРИМЕРА АКТИВЕН — ССЫЛКИ, КОДЫ И ЗВУКИ УВЕДОМЛЕНИЙ СКРЫТЫ</span>
    <button class="btn-login-mini" style="padding:2px 8px;font-size:10px;" onclick="toggleStreamerMode(false)">ОТКЛЮЧИТЬ</button>
  </div>

  <div class="top-telemetry-bar">
    <div class="tt-left">
      <button class="mob-top-btn" onclick="toggleMobileLeft()">☰</button>
      <div class="tt-logo"><span style="color:var(--brand);">⚡</span><span>GEEK</span></div>
      <span class="tt-cyber-tag">CYBER.NET</span>
      <span class="tt-proto-pill">МЕСТО ДЛЯ СВОИХ // P2P ПРОТОКОЛ</span>
    </div>
    <div class="tt-right">
      <div class="tt-node-pill"><span class="tt-node-dot"></span><span id="tt-node-label">cy-4371</span></div>
      <button class="tt-invite-btn" onclick="openInviteModal()">+ ПРИГЛАСИТЬ</button>
    </div>
  </div>

  <div class="sub-sync-bar">
    <div class="ss-left"><span>● АКТИВНАЯ СЕТЬ:</span><span style="color:#fff;font-weight:800;">P2P СИНХРОНИЗАЦИЯ</span></div>
    <div class="ss-right">
      <button class="ss-btn" onclick="if(window.innerWidth<=900)toggleMobileRight();else document.body.classList.toggle('hide-members-panel');">👥 УЧАСТНИКИ</button>
    </div>
  </div>

  <div class="app-layout">
    <div class="mob-drawer-backdrop" onclick="closeMobileDrawers()"></div>
    <div class="servers-rail">
      <div class="srv-pill-wrap" id="friends-hub-pill" title="Друзья и Личные сообщения" onclick="openFriendsAndDmHub()">
        <span class="srv-pill-bar"></span>
        <div class="srv-ico friends-hub-ico">👥</div>
        <span class="dm-total-badge" id="dm-total-badge">0</span>
      </div>
      <div id="servers-list-box" style="display:flex;flex-direction:column;gap:10px;align-items:center;width:100%;"></div>
      <div class="srv-ico-action" title="Создать сервер" onclick="openCreateServerModal()">+</div>
    </div>

    <div class="workspace">
      <div class="channels-panel">
        <div class="srv-header">
          <div style="min-width:0;"><div class="srv-sub-label" id="srv-sub-label">ОТКРЫТЫЙ УЗЕЛ</div><div class="srv-title" id="srv-title-label">Ночной клуб</div></div>
          <div style="display:flex;gap:5px;align-items:center;">
            <span class="srv-badge-open" id="btn-srv-settings" onclick="openServerSettingsModal()" title="Настройки сервера">⚙️</span>
            <span class="srv-badge-open" onclick="openInviteModal()">Ссылка</span>
          </div>
        </div>
        <div class="packet-card">
          <div><div class="pk-label">ОЧЕРЕДЬ ПАКЕТОВ</div><div class="pk-val">108.4 FM // P2P</div></div>
          <span class="pk-live">▲ LIVE</span>
        </div>
        <div class="channels-scroll">
          <div id="dm-left-section">
            <div class="cat-header" style="color:var(--pink);"><span>💬 ДРУЗЬЯ И ЛИЧНЫЕ ЧАТЫ</span></div>
            <div id="dm-channels-list"></div>
          </div>

          <div id="server-channels-section">
            <div class="cat-header"><span>◈ ТЕКСТОВЫЕ КАНАЛЫ</span><button class="cat-add-btn" onclick="openCreateChannelModal('text')">+</button></div>
            <div id="text-channels-list"></div>
            <button class="btn-create-ch-wide" onclick="openCreateChannelModal('text')"><span>СОЗДАТЬ НОВЫЙ КАНАЛ</span><span style="color:var(--brand);">+</span></button>
            <div class="cat-header" style="margin-top:6px;"><span>🔊 ГОЛОСОВЫЕ КАНАЛЫ</span><button class="cat-add-btn" onclick="openCreateChannelModal('voice')">+</button></div>
            <div id="voice-channels-list"></div>
          </div>
        </div>

        <div class="sidebar-voice-dock" id="voice-panel-card">
          <div class="svd-top">
            <div style="min-width:0;">
              <div class="svd-state-row idle" id="svd-state-text">📡 ГОЛОСОВОЙ КАНАЛ</div>
              <div class="svd-channel-name" id="voice-panel-title">Ночной эфир</div>
            </div>
            <button class="svd-connect-btn" id="connect-voice-btn" onclick="toggleVoiceCall()">ВОЙТИ</button>
          </div>
          <button class="return-call-btn" id="btn-return-dm-call" onclick="returnToDirectCall()">📞 ВЕРНУТЬСЯ В ЛИЧНЫЙ ЗВОНОК</button>
          <div class="svd-actions">
            <button class="svd-btn" id="cam-btn" onclick="toggleWebcam()">📷 Камера</button>
            <button class="svd-btn" id="screen-btn" onclick="toggleScreenShare()">🖥️ Экран</button>
          </div>
          <div id="audio-box" style="display:none;"></div>
        </div>

        <div class="user-bar">
          <div class="user-info" onclick="openUserProfileCard(getMyMemberObject())">
            <div class="hex-wrap" id="user-ava-wrap" style="width:40px;height:40px;">
              <div class="hex-border"><div class="hex-core" id="user-ava" style="font-size:11px;">ГО</div></div>
              <img class="mini-frame-overlay" id="user-ava-frame-img" style="display:none;" alt="">
              <span class="hex-status-dot" id="user-presence-dot"></span>
            </div>
            <div style="overflow:hidden;min-width:0;flex:1;">
              <div class="user-name-row"><span class="user-name" id="user-name-label">Гость</span><span id="user-bar-badge-slot"></span></div>
              <div class="user-sub" id="user-email-label">В сети</div>
            </div>
          </div>
          <div class="user-bar-controls">
            <button class="ub-ctrl-btn" id="mute-btn" onclick="if(inVoice)toggleMute();else toggleVoiceCall();">🎤</button>
            <button class="ub-ctrl-btn" id="deafen-btn" onclick="if(inVoice)toggleDeafen();else openSettingsModal('voice');">🎧</button>
            <button class="ub-ctrl-btn" title="Настройки" onclick="openSettingsModal('profile')">⚙️</button>
          </div>
        </div>
      </div>

      <div class="main-chat">
        <div class="audio-stream-header-card">
          <div class="ash-left">
            <span style="color:var(--brand);font-size:18px;font-weight:900;">#</span>
            <div style="min-width:0;"><div class="ash-label" id="top-ch-desc">АКТИВНЫЙ АУДИО ПОТОК // КАНАЛ</div><div class="ash-channel" id="top-ch-name">общий</div></div>
          </div>
          <div class="ash-wave">
            <div class="ash-bar" style="animation-delay:0s"></div><div class="ash-bar" style="animation-delay:.2s"></div><div class="ash-bar" style="animation-delay:.4s"></div><div class="ash-bar" style="animation-delay:.1s"></div><div class="ash-bar" style="animation-delay:.3s"></div><div class="ash-bar" style="animation-delay:.5s"></div><div class="ash-bar" style="animation-delay:.15s"></div><div class="ash-bar" style="animation-delay:.35s"></div>
          </div>
          <div class="ash-right">
            <div class="chat-search-wrap">
              <span style="font-size:11px;color:var(--text-muted);margin-right:4px;">🔍</span>
              <input type="text" id="chat-search-inp" class="chat-search-inp" placeholder="Поиск в чате..." oninput="rerenderChatMessages()">
            </div>
            <button class="btn-login-mini" onclick="openSettingsModal('profile')">⚙️ Настройки</button>
          </div>
        </div>

        <div class="media-stage-dock" id="media-stage-dock">
          <div class="msd-header">
            <span class="msd-title">📹 ТРАНСЛЯЦИИ В КАНАЛЕ</span>
            <div style="display:flex;gap:6px;">
              <button class="msd-layout-btn active" id="btn-stage-grid" onclick="setStageLayout('grid')">⊞ Сетка</button>
              <button class="msd-layout-btn" id="btn-stage-spot" onclick="setStageLayout('spotlight')">⊡ Фокус</button>
              <button class="msd-layout-btn" id="btn-stage-collapse" onclick="toggleStageCollapse()">▲ Свернуть</button>
            </div>
          </div>
          <div class="screen-grid" id="screen-grid"></div>
          <div class="stage-resize-handle" id="stage-resize-bar" title="Потяните вверх или вниз"></div>
        </div>

        <div class="chat-scroll-area" id="chat-scroll"><div class="messages-container" id="messages-list"></div></div>

        <div class="chat-bottom">
          <div class="console-box">
            <div class="console-top-label"><span>ОКНО ВВОДА // КОНСОЛЬ</span><span id="banner-desc">P2P КАНАЛ АКТИВЕН</span></div>
            <input type="file" id="chat-media-inp" accept="image/*,video/mp4,video/webm" style="display:none;" onchange="handleChatMediaUpload(event)">
            <form class="input-row" onsubmit="sendChatMessage(event)">
              <button type="button" class="chat-attach-btn" title="Отправить фото или видео" onclick="document.getElementById('chat-media-inp').click()">📎</button>
              <input type="text" id="chat-input" class="chat-inp" placeholder="Написать сообщение..." autocomplete="off" maxlength="1000">
              <button type="submit" class="btn-cyan">ОТПРАВИТЬ</button>
            </form>
          </div>
        </div>
      </div>

      <div class="right-panel">
        <div class="telemetry-mini-card">
          <div style="font-size:9.5px;font-weight:800;color:var(--brand);">СТАТИСТИКА КАНАЛА</div>
          <div class="tm-row"><span>P2P Stability:</span><span class="tm-val">99.8%</span></div>
          <div class="tm-row"><span>Latency:</span><span class="tm-val">18ms</span></div>
        </div>
        <div class="right-sec-title">⬢ В сети — <span id="online-count">0</span></div>
        <div id="online-users-box"></div>
        <div class="right-sec-title">⬡ Не в сети — <span id="total-members-count">0</span></div>
        <div id="offline-users-box"></div>
        <div class="right-sec-title" style="margin-top:6px;">◈ Друзья — <span id="friends-count">0</span></div>
        <div id="requests-box"></div><div id="friends-box"></div>
      </div>
    </div>
  </div>

  <div class="vc-user-popover" id="vc-user-popover">
    <div class="vup-head">
      <div id="vup-ava"></div>
      <div style="flex:1;min-width:0;">
        <div id="vup-nick" style="font-size:14px;font-weight:900;color:#fff;overflow:hidden;text-overflow:ellipsis;">Собеседник</div>
        <div id="vup-sub" style="font-size:10px;color:var(--green);font-weight:700;">🔊 В голосовом эфире</div>
      </div>
    </div>
    <div class="vup-vol-box" id="vup-vol-wrap">
      <div class="vup-vol-top"><span>🔊 ГРОМКОСТЬ СОБЕСЕДНИКА</span><span id="vup-vol-lbl">100%</span></div>
      <input type="range" class="cyber-range" id="vup-vol-range" min="0" max="200" value="100">
    </div>
    <div class="vup-actions">
      <button class="vup-btn" id="vup-btn-dm">💬 Написать лично (ЛС)</button>
      <button class="vup-btn" id="vup-btn-call">📞 Личный звонок 1-на-1</button>
      <button class="vup-btn" id="vup-btn-prof">👤 Открыть профиль</button>
      <button class="vup-btn" id="vup-btn-friend">➕ Добавить в друзья</button>
    </div>
  </div>

  <div class="incoming-call-toast" id="incoming-call-toast">
    <div style="display:flex;align-items:center;gap:10px;">
      <div id="inc-call-ava"></div>
      <div style="flex:1;min-width:0;">
        <div style="font-size:10px;font-weight:800;color:var(--green);text-transform:uppercase;">📞 ВХОДЯЩИЙ ЛИЧНЫЙ ЗВОНОК</div>
        <div id="inc-call-nick" style="font-size:15px;font-weight:900;color:#fff;overflow:hidden;text-overflow:ellipsis;">Собеседник</div>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
      <button class="btn-cyan" style="background:var(--green);color:#031518;" onclick="acceptDirectCall()">📞 ПРИНЯТЬ</button>
      <button class="btn-danger" onclick="declineDirectCall()">✕ СБРОСИТЬ</button>
    </div>
  </div>

  <div class="profile-drawer-backdrop" id="view-profile-backdrop" onclick="closeViewProfileModal()"></div>
  <div class="profile-slide-drawer" id="view-profile-drawer">
    <div class="profile-surface" id="vp-surface">
      <div class="profile-custom-bg" id="vp-custom-bg"></div>
      <div class="profile-frame-overlay"></div>
      <button class="dp-close-x" onclick="closeViewProfileModal()">✕</button>
      <div class="dp-body">
        <div class="cyber-diode-scene" id="vp-hero-stage"></div>
        <div class="dp-nick-line">
          <span class="dp-nick" id="vp-nick">Участник</span>
          <span id="vp-badge-slot"></span>
          <span class="status-pill on" id="vp-online-pill">В СЕТИ</span>
        </div>
        <div class="dp-status" id="vp-status"></div>
        <div class="dp-sec"><div class="dp-sec-title">ОБО МНЕ // ДОСЬЕ</div><div class="dp-bio" id="vp-bio"></div></div>
        <div class="dp-sec"><div class="dp-sec-title">ИНТЕРЕСЫ И ТЕГИ</div><div class="dp-tags" id="vp-tags"></div></div>
        <div class="dp-sec"><div class="dp-sec-title">АКТИВНАЯ РАМКА И НАБОР</div><div style="font-size:11px;color:var(--text-normal);font-weight:700;" id="vp-fx-label">Стандартный контур</div></div>
        <div class="dp-actions-col">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:7px;" id="vp-comm-btns-row">
            <button class="btn-login-mini" id="vp-mention-btn">💬 Личное сообщение</button>
            <button class="btn-login-mini" id="vp-call-btn">📞 Позвонить лично</button>
          </div>
          <button class="btn-cyan" id="vp-friend-btn" style="width:100%;">+ Добавить в друзья</button>
        </div>
      </div>
    </div>
  </div>

  <div class="bottom-status-footer">
    <span id="footer-keybind-hint">ГОРЯЧИЕ КЛАВИШИ АКТИВНЫ</span>
    <span class="bsf-green">GEEK P2P ONLINE // Secure // E2EE // Latency 18ms</span>
  </div>

  <div class="mob-bottom-nav" id="mob-bottom-nav">
    <div class="mob-nav-item" id="mob-tab-left" onclick="toggleMobileLeft()"><span>☰</span><span>Каналы</span></div>
    <div class="mob-nav-item active" id="mob-tab-chat" onclick="closeMobileDrawers()"><span>◈</span><span>Чат</span></div>
    <div class="mob-nav-item" id="mob-tab-voice" onclick="jumpToActiveVoiceChannel()"><span>🔊</span><span>Голос</span></div>
    <div class="mob-nav-item" id="mob-tab-right" onclick="toggleMobileRight()"><span>⬢</span><span>Участники</span></div>
    <div class="mob-nav-item" id="mob-tab-profile" onclick="openSettingsModal('profile')"><span>⚙️</span><span>Настройки</span></div>
  </div>

  <div class="modal-backdrop" id="settings-modal" onclick="if(event.target===this)closeSettingsModal()">
    <div class="settings-modal-box">
      <div class="settings-nav">
        <div class="settings-nav-label">Профиль и эффекты</div>
        <div class="settings-nav-btn active" data-pane="profile" onclick="switchSettingsPane('profile')">⬢ Мой профиль</div>
        <div class="settings-nav-btn" data-pane="fx" onclick="switchSettingsPane('fx')">✨ Эффекты (3 набора)</div>
        <div class="settings-nav-btn" data-pane="keybinds" onclick="switchSettingsPane('keybinds')">⌨️ Горячие клавиши</div>
        <div class="settings-nav-btn" data-pane="account" onclick="switchSettingsPane('account')">🔑 Учётная запись</div>
        <div class="settings-nav-label">Система</div>
        <div class="settings-nav-btn" data-pane="safety" onclick="switchSettingsPane('safety')">🛡️ Фильтр 18+</div>
        <div class="settings-nav-btn" data-pane="voice" onclick="switchSettingsPane('voice')">🎙️ Голос и видео</div>
        <div class="settings-nav-btn" data-pane="appearance" onclick="switchSettingsPane('appearance')">🎨 Внешний вид</div>
        <div class="settings-nav-btn" data-pane="notifications" onclick="switchSettingsPane('notifications')">🔔 Уведомления</div>
        <div style="margin-top:auto;padding-top:10px;"><button class="btn-login-mini" style="width:100%;" onclick="closeSettingsModal()">✕ ЗАКРЫТЬ</button></div>
      </div>
      <div class="settings-content">
        <div class="settings-pane active" id="pane-profile">
          <div class="settings-head"><h3>⬢ Мой профиль и фото</h3><button class="btn-cyan" onclick="saveProfileSettings()">СОХРАНИТЬ</button></div>
          <input type="file" id="inp-ava-file" accept="image/*" style="display:none;" onchange="handleCustomImageUpload(event, 'avatar')">
          <input type="file" id="inp-bg-file" accept="image/*" style="display:none;" onchange="handleCustomImageUpload(event, 'banner')">
          <div class="photo-upload-bar">
            <div class="pub-col">
              <span class="pub-title">📷 Фото аватара</span>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn-cyan" style="flex:1;" onclick="document.getElementById('inp-ava-file').click()">ЗАГРУЗИТЬ ФОТО</button>
                <button type="button" class="btn-login-mini" onclick="clearCustomImage('avatar')">✕ Сброс</button>
              </div>
            </div>
            <div class="pub-col">
              <span class="pub-title">🖼️ Фон баннера</span>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn-cyan" style="flex:1;" onclick="document.getElementById('inp-bg-file').click()">ЗАГРУЗИТЬ ФОН</button>
                <button type="button" class="btn-login-mini" onclick="clearCustomImage('banner')">✕ Сброс</button>
              </div>
            </div>
          </div>

          <div class="profile-surface" id="preview-surface">
            <div class="profile-custom-bg" id="preview-custom-bg"></div>
            <div class="profile-frame-overlay"></div>
            <div class="dp-body">
              <div class="cyber-diode-scene" id="preview-hero-stage" onclick="document.getElementById('inp-ava-file').click()"></div>
              <div class="dp-nick-line"><span class="dp-nick" id="preview-nick">Гость</span><span id="preview-badge-slot"></span></div>
              <div class="dp-status" id="preview-status"></div>
              <div class="dp-sec"><div class="dp-sec-title">ОБО МНЕ // ДОСЬЕ</div><div class="dp-bio" id="preview-bio"></div></div>
              <div class="dp-sec"><div class="dp-sec-title">ИНТЕРЕСЫ И ТЕГИ</div><div class="dp-tags" id="preview-tags"></div></div>
              <div class="dp-sec"><div class="dp-sec-title">АКТИВНАЯ РАМКА И НАБОР</div><div style="font-size:11px;color:var(--text-normal);font-weight:700;" id="preview-fx-label">Набор 1</div></div>
            </div>
          </div>

          <div class="settings-card">
            <div class="settings-grid-2">
              <div><label class="field-label">Позывной (Никнейм)</label><input type="text" id="prof-nick-inp" maxlength="24" oninput="updateProfilePreview()"></div>
              <div><label class="field-label">Статус</label><select id="prof-presence-sel" onchange="updateProfilePreview()"><option value="online">⬢ В сети</option><option value="idle">🌙 Не активен</option><option value="dnd">⛔ Не беспокоить</option><option value="invisible">⬡ Невидимка</option></select></div>
            </div>
            <div><label class="field-label">Пользовательский статус</label><input type="text" id="prof-status-inp" maxlength="60" oninput="updateProfilePreview()"></div>
            <div><label class="field-label">О себе</label><textarea id="prof-bio-inp" rows="2" maxlength="220" oninput="updateProfilePreview()"></textarea></div>
            <div><label class="field-label">Интересы (через запятую)</label><input type="text" id="prof-interests-inp" maxlength="140" oninput="updateProfilePreview()"></div>
            <div class="settings-grid-2">
              <div><label class="field-label">Цвет подсветки</label><div class="color-swatches"><div class="color-swatch" style="background:#00f0ff;" onclick="selectBannerColor('#00f0ff')"></div><div class="color-swatch" style="background:#ff2a85;" onclick="selectBannerColor('#ff2a85')"></div><div class="color-swatch" style="background:#10b981;" onclick="selectBannerColor('#10b981')"></div><div class="color-swatch" style="background:#fcee09;" onclick="selectBannerColor('#fcee09')"></div><div class="color-swatch" style="background:#b829ff;" onclick="selectBannerColor('#b829ff')"></div></div></div>
              <div><label class="field-label">Цвет аватара</label><div class="color-swatches"><div class="color-swatch" style="background:#3b82f6;" onclick="selectAvatarColor('#3b82f6')"></div><div class="color-swatch" style="background:#ff2a85;" onclick="selectAvatarColor('#ff2a85')"></div><div class="color-swatch" style="background:#00f0ff;" onclick="selectAvatarColor('#00f0ff')"></div><div class="color-swatch" style="background:#10b981;" onclick="selectAvatarColor('#10b981')"></div><div class="color-swatch" style="background:#b829ff;" onclick="selectAvatarColor('#b829ff')"></div></div></div>
            </div>
          </div>
        </div>

        <div class="settings-pane" id="pane-fx">
          <div class="settings-head"><h3>✨ Эффекты (3 кастомных набора)</h3><button class="btn-login-mini" id="btn-disable-fx" onclick="selectEffectSet('')">Отключить</button></div>
          <div class="fx-sets-grid">
            <div class="fx-bundle-card set1-card">
              <div class="fxb-left"><div class="fxb-preview-pair"><div id="fx-demo-slot-1"></div></div><div><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span style="font-size:15px;font-weight:900;color:#ff99c8;">Набор 1: Неон-Сакура</span><span class="cyber-badge b-set1">🌸 SAKURA</span></div><div style="font-size:12px;color:var(--text-normal);margin-top:4px;">Цветущая ветка сакуры, падающие лепестки и розово-фиолетовый неон.</div></div></div>
              <button class="btn-cyan" id="btn-fx-set1" onclick="selectEffectSet('set1')">🎁 ЗАБРАТЬ</button>
            </div>
            <div class="fx-bundle-card set2-card">
              <div class="fxb-left"><div class="fxb-preview-pair"><div id="fx-demo-slot-2"></div></div><div><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span style="font-size:15px;font-weight:900;color:#fcee09;">Набор 2: Кибер-Гирлянда</span><span class="cyber-badge b-set2">💡 CYBER LIGHTS</span></div><div style="font-size:12px;color:var(--text-normal);margin-top:4px;">Неоновые лампочки по верхнему краю профиля и золотой контур.</div></div></div>
              <button class="btn-cyan" id="btn-fx-set2" onclick="selectEffectSet('set2')">🎁 ЗАБРАТЬ</button>
            </div>
            <div class="fx-bundle-card set3-card">
              <div class="fxb-left"><div class="fxb-preview-pair"><div id="fx-demo-slot-3"></div></div><div><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span style="font-size:15px;font-weight:900;color:#00f0ff;">Набор 3: Шторм и Молнии</span><span class="cyber-badge b-set3">⚡ STORM</span></div><div style="font-size:12px;color:var(--text-normal);margin-top:4px;">Вспышки электрических молний, энерго-сферы и бирюзово-алый луч.</div></div></div>
              <button class="btn-cyan" id="btn-fx-set3" onclick="selectEffectSet('set3')">🎁 ЗАБРАТЬ</button>
            </div>
          </div>
        </div>

        <div class="settings-pane" id="pane-keybinds">
          <div class="settings-head"><h3>⌨️ Горячие клавиши</h3><button class="btn-login-mini" onclick="resetKeybindsToDefault()">Сбросить</button></div>
          <div class="settings-card">
            <div class="keybind-row"><div class="toggle-title">📻 Активация микрофона / Рация (1 клавиша)</div><button class="kb-btn" id="kb-btn-micToggle-2" onclick="startKeybindRecord('micToggle')">V</button></div>
            <div class="keybind-row"><div class="toggle-title">🎤 Микрофон вкл/выкл (Mute)</div><button class="kb-btn" id="kb-btn-mute" onclick="startKeybindRecord('mute')"></button></div>
            <div class="keybind-row"><div class="toggle-title">🎧 Звук вкл/выкл (Deafen)</div><button class="kb-btn" id="kb-btn-deafen" onclick="startKeybindRecord('deafen')"></button></div>
            <div class="keybind-row"><div class="toggle-title">📷 Веб-камера</div><button class="kb-btn" id="kb-btn-cam" onclick="startKeybindRecord('cam')"></button></div>
            <div class="keybind-row"><div class="toggle-title">🖥️ Демонстрация экрана</div><button class="kb-btn" id="kb-btn-screen" onclick="startKeybindRecord('screen')"></button></div>
          </div>
        </div>

        <div class="settings-pane" id="pane-safety">
          <div class="settings-head"><h3>🛡️ Фильтр контента 18+</h3></div>
          <div class="settings-card">
            <div class="toggle-row"><div class="toggle-title">🔞 Блокировать 18+</div><label class="cyber-switch"><input type="checkbox" id="chk-filter-sexual" checked onchange="saveSafetySettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">🩸 Блокировать шок-контент</div><label class="cyber-switch"><input type="checkbox" id="chk-filter-gore" checked onchange="saveSafetySettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">🔗 Проверять исходящие</div><label class="cyber-switch"><input type="checkbox" id="chk-filter-outgoing" checked onchange="saveSafetySettings()"><span class="cyber-slider"></span></label></div>
            <div><label class="field-label">Действие фильтра</label><select id="sel-filter-action" onchange="saveSafetySettings()"><option value="block">🚫 Блокировать</option><option value="blur">👁️ Спойлер</option></select></div>
            <div><label class="field-label">Чёрный список слов</label><input type="text" id="inp-custom-blocklist" oninput="saveSafetySettings()"></div>
          </div>
        </div>

        <div class="settings-pane" id="pane-voice">
          <div class="settings-head"><h3>🎙️ Голос и видео</h3><button class="btn-login-mini" onclick="refreshMediaDevices()">🔄 ОБНОВИТЬ</button></div>
          <div class="settings-card">
            <div class="settings-grid-2">
              <div><label class="field-label">Микрофон</label><select id="set-mic-select" onchange="onMediaDeviceSelectChange()"><option value="">Системный микрофон по умолчанию</option></select></div>
              <div><label class="field-label">Аудиовыход</label><select id="set-spk-select" onchange="onMediaDeviceSelectChange()"><option value="">Системный динамик по умолчанию</option></select></div>
            </div>
            <div class="settings-grid-2"><div><label class="field-label">Усиление микр.: <span id="lbl-mic-vol">100%</span></label><input type="range" class="cyber-range" id="set-mic-vol" min="0" max="200" value="100" oninput="onAudioSlidersChange()"></div><div><label class="field-label">Громкость: <span id="lbl-out-vol">100%</span></label><input type="range" class="cyber-range" id="set-out-vol" min="0" max="200" value="100" oninput="onAudioSlidersChange()"></div></div>
            <div>
              <label class="field-label">🎙️ Режим ввода микрофона</label>
              <select id="sel-voice-mode" onchange="changeVoiceMode(this.value)">
                <option value="vad">🔊 По голосу (микрофон всегда открыт)</option>
                <option value="toggle">🔘 Переключатель (нажал — вкл/выкл)</option>
                <option value="ptt">📻 Режим рации (говоришь, пока держишь клавишу)</option>
              </select>
            </div>
            <div class="keybind-row" id="single-key-mic-row">
              <div class="toggle-title" style="font-size:12px;">Клавиша активации / рации</div>
              <button class="kb-btn" id="kb-btn-micToggle" onclick="startKeybindRecord('micToggle')">V</button>
            </div>
            <div><div style="display:flex;justify-content:space-between;margin-bottom:6px;"><label class="field-label">Тест микрофона</label><button class="btn-login-mini" id="btn-mic-test" onclick="toggleMicTest()">🎙️ ПРОВЕРИТЬ</button></div><div class="mic-meter-wrap"><div class="mic-meter-bar" id="mic-test-bar"></div></div></div>
            <div class="settings-grid-2">
              <div><label class="field-label">Камера</label><select id="set-cam-select" onchange="onMediaDeviceSelectChange()"><option value="">Системная камера по умолчанию</option></select></div>
              <div><label class="field-label">Разрешение</label><select id="set-cam-res" onchange="saveAudioVideoSettings()"><option value="720">HD 720p</option><option value="480">SD 480p</option></select></div>
            </div>
            <div class="toggle-row"><div class="toggle-title">Шумоподавление</div><label class="cyber-switch"><input type="checkbox" id="chk-noise" checked onchange="saveAudioVideoSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Эхоподавление</div><label class="cyber-switch"><input type="checkbox" id="chk-echo" checked onchange="saveAudioVideoSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Автоусиление</div><label class="cyber-switch"><input type="checkbox" id="chk-agc" checked onchange="saveAudioVideoSettings()"><span class="cyber-slider"></span></label></div>
          </div>
        </div>

        <div class="settings-pane" id="pane-appearance">
          <div class="settings-head"><h3>🎨 Внешний вид (Темы, Значки, Чат, Стример)</h3></div>
          <div class="settings-card">
            <label class="field-label">Темы оформления (6 кибер-стилей)</label>
            <div class="theme-grid" id="theme-picker-grid">
              <div class="theme-card" data-th="cyber-cyan" onclick="selectAppTheme('cyber-cyan')"><div class="theme-dots"><span class="theme-dot" style="background:#00f0ff"></span><span class="theme-dot" style="background:#ff2a85"></span></div><span style="font-size:11px;font-weight:800;">Кибер-Неон</span></div>
              <div class="theme-card" data-th="edgerunner" onclick="selectAppTheme('edgerunner')"><div class="theme-dots"><span class="theme-dot" style="background:#fcee09"></span><span class="theme-dot" style="background:#ff2a85"></span></div><span style="font-size:11px;font-weight:800;">Edgerunners</span></div>
              <div class="theme-card" data-th="samurai" onclick="selectAppTheme('samurai')"><div class="theme-dots"><span class="theme-dot" style="background:#ff1e56"></span><span class="theme-dot" style="background:#ff7b00"></span></div><span style="font-size:11px;font-weight:800;">SAMURAI</span></div>
              <div class="theme-card" data-th="matrix" onclick="selectAppTheme('matrix')"><div class="theme-dots"><span class="theme-dot" style="background:#10b981"></span><span class="theme-dot" style="background:#00ff88"></span></div><span style="font-size:11px;font-weight:800;">Матрица</span></div>
              <div class="theme-card" data-th="arasaka" onclick="selectAppTheme('arasaka')"><div class="theme-dots"><span class="theme-dot" style="background:#f59e0b"></span><span class="theme-dot" style="background:#fde047"></span></div><span style="font-size:11px;font-weight:800;">Арасака Голд</span></div>
              <div class="theme-card" data-th="void" onclick="selectAppTheme('void')"><div class="theme-dots"><span class="theme-dot" style="background:#b829ff"></span><span class="theme-dot" style="background:#00f0ff"></span></div><span style="font-size:11px;font-weight:800;">Кибер-Войд</span></div>
            </div>
          </div>
          <div class="settings-card">
            <label class="field-label">Значок приложения (логотип и вкладка браузера)</label>
            <div class="icon-picker-grid" id="icon-picker-grid">
              <div class="app-icon-opt" data-ico="⚡" onclick="selectAppIcon('⚡')">⚡</div>
              <div class="app-icon-opt" data-ico="⬢" onclick="selectAppIcon('⬢')">⬢</div>
              <div class="app-icon-opt" data-ico="☠️" onclick="selectAppIcon('☠️')">☠️</div>
              <div class="app-icon-opt" data-ico="👁️" onclick="selectAppIcon('👁️')">👁️</div>
              <div class="app-icon-opt" data-ico="🔥" onclick="selectAppIcon('🔥')">🔥</div>
              <div class="app-icon-opt" data-ico="💠" onclick="selectAppIcon('💠')">💠</div>
            </div>
          </div>
          <div class="settings-card">
            <label class="field-label">Поле чата и сообщения</label>
            <div class="toggle-row"><div class="toggle-title">Компактный режим чата</div><label class="cyber-switch"><input type="checkbox" id="chk-compact" onchange="applyAppearanceSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Показывать время сообщений</div><label class="cyber-switch"><input type="checkbox" id="chk-show-time" checked onchange="applyAppearanceSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Показывать фото и видео в чате</div><label class="cyber-switch"><input type="checkbox" id="chk-show-media" checked onchange="applyAppearanceSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Показывать строку поиска в шапке</div><label class="cyber-switch"><input type="checkbox" id="chk-show-search" checked onchange="applyAppearanceSettings()"><span class="cyber-slider"></span></label></div>
            <div class="settings-grid-2">
              <div><label class="field-label">Размер шрифта</label><select id="sel-font-size" onchange="applyAppearanceSettings()"><option value="12px">12px</option><option value="13px">13px</option><option value="14px" selected>14px</option><option value="16px">16px</option><option value="18px">18px</option></select></div>
              <div><label class="field-label">Отступ между сообщениями</label><select id="sel-msg-gap" onchange="applyAppearanceSettings()"><option value="4px">Плотный (4px)</option><option value="8px" selected>Обычный (8px)</option><option value="14px">Свободный (14px)</option></select></div>
            </div>
          </div>
          <div class="settings-card" style="border-color:#7c3aed;">
            <label class="field-label" style="color:#a78bfa;">🟣 Режим стримера</label>
            <div class="toggle-row">
              <div><div class="toggle-title">Включить режим стримера</div><div style="font-size:11px;color:var(--text-muted);">Скрывает инвайт-ссылки, ID узла, коды входа и отключает звуки уведомлений</div></div>
              <label class="cyber-switch"><input type="checkbox" id="chk-streamer-mode" onchange="toggleStreamerMode(this.checked)"><span class="cyber-slider"></span></label>
            </div>
          </div>
        </div>

        <div class="settings-pane" id="pane-notifications">
          <div class="settings-head"><h3>🔔 Звуковые сигналы</h3></div>
          <div class="settings-card">
            <div class="toggle-row"><div class="toggle-title">Звук нового сообщения</div><label class="cyber-switch"><input type="checkbox" id="chk-snd-msg" checked onchange="saveNotificationSettings()"><span class="cyber-slider"></span></label></div>
            <div class="toggle-row"><div class="toggle-title">Звук голосового канала</div><label class="cyber-switch"><input type="checkbox" id="chk-snd-voice" checked onchange="saveNotificationSettings()"><span class="cyber-slider"></span></label></div>
          </div>
        </div>

        <div class="settings-pane" id="pane-account">
          <div class="settings-head"><h3>🔑 Учётная запись (ПК и Телефон)</h3></div>
          <div class="settings-card">
            <div class="field-label">Быстрый вход на телефоне</div>
            <div style="display:flex;gap:10px;align-items:center;">
              <button class="btn-cyan" onclick="generateDeviceLinkCode()">📲 ПОЛУЧИТЬ КОД ДЛЯ ТЕЛЕФОНА</button>
              <span id="device-link-code-box" style="font-size:20px;font-weight:900;color:var(--yellow);letter-spacing:4px;font-family:monospace;"></span>
            </div>
          </div>
          <div class="settings-card">
            <div class="field-label">Пароль для входа по позывному (<b id="acc-current-nick" style="color:var(--brand);"></b>)</div>
            <div style="display:flex;gap:8px;">
              <input type="password" id="acc-new-pass-inp" placeholder="Новый пароль (от 4 символов)" maxlength="64" style="flex:1;">
              <button class="btn-cyan" onclick="saveAccountPassword()">СОХРАНИТЬ ПАРОЛЬ</button>
            </div>
          </div>
          <div class="settings-card">
            <div class="settings-grid-2">
              <button class="btn-login-mini" onclick="closeSettingsModal();openAuthModal(false)">🔄 ДРУГОЙ АККАУНТ</button>
              <button class="btn-danger" onclick="logoutAccount()">ВЫЙТИ</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="server-settings-modal" onclick="if(event.target===this)closeServerSettingsModal()">
    <div class="settings-modal-box">
      <div class="settings-nav">
        <div class="settings-nav-label">Настройки сервера</div>
        <div class="settings-nav-btn active" data-spane="overview" onclick="switchServerSettingsPane('overview')">⬢ Обзор сервера</div>
        <div class="settings-nav-btn" data-spane="roles" onclick="switchServerSettingsPane('roles')">🛡️ Роли и права</div>
        <div class="settings-nav-btn" data-spane="members" onclick="switchServerSettingsPane('members')">👥 Выдача ролей</div>
        <div style="margin-top:auto;padding-top:10px;"><button class="btn-login-mini" style="width:100%;" onclick="closeServerSettingsModal()">✕ ЗАКРЫТЬ</button></div>
      </div>
      <div class="settings-content">
        <div class="settings-pane active" id="spane-overview">
          <div class="settings-head"><h3>⬢ Обзор сервера</h3><button class="btn-cyan" onclick="saveServerOverview()">СОХРАНИТЬ</button></div>
          <div class="settings-card">
            <div><label class="field-label">Название сервера (группы)</label><input type="text" id="ss-srv-name" maxlength="28"></div>
            <div><label class="field-label">Иконка (2–3 буквы)</label><input type="text" id="ss-srv-icon" maxlength="3"></div>
            <div><label class="field-label">Описание</label><input type="text" id="ss-srv-desc" maxlength="80"></div>
          </div>
        </div>
        <div class="settings-pane" id="spane-roles">
          <div class="settings-head"><h3>🛡️ Роли и разрешения</h3><button class="btn-cyan" onclick="createNewRoleUI()">+ НОВАЯ РОЛЬ</button></div>
          <div id="ss-roles-list" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
        <div class="settings-pane" id="spane-members">
          <div class="settings-head"><h3>👥 Назначение ролей участникам</h3></div>
          <div id="ss-members-roles-list" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="invite-modal" onclick="if(event.target===this)closeInviteModal()">
    <div class="modal-box"><h3 style="color:var(--brand);font-size:16px;margin-bottom:8px;">⚡ ПРИГЛАСИТЬ ДРУГА</h3><a class="link-box" id="public-invite-url" href="#" target="_blank"></a><button class="btn-cyan" style="width:100%;margin-bottom:6px;" onclick="copyInviteLink()">СКОПИРОВАТЬ ССЫЛКУ</button><button class="btn-login-mini" style="width:100%;" onclick="closeInviteModal()">ЗАКРЫТЬ</button></div>
  </div>

  <div class="modal-backdrop" id="auth-modal" onclick="if(!authLocked && event.target===this)closeAuthModal()">
    <div class="modal-box">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;"><h3 style="color:var(--brand);font-size:16px;">⚡ ВХОД В GEEK</h3><span style="font-size:10px;background:var(--pink);color:#fff;padding:2px 6px;border-radius:4px;font-weight:800;">ПК + ANDROID</span></div>
      <div class="auth-tabs">
        <div class="auth-tab active" id="tab-pass-btn" onclick="switchAuthTab('pass')">🔑 ПАРОЛЬ</div>
        <div class="auth-tab" id="tab-link-btn" onclick="switchAuthTab('link')">📲 КОД ПК/ТЕЛ</div>
        <div class="auth-tab" id="tab-tg-btn" onclick="switchAuthTab('tg')">✈️ TELEGRAM</div>
      </div>
      <div id="auth-pass-panel">
        <input type="text" id="nick-inp" placeholder="Ваш позывной (например: Sergo)" maxlength="24">
        <input type="password" id="pass-inp" placeholder="Пароль (минимум 4 символа)" maxlength="64">
        <button class="btn-cyan" style="width:100%;" onclick="loginWithPassword()">ВОЙТИ В АККАУНТ</button>
      </div>
      <div id="auth-link-panel" style="display:none;">
        <input type="text" id="device-link-inp" placeholder="4 ЦИФРЫ КОДА" maxlength="6" style="text-align:center;font-size:16px;font-weight:900;letter-spacing:4px;">
        <button class="btn-cyan" style="width:100%;" onclick="loginWithDeviceCode()">ВОЙТИ В ТОТ ЖЕ АККАУНТ</button>
      </div>
      <div id="auth-tg-panel" style="display:none;">
        <button type="button" class="btn-tg" id="tg-open-bot-btn" onclick="openTelegramBot()">✈️ ОТКРЫТЬ TELEGRAM И ПОЛУЧИТЬ КОД</button>
        <input type="text" id="tg-code-inp" placeholder="КОД ИЗ БОТА (4 ЦИФРЫ)" maxlength="6" style="text-align:center;font-size:15px;font-weight:800;letter-spacing:4px;">
        <button class="btn-cyan" style="width:100%;" onclick="verifyTelegramCode()">ПОДТВЕРДИТЬ И ВОЙТИ</button>
      </div>
      <button class="btn-login-mini" id="auth-close-btn" style="width:100%;margin-top:8px;" onclick="closeAuthModal()">ЗАКРЫТЬ</button>
    </div>
  </div>

  <div class="modal-backdrop" id="create-server-modal" onclick="if(event.target===this)closeCreateServerModal()">
    <div class="modal-box"><h3 style="color:var(--brand);font-size:16px;margin-bottom:8px;">⬢ СОЗДАТЬ СЕРВЕР</h3><input type="text" id="new-srv-name" placeholder="Название узла" maxlength="28"><input type="text" id="new-srv-desc" placeholder="Описание" maxlength="80"><button class="btn-cyan" style="width:100%;margin-bottom:6px;" onclick="submitCreateServer()">СОЗДАТЬ</button><button class="btn-login-mini" style="width:100%;" onclick="closeCreateServerModal()">ОТМЕНА</button></div>
  </div>

  <div class="modal-backdrop" id="create-channel-modal" onclick="if(event.target===this)closeCreateChannelModal()">
    <div class="modal-box"><h3 id="create-ch-title" style="color:var(--brand);font-size:16px;margin-bottom:6px;">◈ СОЗДАТЬ КАНАЛ</h3><p id="create-ch-sub" style="font-size:12px;color:var(--text-normal);margin-bottom:10px;"></p><input type="text" id="new-ch-name" placeholder="название-канала" maxlength="28"><button class="btn-cyan" style="width:100%;margin-bottom:6px;" onclick="submitCreateChannel()">СОЗДАТЬ</button><button class="btn-login-mini" style="width:100%;" onclick="closeCreateChannelModal()">ОТМЕНА</button></div>
  </div>
<script>
  const DEFAULT_ROOM = 'cy-4371';
  const params = new URLSearchParams(window.location.search);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});

  function setMobActiveTab(t) { document.querySelectorAll('#mob-bottom-nav .mob-nav-item').forEach(function (e) { e.classList.toggle('active', e.id === t); }); }
  function closeMobileDrawers() { document.body.classList.remove('mob-left-open', 'mob-right-open'); setMobActiveTab('mob-tab-chat'); }
  function toggleMobileLeft() {
    closeViewProfileModal();
    const o = document.body.classList.contains('mob-left-open');
    document.body.classList.remove('mob-right-open');
    if (o) closeMobileDrawers(); else { document.body.classList.add('mob-left-open'); setMobActiveTab('mob-tab-left'); }
  }
  function toggleMobileRight() {
    closeViewProfileModal();
    const o = document.body.classList.contains('mob-right-open');
    document.body.classList.remove('mob-left-open');
    if (o) closeMobileDrawers(); else { document.body.classList.add('mob-right-open'); setMobActiveTab('mob-tab-right'); }
  }

  function setPersistCookie(n, v) { try { document.cookie = n + '=' + encodeURIComponent(v) + '; path=/; max-age=31536000; SameSite=Lax'; } catch (e) {} }
  function getPersistCookie(n) { try { const m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; } }

  let myVerified = (localStorage.getItem('cyber_verified') === '1') || (getPersistCookie('cyber_verified') === '1');
  let myUid = '';
  if (myVerified) { try { myUid = localStorage.getItem('cyber_uid') || getPersistCookie('cyber_uid') || ''; } catch (e) {} }
  if (!myUid || !/^[a-f0-9]{32}$/.test(myUid)) {
    const a = new Uint8Array(16); (window.crypto || window.msCrypto).getRandomValues(a);
    myUid = Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    myVerified = false;
  }

  let currentRoom = params.get('room') || params.get('server') || localStorage.getItem('cyber_last_room') || DEFAULT_ROOM;
  let currentChannel = params.get('channel') || 'общий', currentVoiceChannel = 'Ночной эфир';
  let myNick = myVerified ? (localStorage.getItem('cyber_nick') || getPersistCookie('cyber_nick') || 'Оператор') : 'Гость';
  let authLocked = !myVerified;

  function updateBrowserUrl() { try { window.history.replaceState({}, '', window.location.pathname + '?room=' + encodeURIComponent(currentRoom) + '&channel=' + encodeURIComponent(currentChannel)); } catch (e) {} }

  const FX_SETS_META = {
    set1: { code: '⚡FX:SET1', avaClass: 'fx-set1', badgeClass: 'b-set1', badgeText: '🌸 SAKURA', surfaceClass: 'theme-set1', frameImgUrl: '/variant1_lucy_avatar_frame.jpg', title: 'Набор 1: Неон-Сакура' },
    set2: { code: '⚡FX:SET2', avaClass: 'fx-set2', badgeClass: 'b-set2', badgeText: '💡 CYBER LIGHTS', surfaceClass: 'theme-set2', frameImgUrl: '/variant2_edgerunner_avatar_frame.jpg', title: 'Набор 2: Кибер-Гирлянда' },
    set3: { code: '⚡FX:SET3', avaClass: 'fx-set3', badgeClass: 'b-set3', badgeText: '⚡ STORM', surfaceClass: 'theme-set3', frameImgUrl: '/variant3_johnny_avatar_frame.jpg', title: 'Набор 3: Шторм и Молнии' }
  };

  let myProfile = { bio: '', interests: '', customStatus: '', presence: 'online', bannerColor: '#00f0ff', avatarColor: '#3b82f6', fxSet: 'set1', avatarImg: '', bannerImg: '' };
  if (myVerified) { try { myProfile = Object.assign(myProfile, JSON.parse(localStorage.getItem('cyber_profile') || '{}')); } catch (e) {} }

  function isMeUser(u) {
    if (!u) return false;
    if (myPid && u.pid && u.pid === myPid) return true;
    if (myNick && u.nick && String(u.nick).trim().toLowerCase() === String(myNick).trim().toLowerCase()) return true;
    return false;
  }

  function handleCustomImageUpload(ev, kind) {
    const file = ev.target && ev.target.files && ev.target.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
      const img = new Image();
      img.onload = function () {
        const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
        if (kind === 'avatar') {
          const size = 240; canvas.width = size; canvas.height = size;
          const minSide = Math.min(img.width, img.height);
          ctx.drawImage(img, Math.floor((img.width - minSide) / 2), Math.floor((img.height - minSide) / 2), minSide, minSide, 0, 0, size, size);
        } else {
          const ratio = Math.min(520 / img.width, 700 / img.height, 1);
          canvas.width = Math.max(1, Math.round(img.width * ratio));
          canvas.height = Math.max(1, Math.round(img.height * ratio));
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        if (kind === 'avatar') myProfile.avatarImg = dataUrl; else myProfile.bannerImg = dataUrl;
        if (myVerified) { try { localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (err) {} }
        applyNickUI(); updateProfilePreview(true); syncProfileToServer(); renderUsers(lastMembers); rerenderChatMessages();
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file); ev.target.value = '';
  }

  function clearCustomImage(kind) {
    if (kind === 'avatar') myProfile.avatarImg = ''; else myProfile.bannerImg = '';
    if (myVerified) { try { localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (err) {} }
    applyNickUI(); updateProfilePreview(true); syncProfileToServer(); renderUsers(lastMembers); rerenderChatMessages();
  }

  function buildAvatarInnerContent(letters, avaImg) { return avaImg ? '<img class="ava-custom-img" src="' + escapeHtml(avaImg) + '" alt="">' : escapeHtml(letters); }

  function buildMiniHexAvatarHTML(letters, avaColor, setKey, sizePx, statusCls, avaImg) {
    const m = FX_SETS_META[setKey], sz = sizePx || 36, fSize = Math.max(9, Math.round(sz * 0.3));
    const innerHTML = buildAvatarInnerContent(letters, avaImg);
    const bgStyle = 'font-size:' + (m ? Math.max(8, fSize - 1) : fSize) + 'px;background:' + escapeHtml(avaColor || '#3b82f6') + ';';
    if (!m) return '<div class="hex-wrap" style="width:' + sz + 'px;height:' + sz + 'px;"><div class="hex-border"><div class="hex-core" style="' + bgStyle + '">' + innerHTML + '</div></div>' + (statusCls ? '<span class="hex-status-dot ' + statusCls + '"></span>' : '') + '</div>';
    return '<div class="hex-wrap has-custom-frame ' + m.avaClass + '" style="width:' + sz + 'px;height:' + sz + 'px;"><div class="hex-border"><div class="hex-core" style="' + bgStyle + '">' + innerHTML + '</div></div><img class="mini-frame-overlay" src="' + m.frameImgUrl + '" alt="">' + (statusCls ? '<span class="hex-status-dot ' + statusCls + '"></span>' : '') + '</div>';
  }

  function buildHeroHexMedallionHTML(letters, avaColor, setKey, statusCls, avaImg) {
    const innerHTML = buildAvatarInnerContent(letters, avaImg);
    const bgStyle = 'font-size:20px;background:' + escapeHtml(avaColor || '#3b82f6') + ';';
    return '<div class="cds-user-core" style="' + bgStyle + '">' + innerHTML + '</div>' + (statusCls ? '<span class="hex-status-dot ' + statusCls + '" style="right:6px;bottom:6px;z-index:6;"></span>' : '');
  }

  function detectFxSetFromInterests(raw) {
    const s = String(raw || '');
    if (s.includes('⚡FX:SET1')) return 'set1';
    if (s.includes('⚡FX:SET2')) return 'set2';
    if (s.includes('⚡FX:SET3') || s.includes('⚡FX:RED_NEON')) return 'set3';
    return '';
  }
  if (!myProfile.fxSet) myProfile.fxSet = detectFxSetFromInterests(myProfile.interests);

  function getUserFxSet(u) { if (!u) return ''; if (isMeUser(u)) return myProfile.fxSet || detectFxSetFromInterests(myProfile.interests); return u.fxSet || detectFxSetFromInterests(u.interests); }
  function getBadgeHTML(setKey) { const m = FX_SETS_META[setKey]; return m ? '<span class="cyber-badge ' + m.badgeClass + '">' + m.badgeText + '</span>' : ''; }
  function cleanInterestsForDisplay(raw) { return String(raw || '').split(',').map(function (x) { return x.trim(); }).filter(function (x) { return x && !x.startsWith('⚡FX:'); }); }

  function selectEffectSet(setKey) {
    myProfile.fxSet = FX_SETS_META[setKey] ? setKey : '';
    const tags = cleanInterestsForDisplay(myProfile.interests);
    if (myProfile.fxSet && FX_SETS_META[myProfile.fxSet]) tags.push(FX_SETS_META[myProfile.fxSet].code);
    myProfile.interests = tags.join(', ');
    if (myVerified) { try { localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (e) {} }
    updateFxButtonsUI(); applyNickUI(); updateProfilePreview(true); syncProfileToServer(); renderUsers(lastMembers); rerenderChatMessages();
  }

  function updateFxButtonsUI() {
    const cur = myProfile.fxSet || detectFxSetFromInterests(myProfile.interests);
    ['set1', 'set2', 'set3'].forEach(function (k, idx) {
      const b = document.getElementById('btn-fx-' + k); if (b) b.textContent = (cur === k) ? '✓ АКТИВЕН' : '🎁 ЗАБРАТЬ';
      const slot = document.getElementById('fx-demo-slot-' + (idx + 1));
      if (slot) slot.innerHTML = '<div class="profile-surface theme-' + k + '" style="width:76px;height:76px;min-height:76px;border-radius:50% !important;padding:3px !important;"><div class="cds-user-core" style="border-width:3px !important;background:' + escapeHtml(myProfile.avatarColor || '#3b82f6') + ';">' + buildAvatarInnerContent(myNick.slice(0, 2).toUpperCase(), myProfile.avatarImg) + '</div></div>';
    });
    const dis = document.getElementById('btn-disable-fx'); if (dis) dis.style.display = cur ? 'inline-block' : 'none';
  }

  function getMyMemberObject() {
    return { pid: myPid, nick: myNick, online: true, presence: myProfile.presence, customStatus: myProfile.customStatus, bio: myProfile.bio, interests: myProfile.interests, bannerColor: myProfile.bannerColor, avatarColor: myProfile.avatarColor, avatarImg: myProfile.avatarImg, bannerImg: myProfile.bannerImg, fxSet: myProfile.fxSet };
  }

  const DEFAULT_KEYBINDS = { mute: 'Alt+KeyM', deafen: 'Alt+KeyD', cam: 'Alt+KeyC', screen: 'Alt+KeyS', micToggle: 'KeyV' };
  let userKeybinds = Object.assign({}, DEFAULT_KEYBINDS);
  try { userKeybinds = Object.assign(userKeybinds, JSON.parse(localStorage.getItem('cyber_keybinds') || '{}')); } catch (e) {}
  let recordingAction = null, pttActive = false;

  function formatKeybindCode(c) { return c ? String(c).replace('Key', '').replace('Digit', '').replace('Control', 'Ctrl') : 'Не назначено'; }

  function setMicEnabled(enabled) {
    if (!localStream) return;
    isMuted = !enabled;
    localStream.getAudioTracks().forEach(function (t) { t.enabled = enabled; });
    updateVoiceControlsUI();
  }

  function changeVoiceMode(mode) {
    appSettings.voiceMode = ['vad', 'toggle', 'ptt'].includes(mode) ? mode : 'vad';
    try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {}
    if (inVoice && localStream) {
      if (appSettings.voiceMode === 'ptt') { pttActive = false; setMicEnabled(false); }
      else if (appSettings.voiceMode === 'vad') { setMicEnabled(true); }
    }
    renderKeybindsUI();
  }

  function renderKeybindsUI() {
    ['mute', 'deafen', 'cam', 'screen', 'micToggle'].forEach(function (act) {
      const label = (recordingAction === act) ? 'Нажмите клавишу...' : formatKeybindCode(userKeybinds[act]);
      const btn = document.getElementById('kb-btn-' + act);
      if (btn) { btn.textContent = label; btn.classList.toggle('recording', recordingAction === act); }
      if (act === 'micToggle') {
        const btn2 = document.getElementById('kb-btn-micToggle-2');
        if (btn2) { btn2.textContent = label; btn2.classList.toggle('recording', recordingAction === act); }
      }
    });
    const mode = appSettings.voiceMode || 'vad';
    const sel = document.getElementById('sel-voice-mode');
    if (sel) sel.value = mode;
    const row = document.getElementById('single-key-mic-row');
    if (row) row.style.opacity = (mode === 'vad') ? '0.45' : '1';
    const hint = document.getElementById('footer-keybind-hint');
    if (hint) hint.textContent = (mode === 'ptt' ? 'РАЦИЯ (УДЕРЖАНИЕ): [' : 'МИКР: [') + formatKeybindCode(userKeybinds.micToggle) + '] • ЗВУК: [' + formatKeybindCode(userKeybinds.deafen) + ']';
  }

  function startKeybindRecord(act) { recordingAction = (recordingAction === act) ? null : act; renderKeybindsUI(); }
  function resetKeybindsToDefault() { userKeybinds = Object.assign({}, DEFAULT_KEYBINDS); recordingAction = null; try { localStorage.setItem('cyber_keybinds', JSON.stringify(userKeybinds)); } catch (e) {} renderKeybindsUI(); }
  function eventToComboString(e) {
    const p = []; if (e.ctrlKey || e.metaKey) p.push('Ctrl'); if (e.altKey) p.push('Alt'); if (e.shiftKey) p.push('Shift');
    const ign = ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];
    if (e.code && !ign.includes(e.code)) p.push(e.code);
    return p.join('+');
  }

  let appSettings = Object.assign({ voiceMode: 'vad', theme: 'cyber-cyan', appIcon: '⚡', streamerMode: false, showTime: true, showMedia: true, showSearch: true, msgGap: '8px', micDeviceId: '', spkDeviceId: '', camDeviceId: '', micVolume: 100, outVolume: 100, camRes: '720', noiseSuppression: true, echoCancellation: true, autoGainControl: true, compactChat: false, fontSize: '14px', soundMsg: true, soundVoice: true, filterSexual: true, filterGore: true, filterOutgoing: true, filterAction: 'block', customBlockedWords: '' }, JSON.parse(localStorage.getItem('cyber_settings') || '{}'));
  let localVault = Object.assign({ knownUsers: {}, friends: [], incoming: [], outgoing: [], servers: [], messages: {} }, JSON.parse(localStorage.getItem('cyber_vault_v1') || '{}'));

  function saveLocalVault() {
    if (!myVerified) return;
    try {
      if (serversList && serversList.length) localVault.servers = serversList.slice(0, 40);
      if (social && Array.isArray(social.friends) && social.friends.length) {
        localVault.friends = social.friends.map(function (f) { return f.pid; }).filter(Boolean);
      }
      if (currentRoom && roomMessagesCache) {
        if (!localVault.messages) localVault.messages = {};
        const rc = {}; Object.keys(roomMessagesCache).forEach(function (ch) { if (roomMessagesCache[ch] && roomMessagesCache[ch].length) rc[ch] = roomMessagesCache[ch].slice(-60); });
        localVault.messages[currentRoom] = rc;
      }
      localStorage.setItem('cyber_vault_v1', JSON.stringify(localVault));
    } catch (e) {}
  }

  async function pushLocalVaultToServer() {
    if (!myVerified) return;
    const savedFriends = (social.friends && social.friends.length) ? social.friends.map(function (f) { return f.pid; }) : (localVault.friends || []);
    try {
      await fetch('/api/vault-restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: myUid, nick: myNick, profile: myProfile, friends: savedFriends, servers: localVault.servers || [], room: currentRoom, messages: localVault.messages || {} })
      });
    } catch (e) {}
  }

  const CLIENT_SEXUAL_RX = [/порн/i, /секс/i, /эротик/i, /интим/i, /хентай/i, /минет/i, /трах/i, /шлюх/i, /проститут/i, /сиськ/i, /вагин/i, /член/i, /голая/i, /голые/i, /обнажен/i, /porn/i, /nsfw/i, /xxx/i, /hentai/i, /onlyfans/i, /xvideos/i, /pornhub/i, /rule34/i, /nude/i, /boobs/i, /pussy/i, /dick/i];
  const CLIENT_GORE_RX = [/расчлен/i, /кишки/i, /труп/i, /казнь/i, /пытк/i, /убийств/i, /самоубийств/i, /суицид/i, /резня/i, /кровопролит/i, /увечь/i, /жесть/i, /насили/i, /террор/i, /gore/i, /liveleak/i, /bestgore/i, /behead/i, /torture/i, /suicide/i, /murder/i];
  const IMAGE_URL_RX = /https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|gif|webp)(?:\?[^\s"'<>]*)?/i;
  const ANY_URL_RX = /(https?:\/\/[^\s"'<>]+)/g;

  function checkContentViolation(text, serverFlags) {
    const s = String(text || ''); if (s.startsWith('data:')) return [];
    const r = [];
    if (appSettings.filterSexual && ((serverFlags && serverFlags.sexual) || CLIENT_SEXUAL_RX.some(function (rx) { return rx.test(s); }))) r.push('18+');
    if (appSettings.filterGore && ((serverFlags && serverFlags.gore) || CLIENT_GORE_RX.some(function (rx) { return rx.test(s); }))) r.push('Шок-контент');
    if (appSettings.customBlockedWords) {
      const list = String(appSettings.customBlockedWords).split(',').map(function (w) { return w.trim().toLowerCase(); }).filter(Boolean);
      const low = s.toLowerCase(); if (list.some(function (w) { return low.includes(w); })) r.push('Чёрный список');
    }
    return r;
  }
  function toggleSpoiler(w) { if (w) w.classList.toggle('revealed'); }

  let clientId = Math.random().toString(36).substring(2, 10), evtSource = null, tgSessionToken = '', tgBotUsername = '', tgPollTimer = null;
  let roomMessagesCache = {}, unreadByChannel = {}, cachedMessages = [], profileSyncTimer = null;
  let serversList = [], currentServerMeta = { id: currentRoom, name: 'Ночной клуб', icon: 'НК', desc: 'Игры и разговоры', textChannels: ['игровая-комната', 'общий', 'знакомства', 'музыка'], voiceChannels: ['Ночной эфир'], roles: [], memberRoles: {} };
  let rawMicStream = null, localStream = null, micGainNode = null, audioCtx = null;
  let screenStream = null, webcamStream = null, peer = null, myPeerId = null;
  let inVoice = false, inScreen = false, inWebcam = false, isMuted = false, isDeafened = false;
  let activeVoiceRoom = null, activeAudioCalls = {}, screenCalls = {}, camCalls = {}, speakingAnalysers = {};
  let incomingCallData = null, ringtoneTimer = null;
  let isFriendsHubMode = false, activeDmPartner = null, dmConversations = {}, peerVolumes = {};
  try { peerVolumes = JSON.parse(localStorage.getItem('geek_peer_volumes') || '{}'); } catch (e) {}
  let inDirectCall = false, directCallPartner = null;
  let myPid = null, lastMembers = [], social = { friends: [], incoming: [], outgoing: [], servers: [] };
  let pendingChannelType = 'text', micTestStream = null, micTestTimer = null, stageLayoutMode = 'grid';
  let callStartTime = 0, voiceLockRelease = null, wakeLockSentinel = null, keepAliveAudioEl = null, bgWorker = null, subsonicWavUrl = null;
  const SILENT_WAV_BASE64 = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';

  function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function playUiBeep(freq, dur) { if (appSettings.streamerMode) return; try { const ctx = new (window.AudioContext || window.webkitAudioContext)(), o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = freq || 580; g.gain.value = 0.05; o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (dur || 0.06)); } catch (e) {} }
  function formatCallTime(sec) { return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0'); }

  function returnToDirectCall() { if (inDirectCall && directCallPartner) openDirectChatWithUser(directCallPartner); }
  function updateReturnCallBtn() {
    const btn = document.getElementById('btn-return-dm-call'); if (!btn) return;
    const away = inDirectCall && directCallPartner && (!isFriendsHubMode || !activeDmPartner || activeDmPartner.pid !== directCallPartner.pid);
    btn.classList.toggle('show', !!away);
    if (away) btn.textContent = '📞 ВЕРНУТЬСЯ К ' + String(directCallPartner.nick || '').toUpperCase();
  }

  function iHavePerm(perm) {
    if (!currentServerMeta) return false;
    if (!currentServerMeta.ownerUid) return true;
    const roles = currentServerMeta.roles || [];
    const myRoles = (currentServerMeta.memberRoles && myPid && currentServerMeta.memberRoles[myPid]) || [];
    return myRoles.some(function (rid) { const r = roles.find(function (x) { return x.id === rid; }); return r && r.perms && (r.perms.admin || r.perms[perm]); });
  }

  function getUserPrimaryRole(pid) {
    if (!currentServerMeta || !pid) return null;
    const rIds = (currentServerMeta.memberRoles && currentServerMeta.memberRoles[pid]) || [], roles = currentServerMeta.roles || [];
    for (let i = 0; i < rIds.length; i++) { const f = roles.find(function (r) { return r.id === rIds[i]; }); if (f) return f; }
    return null;
  }

  function openServerSettingsModal() {
    if (!myVerified) return openAuthModal(true);
    closeMobileDrawers();
    document.getElementById('ss-srv-name').value = currentServerMeta.name || '';
    document.getElementById('ss-srv-icon').value = currentServerMeta.icon || '';
    document.getElementById('ss-srv-desc').value = currentServerMeta.desc || '';
    renderServerRolesEditor(); renderServerMembersRoles(); switchServerSettingsPane('overview');
    document.getElementById('server-settings-modal').classList.add('open');
  }
  function closeServerSettingsModal() { document.getElementById('server-settings-modal').classList.remove('open'); }
  function switchServerSettingsPane(p) {
    document.querySelectorAll('#server-settings-modal .settings-nav-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-spane') === p); });
    document.querySelectorAll('#server-settings-modal .settings-pane').forEach(function (elPane) { elPane.classList.toggle('active', elPane.id === 'spane-' + p); });
  }

  async function saveServerOverview() {
    const res = await fetch('/api/server/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, name: document.getElementById('ss-srv-name').value.trim(), icon: document.getElementById('ss-srv-icon').value.trim(), desc: document.getElementById('ss-srv-desc').value.trim() }) });
    const d = await res.json(); if (d.error) return alert(d.error); alert('Настройки сервера сохранены!');
  }

  function renderServerRolesEditor() {
    const box = document.getElementById('ss-roles-list'); if (!box) return; box.innerHTML = '';
    (currentServerMeta.roles || []).forEach(function (role) {
      const card = el('div', 'settings-card');
      card.innerHTML = '<div style="display:flex;gap:8px;align-items:center;"><input type="text" value="' + escapeHtml(role.name) + '" class="r-name-inp" style="flex:1;margin:0;"><input type="color" value="' + escapeHtml(role.color || '#00f0ff') + '" class="r-col-inp" style="width:42px;height:36px;background:none;border:none;cursor:pointer;"><button class="btn-cyan r-save-btn">СОХРАНИТЬ</button></div><div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--text-normal);"><label><input type="checkbox" class="rp-srv" ' + (role.perms && role.perms.manageServer ? 'checked' : '') + '> Настройка сервера</label><label><input type="checkbox" class="rp-ch" ' + (role.perms && role.perms.manageChannels ? 'checked' : '') + '> Менять каналы</label><label><input type="checkbox" class="rp-rl" ' + (role.perms && role.perms.manageRoles ? 'checked' : '') + '> Управлять ролями</label></div>';
      card.querySelector('.r-save-btn').onclick = async function () {
        const res = await fetch('/api/server/role-save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, roleId: role.id, name: card.querySelector('.r-name-inp').value.trim(), color: card.querySelector('.r-col-inp').value, perms: { admin: role.id === 'admin', manageServer: card.querySelector('.rp-srv').checked, manageChannels: card.querySelector('.rp-ch').checked, manageRoles: card.querySelector('.rp-rl').checked } }) });
        const d = await res.json(); if (d.error) return alert(d.error); alert('Роль сохранена!');
      };
      box.appendChild(card);
    });
  }

  async function createNewRoleUI() {
    const name = prompt('Название новой роли (например: Стример):'); if (!name) return;
    const res = await fetch('/api/server/role-save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, name: name, color: '#10b981', perms: { manageChannels: true } }) });
    const d = await res.json(); if (d.error) return alert(d.error);
    if (d.roles) { currentServerMeta.roles = d.roles; renderServerRolesEditor(); renderServerMembersRoles(); }
  }

  function renderServerMembersRoles() {
    const box = document.getElementById('ss-members-roles-list'); if (!box) return; box.innerHTML = '';
    const roles = currentServerMeta.roles || [], mRoles = currentServerMeta.memberRoles || {};
    (lastMembers || []).forEach(function (u) {
      const row = el('div', 'settings-card'), uRoles = mRoles[u.pid] || [];
      let html = '<div style="font-weight:800;color:#fff;margin-bottom:4px;">' + escapeHtml(u.nick) + '</div><div style="display:flex;gap:8px;flex-wrap:wrap;">';
      roles.forEach(function (r) { html += '<label style="font-size:12px;color:' + escapeHtml(r.color) + ';cursor:pointer;"><input type="checkbox" data-pid="' + u.pid + '" data-rid="' + r.id + '" ' + (uRoles.includes(r.id) ? 'checked' : '') + '> ' + escapeHtml(r.name) + '</label>'; });
      row.innerHTML = html + '</div>';
      row.querySelectorAll('input[type="checkbox"]').forEach(function (chk) {
        chk.onchange = async function () {
          const res = await fetch('/api/server/role-assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, targetPid: chk.getAttribute('data-pid'), roleId: chk.getAttribute('data-rid'), assign: chk.checked }) });
          const d = await res.json(); if (d.error) { alert(d.error); chk.checked = !chk.checked; }
        };
      });
      box.appendChild(row);
    });
  }

  async function promptRenameChannel(type, oldName) {
    const newName = prompt('Новое название канала «' + oldName + '»:', oldName);
    if (!newName || newName.trim() === oldName) return;
    const res = await fetch('/api/channel/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, type: type, oldName: oldName, newName: newName.trim() }) });
    const d = await res.json(); if (d.error) return alert(d.error);
    if (type === 'text' && currentChannel === oldName && d.newName) currentChannel = d.newName;
    if (type === 'voice' && currentVoiceChannel === oldName && d.newName) currentVoiceChannel = d.newName;
  }

  async function promptDeleteChannel(type, name) {
    if (!confirm('Удалить ' + (type === 'voice' ? 'голосовой' : 'текстовый') + ' канал «' + name + '»?')) return;
    const res = await fetch('/api/channel/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, type: type, name: name }) });
    const d = await res.json(); if (d.error) alert(d.error);
  }

  function getSubsonicWavUrl() {
    if (subsonicWavUrl) return subsonicWavUrl;
    try {
      const sr = 8000, num = 16000, buf = new ArrayBuffer(44 + num * 2), view = new DataView(buf);
      const wr = function (o, s) { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
      wr(0, 'RIFF'); view.setUint32(4, 36 + num * 2, true); wr(8, 'WAVE'); wr(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); wr(36, 'data'); view.setUint32(40, num * 2, true);
      for (let i = 0; i < num; i++) view.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 20 * (i / sr)) * 40, true);
      subsonicWavUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
      return subsonicWavUrl;
    } catch (e) { return SILENT_WAV_BASE64; }
  }

  function startBackgroundCallPersistence() {
    document.body.classList.add('voice-live');
    if (navigator.locks && navigator.locks.request && !voiceLockRelease) navigator.locks.request('geek_voice', { mode: 'exclusive' }, function () { return new Promise(function (r) { voiceLockRelease = r; }); }).catch(function () {});
    if (navigator.wakeLock && navigator.wakeLock.request && !wakeLockSentinel) navigator.wakeLock.request('screen').then(function (s) { wakeLockSentinel = s; }).catch(function () {});
    try {
      if (!keepAliveAudioEl) { keepAliveAudioEl = document.createElement('audio'); keepAliveAudioEl.playsInline = true; keepAliveAudioEl.loop = true; keepAliveAudioEl.volume = 0.02; document.body.appendChild(keepAliveAudioEl); }
      keepAliveAudioEl.src = getSubsonicWavUrl(); keepAliveAudioEl.play().catch(function () {});
    } catch (e) {}
    callStartTime = Date.now();
    if (bgWorker) try { bgWorker.terminate(); } catch (e) {}
    try {
      bgWorker = new Worker(URL.createObjectURL(new Blob(['setInterval(function(){postMessage(1);},1000);'], { type: 'application/javascript' })));
      bgWorker.onmessage = function () { if (!inVoice) return; const stEl = document.getElementById('svd-state-text'); if (stEl) stEl.textContent = '🟢 В ЭФИРЕ • ' + formatCallTime(Math.floor((Date.now() - callStartTime) / 1000)); };
    } catch (e) {}
    updateVoiceControlsUI();
  }

  function stopBackgroundCallPersistence() {
    document.body.classList.remove('voice-live');
    if (voiceLockRelease) { try { voiceLockRelease(); } catch (e) {} voiceLockRelease = null; }
    if (wakeLockSentinel) { try { wakeLockSentinel.release(); } catch (e) {} wakeLockSentinel = null; }
    if (keepAliveAudioEl) { try { keepAliveAudioEl.pause(); } catch (e) {} }
    if (bgWorker) { try { bgWorker.terminate(); } catch (e) {} bgWorker = null; }
    Object.keys(speakingAnalysers).forEach(stopVoiceActivityDetector);
    const stEl = document.getElementById('svd-state-text'); if (stEl) { stEl.textContent = '📡 ГОЛОСОВОЙ КАНАЛ'; stEl.classList.add('idle'); }
    updateVoiceControlsUI();
  }

  function attachVoiceActivityDetector(key, stream, getNickFn) {
    if (!stream || !stream.getAudioTracks || !stream.getAudioTracks().length) return;
    stopVoiceActivityDetector(key);
    try {
      const actx = audioCtx || (audioCtx = new (window.AudioContext || window.webkitAudioContext)());
      if (actx.state === 'suspended') actx.resume().catch(function () {});
      const src = actx.createMediaStreamSource(stream), analyser = actx.createAnalyser();
      analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.5; src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const timer = setInterval(function () {
        if (!inVoice || (key === 'local' && isMuted)) { markUserSpeaking(getNickFn(), false); return; }
        analyser.getByteFrequencyData(data); let sum = 0; for (let i = 2; i < 36; i++) sum += data[i];
        markUserSpeaking(getNickFn(), (sum / 34) > 15);
      }, 90);
      speakingAnalysers[key] = { timer: timer, nickFn: getNickFn };
    } catch (e) {}
  }

  function stopVoiceActivityDetector(key) {
    const it = speakingAnalysers[key];
    if (it) { clearInterval(it.timer); if (it.nickFn) markUserSpeaking(it.nickFn(), false); delete speakingAnalysers[key]; }
  }

  function markUserSpeaking(nick, speaking) {
    if (!nick) return;
    document.querySelectorAll('.voice-ch-peers .vc-user-row').forEach(function (row) { if (row.getAttribute('data-nick') === nick) row.classList.toggle('is-speaking', !!speaking); });
  }

  function getMembersForSpecificVoiceChannel(vch) {
    const list = (lastMembers || []).filter(function (u) {
      if (!u || !u.online || !u.inVoice) return false;
      if (!u.voiceChannel || String(u.voiceChannel).startsWith('__dm__')) return false;
      if (isMeUser(u) && (inDirectCall || activeVoiceRoom !== currentRoom)) return false;
      return u.voiceChannel === vch;
    });
    if (inVoice && !inDirectCall && activeVoiceRoom === currentRoom && currentVoiceChannel === vch) {
      if (!list.some(function (u) { return isMeUser(u); })) {
        list.unshift({ pid: myPid, nick: myNick, online: true, inVoice: true, inCam: inWebcam, inScreen: inScreen, voiceChannel: vch, interests: myProfile.interests, avatarColor: myProfile.avatarColor, avatarImg: myProfile.avatarImg, bannerImg: myProfile.bannerImg });
      }
    }
    return list;
  }

  function renderSidebarVoicePeers() {
    const prevSpeaking = new Set();
    document.querySelectorAll('.vc-user-row.is-speaking').forEach(function (r) { prevSpeaking.add(r.getAttribute('data-nick')); });
    document.querySelectorAll('[data-vch-peers]').forEach(function (peersBox) {
      const vch = peersBox.getAttribute('data-vch-peers'); peersBox.innerHTML = '';
      getMembersForSpecificVoiceChannel(vch).forEach(function (u) {
        const setKey = getUserFxSet(u), r = el('div', 'vc-user-row' + (prevSpeaking.has(u.nick) ? ' is-speaking' : ''));
        r.setAttribute('data-nick', u.nick);
        const avaHolder = document.createElement('div'), aImg = (isMeUser(u) ? myProfile.avatarImg : u.avatarImg) || '';
        avaHolder.innerHTML = buildMiniHexAvatarHTML(String(u.nick || '?').slice(0, 2).toUpperCase(), u.avatarColor || '#3b82f6', setKey, 28, '', aImg);
        r.appendChild(avaHolder.firstChild);
        r.appendChild(el('span', '', u.nick + (u.inCam ? ' 📷' : '') + (u.inScreen ? ' 🖥️' : '')));
        const ind = el('span', 'vc-speak-indicator'); ind.innerHTML = '<span class="vc-speak-bar"></span><span class="vc-speak-bar"></span><span class="vc-speak-bar"></span>'; r.appendChild(ind);
        r.onclick = function (ev) { ev.stopPropagation(); openVoiceParticipantPopover(u, r); };
        peersBox.appendChild(r);
      });
    });
  }

  function openVoiceParticipantPopover(u, anchorEl) {
    const pop = document.getElementById('vc-user-popover'); if (!pop || !u) return;
    const isSelf = isMeUser(u), setKey = getUserFxSet(u), aImg = (isSelf ? myProfile.avatarImg : u.avatarImg) || '';
    document.getElementById('vup-ava').innerHTML = buildMiniHexAvatarHTML(String(u.nick || '?').slice(0, 2).toUpperCase(), u.avatarColor || '#3b82f6', setKey, 38, 'online', aImg);
    document.getElementById('vup-nick').textContent = u.nick || 'Участник';
    const volWrap = document.getElementById('vup-vol-wrap'), volRange = document.getElementById('vup-vol-range'), volLbl = document.getElementById('vup-vol-lbl');
    if (isSelf) { volWrap.style.display = 'none'; }
    else {
      volWrap.style.display = 'block';
      const curV = peerVolumes[u.pid] !== undefined ? Number(peerVolumes[u.pid]) : 100;
      volRange.value = curV; volLbl.textContent = curV + '%';
      volRange.oninput = function () {
        const val = Number(volRange.value); peerVolumes[u.pid] = val; volLbl.textContent = val + '%';
        try { localStorage.setItem('geek_peer_volumes', JSON.stringify(peerVolumes)); } catch (e) {}
        if (u.peerId) applyIndividualPeerVolume(u.peerId, u.pid);
        Object.keys(activeAudioCalls).forEach(function (pid) { if (resolveNickByPeerId(pid) === u.nick) applyIndividualPeerVolume(pid, u.pid); });
      };
    }
    document.getElementById('vup-btn-dm').style.display = isSelf ? 'none' : 'flex';
    document.getElementById('vup-btn-dm').onclick = function () { pop.classList.remove('open'); openDirectChatWithUser(u); };
    document.getElementById('vup-btn-call').style.display = isSelf ? 'none' : 'flex';
    document.getElementById('vup-btn-call').onclick = function () { pop.classList.remove('open'); startDirectCallToUser(u); };
    document.getElementById('vup-btn-prof').onclick = function () { pop.classList.remove('open'); openUserProfileCard(u); };
    const fBtn = document.getElementById('vup-btn-friend'), isFriend = (social.friends || []).some(function (f) { return f.pid === u.pid; });
    if (isSelf) fBtn.style.display = 'none';
    else { fBtn.style.display = 'flex'; fBtn.textContent = isFriend ? '✕ Удалить из друзей' : '➕ Добавить в друзья'; fBtn.onclick = function () { pop.classList.remove('open'); friendAction(isFriend ? 'remove' : 'request', u.pid); }; }
    pop.classList.add('open');
    const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: 80, top: 200, right: 220 };
    pop.style.left = (window.innerWidth <= 640 ? 68 : Math.min(window.innerWidth - 265, Math.max(10, rect.right + 8))) + 'px';
    pop.style.top = Math.min(window.innerHeight - 270, Math.max(10, rect.top - 20)) + 'px';
  }

  document.addEventListener('pointerdown', function (ev) { const pop = document.getElementById('vc-user-popover'); if (pop && pop.classList.contains('open') && !pop.contains(ev.target) && !ev.target.closest('.vc-user-row')) pop.classList.remove('open'); });

  function applyIndividualPeerVolume(peerId, userPid) {
    const volPercent = (userPid && peerVolumes[userPid] !== undefined) ? Number(peerVolumes[userPid]) : 100;
    const masterOut = isDeafened ? 0 : ((appSettings.outVolume || 100) / 100);
    const effective = Math.min(1, Math.max(0, (volPercent / 100) * masterOut));
    const aud = document.getElementById('aud-' + peerId);
    if (aud) {
      aud.muted = isDeafened || volPercent === 0;
      aud.volume = effective;
      if (aud.paused && aud.srcObject) aud.play().catch(function () {});
    }
  }

  function updateVoiceControlsUI() {
    const ubMic = document.getElementById('mute-btn'), ubDeaf = document.getElementById('deafen-btn');
    if (ubMic) { ubMic.classList.toggle('off', isMuted); ubMic.textContent = isMuted ? '🔇' : '🎤'; }
    if (ubDeaf) { ubDeaf.classList.toggle('off', isDeafened); ubDeaf.textContent = isDeafened ? '🔇' : '🎧'; }
    renderSidebarVoicePeers();
  }

  function updateVoicePanelUI() {
    const titleEl = document.getElementById('voice-panel-title');
    if (titleEl) {
      if (inDirectCall && directCallPartner) titleEl.textContent = '📞 Личный звонок: ' + directCallPartner.nick;
      else if (String(currentVoiceChannel || '').startsWith('__dm__')) titleEl.textContent = '📞 Личный звонок 1-на-1';
      else titleEl.textContent = currentVoiceChannel;
    }
    updateVoiceControlsUI();
  }

  function openFriendsAndDmHub() {
    isFriendsHubMode = true; document.body.classList.add('friends-hub-active');
    document.querySelectorAll('#servers-list-box .srv-pill-wrap').forEach(function (e) { e.classList.remove('active'); });
    const hubPill = document.getElementById('friends-hub-pill'); if (hubPill) hubPill.classList.add('active');
    const subLbl = document.getElementById('srv-sub-label'); if (subLbl) subLbl.textContent = 'ЛИЧНЫЕ КАНАЛЫ';
    document.getElementById('srv-title-label').textContent = 'Друзья и ЛС';
    renderDmLeftList();
    if (window.innerWidth <= 900 && !document.body.classList.contains('mob-left-open')) toggleMobileLeft();
    renderFriendsCenterDashboard(); updateMediaStageVisibility();
  }

  function renderFriendsCenterDashboard() {
    activeDmPartner = null;
    document.querySelectorAll('#text-channels-list .ch-btn, #dm-channels-list .dm-item-btn').forEach(function (b) { b.classList.remove('active'); });
    document.getElementById('top-ch-name').textContent = '👥 Друзья и Личные сообщения';
    document.getElementById('top-ch-desc').textContent = 'ЛИЧНЫЕ КАНАЛЫ СВЯЗИ // GEEK';
    const box = document.getElementById('messages-list'); box.innerHTML = '';
    const friends = (social.friends || []).filter(function (u) { return u && !isMeUser(u); });
    const others = (lastMembers || []).filter(function (u) { return u && !isMeUser(u) && !friends.some(function (f) { return f.pid === u.pid; }); });

    const card = el('div', 'settings-card');
    card.innerHTML = '<div style="font-size:13px;font-weight:800;color:var(--brand);">◈ МОИ ДРУЗЬЯ (' + friends.length + ')</div>';
    if (!friends.length) card.innerHTML += '<div style="font-size:12px;color:var(--text-muted);">Список друзей пока пуст. Добавьте участников ниже!</div>';
    friends.forEach(function (u) {
      const live = (lastMembers || []).find(function (x) { return x.pid === u.pid; }) || u, row = el('div', 'dm-item-btn'), setKey = getUserFxSet(live);
      row.innerHTML = '<div class="dm-item-left">' + buildMiniHexAvatarHTML(String(live.nick || '?').slice(0, 2).toUpperCase(), live.avatarColor || '#3b82f6', setKey, 36, live.online ? 'online' : 'off', live.avatarImg) + '<div><div class="dm-item-nick">' + escapeHtml(live.nick) + '</div><div class="dm-item-sub">' + (live.online ? '🟢 В сети' : '⚪ Не в сети') + '</div></div></div><div style="display:flex;gap:6px;"><button class="btn-cyan" style="padding:5px 10px;font-size:10.5px;">💬 Чат</button><button class="btn-login-mini" style="padding:5px 9px;">📞 Звонок</button></div>';
      const btns = row.querySelectorAll('button'); btns[0].onclick = function (ev) { ev.stopPropagation(); openDirectChatWithUser(live); }; btns[1].onclick = function (ev) { ev.stopPropagation(); startDirectCallToUser(live); };
      row.onclick = function () { openDirectChatWithUser(live); }; card.appendChild(row);
    });
    box.appendChild(card);

    if (others.length) {
      const otherCard = el('div', 'settings-card');
      otherCard.innerHTML = '<div style="font-size:12px;font-weight:800;color:var(--text-normal);">👥 ДРУГИЕ УЧАСТНИКИ</div>';
      others.forEach(function (u) {
        const row = el('div', 'dm-item-btn'), setKey = getUserFxSet(u);
        row.innerHTML = '<div class="dm-item-left">' + buildMiniHexAvatarHTML(String(u.nick || '?').slice(0, 2).toUpperCase(), u.avatarColor || '#3b82f6', setKey, 34, u.online ? 'online' : 'off', u.avatarImg) + '<div><div class="dm-item-nick">' + escapeHtml(u.nick) + '</div><div class="dm-item-sub">' + (u.online ? '🟢 В сети' : '⚪ Не в сети') + '</div></div></div><div style="display:flex;gap:6px;"><button class="btn-login-mini" style="padding:5px 9px;">💬 ЛС</button><button class="btn-login-mini" style="padding:5px 9px;">📞</button><button class="btn-cyan" style="padding:5px 9px;font-size:10.5px;">+ Друг</button></div>';
        const btns = row.querySelectorAll('button'); btns[0].onclick = function (ev) { ev.stopPropagation(); openDirectChatWithUser(u); }; btns[1].onclick = function (ev) { ev.stopPropagation(); startDirectCallToUser(u); }; btns[2].onclick = function (ev) { ev.stopPropagation(); friendAction('request', u.pid); };
        otherCard.appendChild(row);
      });
      box.appendChild(otherCard);
    }
  }

  function renderDmLeftList() {
    const listEl = document.getElementById('dm-channels-list'); if (!listEl) return; listEl.innerHTML = '';
    const map = new Map();
    (social.friends || []).forEach(function (f) { if (f && f.pid && !isMeUser(f)) map.set(f.pid, f); });
    Object.keys(dmConversations).forEach(function (pid) { const cu = dmConversations[pid] && dmConversations[pid].user; if (cu && !isMeUser(cu)) map.set(pid, cu); });
    (lastMembers || []).forEach(function (m) { if (m && m.pid && !isMeUser(m) && !map.has(m.pid)) map.set(m.pid, m); });
    let totalUnread = 0;
    Array.from(map.values()).forEach(function (u) {
      const conv = dmConversations[u.pid] || { unread: 0 }; totalUnread += (conv.unread || 0);
      const isAct = activeDmPartner && activeDmPartner.pid === u.pid, item = el('div', 'dm-item-btn' + (isAct ? ' active' : ''));
      const liveMember = (lastMembers || []).find(function (x) { return x.pid === u.pid; }) || u, setKey = getUserFxSet(liveMember), isFr = (social.friends || []).some(function (f) { return f.pid === u.pid; });
      item.innerHTML = '<div class="dm-item-left">' + buildMiniHexAvatarHTML(String(liveMember.nick || '?').slice(0, 2).toUpperCase(), liveMember.avatarColor || '#3b82f6', setKey, 32, liveMember.online ? 'online' : 'off', liveMember.avatarImg) + '<div style="min-width:0;flex:1;"><div class="dm-item-nick">' + escapeHtml(liveMember.nick) + '</div><div class="dm-item-sub">' + (isFr ? '◈ Друг • ' : '') + (liveMember.online ? 'В сети' : 'Не в сети') + '</div></div></div>' + (conv.unread > 0 ? '<span class="ch-unread-badge">' + conv.unread + '</span>' : '');
      item.onclick = function () { openDirectChatWithUser(liveMember); }; listEl.appendChild(item);
    });
    if (!map.size) listEl.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);padding:8px 6px;">Список друзей пока пуст.</div>';
    const badge = document.getElementById('dm-total-badge'); if (badge) { badge.textContent = String(totalUnread); badge.style.display = totalUnread > 0 ? 'inline-block' : 'none'; }
  }

  async function openDirectChatWithUser(u) {
    if (!myVerified) return openAuthModal(true); if (!u || !u.pid || isMeUser(u)) return;
    isFriendsHubMode = true; document.body.classList.add('friends-hub-active');
    document.querySelectorAll('#servers-list-box .srv-pill-wrap').forEach(function (e) { e.classList.remove('active'); });
    const hubPill = document.getElementById('friends-hub-pill'); if (hubPill) hubPill.classList.add('active');
    const subLbl = document.getElementById('srv-sub-label'); if (subLbl) subLbl.textContent = 'ЛИЧНЫЕ КАНАЛЫ';
    document.getElementById('srv-title-label').textContent = 'Друзья и ЛС';

    activeDmPartner = u;
    if (!dmConversations[u.pid]) dmConversations[u.pid] = { user: u, messages: [], unread: 0 };
    dmConversations[u.pid].user = u; dmConversations[u.pid].unread = 0;

    document.querySelectorAll('#text-channels-list .ch-btn').forEach(function (b) { b.classList.remove('active'); });
    document.getElementById('top-ch-name').textContent = '💬 @' + u.nick;
    document.getElementById('top-ch-desc').textContent = 'ЛИЧНЫЙ ЗАЩИЩЁННЫЙ ЧАТ 1-НА-1';
    document.getElementById('banner-desc').textContent = 'ЛС С @' + u.nick.toUpperCase();
    document.getElementById('chat-input').placeholder = 'Написать лично @' + u.nick + '...';

    renderDmLeftList(); closeMobileDrawers(); closeViewProfileModal();
    try {
      const res = await fetch('/api/dm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: u.pid, action: 'history' }) });
      const d = await res.json(); if (d && Array.isArray(d.messages)) dmConversations[u.pid].messages = d.messages;
    } catch (e) {}
    cachedMessages = dmConversations[u.pid].messages || []; rerenderChatMessages(); updateMediaStageVisibility();
  }

  function switchAuthTab(m) {
    document.getElementById('tab-pass-btn').classList.toggle('active', m === 'pass');
    document.getElementById('tab-link-btn').classList.toggle('active', m === 'link');
    document.getElementById('tab-tg-btn').classList.toggle('active', m === 'tg');
    document.getElementById('auth-pass-panel').style.display = m === 'pass' ? 'block' : 'none';
    document.getElementById('auth-link-panel').style.display = m === 'link' ? 'block' : 'none';
    document.getElementById('auth-tg-panel').style.display = m === 'tg' ? 'block' : 'none';
  }

  function applyNickUI() {
    document.getElementById('user-name-label').textContent = myNick;
    const accNickEl = document.getElementById('acc-current-nick'); if (accNickEl) accNickEl.textContent = myNick;
    const ava = document.getElementById('user-ava'); ava.innerHTML = buildAvatarInnerContent(myNick.slice(0, 2).toUpperCase(), myProfile.avatarImg); ava.style.background = myProfile.avatarColor || '#3b82f6';
    const curSet = myProfile.fxSet || detectFxSetFromInterests(myProfile.interests), meta = FX_SETS_META[curSet];
    const wrap = document.getElementById('user-ava-wrap'); if (wrap) wrap.className = 'hex-wrap' + (meta ? ' has-custom-frame ' + meta.avaClass : '');
    const fImg = document.getElementById('user-ava-frame-img'); if (fImg) { if (meta && meta.frameImgUrl) { fImg.src = meta.frameImgUrl; fImg.style.display = 'block'; } else { fImg.style.display = 'none'; } }
    const badgeSlot = document.getElementById('user-bar-badge-slot'); if (badgeSlot) badgeSlot.innerHTML = getBadgeHTML(curSet);
    document.getElementById('user-presence-dot').className = 'hex-status-dot ' + (myProfile.presence || 'online');
    const PRESENCE_LABELS = { online: 'В сети', idle: 'Не активен', dnd: 'Не беспокоить', invisible: 'Невидимка' };
    const sStat = checkContentViolation(myProfile.customStatus || '').length ? '' : myProfile.customStatus;
    document.getElementById('user-email-label').textContent = sStat || PRESENCE_LABELS[myProfile.presence || 'online'] || 'В сети';
    updateFxButtonsUI();
  }

  function renderServersRail() {
    const box = document.getElementById('servers-list-box'); box.innerHTML = '';
    (serversList.length ? serversList : [currentServerMeta]).forEach(function (srv) {
      const wrap = el('div', 'srv-pill-wrap' + (!isFriendsHubMode && srv.id === currentRoom ? ' active' : ''));
      wrap.appendChild(el('span', 'srv-pill-bar'));
      const b = el('div', 'srv-ico', srv.icon || srv.name.slice(0, 2)); b.title = srv.name;
      wrap.onclick = function () {
        isFriendsHubMode = false; activeDmPartner = null; document.body.classList.remove('friends-hub-active');
        const subLbl = document.getElementById('srv-sub-label'); if (subLbl) subLbl.textContent = 'ОТКРЫТЫЙ УЗЕЛ';
        const hubPill = document.getElementById('friends-hub-pill'); if (hubPill) hubPill.classList.remove('active');
        if (srv.id !== currentRoom) switchServer(srv.id); else setChannel(currentChannel);
      };
      wrap.appendChild(b); box.appendChild(wrap);
    });
  }

  function renderServerChannels() {
    const sName = currentServerMeta.name || currentRoom;
    if (!isFriendsHubMode) document.getElementById('srv-title-label').textContent = sName;
    const nodeLbl = document.getElementById('tt-node-label'); if (nodeLbl) nodeLbl.textContent = currentRoom;
    const tList = currentServerMeta.textChannels || ['общий']; if (!tList.includes(currentChannel)) currentChannel = tList[0] || 'общий';
    const vList = currentServerMeta.voiceChannels || ['Ночной эфир']; if (!inVoice && !vList.includes(currentVoiceChannel)) currentVoiceChannel = vList[0] || 'Ночной эфир';
    const canEditCh = iHavePerm('manageChannels');

    const tBox = document.getElementById('text-channels-list'); tBox.innerHTML = '';
    tList.forEach(function (ch) {
      const row = el('div', 'ch-btn' + (!activeDmPartner && !isFriendsHubMode && ch === currentChannel ? ' active' : '')); row.setAttribute('data-ch', ch);
      const left = el('div', 'ch-left'); left.appendChild(el('span', 'ch-hash', ch.startsWith('голос-') ? '🔊' : '#')); left.appendChild(el('span', 'ch-name-txt', ch)); row.appendChild(left);
      const unread = unreadByChannel[ch] || 0; if (unread > 0 && (activeDmPartner || ch !== currentChannel)) row.appendChild(el('span', 'ch-unread-badge', String(unread)));
      if (canEditCh) {
        const ed = el('button', 'ch-edit-btn', '✏️'); ed.title = 'Переименовать'; ed.onclick = function (ev) { ev.stopPropagation(); promptRenameChannel('text', ch); }; row.appendChild(ed);
        const del = el('button', 'ch-edit-btn', '🗑️'); del.title = 'Удалить'; del.onclick = function (ev) { ev.stopPropagation(); promptDeleteChannel('text', ch); }; row.appendChild(del);
      }
      row.onclick = function () { setChannel(ch); }; tBox.appendChild(row);
    });

    const vBox = document.getElementById('voice-channels-list'); vBox.innerHTML = '';
    vList.forEach(function (vch) {
      const isAct = inVoice && !inDirectCall && activeVoiceRoom === currentRoom && currentVoiceChannel === vch;
      const group = el('div', 'voice-ch-group'), row = el('div', 'voice-ch-box' + (isAct ? ' active' : ''));
      const left = el('div', 'ch-left'); left.appendChild(el('span', 'ch-hash', '🔊')); left.appendChild(el('span', 'ch-name-txt', vch)); row.appendChild(left);
      const chMembers = getMembersForSpecificVoiceChannel(vch);
      row.appendChild(el('span', 'off-badge' + (isAct || chMembers.length ? ' on' : ''), isAct ? 'LIVE' : (chMembers.length ? String(chMembers.length) : '')));
      if (canEditCh) {
        const ed = el('button', 'ch-edit-btn', '✏️'); ed.title = 'Переименовать'; ed.onclick = function (ev) { ev.stopPropagation(); promptRenameChannel('voice', vch); }; row.appendChild(ed);
        const del = el('button', 'ch-edit-btn', '🗑️'); del.title = 'Удалить'; del.onclick = function (ev) { ev.stopPropagation(); promptDeleteChannel('voice', vch); }; row.appendChild(del);
      }
      row.onclick = function () { selectVoiceChannel(vch); }; group.appendChild(row);
      const peersBox = el('div', 'voice-ch-peers'); peersBox.setAttribute('data-vch-peers', vch); group.appendChild(peersBox);
      vBox.appendChild(group);
    });
    if (!activeDmPartner && !isFriendsHubMode) applyChannelUI(currentChannel);
    renderDmLeftList(); updateVoicePanelUI();
  }

  function applyChannelUI(ch) {
    const sName = currentServerMeta.name || 'Ночной клуб';
    document.getElementById('top-ch-name').textContent = ch.startsWith('голос-') ? ('🔊 ' + ch.replace(/^голос-/, '') + ' (чат голоса)') : ch;
    document.getElementById('top-ch-desc').textContent = 'АКТИВНЫЙ ПОТОК // ' + sName.toUpperCase();
    document.getElementById('banner-desc').textContent = 'КАНАЛ #' + ch.toUpperCase();
    document.getElementById('chat-input').placeholder = 'Написать в #' + ch + '...';
    document.querySelectorAll('.ch-btn').forEach(function (i) { i.classList.toggle('active', !activeDmPartner && i.getAttribute('data-ch') === ch); });
  }
async function switchServer(roomId) {
    const clean = String(roomId || '').trim();
    activeDmPartner = null; isFriendsHubMode = false; document.body.classList.remove('friends-hub-active');
    const subLbl = document.getElementById('srv-sub-label'); if (subLbl) subLbl.textContent = 'ОТКРЫТЫЙ УЗЕЛ';
    const hubPill = document.getElementById('friends-hub-pill'); if (hubPill) hubPill.classList.remove('active');
    if (!clean || clean === currentRoom) { renderServersRail(); renderServerChannels(); closeMobileDrawers(); updateMediaStageVisibility(); return; }
    currentRoom = clean; unreadByChannel = {}; roomMessagesCache = {};
    try { localStorage.setItem('cyber_last_room', currentRoom); } catch (e) {}
    const found = serversList.find(function (s) { return s.id === currentRoom; });
    if (found) { currentServerMeta = found; currentChannel = found.textChannels[0] || 'общий'; if (!inVoice) currentVoiceChannel = found.voiceChannels[0] || 'Ночной эфир'; }
    updateBrowserUrl(); renderServersRail(); renderServerChannels(); closeMobileDrawers(); updateMediaStageVisibility();
    try {
      const res = await fetch('/api/switch-room', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, nick: myNick }) });
      const data = await res.json();
      if (data && data.ok) {
        currentServerMeta = data.current || currentServerMeta; serversList = data.list || serversList; roomMessagesCache = data.messagesByChannel || {};
        if (!currentServerMeta.textChannels.includes(currentChannel)) currentChannel = currentServerMeta.textChannels[0] || 'общий';
        cachedMessages = roomMessagesCache[currentChannel] || [];
        updateBrowserUrl(); renderServersRail(); renderServerChannels(); rerenderChatMessages();
        if (Array.isArray(data.users)) renderUsers(data.users); saveLocalVault();
      }
    } catch (e) {}
  }

  function connectEventStream() {
    if (evtSource) try { evtSource.close(); } catch (e) {}
    evtSource = new EventSource('/api/events?id=' + clientId + '&uid=' + myUid + '&verified=' + (myVerified ? '1' : '0') + '&room=' + encodeURIComponent(currentRoom) + '&nick=' + encodeURIComponent(myNick));
    evtSource.onopen = function () {
      if (inVoice && myPeerId) {
        postVoiceState({ inVoice: true, inScreen: inScreen, inCam: inWebcam, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
      }
    };
    evtSource.onmessage = function (e) {
      let data; try { data = JSON.parse(e.data); } catch (err) { return; }
      if (data.type === 'server-meta') {
        currentServerMeta = data.payload.current; serversList = data.payload.list || [currentServerMeta];
        if (data.payload.messagesByChannel) roomMessagesCache = data.payload.messagesByChannel;
        renderServersRail(); renderServerChannels();
        if (!activeDmPartner && !isFriendsHubMode) { cachedMessages = roomMessagesCache[currentChannel] || []; rerenderChatMessages(); }
        if (myVerified) pushLocalVaultToServer();
      } else if (data.type === 'servers') {
        serversList = data.payload.list || []; const f = serversList.find(function (s) { return s.id === currentRoom; }); if (f) currentServerMeta = f;
        renderServersRail(); renderServerChannels(); renderUsers(lastMembers);
        if (document.getElementById('server-settings-modal').classList.contains('open')) { renderServerRolesEditor(); renderServerMembersRoles(); }
        saveLocalVault();
      } else if (data.type === 'msg') {
        const ch = data.payload.channel, msg = data.payload.msg;
        if (!roomMessagesCache[ch]) roomMessagesCache[ch] = []; roomMessagesCache[ch].push(msg); saveLocalVault();
        if (!activeDmPartner && !isFriendsHubMode && ch === currentChannel) { cachedMessages = roomMessagesCache[ch]; addMsgToDOM(msg); }
        else { unreadByChannel[ch] = (unreadByChannel[ch] || 0) + 1; renderServerChannels(); }
        if (appSettings.soundMsg && msg && msg.author !== myNick) playUiBeep(540, 0.06);
      } else if (data.type === 'dm-msg') {
        const p = data.payload || {}, partnerPid = (p.fromPid === myPid) ? p.toPid : p.fromPid, partnerNick = (p.fromPid === myPid) ? p.toNick : p.fromNick;
        if (!partnerPid || partnerPid === myPid) return;
        const known = (lastMembers || []).find(function (u) { return u.pid === partnerPid; }) || (social.friends || []).find(function (f) { return f.pid === partnerPid; }) || { pid: partnerPid, nick: partnerNick || 'Собеседник', online: true };
        if (!dmConversations[partnerPid]) dmConversations[partnerPid] = { user: known, messages: [], unread: 0 };
        dmConversations[partnerPid].user = known; dmConversations[partnerPid].messages.push(p.msg);
        if (activeDmPartner && activeDmPartner.pid === partnerPid) { cachedMessages = dmConversations[partnerPid].messages; addMsgToDOM(p.msg); }
        else if (p.fromPid !== myPid) { dmConversations[partnerPid].unread = (dmConversations[partnerPid].unread || 0) + 1; if (appSettings.soundMsg) playUiBeep(640, 0.08); }
        renderDmLeftList();
      } else if (data.type === 'users') {
        renderUsers(data.payload); renderDmLeftList();
        if (isFriendsHubMode && !activeDmPartner) renderFriendsCenterDashboard();
        updateVoiceControlsUI(); saveLocalVault();
      } else if (data.type === 'social') {
        myPid = data.payload.pid; social = data.payload;
        if (data.payload.nick) { myNick = data.payload.nick; try { localStorage.setItem('cyber_nick', myNick); } catch (err) {} setPersistCookie('cyber_nick', myNick); }
        if (data.payload.verified) { myVerified = true; authLocked = false; try { localStorage.setItem('cyber_verified', '1'); } catch (err) {} setPersistCookie('cyber_verified', '1'); closeAuthModal(); }
        Object.assign(myProfile, {
          bio: data.payload.bio !== undefined ? data.payload.bio : myProfile.bio,
          interests: data.payload.interests !== undefined ? data.payload.interests : myProfile.interests,
          customStatus: data.payload.customStatus !== undefined ? data.payload.customStatus : myProfile.customStatus,
          presence: data.payload.presence || myProfile.presence,
          bannerColor: data.payload.bannerColor || myProfile.bannerColor,
          avatarColor: data.payload.avatarColor || myProfile.avatarColor,
          avatarImg: data.payload.avatarImg !== undefined ? data.payload.avatarImg : myProfile.avatarImg,
          bannerImg: data.payload.bannerImg !== undefined ? data.payload.bannerImg : myProfile.bannerImg
        });
        const det = detectFxSetFromInterests(myProfile.interests); if (det) myProfile.fxSet = det;
        try { localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (err) {}
        applyNickUI(); renderSocial(); renderUsers(lastMembers); renderServerChannels(); renderDmLeftList();
        if (isFriendsHubMode && !activeDmPartner) renderFriendsCenterDashboard();
        saveLocalVault();
      } else if (data.type === 'voice-join') {
        if (inVoice && peer && localStream && myPeerId && data.payload.peerId !== myPeerId && data.payload.voiceChannel === currentVoiceChannel) connectToExistingVoicePeers([data.payload.peerId]);
      } else if (data.type === 'media-stop') {
        const pid = data.payload && data.payload.peerId, kind = data.payload && data.payload.kind;
        if (pid) {
          if (kind === 'cam' || kind === 'all') removeMediaTile('cam-' + pid);
          if (kind === 'screen' || kind === 'all') removeMediaTile('screen-' + pid);
          if (kind === 'all') { removeAudio(pid); stopVoiceActivityDetector('peer-' + pid); }
        }
      } else if (data.type === 'direct-call') {
        const p = data.payload || {}; if (p.fromPid && p.fromPid === myPid) return;
        if (p.action === 'ring') {
          incomingCallData = p;
          document.getElementById('inc-call-nick').textContent = p.fromNick || 'Собеседник';
          document.getElementById('inc-call-ava').innerHTML = buildMiniHexAvatarHTML(String(p.fromNick || '?').slice(0, 2).toUpperCase(), p.fromColor || '#3b82f6', 'set1', 38, 'online', p.fromAva);
          document.getElementById('incoming-call-toast').classList.add('show');
          stopIncomingRingtone(); playUiBeep(660, 0.14);
          ringtoneTimer = setInterval(function () { playUiBeep(660, 0.14); }, 1800);
        } else if (p.action === 'accept' && p.peerId) connectToExistingVoicePeers([p.peerId]);
        else if (p.action === 'decline') { stopIncomingRingtone(); document.getElementById('incoming-call-toast').classList.remove('show'); }
      }
    };
  }

  function rerenderChatMessages() {
    const box = document.getElementById('messages-list'); box.innerHTML = '';
    const q = (document.getElementById('chat-search-inp') ? document.getElementById('chat-search-inp').value : '').trim().toLowerCase();
    const list = q ? (cachedMessages || []).filter(function (m) { return String(m.text || '').toLowerCase().includes(q) || String(m.author || '').toLowerCase().includes(q); }) : (cachedMessages || []);
    if (!list.length) {
      box.innerHTML = '<div id="empty-hint" style="font-size:13px;color:var(--text-muted);padding:8px 4px;">' + (q ? 'По запросу «' + escapeHtml(q) + '» ничего не найдено.' : 'Сообщений пока нет. Напишите в консоль ниже или прикрепите фото/видео (📎)!') + '</div>';
      return;
    }
    list.forEach(addMsgToDOM);
  }

  function buildMessageBodyHTML(text, violations) {
    const s = String(text || '').trim();
    if (s.startsWith('data:image/')) return '<img class="chat-inline-media" src="' + escapeHtml(s) + '" alt="Фото">';
    if (s.startsWith('data:video/') || /^https?:\/\/[^\s"'<>]+\.(?:mp4|webm)(?:\?[^\s"'<>]*)?$/i.test(s)) return '<video class="chat-inline-video" src="' + escapeHtml(s) + '" controls playsinline preload="metadata"></video>';
    const safeText = escapeHtml(s).replace(ANY_URL_RX, '<a href="$1" target="_blank" rel="noopener">$1</a>'), imgMatch = s.match(IMAGE_URL_RX);
    let inner = '<div>' + safeText + '</div>';
    if (imgMatch) inner += '<img class="chat-inline-media" src="' + escapeHtml(imgMatch[0]) + '" alt="media" loading="lazy">';
    if (!violations || !violations.length) return inner;
    const rStr = escapeHtml(violations.join(', '));
    if (appSettings.filterAction === 'blur') return '<div class="spoiler-blur-wrap" onclick="toggleSpoiler(this)"><div class="spoiler-badge">🛡️ Скрыто фильтром (' + rStr + ') — клик для показа</div><div class="spoiler-blur-content">' + inner + '</div></div>';
    return '<div class="filtered-block-card">🛡️ Заблокировано фильтром (' + rStr + ')</div>';
  }

  function addMsgToDOM(m) {
    const box = document.getElementById('messages-list'), hint = document.getElementById('empty-hint'); if (hint) hint.remove();
    const author = String(m.author || '?'), viol = checkContentViolation(m.text, m.flags);
    const memberObj = (lastMembers || []).find(function (u) { return u.nick === author; }) || (author === myNick ? getMyMemberObject() : { nick: author });
    const setKey = getUserFxSet(memberObj), avaCol = (memberObj && memberObj.avatarColor) || '#3b82f6';
    const avaImg = (memberObj && (isMeUser(memberObj) ? myProfile.avatarImg : memberObj.avatarImg)) || '';
    const role = memberObj && memberObj.pid ? getUserPrimaryRole(memberObj.pid) : null;
    const roleHtml = role ? '<span class="role-pill" style="color:' + escapeHtml(role.color) + ';">' + escapeHtml(role.name) + '</span>' : '';
    const div = el('div', 'msg-item');
    div.innerHTML = '<div style="cursor:pointer;margin-top:2px;">' + buildMiniHexAvatarHTML(author.slice(0, 2).toUpperCase(), avaCol, setKey, 40, '', avaImg) + '</div><div style="flex:1;min-width:0;"><div class="msg-head-line"><span class="msg-author" style="' + (role ? 'color:' + escapeHtml(role.color) + ';' : '') + '">' + escapeHtml(author) + '</span>' + roleHtml + getBadgeHTML(setKey) + '<span class="msg-time">' + escapeHtml(m.time) + '</span></div><div class="msg-text">' + buildMessageBodyHTML(m.text, viol) + '</div></div>';
    div.querySelector('.hex-wrap').onclick = function () { openUserProfileCard(memberObj); };
    div.querySelector('.msg-author').onclick = function () { openUserProfileCard(memberObj); };
    box.appendChild(div);
    const sc = document.getElementById('chat-scroll'); sc.scrollTop = sc.scrollHeight;
  }

  function handleChatMediaUpload(ev) {
    const file = ev.target && ev.target.files && ev.target.files[0]; if (!file) return;
    if (!myVerified) { openAuthModal(true); ev.target.value = ''; return; }
    if (file.type.startsWith('video/')) {
      if (file.size > 4.5 * 1024 * 1024) { alert('Видео до 4.5 МБ.'); ev.target.value = ''; return; }
      const reader = new FileReader(); reader.onload = function (e) { sendRawMediaMessage(e.target.result); }; reader.readAsDataURL(file);
    } else if (file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = function (e) {
        const img = new Image();
        img.onload = function () {
          const canvas = document.createElement('canvas'), ratio = Math.min(960 / img.width, 960 / img.height, 1);
          canvas.width = Math.round(img.width * ratio); canvas.height = Math.round(img.height * ratio);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          sendRawMediaMessage(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    }
    ev.target.value = '';
  }

  function sendRawMediaMessage(dataUrl) {
    if (activeDmPartner) { fetch('/api/dm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: activeDmPartner.pid, text: dataUrl }) }).catch(function () {}); return; }
    fetch('/api/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, channel: currentChannel, author: myNick, text: dataUrl }) }).catch(function () {});
  }

  function friendAction(action, pid) {
    if (!myVerified) { openAuthModal(true); return Promise.resolve(); }
    if (myPid && pid === myPid) return Promise.resolve();
    return fetch('/api/friend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, action: action, target: pid }) }).then(function (r) { return r.json(); }).catch(function () {});
  }

  function renderMemberRow(u, friendPids) {
    const d = el('div', 'online-user-item' + (u.online ? ' is-online' : '')); if (!u.online) d.style.opacity = '0.55';
    const isSelf = isMeUser(u), setKey = getUserFxSet(u), fxMeta = FX_SETS_META[setKey], role = getUserPrimaryRole(u.pid);
    const avaHolder = document.createElement('div'), aImg = (isSelf ? myProfile.avatarImg : u.avatarImg) || '';
    avaHolder.innerHTML = buildMiniHexAvatarHTML(String(u.nick || '?').slice(0, 2).toUpperCase(), u.avatarColor || '#3b82f6', setKey, 36, u.online ? (u.presence || 'online') : 'off', aImg);
    d.appendChild(avaHolder.firstChild);

    const col = el('div', 'member-text-col'), nr = el('div', 'member-nick-row');
    const nickTxt = el('span', '', u.nick + (u.inVoice ? ' 🔊' : '') + (u.inCam ? ' 📷' : '') + (u.inScreen ? ' 🖥️' : ''));
    nickTxt.style.cssText = 'overflow:hidden;text-overflow:ellipsis;' + (role ? 'color:' + role.color + ';' : '');
    nr.appendChild(nickTxt);
    if (fxMeta) { const bs = document.createElement('span'); bs.innerHTML = getBadgeHTML(setKey); if (bs.firstChild) nr.appendChild(bs.firstChild); }
    col.appendChild(nr);
    const subText = role ? role.name : (u.customStatus && !checkContentViolation(u.customStatus).length ? u.customStatus : '');
    if (subText) col.appendChild(el('div', 'member-status-sub', subText));
    d.appendChild(col);

    if (!isSelf && u.pid) {
      const dmBtn = el('button', 'mini-btn', '💬'); dmBtn.onclick = function (ev) { ev.stopPropagation(); openDirectChatWithUser(u); }; d.appendChild(dmBtn);
      const callBtn = el('button', 'mini-btn', '📞'); callBtn.onclick = function (ev) { ev.stopPropagation(); startDirectCallToUser(u); }; d.appendChild(callBtn);
      if (friendPids.includes(u.pid)) d.appendChild(el('span', 'friend-tag', 'друг'));
      else if ((social.incoming || []).some(function (i) { return i.pid === u.pid; })) { const b = el('button', 'mini-btn', '✓'); b.onclick = function (ev) { ev.stopPropagation(); friendAction('accept', u.pid); }; d.appendChild(b); }
      else if (!(social.outgoing || []).includes(u.pid)) { const b = el('button', 'mini-btn', '+'); b.onclick = function (ev) { ev.stopPropagation(); friendAction('request', u.pid); }; d.appendChild(b); }
    }
    d.onclick = function () { openUserProfileCard(u); };
    return d;
  }

  function renderUsers(list) {
    lastMembers = list || [];
    const online = lastMembers.filter(function (u) { return u.online; }), offline = lastMembers.filter(function (u) { return !u.online; });
    document.getElementById('online-count').textContent = online.length; document.getElementById('total-members-count').textContent = offline.length;
    const onBox = document.getElementById('online-users-box'), offBox = document.getElementById('offline-users-box');
    onBox.innerHTML = ''; offBox.innerHTML = '';
    const friendPids = (social.friends || []).map(function (f) { return f.pid; });
    online.forEach(function (u) { onBox.appendChild(renderMemberRow(u, friendPids)); });
    offline.forEach(function (u) { offBox.appendChild(renderMemberRow(u, friendPids)); });
    renderSidebarVoicePeers();
  }

  function renderSocial() {
    const friends = (social.friends || []).filter(function (f) { return !isMeUser(f); }), incoming = (social.incoming || []).filter(function (r) { return !isMeUser(r); });
    document.getElementById('friends-count').textContent = friends.length;
    const rq = document.getElementById('requests-box'); rq.innerHTML = '';
    incoming.forEach(function (r) {
      const d = el('div', 'online-user-item'), nm = el('span', '', r.nick + ' (запрос)'); nm.style.cssText = 'flex:1;font-size:12px;';
      const ok = el('button', 'mini-btn', '✓'); ok.onclick = function (ev) { ev.stopPropagation(); friendAction('accept', r.pid); };
      const no = el('button', 'mini-btn', '✕'); no.onclick = function (ev) { ev.stopPropagation(); friendAction('decline', r.pid); };
      d.appendChild(nm); d.appendChild(ok); d.appendChild(no); rq.appendChild(d);
    });
    const fb = document.getElementById('friends-box'); fb.innerHTML = '';
    friends.forEach(function (f) { fb.appendChild(renderMemberRow(f, [f.pid])); });
  }

  function openUserProfileCard(u) {
    if (!u) return; closeMobileDrawers();
    const isSelf = isMeUser(u), setKey = getUserFxSet(u), fxMeta = FX_SETS_META[setKey];
    document.getElementById('vp-surface').className = 'profile-surface' + (fxMeta ? ' ' + fxMeta.surfaceClass : '');
    const customBgEl = document.getElementById('vp-custom-bg'); if (customBgEl) { const bImg = (isSelf ? myProfile.bannerImg : u.bannerImg) || ''; customBgEl.style.backgroundImage = bImg ? 'url(\'' + bImg + '\')' : ''; }
    const aImg = (isSelf ? myProfile.avatarImg : u.avatarImg) || '';
    document.getElementById('vp-hero-stage').innerHTML = buildHeroHexMedallionHTML(String(u.nick || '?').slice(0, 2).toUpperCase(), u.avatarColor || '#3b82f6', setKey, u.online ? (u.presence || 'online') : 'off', aImg);
    document.getElementById('vp-nick').textContent = u.nick || 'Участник';
    document.getElementById('vp-badge-slot').innerHTML = getBadgeHTML(setKey);
    document.getElementById('vp-fx-label').textContent = fxMeta ? fxMeta.title : 'Стандартный кибер-контур';
    const pill = document.getElementById('vp-online-pill'); pill.className = 'status-pill ' + (u.online ? 'on' : 'off'); pill.textContent = u.online ? 'В СЕТИ' : 'НЕ В СЕТИ';
    document.getElementById('vp-status').textContent = u.customStatus || 'В эфире GEEK';
    document.getElementById('vp-bio').textContent = u.bio || 'Оператор пока не добавил описание.';
    const tb = document.getElementById('vp-tags'); tb.innerHTML = '';
    cleanInterestsForDisplay(u.interests).forEach(function (tg) { tb.appendChild(el('span', 'dp-tag', tg)); });
    if (!tb.childNodes.length) tb.innerHTML = '<span style="font-size:11px;color:var(--text-muted);">Интересы не указаны</span>';

    const commRow = document.getElementById('vp-comm-btns-row'), mBtn = document.getElementById('vp-mention-btn'), cBtn = document.getElementById('vp-call-btn');
    if (isSelf) { if (commRow) commRow.style.display = 'none'; }
    else { if (commRow) commRow.style.display = 'grid'; if (mBtn) mBtn.onclick = function () { openDirectChatWithUser(u); }; if (cBtn) cBtn.onclick = function () { startDirectCallToUser(u); }; }

    const fBtn = document.getElementById('vp-friend-btn'), friendPids = (social.friends || []).map(function (f) { return f.pid; });
    if (isSelf) { fBtn.textContent = '📷 Настроить мой профиль и фото'; fBtn.className = 'btn-cyan'; fBtn.onclick = function () { closeViewProfileModal(); openSettingsModal('profile'); }; }
    else if (friendPids.includes(u.pid)) { fBtn.textContent = '✕ Удалить из друзей'; fBtn.className = 'btn-danger'; fBtn.onclick = function () { friendAction('remove', u.pid); closeViewProfileModal(); }; }
    else { fBtn.textContent = '+ Добавить в друзья'; fBtn.className = 'btn-cyan'; fBtn.onclick = function () { friendAction('request', u.pid); closeViewProfileModal(); }; }
    document.getElementById('view-profile-backdrop').classList.add('open'); document.getElementById('view-profile-drawer').classList.add('open');
  }
  function closeViewProfileModal() { document.getElementById('view-profile-backdrop').classList.remove('open'); document.getElementById('view-profile-drawer').classList.remove('open'); }

  function openSettingsModal(pane) {
    if (!myVerified) return openAuthModal(true);
    closeMobileDrawers(); closeViewProfileModal(); setMobActiveTab('mob-tab-profile');
    document.getElementById('prof-nick-inp').value = myNick;
    document.getElementById('prof-presence-sel').value = myProfile.presence || 'online';
    document.getElementById('prof-status-inp').value = myProfile.customStatus || '';
    document.getElementById('prof-bio-inp').value = myProfile.bio || '';
    document.getElementById('prof-interests-inp').value = cleanInterestsForDisplay(myProfile.interests).join(', ');
    updateProfilePreview(true); updateFxButtonsUI(); renderKeybindsUI(); applyAppearanceFromStorage();
    refreshMediaDevices(); switchSettingsPane(pane || 'profile');
    document.getElementById('settings-modal').classList.add('open');
  }
  function closeSettingsModal() { recordingAction = null; stopMicTest(); document.getElementById('settings-modal').classList.remove('open'); setMobActiveTab('mob-tab-chat'); }
  function switchSettingsPane(pId) {
    recordingAction = null; renderKeybindsUI();
    document.querySelectorAll('#settings-modal .settings-nav-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-pane') === pId); });
    document.querySelectorAll('#settings-modal .settings-pane').forEach(function (p) { p.classList.toggle('active', p.id === 'pane-' + pId); });
    if (pId === 'voice') refreshMediaDevices();
    else stopMicTest();
  }

  function saveSafetySettings() {
    appSettings.filterSexual = document.getElementById('chk-filter-sexual').checked;
    appSettings.filterGore = document.getElementById('chk-filter-gore').checked;
    appSettings.filterOutgoing = document.getElementById('chk-filter-outgoing').checked;
    appSettings.filterAction = document.getElementById('sel-filter-action').value || 'block';
    appSettings.customBlockedWords = document.getElementById('inp-custom-blocklist').value.trim();
    try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {}
    rerenderChatMessages(); renderUsers(lastMembers); applyNickUI();
  }
  function selectBannerColor(c) { myProfile.bannerColor = c; updateProfilePreview(false); }
  function selectAvatarColor(c) { myProfile.avatarColor = c; updateProfilePreview(false); }

  function updateProfilePreview(skipSync) {
    const n = document.getElementById('prof-nick-inp').value.trim().slice(0, 24) || myNick, pr = document.getElementById('prof-presence-sel').value || 'online';
    const st = document.getElementById('prof-status-inp').value.trim().slice(0, 60), bio = document.getElementById('prof-bio-inp').value.trim().slice(0, 220);
    const cleanTags = cleanInterestsForDisplay(document.getElementById('prof-interests-inp').value.trim().slice(0, 130));
    const curSet = myProfile.fxSet || detectFxSetFromInterests(myProfile.interests), fxMeta = FX_SETS_META[curSet];
    if (fxMeta) cleanTags.push(fxMeta.code);
    const finalIntr = cleanTags.join(', ');

    document.getElementById('preview-surface').className = 'profile-surface' + (fxMeta ? ' ' + fxMeta.surfaceClass : '');
    const prevBg = document.getElementById('preview-custom-bg'); if (prevBg) prevBg.style.backgroundImage = myProfile.bannerImg ? 'url(\'' + myProfile.bannerImg + '\')' : '';
    document.getElementById('preview-hero-stage').innerHTML = buildHeroHexMedallionHTML(n.slice(0, 2).toUpperCase(), myProfile.avatarColor || '#3b82f6', curSet, pr, myProfile.avatarImg);
    document.getElementById('preview-nick').textContent = n;
    document.getElementById('preview-badge-slot').innerHTML = getBadgeHTML(curSet);
    document.getElementById('preview-status').textContent = st || 'В сети';
    document.getElementById('preview-bio').textContent = bio || 'О себе...';
    const fxLbl = document.getElementById('preview-fx-label'); if (fxLbl) fxLbl.textContent = fxMeta ? fxMeta.title : 'Стандартный контур';
    const tb = document.getElementById('preview-tags'); tb.innerHTML = '';
    const dTags = cleanInterestsForDisplay(finalIntr);
    if (!dTags.length) tb.innerHTML = '<span style="font-size:11px;color:var(--text-muted);">Интересы не указаны</span>';
    else dTags.forEach(function (tg) { tb.appendChild(el('span', 'dp-tag', tg)); });

    if (!skipSync && myVerified) {
      myNick = n; myProfile.presence = pr; myProfile.customStatus = st; myProfile.bio = bio; myProfile.interests = finalIntr;
      try { localStorage.setItem('cyber_nick', myNick); localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (e) {}
      setPersistCookie('cyber_nick', myNick); saveLocalVault(); applyNickUI();
      if (profileSyncTimer) clearTimeout(profileSyncTimer);
      profileSyncTimer = setTimeout(function () { syncProfileToServer(); }, 350);
    }
  }

  function syncProfileToServer() {
    if (!myVerified) return Promise.resolve();
    return fetch('/api/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, nick: myNick, presence: myProfile.presence, customStatus: myProfile.customStatus, bio: myProfile.bio, interests: myProfile.interests, bannerColor: myProfile.bannerColor, avatarColor: myProfile.avatarColor, avatarImg: myProfile.avatarImg || '', bannerImg: myProfile.bannerImg || '' }) }).catch(function () {});
  }
  async function saveProfileSettings() { updateProfilePreview(false); await syncProfileToServer(); closeSettingsModal(); }

  async function generateDeviceLinkCode() {
    try { const res = await fetch('/api/device-link-init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid }) }); const d = await res.json(); if (d.error) return alert(d.error); document.getElementById('device-link-code-box').textContent = d.code; } catch (e) {}
  }
  async function loginWithDeviceCode() {
    const code = document.getElementById('device-link-inp').value.trim(); if (!code) return alert('Введите 4-значный код!');
    const res = await fetch('/api/device-link-verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, room: currentRoom, code: code }) });
    const d = await res.json(); if (d.error) return alert(d.error); completeClientAuth(d);
  }
  async function saveAccountPassword() {
    const pw = document.getElementById('acc-new-pass-inp').value; if (!pw || pw.length < 4) return alert('Пароль должен быть не менее 4 символов!');
    const res = await fetch('/api/set-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, password: pw }) });
    const d = await res.json(); if (d.error) return alert(d.error); document.getElementById('acc-new-pass-inp').value = ''; alert('Пароль сохранён!');
  }

  async function refreshMediaDevices() {
    const mSel = document.getElementById('set-mic-select'), sSel = document.getElementById('set-spk-select'), cSel = document.getElementById('set-cam-select');
    if (!mSel || !sSel || !cSel) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      mSel.innerHTML = '<option value="">Системный микрофон по умолчанию</option>';
      sSel.innerHTML = '<option value="">Системный динамик по умолчанию</option>';
      cSel.innerHTML = '<option value="">Системная камера по умолчанию</option>';
      return;
    }
    try {
      let devs = await navigator.mediaDevices.enumerateDevices();
      if (!devs.some(function (d) { return d.label; })) {
        try { const tmp = await navigator.mediaDevices.getUserMedia({ audio: true }); tmp.getTracks().forEach(function (t) { t.stop(); }); devs = await navigator.mediaDevices.enumerateDevices(); } catch (e) {}
      }
      mSel.innerHTML = '<option value="">По умолчанию (системный)</option>';
      sSel.innerHTML = '<option value="">По умолчанию (системный)</option>';
      cSel.innerHTML = '<option value="">По умолчанию (системная)</option>';
      let mi = 1, si = 1, ci = 1;
      devs.forEach(function (d) {
        if (d.kind === 'audioinput') { const o = el('option', '', d.label || ('Микрофон #' + (mi++))); o.value = d.deviceId; if (appSettings.micDeviceId === d.deviceId) o.selected = true; mSel.appendChild(o); }
        else if (d.kind === 'audiooutput') { const o = el('option', '', d.label || ('Аудиовыход #' + (si++))); o.value = d.deviceId; if (appSettings.spkDeviceId === d.deviceId) o.selected = true; sSel.appendChild(o); }
        else if (d.kind === 'videoinput') { const o = el('option', '', d.label || ('Камера #' + (ci++))); o.value = d.deviceId; if (appSettings.camDeviceId === d.deviceId) o.selected = true; cSel.appendChild(o); }
      });
    } catch (e) {}
  }

  async function onMediaDeviceSelectChange() {
    const mSel = document.getElementById('set-mic-select'), sSel = document.getElementById('set-spk-select'), cSel = document.getElementById('set-cam-select');
    if (mSel) appSettings.micDeviceId = mSel.value; if (sSel) appSettings.spkDeviceId = sSel.value; if (cSel) appSettings.camDeviceId = cSel.value;
    saveAudioVideoSettings();
    if (sSel && sSel.value) document.querySelectorAll('#audio-box audio').forEach(function (a) { if (typeof a.setSinkId === 'function') a.setSinkId(sSel.value).catch(function () {}); });
    if (inVoice && mSel && mSel.value) {
      try {
        const newSt = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: mSel.value } } }), newTrack = newSt.getAudioTracks()[0];
        if (localStream && newTrack) {
          localStream.getAudioTracks().forEach(function (t) { t.stop(); localStream.removeTrack(t); }); localStream.addTrack(newTrack);
          if (isMuted) newTrack.enabled = false;
          attachVoiceActivityDetector('local', localStream, function () { return myNick; });
          Object.values(activeAudioCalls).forEach(function (call) {
            if (call && call.peerConnection) { const sender = call.peerConnection.getSenders().find(function (s) { return s.track && s.track.kind === 'audio'; }); if (sender) sender.replaceTrack(newTrack); }
          });
        }
      } catch (e) {}
    }
  }

  function onAudioSlidersChange() {
    const mv = Number(document.getElementById('set-mic-vol').value || 100), ov = Number(document.getElementById('set-out-vol').value || 100);
    document.getElementById('lbl-mic-vol').textContent = mv + '%'; document.getElementById('lbl-out-vol').textContent = ov + '%';
    appSettings.micVolume = mv; appSettings.outVolume = ov; if (micGainNode) micGainNode.gain.value = mv / 100;
    applyOutputVolumeToAll(); saveAudioVideoSettings();
  }
  function applyOutputVolumeToAll() {
    document.querySelectorAll('#audio-box audio').forEach(function (a) {
      const peerId = a.id.replace('aud-', ''), member = (lastMembers || []).find(function (u) { return u.peerId === peerId; });
      applyIndividualPeerVolume(peerId, member ? member.pid : null);
    });
  }
  function saveAudioVideoSettings() { try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {} applyOutputVolumeToAll(); updateVoiceControlsUI(); }

  async function toggleMicTest() {
    if (micTestTimer) { stopMicTest(); return; }
    try {
      const mId = document.getElementById('set-mic-select').value;
      micTestStream = await navigator.mediaDevices.getUserMedia({ audio: mId ? { deviceId: { exact: mId } } : true });
      const ctx = new (window.AudioContext || window.webkitAudioContext)(), src = ctx.createMediaStreamSource(micTestStream), an = ctx.createAnalyser();
      an.fftSize = 256; src.connect(an); const d = new Uint8Array(an.frequencyBinCount);
      document.getElementById('btn-mic-test').textContent = '🛑 СТОП';
      micTestTimer = setInterval(function () { an.getByteFrequencyData(d); let s = 0; for (let i = 0; i < d.length; i++) s += d[i]; document.getElementById('mic-test-bar').style.width = Math.min(100, Math.round((s / d.length / 90) * 100)) + '%'; }, 60);
    } catch (e) {}
  }
  function stopMicTest() {
    if (micTestTimer) { clearInterval(micTestTimer); micTestTimer = null; }
    if (micTestStream) { micTestStream.getTracks().forEach(function (t) { t.stop(); }); micTestStream = null; }
    const b = document.getElementById('btn-mic-test'); if (b) b.textContent = '🎙️ ПРОВЕРИТЬ';
    const bar = document.getElementById('mic-test-bar'); if (bar) bar.style.width = '0%';
  }

  function selectAppTheme(th) { appSettings.theme = th || 'cyber-cyan'; try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {} applyAppearanceFromStorage(); }
  function selectAppIcon(ico) { appSettings.appIcon = ico || '⚡'; try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {} applyAppearanceFromStorage(); }
  function toggleStreamerMode(val) { appSettings.streamerMode = !!val; try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {} applyAppearanceFromStorage(); }

  function applyAppearanceSettings() {
    appSettings.compactChat = document.getElementById('chk-compact').checked;
    appSettings.showTime = document.getElementById('chk-show-time').checked;
    appSettings.showMedia = document.getElementById('chk-show-media').checked;
    appSettings.showSearch = document.getElementById('chk-show-search').checked;
    appSettings.fontSize = document.getElementById('sel-font-size').value || '14px';
    appSettings.msgGap = document.getElementById('sel-msg-gap').value || '8px';
    try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {}
    applyAppearanceFromStorage();
  }

  function applyAppearanceFromStorage() {
    const th = appSettings.theme || 'cyber-cyan';
    document.documentElement.setAttribute('data-theme', th);
    document.querySelectorAll('#theme-picker-grid .theme-card').forEach(function (c) { c.classList.toggle('active', c.getAttribute('data-th') === th); });

    const ico = appSettings.appIcon || '⚡', logoSpan = document.querySelector('.tt-logo span:first-child');
    if (logoSpan) logoSpan.textContent = ico;
    document.querySelectorAll('#icon-picker-grid .app-icon-opt').forEach(function (c) { c.classList.toggle('active', c.getAttribute('data-ico') === ico); });
    const fav = document.querySelector('link[rel="icon"]');
    if (fav) fav.href = 'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>' + encodeURIComponent(ico) + '</text></svg>';

    document.body.classList.toggle('compact-chat', !!appSettings.compactChat);
    document.body.classList.toggle('hide-timestamps', appSettings.showTime === false);
    document.body.classList.toggle('hide-inline-media', appSettings.showMedia === false);
    document.body.classList.toggle('hide-search-bar', appSettings.showSearch === false);
    document.body.classList.toggle('streamer-mode', !!appSettings.streamerMode);
    document.documentElement.style.setProperty('--chat-font-size', appSettings.fontSize || '14px');
    document.documentElement.style.setProperty('--msg-gap', appSettings.msgGap || '8px');

    const mapChk = { 'chk-compact': !!appSettings.compactChat, 'chk-show-time': appSettings.showTime !== false, 'chk-show-media': appSettings.showMedia !== false, 'chk-show-search': appSettings.showSearch !== false, 'chk-streamer-mode': !!appSettings.streamerMode };
    Object.keys(mapChk).forEach(function (id) { const e = document.getElementById(id); if (e) e.checked = mapChk[id]; });
    const sf = document.getElementById('sel-font-size'); if (sf) sf.value = appSettings.fontSize || '14px';
    const sg = document.getElementById('sel-msg-gap'); if (sg) sg.value = appSettings.msgGap || '8px';
  }

  function saveNotificationSettings() {
    appSettings.soundMsg = document.getElementById('chk-snd-msg').checked; appSettings.soundVoice = document.getElementById('chk-snd-voice').checked;
    try { localStorage.setItem('cyber_settings', JSON.stringify(appSettings)); } catch (e) {}
  }
  function logoutAccount() {
    if (!confirm('Выйти из аккаунта на этом устройстве?')) return;
    try { localStorage.removeItem('cyber_verified'); localStorage.removeItem('cyber_uid'); localStorage.removeItem('cyber_nick'); } catch (e) {}
    setPersistCookie('cyber_verified', ''); setPersistCookie('cyber_uid', ''); setPersistCookie('cyber_nick', '');
    myVerified = false; closeSettingsModal(); openAuthModal(true);
  }

  function sendChatMessage(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!myVerified) { openAuthModal(true); return; }
    const inp = document.getElementById('chat-input'), text = inp.value.trim(); if (!text) return;
    if (appSettings.filterOutgoing !== false && checkContentViolation(text).length) { alert('🛡️ Заблокировано фильтром безопасности.'); return; }
    if (activeDmPartner) {
      fetch('/api/dm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: activeDmPartner.pid, text: text }) }).catch(function () {});
      inp.value = ''; return;
    }
    fetch('/api/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, channel: currentChannel, author: myNick, text: text }) }).catch(function () {});
    inp.value = '';
  }

  function setChannel(ch) {
    activeDmPartner = null; isFriendsHubMode = false; document.body.classList.remove('friends-hub-active');
    const subLbl = document.getElementById('srv-sub-label'); if (subLbl) subLbl.textContent = 'ОТКРЫТЫЙ УЗЕЛ';
    const hubPill = document.getElementById('friends-hub-pill'); if (hubPill) hubPill.classList.remove('active');
    currentChannel = ch; unreadByChannel[ch] = 0;
    updateBrowserUrl(); renderServersRail(); applyChannelUI(ch); renderServerChannels();
    cachedMessages = roomMessagesCache[ch] || []; rerenderChatMessages(); closeMobileDrawers(); updateMediaStageVisibility();
  }

  function jumpToActiveVoiceChannel() { closeMobileDrawers(); setMobActiveTab('mob-tab-voice'); selectVoiceChannel(currentVoiceChannel || 'Ночной эфир'); }

  async function selectVoiceChannel(vch) {
    if (!myVerified) { openAuthModal(true); return; }
    inDirectCall = false; directCallPartner = null; currentVoiceChannel = vch; activeVoiceRoom = currentRoom;
    updateVoicePanelUI(); renderServerChannels(); closeMobileDrawers();
    const vChat = 'голос-' + String(vch || 'эфир').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 20);
    if (!currentServerMeta.textChannels.includes(vChat)) {
      try { await fetch('/api/channel/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, type: 'text', name: vChat }) }); } catch (e) {}
      if (!currentServerMeta.textChannels.includes(vChat)) currentServerMeta.textChannels.push(vChat);
    }
    setChannel(vChat);
    if (!inVoice) await ensureVoiceConnected();
    else {
      const d = await postVoiceState({ inVoice: true, inScreen: inScreen, inCam: inWebcam, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
      if (d && Array.isArray(d.peers)) connectToExistingVoicePeers(d.peers);
    }
    updateMediaStageVisibility();
  }

  async function startDirectCallToUser(u) {
    if (!myVerified) return openAuthModal(true); if (!u || !u.pid || isMeUser(u)) return;
    closeViewProfileModal(); inDirectCall = true; directCallPartner = u;
    const dmVoiceKey = '__dm__' + [myPid || myNick, u.pid].sort().join('_');
    currentVoiceChannel = dmVoiceKey; activeVoiceRoom = DEFAULT_ROOM;
    openDirectChatWithUser(u); await ensureVoiceConnected(); updateVoicePanelUI(); renderServerChannels(); updateMediaStageVisibility();
    await fetch('/api/direct-call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: u.pid, action: 'ring', peerId: myPeerId, callRoom: DEFAULT_ROOM, callChannel: dmVoiceKey }) }).catch(function () {});
  }

  async function acceptDirectCall() {
    if (!incomingCallData) return;
    const d = incomingCallData; stopIncomingRingtone(); document.getElementById('incoming-call-toast').classList.remove('show');
    const callerObj = (lastMembers || []).find(function (u) { return u.pid === d.fromPid; }) || { pid: d.fromPid, nick: d.fromNick, avatarColor: d.fromColor, avatarImg: d.fromAva, online: true };
    inDirectCall = true; directCallPartner = callerObj;
    currentVoiceChannel = d.callChannel || ('__dm__' + [myPid || myNick, d.fromPid].sort().join('_')); activeVoiceRoom = DEFAULT_ROOM;
    openDirectChatWithUser(callerObj); await ensureVoiceConnected(); updateVoicePanelUI(); renderServerChannels(); updateMediaStageVisibility();
    if (d.peerId) connectToExistingVoicePeers([d.peerId]);
    fetch('/api/direct-call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: d.fromPid, action: 'accept', peerId: myPeerId, callRoom: DEFAULT_ROOM, callChannel: currentVoiceChannel }) }).catch(function () {});
    incomingCallData = null;
  }

  function declineDirectCall() {
    if (incomingCallData) fetch('/api/direct-call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, targetPid: incomingCallData.fromPid, action: 'decline' }) }).catch(function () {});
    stopIncomingRingtone(); document.getElementById('incoming-call-toast').classList.remove('show'); incomingCallData = null;
  }
  function stopIncomingRingtone() { if (ringtoneTimer) { clearInterval(ringtoneTimer); ringtoneTimer = null; } }

  function openCreateServerModal() { if (!myVerified) return openAuthModal(true); closeMobileDrawers(); document.getElementById('create-server-modal').classList.add('open'); }
  function closeCreateServerModal() { document.getElementById('create-server-modal').classList.remove('open'); }
  async function submitCreateServer() {
    const name = document.getElementById('new-srv-name').value.trim(), desc = document.getElementById('new-srv-desc').value.trim(); if (!name) return alert('Введите название!');
    const res = await fetch('/api/server/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, nick: myNick, name: name, desc: desc }) });
    const d = await res.json(); if (d.error) return alert(d.error); closeCreateServerModal(); await switchServer(d.serverId);
  }

  function openCreateChannelModal(type) {
    if (!myVerified) return openAuthModal(true); closeMobileDrawers(); pendingChannelType = type === 'voice' ? 'voice' : 'text';
    document.getElementById('create-ch-title').textContent = pendingChannelType === 'voice' ? '🔊 СОЗДАТЬ ГОЛОСОВОЙ КАНАЛ' : '◈ СОЗДАТЬ ТЕКСТОВЫЙ КАНАЛ';
    document.getElementById('new-ch-name').value = ''; document.getElementById('create-channel-modal').classList.add('open');
  }
  function closeCreateChannelModal() { document.getElementById('create-channel-modal').classList.remove('open'); }
  async function submitCreateChannel() {
    const name = document.getElementById('new-ch-name').value.trim(); if (!name) return alert('Введите название!');
    const res = await fetch('/api/channel/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: myUid, room: currentRoom, type: pendingChannelType, name: name }) });
    const d = await res.json(); if (d.error) return alert(d.error); closeCreateChannelModal();
    if (pendingChannelType === 'text' && d.channel) { roomMessagesCache[d.channel] = []; if (!currentServerMeta.textChannels.includes(d.channel)) currentServerMeta.textChannels.push(d.channel); setChannel(d.channel); }
    else if (pendingChannelType === 'voice' && d.channel) { if (!currentServerMeta.voiceChannels.includes(d.channel)) currentServerMeta.voiceChannels.push(d.channel); currentVoiceChannel = d.channel; renderServerChannels(); }
  }

  function openInviteModal() {
    closeMobileDrawers(); document.getElementById('invite-modal').classList.add('open');
    const u = window.location.origin + '/?room=' + encodeURIComponent(currentRoom) + '&channel=' + encodeURIComponent(currentChannel);
    document.getElementById('public-invite-url').textContent = u; document.getElementById('public-invite-url').href = u;
  }
  function closeInviteModal() { document.getElementById('invite-modal').classList.remove('open'); }
  async function copyInviteLink() { const u = document.getElementById('public-invite-url').textContent; try { await navigator.clipboard.writeText(u); alert('Ссылка скопирована!'); } catch (e) { prompt('Скопируйте ссылку:', u); } }

  async function initTelegramSession() { try { const res = await fetch('/api/tg-init'); const d = await res.json(); tgSessionToken = d.token || ''; tgBotUsername = d.botUsername || ''; } catch (e) {} }
  function startTgPolling() {
    if (tgPollTimer) clearInterval(tgPollTimer);
    tgPollTimer = setInterval(async function () {
      if (!tgSessionToken || myVerified) return;
      try {
        const res = await fetch('/api/tg-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, token: tgSessionToken, nick: document.getElementById('nick-inp').value.trim() }) });
        const d = await res.json(); if (d && d.ok && d.verified) { clearInterval(tgPollTimer); tgPollTimer = null; completeClientAuth(d); }
      } catch (e) {}
    }, 2000);
  }
  function openTelegramBot() { if (!tgBotUsername) { switchAuthTab('pass'); return; } window.open('https://t.me/' + encodeURIComponent(tgBotUsername) + '?start=auth_' + encodeURIComponent(tgSessionToken), '_blank'); startTgPolling(); }
  async function verifyTelegramCode() {
    const code = document.getElementById('tg-code-inp').value.trim(); if (!code) return alert('Введите код!');
    const res = await fetch('/api/tg-verify-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, code: code, nick: document.getElementById('nick-inp').value.trim() }) });
    const d = await res.json(); if (d.error) return alert(d.error); completeClientAuth(d);
  }

  function completeClientAuth(d) {
    if (d.uid) myUid = d.uid; if (d.pid) myPid = d.pid; if (d.nick) myNick = d.nick;
    if (d.profile) { Object.assign(myProfile, d.profile); const det = detectFxSetFromInterests(myProfile.interests); if (det) myProfile.fxSet = det; }
    myVerified = true; authLocked = false;
    try { localStorage.setItem('cyber_uid', myUid); localStorage.setItem('cyber_nick', myNick); localStorage.setItem('cyber_verified', '1'); localStorage.setItem('cyber_profile', JSON.stringify(myProfile)); } catch (e) {}
    setPersistCookie('cyber_uid', myUid); setPersistCookie('cyber_nick', myNick); setPersistCookie('cyber_verified', '1');
    applyNickUI(); closeAuthModal(); connectEventStream();
  }

  function openAuthModal(lock) {
    authLocked = !!lock || !myVerified; document.getElementById('auth-close-btn').style.display = authLocked ? 'none' : 'block';
    if (myVerified && myNick && myNick !== 'Гость') document.getElementById('nick-inp').value = myNick;
    document.getElementById('auth-modal').classList.add('open'); initTelegramSession().then(function () { startTgPolling(); });
  }
  function closeAuthModal() { if (authLocked && !myVerified) return; if (tgPollTimer) { clearInterval(tgPollTimer); tgPollTimer = null; } document.getElementById('auth-modal').classList.remove('open'); }

  async function loginWithPassword() {
    const nick = document.getElementById('nick-inp').value.trim(), pass = document.getElementById('pass-inp').value;
    if (!nick) return alert('Введите ваш позывной!'); if (!pass || pass.length < 4) return alert('Введите пароль (минимум 4 символа)!');
    const res = await fetch('/api/auth-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myVerified ? myUid : '', room: currentRoom, nick: nick, password: pass }) });
    const d = await res.json(); if (d.error) return alert(d.error); completeClientAuth(d);
  }

  function postVoiceState(st) { return fetch('/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ id: clientId, voiceRoom: activeVoiceRoom || currentRoom }, st)) }).then(function (r) { return r.json(); }).catch(function () { return {}; }); }
  function resolveNickByPeerId(pid) { const f = (lastMembers || []).find(function (u) { return u.peerId === pid; }); return f ? f.nick : 'Собеседник'; }

  function bindAudioCallEvents(pid, call, fallbackNick) {
    activeAudioCalls[pid] = call;
    call.on('stream', function (st) { playStream(pid, st); attachVoiceActivityDetector('peer-' + pid, st, function () { return (call.metadata && call.metadata.nick) || resolveNickByPeerId(pid) || fallbackNick; }); });
    const cleanUp = function () { removeAudio(pid); stopVoiceActivityDetector('peer-' + pid); removeMediaTile('cam-' + pid); removeMediaTile('screen-' + pid); delete activeAudioCalls[pid]; };
    call.on('close', cleanUp); call.on('error', cleanUp);
  }

  function connectToExistingVoicePeers(peerIds) {
    if (!peer || !localStream) return;
    (peerIds || []).forEach(function (pid) {
      if (!pid || pid === myPeerId) return;
      if (!activeAudioCalls[pid]) { const call = peer.call(pid, localStream, { metadata: { kind: 'audio', nick: myNick } }); if (call) bindAudioCallEvents(pid, call, 'Собеседник'); }
      if (inWebcam && webcamStream) callPeerWithWebcam(pid);
      if (inScreen && screenStream) callPeerWithScreen(pid);
    });
  }

  function createSilentAudioTrack() {
    try { const ctx = audioCtx || (audioCtx = new (window.AudioContext || window.webkitAudioContext)()), dst = ctx.createMediaStreamDestination(), track = dst.stream.getAudioTracks()[0]; if (track) track.enabled = false; return track; } catch (e) { return null; }
  }

  async function ensureVoiceConnected() {
    if (!myVerified) { openAuthModal(true); return false; }
    if (inVoice && peer && myPeerId) return true;
    try {
      const micId = appSettings.micDeviceId || '';
      rawMicStream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: micId ? { exact: micId } : undefined, echoCancellation: appSettings.echoCancellation !== false, noiseSuppression: appSettings.noiseSuppression !== false, autoGainControl: appSettings.autoGainControl !== false } });
      localStream = rawMicStream; isMuted = false;
      if (appSettings.voiceMode === 'ptt') {
        isMuted = true;
        localStream.getAudioTracks().forEach(function (t) { t.enabled = false; });
      }
    } catch (e) { localStream = (new (window.AudioContext || window.webkitAudioContext)()).createMediaStreamDestination().stream; isMuted = true; }
    inVoice = true; activeVoiceRoom = activeVoiceRoom || currentRoom;
    if (appSettings.soundVoice) playUiBeep(720, 0.08);
    attachVoiceActivityDetector('local', localStream, function () { return myNick; });

    const cBtn = document.getElementById('connect-voice-btn'); if (cBtn) { cBtn.textContent = 'ВЫЙТИ'; cBtn.className = 'svd-hangup-btn'; }
    const stEl = document.getElementById('svd-state-text'); if (stEl) { stEl.textContent = '🟢 ГОЛОС ПОДКЛЮЧЕН'; stEl.classList.remove('idle'); }
    startBackgroundCallPersistence(); renderServerChannels();

    return new Promise(function (resolve) {
      peer = new Peer({
        config: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
            { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
            { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' }
          ]
        }
      });
      peer.on('open', function (id) {
        myPeerId = id;
        postVoiceState({ inVoice: true, inScreen: inScreen, inCam: inWebcam, peerId: id, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom }).then(function (d) {
          if (d && Array.isArray(d.peers)) connectToExistingVoicePeers(d.peers);
          resolve(true);
        });
      });
      peer.on('call', function (call) {
        const kind = (call.metadata && call.metadata.kind) || 'audio', n = (call.metadata && call.metadata.nick) || resolveNickByPeerId(call.peer);
        if (kind === 'screen' || kind === 'cam') {
          call.answer();
          call.on('stream', function (st) { renderMediaTile(kind + '-' + call.peer, st, n + (kind === 'cam' ? ' (Камера)' : ' (Экран)'), false, kind); });
          call.on('close', function () { removeMediaTile(kind + '-' + call.peer); });
          call.on('error', function () { removeMediaTile(kind + '-' + call.peer); });
        } else { call.answer(localStream || undefined); bindAudioCallEvents(call.peer, call, n); }
      });
      peer.on('disconnected', function () {
        if (inVoice && peer && !peer.destroyed) {
          setTimeout(function () { if (inVoice && peer && !peer.destroyed) peer.reconnect(); }, 1500);
        }
      });
      peer.on('error', function () { resolve(false); });
    });
  }

  async function toggleVoiceCall() {
    if (inVoice) {
      inDirectCall = false; directCallPartner = null; pttActive = false;
      if (inScreen) stopScreenShare(true); if (inWebcam) stopWebcam(true);
      await postVoiceState({ inVoice: false, inScreen: false, inCam: false, peerId: myPeerId, voiceRoom: activeVoiceRoom });
      if (rawMicStream) rawMicStream.getTracks().forEach(function (t) { t.stop(); });
      if (peer) peer.destroy();
      rawMicStream = null; localStream = null; peer = null; myPeerId = null; inVoice = false; isMuted = false; isDeafened = false; activeVoiceRoom = null; activeAudioCalls = {};
      const cBtn = document.getElementById('connect-voice-btn'); if (cBtn) { cBtn.textContent = 'ВОЙТИ'; cBtn.className = 'svd-connect-btn'; }
      document.getElementById('audio-box').innerHTML = ''; document.getElementById('screen-grid').innerHTML = '';
      updateMediaStageVisibility(); stopBackgroundCallPersistence(); renderServerChannels(); return;
    }
    activeVoiceRoom = currentRoom; await ensureVoiceConnected();
  }

  function callPeerWithWebcam(pid) {
    if (!peer || !webcamStream || !pid || pid === myPeerId) return;
    try { if (camCalls[pid]) { try { camCalls[pid].close(); } catch (e) {} } const tracks = webcamStream.getVideoTracks().slice(), dummy = createSilentAudioTrack(); if (dummy) tracks.push(dummy); camCalls[pid] = peer.call(pid, new MediaStream(tracks), { metadata: { kind: 'cam', nick: myNick } }); } catch (e) {}
  }

  async function toggleWebcam() {
    if (!myVerified) return openAuthModal(true); if (inWebcam) { stopWebcam(false); return; }
    try { const camId = appSettings.camDeviceId || ''; webcamStream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: camId ? { exact: camId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }); } catch (e) { alert('Разрешите доступ к камере!'); return; }
    if (!(await ensureVoiceConnected())) { webcamStream.getTracks().forEach(function (t) { t.stop(); }); return; }
    inWebcam = true; document.getElementById('cam-btn').textContent = '🛑 Камера'; document.getElementById('cam-btn').classList.add('active-cam');
    webcamStream.getVideoTracks()[0].onended = function () { stopWebcam(false); };
    renderMediaTile('cam-local', webcamStream, myNick + ' (Камера)', true, 'cam');
    const d = await postVoiceState({ inVoice: true, inScreen: inScreen, inCam: true, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
    if (d && d.peers) d.peers.forEach(callPeerWithWebcam);
    updateVoiceControlsUI();
  }

  function stopWebcam(silent) {
    Object.values(camCalls).forEach(function (c) { try { c.close(); } catch (e) {} }); camCalls = {};
    if (webcamStream) { webcamStream.getTracks().forEach(function (t) { t.stop(); }); webcamStream = null; }
    inWebcam = false; document.getElementById('cam-btn').textContent = '📷 Камера'; document.getElementById('cam-btn').classList.remove('active-cam');
    removeMediaTile('cam-local'); if (!silent && inVoice) postVoiceState({ inVoice: true, inScreen: inScreen, inCam: false, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
    updateVoiceControlsUI();
  }

  function callPeerWithScreen(pid) {
    if (!peer || !screenStream || !pid || pid === myPeerId) return;
    try { if (screenCalls[pid]) { try { screenCalls[pid].close(); } catch (e) {} } const tracks = screenStream.getTracks().slice(); if (!tracks.some(function (t) { return t.kind === 'audio'; })) { const dummy = createSilentAudioTrack(); if (dummy) tracks.push(dummy); } screenCalls[pid] = peer.call(pid, new MediaStream(tracks), { metadata: { kind: 'screen', nick: myNick } }); } catch (e) {}
  }

  async function toggleScreenShare() {
    if (!myVerified) return openAuthModal(true); if (inScreen) { stopScreenShare(false); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return alert('Демонстрация экрана доступна на ПК.');
    try { screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }); } catch (e) { return; }
    if (!(await ensureVoiceConnected())) { screenStream.getTracks().forEach(function (t) { t.stop(); }); return; }
    inScreen = true; document.getElementById('screen-btn').textContent = '🛑 Стоп'; document.getElementById('screen-btn').classList.add('active-screen');
    screenStream.getVideoTracks()[0].onended = function () { stopScreenShare(false); };
    renderMediaTile('screen-local', screenStream, myNick + ' (Экран)', true, 'screen');
    const d = await postVoiceState({ inVoice: true, inScreen: true, inCam: inWebcam, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
    if (d && d.peers) d.peers.forEach(callPeerWithScreen);
    updateVoiceControlsUI();
  }

  function stopScreenShare(silent) {
    Object.values(screenCalls).forEach(function (c) { try { c.close(); } catch (e) {} }); screenCalls = {};
    if (screenStream) { screenStream.getTracks().forEach(function (t) { t.stop(); }); screenStream = null; }
    inScreen = false; document.getElementById('screen-btn').textContent = '🖥️ Экран'; document.getElementById('screen-btn').classList.remove('active-screen');
    removeMediaTile('screen-local'); if (!silent && inVoice) postVoiceState({ inVoice: true, inScreen: false, inCam: inWebcam, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom });
    updateVoiceControlsUI();
  }

  function toggleStageCollapse() {
    const dock = document.getElementById('media-stage-dock'), btn = document.getElementById('btn-stage-collapse'); if (!dock) return;
    const isCol = dock.classList.toggle('collapsed'); if (btn) btn.textContent = isCol ? '▼ Развернуть' : '▲ Свернуть';
  }

  (function initStageResizerAndSwipes() {
    const handle = document.getElementById('stage-resize-bar'), dock = document.getElementById('media-stage-dock');
    if (handle && dock) {
      let startY = 0, startH = 250, dragging = false;
      const onStart = function (y) { dragging = true; startY = y; dock.classList.remove('collapsed'); startH = dock.getBoundingClientRect().height; };
      const onMove = function (y) { if (!dragging) return; dock.style.setProperty('--stage-height', Math.round(Math.max(85, Math.min(window.innerHeight * 0.72, startH + (y - startY)))) + 'px'); };
      const onEnd = function () { dragging = false; };
      handle.addEventListener('mousedown', function (e) { e.preventDefault(); onStart(e.clientY); });
      window.addEventListener('mousemove', function (e) { onMove(e.clientY); });
      window.addEventListener('mouseup', onEnd);
      handle.addEventListener('touchstart', function (e) { if (e.touches[0]) onStart(e.touches[0].clientY); }, { passive: true });
      window.addEventListener('touchmove', function (e) { if (dragging && e.touches[0]) onMove(e.touches[0].clientY); }, { passive: true });
      window.addEventListener('touchend', onEnd);
    }

    let tx = 0, ty = 0;
    document.addEventListener('touchstart', function (e) { if (e.touches && e.touches.length === 1) { tx = e.touches[0].clientX; ty = e.touches[0].clientY; } }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (window.innerWidth > 900 || !e.changedTouches || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      const lOpen = document.body.classList.contains('mob-left-open'), rOpen = document.body.classList.contains('mob-right-open'), pOpen = document.getElementById('view-profile-drawer').classList.contains('open');
      if (dx < -60) { if (lOpen) closeMobileDrawers(); else if (!rOpen && !pOpen && tx > window.innerWidth * 0.65) toggleMobileRight(); }
      else if (dx > 60) { if (pOpen) closeViewProfileModal(); else if (rOpen) closeMobileDrawers(); else if (!lOpen && tx < window.innerWidth * 0.35) toggleMobileLeft(); }
    }, { passive: true });
  })();

  function setStageLayout(mode) {
    stageLayoutMode = mode === 'spotlight' ? 'spotlight' : 'grid';
    const grid = document.getElementById('screen-grid'); if (!grid) return;
    grid.classList.toggle('spotlight-mode', stageLayoutMode === 'spotlight');
    document.getElementById('btn-stage-grid').classList.toggle('active', stageLayoutMode === 'grid');
    document.getElementById('btn-stage-spot').classList.toggle('active', stageLayoutMode === 'spotlight');
    if (stageLayoutMode === 'spotlight' && !grid.querySelector('.featured-tile') && grid.firstElementChild) grid.firstElementChild.classList.add('featured-tile');
  }

  function updateMediaStageVisibility() {
    const grid = document.getElementById('screen-grid'), dock = document.getElementById('media-stage-dock');
    updateReturnCallBtn();
    if (!grid || !dock) return;
    if (!grid.children.length) { dock.classList.remove('show'); return; }
    let shouldShow = false;
    if (inDirectCall && directCallPartner) shouldShow = !!(isFriendsHubMode && activeDmPartner && activeDmPartner.pid === directCallPartner.pid);
    else if (inVoice) shouldShow = !isFriendsHubMode && !activeDmPartner && (activeVoiceRoom === currentRoom);
    dock.classList.toggle('show', shouldShow);
  }

  function toggleMediaNsfwShield(card, btn) { if (!card) return; const m = card.classList.toggle('nsfw-masked'); if (btn) btn.textContent = m ? '👁️ Показать' : '🛡️ 18+'; }

  function renderMediaTile(id, stream, title, isLocal, kind) {
    const grid = document.getElementById('screen-grid'); let card = document.getElementById('media-tile-' + id);
    const icon = kind === 'cam' ? '📷 ' : '🖥️ ';
    if (!card) {
      card = el('div', 'screen-card'); card.id = 'media-tile-' + id;
      card.onclick = function (ev) { if (ev.target.tagName === 'BUTTON') return; grid.querySelectorAll('.screen-card').forEach(function (c) { c.classList.remove('featured-tile'); }); card.classList.add('featured-tile'); setStageLayout('spotlight'); };
      const head = el('div', 'screen-card-head'), left = el('div', ''), right = el('div', ''); right.style.cssText = 'display:flex;gap:5px;align-items:center;';
      left.appendChild(el('span', '', icon + title)); left.appendChild(el('span', 'screen-live-pill' + (kind === 'cam' ? ' cam' : ''), kind === 'cam' ? 'КАМЕРА' : 'СТРИМ'));
      const sBtn = el('button', 'btn-fs', '🛡️ 18+'); sBtn.onclick = function (ev) { ev.stopPropagation(); toggleMediaNsfwShield(card, sBtn); }; right.appendChild(sBtn);
      const fsBtn = el('button', 'btn-fs', '⛶');
      fsBtn.onclick = function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        const wrapEl = card.querySelector('.screen-video-wrap'); if (!wrapEl) return;
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl) { if (document.exitFullscreen) document.exitFullscreen().catch(function () {}); else if (document.webkitExitFullscreen) document.webkitExitFullscreen(); }
        else { if (wrapEl.requestFullscreen) wrapEl.requestFullscreen().catch(function () {}); else if (wrapEl.webkitRequestFullscreen) wrapEl.webkitRequestFullscreen(); }
      };
      right.appendChild(fsBtn);
      if (isLocal) { const stBtn = el('button', 'btn-fs', '✕'); stBtn.style.background = '#ff1e56'; stBtn.style.color = '#fff'; stBtn.onclick = function (ev) { ev.stopPropagation(); if (kind === 'cam') stopWebcam(false); else stopScreenShare(false); }; right.appendChild(stBtn); }
      head.appendChild(left); head.appendChild(right);
      const wrap = el('div', 'screen-video-wrap'), vid = document.createElement('video'); vid.autoplay = true; vid.playsInline = true; if (isLocal) vid.muted = true;
      const shield = el('div', 'media-nsfw-shield'); shield.innerHTML = '<div>🔞 Скрыто фильтром 18+</div><span class="btn-cyan" style="padding:4px 10px;font-size:10px;">👁️ Показать</span>';
      shield.onclick = function (ev) { ev.stopPropagation(); toggleMediaNsfwShield(card, sBtn); };
      wrap.appendChild(vid); wrap.appendChild(shield); card.appendChild(head); card.appendChild(wrap); grid.appendChild(card);
    }
    const vEl = card.querySelector('video'); if (vEl && vEl.srcObject !== stream) { vEl.srcObject = stream; vEl.play().catch(function () {}); }
    updateMediaStageVisibility();
  }
  function removeMediaTile(id) { const c = document.getElementById('media-tile-' + id); if (c) c.remove(); updateMediaStageVisibility(); }

  function toggleMute() { if (!localStream) return; isMuted = !isMuted; localStream.getAudioTracks().forEach(function (t) { t.enabled = !isMuted; }); playUiBeep(isMuted ? 380 : 640, 0.05); updateVoiceControlsUI(); }
  function toggleDeafen() { isDeafened = !isDeafened; playUiBeep(isDeafened ? 320 : 680, 0.05); applyOutputVolumeToAll(); updateVoiceControlsUI(); }

  function playStream(id, stream) {
    let a = document.getElementById('aud-' + id);
    if (!a) {
      a = document.createElement('audio');
      a.id = 'aud-' + id;
      a.autoplay = true;
      a.playsInline = true;
      document.getElementById('audio-box').appendChild(a);
    }
    if (a.srcObject !== stream) a.srcObject = stream;
    if (appSettings.spkDeviceId && typeof a.setSinkId === 'function') {
      a.setSinkId(appSettings.spkDeviceId).catch(function () {});
    }
    const member = (lastMembers || []).find(function (u) { return u.peerId === id; });
    applyIndividualPeerVolume(id, member ? member.pid : null);
    a.play().catch(function () {
      const unlock = function () { a.play().catch(function () {}); document.removeEventListener('click', unlock); };
      document.addEventListener('click', unlock);
    });
  }

  function removeAudio(id) {
    const a = document.getElementById('aud-' + id);
    if (a) { a.srcObject = null; a.remove(); }
  }

  document.addEventListener('keydown', function (e) {
    if (recordingAction) {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { recordingAction = null; renderKeybindsUI(); return; }
      const combo = eventToComboString(e);
      if (combo && !['Ctrl', 'Alt', 'Shift'].includes(combo)) {
        userKeybinds[recordingAction] = combo;
        try { localStorage.setItem('cyber_keybinds', JSON.stringify(userKeybinds)); } catch (err) {}
        recordingAction = null; renderKeybindsUI();
      }
      return;
    }
    if (e.key === 'Escape') { closeSettingsModal(); closeServerSettingsModal(); closeViewProfileModal(); closeInviteModal(); closeMobileDrawers(); return; }
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.repeat) return;

    const pressed = eventToComboString(e); if (!pressed) return;
    const vMode = appSettings.voiceMode || 'vad';

    if (vMode === 'ptt' && pressed === userKeybinds.micToggle) {
      e.preventDefault();
      if (!inVoice) { ensureVoiceConnected(); return; }
      if (!pttActive) { pttActive = true; setMicEnabled(true); playUiBeep(680, 0.04); }
      return;
    }
    if (vMode === 'toggle' && pressed === userKeybinds.micToggle) {
      e.preventDefault(); if (inVoice) toggleMute(); else toggleVoiceCall(); return;
    }
    if (pressed === userKeybinds.mute) { e.preventDefault(); if (inVoice) toggleMute(); else toggleVoiceCall(); }
    else if (pressed === userKeybinds.deafen) { e.preventDefault(); if (inVoice) toggleDeafen(); }
    else if (pressed === userKeybinds.cam) { e.preventDefault(); toggleWebcam(); }
    else if (pressed === userKeybinds.screen) { e.preventDefault(); toggleScreenShare(); }
  });

  document.addEventListener('keyup', function (e) {
    if ((appSettings.voiceMode || 'vad') !== 'ptt' || !pttActive) return;
    const targetKey = String(userKeybinds.micToggle || '').split('+').pop();
    if (e.code === targetKey || eventToComboString(e) === userKeybinds.micToggle) {
      pttActive = false;
      setMicEnabled(false);
      playUiBeep(380, 0.04);
    }
  });

  window.addEventListener('blur', function () {
    if (pttActive) { pttActive = false; setMicEnabled(false); }
  });

  setInterval(async function () {
    if (!evtSource || evtSource.readyState === 2) connectEventStream();
    if (!myVerified || !myUid) return;
    try {
      const res = await fetch('/api/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: clientId, uid: myUid, room: currentRoom, inVoice: inVoice, inScreen: inScreen, inCam: inWebcam, peerId: myPeerId, voiceChannel: currentVoiceChannel, voiceRoom: activeVoiceRoom }) });
      const d = await res.json();
      if (d && Array.isArray(d.users)) {
        renderUsers(d.users); renderDmLeftList();
        const activeCamPeers = new Set(d.users.filter(function (u) { return u.online && u.inCam && u.peerId; }).map(function (u) { return u.peerId; }));
        const activeScreenPeers = new Set(d.users.filter(function (u) { return u.online && u.inScreen && u.peerId; }).map(function (u) { return u.peerId; }));
        document.querySelectorAll('#screen-grid .screen-card').forEach(function (card) {
          const cid = card.id || '';
          if (cid.startsWith('media-tile-cam-') && cid !== 'media-tile-cam-local') { const pid = cid.replace('media-tile-cam-', ''); if (!activeCamPeers.has(pid)) removeMediaTile('cam-' + pid); }
          else if (cid.startsWith('media-tile-screen-') && cid !== 'media-tile-screen-local') { const pid = cid.replace('media-tile-screen-', ''); if (!activeScreenPeers.has(pid)) removeMediaTile('screen-' + pid); }
        });
        if (inVoice && peer && myPeerId) {
          const peersInMyVoice = d.users.filter(function (u) { return u.online && u.inVoice && u.peerId && u.peerId !== myPeerId && u.voiceChannel === currentVoiceChannel; }).map(function (u) { return u.peerId; });
          connectToExistingVoicePeers(peersInMyVoice);
        }
      }
    } catch (e) {}
  }, 8000);

  // === САМОРЕАНИМАЦИЯ КЛИЕНТА ПРИ СБОЯХ И ОБРЫВАХ ===
  let failedPings = 0;
  window.addEventListener('error', function (ev) { console.warn('🛡️ [UI-HEAL] Ошибка интерфейса:', ev.message); });
  window.addEventListener('unhandledrejection', function (ev) { console.warn('🛡️ [UI-HEAL] Сбой сети/промиса:', ev.reason); });

  setInterval(async function () {
    try {
      const r = await fetch('/healthz', { cache: 'no-store' });
      if (r.ok) {
        if (failedPings >= 2) {
          failedPings = 0;
          connectEventStream();
          if (inVoice && peer && peer.disconnected) peer.reconnect();
        }
        failedPings = 0;
      } else { failedPings++; }
    } catch (e) {
      failedPings++;
      if (failedPings === 2) {
        const stEl = document.getElementById('banner-desc');
        if (stEl) stEl.textContent = '🔄 ПЕРЕПОДКЛЮЧЕНИЕ К СЕРВЕРУ...';
      }
    }
  }, 4000);

  document.addEventListener('visibilitychange', function () { if (!document.hidden) connectEventStream(); });
  window.addEventListener('online', function () { connectEventStream(); });
  window.addEventListener('pagehide', function () {
    if (myVerified && myUid && navigator.sendBeacon) {
      navigator.sendBeacon('/api/offline', new Blob([JSON.stringify({ id: clientId, uid: myUid })], { type: 'application/json' }));
    }
  });

  applyNickUI(); renderKeybindsUI(); applyAppearanceFromStorage(); renderServersRail(); renderServerChannels(); connectEventStream();
  if (!myVerified) openAuthModal(true);
</script>
</body>
</html>`;

function readBody(req) {
  return new Promise((resolve) => {
    let body = '', tooBig = false;
    req.on('data', c => { if (tooBig) return; body += c; if (body.length > MAX_BODY) tooBig = true; });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost:' + PORT);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(HTML_PAGE);
    }

    const STATIC_IMAGES = {
      '/variant1_lucy_avatar_frame.jpg': ['variant1_lucy_avatar_frame.jpg'],
      '/variant2_edgerunner_avatar_frame.jpg': ['variant2_edgerunner_avatar_frame.jpg', 'set2_frame.jpg'],
      '/variant3_johnny_avatar_frame.jpg': ['variant3_johnny_avatar_frame.jpg', 'set3_frame.jpg'],
      '/profile_frames_3sets.jpg': ['Gemini_Generated_Image_4kd03t4kd03t4kd0.jpg', 'profile_frames_3sets.jpg']
    };
    if (req.method === 'GET' && STATIC_IMAGES[url.pathname]) {
      for (const fname of STATIC_IMAGES[url.pathname]) {
        const fullPath = path.join(__dirname, fname);
        if (fs.existsSync(fullPath)) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
          return res.end(fs.readFileSync(fullPath));
        }
      }
    }

    if (req.method === 'GET' && (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png' || url.pathname === '/logo.png')) {
      const logo1 = path.join(__dirname, 'logo.png'), logo2 = path.join(__dirname, 'logo (1).png');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      if (fs.existsSync(logo1)) return res.end(fs.readFileSync(logo1));
      if (fs.existsSync(logo2)) return res.end(fs.readFileSync(logo2));
      const fallbackPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAAABlBMVEX///8ef49/6C72AAAACXBIWXMAAA7EAAAOxAGVKw4bAAAAaklEQVR4nO3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOA1v9QAATX6870AAAAASUVORK5CYII=', 'base64');
      return res.end(fallbackPng);
    }

    if (req.method === 'GET' && url.pathname === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return res.end(JSON.stringify({
        id: '/', name: 'Geek CyberNet', short_name: 'Geek',
        description: 'Голосовые и текстовые P2P-каналы связи GEEK // CYBER.NET',
        start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
        background_color: '#04070d', theme_color: '#04070d', dir: 'ltr', lang: 'ru',
        categories: ['social', 'communication'],
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      }));
    }

    if (req.method === 'GET' && url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end("self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',()=>{});");
    }

    if (req.method === 'GET' && url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

    if (req.method === 'POST' && url.pathname === '/api/ping') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (validUid(uid) && users[uid] && users[uid].verified) {
        touchUser(uid, room);
        clients.forEach(c => {
          if (c.id === body.id) {
            c.uid = uid; c.room = room;
            if (body.inVoice !== undefined) {
              c.inVoice = !!body.inVoice; c.inScreen = !!(body.inVoice && body.inScreen); c.inCam = !!(body.inVoice && body.inCam);
              c.peerId = body.peerId || c.peerId; c.voiceChannel = body.voiceChannel || c.voiceChannel; c.voiceRoom = body.voiceRoom || c.voiceRoom || room;
            }
          }
        });
      }
      return sendJson(res, 200, { ok: true, users: memberList(room) });
    }

    if (req.method === 'POST' && url.pathname === '/api/offline') {
      const body = await readBody(req), uid = body.uid;
      if (validUid(uid) && users[uid]) {
        clients = clients.filter(c => c.id !== body.id);
        if (!clients.some(c => c.uid === uid)) userLastSeen[uid] = 0;
        notifyAllRoomsOfUser(uid); notifyFriendsOf(uid);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/server/update') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (!hasServerPerm(room, uid, 'manageServer')) return sendJson(res, 403, { error: 'Нет прав на настройку сервера!' });
      const meta = ensureServer(room);
      if (body.name) meta.name = String(body.name).trim().slice(0, 28) || meta.name;
      if (body.desc !== undefined) meta.desc = String(body.desc).trim().slice(0, 80);
      if (body.icon) meta.icon = String(body.icon).trim().toUpperCase().slice(0, 3) || meta.icon;
      scheduleSave(room); saveNow(); broadcastServers();
      return sendJson(res, 200, { ok: true, current: meta });
    }

    if (req.method === 'POST' && url.pathname === '/api/channel/rename') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (!hasServerPerm(room, uid, 'manageChannels')) return sendJson(res, 403, { error: 'Нет прав на изменение каналов!' });
      const meta = ensureServer(room), type = body.type === 'voice' ? 'voice' : 'text', oldName = String(body.oldName || '').trim();
      if (type === 'text') {
        const newName = cleanChannelName(body.newName).toLowerCase();
        if (!newName) return sendJson(res, 400, { error: 'Некорректное имя канала' });
        const idx = meta.textChannels.indexOf(oldName); if (idx === -1) return sendJson(res, 404, { error: 'Канал не найден' });
        if (meta.textChannels.includes(newName)) return sendJson(res, 400, { error: 'Такое имя уже занято' });
        meta.textChannels[idx] = newName; rooms[room][newName] = rooms[room][oldName] || []; delete rooms[room][oldName];
        scheduleSave(room); saveNow(); broadcastServers(); return sendJson(res, 200, { ok: true, newName });
      } else {
        const newName = String(body.newName || '').trim().slice(0, 28); if (!newName) return sendJson(res, 400, { error: 'Введите новое имя' });
        const idx = meta.voiceChannels.indexOf(oldName); if (idx === -1) return sendJson(res, 404, { error: 'Канал не найден' });
        meta.voiceChannels[idx] = newName;
        clients.forEach(c => { if ((c.voiceRoom || c.room) === room && c.voiceChannel === oldName) c.voiceChannel = newName; });
        scheduleSave(room); saveNow(); broadcastServers(); broadcastUsers(room); return sendJson(res, 200, { ok: true, newName });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/channel/delete') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (!hasServerPerm(room, uid, 'manageChannels')) return sendJson(res, 403, { error: 'Нет прав на удаление каналов!' });
      const meta = ensureServer(room), type = body.type === 'voice' ? 'voice' : 'text', name = String(body.name || '').trim();
      if (type === 'text') {
        if (meta.textChannels.length <= 1) return sendJson(res, 400, { error: 'Нельзя удалить последний текстовый канал!' });
        const idx = meta.textChannels.indexOf(name); if (idx === -1) return sendJson(res, 404, { error: 'Канал не найден' });
        meta.textChannels.splice(idx, 1); delete rooms[room][name];
      } else {
        if (meta.voiceChannels.length <= 1) return sendJson(res, 400, { error: 'Нельзя удалить последний голосовой канал!' });
        const idx = meta.voiceChannels.indexOf(name); if (idx === -1) return sendJson(res, 404, { error: 'Канал не найден' });
        meta.voiceChannels.splice(idx, 1);
        clients.forEach(c => { if ((c.voiceRoom || c.room) === room && c.voiceChannel === name) c.voiceChannel = meta.voiceChannels[0]; });
      }
      scheduleSave(room); saveNow(); broadcastServers(); broadcastUsers(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/server/role-save') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (!hasServerPerm(room, uid, 'manageRoles')) return sendJson(res, 403, { error: 'Нет прав на управление ролями!' });
      const meta = ensureServer(room);
      const rId = String(body.roleId || '').trim() || ('role_' + crypto.randomBytes(3).toString('hex'));
      const rName = String(body.name || 'Новая роль').trim().slice(0, 24), rColor = cleanColor(body.color, '#00f0ff');
      const perms = { admin: !!(body.perms && body.perms.admin), manageServer: !!(body.perms && body.perms.manageServer), manageChannels: !!(body.perms && body.perms.manageChannels), manageRoles: !!(body.perms && body.perms.manageRoles) };
      const ex = meta.roles.find(x => x.id === rId);
      if (ex) { ex.name = rName; ex.color = rColor; if (ex.id !== 'admin') ex.perms = perms; }
      else { meta.roles.push({ id: rId, name: rName, color: rColor, perms }); }
      scheduleSave(room); saveNow(); broadcastServers();
      return sendJson(res, 200, { ok: true, roles: meta.roles });
    }

    if (req.method === 'POST' && url.pathname === '/api/server/role-assign') {
      const body = await readBody(req), uid = body.uid, room = safeRoom(body.room);
      if (!hasServerPerm(room, uid, 'manageRoles')) return sendJson(res, 403, { error: 'Нет прав на выдачу ролей!' });
      const meta = ensureServer(room), targetPid = String(body.targetPid || '').trim(), roleId = String(body.roleId || '').trim();
      if (!validPid(targetPid)) return sendJson(res, 400, { error: 'Неверный участник' });
      const cur = meta.memberRoles[targetPid] || [];
      if (body.assign) { if (!cur.includes(roleId)) cur.push(roleId); }
      else { const i = cur.indexOf(roleId); if (i >= 0) cur.splice(i, 1); }
      meta.memberRoles[targetPid] = cur;
      scheduleSave(room); saveNow(); broadcastServers(); broadcastUsers(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/direct-call') {
      const body = await readBody(req), uid = body.uid;
      if (!validUid(uid) || !users[uid]) return sendJson(res, 400, { error: 'Войдите в аккаунт' });
      const me = users[uid], targetUid = validPid(body.targetPid) ? pidToUid[body.targetPid] : null;
      if (!targetUid || !users[targetUid]) return sendJson(res, 404, { error: 'Собеседник не найден' });
      if (targetUid === uid || body.targetPid === me.pid) return sendJson(res, 400, { error: 'Нельзя позвонить самому себе' });
      sendToUid(targetUid, 'direct-call', { action: String(body.action || 'ring'), fromPid: me.pid, fromNick: me.nick, fromAva: me.avatarImg || '', fromColor: me.avatarColor || '#3b82f6', peerId: String(body.peerId || '').slice(0, 64), callRoom: String(body.callRoom || DEFAULT_ROOM), callChannel: String(body.callChannel || ('📞 ' + me.nick)) });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/dm') {
      const body = await readBody(req), uid = body.uid, targetPid = String(body.targetPid || '').trim();
      if (!validUid(uid) || !users[uid] || !users[uid].verified) return sendJson(res, 403, { error: 'Войдите в аккаунт' });
      const me = users[uid], targetUid = validPid(targetPid) ? pidToUid[targetPid] : null;
      if (!targetUid || !users[targetUid]) return sendJson(res, 404, { error: 'Собеседник не найден' });
      if (targetUid === uid || targetPid === me.pid) return sendJson(res, 400, { error: 'Нельзя писать самому себе' });

      const dmKey = 'dm_' + [me.pid, targetPid].sort().join('_'), rm = getRoom(DEFAULT_ROOM);
      if (!rm[dmKey]) rm[dmKey] = [];
      if (body.action === 'history') return sendJson(res, 200, { ok: true, dmKey, messages: rm[dmKey] });

      const text = String(body.text || '').trim().slice(0, 600000); if (!text) return sendJson(res, 400, { error: 'Пусто' });
      touchUser(uid, DEFAULT_ROOM);
      const now = new Date(), time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      const msg = { author: me.nick, fromPid: me.pid, toPid: targetPid, time, text, flags: detectFlags(text.length < 2000 ? text : '') };
      rm[dmKey].push(msg); if (rm[dmKey].length > MAX_HISTORY) rm[dmKey].shift();
      scheduleSave(DEFAULT_ROOM);
      const payload = { dmKey, fromPid: me.pid, fromNick: me.nick, toPid: targetPid, toNick: users[targetUid].nick, msg };
      sendToUid(uid, 'dm-msg', payload); if (targetUid !== uid) sendToUid(targetUid, 'dm-msg', payload);
      return sendJson(res, 200, { ok: true, dmKey });
    }

    if (req.method === 'POST' && url.pathname === '/api/vault-restore') {
      const body = await readBody(req), changed = restoreClientVault(body);
      if (changed) { broadcastServers(); if (validUid(body.uid)) { notifyAllRoomsOfUser(body.uid); notifyFriendsOf(body.uid); sendSocial(body.uid); } }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/device-link-init') {
      const body = await readBody(req), uid = body.uid;
      if (!validUid(uid) || !users[uid] || !users[uid].verified) return sendJson(res, 400, { error: 'Сначала авторизуйтесь!' });
      Object.keys(deviceLinkCodes).forEach(k => { if (deviceLinkCodes[k].uid === uid || deviceLinkCodes[k].expires < Date.now()) delete deviceLinkCodes[k]; });
      const code = Math.floor(1000 + Math.random() * 9000).toString();
      deviceLinkCodes[code] = { uid, expires: Date.now() + CODE_TTL_MS };
      return sendJson(res, 200, { ok: true, code });
    }

    if (req.method === 'POST' && url.pathname === '/api/device-link-verify') {
      const body = await readBody(req), code = String(body.code || '').trim(), entry = deviceLinkCodes[code];
      if (!entry || entry.expires < Date.now() || !users[entry.uid]) return sendJson(res, 400, { error: 'Код недействителен или истёк!' });
      delete deviceLinkCodes[code];
      const finalUid = entry.uid, u = users[finalUid], room = safeRoom(body.room);
      touchUser(finalUid, room);
      clients.forEach(x => { if (x.id === body.id) { x.uid = finalUid; x.nick = u.nick; } });
      scheduleSave(room); notifyAllRoomsOfUser(finalUid); notifyFriendsOf(finalUid); sendSocial(finalUid);
      return sendJson(res, 200, { ok: true, verified: true, uid: finalUid, pid: u.pid, nick: u.nick, profile: publicProfileOf(finalUid) });
    }

    if (req.method === 'POST' && url.pathname === '/api/set-password') {
      const body = await readBody(req), uid = body.uid, pass = String(body.password || '');
      if (!validUid(uid) || !users[uid] || !users[uid].verified) return sendJson(res, 400, { error: 'Не авторизован' });
      if (pass.length < 4) return sendJson(res, 400, { error: 'Пароль от 4 символов' });
      users[uid].passHash = hashPassword(pass); nickToUid[users[uid].nick.toLowerCase()] = uid; scheduleSave(); saveNow();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/tg-init') {
      const token = crypto.randomBytes(12).toString('hex');
      pendingTgTokens[token] = { expires: Date.now() + CODE_TTL_MS, completed: null };
      return sendJson(res, 200, { enabled: !!telegramBotUsername, botUsername: telegramBotUsername, token });
    }

    if (req.method === 'POST' && url.pathname === '/api/tg-check') {
      const body = await readBody(req), token = String(body.token || '').trim(), entry = pendingTgTokens[token];
      if (!entry || entry.expires < Date.now() || !entry.completed) return sendJson(res, 200, { ok: true, verified: false });
      const tgInfo = entry.completed; delete pendingTgTokens[token];
      const room = safeRoom(body.room), prevUid = validUid(body.uid) ? body.uid : null, finalUid = tgIdToUid[tgInfo.tgId] || uidFromTgId(tgInfo.tgId);
      const u = mergeAccount(prevUid, finalUid, cleanNick(body.nick || tgInfo.firstName || 'Странник'), tgInfo.tgId, tgInfo.username, '');
      touchUser(finalUid, room);
      clients.forEach(x => { if (x.id === body.id || x.uid === prevUid || x.uid === finalUid) { x.uid = finalUid; x.nick = u.nick; } });
      scheduleSave(room); saveNow(); notifyAllRoomsOfUser(finalUid); notifyFriendsOf(finalUid); sendSocial(finalUid);
      return sendJson(res, 200, { ok: true, verified: true, uid: finalUid, pid: u.pid, nick: u.nick, profile: publicProfileOf(finalUid) });
    }

    if (req.method === 'POST' && url.pathname === '/api/tg-verify-code') {
      const body = await readBody(req), code = String(body.code || '').trim(), entry = tgCodes[code];
      if (!entry || entry.expires < Date.now()) return sendJson(res, 400, { error: 'Неверный код!' });
      delete tgCodes[code];
      const room = safeRoom(body.room), prevUid = validUid(body.uid) ? body.uid : null, finalUid = tgIdToUid[entry.tgId] || uidFromTgId(entry.tgId);
      const u = mergeAccount(prevUid, finalUid, cleanNick(body.nick || entry.firstName || 'Странник'), entry.tgId, entry.username, '');
      touchUser(finalUid, room);
      clients.forEach(x => { if (x.id === body.id || x.uid === prevUid || x.uid === finalUid) { x.uid = finalUid; x.nick = u.nick; } });
      scheduleSave(room); saveNow(); notifyAllRoomsOfUser(finalUid); notifyFriendsOf(finalUid); sendSocial(finalUid);
      return sendJson(res, 200, { ok: true, verified: true, uid: finalUid, pid: u.pid, nick: u.nick, profile: publicProfileOf(finalUid) });
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      const id = String(url.searchParams.get('id') || '').slice(0, 32), room = safeRoom(url.searchParams.get('room'));
      const nick = cleanNick(url.searchParams.get('nick') || 'Гость'), uid = url.searchParams.get('uid');
      const isVer = url.searchParams.get('verified') === '1' && validUid(uid);
      if (!validUid(uid)) { res.writeHead(400); return res.end(); }

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': connected\n\n');

      const meta = ensureServer(room); let clientNick = nick;
      if (isVer) { const user = ensureUser(uid, nick, true); clientNick = user.nick; touchUser(uid, room); }
      const client = { id, uid, room, voiceRoom: null, nick: clientNick, inVoice: false, inScreen: false, inCam: false, peerId: null, voiceChannel: null, res };
      clients.push(client);

      res.write('data: ' + JSON.stringify({ type: 'server-meta', payload: { current: meta, list: visibleServersFor(uid, room), messagesByChannel: getRoom(room) } }) + '\n\n');
      res.write('data: ' + JSON.stringify({ type: 'users', payload: memberList(room) }) + '\n\n');
      if (isVer) { notifyAllRoomsOfUser(uid); sendSocial(uid); notifyFriendsOf(uid); }

      req.on('close', () => {
        clients = clients.filter(c => c !== client);
        setTimeout(() => {
          const stillHere = clients.some(c => c.uid === uid && c.id === client.id);
          if (!stillHere && client.peerId && (client.inCam || client.inScreen || client.inVoice)) {
            broadcast(client.voiceRoom || client.room, 'media-stop', { peerId: client.peerId, kind: 'all' });
          }
          if (users[uid] && users[uid].verified) { notifyAllRoomsOfUser(uid); notifyFriendsOf(uid); }
        }, 3000);
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/switch-room') {
      const body = await readBody(req), uid = body.uid; if (!validUid(uid)) return sendJson(res, 400, { error: 'Некорректный ID' });
      const newRoom = safeRoom(body.room), meta = ensureServer(newRoom);
      if (users[uid] && users[uid].verified) touchUser(uid, newRoom);
      let oldRoom = null;
      clients.forEach(c => { if (c.id === body.id || c.uid === uid) { oldRoom = c.room; c.room = newRoom; } });
      if (oldRoom && oldRoom !== newRoom) broadcastUsers(oldRoom); broadcastUsers(newRoom);
      return sendJson(res, 200, { ok: true, current: meta, list: visibleServersFor(uid, newRoom), messagesByChannel: getRoom(newRoom), users: memberList(newRoom) });
    }

    if (req.method === 'POST' && url.pathname === '/api/profile') {
      const body = await readBody(req), uid = body.uid; if (!validUid(uid)) return sendJson(res, 400, { error: 'Некорректный ID' });
      const u = ensureUser(uid, body.nick, true);
      if (body.nick) { const cn = cleanNick(body.nick); u.nick = cn; nickToUid[cn.toLowerCase()] = uid; clients.forEach(c => { if (c.uid === uid) c.nick = cn; }); }
      if (body.bio !== undefined) u.bio = cleanText(body.bio, 220);
      if (body.interests !== undefined) u.interests = cleanText(body.interests, 160);
      if (body.customStatus !== undefined) u.customStatus = cleanText(body.customStatus, 60);
      if (body.presence !== undefined) u.presence = cleanPresence(body.presence);
      if (body.bannerColor !== undefined) u.bannerColor = cleanColor(body.bannerColor, '#00f0ff');
      if (body.avatarColor !== undefined) u.avatarColor = cleanColor(body.avatarColor, '#3b82f6');
      if (body.avatarImg !== undefined) u.avatarImg = cleanImgData(body.avatarImg);
      if (body.bannerImg !== undefined) u.bannerImg = cleanImgData(body.bannerImg);
      scheduleSave(); notifyAllRoomsOfUser(uid); notifyFriendsOf(uid); sendSocial(uid);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/history') {
      const room = safeRoom(url.searchParams.get('room')), ch = safeChannel(room, url.searchParams.get('channel'));
      return sendJson(res, 200, (rooms[room] && rooms[room][ch]) || []);
    }

    if (req.method === 'POST' && url.pathname === '/api/auth-password') {
      const body = await readBody(req), nick = cleanNick(body.nick), pass = String(body.password || ''), room = safeRoom(body.room), prevUid = validUid(body.uid) ? body.uid : null;
      if (!nick || nick.length < 2) return sendJson(res, 400, { error: 'Введите позывной!' });
      if (pass.length < 4) return sendJson(res, 400, { error: 'Пароль от 4 символов!' });

      let exUid = nickToUid[nick.toLowerCase()];
      if (!exUid) { exUid = Object.keys(users).find(k => users[k] && users[k].verified && String(users[k].nick || '').toLowerCase() === nick.toLowerCase()); if (exUid) nickToUid[nick.toLowerCase()] = exUid; }

      if (exUid && users[exUid]) {
        if (!users[exUid].passHash) users[exUid].passHash = hashPassword(pass);
        else if (!verifyPassword(pass, users[exUid].passHash)) return sendJson(res, 400, { error: 'Неверный пароль от аккаунта ' + users[exUid].nick + '!' });
        const u = mergeAccount(prevUid, exUid, users[exUid].nick, '', '', ''); touchUser(exUid, room);
        clients.forEach(x => { if (x.id === body.id) { x.uid = exUid; x.nick = u.nick; } });
        scheduleSave(room); saveNow(); notifyAllRoomsOfUser(exUid); notifyFriendsOf(exUid); sendSocial(exUid);
        return sendJson(res, 200, { ok: true, uid: exUid, pid: u.pid, nick: u.nick, profile: publicProfileOf(exUid) });
      }

      const finalUid = crypto.createHash('sha256').update('signal-acc:' + nick.toLowerCase()).digest('hex').slice(0, 32);
      const u = mergeAccount(prevUid, finalUid, nick, '', '', hashPassword(pass)); touchUser(finalUid, room);
      clients.forEach(x => { if (x.id === body.id) { x.uid = finalUid; x.nick = u.nick; } });
      scheduleSave(room); saveNow(); notifyAllRoomsOfUser(finalUid); notifyFriendsOf(finalUid); sendSocial(finalUid);
      return sendJson(res, 200, { ok: true, uid: finalUid, pid: u.pid, nick: u.nick, profile: publicProfileOf(finalUid) });
    }

    if (req.method === 'POST' && url.pathname === '/api/server/create') {
      const body = await readBody(req), uid = body.uid; if (!validUid(uid)) return sendJson(res, 400, { error: 'Сначала войдите!' });
      const u = ensureUser(uid, body.nick || 'Участник', true), name = String(body.name || '').trim().slice(0, 28);
      if (!name) return sendJson(res, 400, { error: 'Введите название сервера!' });
      const newId = 'cy-' + crypto.randomBytes(2).toString('hex'), meta = ensureServer(newId, name, String(body.desc || '').trim().slice(0, 80), '', uid);
      meta.memberRoles[u.pid] = ['admin']; addMember(newId, uid);
      rooms[newId]['игровая-комната'].push({ author: 'СИСТЕМА GEEK', time: '00:00', text: 'Сервер «' + name + '» создан! Приглашайте друзей по ссылке.' });
      scheduleSave(newId); saveNow(); broadcastServers(); return sendJson(res, 200, { ok: true, serverId: newId });
    }

    if (req.method === 'POST' && url.pathname === '/api/channel/create') {
      const body = await readBody(req), uid = body.uid; if (!validUid(uid)) return sendJson(res, 400, { error: 'Сначала войдите!' });
      ensureUser(uid, body.nick || 'Участник', true);
      const room = safeRoom(body.room), meta = ensureServer(room), type = body.type === 'voice' ? 'voice' : 'text';
      const isAutoVoiceChat = type === 'text' && String(body.name || '').trim().toLowerCase().startsWith('голос-');
      if (!isAutoVoiceChat && !hasServerPerm(room, uid, 'manageChannels')) return sendJson(res, 403, { error: 'Нет прав на создание каналов!' });
      if (type === 'text') {
        const ch = cleanChannelName(body.name).toLowerCase(); if (!ch) return sendJson(res, 400, { error: 'Неверное имя!' });
        if (!meta.textChannels.includes(ch)) meta.textChannels.push(ch); if (!rooms[room][ch]) rooms[room][ch] = [];
        scheduleSave(room); saveNow(); broadcastServers(); return sendJson(res, 200, { ok: true, channel: ch });
      } else {
        const vch = String(body.name || '').trim().slice(0, 28); if (!vch) return sendJson(res, 400, { error: 'Введите имя!' });
        if (!meta.voiceChannels.includes(vch)) meta.voiceChannels.push(vch);
        scheduleSave(room); saveNow(); broadcastServers(); return sendJson(res, 200, { ok: true, channel: vch });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/message') {
      const body = await readBody(req), room = safeRoom(body.room), ch = safeChannel(room, body.channel), text = String(body.text || '').trim().slice(0, 600000);
      if (!text) return sendJson(res, 400, { error: 'Пусто' });
      const c = clients.find(x => x.id === body.id), uid = c ? c.uid : body.uid;
      if (!validUid(uid) || !users[uid] || !users[uid].verified) return sendJson(res, 403, { error: 'Войдите в аккаунт' });
      const u = users[uid]; touchUser(uid, room);
      const now = new Date(), time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      const msg = { author: u.nick, time, text, flags: detectFlags(text.length < 2000 ? text : '') };
      const rm = getRoom(room); if (!rm[ch]) rm[ch] = []; rm[ch].push(msg); if (rm[ch].length > MAX_HISTORY) rm[ch].shift();
      scheduleSave(room); broadcast(room, 'msg', { channel: ch, msg }); return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/friend') {
      const body = await readBody(req), uid = body.uid; if (!validUid(uid) || !users[uid] || !users[uid].verified) return sendJson(res, 400, { error: 'Войдите!' });
      const me = users[uid], tUid = validPid(body.target) ? pidToUid[body.target] : null, target = tUid ? users[tUid] : null;
      if (!target || tUid === uid || body.target === me.pid) return sendJson(res, 400, { error: 'Не найден' });
      const rm = (a, x) => { const i = a.indexOf(x); if (i >= 0) a.splice(i, 1); };
      let act = String(body.action || ''); if (act === 'request' && me.incoming.includes(target.pid)) act = 'accept';
      if (act === 'request') { if (!me.friends.includes(target.pid) && !me.outgoing.includes(target.pid)) { me.outgoing.push(target.pid); target.incoming.push(me.pid); } }
      else if (act === 'accept') { rm(me.incoming, target.pid); rm(target.outgoing, me.pid); if (!me.friends.includes(target.pid)) me.friends.push(target.pid); if (!target.friends.includes(me.pid)) target.friends.push(me.pid); }
      else if (act === 'decline') { rm(me.incoming, target.pid); rm(target.outgoing, me.pid); }
      else if (act === 'remove') { rm(me.friends, target.pid); rm(target.friends, me.pid); }
      scheduleSave(); saveNow(); sendSocial(uid); sendSocial(tUid); notifyAllRoomsOfUser(uid);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/voice') {
      const body = await readBody(req), c = clients.find(x => x.id === body.id); let peers = [];
      if (c) {
        const wasScreen = c.inScreen, wasCam = c.inCam, oldPeer = c.peerId, vRoom = safeRoom(body.voiceRoom || c.voiceRoom || c.room);
        c.voiceRoom = body.inVoice ? vRoom : null;
        c.inVoice = !!body.inVoice; c.inScreen = !!(c.inVoice && body.inScreen); c.inCam = !!(c.inVoice && body.inCam);
        c.peerId = body.peerId ? String(body.peerId).slice(0, 64) : null;
        c.voiceChannel = c.inVoice ? safeVoiceChannel(vRoom, body.voiceChannel) : null;

        if (wasScreen && !c.inScreen && oldPeer) broadcast(vRoom, 'media-stop', { peerId: oldPeer, kind: 'screen' });
        if (wasCam && !c.inCam && oldPeer) broadcast(vRoom, 'media-stop', { peerId: oldPeer, kind: 'cam' });
        if (!c.inVoice && oldPeer) broadcast(vRoom, 'media-stop', { peerId: oldPeer, kind: 'all' });

        broadcastUsers(vRoom); if (c.room !== vRoom) broadcastUsers(c.room);
        if (c.inVoice && c.peerId) {
          broadcast(vRoom, 'voice-join', { peerId: c.peerId, voiceChannel: c.voiceChannel, inCam: c.inCam, inScreen: c.inScreen });
          peers = clients.filter(x => (x.voiceRoom || x.room) === vRoom && x.inVoice && x.peerId && x.peerId !== c.peerId && x.voiceChannel === c.voiceChannel).map(x => x.peerId);
        }
      }
      return sendJson(res, 200, { ok: true, peers });
    }

    res.writeHead(404); res.end();
  } catch (err) { if (!res.headersSent) res.writeHead(500); res.end(); }
});

server.on('error', err => console.error('Ошибка сервера:', err));

// === САМОРЕАНИМАЦИЯ СЕРВЕРА ===
process.on('uncaughtException', (err) => {
  console.error('🛡️ [AUTO-HEAL] Перехвачена критическая ошибка:', err && err.message ? err.message : err);
  try { saveNow(); } catch (e) {}
});

process.on('unhandledRejection', (reason) => {
  console.error('🛡️ [AUTO-HEAL] Перехвачен сбой Promise:', reason);
});

setInterval(() => {
  clients = clients.filter(c => c && c.res && !c.res.writableEnded && !c.res.destroyed);
  ensureServer(DEFAULT_ROOM, 'Ночной клуб', 'Игры, идеи и разговоры после полуночи', 'НК');
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('⚡ СЕРВЕР GEEK ЗАПУЩЕН НА ПОРТУ ' + PORT);
  (async () => {
    for (let i = 1; i <= 3; i++) {
      try { await loadData(); break; } catch (e) { if (i === 3) loaded = true; else await new Promise(r => setTimeout(r, 1500)); }
    }
    startTelegramBotPolling();
  })();
});

async function shutdown() {
  setTimeout(() => process.exit(0), 3000).unref();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try { await saveNow(); } catch (e) {}
  process.exit(0);
}
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, shutdown));