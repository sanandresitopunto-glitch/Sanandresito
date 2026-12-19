'use strict';

const fs = require('fs');
const path = require('path');
const { DEFAULT_SETTINGS, STAGES, phoneTail } = require('./crm-service');

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function filterAndSliceConversations(list, { limit = 150, query = '', phones = [] } = {}) {
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 150));
  const sorted = list.slice().sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
  const cleanQuery = String(query || '').trim().toLowerCase();
  if (!cleanQuery) return sorted.slice(0, safeLimit);
  const phoneSet = new Set(phones || []);
  return sorted.filter(c =>
    phoneSet.has(c.phone) ||
    [c.contactName, c.phone, c.externalUserId, c.lastMessagePreview].some(v => String(v || '').toLowerCase().includes(cleanQuery))
  ).slice(0, safeLimit);
}

function computeStatsFromList(list) {
  const counts = Object.fromEntries(STAGES.map(s => [s, 0]));
  let unreadTotal = 0;
  let botActiveCount = 0;
  for (const c of list) {
    const stage = counts[c.stage] !== undefined ? c.stage : 'nuevo';
    counts[stage] += 1;
    if (Number(c.unreadCount) > 0) unreadTotal += Number(c.unreadCount);
    if (c.botEnabled !== false) botActiveCount += 1;
  }
  return {
    total: list.length,
    unreadTotal,
    botActiveCount,
    counts
  };
}

function createLocalFileCrmStorage(filePath) {
  const readFile = () => {
    try {
      if (!fs.existsSync(filePath)) {
        return { conversations: [], messages: [], settings: { ...DEFAULT_SETTINGS } };
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) }
      };
    } catch (_) {
      return { conversations: [], messages: [], settings: { ...DEFAULT_SETTINGS } };
    }
  };

  const writeFile = data => {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      throw err;
    }
  };

  let queue = Promise.resolve();
  const serialized = fn => {
    const job = queue.then(fn, fn);
    queue = job.catch(() => {});
    return job;
  };

  return {
    async listConversations(options = {}) {
      return filterAndSliceConversations(readFile().conversations, options);
    },
    async conversationStats() {
      return computeStatsFromList(readFile().conversations);
    },
    async getConversation(id) {
      const db = readFile();
      return db.conversations.find(c => c.id === id) || null;
    },
    async findConversationByPhone(phone) {
      const tail = phoneTail(phone);
      if (!tail) return null;
      const db = readFile();
      return db.conversations.find(c => phoneTail(c.phone) === tail) || null;
    },
    async findConversationByChannelUser(channel, externalUserId) {
      const key = String(externalUserId || '').trim();
      if (!key) return null;
      const db = readFile();
      return db.conversations.find(c => (c.channel || 'whatsapp') === channel && String(c.externalUserId || '') === key) || null;
    },
    saveConversation(conv) {
      return serialized(async () => {
        const db = readFile();
        const idx = db.conversations.findIndex(c => c.id === conv.id);
        const copy = { ...conv };
        if (idx >= 0) db.conversations[idx] = copy;
        else db.conversations.unshift(copy);
        writeFile(db);
        return copy;
      });
    },
    async listMessages(conversationId, limit = 150) {
      const db = readFile();
      return db.messages
        .filter(m => m.conversationId === conversationId)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
        .slice(-limit);
    },
    async listRecentMessages({ sinceTs = 0, limit = 5000 } = {}) {
      const safeLimit = Math.min(8000, Math.max(1, Number(limit) || 5000));
      const minTs = Number(sinceTs) || 0;
      const db = readFile();
      return db.messages
        .filter(m => !minTs || (Number(m.timestamp) || 0) >= minTs)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
        .slice(-safeLimit);
    },
    async findMessageByExternalId(waMessageId) {
      if (!waMessageId) return null;
      const db = readFile();
      return db.messages.find(m => m.waMessageId === waMessageId) || null;
    },
    saveMessage(msg) {
      return serialized(async () => {
        const db = readFile();
        const idx = db.messages.findIndex(m => m.id === msg.id);
        const copy = { ...msg };
        if (idx >= 0) db.messages[idx] = copy;
        else db.messages.push(copy);
        writeFile(db);
        return copy;
      });
    },
    updateMessageStatusByExternalId(waMessageId, status) {
      return serialized(async () => {
        const db = readFile();
        const msg = db.messages.find(m => m.waMessageId === waMessageId);
        if (!msg) return null;
        msg.deliveryStatus = status;
        writeFile(db);
        return { ...msg };
      });
    },
    async getSettings() {
      return readFile().settings;
    },
    saveSettings(next) {
      return serialized(async () => {
        const db = readFile();
        db.settings = { ...DEFAULT_SETTINGS, ...next };
        writeFile(db);
        return { ...db.settings };
      });
    }
  };
}

function createMongoCrmStorage(getCollection) {
  let indexesReady = null;
  async function col(name) {
    const convCol = await getCollection('crm_conversations');
    if (!indexesReady) {
      indexesReady = Promise.all([
        convCol.createIndex({ id: 1 }, { unique: true }),
        convCol.createIndex({ phone: 1 }),
        convCol.createIndex({ channel: 1, externalUserId: 1 }, { sparse: true }),
        convCol.createIndex({ lastMessageAt: -1 }),
        getCollection('crm_messages').then(m => Promise.all([
          m.createIndex({ id: 1 }, { unique: true }),
          m.createIndex({ conversationId: 1, timestamp: 1 }),
          m.createIndex({ timestamp: -1 }),
          m.createIndex({ waMessageId: 1 }, { sparse: true })
        ]))
      ]).catch(err => {
        indexesReady = null;
        throw err;
      });
    }
    await indexesReady;
    return name === 'crm_conversations' ? convCol : getCollection(name);
  }

  return {
    async listConversations({ limit = 150, query = '', phones = [] } = {}) {
      const c = await col('crm_conversations');
      const safeLimit = Math.min(500, Math.max(1, Number(limit) || 150));
      const cleanQuery = String(query || '').trim();
      let filter = {};
      if (cleanQuery) {
        const rx = new RegExp(escapeRegex(cleanQuery), 'i');
        const orClauses = [{ contactName: rx }, { phone: rx }, { externalUserId: rx }, { lastMessagePreview: rx }];
        if (Array.isArray(phones) && phones.length) {
          orClauses.push({ phone: { $in: phones } });
        }
        filter = { $or: orClauses };
      }
      return c.find(filter, { projection: { _id: 0 } }).sort({ lastMessageAt: -1 }).limit(safeLimit).toArray();
    },
    async conversationStats() {
      const c = await col('crm_conversations');
      const rows = await c.aggregate([
        {
          $group: {
            _id: '$stage',
            count: { $sum: 1 },
            unread: { $sum: { $cond: [{ $gt: ['$unreadCount', 0] }, '$unreadCount', 0] } },
            botActive: { $sum: { $cond: [{ $ne: ['$botEnabled', false] }, 1, 0] } }
          }
        }
      ]).toArray();
      const counts = Object.fromEntries(STAGES.map(s => [s, 0]));
      let total = 0;
      let unreadTotal = 0;
      let botActiveCount = 0;
      for (const row of rows) {
        const stage = counts[row._id] !== undefined ? row._id : 'nuevo';
        counts[stage] += Number(row.count) || 0;
        total += Number(row.count) || 0;
        unreadTotal += Number(row.unread) || 0;
        botActiveCount += Number(row.botActive) || 0;
      }
      return { total, unreadTotal, botActiveCount, counts };
    },
    async getConversation(id) {
      const c = await col('crm_conversations');
      return c.findOne({ id }, { projection: { _id: 0 } });
    },
    async findConversationByPhone(phone) {
      const tail = phoneTail(phone);
      if (!tail) return null;
      const c = await col('crm_conversations');
      const exact = await c.findOne({ phone }, { projection: { _id: 0 } });
      if (exact) return exact;
      return c.findOne({ phone: { $regex: `${escapeRegex(tail)}$` } }, { projection: { _id: 0 } });
    },
    async findConversationByChannelUser(channel, externalUserId) {
      const key = String(externalUserId || '').trim();
      if (!key) return null;
      const c = await col('crm_conversations');
      return c.findOne({ channel, externalUserId: key }, { projection: { _id: 0 } });
    },
    async saveConversation(conv) {
      const c = await col('crm_conversations');
      const copy = { ...conv };
      await c.updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
      return copy;
    },
    async listMessages(conversationId, limit = 150) {
      const m = await col('crm_messages');
      const rows = await m.find({ conversationId }, { projection: { _id: 0 } }).sort({ timestamp: -1 }).limit(limit).toArray();
      return rows.reverse();
    },
    async listRecentMessages({ sinceTs = 0, limit = 5000 } = {}) {
      const safeLimit = Math.min(8000, Math.max(1, Number(limit) || 5000));
      const minTs = Number(sinceTs) || 0;
      const m = await col('crm_messages');
      const filter = minTs > 0 ? { timestamp: { $gte: minTs } } : {};
      const projection = { _id: 0, id: 1, conversationId: 1, channel: 1, direction: 1, senderType: 1, senderName: 1, model: 1, text: 1, timestamp: 1, mediaType: 1 };
      const rows = await m.find(filter, { projection }).sort({ timestamp: -1 }).limit(safeLimit).toArray();
      return rows.reverse();
    },
    async findMessageByExternalId(waMessageId) {
      if (!waMessageId) return null;
      const m = await col('crm_messages');
      return m.findOne({ waMessageId }, { projection: { _id: 0 } });
    },
    async saveMessage(msg) {
      const m = await col('crm_messages');
      const copy = { ...msg };
      await m.updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
      return copy;
    },
    async updateMessageStatusByExternalId(waMessageId, status) {
      const m = await col('crm_messages');
      const existing = await m.findOne({ waMessageId }, { projection: { _id: 0 } });
      if (!existing) return null;
      await m.updateOne({ waMessageId }, { $set: { deliveryStatus: status } });
      return { ...existing, deliveryStatus: status };
    },
    async getSettings() {
      const s = await col('crm_settings');
      const doc = await s.findOne({ id: 'default' }, { projection: { _id: 0 } });
      return { ...DEFAULT_SETTINGS, ...(doc || {}) };
    },
    async saveSettings(next) {
      const s = await col('crm_settings');
      const copy = { ...DEFAULT_SETTINGS, ...next, id: 'default' };
      await s.updateOne({ id: 'default' }, { $set: copy }, { upsert: true });
      return copy;
    }
  };
}

module.exports = {
  createLocalFileCrmStorage,
  createMongoCrmStorage
};
