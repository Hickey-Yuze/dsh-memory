// dsh-memory — 存储层（JSONL + JSON 文件，全部落在 dataDir 下）：
//   conversations/<sid>.jsonl   L0 事实源，只增不改（不分族）
//   records.json                L1 原子记忆（带 family 族标签：chat=个人 / work=工作）
//   bias.json                   偏差档案（B-序号：助手判断出错的场景/根因/修正，同样带族标签；
//                               它不是从对话派生的，所以 wipe/重建不丢弃它）
//   scenes.json                 L2 场景块（分族隔离，同文件内按 family 过滤）
//   persona.json                L3 核心画像（分族：families.chat / families.work）
//   state.json                  蒸馏水位 / 统计 / 重建进度（L2/L3 水位分族计数）
//   activity.jsonl              资产活动流（设置页"最近活动"）
//   usage.jsonl                 蒸馏调用记账（成本/洞察）
// 重建 = 丢弃 L1–L3，从 conversations 全量重导。
// 族语义对齐 dsh-layered-memory：记录族三级兜底（纯档强制 → auto 抽取显式 → 默认 chat），
// 去重候选只在同族内召回，L2/L3 按族各自触发。

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './log.js';

const STATE_VERSION = 2;
export const FAMILIES = ['chat', 'work'];

function freshFamilyState() {
  return { newSinceL2: 0, newSinceL3: 0 };
}

function freshState() {
  return {
    version: STATE_VERSION,
    sessions: {},            // sid -> { count, rounds, lastExtractAt, lastActivityAt, backoffUntil }
    families: { chat: freshFamilyState(), work: freshFamilyState() }, // 分族蒸馏水位
    stats: {
      recallInjections: 0,   // 累计注入轮次
      recallRecords: 0,      // 累计注入记忆条数
      lastRecallAt: 0,
      lastDistillAt: 0,
      distillCalls: 0,
      distillFailures: 0,
    },
    rebuild: null,           // { phase, done, total, startedAt, endedAt, cancel }
  };
}

function normFamily(family) {
  return family === 'work' ? 'work' : 'chat';
}

/** 记忆类型白名单：fact＝用户确认过的事实/偏好，opinion＝助手自己的推测，commitment＝双方约定。 */
export const KINDS = ['fact', 'opinion', 'commitment'];

/** kind 归一：非法或缺失一律按 fact（存量记录语义不变，只有非 fact 才需要标注）。 */
function normKind(kind) {
  return kind === 'opinion' || kind === 'commitment' ? kind : 'fact';
}

export function createStore(dataDir, log) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'conversations'), { recursive: true });

  const convDir = join(dataDir, 'conversations');
  const recordsPath = join(dataDir, 'records.json');
  const scenesPath = join(dataDir, 'scenes.json');
  const personaPath = join(dataDir, 'persona.json');
  const statePath = join(dataDir, 'state.json');
  const activityPath = join(dataDir, 'activity.jsonl');
  const usagePath = join(dataDir, 'usage.jsonl');
  const biasPath = join(dataDir, 'bias.json');
  const mergeLogPath = join(dataDir, 'merge-log.jsonl'); // 合并台账：每次合并留一份可撤销快照

  // —— 状态（内存持有，落盘原子写） ——
  let state = loadJson(statePath, freshState());
  if (!state || typeof state !== 'object' || state.version !== STATE_VERSION) {
    const v1 = state && typeof state === 'object' ? state : {};
    state = freshState();
    // v1 平铺水位 → chat 桶（旧库无族标签，记录默认归 chat）
    if (typeof v1.stats?.newSinceL2 === 'number') state.families.chat.newSinceL2 = v1.stats.newSinceL2;
    if (typeof v1.stats?.newSinceL3 === 'number') state.families.chat.newSinceL3 = v1.stats.newSinceL3;
  }
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
  if (!state.families || typeof state.families !== 'object') state.families = freshState().families;
  for (const f of FAMILIES) {
    if (!state.families[f] || typeof state.families[f] !== 'object') state.families[f] = freshFamilyState();
  }
  if (!state.stats) state.stats = freshState().stats;
  if (!state.stats.recallInjections) state.stats.recallInjections = 0;

  let records = migrateRecords(loadJson(recordsPath, { version: 2, records: [] }).records || []);
  let scenes = migrateScenes(loadJson(scenesPath, { version: 2, scenes: [] }).scenes || []);
  // 开机自愈：场景被收敛（l2.maxScenes 上限）后，记录里可能残留指向已不存在场景的 sceneId。
  // 这类记录会被 getPendingRecords 当成"已归场景"而永远不再参与整合，开机时清掉让它们重新排队。
  try {
    const liveSceneIds = new Set(scenes.map((s) => s.id));
    let dangling = 0;
    for (const r of records) {
      if (r.sceneId && !liveSceneIds.has(r.sceneId)) { r.sceneId = null; dangling += 1; }
    }
    if (dangling > 0 && log && typeof log.warn === 'function') {
      log.warn(`记忆库自愈：清理 ${dangling} 条指向已删除场景的记录引用，它们会重新参与场景整合`);
    }
  } catch { /* 自愈失败不影响主流程 */ }
  let persona = migratePersona(loadJson(personaPath, null));
  let biases = migrateBiases(loadJson(biasPath, { version: 1, biases: [] }).biases || []);

  function migrateRecords(list) {
    // 旧记录无 family 列 → 默认 chat（与原版 familyForType 兜底一致）
    for (const r of list) if (r && r.family !== 'work' && r.family !== 'chat') r.family = 'chat';
    // 旧记录无 kind 列 → 默认 fact：只补内存不主动写盘，存量语义与注入文本逐字不变
    for (const r of list) if (r && r.kind !== 'opinion' && r.kind !== 'commitment') r.kind = 'fact';
    return list;
  }
  function migrateScenes(list) {
    for (const s of list) if (s && s.family !== 'work' && s.family !== 'chat') s.family = 'chat';
    return list;
  }
  /** 偏差档案迁移：丢弃无 id 的坏条目、补族标签、按创建顺序重排并补齐 B-序号。 */
  function migrateBiases(list) {
    if (!Array.isArray(list)) return [];
    const out = list.filter((b) => b && typeof b === 'object' && typeof b.id === 'string' && b.id);
    out.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    out.forEach((b, i) => {
      if (b.family !== 'work' && b.family !== 'chat') b.family = 'chat';
      if (!Number.isFinite(Number(b.no)) || Number(b.no) <= 0) b.no = i + 1;
      if (!Number.isFinite(Number(b.hits))) b.hits = 0;
    });
    return out;
  }
  /** persona v1 单文档 → v2 分族（旧画像归 chat）。 */
  function migratePersona(raw) {
    if (!raw || typeof raw !== 'object') return freshPersona();
    if (raw.version === 2 && raw.families && typeof raw.families === 'object') {
      const families = {};
      for (const f of FAMILIES) {
        const bucket = raw.families[f];
        families[f] = { content: typeof bucket?.content === 'string' ? bucket.content : '', updatedAt: Number(bucket?.updatedAt) || 0 };
      }
      return { version: 2, families };
    }
    return {
      version: 2,
      families: {
        chat: { content: typeof raw.content === 'string' ? raw.content : '', updatedAt: Number(raw.updatedAt) || 0 },
        work: { content: '', updatedAt: 0 },
      },
    };
  }
  function freshPersona() {
    return {
      version: 2,
      families: {
        chat: { content: '', updatedAt: 0 },
        work: { content: '', updatedAt: 0 },
      },
    };
  }

  let stateSaveTimer = null;
  function saveStateDebounced() {
    if (stateSaveTimer) return;
    stateSaveTimer = setTimeout(() => {
      stateSaveTimer = null;
      try { writeJsonAtomic(statePath, JSON.stringify(state, null, 1)); } catch (e) { log.warn(`state 保存失败: ${e.message}`); }
    }, 400);
    if (typeof stateSaveTimer.unref === 'function') stateSaveTimer.unref();
  }
  function saveStateNow() {
    if (stateSaveTimer) { clearTimeout(stateSaveTimer); stateSaveTimer = null; }
    try { writeJsonAtomic(statePath, JSON.stringify(state, null, 1)); } catch (e) { log.warn(`state 保存失败: ${e.message}`); }
  }

  // —— 新 id：时间基 + 随机后缀 ——
  function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  // ============ L0 会话 ============
  function convPath(sid) {
    const safe = String(sid).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown';
    return join(convDir, `${safe}.jsonl`);
  }

  function appendConversation(sid, role, text, meta) {
    const line = { t: Date.now(), r: role, text: String(text || '') };
    if (meta) line.meta = meta;
    appendFileSync(convPath(sid), `${JSON.stringify(line)}\n`, 'utf-8');
  }

  function appendConversationMeta(sid, meta) {
    appendFileSync(convPath(sid), `${JSON.stringify({ t: Date.now(), r: 'meta', ...meta })}\n`, 'utf-8');
  }

  /** 读会话切片：最后 limit 条 user/assistant 消息（meta 行跳过）。 */
  function readConversationTail(sid, limit = 40) {
    const path = convPath(sid);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, 'utf-8');
    const lines = raw.split('\n').filter((l) => l.trim());
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        const line = JSON.parse(lines[i]);
        if (line.r === 'user' || line.r === 'assistant') out.push(line);
      } catch { /* 坏行跳过 */ }
    }
    return out.reverse();
  }

  /** 汇总待蒸馏切片（含头部背景消息），供 L1 prompt。 */
  function readConversationSlice(sid, count, backgroundCount) {
    const path = convPath(sid);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, 'utf-8');
    const lines = raw.split('\n').filter((l) => l.trim());
    const msgs = [];
    for (const l of lines) {
      try {
        const line = JSON.parse(l);
        if (line.r === 'user' || line.r === 'assistant') msgs.push(line);
      } catch { /* 跳过 */ }
    }
    const cut = Math.max(0, msgs.length - count);
    const backgroundStart = Math.max(0, cut - Math.max(0, backgroundCount));
    return msgs.slice(backgroundStart);
  }

  function conversationStats() {
    const files = listConversationFiles();
    let messages = 0;
    for (const f of files) {
      try { messages += readConversationTail(f.sid, Number.MAX_SAFE_INTEGER).length; } catch { /* 跳过 */ }
    }
    return { conversations: files.length, messages };
  }

  function listConversationFiles() {
    const out = [];
    try {
      for (const name of readdirSync(convDir)) {
        if (!name.endsWith('.jsonl')) continue;
        const sid = name.slice(0, -'.jsonl'.length);
        let size = 0;
        let mtime = 0;
        try {
          const st = statSync(join(convDir, name));
          size = st.size;
          mtime = st.mtimeMs;
        } catch { /* 跳过 */ }
        out.push({ sid, size, mtime });
      }
    } catch { /* 目录缺失 */ }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  }

  /** 跨会话全文检索 L0（子串计数评分，控制单文件扫描量）。 */
  function searchConversations(query, limit = 8) {
    const q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return [];
    const results = [];
    for (const file of listConversationFiles()) {
      if (results.length >= limit * 4) break;
      const path = join(convDir, `${file.sid}.jsonl`);
      if (file.size > 8 * 1024 * 1024) continue; // 超大文件跳过，避免卡顿
      let raw = '';
      try { raw = readFileSync(path, 'utf-8'); } catch { continue; }
      for (const lineText of raw.split('\n')) {
        if (!lineText.trim()) continue;
        let line;
        try { line = JSON.parse(lineText); } catch { continue; }
        if (line.r !== 'user' && line.r !== 'assistant') continue;
        const text = String(line.text || '');
        const lower = text.toLowerCase();
        if (!lower.includes(q)) continue;
        const hits = lower.split(q).length - 1;
        results.push({ sessionId: file.sid, time: line.t, role: line.r, text: text.slice(0, 300), hits });
        if (results.length >= limit * 4) break;
      }
    }
    results.sort((a, b) => b.hits - a.hits || b.time - a.time);
    return results.slice(0, Math.max(1, limit));
  }

  // ============ L1 记忆 ============
  // ---- 批量落盘闸门 ----
  // 同步/回填这类会连续写几千次的场景，逐条 writeJsonAtomic 是 O(n²)：
  // 2788 条就是 2788 次整表序列化 + 落盘（实测 15.8 秒），期间 HTTP 请求挂住，
  // 用户体感就是"点了同步没反应"。beginBatch/endBatch 把这一段收敛成一次写。
  let batchDepth = 0;
  let batchDirty = false;
  let scenesDirty = false;
  let biasesDirty = false;

  function saveRecords() {
    if (batchDepth > 0) { batchDirty = true; return; }
    writeJsonAtomic(recordsPath, JSON.stringify({ version: 2, records }, null, 1));
  }

  function beginBatch() { batchDepth += 1; }

  function endBatch() {
    batchDepth = Math.max(0, batchDepth - 1);
    if (batchDepth === 0) {
      if (batchDirty) { batchDirty = false; saveRecords(); }
      if (scenesDirty) { scenesDirty = false; saveScenes(); }
      if (biasesDirty) { biasesDirty = false; saveBiases(); }
    }
  }

  /** 外部直接改完记录字段后调用：立刻落盘（同步合并会绕过 upsert 的时间戳覆盖）。 */
  function saveRecordsNow() { saveRecords(); }

  /** upsert 记忆；family 走三级兜底：显式传入 → 旧记录保留 → chat。 */
  function upsertRecord(rec) {
    const now = Date.now();
    const family = normFamily(rec.family);
    if (rec.id) {
      const existing = records.find((r) => r.id === rec.id);
      if (existing) {
        existing.content = rec.content;
        existing.tags = Array.isArray(rec.tags) ? rec.tags : existing.tags;
        existing.family = family || existing.family || 'chat';
        existing.kind = rec.kind ? normKind(rec.kind) : (existing.kind || 'fact');
        existing.updatedAt = rec.updatedAt ? Number(rec.updatedAt) : now;
        existing.sessionId = rec.sessionId || existing.sessionId;
        existing.l2SkippedAt = null; // 内容更新后重新参与场景整合
        saveRecords();
        appendActivity('updated', 'memory', existing.id, existing.content, existing.family);
        return { record: existing, created: false };
      }
    }
    const record = {
      id: rec.id || newId('m'),
      content: String(rec.content || ''),
      tags: Array.isArray(rec.tags) ? rec.tags.filter((t) => typeof t === 'string').slice(0, 6) : [],
      family,
      kind: normKind(rec.kind),
      sessionId: rec.sessionId || '',
      sceneId: null,
      hits: 0,
      createdAt: now,
      updatedAt: now,
    };
    records.push(record);
    saveRecords();
    appendActivity('added', 'memory', record.id, record.content, family);
    return { record, created: true };
  }

  function deleteRecord(id) {
    const before = records.length;
    records = records.filter((r) => r.id !== id);
    for (const scene of scenes) scene.recordIds = (scene.recordIds || []).filter((rid) => rid !== id);
    saveRecords();
    saveScenes();
    return before - records.length;
  }

  /**
   * 合并近重复记忆：把 dropIds 并入 keepId。
   * hits 累加、tags 取并集、kind 取更具体的类型、内容默认取最长的一条（最全），其余删除；
   * L2 场景块里的引用同步改指 keepId。
   */
  function mergeRecords(keepId, dropIds, { content, auto = false } = {}) {
    const keep = records.find((r) => r.id === keepId);
    if (!keep) return null;
    const ids = (Array.isArray(dropIds) ? dropIds : []).filter((id) => id && id !== keepId);
    const drops = records.filter((r) => ids.includes(r.id));
    if (drops.length === 0) return { record: keep, dropped: 0, batchId: null };
    const all = [keep, ...drops];
    // 撤销快照：必须在改动之前取（含涉及到的场景块整表快照）
    const before = {
      content: keep.content, tags: [...(keep.tags || [])], kind: keep.kind,
      hits: keep.hits || 0, createdAt: keep.createdAt, updatedAt: keep.updatedAt,
    };
    const dropSet = new Set(ids);
    const droppedSnapshot = drops.map((r) => ({ ...r, tags: [...(r.tags || [])] }));
    const sceneSnapshot = scenes
      .filter((s) => (s.recordIds || []).some((rid) => dropSet.has(rid) || rid === keepId))
      .map((s) => ({ id: s.id, recordIds: [...(s.recordIds || [])] }));
    const kinds = all.map((r) => r.kind).filter((k) => k === 'opinion' || k === 'commitment');
    const longest = all.reduce((best, r) => (String(r.content || '').length > String(best.content || '').length ? r : best), keep);
    keep.hits = all.reduce((n, r) => n + (r.hits || 0), 0);
    keep.tags = [...new Set(all.flatMap((r) => r.tags || []))].slice(0, 6);
    keep.kind = kinds[0] || 'fact';
    keep.content = typeof content === 'string' && content.trim() ? content.trim() : longest.content;
    keep.createdAt = Math.min(...all.map((r) => r.createdAt || Date.now()));
    keep.updatedAt = Date.now();
    records = records.filter((r) => !dropSet.has(r.id));
    for (const scene of scenes) {
      const list = scene.recordIds || [];
      if (list.some((rid) => dropSet.has(rid))) {
        scene.recordIds = [...new Set(list.map((rid) => (dropSet.has(rid) ? keepId : rid)))];
      }
    }
    saveRecords();
    saveScenes();
    appendActivity('merged', 'memory', keep.id, keep.content, keep.family);
    const batchId = newId('mg');
    try {
      appendFileSync(mergeLogPath, `${JSON.stringify({
        batchId, at: Date.now(), auto: !!auto, keepId, keepFamily: keep.family,
        before, dropped: droppedSnapshot, scenes: sceneSnapshot,
      })}\n`, 'utf-8');
    } catch (e) {
      log.warn(`合并台账写入失败（本次合并将无法撤销）: ${e && e.message ? e.message : e}`);
    }
    return { record: keep, dropped: drops.length, batchId };
  }

  /** 合并台账（倒序，最近在前）。 */
  function listMerges(limit = 20) {
    if (!existsSync(mergeLogPath)) return [];
    return readFileSync(mergeLogPath, 'utf-8').split('\n').filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .slice(-Math.max(1, limit)).reverse()
      .map((e) => ({ batchId: e.batchId, at: e.at, auto: !!e.auto, keepId: e.keepId, dropped: (e.dropped || []).length }));
  }

  /**
   * 撤销合并：target = 'last' 默认（上一批）/ 'all'（全部）/ 具体 batchId。
   * 恢复被并入记录的原文与保留者改动前的字段，场景块引用按快照回滚。
   */
  function undoMerge(target = 'last') {
    if (!existsSync(mergeLogPath)) return { batches: 0, restored: 0 };
    const entries = readFileSync(mergeLogPath, 'utf-8').split('\n').filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    let picked = [];
    if (target === 'all') picked = entries.slice().reverse();
    else if (target === 'last') picked = entries.length > 0 ? [entries[entries.length - 1]] : [];
    else picked = entries.filter((e) => e.batchId === target);
    if (picked.length === 0) return { batches: 0, restored: 0 };
    let restored = 0;
    for (const entry of picked) {
      const keep = records.find((r) => r.id === entry.keepId);
      if (keep && entry.before) Object.assign(keep, entry.before);
      for (const rec of entry.dropped || []) {
        if (!records.some((r) => r.id === rec.id)) { records.push({ ...rec }); restored += 1; }
      }
      for (const snap of entry.scenes || []) {
        const scene = scenes.find((s) => s.id === snap.id);
        if (scene) scene.recordIds = [...snap.recordIds];
      }
    }
    saveRecords();
    saveScenes();
    const undone = new Set(picked.map((e) => e.batchId));
    const rest = entries.filter((e) => !undone.has(e.batchId));
    try {
      writeFileSync(mergeLogPath, rest.map((e) => JSON.stringify(e)).join('\n') + (rest.length > 0 ? '\n' : ''), 'utf-8');
    } catch (e) {
      log.warn(`合并台账回写失败: ${e && e.message ? e.message : e}`);
    }
    appendActivity('unmerged', 'memory', picked[0].keepId, `撤销 ${picked.length} 批合并（恢复 ${restored} 条）`, picked[0].keepFamily);
    return { batches: picked.length, restored };
  }

  function getRecords(family) {
    if (family === 'chat' || family === 'work') return records.filter((r) => r.family === family);
    return records.slice();
  }
  function getRecord(id) { return records.find((r) => r.id === id) || null; }

  // ============ L2 场景（分族隔离） ============
  function saveScenes() {
    if (batchDepth > 0) { scenesDirty = true; return; }
    writeJsonAtomic(scenesPath, JSON.stringify({ version: 2, scenes }, null, 1));
  }

  /**
   * 用 LLM 输出的完整场景列表替换指定族的现有场景（尽量保持已有 id 稳定）；
   * 另一族的场景不受影响。
   */
  function replaceScenes(sceneList, family) {
    const fam = normFamily(family);
    const now = Date.now();
    // 本族记录 id 集合：原先对每条 recordId 调 records.some(...) 是 O(记录数) 扫描，
    // 场景多时（实测 1.6 万个）单次整合能吃掉几秒 CPU，改成集合查表。
    const familyRecordIds = new Set();
    for (const r of records) if (r.family === fam) familyRecordIds.add(r.id);
    const others = scenes.filter((s) => s.family !== fam);
    const byId = new Map(scenes.filter((s) => s.family === fam).map((s) => [s.id, s]));
    const next = [];
    const seenIds = new Set();
    for (const item of sceneList) {
      const recordIds = (Array.isArray(item.record_ids) ? item.record_ids : Array.isArray(item.recordIds) ? item.recordIds : [])
        .filter((rid) => typeof rid === 'string' && familyRecordIds.has(rid));
      let id = typeof item.id === 'string' && byId.has(item.id) ? item.id : null;
      const prev = id ? byId.get(id) : null;
      // 防护：不带有效成员的"全新"场景一律不创建（L2 异常输出曾滚出 3 万个空场景）；
      // 已有场景缺成员则保留原成员，绝不因一次坏输出清空。
      if (!id && recordIds.length === 0) continue;
      if (id && recordIds.length === 0 && prev && prev.recordIds.length > 0) {
        recordIds.push(...prev.recordIds);
      }
      if (!id || seenIds.has(id)) id = newId('s');
      seenIds.add(id);
      next.push({
        id,
        family: fam,
        title: String(item.title || '未命名场景').slice(0, 80),
        content: String(item.content || ''),
        recordIds,
        createdAt: prev ? prev.createdAt : now,
        updatedAt: now,
      });
    }
    scenes = [...others, ...next];
    // 记录 → 归属场景：一次建索引，替代 records × scenes × includes 的三重扫描
    // （实测 5554 记录 × 16860 场景 = 5.7 秒 → 25 毫秒）。先到先得，保持原有"第一个命中者"语义。
    const ownerByRecord = new Map();
    for (const scene of scenes) {
      for (const rid of scene.recordIds ?? []) if (!ownerByRecord.has(rid)) ownerByRecord.set(rid, scene.id);
    }
    for (const record of records) record.sceneId = ownerByRecord.get(record.id) ?? null;
    saveScenes();
    saveRecords();
    // 活动流：单场景照旧逐条记，批量时合成一条，避免一次整合往日志里灌上万行
    if (next.length === 1) appendActivity('updated', 'scene', next[0].id, next[0].title, fam);
    else if (next.length > 1) appendActivity('updated', 'scene', `scene-batch-${next.length}`, `批量更新 ${next.length} 个场景`, fam);
    return next;
  }

  /**
   * 合并场景：成员取并集、正文留更全的那条，记录改指保留者。
   * 场景是从记录派生的，合并不丢记录；返回值带回被并入场景的快照，供界面留痕。
   */
  function mergeScenes(keepId, dropIds = []) {
    const keep = scenes.find((s) => s.id === keepId);
    if (!keep) return null;
    const dropSet = new Set((Array.isArray(dropIds) ? dropIds : []).filter((id) => id && id !== keepId));
    const drops = scenes.filter((s) => dropSet.has(s.id) && s.family === keep.family);
    if (drops.length === 0) return null;
    const members = new Set(keep.recordIds || []);
    for (const d of drops) for (const id of d.recordIds || []) members.add(id);
    const before = { title: keep.title, content: keep.content, recordIds: Array.from(keep.recordIds || []) };
    const longest = drops.reduce(
      (best, d) => (String(d.content || '').length > String(best || '').length ? d.content : best),
      keep.content || '',
    );
    keep.recordIds = Array.from(members);
    keep.content = longest;
    keep.updatedAt = Date.now();
    scenes = scenes.filter((s) => !dropSet.has(s.id));
    for (const record of records) if (record.sceneId && dropSet.has(record.sceneId)) record.sceneId = keep.id;
    saveScenes();
    saveRecords();
    appendActivity('merged', 'scene', keep.id, keep.title, keep.family);
    return {
      keepId: keep.id, merged: drops.length, record: keep, before,
      dropped: drops.map((d) => ({ id: d.id, title: d.title, recordIds: d.recordIds || [] })),
    };
  }


  /**
   * L2 已经看过、但不打算归入任何场景的记忆：打标记后不再进待整合队列。
   * 否则这几条会一直卡在队头（按 createdAt 先来先服务），让积压永远清不掉。
   */
  function markL2Skipped(ids) {
    const set = new Set(Array.isArray(ids) ? ids : []);
    if (set.size === 0) return 0;
    let n = 0;
    for (const record of records) {
      if (record.sceneId || record.l2SkippedAt || !set.has(record.id)) continue;
      record.l2SkippedAt = Date.now();
      n++;
    }
    if (n) saveRecords();
    return n;
  }

  /** 待 L2 整合的记忆：没归入场景、且没被 L2 明确跳过过。 */
  function getPendingRecords(family) {
    return getRecords(family).filter((r) => !r.sceneId && !r.l2SkippedAt);
  }

  function getScenes(family) {
    if (family === 'chat' || family === 'work') return scenes.filter((s) => s.family === family);
    return scenes.slice();
  }  function getScene(idOrTitle, family) {
    const pool = family === 'chat' || family === 'work' ? scenes.filter((s) => s.family === family) : scenes;
    const key = String(idOrTitle || '').trim().toLowerCase();
    if (!key) return null;
    return pool.find((s) => s.id === idOrTitle)
      || pool.find((s) => s.title.toLowerCase() === key)
      || pool.find((s) => s.title.toLowerCase().includes(key))
      || null;
  }

  // ============ L3 画像（分族） ============
  function setPersona(family, content) {
    const fam = normFamily(family);
    persona.families[fam] = { content: String(content || ''), updatedAt: Date.now() };
    writeJsonAtomic(personaPath, JSON.stringify(persona, null, 1));
    if (persona.families[fam].content) appendActivity('updated', 'persona', `persona-${fam}`, fam === 'chat' ? '个人画像' : '工作准则', fam);
  }
  function getPersona(family) {
    if (family === 'chat' || family === 'work') {
      const bucket = persona.families[family];
      return bucket && bucket.content ? { family, content: bucket.content, updatedAt: bucket.updatedAt } : null;
    }
    return null;
  }
  /** 两族画像快照（稳定区 auto 组装用）。 */
  function getPersonas() {
    const out = {};
    for (const f of FAMILIES) out[f] = getPersona(f);
    return out;
  }

  // ============ 偏差档案（B-序号：我判断出错的场景 / 根因 / 修正） ============
  // 取自「硅基拍档」的「偏」：三种调用失误（召回漏 / 召回噪 / 路由错）也进同一张表，
  // 每次入档顺带自查检索方式有没有改进点——调用质量反馈闭环。
  // 与 L1 不同：bias 不是从对话派生的，所以 wipe / 全量重建不丢弃它。
  const BIAS_KINDS = ['judgment', 'recall-miss', 'recall-noise', 'route'];
  function normBiasKind(kind) {
    return BIAS_KINDS.includes(kind) ? kind : 'judgment';
  }
  function clipBias(text, max) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, max);
  }
  function saveBiases() {
    if (batchDepth > 0) { biasesDirty = true; return; }
    writeJsonAtomic(biasPath, JSON.stringify({ version: 1, biases }, null, 1));
  }
  function getBiases(family) {
    return (family === 'chat' || family === 'work') ? biases.filter((b) => b.family === family) : biases.slice();
  }
  function getBias(id) {
    return biases.find((b) => b.id === id) || null;
  }
  function nextBiasNo() {
    return biases.reduce((max, b) => Math.max(max, Number(b.no) || 0), 0) + 1;
  }
  /** 入档 / 更新一条偏差；id 命中即更新（用于事后补根因与修正）。 */
  function upsertBias(rec = {}) {
    const now = Date.now();
    const patch = {
      kind: normBiasKind(rec.kind),
      scene: clipBias(rec.scene, 200),
      deviation: clipBias(rec.deviation, 400),
      rootCause: clipBias(rec.rootCause, 400),
      fix: clipBias(rec.fix, 400),
      tags: Array.isArray(rec.tags) ? rec.tags.map((t) => clipBias(t, 24)).filter(Boolean).slice(0, 6) : [],
    };
    const existing = rec.id ? getBias(String(rec.id)) : null;
    if (existing) {
      Object.assign(existing, patch, { updatedAt: now });
      if (rec.family === 'chat' || rec.family === 'work') existing.family = rec.family;
      saveBiases();
      appendActivity('updated', 'bias', existing.id, existing.deviation, existing.family);
      return { bias: existing, created: false };
    }
    const bias = {
      // 同步合并的关键：保留快照里的 id/no，两台设备才能认出同一条偏差。
      // 此前写死 newId('b')，导致 A/B 设备互相同步时同一偏差各建各的 id，
      // 每次同步都当成"新条目"新建，双向放大（实测三天灌进 5 万条重复）。
      id: typeof rec.id === 'string' && rec.id ? rec.id : newId('b'),
      no: Number.isFinite(Number(rec.no)) && Number(rec.no) > 0 ? Number(rec.no) : nextBiasNo(),
      date: typeof rec.date === 'string' && rec.date ? rec.date : new Date(now).toISOString().slice(0, 10),
      ...patch,
      family: normFamily(rec.family),
      hits: Number(rec.hits) || 0,
      createdAt: Number(rec.createdAt) || now,
      updatedAt: now,
    };
    biases.push(bias);
    saveBiases();
    appendActivity('added', 'bias', bias.id, bias.deviation, bias.family);
    return { bias, created: true };
  }
  function deleteBias(id) {
    const before = biases.length;
    biases = biases.filter((b) => b.id !== id);
    if (biases.length !== before) saveBiases();
    return before - biases.length;
  }

  // ============ 活动流 / 记账 ============
  // 活动流防膨胀：文件超上限时保留尾部，避免再灌成几百 MB（曾实测 906MB，recentActivity 整文件读取卡死宿主）
  const ACTIVITY_MAX_BYTES = 20 * 1024 * 1024;
  const ACTIVITY_KEEP_LINES = 5000;
  // 从文件尾倒读最后 n 行（不整文件载入内存：open + 尾部 chunk 倒读）
  function readTailLines(filePath, n) {
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const size = fstatSync(fd).size;
      const CHUNK = 64 * 1024;
      let buf = Buffer.alloc(0);
      let pos = size;
      while (pos > 0 && buf.length < 4 * 1024 * 1024) {
        const len = Math.min(CHUNK, pos);
        pos -= len;
        const chunk = Buffer.alloc(len);
        readSync(fd, chunk, 0, len, pos);
        buf = Buffer.concat([chunk, buf]);
        if (buf.toString('utf8').split('\n').length >= n * 2 + 8) break;
      }
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
      return lines.slice(-Math.max(1, n));
    } catch { return []; }
    finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* 忽略 */ } } }
  }
  function appendActivity(verb, layer, id, title, family) {
    try {
      const line = { ts: Date.now(), verb, layer, id, title: String(title || '').slice(0, 120) };
      if (family === 'chat' || family === 'work') line.family = family;
      appendFileSync(activityPath, `${JSON.stringify(line)}\n`, 'utf-8');
      if (statSync(activityPath).size > ACTIVITY_MAX_BYTES) {
        const kept = readTailLines(activityPath, ACTIVITY_KEEP_LINES);
        writeFileSync(activityPath, kept.length ? kept.join('\n') + '\n' : '');
      }
    } catch { /* 活动流失败不影响主流程 */ }
  }

  function recentActivity(n = 50) {
    if (!existsSync(activityPath)) return [];
    try {
      const lines = readTailLines(activityPath, n);
      return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
    } catch { return []; }
  }

  function appendUsage(entry) {
    try {
      appendFileSync(usagePath, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf-8');
    } catch { /* 记账失败只告警 */ }
    state.stats.distillCalls += 1;
    if (entry.ok === false) state.stats.distillFailures += 1;
    saveStateDebounced();
    pruneUsage();
  }

  let lastPruneDay = 0;
  function pruneUsage() {
    const retention = Number(process.env.DSH_MEMORY_USAGE_DAYS);
    const days = Number.isFinite(retention) && retention >= 0 ? retention : 365;
    if (days <= 0) return;
    const day = Math.floor(Date.now() / 86400000);
    if (day === lastPruneDay) return;
    lastPruneDay = day;
    if (!existsSync(usagePath)) return;
    try {
      const cutoff = Date.now() - days * 86400000;
      const raw = readFileSync(usagePath, 'utf-8');
      const kept = raw.split('\n').filter((l) => {
        if (!l.trim()) return false;
        try { return JSON.parse(l).ts >= cutoff; } catch { return false; }
      });
      if (kept.length !== raw.split('\n').filter((l) => l.trim()).length) {
        writeJsonAtomic(usagePath, kept.length > 0 ? `${kept.join('\n')}\n` : '');
      }
    } catch { /* 清理失败忽略 */ }
  }

  function usageSince(days = 7) {
    if (!existsSync(usagePath)) return [];
    try {
      const cutoff = Date.now() - Math.max(0, days) * 86400000;
      const raw = readFileSync(usagePath, 'utf-8');
      return raw.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.ts >= cutoff).reverse();
    } catch { return []; }
  }

  // ============ 统计 / 重建 ============
  function counts() {
    return {
      records: records.length,
      recordsByFamily: { chat: records.filter((r) => r.family === 'chat').length, work: records.filter((r) => r.family === 'work').length },
      scenes: scenes.length,
      biases: biases.length,
      hasPersona: Boolean(persona.families.chat.content || persona.families.work.content),
      ...conversationStats(),
    };
  }

  function sessionState(sid) {
    if (!state.sessions[sid]) state.sessions[sid] = { count: 0, rounds: 0, lastExtractAt: 0, lastActivityAt: 0, backoffUntil: 0 };
    return state.sessions[sid];
  }
  function getState() { return state; }
  function saveState() { saveStateNow(); }

  /** 分族蒸馏水位读写。 */
  function familyWater(family) {
    const fam = normFamily(family);
    return state.families[fam] || (state.families[fam] = freshFamilyState());
  }
  function addNewSince(family, n) {
    const fam = normFamily(family);
    const bucket = familyWater(fam);
    bucket.newSinceL2 = (bucket.newSinceL2 || 0) + n;
    bucket.newSinceL3 = (bucket.newSinceL3 || 0) + n;
    saveStateDebounced();
  }

  function markDistilled(sid) {
    const s = sessionState(sid);
    s.lastExtractAt = Date.now();
    state.stats.lastDistillAt = Date.now();
    saveStateNow();
  }

  function wipe({ keepConversations = true } = {}) {
    records = [];
    scenes = [];
    persona = freshPersona();
    state = freshState();
    saveRecords(); saveScenes(); saveStateNow();
    try { writeJsonAtomic(personaPath, JSON.stringify(persona, null, 1)); } catch { /* 忽略 */ }
    try { if (existsSync(activityPath)) rmSync(activityPath); } catch { /* 忽略 */ }
    try { if (existsSync(usagePath)) rmSync(usagePath); } catch { /* 忽略 */ }
    if (!keepConversations) {
      try { for (const f of listConversationFiles()) rmSync(join(convDir, `${f.sid}.jsonl`), { force: true }); } catch { /* 忽略 */ }
    }
  }

  return {
    // L0
    appendConversation, appendConversationMeta, readConversationTail, readConversationSlice,
    searchConversations, listConversationFiles, conversationStats,
    // L1
    getRecords, getRecord, upsertRecord, deleteRecord, mergeRecords, undoMerge, listMerges,
    saveRecordsNow, beginBatch, endBatch,
    // L2
    getScenes, getScene, replaceScenes, mergeScenes, getPendingRecords, markL2Skipped,
    // L3
    getPersona, getPersonas, setPersona,
    // 偏差档案
    getBiases, getBias, upsertBias, deleteBias,
    // 活动 / 记账
    appendActivity, recentActivity, appendUsage, usageSince,
    // 状态 / 统计 / 维护
    sessionState, getState, saveState, markDistilled, counts, wipe, newId,
    familyWater, addNewSince,
  };
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    // 坏文档：备份后用默认值（缓存语义：只可能过期，不可能错）
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSafe(path, `${path}.bak-${stamp}`);
    } catch { /* 忽略 */ }
    return fallback;
  }
}

function renameSafe(from, to) {
  try { writeFileSync(to, readFileSync(from)); } catch { /* 忽略 */ }
}
