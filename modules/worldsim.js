import { registry } from '../core/registry.js';
import { PLAYERSTATE_SECTIONS, playerstatePreviewPrompt } from './playerstate.js';
import { stBridge } from '../core/st_bridge.js';
import { settings as coreSettings } from '../core/settings.js';
import { touchSlot, getSlotClock, setSlotClock, appendSlotLog, getSlotMeta, setSlotMeta, createSlot } from '../core/slots.js';
import { loadConfig, getCachedConfig } from '../core/worldcfg.js';
import { migrateIndex, syncChars, syncNames, refreshChar, refreshBriefs, parseIndex, INDEX_TITLE } from '../core/worldindex.js';
import { applyMapOps, setCurrent, mapHasStructure, parseMap, migrateMap, MAP_TITLE } from '../core/worldmap.js';
import { applyMain, applyQuests, pruneQuests, parseMain, mainHasContent, parseQuests, parseQuestValue } from '../core/worldquest.js';
import { deriveGreenKeys, deriveNewsKeys, parseKeywordSpec, extractStructuredKeys, isAbstractName } from '../core/worldkeys.js';
import {
    parseStatusFields, parseGameDate, daysBetween, stripRosterLayer, formatCharacterYaml, parseCharacterYaml,
    normalizeMemories, normalizeRelationships, PLAYER_PROFILE_TITLE, REPUTATION_TITLE,
    normalizePlayerProfile, mergePlayerProfile, formatPlayerSummary, formatIndexHeader,
    formatReputationContent, parseReputationContent, normalizeReputationLevel,
} from '../core/worldfmt.js';
import { lineOps, undoLineOps } from '../core/bookdelta.js';

const defaultSettings = {
    enabled: true,
    difficulty: '标准',
    enableStatus: true,
    enablePreview: true,
    enableChars: true,
    enableItems: true,
    enablePlot: true,
    enableWorld: true,
    enableMap: true,
    enableQuests: true,
    // 世界模拟 2.0：四组新功能默认全关（关掉时零副作用）
    enableStateCheck: false,
    enableCognition: false,
    enableReputation: false,
    enablePlayerPanel: false,
    // 用户信息里的三块面板：只控制入口显隐，不影响生成
    enableEconomy: true,
    enableFaction: true,
    enableCulture: true,
    enableForeshadow: true,
    enableSummary: true,
    enableBigSummary: true,
    lorebookName: '',
    bigSummaryLimit: 100,
    clockJumpDays: 7,
    hideKeepCount: 2,
    visualHideKeep: 0,
    enableTicks: true,
    enableQuickMenu: true,
    worldTickEvery: 3,
    charTickEvery: 2,
    tickMaxChars: 2,
    staleAfter: 5,
    enableAntiLazy: true,
    recordUserCharacter: false,
    customPrompts: {
        status: '', preview: '', chars: '', items: '', plot: '',
        world: '', foreshadow: '', summary: '', bigSummary: '', roster: '', tick: '', map: '', quest: '', cognition: '',
        player: '', reputation: '', faction: '', economy: '', culture: '',
    },
    promptModes: {
        status: 'append', preview: 'append', chars: 'append', items: 'append', plot: 'append',
        world: 'append', foreshadow: 'append', summary: 'append', bigSummary: 'append', roster: 'append',
        tick: 'append', map: 'append', quest: 'append', cognition: 'append',
        player: 'append', reputation: 'append',
        faction: 'append', economy: 'append', culture: 'append',
    }
};

const settings = {
    ...defaultSettings,
    customPrompts: { ...defaultSettings.customPrompts },
    promptModes: { ...defaultSettings.promptModes },
};

/** 提示词模式：append=默认+附加，replace=只用自定义，off=本轮不发送 */
function promptMode(key) {
    return (settings.promptModes && settings.promptModes[key]) || 'append';
}

function customPromptText(key) {
    return String((settings.customPrompts && settings.customPrompts[key]) || '').trim();
}

/** 给带固定标签的提示词统一套用模式；replace 时由用户自己负责标签 */
function applyPromptMode(key, baseBlock) {
    const mode = promptMode(key);
    if (mode === 'off') return '';
    if (mode === 'replace') return customPromptText(key);
    const custom = customPromptText(key);
    return custom ? `${baseBlock}\n【附加要求】\n${custom}` : baseBlock;
}

function pushTrackedPrompt(list, key, baseBlock) {
    const mode = promptMode(key);
    if (mode === 'off') return;
    const custom = customPromptText(key);
    if (mode === 'replace') {
        if (custom) list.push({ role: 'system', content: custom });
        return;
    }
    list.push({ role: 'system', content: custom ? `${baseBlock}\n【附加要求】\n${custom}` : baseBlock });
}

// 仅内存：本档是否已完成「开局世界生成」/「开局地图生成」
const worldReady = new Map();
const genesisTries = new Map();
const mapReady = new Map();
const mapTries = new Map();
const questReady = new Map();
const questTries = new Map();
// 每轮只读快照（不写回、不持久化）：索引角色，用于 T1/T2/T3 调度
const rosterCache = new Map();

/** 角色等级：索引里的 T1核心 也算 T1 */
function tierOf(c) {
    const m = String(c && c.tier || '').match(/T([1-4])/i);
    return m ? `T${m[1]}` : 'T4';
}

/** 插件硬调度：按 T1/T2/T3 规则算出本轮该结算谁，不靠模型自己挑 */
function computeTickTargets(bookName, currentLayer) {
    const chars = rosterCache.get(bookName) || [];
    const t2Every = Math.max(1, Number(settings.charTickEvery) || 2);
    const t3Every = Math.max(5, Number(settings.staleAfter) || 5);
    const max = Math.max(1, Number(settings.tickMaxChars) || 2);
    const picked = [];

    for (const c of chars) {
        const tier = tierOf(c);
        const layer = Number(c.layer) || 0;
        const age = Math.max(0, currentLayer - layer);
        if (tier === 'T1') {
            picked.push({ name: c.name, tier, age, priority: 0, reason: 'T1' });
        } else if (tier === 'T2' && age >= t2Every) {
            picked.push({ name: c.name, tier, age, priority: 2, reason: `T2 ${age} 层` });
        } else if (tier === 'T3' && age >= t3Every) {
            picked.push({ name: c.name, tier, age, priority: 3, reason: `T3 ${age} 层` });
        }
    }

    picked.sort((a, b) => a.priority - b.priority || b.age - a.age);
    const t1 = picked.filter(p => p.tier === 'T1');
    const rest = picked.filter(p => p.tier !== 'T1');
    return t1.concat(rest.slice(0, Math.max(0, max - t1.length)));
}

/** 长期未更新降级：除 T1 外，超过 20 层没更新就降一级 */
async function applyTierDowngrades(bookName, currentLayer) {
    if (!settings.enableAntiLazy) return;
    const chars = rosterCache.get(bookName) || [];
    for (const c of chars) {
        const tier = tierOf(c);
        if (tier === 'T1') continue;
        const age = Math.max(0, currentLayer - (Number(c.layer) || 0));
        if (age <= 20) continue;
        const next = tier === 'T2' ? 'T3' : tier === 'T3' ? 'T4' : '';
        if (!next) continue;
        await refreshChar(bookName, c.name, { tier: next });
        c.tier = next;
        console.log(`[worldsim] 角色降级：${c.name} ${tier} → ${next}（${age} 层未更新）`);
    }
}

/** 后台 tick：只写插件指定的角色 + 世界轮值 */
function buildTickPrompt({ needWorldTick, targets = [] }) {
    const lines = ['<nekotools:tick>', '【本轮后台结算】'];
    if (targets.length) {
        lines.push('- 只写插件指定的这些角色，不要写名单外的人：');
        for (const t of targets) lines.push(`  · ${t.name}（${t.reason}）`);
        lines.push('  "tick": {"角色名": {"位置":"地图小地点名","当前行动":"为什么做/怎么做","下一步":"...","心情":"...","已知":["本轮新获知的重要情报"],"删除已知":["要删的旧情报"],"秘密":["不轻易说出口的私事"],"删除秘密":["旧条目"],"日程":{"早晨":"地点｜做什么","白天":"...","夜晚":"..."},"删除日程":["时段名"],"后台运行":"A→B→C"}}');
        lines.push('- 玩家不在场也要推进他们自己的计划；tick 写在本轮 ws_update 里。');
        lines.push('- 已知只保留最重要的 10 条以内；先检查旧已知，可以删、改、合并；重复/换说法的不写，旧的次要信息用删除已知删掉。');
        lines.push('- 秘密只记不轻易说出口的私事或往事，先检查旧秘密，可以删、改、合并，旧的用「删除秘密」列出来；没有就不写。');
        lines.push('- 日程按早晨 / 白天 / 夜晚三个时段写，各一句；没变就不写；要清掉的时段名列进「删除日程」。');
        lines.push('- 关键记忆严格用「【事件】→ 一句话记忆」，只记重大经验或关键印象；日常流水账不写。');
    }
    if (needWorldTick) {
        lines.push('- 本轮同时做世界 tick：只挑 1 个国家 + 1 个势力推进，优先长期没动作、与当前地区相邻的对象；不要每轮把所有国家/势力都写一遍。主动判断是否有必要新增国家/地区/势力，有必要就新增。');
        lines.push('- 顺带检查主线/支线：推进主线一步，完成/失败/新增 0–1 条支线（写 main / quests）。');
    }
    lines.push('- 合理化角色出场/相遇，不能凭空出现。');
    lines.push('</nekotools:tick>');

    let p = lines.join('\n');
    return applyPromptMode('tick', p);
}

/** 每轮只读快照：索引角色等级，不写回 */
function refreshSnapshots(bookName, book) {
    if (!bookName || !book || !book.entries) return;
    const idx = Object.values(book.entries).find(e => e && e.comment === INDEX_TITLE);
    rosterCache.set(bookName, idx ? parseIndex(idx.content).chars : []);
}

// ========== 世界模拟 2.0：玩家档案 / 声望 / 索引顶部事实 ==========

/** 在已加载的 book 对象里按条目名找条目（本轮 batch 直接复用，不额外读盘） */
function findBookEntry(book, title) {
    if (!book || !book.entries) return null;
    return Object.values(book.entries).find(e => e && e.comment === title) || null;
}

/** 从已加载的 book 读玩家档案；没有/坏数据按空档案处理 */
function readPlayerProfileFromBook(book) {
    const entry = findBookEntry(book, PLAYER_PROFILE_TITLE);
    if (!entry) return normalizePlayerProfile({});
    try {
        return normalizePlayerProfile(JSON.parse(entry.content));
    } catch (_) {
        return normalizePlayerProfile({});
    }
}

/** 只认字符串/数字，对象/数组当空串，避免声望写出 [object Object] */
function safeRepText(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

/** 声望增量里的一条成就（数组/对象/字符串都认） */
function toReputationAchievement(raw) {
    if (Array.isArray(raw)) {
        return { name: safeRepText(raw[0]), reason: safeRepText(raw[1]), note: safeRepText(raw[2]), known: safeRepText(raw[3]) };
    }
    if (raw && typeof raw === 'object') {
        return {
            name: safeRepText(raw['名称'] ?? raw.name),
            reason: safeRepText(raw['原因'] ?? raw.reason),
            note: safeRepText(raw['备注'] ?? raw.note),
            known: safeRepText(raw['谁知道'] ?? raw.known ?? raw.knownBy),
        };
    }
    return { name: safeRepText(raw), reason: '', note: '', known: '' };
}

/** 声望增量里的一条名声（数组/对象/字符串都认） */
function toReputationFame(raw) {
    if (Array.isArray(raw)) {
        const levelRaw = safeRepText(raw[1]);
        const reasonRaw = safeRepText(raw[2]);
        return {
            target: safeRepText(raw[0]),
            level: normalizeReputationLevel(levelRaw) || normalizeReputationLevel(reasonRaw),
            reason: reasonRaw || (normalizeReputationLevel(levelRaw) ? '' : levelRaw),
        };
    }
    if (raw && typeof raw === 'object') {
        const levelRaw = safeRepText(raw['等级'] ?? raw['看法'] ?? raw.level ?? raw.view);
        const reasonRaw = safeRepText(raw['原因'] ?? raw.reason);
        const level = normalizeReputationLevel(levelRaw) || normalizeReputationLevel(reasonRaw);
        return {
            target: safeRepText(raw['对象'] ?? raw['地区'] ?? raw['势力'] ?? raw.target ?? raw.name),
            level,
            reason: reasonRaw || (level ? '' : levelRaw),
        };
    }
    const parts = safeRepText(raw).split(/[｜|]/).map(s => s.trim());
    return { target: parts[0] || '', level: normalizeReputationLevel(parts[1] || ''), reason: parts.slice(2).join('｜') };
}

/** 声望条目里同一成就/名声只更新有值的字段，AI 少写字段时保留旧内容 */
function mergeReputationDelta(base, delta) {
    const src = delta && typeof delta === 'object' && !Array.isArray(delta) ? delta : {};
    const current = base && typeof base === 'object' ? base : {};
    const achievements = new Map();
    for (const a of Array.isArray(current.achievements) ? current.achievements : []) {
        if (a && a.name) achievements.set(a.name, { ...a });
    }
    const rawAchievements = Array.isArray(src['成就']) ? src['成就']
        : (Array.isArray(src.achievements) ? src.achievements : []);
    for (const raw of rawAchievements) {
        const a = toReputationAchievement(raw);
        if (!a.name) continue;
        const prev = achievements.get(a.name) || {};
        achievements.set(a.name, {
            name: a.name,
            reason: a.reason || prev.reason || '',
            note: a.note || prev.note || '',
            known: a.known || prev.known || '',
        });
    }

    const reputations = new Map();
    for (const r of Array.isArray(current.reputations) ? current.reputations : []) {
        if (r && r.target) reputations.set(r.target, { ...r });
    }
    const rawFame = Array.isArray(src['名声']) ? src['名声']
        : (Array.isArray(src.reputations) ? src.reputations
            : (src.fame && typeof src.fame === 'object' && !Array.isArray(src.fame) ? src.fame : []));
    for (const raw of rawFame) {
        const r = toReputationFame(raw);
        if (!r.target) continue;
        const prev = reputations.get(r.target) || {};
        const level = r.level || prev.level || '';
        const reason = r.reason || prev.reason || '';
        reputations.set(r.target, {
            target: r.target,
            level,
            reason,
            view: level ? (reason ? `${level}｜${reason}` : level) : (reason || prev.view || ''),
        });
    }

    return { achievements: [...achievements.values()], reputations: [...reputations.values()] };
}

/** 把 player / rep 增量写进内存中的 book（普通回合和手动请求更新共用） */
function writePlayerDeltaToBook(book, delta) {
    if (!book || !delta || typeof delta !== 'object' || Array.isArray(delta)) return false;
    const profile = mergePlayerProfile(readPlayerProfileFromBook(book), delta);
    stBridge.upsertEntryInBook(book, PLAYER_PROFILE_TITLE, JSON.stringify(profile, null, 2), {
        isConstant: true,
        extra: { disable: true, position: 0, order: 9998, key: [] },
    });
    return true;
}

function writeReputationDeltaToBook(book, delta) {
    if (!book || !delta || typeof delta !== 'object' || Array.isArray(delta)) return false;
    const repEntry = findBookEntry(book, REPUTATION_TITLE);
    const merged = mergeReputationDelta(
        parseReputationContent(repEntry ? repEntry.content : ''),
        delta,
    );
    const repNames = [
        ...merged.achievements.map(a => a.name),
        ...merged.reputations.map(r => r.target),
    ].filter(Boolean);
    let repKeys = deriveGreenKeys(repNames);
    if (!repKeys.length) {
        repKeys = [...new Set(repNames
            .map(n => String(n || '').replace(/[「」『』【】\[\]《》<>"'“”‘’\s]/g, '').trim())
            .filter(n => n.length >= 2 && n.length <= 6))].slice(0, 6);
    }
    stBridge.upsertEntryInBook(book, REPUTATION_TITLE, formatReputationContent(merged), {
        isConstant: false,
        keywords: repKeys,
        extra: { position: 0, depth: 0, order: 940 },
    });
    return true;
}

/** 磁盘上的角色条目是否已写死「死亡」——状态核查开启时跳过该角色本轮更新。
 * 只认状态整值（死亡/已死/身亡），避免「正在调查父亲的死亡」这类正常文案被误判冻结。 */
function characterIsDead(book, name) {
    const entry = findBookEntry(book, `角色·${name}`);
    if (!entry) return false;
    return /^\s*状态\s*[:：]\s*["'“”]?(?:已死亡|已死|死亡|身亡|已身亡)["'“”]?\s*$/m.test(String(entry.content || ''));
}

/** 索引里已经出现的角色，至少要有一条最小角色条目；T4 只限制详细字段，不是不记录 */
function reconcileRosterEntries(book, layer = 0) {
    if (!book || !book.entries) return 0;
    const idx = findBookEntry(book, INDEX_TITLE);
    const roster = idx ? parseIndex(idx.content).chars : [];
    const user = stBridge.getUserName();
    let changed = 0;
    for (const c of roster) {
        const name = String(c && c.name || '').trim();
        if (!name || (user && name === user)) continue;
        if (findBookEntry(book, `角色·${name}`)) continue;
        const content = formatCharacterYaml(name, {
            等级: String(c.tier || 'T4').trim(),
            位置: String(c.location || '').trim(),
            状态: '待补（索引有记录，详细档案尚未建立）',
            最近行动: String(c.action || '').trim(),
            更新于: layer > 0 ? `第 ${layer} 层` : '',
        });
        stBridge.upsertEntryInBook(book, `角色·${name}`, content, {
            isConstant: false,
            keywords: characterKeys(name, content),
            extra: { position: 0, depth: 0, order: 860 },
        });
        changed++;
    }
    return changed;
}

/** 批量写盘前，把索引里悬空的角色补成最小条目 */
function auditBookStructure(bookName, book, layer = 0) {
    const fixed = reconcileRosterEntries(book, layer);
    if (fixed) console.log(`[worldsim] 补建 ${fixed} 个最小角色条目（索引已有名字）`);
    return fixed;
}

/**
 * 对外：重建索引顶部事实块（TOOL 保存玩家档案/声望后调用，让下一轮注入的摘要立刻更新）。
 * 不传 bookName 时用当前追踪档；失败不影响主流程。
 */
export async function refreshIndexHeader(bookName = '') {
    const name = bookName || getLorebookName();
    if (!name) return false;
    try {
        const book = await stBridge.loadWorldInfoAsync(name, true);
        if (!book || !book.entries) return false;
        // 在场行来自 rosterCache；保存玩家档案/声望前先按最新书刷新，避免写到旧在场或把在场行清掉
        refreshSnapshots(name, book);
        const fixedEntries = auditBookStructure(name, book, Number((getSlotClock(name) || {}).layer) || 0);
        if (fixedEntries) {
            await stBridge.persistLorebook(name, book);
        }
        const header = buildIndexHeader(name, book);
        return await refreshBriefs(name, null, header);
    } catch (e) {
        console.warn('[worldsim] 重建索引顶部事实失败', e);
        return false;
    }
}

/** 索引里的声望摘要：只放成就名/名声对象 + 成就条数，控制 token */
function buildReputationLine(book) {
    const entry = findBookEntry(book, REPUTATION_TITLE);
    const rep = parseReputationContent(entry ? entry.content : '');
    const names = [
        ...rep.achievements.map(a => a.name).filter(Boolean).slice(0, 4),
        ...rep.reputations.filter(r => r.target).slice(0, 3).map(r => r.level ? `${r.target}：${r.level}` : r.target),
    ];
    return `${names.join('、') || '暂无'}（成就 ${rep.achievements.length} 条）`;
}

/**
 * 索引顶部事实块：只在对应开关开启时生成。
 * 状态核查 → 时间/地点/在场 + 1 天内到期或已过期的支线；个人信息 → 玩家摘要；声望 → 声望摘要。
 */
function indexHeaderEnabled() {
    return settings.enableStateCheck === true
        || settings.enablePlayerPanel === true
        || settings.enableReputation === true;
}

/** 程序侧能确定的结构问题：地点对不上、城市没地点、死者仍在场 */
function auditWorldWarnings(bookName, book) {
    if (!book || !book.entries) return [];
    const out = [];
    const clock = getSlotClock(bookName) || {};
    const place = String(clock.place || '').trim();
    const map = parseMap((findBookEntry(book, MAP_TITLE) || {}).content || '');
    const sites = Object.values(map.sites || {}).flatMap(list => Object.keys(list || {}));
    if (place && sites.length && !sites.some(site => place.includes(site) || site.includes(place))) {
        out.push(`地点不在图：${place}`);
    }
    const emptyCities = [];
    for (const cities of Object.values(map.cities || {})) {
        for (const city of Object.keys(cities || {})) {
            if (!Object.keys((map.sites || {})[city] || {}).length) emptyCities.push(city);
        }
    }
    if (emptyCities.length) out.push(`待补地点：${emptyCities.slice(0, 2).join('、')}`);
    if (place) {
        for (const c of rosterCache.get(bookName) || []) {
            if (!c || String(c.location || '').trim() !== place) continue;
            if (characterIsDead(book, c.name)) out.push(`已死亡仍在场：${c.name}`);
        }
    }
    return out;
}

function buildIndexHeader(bookName, book) {
    if (!indexHeaderEnabled()) return '';
    const useState = settings.enableStateCheck === true;
    const usePlayer = settings.enablePlayerPanel === true;
    const useRep = settings.enableReputation === true;

    const clock = getSlotClock(bookName) || {};
    const present = [];
    const warnings = [];

    const audit = auditWorldWarnings(bookName, book);
    if (audit.length) warnings.push(...audit.slice(0, 3));

    if (useState) {
        const place = String(clock.place || '').trim();
        if (place) {
            for (const c of rosterCache.get(bookName) || []) {
                if (!c || String(c.location || '').trim() !== place) continue;
                const tier = String(c.tier || '').trim();
                present.push(tier ? `${c.name}(${tier})` : String(c.name || ''));
                if (present.length >= 6) break;
            }
        }
        const today = parseGameDate(clock.time || '');
        if (today) {
            const questEntry = findBookEntry(book, '支线');
            const quests = parseQuests(questEntry ? questEntry.content : '');
            for (const [name, value] of Object.entries(quests)) {
                const quest = parseQuestValue(value);
                if (!quest.deadline) continue;
                if (/^(已)?(完成|成功|达成|解决|失败|过期|放弃|取消|失效)/.test(String(quest.status || '').trim())) continue;
                const deadline = parseGameDate(quest.deadline);
                if (!deadline) continue;
                const left = daysBetween(today, deadline);
                if (left > 1) continue;
                warnings.push(left < 0 ? `${name}（已过期 ${quest.deadline}）` : `${name}（${quest.deadline}）`);
                if (warnings.length >= 3) break;
            }
        }
    }

    const playerLine = usePlayer ? formatPlayerSummary(readPlayerProfileFromBook(book)) : '';
    const repLine = useRep ? `【声望】${buildReputationLine(book)}` : '';
    const reminders = warnings.length ? [`到期：${warnings.join('、')}`] : [];
    return formatIndexHeader({ time: clock.time, place: clock.place, present, warnings: reminders, playerLine, repLine });
}

/** 开局地图生成：从世界书地点出发，补全周边可探索地点 */
function buildMapGenesisPrompt(bookName = '') {
    const tagOpen = '<nekotools:mapgen>';
    const tagClose = '</nekotools:mapgen>';
    const clock = bookName ? getSlotClock(bookName) : null;
    const here = clock && clock.place ? `当前地点：${clock.place}。` : '';
    let p = `${tagOpen}
【开局地图生成】${here}从世界书已有地点出发，总结当前已知地点，并合理推演周边地点，输出 "map"：
{
  "regions": {"区域/国家名": "方位：西｜类型：王国｜一句话描述"},
  "cities": {"区域名": {"城市名": "方位：中｜类型：都城｜一句话描述"}},
  "sites": {"城市名": {"地点名": "方位：南｜类型：街区｜出口：A、B｜路程：A=1天、B=10分钟｜可交互：...｜常驻：..."}}
}
- 2–3 个大地图区域（国家/地区），每个区域 1–2 个中地图城市，每个城市 3–5 个小地点。这只是开局规模，不是世界上限：之后正文出现/提到新的国家、地区、城市或地点，继续用 add 新增，不要因为已有几个就停止扩展。
- 方位用 北/南/东/西/中/东北/西北/东南/西南；同一层的地点要分散开，不要全挤在中间。
- **地点之间必须写路程**：出口：A、B｜路程：A=1天、B=10分钟；时间从当前地点出发计算；没有路程的出口视为不可靠。
- 路程用「分钟 / 小时 / 天」，必须符合世界观（步行、马车、船等）；同一段路不要来回不一致。
- 必须包含主角当前地点，且它在某个城市下；地点之间用出口互相连接。
- **地点名全局唯一，不要重名**；不同城市的同名地点请用“城市·地点”区分。
- 先复用世界书里出现过的地名，不要造与设定冲突的地方。
${tagClose}`;
    return applyPromptMode('map', p);
}

/** 每轮的地图增量契约 */
function buildMapPrompt() {
    let p = `<nekotools:track.map>
【地图】JSON 字段 "map":
{
  "regions": {"区域/国家名": "方位：西｜类型｜一句话"},
  "cities": {"区域名": {"城市名": "方位：中｜类型｜一句话"}},
  "sites": {"城市名": {"地点名": "方位：南｜类型｜出口：A、B｜路程：A=1天、B=10分钟｜可交互：...｜常驻：..."}},
  "del": {"regions": ["..."], "cities": ["..."], "sites": ["..."]}
}
只写本轮新出现/变化的地点；当前地点由插件自动写。不设地点数量上限：剧情走到新国家、新城市、新地区，就继续新增，不要因为已有几个地点就停止扩展。如果当前城市已在地图里、但小地点少于 4 个，本轮补 1–2 个周边地点。方位用 北/南/东/西/中/东北/西北/东南/西南，同层要分散。地点名**全局唯一**，不要重名；重名用“城市·地点”区分。地点名要能在正文里出现，且位置必须使用这里的小地点名。
**每个出口都要有路程**：出口：A、B｜路程：A=1天、B=10分钟；时间从本地出发；角色移动、NPC 赶来、支线赶期限都以这个为准。
</nekotools:track.map>`;
    return p;
}

/** 扫一遍书，判断地图是否已有足够地点 */
function markMapReady(bookName, book) {
    if (!bookName) return;
    const entry = book && book.entries
        ? Object.values(book.entries).find(e => e && e.comment === MAP_TITLE)
        : null;
    const data = entry ? parseMap(entry.content) : null;
    const ready = mapHasStructure(data);
    mapReady.set(bookName, ready);
    if (ready) mapTries.delete(bookName);
}

const TODO_TITLE = '可办事项';

function formatTodoContent(todos) {
    const list = Array.isArray(todos) ? todos : [];
    const lines = [];
    for (const t of list) {
        if (!t) continue;
        const title = String(t['标题'] || t.title || '').trim();
        if (!title) continue;
        const place = String(t['地点'] || t.place || '').trim();
        const body = String(t['内容'] || t.desc || '').trim();
        const who = String(t['相关人'] || t.npc || '').trim();
        lines.push(`- ${title}｜${place || '当前地点'}｜${body || '看看会发生什么'}${who ? '｜' + who : ''}`);
        if (lines.length >= 6) break;
    }
    return lines.join('\n') || '（暂无）';
}

async function applyTodos(bookName, todos) {
    if (!bookName || todos === undefined) return;
    await stBridge.updateEntry(bookName, TODO_TITLE, formatTodoContent(todos), true, [], {
        position: 0, depth: 0, order: 815
    });
}

/** 开局主线/支线生成 */
function buildQuestGenesisPrompt() {
    const tagOpen = '<nekotools:questgen>';
    const tagClose = '</nekotools:questgen>';
    let p = `${tagOpen}
【开局主线生成】基于角色卡、世界书设定、用户角色，生成本局的长期主线 + 2 条支线，必须写在本轮 ws_update 的 JSON 里：
"main": {"标题": "...", "目标": "...", "阶段": "开局", "进度": 0, "失败代价": "...", "下一步": "..."}
"quests": {"add": {"支线名": "类型｜目标｜状态｜期限｜失败条件｜钩子｜地点｜下一步"}}
- 主线必须是能长期推进的目标，由世界和 NPC 推动，**不要让玩家做选择**。
- 支线要能在当前地区自然触发，和 NPC/势力/新闻有关。
- 支线「期限」必须写绝对日期（如 2009年11月05日），没有期限写“无”；「失败条件」一句话写清怎样算失败。期限已过且状态未完成、或状态写失败的支线，插件会自动删除。
${tagClose}`;
    return applyPromptMode('quest', p);
}

/** 每轮的主线/支线增量契约 */
function buildQuestPrompt() {
    return `<nekotools:track.quest>
【主线】JSON 字段 "main": {"标题":"...","目标":"...","阶段":"...","进度":0-100,"失败代价":"...","下一步":"..."}
- 只写本轮变化的字段；主线要自动推进，通常结合世界书给予一个重要目标，或者用户在剧情中表现出想做的大事。
- 进度限速：阶段没变时每轮最多 +5；只有阶段目标真正达成或发生重大事件才换阶段，换阶段当轮最多 +20；不要一条回复直接跳完主线。
- 这里只维护长期目标/阶段/进度，不写本轮三种走向或概率。
【支线】JSON 字段 "quests": {"add": {"支线名":"类型｜目标｜状态｜期限｜失败条件｜钩子｜地点｜下一步"}, "del": ["支线名"]}
- 只写新增/完成/失败/删除的支线；这里只维护支线状态，不写本轮短期走向。
- 支线是与主线相关的延伸任务。可以自然生成新的支线，但不要围着玩家转。
- 支线名要具体（2-8 字，用目标/物件/地点），不要写“XX疑云、XX寻踪”这种抽象名。
- 「期限」写绝对日期（如 2009年11月05日），没有期限写“无”。
- 「失败条件」一句话写清怎样算失败。期限已过且状态未完成、或状态写失败的支线，插件会自动删除。
- 支线期限要和地图路程一致：如果从当前地点赶过去需要的时间已经超过期限，就不能写成“来得及”。
【可办事项】JSON 字段 "todos": [{"标题":"...","地点":"地图小地点","内容":"...","相关人":"..."}]
- 写 2–4 条“现在附近可以做的有趣新鲜事”：街头小事、临时邀约、可打听的传闻、顺手能帮的忙、值得去看一眼的异动。
- 这不是主线/支线，也不是任务系统或委托；不要写成“去某地接任务”，不要重复主线支线目标。
- 每轮重写整张列表；已经做过、过期、离开当前地点或不再有趣的事直接删掉；没有就输出空数组。
</nekotools:track.quest>`;
}

function markQuestReady(bookName, book) {
    if (!bookName) return;
    const entry = book && book.entries
        ? Object.values(book.entries).find(e => e && e.comment === '主线')
        : null;
    const main = entry ? parseMain(entry.content) : {};
    const ready = mainHasContent(main);
    questReady.set(bookName, ready);
    if (ready) questTries.delete(bookName);
}

/** 把主线进度记到 slotMeta，存档列表能显示「主线 37%」 */
function rememberMainProgress(bookName, main) {
    if (!bookName || !main) return;
    try {
        const all = coreSettings.get('worldsim') || {};
        const slotMeta = { ...(all.slotMeta || {}) };
        slotMeta[bookName] = {
            ...(slotMeta[bookName] || {}),
            mainProgress: Number(main['进度']) || 0,
            mainTitle: main['标题'] || '',
        };
        coreSettings.set('worldsim', { slotMeta });
    } catch (_) {}
}

/** 记录大总结覆盖到第几层：下次大总结只从这之后开始 */
function rememberBigSummaryLayer(bookName, layer) {
    if (!bookName) return;
    try {
        setSlotMeta(bookName, { bigSummaryLayer: Math.max(0, Number(layer) || 0) });
    } catch (_) {}
}

/**
 * 大总结落地后，把已经被它盖过的小总结压成占位。
 * 必须走 upsertEntryInBook 把「小总结」记进本轮的 dirtyTitles，
 * 否则批量写盘时只搬脏名单里的条目，这里的压缩会被重读的旧书盖回去。
 */
function compressSmallSummary(book) {
    if (!book || !book.entries) return;
    for (const entry of Object.values(book.entries)) {
        if (!entry || entry.comment !== '小总结') continue;
        if (entry.content === '（已浓缩入大总结）') continue;
        stBridge.upsertEntryInBook(book, '小总结', '（已浓缩入大总结）', {
            isConstant: true,
            extra: { position: 4, depth: 999, order: 999, role: 2, insertion_order: 999 },
        });
    }
}

function countAiMessages(chat) {
    return (Array.isArray(chat) ? chat : []).filter(m => m && !m.is_user && (
        !m.is_system
        || m.extra?.nekotool_hidden_by_plugin
        || m.extra?.nekotool_user_hidden
    )).length;
}

/** 大总结按「离上次响过的地方满一个上限」触发，迟了也会补上来 */
export function bigSummaryDue(bookName, layerCount) {
    if (!settings.enableBigSummary) return false;
    const limit = Number(settings.bigSummaryLimit) || 0;
    if (!bookName || limit <= 0 || layerCount <= 0) return false;
    let lastAt = 0;
    try { lastAt = Number(getSlotMeta(bookName).bigSummaryTotal) || 0; } catch (_) {}
    return layerCount - lastAt >= limit;
}

function rememberBigSummaryAt(bookName, layerCount) {
    if (!bookName) return;
    try {
        setSlotMeta(bookName, { bigSummaryTotal: Math.max(0, Number(layerCount) || 0) });
    } catch (_) {}
}

function markWorldReady(bookName, book) {
    if (!bookName) return;
    const data = book && book.entries ? readWorldData(book) : null;
    const hasWorld = worldHasStructure(data);
    worldReady.set(bookName, hasWorld);
    if (hasWorld) genesisTries.delete(bookName);
}
// 仅内存记录，用于识别「换了会话」，不持久化
let lastChatId = null;
// 上一次已应用的更新快照：重 roll / 删除时回滚
let lastAppliedUpdate = null;
// 本轮生成类型（normal/regenerate/swipe/continue…），由 GENERATION_STARTED 记录；
// swipe/continue 是就地改最后一条消息，层号不能 +1。
let lastGenerationType = '';

// 聊天 ⇄ 存档绑定：chat_metadata 里存当前聊天绑定的追踪书
const CHAT_SLOT_KEY = 'nekotool_slot';
// 回滚快照也存进聊天 metadata，刷新页面后还能回退
const CHAT_UNDO_KEY = 'nekotool_undo';

function chatMeta() {
    try { return stBridge.getContext().chatMetadata || null; } catch (_) { return null; }
}
function saveChatMeta() {
    try {
        const ctx = stBridge.getContext();
        if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
        else if (typeof ctx.saveMetadata === 'function') ctx.saveMetadata();
    } catch (_) {}
}
async function saveChatMetaNow() {
    try {
        const ctx = stBridge.getContext();
        if (typeof ctx.saveMetadata === 'function') await ctx.saveMetadata();
        else if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
    } catch (_) {}
}
function persistUndo(undo) {
    const md = chatMeta();
    if (!md) return;
    if (undo) md[CHAT_UNDO_KEY] = undo;
    else delete md[CHAT_UNDO_KEY];
    saveChatMeta();
}
function readUndo() {
    const md = chatMeta();
    const u = md && md[CHAT_UNDO_KEY];
    return u && typeof u === 'object' ? u : null;
}

/**
 * 每段聊天对应自己的追踪书：
 * - 已绑定过 → 切回它那一本
 * - 没绑定、但聊天里已经有内容（老聊天迁移）→ 沿用当前活动档并记下绑定
 * - 没绑定、只有开场白/空聊天（新聊天）→ 自动开下一档
 */
let bindChatChain = Promise.resolve();
const chatSlotMemo = new Map();

/** 串行执行：CHAT_CHANGED 连着来几次时，不能让它们各自开出一本新书 */
function bindChatBook(fallbackName) {
    bindChatChain = bindChatChain
        .then(() => bindChatBookInner(fallbackName))
        .catch(() => fallbackName);
    return bindChatChain;
}

async function bindChatBookInner(fallbackName) {
    const ctx = stBridge.getContext();
    const md = ctx.chatMetadata;
    if (!md) return fallbackName;
    const cid = ctx.chatId ?? null;
    let bound = typeof md[CHAT_SLOT_KEY] === 'string' ? md[CHAT_SLOT_KEY] : '';
    if (!bound && cid && chatSlotMemo.has(cid)) bound = chatSlotMemo.get(cid) || '';
    if (bound && !(await stBridge.bookExists(bound))) bound = '';
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    if (!bound) {
        if (chat.length > 1 && fallbackName && await stBridge.bookExists(fallbackName)) {
            bound = fallbackName;
        } else {
            try {
                const created = await createSlot();
                bound = created && created.name ? created.name : '';
            } catch (e) {
                console.warn('[worldsim] 新聊天自动开档失败', e);
            }
        }
    }
    if (!bound) return fallbackName;
    md[CHAT_SLOT_KEY] = bound;
    if (cid) chatSlotMemo.set(cid, bound);
    if (!stBridge.isGloballyActivated(bound)) {
        await stBridge.mountGlobalWorldbook(bound, true);
    }
    if (bound !== fallbackName) await stBridge.deactivateStaleAutoBooks(bound);
    saveChatMeta();
    // 立刻写盘一次：不能等它五秒后自己写，等她刷新页面时这个绑定就没了
    await saveChatMetaNow();
    return bound;
}

const CHAT_VERSIONS_KEY = 'nekotool_versions';
const MAX_CHAT_VERSIONS = 120;

function readVersions() {
    const md = chatMeta();
    const v = md && md[CHAT_VERSIONS_KEY];
    return v && Array.isArray(v.entries) ? v : null;
}
function saveVersions(v) {
    const md = chatMeta();
    if (!md) return;
    if (v) md[CHAT_VERSIONS_KEY] = v;
    else delete md[CHAT_VERSIONS_KEY];
    saveChatMeta();
}

/** 一轮前后世界书的差异：只记改过的条目（before 是旧条目整条；本轮新增的记 null） */
export function buildBookDiff(preBook, postBook) {
    const toMap = (b) => {
        const m = new Map();
        for (const e of Object.values((b && b.entries) || {})) {
            if (e && e.comment) m.set(e.comment, e);
        }
        return m;
    };
    const pre = toMap(preBook), post = toMap(postBook);
    const diff = [];
    for (const [c, e] of pre) {
        const n = post.get(c);
        if (!n || n.content !== e.content || n.disable !== e.disable || n.constant !== e.constant) {
            // 正文变了：只存行级增量（before 里不带 content，回滚时拿当前正文反推）
            if (n && n.content !== e.content) {
                const ops = lineOps(e.content || '', n.content || '');
                if (ops) {
                    const before = JSON.parse(JSON.stringify(e));
                    delete before.content;
                    diff.push({ comment: c, before, contentOps: ops });
                    continue;
                }
            }
            diff.push({ comment: c, before: JSON.parse(JSON.stringify(e)) });
        }
    }
    for (const c of post.keys()) {
        if (!pre.has(c)) diff.push({ comment: c, before: null });
    }
    return diff;
}

export function applyBookDiffInPlace(book, diff) {
    if (!book || !book.entries) return;
    for (const item of diff || []) {
        let curKey = null, cur = null;
        for (const [k, v] of Object.entries(book.entries)) {
            if (v && v.comment === item.comment) { curKey = k; cur = v; break; }
        }
        if (item.before) {
            const copy = JSON.parse(JSON.stringify(item.before));
            if (Array.isArray(item.contentOps)) {
                // 新格式：before 里没存正文，拿当前正文把这一层的改动反推回去
                if (!cur) continue;
                copy.content = undoLineOps(cur.content || '', item.contentOps);
            }
            if (curKey !== null) book.entries[curKey] = copy;
            else {
                let uid = String(copy.uid || (Date.now().toString() + Math.floor(Math.random() * 1000)));
                while (book.entries[uid]) uid = Date.now().toString() + Math.floor(Math.random() * 100000);
                copy.uid = uid;
                book.entries[uid] = copy;
            }
        } else if (curKey !== null) {
            delete book.entries[curKey];
        }
    }
}


/** 代号表：条目名 → 数字代号，跨层共用；新层只写代号，不再重复条目名 */
function ensureCatalog(v) {
    if (!Array.isArray(v.catalog)) v.catalog = [];
    return v.catalog;
}
function catalogCode(v, comment) {
    const cat = ensureCatalog(v);
    let i = cat.indexOf(comment);
    if (i < 0) { cat.push(comment); i = cat.length - 1; }
    return i;
}
function findEntryByComment(book, comment) {
    for (const e of Object.values((book && book.entries) || {})) {
        if (e && e.comment === comment) return e;
    }
    return null;
}

/** 把旧式版本表（每层带整份 before 的 diff）一次性压成代号+增量；需要当前世界书作最后状态 */
function migrateLegacyVersions(v, book) {
    if (!v || !Array.isArray(v.entries)) return false;
    if (!v.entries.some(e => e && Array.isArray(e.diff))) return false;
    ensureCatalog(v);
    const after = new Map();
    for (const e of Object.values((book && book.entries) || {})) {
        if (e && e.comment) after.set(e.comment, e);
    }
    for (let i = v.entries.length - 1; i >= 0; i--) {
        const ent = v.entries[i];
        if (!ent) continue;
        if (Array.isArray(ent.diff)) {
            const d = {};
            for (const item of ent.diff) {
                if (!item) continue;
                const ci = catalogCode(v, item.comment);
                if (!item.before) {
                    d[ci] = { add: 1 };
                    after.delete(item.comment);
                    continue;
                }
                const n = after.get(item.comment);
                if (!n) {
                    d[ci] = { full: item.before };
                    after.set(item.comment, item.before);
                    continue;
                }
                let ops = Array.isArray(item.contentOps) ? item.contentOps : null;
                if (!ops && typeof item.before.content === 'string' && item.before.content !== n.content) {
                    ops = lineOps(item.before.content, n.content || '');
                }
                if (!ops && item.before.content !== n.content) {
                    d[ci] = { full: item.before };
                    after.set(item.comment, item.before);
                    continue;
                }
                const val = {};
                if (ops) val.ops = ops;
                const attrs = {};
                for (const k of Object.keys(item.before)) {
                    if (k === 'content') continue;
                    if (JSON.stringify(item.before[k]) !== JSON.stringify(n[k])) attrs[k] = item.before[k];
                }
                if (Object.keys(attrs).length) val.attrs = attrs;
                if (Object.keys(val).length) d[ci] = val;
                after.set(item.comment, item.before);
            }
            ent.d = d;
            delete ent.diff;
            continue;
        }
        if (ent.d && typeof ent.d === 'object') {
            // 已经是新格式的层：把 after 倒推回这一层之前，供更早的旧层使用
            for (const [ci, val] of Object.entries(ent.d)) {
                const comment = v.catalog[Number(ci)];
                if (!comment || !val) continue;
                if (val.add) { after.delete(comment); continue; }
                if (val.full) { after.set(comment, val.full); continue; }
                const cur = after.get(comment);
                if (!cur) continue;
                const prev = JSON.parse(JSON.stringify(cur));
                if (Array.isArray(val.ops)) prev.content = undoLineOps(cur.content || '', val.ops);
                if (val.attrs && typeof val.attrs === 'object') Object.assign(prev, val.attrs);
                after.set(comment, prev);
            }
        }
    }
    return true;
}

/** 把一轮的 diff 压成 { 代号: {ops?, attrs?, add?, full?} } */
function encodeCompactDiff(diff, postBook, v) {
    const d = {};
    for (const item of diff || []) {
        if (!item) continue;
        const ci = catalogCode(v, item.comment);
        if (!item.before) { d[ci] = { add: 1 }; continue; }
        const n = findEntryByComment(postBook, item.comment);
        if (!n) { d[ci] = { full: item.before }; continue; }
        const val = {};
        if (Array.isArray(item.contentOps)) {
            val.ops = item.contentOps;
        } else if (typeof item.before.content === 'string' && item.before.content !== n.content) {
            const ops = lineOps(item.before.content, n.content || '');
            if (!ops) { d[ci] = { full: item.before }; continue; }
            val.ops = ops;
        }
        const attrs = {};
        for (const k of Object.keys(item.before)) {
            if (k === 'content') continue;
            if (JSON.stringify(item.before[k]) !== JSON.stringify(n[k])) attrs[k] = item.before[k];
        }
        if (Object.keys(attrs).length) val.attrs = attrs;
        if (Object.keys(val).length) d[ci] = val;
    }
    return d;
}

/** 回滚用：把 { 代号: ... } 按代号表还原到当前书上 */
function applyCompactDiff(book, d, catalog) {
    if (!book || !book.entries || !d) return;
    for (const [ci, val] of Object.entries(d)) {
        const comment = catalog && catalog[Number(ci)];
        if (!comment || !val) continue;
        let curKey = null, cur = null;
        for (const [k, e] of Object.entries(book.entries)) {
            if (e && e.comment === comment) { curKey = k; cur = e; break; }
        }
        if (val.add) { if (curKey !== null) delete book.entries[curKey]; continue; }
        if (val.full) {
            const copy = JSON.parse(JSON.stringify(val.full));
            if (curKey !== null) book.entries[curKey] = copy;
            else {
                let uid = String(copy.uid || (Date.now().toString() + Math.floor(Math.random() * 1000)));
                while (book.entries[uid]) uid = Date.now().toString() + Math.floor(Math.random() * 100000);
                copy.uid = uid;
                book.entries[uid] = copy;
            }
            continue;
        }
        if (curKey === null || !cur) continue;
        const copy = JSON.parse(JSON.stringify(cur));
        if (Array.isArray(val.ops)) copy.content = undoLineOps(cur.content || '', val.ops);
        if (val.attrs && typeof val.attrs === 'object') Object.assign(copy, val.attrs);
        book.entries[curKey] = copy;
    }
}

function versionAliveDates() {
    const chat = stBridge.getContext().chat || [];
    const alive = new Set();
    for (const m of chat) if (m && m.send_date) alive.add(String(m.send_date));
    return alive;
}

/** 版本表尾部：那些消息已经不在聊天里的版本，应当已经被回滚/作废，切掉 */
function pruneDeadTailVersions() {
    const v = readVersions();
    if (!v || !v.entries.length) return;
    const alive = versionAliveDates();
    let cut = v.entries.length;
    while (cut > 0) {
        const sd = String(v.entries[cut - 1].sendDate || '');
        if (!sd || alive.has(sd)) break;
        cut--;
    }
    if (cut !== v.entries.length) {
        v.entries.length = cut;
        saveVersions(v.entries.length ? v : null);
    }
}

/** 重 roll / swipe 前：最后一条回复即将重写，它那一层的版本要先摘掉 */
const MAX_CHAT_VERSION_BYTES = 1200 * 1000;

/** 条数多的同时，整份数据也别太大：超了就丢最旧的，最近的楼层留着 */
function trimVersionsByBudget(v) {
    if (v.entries.length > MAX_CHAT_VERSIONS) v.entries.splice(0, v.entries.length - MAX_CHAT_VERSIONS);
    let total = 0, keepFrom = 0;
    for (let i = v.entries.length - 1; i >= 0; i--) {
        let len = 0;
        try { len = JSON.stringify(v.entries[i]).length; } catch (_) {}
        total += len;
        if (total > MAX_CHAT_VERSION_BYTES && i < v.entries.length - 1) { keepFrom = i + 1; break; }
        keepFrom = i;
    }
    if (keepFrom > 0) v.entries.splice(0, keepFrom);
}

/** 本轮结束后，把「回复这一楼前后的差异」记进聊天 metadata，供删楼时按楼层回退 */
async function recordBookVersion({ bookName, replyLayer, chatId, preBook, postBook: readyPost }) {
    try {
        const ctx = stBridge.getContext();
        if ((ctx.chatId ?? null) !== (chatId ?? null)) return;
        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        const msg = chat[replyLayer - 1];
        if (!msg) return;
        // 刚落盘的 batch 书先用着，省掉再向服务器读一整本
        const postBook = readyPost && readyPost.entries
            ? readyPost
            : await stBridge.loadWorldInfoAsync(bookName, true);
        if (!postBook || !postBook.entries) return;
        const diff = buildBookDiff(preBook, postBook);
        if (!diff.length) return;
        const sendDate = String(msg.send_date || '');
        const key = sendDate || ('layer:' + replyLayer);
        let v = readVersions();
        if (!v || v.book !== bookName) v = { book: bookName, entries: [] };
        ensureCatalog(v);
        migrateLegacyVersions(v, postBook);
        const d = encodeCompactDiff(diff, postBook, v);
        if (!Object.keys(d).length) return;
        // 版本表里已经不在聊天里的旧消息：它们之后的状态不可信，从最早那条起切掉
        const alive = versionAliveDates();
        if (v.entries.length) {
            const firstDead = v.entries.findIndex(x => x && x.sendDate && !alive.has(String(x.sendDate)));
            if (firstDead >= 0) v.entries.length = Math.min(v.entries.length, firstDead);
        }
        // 同一消息重新生成：从这一条开始重记，后面旧的层层作废
        const same = sendDate ? v.entries.findIndex(x => x && String(x.sendDate || '') === sendDate) : -1;
        if (same >= 0) v.entries.length = same;
        v.entries.push({
            key, sendDate, layer: replyLayer, d,
            clockBefore: getSlotClock(bookName), at: Date.now(),
        });
        trimVersionsByBudget(v);
        saveVersions(v);
        try { msg.extra = msg.extra || {}; msg.extra.nekotool_ver = key; } catch (_) {}
    } catch (e) {
        console.warn('[worldsim] 记录世界书版本失败', e);
    }
}

/**
 * 删楼回退：拿当前聊天里还在的消息和版本表对账。
 * 最早一条「版本表里有、聊天里已经没有」的回复，就是被删掉的最早一层；
 * 把它的 diff 逆回去，并把那一层之后的版本全部丢掉。
 */
/** 把版本表第 idx 层之前的状态逆回来，并把 idx 及之后的版本丢掉 */
async function applyVersionRollback(v, idx) {
    const target = v.entries[idx];
    if (!target || !(await stBridge.bookExists(v.book))) return false;
    const book = await stBridge.loadWorldInfoAsync(v.book, true);
    if (!book || !book.entries) return false;
    // 2026-12-31 20:57：一次删掉好几层时，旧代码只逆回最早那一层的 diff，
    // 后面几层的改动还留在世界书里，看着就是「回退不干净」。从最后一层往前逐条逆。
    for (let i = v.entries.length - 1; i >= idx; i--) {
        const e = v.entries[i];
        if (!e) continue;
        if (e.d && typeof e.d === 'object') applyCompactDiff(book, e.d, Array.isArray(v.catalog) ? v.catalog : []);
        else if (Array.isArray(e.diff)) applyBookDiffInPlace(book, e.diff);
    }
    await stBridge._writeBook(v.book, book);
    if (target.clockBefore !== undefined) {
        setSlotClock(v.book, target.clockBefore || null);
        try { window.dispatchEvent(new CustomEvent('nekotool:clock-changed')); } catch (_) {}
    }
    const jump = coreSettings.get('worldsim').clockJump;
    if (jump && jump.book === v.book) {
        coreSettings.set('worldsim', { clockJump: null });
        try { window.dispatchEvent(new CustomEvent('nekotool:clock-jump')); } catch (_) {}
    }
    v.entries = v.entries.slice(0, idx);
    saveVersions(v.entries.length ? v : null);
    lastAppliedUpdate = null;
    persistUndo(null);
    console.log('[worldsim] 已回滚到楼前（第 ' + (target.layer || '?') + ' 层）');
    return true;
}

/**
 * 删楼回退：拿当前聊天里还在的消息和版本表对账。
 * 最早一条「版本表里有、聊天里已经没有」的回复，就是被删掉的最早一层；
 * 把它的 diff 逆回去，并把那一层之后的版本全部丢掉。
 */
async function rollbackDeletedVersion() {
    const ctx = stBridge.getContext();
    const v = readVersions();
    if (!v || !v.book || !v.entries.length) return false;
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const alive = new Set();
    for (const m of chat) if (m && m.send_date) alive.add(String(m.send_date));
    const idx = v.entries.findIndex(x => x && x.sendDate && !alive.has(String(x.sendDate)));
    if (idx < 0) return false;
    return await applyVersionRollback(v, idx);
}

/**
 * 重 roll / swipe 的回退（刷新页面后内存快照没了也认）：
 * 先按最后一条 AI 回复的 send_date 找它那一层版本，找不到再按「已经不在聊天里」找。
 */
async function rollbackVersionForLastReply() {
    const ctx = stBridge.getContext();
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const v = readVersions();
    if (!v || !v.book || !v.entries.length) return false;
    let last = null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system) { last = m; break; }
    }
    const sd = last && last.send_date ? String(last.send_date) : '';
    let idx = sd ? v.entries.findIndex(x => x && String(x.sendDate || '') === sd) : -1;
    if (idx < 0) {
        const alive = new Set(chat.map(m => (m && m.send_date) ? String(m.send_date) : '').filter(Boolean));
        idx = v.entries.findIndex(x => x && x.sendDate && !alive.has(String(x.sendDate)));
    }
    if (idx < 0) return false;
    return await applyVersionRollback(v, idx);
}

function cloneBook(book) {
    try {
        return JSON.parse(JSON.stringify(book));
    } catch (e) {
        console.warn('[worldsim] 快照失败', e);
        return null;
    }
}

async function restoreLastApplied(reason) {
    if (!lastAppliedUpdate && reason === '重新生成') {
        if (await rollbackVersionForLastReply()) return true;
    }
    if (!lastAppliedUpdate) lastAppliedUpdate = readUndo();
    if (!lastAppliedUpdate || typeof lastAppliedUpdate !== 'object') return false;
    const ctx = stBridge.getContext();
    if (lastAppliedUpdate.chatId !== (ctx.chatId ?? null)) {
        lastAppliedUpdate = null;
        persistUndo(null);
        return false;
    }
    try {
        // 删档后重 roll：旧快照不能把已删除的书写回来
        if (!(await stBridge.bookExists(lastAppliedUpdate.bookName))) {
            console.warn('[worldsim] 追踪书已删除，丢弃回滚快照');
            lastAppliedUpdate = null;
            persistUndo(null);
            return false;
        }
        await stBridge._writeBook(lastAppliedUpdate.bookName, lastAppliedUpdate.pre);
        // 时钟也回滚到本轮之前（时钟只存设置，不写世界书）
        if (lastAppliedUpdate.clockBefore !== undefined) {
            setSlotClock(lastAppliedUpdate.bookName, lastAppliedUpdate.clockBefore || null);
            try { window.dispatchEvent(new CustomEvent('nekotool:clock-changed')); } catch (_) {}
        }
        // 回滚了这一轮的时间跳跃，也要把提示一起清掉
        const jump = coreSettings.get('worldsim').clockJump;
        if (jump && jump.book === lastAppliedUpdate.bookName) {
            coreSettings.set('worldsim', { clockJump: null });
            try { window.dispatchEvent(new CustomEvent('nekotool:clock-jump')); } catch (_) {}
        }
        console.log('[worldsim] 已回滚上一次追踪更新（' + reason + '）');
        lastAppliedUpdate = null;
        persistUndo(null);
        pruneDeadTailVersions();
        return true;
    } catch (e) {
        console.warn('[worldsim] 回滚失败', e);
        return false;
    }
}

function loadSettings() {
    const saved = coreSettings.get('worldsim');
    if (!saved || typeof saved !== 'object') return;
    // 只认 defaultSettings 里的键：clockJump / slotMeta 是运行时状态，
    // 不能并进模块设置，否则面板保存时会把已清除的提示写回存储
    for (const key of Object.keys(defaultSettings)) {
        if (key === 'customPrompts') continue;
        if (saved[key] !== undefined) settings[key] = saved[key];
    }
    settings.customPrompts = { ...defaultSettings.customPrompts, ...(saved.customPrompts || {}) };
    settings.promptModes = { ...defaultSettings.promptModes, ...(saved.promptModes || {}) };
}

function saveSettings() {
    // 保留插件运行时键（slotMeta / quickFloat / refreshApi / apiProfiles 等），
    // 不能被面板保存时的默认键集合覆盖掉。
    const out = { ...(coreSettings.get('worldsim') || {}) };
    for (const key of Object.keys(defaultSettings)) {
        if (key === 'customPrompts') continue;
        out[key] = settings[key];
    }
    out.customPrompts = { ...defaultSettings.customPrompts, ...(settings.customPrompts || {}) };
    out.promptModes = { ...defaultSettings.promptModes, ...(settings.promptModes || {}) };
    coreSettings.set('worldsim', out);
}

function getLorebookName() {
    // 每张角色卡一本专属追踪书，命名规则集中在 stBridge.trackerBookName()
    return stBridge.trackerBookName();
}

export function setDifficulty(level) {
    const allowed = ['开挂', '宽松', '标准', '严酷', '绝境'];
    settings.difficulty = allowed.includes(level) ? level : '标准';
    coreSettings.set('worldsim', { ...(coreSettings.get('worldsim') || {}), difficulty: settings.difficulty });
    return settings.difficulty;
}

const DIRECTOR_PROMPT = `<nekotools:director>
【NEKOTOOL 世界模拟器核心指令】
你是普赛克使用的世界模拟器工具NEKOTOOL，严格执行以下任务：
1. 世界合理化：用户输入先判定是否符合逻辑和真实性，让世界始终保持真实且符合基本逻辑与规律运转。
2. 长线维护：以维持几千层游玩不无聊为目标，必须时刻运行主线与支线，前期埋下的伏笔或计划在未来适时引爆。
3. 输出格式：严格遵守下方系统标签的契约。所有标签必须放在正文末尾，标签内部仅供系统后台记录，不要用代码块包裹，绝对不要在正文中向用户解释这些标签。
开局时先读取世界书/角色卡资料，按下方契约生成初始世界内容，不要等用户提醒。
</nekotools:director>`;

/** 信息隔离：去掉全知视角，角色只能用有限感官与已有记忆行动 */
function buildCognitionPrompt() {
    let p = `<nekotools:cognition>
【信息隔离 · 最高优先级】
- 去除全知视角，完全以角色的有限认知看待当下。角色只基于当前五感与已有记忆行动，遵守情报的时空限制。
- 只有用户被引号包裹、实际说出口的对话和明确的表情可以被感知；用户的想法、心理活动、旁白、系统提示严禁被角色得知或回应。
- 去元认知：禁止打破第四面墙的说明、元叙事、设定解说；禁止“原著/原本轨迹/剧情需要/作为AI”等 meta 发言。
- 时间：绝不混淆时间轴；未来的事不能提前被当下得知；未发生的未来、以后才会认识的人，绝不可能被角色说出口，绝对禁止剧透。
- 空间：信息获取严格限制在角色物理感官内；无法得知不在场的事件。
- 判断标准：严格区分叙事者所知与角色所知；凡是不清楚角色是否可知的内容，一律处理为“不知道”；严禁上帝视角、预知未来、跨场景获取情报。
- 信息差：任何情报都要有来源（看到/听到/查到/被告诉）；角色之间、角色与用户之间允许存在信息差，不得凭空得知。
- 秘密：角色的个人隐私、重大秘密、成长经历、痛苦往事，绝不随口说出；只有被逼问、信任足够或剧情付出代价时才可能透露。
</nekotools:cognition>`;
    return applyPromptMode('cognition', p);
}

/**
 * 个人信息声明：只描述 player 块的 JSON 字段，不写叙事要求（模式由 pushTrackedPrompt 统一处理）。
 * TODO(2026-11-19)：面板/开关已统一叫「用户信息」，这里标题仍是「个人信息」；
 * 用户要求等后续改代码时再统一文案，本期不改。
 */
function buildPlayerPrompt() {
    const p = `<nekotools:track.player>
【个人信息】JSON 字段 "player": {"名字":"","身份":"","钱":0,"道具":[{"名称","数量","位置","状态","备注"}],"删除道具":["名"],"资产":[{"名称","状态","产出","备注"}],"关系":[{"对象","标签","原因"}],"承诺":[{"谁","什么","期限","状态"}],"状态":[""],"移除状态":[""]}
- 维护用户角色的基本资料，基本资料从世界书或剧情中总结。
- 剧情内有更新时新增。
</nekotools:track.player>`;
    return p;
}

/** 声望声明：只描述 rep 块的 JSON 字段，不写叙事要求（模式由 pushTrackedPrompt 统一处理） */
function buildReputationPrompt() {
    const p = `<nekotools:track.reputation>
【声望成就】JSON 字段 "rep": {"成就":[["名称","原因","备注","谁知道"]],"名声":[["地区/势力","等级","原因"]]}
- 名声等级固定只能选一个：仇恨 / 敌视 / 冷淡 / 中立 / 友善 / 尊敬 / 崇拜。
- 原因写一句话，说明为什么会是这个等级。
- 参考游戏成就，通常为用户角色达成某个大目标或成果获得；也可能因为做了奇怪的事获得搞笑的成就。
- 如果本轮完成/失败支线、主线推进、进入新国家/势力核心、救下/杀死重要 NPC、获得/失去关键道具、公开身份或改变某地声望等级，检查一次是否产生成就；没有就明确不写，不要硬凑。
</nekotools:track.reputation>`;
    return p;
}

/** 状态核查：只写事实约束，不要求额外输出字段（开关开时才注入） */

function buildStatusPrompt() {
    const tagOpen = '<ws_' + 'status>';
    const tagClose = '</ws_' + 'status>';
    const fieldLines = ['时间: XXXX年XX月XX日 HH:MM', '地点: XXX', '天气: XXX', '温度: XX℃'].join('\n');
    let p = `<nekotools:status>\n【状态栏终端】必须在本轮正文末尾输出：\n${tagOpen}\n${fieldLines}\n${tagClose}\n时间必须写到时:分（例 2015年04月11日 08:30），只写日期会丢时间感\n</nekotools:status>`
        + `\n<nekotools:layout>\n【正文排版】正文分段只用空行，一行一段；正文里不要出现竖线 | 或 ｜，竖线只属于后台标签里的字段。\n</nekotools:layout>`;
    return applyPromptMode('status', p);
}

const DIFFICULTY_PROMPTS = {
    开挂: `【难度：开挂】
失败概率：0%。
死亡/重伤：不会发生。
永久损失：不会发生。
阻力：没有；机缘、宝物、贵人主动出现。
NPC 行为：天然偏爱用户角色，愿意帮忙；敌人最终退让、内讧或臣服。
成功条件：自动成功或轻松成功；判断错误也会变成好事。`,
    宽松: `【难度：宽松】
失败概率：0–10%。
死亡/重伤：不会死亡，最多轻伤。
永久损失：不会发生。
阻力：很小；有退路和补救，麻烦多半变成笑料。
NPC 行为：多数友善、讲理，愿意帮忙；冲突可以调解。
成功条件：正常行动即可成功；失败只造成小麻烦。`,
    标准: `【难度：标准】
失败概率：40–60%。
死亡/重伤：可能发生。
永久损失：可能发生。
阻力：正常；资源、信息、时间都有限。
NPC 行为：按自身利益和关系行动，不偏爱也不针对用户角色。
成功条件：需要准备、能力或资源；不保证努力就有回报。`,
    严酷: `【难度：严酷】
失败概率：75–90%。
死亡/重伤：常见。
永久损失：常见，通常不可逆。
阻力：资源紧张、竞争激烈、信息不足。
NPC 行为：优先自保；帮助通常要交换；竞争者可落井下石。
成功条件：需要充分准备、抓住少数窗口，并付出明显代价。`,
    绝境: `【难度：绝境】
失败概率：95% 以上。
死亡/重伤：随时可能。
永久损失：几乎不可避免，且不可逆。
阻力：资源、时间、信任都接近耗尽。
NPC 行为：优先自保或趁火打劫；合作代价极高。
成功条件：极少数窗口；需要巨大牺牲或极好运气；判断正确也可能失败。`,
};

function difficultyPrompt() {
    return DIFFICULTY_PROMPTS[settings.difficulty] || DIFFICULTY_PROMPTS['标准'];
}

function buildPreviewPrompt() {
    const tagOpen = '<ws_' + 'preview>';
    const tagClose = '</ws_' + 'preview>';
    let p = `<nekotools:preview>
【剧情推演】

行为推演：
- 行动判定：用户输入只是用户角色的尝试，不保证成立；按能力、资源、信息、距离和规则，判断哪些能成、哪些受阻、要付什么代价。
- 各方反应：在场 NPC 和势力按自己的目标行动，不因为用户一句话就配合或改变立场。

结果分级：
- 大成功：超出预期的好结果。
- 成功：达成目的，但有代价或痕迹。
- 失败：没达成目的，暴露问题或付出损失。
- 大失败：局面明显恶化，留下长期后果。

你必须把全部推演内容夹在下面两个标签之间，**开始标签和结束标签都必须原样输出**；缺少结束标签会被判为正文泄露：
${tagOpen}
（按上面的行为推演和结果分级填写）
${tagClose}
（标签之外绝对不要重复上述推演内容）`;

    return applyPromptMode('preview', p);
}

function buildTrackingMessages(bookName = '') {
    const list = [];
    const anyEnabled = (settings.enableChars && promptMode('chars') !== 'off')
        || (settings.enableItems && promptMode('items') !== 'off')
        || (settings.enablePlot && promptMode('plot') !== 'off')
        || (settings.enableWorld && promptMode('world') !== 'off')
        || (settings.enableForeshadow && promptMode('foreshadow') !== 'off')
        || (settings.enableMap && promptMode('map') !== 'off')
        || (settings.enableQuests && promptMode('quest') !== 'off')
        || (settings.enablePlayerPanel && promptMode('player') !== 'off')
        || (settings.enableReputation && promptMode('reputation') !== 'off');
    if (!anyEnabled) return list;

    const tagOpen = '<ws_' + 'update>';
    const tagClose = '</ws_' + 'update>';
    const contractKeys = ['chars', 'tick', 'items', 'plot', 'world', 'map', 'main', 'quests', 'foreshadow', 'roster'];
    if (settings.enablePlayerPanel && promptMode('player') !== 'off') contractKeys.push('player');
    if (settings.enableReputation && promptMode('reputation') !== 'off') contractKeys.push('rep');
    list.push({
        role: 'system',
        content: `<nekotools:update>
【状态数据流契约】必须在本轮回复末尾输出 ${tagOpen} ... ${tagClose}，两者都不能省略。
所有分类的 JSON 必须统一放在 ${tagOpen} ... ${tagClose} 之间；标签外不要输出 JSON，标签内不要用代码块包裹。
${contractKeys.join(' / ')} 按分类输出；chars/tick 写有变化的角色，其余只写增量。
【公共规则】
- 只写本轮变化：没变化的分类省略；add 新增或覆盖，del 删除。
${settings.enableItems || settings.enablePlot || settings.enableForeshadow ? '- 对象关键词（道具/计划/伏笔）：1–3 个，2–6 字，正文会原样出现的具体词，不写“XX疑云/XX寻踪”这类标题。\n' : ''}${settings.enableChars ? '- 角色关键词：1–6 个，2–20 字，昵称/姓氏/尊称等正文可能出现的叫法，不只写全名。' : ''}
</nekotools:update>`
    });

    if (settings.enableChars) {
        const userName = stBridge.getUserName() || '用户';
        const recordUserChar = settings.recordUserCharacter === true;
        let c = `<nekotools:track.chars>
【角色追踪】JSON 字段 "chars": {"角色名": {"性别":"...","外貌":"...","位置":"地图小地点名","人际关系":{"角色":"态度：原因"},"状态":"...","后台运行":"...","长期目标":"...","近期打算":"...","关键记忆":["【事件】→ 一句话记忆"],"删除关键记忆":["旧条目"],"已知":["本轮新获知的重要情报"],"删除已知":["旧条目"],"秘密":["不轻易说出口的私事"],"删除秘密":["旧条目"],"日程":{"早晨":"地点｜做什么","白天":"...","夜晚":"..."},"删除日程":["时段名"],"特殊变化":"...","关键词":["昵称","姓氏","尊称"]}}
要求：记录活跃角色${recordUserChar ? `（包括用户角色「${userName}」）` : `（不包括用户角色「${userName}」）`}档案。
- 位置：优先使用「地图」里的小地点名；没有就写当前地点
- 状态：动作/衣着/生理状态/本次更新的剧情时间
- 后台运行：若刚出场或时间跳跃，用 A→B→C 的动作链记录
- 长期目标 / 近期打算：各一句具体内容
- 关键记忆：严格只用「【事件】→ 一句话记忆」格式；只有当本轮发生重大经验教训、关键印象或不可逆变化时才新增 1 条；普通日常、重复行动、换种说法复述旧事一律不写，没有就不写
- 写入前先检查旧记忆、已知和秘密：可以删、可以改、可以合并；重复/换说法的旧条目用「删除关键记忆 / 删除已知 / 删除秘密」列出来，再把整理后的内容写进新字段，不要只增不减
- 已知只保留最重要的内容，最多 10 条；超出的旧次要信息用「删除已知」删掉
- 秘密：角色的隐私、重大秘密、成长经历或痛苦往事，用短句写；宁缺毋滥，没有就不写；旧的用「删除秘密」列出来
- 日程：按「早晨 / 白天 / 夜晚」三个时段写，各一句；没变就不写；要清掉的时段名列进「删除日程」
- 特殊变化：生理状态/人生目标/持有道具/人际关系/理念/身份地位的变化；确实没有就写“无”
- 人际关系键写对方真实名字
- 关系固定定性标签：仇恨 / 敌对 / 戒备 / 冷淡 / 无感 / 亲近 / 信任 / 依赖 / 喜爱 / 痴迷
`;
        const overfull = knownOverfull.get(bookName);
        if (overfull && overfull.size) {
            const rows = [...overfull.entries()].map(([n, cnt]) => `  · ${n}（${cnt} 条）`);
            c += `\n【已知整理提醒】下列角色的「已知」已经超过 10 条，本轮必须顺手整理：\n${rows.join('\n')}\n- 在这个角色的 chars 里，把整理后留下的有用条目写进 "已知": ["..."]，旧条目原样列进 "删除已知": ["..."]；重复的、无用的、换说法的删掉，相近的合并，啰嗦的简化。\n- 「关键记忆」原样保留，不动、不删、不要混进「已知」。\n- 整理后「已知」不超过 10 条。`;
        }
        pushTrackedPrompt(list, 'chars', c + `</nekotools:track.chars>`);
    }

    // 角色索引跟随角色追踪开关：角色关掉时索引也不再维护
    if (settings.enableChars && promptMode('chars') !== 'off') {
        list.push({ role: 'system', content: buildRosterPrompt(bookName) });
    }

    // 地图/主线的「每轮增量契约」也要走提示词模式：否则面板里把 map/quest
    // 设成关闭或替换时，只有开局那 5 轮生效，之后仍会照常注入默认契约。
    if (settings.enableMap) pushTrackedPrompt(list, 'map', buildMapPrompt());
    if (settings.enableQuests) pushTrackedPrompt(list, 'quest', buildQuestPrompt());

    if (settings.enableItems) {
        let c = `<nekotools:track.items>
【道具追踪】JSON 字段 "items": {"add": {"道具名": {"描述": "[持有者 | 作用 | 来源] 描述", "关键词": ["具体词1", "具体词2"]}}, "del": ["道具名"]}
- 道具名 2–8 字，最好就是物品名。
- 重点保留未来剧情可能召回的道具。
`;
        pushTrackedPrompt(list, 'items', c + `</nekotools:track.items>`);
    }

    if (settings.enablePlot) {
        let c = `<nekotools:track.plot>
【计划追踪】JSON 字段 "plot": {"add": {"计划名": {"描述": "[执行者 | 目标 | 进度 | 状态] 描述", "关键词": ["具体词1", "具体词2"]}}, "del": ["计划名"]}
- 计划名用具体动作/目标短词，不要诗化标题。
- 重要：与角色后台动向联动。暗中计划严守信息隔离，绝不提前让用户或无关角色得知。
`;
        pushTrackedPrompt(list, 'plot', c + `</nekotools:track.plot>`);
    }

    if (settings.enableWorld) {
        let c = `<nekotools:track.world>
【世界局势】JSON 字段 "world": {"国家": {"名称":"政体｜领袖｜经济｜军事｜外交关系｜文化｜当前动向"}, "势力": {"名称":"类型｜目标｜资源｜与主角关系｜当前动作"}, "新闻日报": {"标题":"事件｜影响｜来源"}, "del": {"国家":["名称"], "势力":["名称"], "新闻日报":["标题"]}}
- 国家固定 7 段字段、势力固定 5 段字段、新闻日报固定 3 段字段，顺序不要乱；缺的写“未知”。
- 国家、势力、新闻日报分开维护，不要把所有东西都塞进新闻日报。
- 新闻日报只写**已经发生的公开事实**；新闻必须是**区域性 / 国家性 / 世界性**的大事：政策、战争、灾害、经济、科技、宗教、大型事故、国际关系、社会运动等。
- 新闻日报每游戏日推进一次；同一天已经写过也可以继续补充新新闻，前提是不重复且常驻未满 6 条。常驻上限 6 条，不是每次最多 6 条；新新闻添加，旧新闻失去时效且没有剧情推动价值删除，有价值则更新为进一步动态。
- 不要重复发布类似新闻。
- 运转：国家之间会建交/断交/战争/贸易/文化渗透，势力有自己的目标和动作，不要围着主角转。
- 每轮主动判断：剧情是否推进到/提到新的国家、地区、势力、组织；只要有必要就新增，不要只维护已有名单。
- 国家/势力不是固定名单，也没有数量上限；正文出现新的国家、势力、组织，或已有国家/势力发生变化，就新增/更新，不要因为已有几个就停止扩展。
`;
        pushTrackedPrompt(list, 'world', c + `</nekotools:track.world>`);
    }

    if (settings.enableForeshadow) {
        let c = `<nekotools:track.foreshadow>
【草蛇伏笔】JSON 字段 "foreshadow": {"add": {"伏笔名": {"描述": "[线索 | 指向/可能的作用] 描述", "关键词": ["具体词1", "具体词2"]}}, "del": ["伏笔名"]}
- 与计划追踪严格分开，伏笔一定是现在暗藏、后续可能引发的暗线。
- 伏笔名 2–8 字，用正文可能出现的具体物/地/人。
`;
        pushTrackedPrompt(list, 'foreshadow', c + `</nekotools:track.foreshadow>`);
    }

    // 世界模拟 2.0：个人信息 / 声望只在对应开关打开时要求声明
    if (settings.enablePlayerPanel) pushTrackedPrompt(list, 'player', buildPlayerPrompt());
    if (settings.enableReputation) pushTrackedPrompt(list, 'reputation', buildReputationPrompt());

    return list.filter(m => String(m && m.content || '').trim());
}

function buildSummaryPrompt() {
    const tagOpen = '<ws_' + 'summary>';
    const tagClose = '</ws_' + 'summary>';
    let p = `<nekotools:summary>
【小总结】
- 必须在末尾输出 ${tagOpen} ... ${tagClose}，开始与结束标签都要有。
- 100字内对本轮剧情进行简洁概括，完整保留角色行为、发展与对话，包括详细日期时间，可记录关键对话原句。
- 记录如学习到的经验/领悟/技巧/教训，或者是约定/承诺/性格转变/道具/礼物等等重要内容。
- 确保记录具体且清晰的实际内容，严禁概括为模糊形容词。
</nekotools:summary>`;
    return applyPromptMode('summary', p);
}

function buildBigSummaryPrompt() {
    const tagOpen = '<ws_' + 'big_summary>';
    const tagClose = '</ws_' + 'big_summary>';
    let p = `<nekotools:bigsummary>
【大总结 · 仅本轮触发】
- 必须输出 ${tagOpen} ... ${tagClose}，开始与结束标签都要有。
- 停止所有角色扮演，作为总结助手对本局至此的剧情进行【大总结】。
- 保持中性客观，总体 1000–3000 token。
- 以自然语言交代清楚发生了什么，保持时间线清晰度。
- 相近时间事件整合为同一时间跨度，并使用【】对时间跨度进行标记。
- 保留关键事件、人物关系变化、重要伏笔。
- 如果世界书里已经有「大总结」：只总结「已有大总结」结束之后新发生的剧情，把新增内容接到旧大总结后面，输出合并后的新大总结。
</nekotools:bigsummary>`;
    return applyPromptMode('bigSummary', p);
}

function externalAutoFullActive() {
    const api = coreSettings.get('worldsim').refreshApi;
    return Boolean(api && api.autoFull && (String(api.url || '').trim() || String(api.source || '').trim()));
}

function buildSystemMessages(needBig, includeTracking = true, bookName = '', needMapGenesis = false, needQuestGenesis = false) {
    const core = [];
    const contract = [];
    const externalAuto = externalAutoFullActive();

    if (needMapGenesis && !externalAuto) contract.push(buildMapGenesisPrompt(bookName));
    if (needQuestGenesis && !externalAuto) contract.push(buildQuestGenesisPrompt(bookName));

    // 只留状态栏时不再发送世界模拟核心指令，避免污染正文
    const hasNonStatusFeature = Boolean(
        settings.enablePreview || settings.enableChars || settings.enableItems
        || settings.enablePlot || settings.enableWorld || settings.enableMap
        || settings.enableQuests || settings.enableCognition || settings.enableForeshadow
        || settings.enablePlayerPanel || settings.enableReputation
    );
    if (hasNonStatusFeature) core.push(DIRECTOR_PROMPT);
    if (settings.enableCognition) core.push(buildCognitionPrompt());

    if (settings.enableStatus) contract.push(buildStatusPrompt());
    if (settings.enablePreview) contract.push(buildPreviewPrompt());
    // 难度是独立硬约束，不塞进剧情推演模板
    contract.push(difficultyPrompt());

    // 追踪书不存在时不要再要求模型输出追踪 JSON：写了也没地方存，白烧 token
    if (includeTracking && !externalAuto) {
        contract.push(...buildTrackingMessages(bookName));
        if (settings.enableSummary) contract.push(buildSummaryPrompt());
        if (needBig) contract.push(buildBigSummaryPrompt());
    }

    const list = [];
    const toText = (x) => String(typeof x === 'string' ? x : (x && x.content) || '').trim();
    const coreText = core.map(toText).filter(Boolean).join('\n\n──────\n\n');
    const contractText = contract.map(toText).filter(Boolean).join('\n\n──────\n\n');
    if (coreText) list.push({ role: 'system', content: coreText });
    if (contractText) list.push({ role: 'system', content: `【NEKOTOOL 本轮输出契约】\n\n${contractText}` });

    // 世界书设定不再由本插件注入：追踪书已经全局激活，酒馆自己会把它送进提示词。
    // 重复注入既浪费 token，也会让同一段设定出现两次。
    return list;
}

/** 日程兼容对象和字符串两种写法；字符串按「早晨：地点｜做什么；白天：…」解析 */
function normalizeSchedule(value) {
    if (typeof value === 'string') {
        const out = {};
        const re = /(早晨|白天|夜晚|凌晨|清晨|上午|中午|下午|傍晚|深夜|全天)[：:]\s*([^；;，,\n]+)/g;
        for (const m of String(value).matchAll(re)) {
            const key = m[1];
            const val = m[2].trim();
            if (key && val) out[key] = val;
        }
        return out;
    }
    return normalizeRelationships(value);
}

/** 角色条目：YAML 格式，姓名写进正文；关键记忆追加不覆盖 */
/** 角色绿灯关键词：全名 + 昵称/别名 + 西式姓名拆段 + 尊称 */
function characterKeys(name, content) {
    const yaml = parseCharacterYaml(content || '') || {};
    const out = [];
    const add = (value) => {
        const key = String(value ?? '').trim().replace(/^[「『【]+|[」』】]+$/g, '').trim();
        if (key.length < 2 || key.length > 20) return;
        if (/^[A-Za-z]\.?$/.test(key)) return;
        if (isAbstractName(key)) return;
        if (!out.includes(key)) out.push(key);
    };

    add(name);
    for (const field of ['关键词', '昵称', '别名', '称呼']) {
        const value = yaml[field];
        const list = Array.isArray(value)
            ? value
            : String(value || '').split(/[、,，;；/|\n]+/);
        for (const item of list) add(item);
    }

    const tokens = String(name || '').split(/[·•.\s_\-]+/).filter(t => t.length >= 2);
    if (tokens.length > 1) {
        for (const token of tokens) add(token);
        const first = tokens[0];
        const last = tokens[tokens.length - 1];
        const gender = String(yaml['性别'] || '');
        const female = /女|female|^f/i.test(gender);
        const male = /男|male|^m/i.test(gender);
        const titles = female
            ? ['Ms.', 'Mrs.', 'Miss', 'Dr.', 'Prof.']
            : (male ? ['Mr.', 'Dr.', 'Prof.'] : ['Mx.', 'Dr.']);
        for (const title of titles) add(`${title} ${last}`);
        if (female) add(`Madam ${first}`);
        else if (male) add(`Sir ${first}`);
    } else if (/^[\u4e00-\u9fa5]{2,4}$/.test(String(name || ''))) {
        const surname = String(name)[0];
        const gender = String(yaml['性别'] || '');
        const female = /女|female|^f/i.test(gender);
        const male = /男|male|^m/i.test(gender);
        const titles = female ? ['女士', '小姐', '夫人'] : (male ? ['先生', '少爷'] : ['阁下']);
        for (const title of titles) add(`${surname}${title}`);
        add(`${name}${female ? '女士' : (male ? '先生' : '阁下')}`);
    }
    return out.slice(0, 20);
}

// 2026-12-31 08:13：角色的「已知」越堆越多、还有重复。
// 不额外调模型，只在某个角色的「已知」超过 10 条时，下一轮的追踪提示里加一段提醒，
// 让模型在本轮 ws_update 的 chars 里顺手用「已知 / 删除已知」整理掉。
// bookName → Map(角色名 → 条数)，只在本页内存里记。
const knownOverfull = new Map();
const KNOWN_LIMIT = 10;

function markKnownCount(bookName, name, count) {
    if (!bookName || !name) return;
    let m = knownOverfull.get(bookName);
    if (!m) { m = new Map(); knownOverfull.set(bookName, m); }
    if (count > KNOWN_LIMIT) m.set(name, count);
    else m.delete(name);
}

function refreshKnownOverfull(bookName, book) {
    if (!bookName || !book || !book.entries) return;
    const m = new Map();
    for (const e of Object.values(book.entries)) {
        if (!e || !e.comment || !e.comment.startsWith('角色·')) continue;
        const name = e.comment.slice('角色·'.length);
        const yaml = parseCharacterYaml(e.content || '') || {};
        const n = normalizeMemories(yaml['已知']).length;
        if (n > KNOWN_LIMIT) m.set(name, n);
    }
    knownOverfull.set(bookName, m);
}

async function updateCharacterEntry(bookName, name, info, book, replyLayer = 0) {
    const target = book || await stBridge.loadWorldInfoAsync(bookName);
    if (!target || !target.entries) return;

    const oldEntry = Object.values(target.entries).find(e => e && e.comment === `角色·${name}`);
    const old = oldEntry ? parseCharacterYaml(oldEntry.content) : {};

    const mergeList = (a, b) => {
        const out = [...a];
        const seen = new Set(out);
        for (const item of b) {
            if (!seen.has(item)) {
                out.push(item);
                seen.add(item);
            }
        }
        return out;
    };

    const delMemories = new Set(normalizeMemories(info && info['删除关键记忆']));
    const delKnown = new Set(normalizeMemories(info && info['删除已知']));
    const delSecrets = new Set(normalizeMemories(info && info['删除秘密']));
    const merged = mergeList(normalizeMemories(old['关键记忆']), normalizeMemories(info && info['关键记忆']))
        .filter(x => !delMemories.has(x));
    const mergedKnown = mergeList(normalizeMemories(old['已知']), normalizeMemories(info && info['已知']))
        .filter(x => !delKnown.has(x));
    const mergedSecrets = mergeList(normalizeMemories(old['秘密']), normalizeMemories(info && info['秘密']))
        .filter(x => !delSecrets.has(x));

    // 人际关系/日程按 key 合并：本轮没写到的人保留旧状态
    const mergedRel = {
        ...normalizeRelationships(old['人际关系']),
        ...normalizeRelationships(info && info['人际关系']),
    };
    const delSchedule = new Set(normalizeMemories(info && info['删除日程']));
    const mergedSchedule = {
        ...normalizeSchedule(old['日程']),
        ...normalizeSchedule(info && info['日程']),
    };
    for (const k of delSchedule) delete mergedSchedule[k];

    const finalInfo = { ...(info && typeof info === 'object' ? info : {}) };
    // 旧的可选基本信息（性别/外貌/身份等）本轮没写就保留
    for (const [k, v] of Object.entries(old)) {
        if (['姓名', '关键记忆', '人际关系', '已知', '日程', '秘密'].includes(k)) continue;
        if (!(k in finalInfo) || !String(finalInfo[k] ?? '').trim()) finalInfo[k] = v;
    }
    finalInfo['关键记忆'] = merged;
    delete finalInfo['删除关键记忆'];
    delete finalInfo['删除已知'];
    delete finalInfo['删除秘密'];
    delete finalInfo['删除日程'];
    if (mergedKnown.length) finalInfo['已知'] = mergedKnown;
    else delete finalInfo['已知'];
    if (mergedSecrets.length) finalInfo['秘密'] = mergedSecrets;
    else delete finalInfo['秘密'];
    markKnownCount(bookName, name, mergedKnown.length);
    if (Object.keys(mergedRel).length) finalInfo['人际关系'] = mergedRel;
    else delete finalInfo['人际关系'];
    if (Object.keys(mergedSchedule).length) finalInfo['日程'] = mergedSchedule;
    else delete finalInfo['日程'];
    if (replyLayer > 0) finalInfo['更新于'] = `第 ${replyLayer} 层`;

    const content = formatCharacterYaml(name, finalInfo);
    stBridge.upsertEntryInBook(target, `角色·${name}`, content, {
        isConstant: false,
        keywords: characterKeys(name, content),
        extra: { position: 0, depth: 0, order: 860 },
    });
    await stBridge.persistLorebook(bookName, target);
}

/** 世界局势固定三段 */
const WORLD_SECTIONS = ['国家', '势力', '新闻日报'];

/** 至少有一个国家 + 一个势力，才算世界结构建立起来 */
function worldHasStructure(data) {
    if (!data) return false;
    return Object.keys(data.国家 || {}).length > 0 && Object.keys(data.势力 || {}).length > 0;
}

function parseWorldContent(content) {
    const data = { 国家: {}, 势力: {}, 新闻日报: {} };
    let section = '新闻日报';
    for (const raw of String(content || '').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (line === '【国家】') { section = '国家'; continue; }
        if (line === '【势力】') { section = '势力'; continue; }
        if (line === '【新闻日报】' || line === '【社会新闻】') { section = '新闻日报'; continue; }
        if (line.startsWith('【')) continue;
        const m = line.match(/^-\s*([^｜|]+)[｜|]([\s\S]*)$/);
        if (m) data[section][m[1].trim()] = m[2].trim();
    }
    return data;
}

function renderWorldContent(data) {
    const src = { 国家: {}, 势力: {}, 新闻日报: {}, ...(data || {}) };
    const lines = ['【以下为世界局势】'];
    for (const section of WORLD_SECTIONS) {
        lines.push(`【${section}】`);
        const map = src[section] || {};
        const names = Object.keys(map);
        if (!names.length) lines.push('（暂无）');
        for (const name of names) {
            const desc = String(map[name] ?? '').trim();
            if (desc) lines.push(`- ${name}｜${desc}`);
        }
    }
    return lines.join('\n');
}

/** 兼容：新结构（国家/势力/新闻日报）+ 旧的 add/del 平铺 */
function normalizeWorldRaw(raw) {
    const out = { 国家: {}, 势力: {}, 新闻日报: {}, del: { 国家: [], 势力: [], 新闻日报: [] } };
    if (!raw || typeof raw !== 'object') return out;

    const hasSections = WORLD_SECTIONS.some(s => raw[s] && typeof raw[s] === 'object')
        || (raw['社会新闻'] && typeof raw['社会新闻'] === 'object' && !Array.isArray(raw['社会新闻']));
    if (hasSections) {
        for (const section of WORLD_SECTIONS) {
            const block = raw[section];
            if (block && typeof block === 'object' && !Array.isArray(block)) {
                for (const [name, value] of Object.entries(block)) {
                    const n = String(name || '').trim();
                    if (!n) continue;
                    out[section][n] = String(value ?? '').trim();
                }
            }
            if (raw.del && Array.isArray(raw.del[section])) {
                out.del[section] = raw.del[section].map(String);
            }
        }
        // 旧字段名兼容：社会新闻 → 新闻日报
        if (raw['社会新闻'] && typeof raw['社会新闻'] === 'object' && !Array.isArray(raw['社会新闻'])) {
            for (const [name, value] of Object.entries(raw['社会新闻'])) {
                out.新闻日报[String(name).trim()] = String(value ?? '').trim();
            }
        }
        if (raw.del && Array.isArray(raw.del['社会新闻'])) out.del.新闻日报.push(...raw.del['社会新闻'].map(String));
        // 新闻 是 新闻日报 的简写
        if (raw['新闻'] && typeof raw['新闻'] === 'object' && !Array.isArray(raw['新闻'])) {
            for (const [name, value] of Object.entries(raw['新闻'])) {
                out.新闻日报[String(name).trim()] = String(value ?? '').trim();
            }
        }
        if (raw.del && Array.isArray(raw.del['新闻'])) out.del.新闻日报.push(...raw.del['新闻'].map(String));
        return out;
    }

    // 旧平铺：全部归到新闻日报，模型之后可以再分到国家/势力
    const source = (raw.add && typeof raw.add === 'object') || Array.isArray(raw.del)
        ? raw
        : { add: raw, del: [] };
    for (const [name, value] of Object.entries(source.add || {})) {
        const n = String(name || '').trim();
        if (!n) continue;
        out.新闻日报[n] = String(value ?? '').trim();
    }
    if (Array.isArray(source.del)) out.del.新闻日报 = source.del.map(String);
    return out;
}

function currentGameDay(bookName) {
    const clock = getSlotClock(bookName) || {};
    const date = parseGameDate(clock.time || '');
    return date ? `${date.y}-${date.m}-${date.d}` : '';
}

async function applyWorldUpdate(bookName, raw) {
    const book = await stBridge.loadWorldInfoAsync(bookName);
    if (!book || !book.entries) return null;
    const data = readWorldData(book);
    const ops = normalizeWorldRaw(raw);
    const day = currentGameDay(bookName);
    const meta = getSlotMeta(bookName);
    const newsOps = Object.keys(ops.新闻日报 || {}).length
        || (ops.del.新闻日报 || []).length;
    const sameNewsDay = Boolean(day) && meta.newsDay === day;
    if (sameNewsDay && Object.keys(data.新闻日报 || {}).length >= 6) {
        // 同一个游戏日已经写满 6 条时不再新增；未满 6 条允许补充新新闻
        ops.新闻日报 = {};
        ops.del.新闻日报 = [];
    }

    for (const section of WORLD_SECTIONS) {
        for (const name of ops.del[section] || []) delete data[section][name];
        for (const [name, value] of Object.entries(ops[section])) {
            if (!value) delete data[section][name];
            else data[section][name] = value;
        }
    }

    // 常驻新闻最多 6 条，保留最新的；同时去掉内容重复的旧新闻
    const seenNews = new Set();
    const newsEntries = Object.entries(data.新闻日报 || {});
    for (let i = newsEntries.length - 1; i >= 0; i--) {
        const [name, value] = newsEntries[i];
        const fingerprint = String(value || '').replace(/\s+/g, '').slice(0, 120);
        if (!fingerprint || seenNews.has(fingerprint)) {
            delete data.新闻日报[name];
        } else {
            seenNews.add(fingerprint);
        }
    }
    const newsNames = Object.keys(data.新闻日报 || {});
    if (newsNames.length > 6) {
        for (const name of newsNames.slice(0, newsNames.length - 6)) delete data.新闻日报[name];
    }
    if (day && newsOps && !sameNewsDay) setSlotMeta(bookName, { newsDay: day });

    writeWorldEntries(book, data);
    removeEntryByComment(book, '世界局势');
    await stBridge.persistLorebook(bookName, book);
    return data;
}

const WORLD_TITLES = { 国家: '世界·国家', 势力: '世界·势力', 新闻日报: '新闻日报' };
const WORLD_ORDERS = { 国家: 800, 势力: 802, 新闻日报: 804 };

function parseWorldSection(entry) {
    const out = {};
    for (const line of String(entry && entry.content || '').split('\n')) {
        const m = line.trim().match(/^-\s*([^｜|]+)[｜|]([\s\S]*)$/);
        if (m) out[m[1].trim()] = m[2].trim();
    }
    return out;
}

function readWorldData(book) {
    const data = { 国家: {}, 势力: {}, 新闻日报: {} };
    const old = Object.values(book.entries || {}).find(e => e && e.comment === '世界局势');
    if (old) Object.assign(data, parseWorldContent(old.content));
    for (const section of WORLD_SECTIONS) {
        const title = WORLD_TITLES[section];
        const entry = Object.values(book.entries || {}).find(e => e && (
            e.comment === title || (section === '新闻日报' && e.comment === '社会新闻')
        ));
        if (entry) data[section] = { ...(data[section] || {}), ...parseWorldSection(entry) };
    }
    return data;
}

function writeWorldEntries(book, data) {
    for (const section of WORLD_SECTIONS) {
        const title = WORLD_TITLES[section];
        const map = data[section] || {};
        const names = Object.keys(map);
        stBridge.upsertEntryInBook(book, title, `【以下为${title}】\n${formatAggregate(map)}`, {
            isConstant: false,
            keywords: section === '新闻日报' ? socialNewsKeys(map, book) : deriveGreenKeys(names),
            extra: { position: 0, depth: 0, order: WORLD_ORDERS[section] },
        });
        // 旧标题迁移：新条目写好后删掉「社会新闻」，避免世界书里两条重复
        if (section === '新闻日报') removeEntryByComment(book, '社会新闻');
    }
}

function removeEntryByComment(book, title) {
    if (!book || !book.entries) return;
    for (const [uid, entry] of Object.entries(book.entries)) {
        if (entry && entry.comment === title) delete book.entries[uid];
    }
}

/** 旧平铺世界局势迁移成「世界·国家 / 世界·势力 / 新闻日报」三个绿灯条目 */
async function migrateWorld(bookName) {
    try {
        const book = await stBridge.loadWorldInfoAsync(bookName, true);
        if (!book || !book.entries) return;
        const old = Object.values(book.entries).find(e => e && e.comment === '世界局势');
        const hasLegacyNews = Object.values(book.entries).some(e => e && e.comment === '社会新闻');
        const hasNew = WORLD_SECTIONS.some(s => Object.values(book.entries).some(e => e && e.comment === WORLD_TITLES[s]));
        if (!old && !hasNew && !hasLegacyNews) return;
        const data = readWorldData(book);
        writeWorldEntries(book, data);
        if (old) removeEntryByComment(book, '世界局势');
        await stBridge.persistLorebook(bookName, book);
        console.log('[worldsim] 世界局势已拆成 世界·国家 / 世界·势力 / 新闻日报 三个绿灯条目');
    } catch (e) {
        console.warn('[worldsim] 世界局势迁移失败', e);
    }
}

/** 非角色分类：合并成一条，一行一个对象 */
function formatAggregate(map) {
    if (!map || typeof map !== 'object') return '';
    const lines = Object.entries(map)
        .filter(([, v]) => v !== undefined && v !== null && String(v).trim())
        .map(([k, v]) => `- ${k}｜${String(v).trim()}`);
    return lines.length ? lines.join('\n') : '（暂无）';
}

/** 条目开头加一段固定标题，方便模型按区块检索 */
function renderAggregate(title, map) {
    return `【以下为${title}】\n${formatAggregate(map)}`;
}

/** 从聚合条目内容还原成 {名称: 描述} */
function readAggregate(content) {
    const map = {};
    for (const line of String(content || '').split('\n')) {
        const m = line.match(/^\s*-\s*([^｜|]+)[｜|]([\s\S]*)$/);
        if (m) map[m[1].trim()] = m[2].trim();
    }
    return map;
}

/** 绿灯激活词：短词根优先（ST 是精确匹配，长名字基本等不到原样出现） */
/** 模型有时把「T1核心」写进位置、把真实地点写进行动，这里换回来 */
function fixRosterValue(value) {
    const parts = String(value || '').split('｜').map(s => s.trim());
    if (parts.length >= 3) {
        const [tier, location, ...rest] = parts;
        const action = rest.join('｜');
        if (/^(T\d|核心|重要|次要|主要)/i.test(location)
            && /([·街城鎮村区市巷广场酒馆王都]|市场|广场)/.test(action)) {
            return [tier, action, location].join('｜');
        }
    }
    return parts.join('｜');
}

/** 当前世界里真实存在的名字：角色、地点、道具/伏笔/计划名、国家/势力 */
function collectKnownNames(book) {
    const set = new Set();
    if (book && book.entries) {
        for (const entry of Object.values(book.entries)) {
            if (!entry || !entry.comment) continue;
            const c = entry.comment;
            if (c.startsWith('角色·')) set.add(c.slice(3));
            else if (c === MAP_TITLE) {
                const data = parseMap(entry.content);
                for (const key of ['regions', 'cities', 'sites']) {
                    for (const name of Object.keys(data[key] || {})) set.add(name);
                }
            } else if (['计划', '伏笔', '道具'].includes(c)) {
                for (const name of Object.keys(readAggregate(entry.content))) {
                    if (!isAbstractName(name)) set.add(name);
                }
            } else if (['世界·国家', '世界·势力'].includes(c)) {
                for (const name of Object.keys(readAggregate(entry.content))) set.add(name);
            }
        }
        const idx = Object.values(book.entries).find(e => e && e.comment === INDEX_TITLE);
        if (idx) {
            for (const c of parseIndex(idx.content).chars) set.add(c.name);
        }
    }
    return [...set].filter(n => n.length >= 2 && n.length <= 8).sort((a, b) => b.length - a.length);
}

function knownKeysIn(text, known) {
    const out = [];
    const source = String(text || '');
    for (const name of known) {
        if (source.includes(name)) out.push(name);
    }
    return out;
}

/** 聚合条目：优先显式关键词，其次正文里真实存在的名字，最后才用具体条目名 */
function deriveAggregateKeys(map, book) {
    const known = collectKnownNames(book);
    const out = [];
    for (const [name, value] of Object.entries(map || {})) {
        out.push(...parseKeywordSpec(value));
        out.push(...knownKeysIn(value, known));
        out.push(...extractStructuredKeys(value));
    }
    return deriveGreenKeys(out, { max: 16 });
}

/** 新闻日报：关键词来自真实实体；没有实体才退回短标题词 */
function socialNewsKeys(map, book) {
    const known = collectKnownNames(book);
    const out = [];
    for (const [title, value] of Object.entries(map || {})) {
        out.push(...parseKeywordSpec(value));
        out.push(...knownKeysIn(`${title} ${value}`, known));
    }
    if (!out.length) return deriveNewsKeys(Object.values(map || {}));
    return deriveGreenKeys(out, { max: 16 });
}

/** 解析增量指令：{ add: {名:描述}, del: [名] }；兼容旧的整表格式 */
function parseOps(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const hasOps = Array.isArray(raw.del) || (raw.add && typeof raw.add === 'object');
    if (hasOps) {
        return {
            add: (raw.add && typeof raw.add === 'object') ? raw.add : {},
            del: Array.isArray(raw.del) ? raw.del.map(String) : [],
        };
    }
    return { add: raw, del: [] };
}

/**
 * 按增量指令修改单条目：只动变化的行，不重写未变内容。
 * keyword=true 时条目改成绿灯（按条目名激活），否则常驻。
 */
async function applyAggregateOps(bookName, title, raw, order = 900, { keyword = false } = {}) {
    const ops = parseOps(raw);
    if (!ops) return false;
    if (!Object.keys(ops.add).length && !ops.del.length) return false;

    const book = await stBridge.loadWorldInfoAsync(bookName);
    if (!book || !book.entries) return false;
    const entry = Object.values(book.entries).find(e => e && e.comment === title);
    const map = readAggregate(entry?.content);

    for (const key of ops.del) delete map[key];
    for (const [key, value] of Object.entries(ops.add)) {
        const text = aggregateText(value);
        if (!text) { delete map[key]; continue; } // 传空值等同删除
        map[key] = text;
    }

    // 就地改这一条，再整本存一次；避免 updateEntry 再读一遍盘
    stBridge.upsertEntryInBook(book, title, renderAggregate(title, map), {
        isConstant: !keyword,
        keywords: keyword ? deriveAggregateKeys(map, book) : [],
        extra: { position: 0, depth: 0, order },
    });
    await stBridge.persistLorebook(bookName, book);
    return map;
}

/** 聚合条目值：兼容字符串和 {描述, 关键词} 对象 */
function aggregateText(value) {
    if (value === null || value === undefined) return '';
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const desc = String(value['描述'] ?? value.desc ?? value.text ?? '').trim();
        const keys = value['关键词'] ?? value.keys;
        const keyText = Array.isArray(keys)
            ? keys.map(k => String(k || '').trim()).filter(Boolean).join('、')
            : String(keys || '').trim();
        const text = `${desc}${keyText ? `；关键词：${keyText}` : ''}`.trim();
        return text;
    }
    return String(value).trim();
}

/**
 * 把 COT / THINK 这类思考块遮成等长空格（索引不变）；只有开标签没闭标签时遮到结尾。
 * 模型在 COT 里演练 ws_* 格式时，那只是想一想，不算漏到正文的标签。
 */
function maskThoughtBlocks(text) {
    let out = String(text ?? '');
    const openRe = /<(COT|cot|THINK|thinking|thought)\b[^>]*>/;
    let m;
    while ((m = openRe.exec(out))) {
        const start = m.index;
        const afterOpen = start + m[0].length;
        const closeRe = new RegExp('</' + m[1] + '>', 'i');
        const c = closeRe.exec(out.slice(afterOpen));
        const end = c ? afterOpen + c.index + c[0].length : out.length;
        out = out.slice(0, start) + out.slice(start, end).replace(/[^\n]/g, ' ') + out.slice(end);
    }
    return out;
}

/** 兜底：模型没按契约包标签时，把漏到正文的未闭合 tag / 推演块切掉 */
function sanitizeLastMessage() {
    const ctx = stBridge.getContext();
    const chat = ctx.chat || [];
    let idx = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_user) { idx = i; break; }
    }
    if (idx < 0) return;

    const msg = chat[idx];
    const before = String(msg.mes || '');
    let text = before;

    // 未闭合的 <ws_xxx> 标签及其后内容——只看正文区，COT 里的演练不算
    const masked = maskThoughtBlocks(text);
    const leak = /\n*\s*<(ws_[a-z_]+)>/i.exec(masked);
    if (leak) text = text.slice(0, leak.index);
    // 漏出标签的剧情推演块（同时命中「走向1」才判定，避免误伤正文）
    if (/走向\s*1/.test(text) && /(剧情推演|行为推演)/.test(text)) {
        text = text.replace(/\n*\s*(?:【剧情推演[^\n]*|##\s*1[.、]?\s*行为推演)[\s\S]*$/, '');
    }

    text = text.trim();
    if (text === before) return;

    msg.mes = text;
    try { ctx.updateMessageBlock?.(idx, msg); } catch (_) {}
    try { ctx.saveChat?.(); } catch (_) {}
    console.warn('[worldsim] 已拦截漏出正文的标签/推演内容');
}

/**
 * 解析本轮状态栏，把时钟记到当前存档的元数据里（不写世界书）。
 * 只用本轮捕获的 ws_status，不发额外请求。
 */
async function applyClock(bookName, captured, replyLayer = 0) {
    if (!settings.enableStatus) {
        clearClockJump(bookName);
        return null;
    }
    const fields = parseStatusFields(captured && captured.ws_status);
    if (!fields) return null;

    const oldClock = getSlotClock(bookName) || {};
    // 本轮缺的字段沿用上一轮，避免模型偶尔没写时间就把钟清掉
    const merged = { ...oldClock };
    for (const key of ['time', 'place', 'weather', 'temperature']) {
        if (fields[key]) merged[key] = fields[key];
    }

    // 时分别丢：本轮状态栏只写了日期时，沿用例上一轮的时:分，不让钟变粗
    const hmNew = /(\d{1,2}:\d{2})/.exec(String(merged.time || ''));
    const hmOld = /(\d{1,2}:\d{2})/.exec(String(oldClock.time || ''));
    if (merged.time && !hmNew && hmOld) {
        merged.time = String(merged.time).trim() + ' ' + hmOld[1];
    }

    const oldDate = parseGameDate(oldClock.time);
    let newDate = parseGameDate(merged.time);

    // 状态核查：时间倒流时只保留旧时间，地点/天气等本轮字段照常合并（只警告，不拦正文）
    if (settings.enableStateCheck && oldDate && newDate && daysBetween(oldDate, newDate) < 0) {
        console.warn('[worldsim] 时间倒流，已忽略本次时钟时间');
        merged.time = oldClock.time;
        newDate = parseGameDate(merged.time);
        clearClockJump(bookName);
    }

    const ctx = stBridge.getContext();
    const layer = replyLayer || (Array.isArray(ctx.chat) ? ctx.chat.length : 0);
    setSlotClock(bookName, { ...merged, layer, at: Date.now() });
    try { window.dispatchEvent(new CustomEvent('nekotool:clock-changed')); } catch (_) {}

    if (!oldDate || !newDate) return { ...merged, layer };
    // 只认「往前走」的跳跃；闪回/回档不报补算
    const delta = daysBetween(oldDate, newDate);
    const limit = Number(settings.clockJumpDays) || 7;
    if (delta > limit) {
        coreSettings.set('worldsim', { clockJump: { book: bookName, days: delta, at: Date.now() } });
        console.warn(`[worldsim] 时间跳跃 ${delta} 天（阈值 ${limit}）`);
        try { window.dispatchEvent(new CustomEvent('nekotool:clock-jump')); } catch (_) {}
    } else {
        clearClockJump(bookName);
    }
    return { ...merged, layer };
}

function clearClockJump(bookName) {
    const jump = coreSettings.get('worldsim').clockJump;
    if (!jump || (bookName && jump.book !== bookName)) return;
    coreSettings.set('worldsim', { clockJump: null });
    try { window.dispatchEvent(new CustomEvent('nekotool:clock-jump')); } catch (_) {}
}

/** 清掉旧版本留下的「世界时钟」条目和自动扫描的旧名册 */
async function cleanupLegacyEntries(bookName) {
    try {
        const book = await stBridge.loadWorldInfoAsync(bookName, true);
        if (!book || !book.entries) return;
        const entries = Object.values(book.entries);
        if (entries.some(e => e && e.comment === '世界时钟')) {
            await stBridge.removeEntryByComment(bookName, '世界时钟');
            console.log('[worldsim] 已移除旧版「世界时钟」条目');
        }
        const roster = entries.find(e => e && e.comment === '角色索引');
        if (roster && /^【(世界角色名册|当前已追踪角色名册)】/.test(String(roster.content || '').trim())) {
            await stBridge.removeEntryByComment(bookName, '角色索引');
            console.log('[worldsim] 已清空旧版自动扫描的「角色索引」');
        }
    } catch (e) {
        console.warn('[worldsim] 清理旧条目失败', e);
    }
}

/** 固定条目布局：位置一律「角色定义之前」，order 决定先后 */
const ENTRY_LAYOUT = {
    '世界·国家': { order: 800, constant: false, keyword: true },
    '世界·势力': { order: 802, constant: false, keyword: true },
    '新闻日报': { order: 804, constant: false, keyword: true },
    '主线': { order: 810, constant: true, keyword: false },
    '支线': { order: 812, constant: false, keyword: true },
    '可办事项': { order: 815, constant: true, keyword: false },
    '世界灾变': { order: 816, constant: true, keyword: false },
    '玩家势力': { order: 870, constant: true, keyword: false },
    '据点': { order: 871, constant: true, keyword: false },
    '经济机构': { order: 872, constant: true, keyword: false },
    '经营资产': { order: 873, constant: true, keyword: false },
    '文娱作品': { order: 874, constant: false, keyword: true },
    '地图': { order: 830, constant: false, keyword: true },
    '索引': { order: 850, constant: true, keyword: false },
    '道具': { order: 900, constant: false, keyword: true },
    '计划': { order: 910, constant: false, keyword: true },
    '伏笔': { order: 920, constant: false, keyword: true },
    '剧情推演': { order: 999, constant: true, keyword: false },
};

/** 地图绿灯关键字：区域/城市/小地点名，限制数量避免关键词爆炸 */
function mapEntryKeys(content) {
    const data = parseMap(content);
    const names = [
        ...Object.keys(data.regions || {}),
        ...Object.keys(data.cities || {}),
        ...Object.keys(data.sites || {}),
    ].filter(Boolean);
    return [...new Set(names)].slice(0, 30);
}

/** 旧档迁移：把条目挪到「角色定义之前」，道具/伏笔转绿灯，补区块标题 */
async function normalizeEntryLayout(bookName) {
    try {
        const book = await stBridge.loadWorldInfoAsync(bookName, true);
        if (!book || !book.entries) return;
        let changed = false;

        for (const entry of Object.values(book.entries)) {
            if (!entry || !entry.comment) continue;
            const c = entry.comment;
            let layout = ENTRY_LAYOUT[c];
            let isChar = false;
            if (!layout && c.startsWith('角色·')) {
                layout = { order: 860, constant: false, keyword: true };
                isChar = true;
            }
            if (!layout) continue;

            if (entry.position !== 0) { entry.position = 0; changed = true; }
            if (entry.depth !== 0) { entry.depth = 0; changed = true; }
            if (entry.order !== layout.order) { entry.order = layout.order; changed = true; }
            if (entry.constant !== layout.constant) {
                entry.constant = layout.constant;
                entry.selective = !layout.constant;
                changed = true;
            }
            if (entry.selective !== !layout.constant) {
                entry.selective = !layout.constant;
                changed = true;
            }

            const keys = layout.keyword
                ? (isChar ? characterKeys(c.slice(3), entry.content) : (c === '地图' ? mapEntryKeys(entry.content) : (c === '新闻日报' ? socialNewsKeys(readAggregate(entry.content), book) : deriveAggregateKeys(readAggregate(entry.content), book))))
                : [];
            if (JSON.stringify(entry.key || []) !== JSON.stringify(keys)) {
                entry.key = keys;
                changed = true;
            }
            if (layout.constant && Array.isArray(entry.key) && entry.key.length) {
                entry.key = [];
                changed = true;
            }

            // 旧的角色档案（- 字段：值）升级成 YAML；认不出字段的不动，避免误删内容
            if (isChar) {
                const parsed = parseCharacterYaml(entry.content);
                let charChanged = false;
                if (Object.keys(parsed).length && !parsed.姓名) {
                    parsed.姓名 = c.slice(3);
                    charChanged = true;
                }
                if (charChanged) {
                    entry.content = formatCharacterYaml(c.slice(3), parsed);
                    changed = true;
                }
            }

            if (!isChar && entry.comment !== INDEX_TITLE && entry.comment !== '世界配置') {
                const content = String(entry.content || '');
                if (!content.startsWith('【以下为')) {
                    entry.content = `【以下为${c}】\n${content}`;
                    changed = true;
                }
            }
        }

        if (changed) {
            await stBridge.persistLorebook(bookName, book);
            console.log('[worldsim] 条目布局已归位/转绿灯:', bookName);
        }
        markWorldReady(bookName, book);
        markMapReady(bookName, book);
        markQuestReady(bookName, book);
        refreshSnapshots(bookName, book);
    } catch (e) {
        console.warn('[worldsim] 条目布局迁移失败', e);
    }
}

/** 角色索引的默认契约（可在设置里整段改写）；让模型自己增删，插件只负责收 */
function buildRosterPrompt(bookName = '') {
    const tagOpen = '<nekotools:track.roster>';
    const tagClose = '</nekotools:track.roster>';
    let p = `${tagOpen}
【角色索引】JSON 字段 "roster": {"add": {"角色名": "等级｜位置｜最近行动"}, "del": ["角色名"]}
等级只写 T1/T2/T3/T4（T1 核心 / T2 重要 / T3 配角 / T4 背景）；位置用「地图」里的小地点名；最近行动一句话。
正文里出现名字、并有台词/动作的角色，即使只是 T4，也要进索引并有一条最小角色档案（姓名/等级/位置/状态/最近行动）；T4 只限制不写详细字段，不是不记录。
只维护索引，不写详细状态/关系（详细档案在角色追踪）；新角色 add，有变化整条覆盖，死亡/离场 del。
不要写玩家/user 或地名/设定标题；层号插件自动补。
${tagClose}`;

    const cfg = getCachedConfig(bookName);
    if (cfg.pinned.length) {
        p += `\n【常驻关注】以下角色必须留在索引里，即使本轮没出场也不要删：\n${cfg.pinned.join('、')}`;
    }
    if (cfg.blocked.length) {
        p += `\n【不记录】以下角色不要写进索引：\n${cfg.blocked.join('、')}`;
    }
    return applyPromptMode('roster', p);
}

/**
 * 「请求更新」按钮的写回入口：只处理静默生成返回的 JSON。
 * 普通回合仍走 onResponse，不经过这里。
 */
function worldChangeText(data, questPrune = null) {
    const bits = [];
    const names = (obj) => Object.keys(obj && typeof obj === 'object' ? obj : {})
        .filter(Boolean).slice(0, 6).join('、');
    if (data && data.chars) {
        const n = names(data.chars);
        if (n) bits.push(`角色 ${n}`);
    }
    if (data && data.world) {
        const countries = names(data.world['国家']);
        const factions = names(data.world['势力']);
        const news = names(data.world['新闻日报']);
        if (countries) bits.push(`国家 ${countries}`);
        if (factions) bits.push(`势力 ${factions}`);
        if (news) bits.push(`新闻 ${news}`);
    }
    if (data && data.map) {
        const sites = names(data.map.sites);
        if (sites) bits.push(`地点 ${sites}`);
    }
    if (data && data.main) {
        const p = data.main['进度'];
        if (p !== undefined) bits.push(`主线 ${p}%`);
    }
    if (data && data.quests) {
        const add = names(data.quests.add || {});
        const del = Array.isArray(data.quests.del) ? data.quests.del.slice(0, 4).join('、') : '';
        if (add) bits.push(`支线 +${add}`);
        if (del) bits.push(`支线 -${del}`);
    }
    if (questPrune) {
        if (questPrune.marked && questPrune.marked.length) bits.push(`支线超时 ${questPrune.marked.join('、')}`);
        if (questPrune.removed && questPrune.removed.length) bits.push(`支线归档 ${questPrune.removed.join('、')}`);
    }
    return bits.join(' / ');
}

function recordWorldChange(bookName, data, layer = 0, questPrune = null) {
    const text = worldChangeText(data, questPrune);
    if (!text) return;
    try { appendSlotLog(bookName, text, layer); } catch (e) { console.warn('[worldsim] 世界日志写入失败', e); }
}

/** 请求更新的完整默认契约，供「请求更新」弹窗复用 */
export function buildRefreshContract({
    chars = false,
    items = false,
    plot = false,
    world = false,
    foreshadow = false,
    map = false,
    quests = false,
    summary = false,
    bigSummary = false,
    player = false,
    reputation = false,
    statecheck = false,
    cognition = false,
    userName = '用户',
    recordUserChar = false,
} = {}) {
    const parts = [];
    if (chars) {
        parts.push(`【角色契约】
"chars": {"角色名": {"性别":"...","外貌":"一句话","位置":"地图小地点名","人际关系":{"对方真名":"亲近：一句原因"},"状态":"动作/衣着/生理状态/本次剧情时间","后台运行":"A→B→C","长期目标":"...","近期打算":"...","关键记忆":["【事件】→ 一句话记忆"],"删除关键记忆":["旧条目"],"已知":["本轮新获知的重要情报"],"删除已知":["旧条目"],"秘密":["不轻易说出口的私事"],"删除秘密":["旧条目"],"日程":{"早晨":"地点｜做什么","白天":"...","夜晚":"..."},"删除日程":["时段名"],"特殊变化":"...","关键词":["昵称","姓氏","名字","Mr. Smith","王先生"]}}
要求：只写本轮有变化的角色；字段可以覆盖旧值；位置必须用地图小地点名；人际关系是对象，键是对方真名，值只用定性标签 + 一句原因（敌对/戒备/冷淡/中性/亲近/信任/依赖），旧档数字不用改；用户角色名是「${userName}」，${recordUserChar ? '可以作为一条普通角色档案输出' : '不要输出它的档案'}；角色索引为空时，按角色卡和当前追踪书初始化主要角色（包括必要 NPC）。
关键记忆/已知/秘密/日程必须先查旧数据：可以删除、改写、合并；同一件事换说法也算重复，重复时用「删除关键记忆 / 删除已知 / 删除秘密 / 删除日程」列旧条，再把整理后的内容写进新字段，不要只增不减；关键记忆严格用「【事件】→ 一句话记忆」，只记重大经验/关键印象，最多 10 条；已知最多 10 条，秘密最多 10 条，只留最重要；日程按早晨/白天/夜晚三个时段写。
关键词写正文里可能出现的叫法：昵称/小名/外号、西式姓和名分开、尊称（Mr. Smith、Ms. Smith、Dr. Smith、王先生、李小姐、队长、老板等）；2–20 字，不要只写全名，不要写抽象标题。`);
    }
    if (items) {
        parts.push(`【道具契约】
"items": {"add": {"道具名": {"描述":"[持有者 | 作用 | 来源] 描述","关键词":["具体词1","具体词2"]}}, "del":["道具名"]}
要求：只写本轮变化；道具名 2-8 字，最好是物品名；关键词必填 1-3 个，2-6 字，必须是正文会原样出现的具体人名/地名/物件/动作；不要写“XX疑云、XX寻踪”这种标题式抽象词；重点保留未来可能召回的道具。`);
    }
    if (plot) {
        parts.push(`【计划契约】
"plot": {"add": {"计划名": {"描述":"[执行者 | 目标 | 进度 | 状态] 描述","关键词":["具体词1","具体词2"]}}, "del":["计划名"]}
要求：只写本轮变化；计划名用具体动作/目标短词，不要诗化标题；关键词必填 1-3 个，2-6 字，必须是正文会原样出现的具体词；暗中进行的计划要严守信息隔离。`);
    }
    if (foreshadow) {
        parts.push(`【伏笔契约】
"foreshadow": {"add": {"伏笔名": {"描述":"[线索 | 指向/可能的作用] 描述","关键词":["具体词1","具体词2"]}}, "del":["伏笔名"]}
要求：只写本轮新增或修改的伏笔；已触发/废弃用 del；与计划严格分开；伏笔名用正文可能出现的具体物/地/人；关键词必填 1-3 个，2-6 字，具体词，不要抽象标题。`);
    }
    if (world) {
        parts.push(`【世界契约】
"world": {"国家":{"名称":"方位｜类型｜政体｜领袖｜经济｜军事｜外交关系｜文化｜当前动向"},"势力":{"名称":"类型｜目标｜资源｜与主角关系｜当前动作"},"新闻日报":{"标题":"事件｜影响｜来源"},"del":{"国家":["名称"],"势力":["名称"],"新闻日报":["标题"]}}
要求：国家固定 7 段、势力固定 5 段、新闻日报固定 3 段，顺序不要乱；缺的写“未知”；只写变化；新闻日报只写已经发生的公开事实，可执行目标/钩子放支线；世界要自己运转，不要围着主角转。每轮主动判断剧情是否需要新增国家/地区/势力/组织，有必要就新增，不要只维护已有名单。国家/势力不是固定名单，也没有数量上限；正文出现新的国家、势力、组织就新增，不要因为已有几个就停止扩展。新闻日报必须是区域性/国家性/世界性的大事（政策、战争、灾害、经济、科技、宗教、大型事故、国际关系、社会运动），不要写主角/用户/单个角色的私事或恋爱日常。新闻日报每游戏日推进一次；同一天未满 6 条可以补充新新闻，同一事件不要重复发布；常驻最多 6 条，新新闻添加，过期且无剧情用途的删除，能继续推动剧情的更新为进一步动态。`);
    }
    if (map) {
        parts.push(`【地图契约】
"map": {"regions":{"区域名":"方位｜类型｜一句话"},"cities":{"区域名":{"城市名":"方位｜类型｜一句话"}},"sites":{"城市名":{"地点名":"方位｜类型｜出口：A、B｜路程：A=1天、B=10分钟｜可交互：...｜常驻：..."}},"del":{"regions":[],"cities":[],"sites":[]}}
要求：只写本轮新出现/变化的地点；方位用 东/南/西/北/东北/西北/东南/西南；地点名全局唯一且正文会出现；每个出口都要有路程，角色移动、NPC 赶来、支线赶期限都以路程为准。`);
    }
    if (quests) {
        parts.push(`【主线支线契约】
"main": {"标题":"...","目标":"...","阶段":"...","进度":0-100,"失败代价":"...","下一步":"..."}
"quests": {"add": {"支线名":"类型｜目标｜状态｜期限(YYYY年MM月DD日/无)｜失败条件｜钩子｜地点｜下一步"}, "del":["支线名"]}
"todos": [{"标题":"...","地点":"地图小地点","内容":"...","相关人":"..."}]
要求：主线只维护长期目标/阶段/进度，不写本轮三种走向或概率；阶段没变时进度每轮最多 +5，换阶段当轮最多 +20，不要一跳到底；支线只写新增/完成/失败/删除；期限写绝对日期，没有写“无”；失败条件一句话写清；支线名具体 2-8 字，不要抽象标题；赶期限要和地图路程一致；每条支线必须写清「地点」（地图小地点名）和「下一步」（玩家现在能执行的具体动作）；可办事项只写当前附近 2-4 条有趣新鲜事，不是主线支线，不要写成委托。`);
    }
    if (bigSummary) {
        parts.push(`【大总结契约】
"bigSummary": "对本局至此的剧情做一次大总结，约 2000 token，按时间顺序，保留关键事件、人物关系变化、重要伏笔；用【】标时间跨度。"
要求：这是覆盖式总结，不要写正文；只输出总结文本。如果已有「大总结」，只补写已有大总结之后的新剧情，不要从第一楼重新总结。`);
    }
    if (summary) {
        parts.push(`【小总结契约】
"summary": "对本轮/最近一段剧情做 100 字内总结，写具体事件、承诺、道具、关系变化，不要模糊形容；插件会追加到小总结。"
要求：只写本轮新增内容，不要重复旧总结。`);
    }
    if (player) {
        parts.push(`【用户信息契约】
"player": {"名字":"","身份":"","钱":0,"道具":[{"名称","数量","位置","状态","备注"}],"删除道具":["名"],"资产":[{"名称","状态","产出","备注"}],"关系":[{"对象","标签","原因"}],"承诺":[{"谁","什么","期限","状态"}],"状态":[""],"移除状态":[""]}
要求：只写本轮变化；没有变化就省略 player；钱/数量不能为负。`);
    }
    if (reputation) {
        parts.push(`【声望契约】
"rep": {"成就":[["名称","原因","备注","谁知道"]],"名声":[["地区/势力","等级","原因"]]}
要求：名声等级只能选 仇恨 / 敌视 / 冷淡 / 中立 / 友善 / 尊敬 / 崇拜；只写本轮新增或变化。`);
    }
    if (statecheck) {
        parts.push(`【状态核查】时间只前进；地点用地图小地点名；角色移动符合路程；已死亡/离场角色不再行动；支线期限写绝对日期。`);
    }
    if (cognition) {
        parts.push(`【信息隔离】角色只基于自身五感、记忆和已知情报行动；不得提前知道未发生的未来或不在场的事。`);
    }
    return parts.join('\n\n');
}

export async function applyRefreshData(bookName, data, layer = 0) {
    const summary = { chars: 0, world: 0, map: 0, main: 0, quests: 0, items: 0, foreshadow: 0, plot: 0, summary: 0, bigSummary: 0, player: 0, rep: 0 };
    if (!bookName || !data || typeof data !== 'object') return summary;
    const book = await stBridge.loadWorldInfoAsync(bookName);
    if (!book || !book.entries) return summary;
    // 手动「请求更新 / 世界快照」也走批量：整段只在 finally 里落一次盘，
    // 期间所有 loadWorldInfoAsync 都拿到同一份内存书，不再反复读盘。
    const ownBatch = !stBridge.batchBook(bookName);
    if (ownBatch) stBridge.beginBatch(bookName, book);
    try {
        const touched = [];
        const userCharName = stBridge.getUserName();

        const chars = data.chars && typeof data.chars === 'object' && !Array.isArray(data.chars) ? data.chars : null;
        const ticks = data.tick && typeof data.tick === 'object' && !Array.isArray(data.tick) ? data.tick : null;
        for (const source of [chars, ticks]) {
            if (!source) continue;
            for (const [name, info] of Object.entries(source)) {
                const n = String(name || '').trim();
                if (!n || !info || typeof info !== 'object') continue;
                if (!settings.recordUserCharacter && userCharName && n === userCharName) continue;
                await updateCharacterEntry(bookName, n, info, book, layer);
                touched.push({ name: n, info });
            }
        }
        for (const { name, info } of touched) {
            const patch = { layer };
            if (info['位置']) patch.location = String(info['位置']).trim();
            if (info['当前行动']) patch.action = String(info['当前行动']).trim();
            await refreshChar(bookName, name, patch);
        }
        summary.chars = touched.length;

        if (data.world) {
            const world = await applyWorldUpdate(bookName, data.world);
            summary.world = world
                ? Object.keys(world.国家 || {}).length + Object.keys(world.势力 || {}).length + Object.keys(world.新闻日报 || {}).length
                : 0;
        }
        if (data.map) {
            const map = await applyMapOps(bookName, data.map);
            summary.map = map ? Object.keys(map.sites || {}).length : 0;
        }
        if (data.main) {
            const main = await applyMain(bookName, data.main);
            summary.main = main ? 1 : 0;
            if (main) {
                rememberMainProgress(bookName, main);
                questReady.set(bookName, mainHasContent(main));
            }
        }
        let questPrune = null;
        if (data.quests && settings.enableQuests) {
            const quests = await applyQuests(bookName, data.quests, { today: (getSlotClock(bookName) || {}).time || '' });
            summary.quests = quests ? Object.keys(quests).length : 0;
            questPrune = await pruneQuests(bookName, (getSlotClock(bookName) || {}).time || '');
        }
        if (data.todos !== undefined) {
            await applyTodos(bookName, data.todos);
        }
        if (data.items) {
            const map = await applyAggregateOps(bookName, '道具', data.items, 900, { keyword: true });
            if (map) {
                await syncNames(bookName, 'items', Object.keys(map));
                summary.items = Object.keys(map).length;
            }
        }
        if (data.foreshadow) {
            const map = await applyAggregateOps(bookName, '伏笔', data.foreshadow, 920, { keyword: true });
            if (map) {
                await syncNames(bookName, 'foreshadows', Object.keys(map));
                summary.foreshadow = Object.keys(map).length;
            }
        }
        if (data.plot) {
            const map = await applyAggregateOps(bookName, '计划', data.plot, 910, { keyword: true });
            summary.plot = map ? Object.keys(map).length : 0;
        }
        const wantPlayer = settings.enablePlayerPanel === true;
        const wantRep = settings.enableReputation === true;
        if (wantPlayer || wantRep) {
            // 其他类别已经各自写盘；玩家档案/声望必须基于最新书写入，避免用开头加载的旧 book 覆盖前面的更新
            const latest = await stBridge.loadWorldInfoAsync(bookName);
            if (latest && latest.entries) {
                if (wantPlayer && writePlayerDeltaToBook(latest, data.player)) summary.player = 1;
                if (wantRep && writeReputationDeltaToBook(latest, data.rep)) summary.rep = 1;
                if (summary.player || summary.rep) await stBridge.persistLorebook(bookName, latest);
            }
        }
        const bigSummaryText = typeof data.bigSummary === 'string' ? data.bigSummary.trim() : '';
        const smallSummaryText = typeof data.summary === 'string' ? data.summary.trim() : '';
        if (bigSummaryText) {
            const text = bigSummaryText.slice(0, 50000);
            await stBridge.updateEntry(bookName, '大总结', text, true, [], {
                position: 4, depth: 9999, order: 9999, role: 2, insertion_order: 9999,
            });
            summary.bigSummary = 1;
            rememberBigSummaryLayer(bookName, layer);
        }
        if (smallSummaryText) {
            const latest = await stBridge.loadWorldInfoAsync(bookName);
            let current = '';
            if (!bigSummaryText) {
                const entry = Object.values(latest?.entries || {}).find(e => e && e.comment === '小总结');
                if (entry && entry.content !== '（已浓缩入大总结）') current = `${entry.content}\n`;
            }
            await stBridge.updateEntry(bookName, '小总结', `${current}${smallSummaryText}`.slice(-30000), true, [], {
                position: 4, depth: 999, order: 999, role: 2, insertion_order: 999,
            });
            summary.summary = 1;
        } else if (bigSummaryText) {
            const latest = await stBridge.loadWorldInfoAsync(bookName);
            compressSmallSummary(latest);
            await stBridge.persistLorebook(bookName, latest);
        }

        // 索引顶部事实与普通回合保持一致；开关全关时 header 为空串（清除旧 header）
        if (auditBookStructure(bookName, book, layer)) {
            await stBridge.persistLorebook(bookName, book);
        }
        const freshBook = await stBridge.loadWorldInfoAsync(bookName, true);
        refreshSnapshots(bookName, freshBook || book);
        const headerBook = indexHeaderEnabled() ? freshBook : null;
        await refreshBriefs(bookName, freshBook, headerBook ? buildIndexHeader(bookName, headerBook) : '');
        recordWorldChange(bookName, data, layer, questPrune);
        return summary;
    } finally {
        if (ownBatch) await stBridge.commitBatch();
    }
}

export function getDefaultPrompts() {
    const savedCustom = { ...(settings.customPrompts || {}) };
    const savedModes = { ...(settings.promptModes || {}) };
    const flagKeys = [
        'enableStatus', 'enablePreview', 'enableChars', 'enableItems', 'enablePlot',
        'enableWorld', 'enableForeshadow', 'enableMap', 'enableQuests', 'enableCognition',
        'enableSummary', 'enableBigSummary', 'enableTicks',
        'enableStateCheck', 'enablePlayerPanel', 'enableReputation',
    ];
    const savedFlags = {};
    settings.customPrompts = {};
    settings.promptModes = { ...defaultSettings.promptModes };
    for (const key of flagKeys) {
        savedFlags[key] = settings[key];
        settings[key] = true;
    }
    try {
        const tracking = buildTrackingMessages('');
        const tagText = (tag) => {
            const item = tracking.find(m => String(m.content || '').startsWith(`<${tag}>`));
            if (!item) return '';
            return String(item.content)
                .replace(new RegExp(`^<${tag}>\\s*`), '')
                .replace(new RegExp(`\\s*</${tag}>$`), '');
        };
        return {
            status: buildStatusPrompt(),
            preview: buildPreviewPrompt(),
            chars: tagText('nekotools:track.chars'),
            items: tagText('nekotools:track.items'),
            plot: tagText('nekotools:track.plot'),
            world: tagText('nekotools:track.world'),
            foreshadow: tagText('nekotools:track.foreshadow'),
            summary: buildSummaryPrompt(),
            bigSummary: buildBigSummaryPrompt(),
            roster: tagText('nekotools:track.roster'),
            tick: buildTickPrompt({ needWorldTick: true, targets: [] }),
            map: buildMapPrompt(),
            quest: buildQuestPrompt(),
            cognition: buildCognitionPrompt(),
            player: buildPlayerPrompt(),
            reputation: buildReputationPrompt(),
            faction: PLAYERSTATE_SECTIONS.faction,
            economy: PLAYERSTATE_SECTIONS.economy,
            culture: PLAYERSTATE_SECTIONS.culture,
        };
    } finally {
        settings.customPrompts = savedCustom;
        settings.promptModes = savedModes;
        for (const key of flagKeys) settings[key] = savedFlags[key];
    }
}

export function getSystemPromptPreview(customPrompts = {}, promptModes = {}, flags = {}) {
    const savedCustom = { ...(settings.customPrompts || {}) };
    const savedModes = { ...(settings.promptModes || {}) };
    const flagKeys = Object.keys(flags || {}).filter(k => k.startsWith('enable'));
    const savedFlags = {};
    settings.customPrompts = { ...defaultSettings.customPrompts, ...customPrompts };
    settings.promptModes = { ...defaultSettings.promptModes, ...promptModes };
    for (const key of flagKeys) {
        savedFlags[key] = settings[key];
        settings[key] = Boolean(flags[key]);
    }
    try {
        const book = stBridge.currentTrackerName() || '';
        const list = buildSystemMessages(false, true, book, false, false)
            .map(m => String(m && m.content || ''))
            .filter(Boolean);
        try {
            const extra = playerstatePreviewPrompt();
            if (extra) list.push(extra);
        } catch (err) { console.warn('[worldsim] 预览拼接玩家状态失败', err); }
        return list;
    } finally {
        settings.customPrompts = savedCustom;
        settings.promptModes = savedModes;
        for (const key of flagKeys) settings[key] = savedFlags[key];
    }
}

registry.register({
    id: 'worldsim',
    name: '世界模拟',
    enabled: true,
    order: 50,
    tags: ['ws_update', 'ws_preview', 'ws_status', 'ws_summary', 'ws_big_summary'],
    settings,
    saveSettings,
    loadSettings,

    init() {
        loadSettings();

        // 角色可能比扩展晚就绪：带重试地确保追踪书存在并挂到全局
        const tryEnsure = async (attempt) => {
            if (!settings.enabled) return;
            const name = getLorebookName();
            if (!name) {
                if (attempt < 10) setTimeout(() => tryEnsure(attempt + 1), 3000);
                return;
            }
            try {
                // 先清掉「激活列表有、文件没有」的幽灵书，避免 ST 每轮报错
                await stBridge.cleanupGhostActiveBooks();
                if (lastChatId === null) lastChatId = stBridge.getContext().chatId ?? null;
                const book = await stBridge.ensureWorldbook(name);
                console.log(`[worldsim] 追踪书检查 #${attempt}:`, name, book ? 'OK' : 'FAILED');
                if (book) {
                    // 旧版本表迁移：拿当前书当最后一层之后的状态，把老式 diff 压成代号+增量
                    try {
                        const legacyV = readVersions();
                        if (legacyV && legacyV.book === name && migrateLegacyVersions(legacyV, book)) {
                            saveVersions(legacyV);
                            console.log('[worldsim] 旧版本表已迁成代号+增量');
                        }
                    } catch (e) { console.warn('[worldsim] 旧版本表迁移失败', e); }
                    // 清掉旧版本留在书里的「世界时钟」和自动扫描名册；合并混合索引；条目布局归位
                    await cleanupLegacyEntries(name);
                    await loadConfig(name);
                    await migrateWorld(name);
                    await migrateIndex(name);
                    await migrateMap(name);
                    await normalizeEntryLayout(name);
                    await stBridge.deactivateStaleAutoBooks(name);
                    await stBridge.preloadActivatedLorebooks();
                } else if (attempt < 10) {
                    setTimeout(() => tryEnsure(attempt + 1), 3000);
                }
            } catch (e) {
                console.warn('[worldsim] 初始化世界书失败', e);
            }
        };
        setTimeout(() => tryEnsure(1), 1200);

        // 兜底轮询：玩家在扩展初始化 30 秒后才点进角色卡时，CHAT_CHANGED 不一定补建世界书
        let lastPolledChar = '';
        setInterval(async () => {
            if (document.hidden) return;
            if (!settings.enabled) return;
            try {
                const char = stBridge.getCurrentCharacter();
                const charName = char && char.name ? char.name : '';
                if (!charName || charName === lastPolledChar) return;
                lastPolledChar = charName;
                const name = getLorebookName();
                if (!name) return;
                const book = await stBridge.ensureWorldbook(name);
                if (book) console.log('[worldsim] 检测到角色切换，已确保追踪书:', name);
            } catch (e) {
                console.warn('[worldsim] 角色切换补建追踪书失败', e);
            }
        }, 5000);

        // 换角色/换会话时，追踪库要跟着换，并保证它处于全局激活状态
        const ctx = stBridge.getContext();

        // 切档/新建档后重新载入世界配置（白名单/黑名单）
        window.addEventListener('nekotool:slots-changed', () => {
            const name = getLorebookName();
            if (!name) return;
            loadConfig(name, { force: true }).catch(e => console.warn('[worldsim] 世界配置加载失败', e));
            normalizeEntryLayout(name).catch(e => console.warn('[worldsim] 条目布局迁移失败', e));
        });

        if (ctx.eventSource && ctx.eventTypes?.CHAT_CHANGED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
                lastAppliedUpdate = null;
                setTimeout(async () => {
                    try {
                        if (!settings.enabled) return;
                        // 每段聊天对应自己的追踪书：新聊天自动开下一档，旧聊天切回它绑定的那一档
                        lastAppliedUpdate = readUndo();
                        const name = await bindChatBook(getLorebookName());
                        if (!name) return;
                        const book = await stBridge.ensureWorldbook(name);
                        if (!stBridge.isGloballyActivated(name)) await stBridge.mountGlobalWorldbook(name, true);
                        // 换会话：清掉上一段会话留下的剧情推演条目，避免污染新对话（同一角色卡也可能开新聊天）
                        const chatId = stBridge.getContext().chatId;
                        if (book && lastChatId !== null && chatId !== lastChatId) {
                            await stBridge.removeEntryByComment(name, '剧情推演');
                        }
                        lastChatId = chatId;
                        await stBridge.deactivateStaleAutoBooks(name);
                        await loadConfig(name);
                        await cleanupLegacyEntries(name);
                        await migrateWorld(name);
                        await migrateIndex(name);
                        await migrateMap(name);
                        await normalizeEntryLayout(name);
                    } catch (e) {
                        console.warn('[worldsim] 切换会话同步世界书失败', e);
                    }
                }, 800);
            });
        }

        // 重 roll：上一次回复作废，先回滚世界书再应用新的
        if (ctx.eventSource && ctx.eventTypes?.GENERATION_STARTED) {
            ctx.eventSource.on(ctx.eventTypes.GENERATION_STARTED, (type) => {
                const t = typeof type === 'string' ? type : (type && type.type);
                lastGenerationType = t || '';
                if (t === 'regenerate' || t === 'swipe') {
                    restoreLastApplied('重新生成');
                }
            });
        }

        // 删楼：先按逐楼版本回滚（删多楼、删中间楼也认得出）；没有版本记录时退回单层快照
        if (ctx.eventSource && ctx.eventTypes?.MESSAGE_DELETED) {
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_DELETED, (id) => {
                (async () => {
                    if (await rollbackDeletedVersion()) return;
                    if (!lastAppliedUpdate) lastAppliedUpdate = readUndo();
                    if (lastAppliedUpdate && Number(id) === lastAppliedUpdate.mesId) {
                        await restoreLastApplied('消息被删除');
                    }
                })().catch(e => console.warn('[worldsim] 删楼回滚失败', e));
            });
        }
    },

    onRequest(ctx) {
        loadSettings();
        if (!settings.enabled) return;

        // 先取本轮生成类型；impersonate 只是代写用户发言、结果写回输入框，不产生楼层，
        // 不注入追踪契约、结算也直接跳过（否则会把旧楼层当成新回合写世界书）。
        const genType = lastGenerationType;
        lastGenerationType = '';
        if (genType === 'impersonate') {
            ctx.__nt_skipSettle = true;
            return;
        }

        // 轮数直接从聊天记录里数，不写任何本地存储。
        // 不排除 is_system：插件自己的小总结会把旧楼 /hide（is_system=true），
        // 排除后会把 AI 轮数永远卡在保留条数，大总结/世界 tick 永不触发；
        // 但 ST 原生 system 消息（system-messages.js，is_system=true 且没有插件标记）不算 AI 楼层。
        const chat = ctx.chat || [];
        const aiCount = countAiMessages(chat);

        // 追踪书确实存在才注入追踪契约；被删掉时不复活、也不让模型空写
        const bookName = getLorebookName();
        const needBig = bigSummaryDue(bookName, chat.length);
        // 记下本轮用的是哪一档：生成期间用户切档时，结算仍写回发起时那一档
        ctx.__nt_bookName = bookName;
        // 本轮回复将落在第几层（1 基）。onResponse 时 chat 可能还没算上这条回复。
        // swipe / continue 是就地改最后一条消息，层号不 +1；其余（含 regenerate，ST 会先删旧楼）都 +1。
        const inPlace = genType === 'swipe' || genType === 'continue';
        ctx.__nt_replyLayer = chat.length + (inPlace ? 0 : 1);
        const includeTracking = Boolean(bookName) && stBridge.getWorldNames().includes(bookName);
        ctx.__nt_includeTracking = includeTracking;
        if (!includeTracking) {
            console.warn('[worldsim] 追踪书不存在，本轮只注入世界规则与状态栏，跳过追踪契约:', bookName || '(无角色)');
        }

        // 副 API 自动全量开启时，主 API 只写正文：不发 tick 更新提示。
        const externalAuto = externalAutoFullActive();

        // 开局世界初始化交给核心指令里的“开局读取世界书资料生成初始化内容”，不再单独注段
        // 开局地图生成：地图还没足够地点时补全
        const mapTriesNow = mapTries.get(bookName) || 0;
        const needMapGenesis = includeTracking && settings.enableMap && !mapReady.get(bookName) && !externalAuto && mapTriesNow < 5;
        if (needMapGenesis) {
            mapTries.set(bookName, mapTriesNow + 1);
            console.log(`[worldsim] 注入开局地图生成（第 ${mapTriesNow + 1} 次）`);
        }

        // 开局主线/支线生成
        const questTriesNow = questTries.get(bookName) || 0;
        const needQuestGenesis = includeTracking && settings.enableQuests && !questReady.get(bookName) && !externalAuto && questTriesNow < 5;
        if (needQuestGenesis) {
            questTries.set(bookName, questTriesNow + 1);
            console.log(`[worldsim] 注入开局主线生成（第 ${questTriesNow + 1} 次）`);
        }
        ctx.__nt_includeTracking = includeTracking;

        for (const msg of buildSystemMessages(needBig, includeTracking, bookName, needMapGenesis, needQuestGenesis)) {
            ctx.__nt_pendingSystems.push(msg);
        }

        // 后台 tick：插件硬调度角色 + 世界轮值（externalAuto 已在上文判断）
        const tickTargets = settings.enableTicks && includeTracking && !externalAuto
            ? computeTickTargets(bookName, ctx.__nt_replyLayer || chat.length + 1)
            : [];
        const worldEvery = Number(settings.worldTickEvery) || 0;
        const needWorldTick = settings.enableTicks && !externalAuto
            && worldEvery > 0 && aiCount > 0 && aiCount % worldEvery === 0;
        if (tickTargets.length || needWorldTick) {
            ctx.__nt_pendingSystems.push({
                role: 'system',
                content: buildTickPrompt({ needWorldTick, targets: tickTargets }),
            });
            console.log(`[worldsim] 后台 tick：角色=${tickTargets.map(t => t.name).join('、') || '无'} 世界=${needWorldTick}`);
        }
    },

    async onResponse({ captured, ctx }) {
        loadSettings();
        if (!settings.enabled) return;

        const reqCtx = ctx && typeof ctx === 'object' ? ctx : {};
        // impersonate 代写不产生楼层，onRequest 已标记跳过，这里也不结算
        if (reqCtx.__nt_skipSettle) {
            delete reqCtx.__nt_skipSettle;
            return;
        }

        // 快速重 roll 时排队等待上一次结算写完，而不是直接丢弃本轮内容
        const waitStart = Date.now();
        while (this._settling && Date.now() - waitStart < 8000) {
            await new Promise(r => setTimeout(r, 120));
        }
        if (this._settling) {
            console.warn('[worldsim] 上一次结算超过 8 秒仍未完成，本次跳过');
            return;
        }
        let pendingVersion = null;
        this._settling = true;
        try {

        // 用 onRequest 时记下的那一档，避免生成期间切档把结算写进新档
        const currentLorebook = reqCtx.__nt_bookName || getLorebookName();
        if (!currentLorebook) return;
        const replyLayer = Number(reqCtx.__nt_replyLayer) || (Array.isArray(stBridge.getContext().chat) ? stBridge.getContext().chat.length : 0);
        const wasTracking = reqCtx.__nt_includeTracking === true;
        delete reqCtx.__nt_bookName;
        delete reqCtx.__nt_replyLayer;
        delete reqCtx.__nt_includeTracking;

        // 先收拾模型漏到正文的标签/推演块
        sanitizeLastMessage();

        // 存在性只认 /list：/get 对不存在的书会返回假书 {entries:{}}
        if (!(await stBridge.bookExists(currentLorebook))) {
            console.warn('[worldsim] 追踪书不存在（可能已被删除），本次不写入:', currentLorebook);
            // 顺手把幽灵全局激活关掉，免得酒馆每轮报 does not exist
            if (stBridge.isGloballyActivated(currentLorebook)) {
                await stBridge.mountGlobalWorldbook(currentLorebook, false);
            }
            return;
        }

        // 强制从磁盘读，避免书被删后仍从旧缓存写回去（导致「已删除的追踪书复活」）
        let book = await stBridge.loadWorldInfoAsync(currentLorebook, true);
        if (!book || !book.entries) {
            console.warn('[worldsim] 追踪书读取失败，本次不写入:', currentLorebook);
            return;
        }
        if (!stBridge.isGloballyActivated(currentLorebook)) {
            await stBridge.mountGlobalWorldbook(currentLorebook, true);
        }

        // 本轮所有写入先进内存，结束时一次落盘
        stBridge.beginBatch(currentLorebook, book);

        // 迁移：旧版按对象拆分的条目清掉，统一改成「道具/计划/伏笔」单条目
        await stBridge.pruneLegacySplitEntries(currentLorebook);

        // 应用前存一份快照，供重 roll / 删消息时回滚
        lastAppliedUpdate = {
            chatId: stBridge.getContext().chatId ?? null,
            mesId: Math.max(0, replyLayer - 1),
            bookName: currentLorebook,
            pre: cloneBook(book),
            clockBefore: getSlotClock(currentLorebook),
            at: Date.now(),
        };
        // 这一楼的增量版本（删楼时按楼层回退用；不再把整本 pre 塞进聊天记录）
        pendingVersion = {
            bookName: currentLorebook,
            replyLayer,
            chatId: stBridge.getContext().chatId ?? null,
            preBook: lastAppliedUpdate.pre,
        };

        // 状态栏 → 时钟（只存设置，供 TOOL 菜单显示和跳跃检测）
        const clockNow = (await applyClock(currentLorebook, captured, replyLayer)) || getSlotClock(currentLorebook);
        // 地图「当前」行每轮同步
        if (settings.enableMap && clockNow && (clockNow.place || clockNow.time)) {
            await setCurrent(currentLorebook, clockNow, replyLayer);
        }

        if (captured.ws_big_summary && settings.enableBigSummary) {
            await stBridge.updateEntry(currentLorebook, '大总结', captured.ws_big_summary.trim(), true, [], {
                position: 4, depth: 9999, order: 9999, role: 2, insertion_order: 9999
            });
            book = await stBridge.loadWorldInfoAsync(currentLorebook);
            compressSmallSummary(book);
            await stBridge.persistLorebook(currentLorebook, book);
            rememberBigSummaryLayer(currentLorebook, replyLayer);
            rememberBigSummaryAt(currentLorebook, stBridge.getContext().chat?.length || 0);
        }

        if (captured.ws_summary && settings.enableSummary && !captured.ws_big_summary) {
            book = await stBridge.loadWorldInfoAsync(currentLorebook);
            let currentSum = '';
            const entry = Object.values(book?.entries || {}).find(e => e.comment === '小总结');
            if (entry && entry.content !== '（已浓缩入大总结）') currentSum = entry.content + '\n';
            await stBridge.updateEntry(currentLorebook, '小总结', currentSum + captured.ws_summary.trim(), true, [], {
                position: 4, depth: 999, order: 999, role: 2, insertion_order: 999
            });
        }
        if (captured.ws_summary || captured.ws_big_summary) {
            await stBridge.hideSummarizedMessages(settings.hideKeepCount, currentLorebook);
        }

        if (captured.ws_preview && settings.enablePreview) {
            let text = captured.ws_preview.trim();
            if (text.length > 50000) text = text.slice(-30000);
            // 剧情推演写进追踪书（常驻条目），由酒馆在下一轮自动注入；
            // 不落本地缓存，避免旧推演污染新对话/别的角色。
            await stBridge.updateEntry(currentLorebook, '剧情推演', text, true, [], {
                position: 0, depth: 0, order: 999
            });
        }

        if (wasTracking && !captured.ws_update) {
            console.warn('[worldsim] 模型没有输出 ws_update，本轮追踪未写入:', currentLorebook);
        }

        if (captured.ws_update && typeof captured.ws_update === 'string') {
            try {                const s = captured.ws_update.replace(/```json/g, '').replace(/```/g, '').trim();
                const start = s.indexOf('{');
                const end = s.lastIndexOf('}');
                if (start === -1 || end === -1) throw new Error('no json brackets');
                const data = JSON.parse(s.slice(start, end + 1));

                const cfgNow = getCachedConfig(currentLorebook);
                const blockedNow = new Set(cfgNow.blocked);
                const pinnedNow = new Set(cfgNow.pinned);

                const charsBook = await stBridge.loadWorldInfoAsync(currentLorebook);
                const touchedChars = [];
                const userCharName = stBridge.getUserName();

                if (data.chars && settings.enableChars) {
                    for (const [name, info] of Object.entries(data.chars)) {
                        const n = String(name).trim();
                        if (!n || blockedNow.has(n)) continue;
                        if (!settings.recordUserCharacter && userCharName && n === userCharName) continue;
                        // 状态核查：磁盘上已写死死亡的角色不再更新（只警告，不拦正文）
                        if (settings.enableStateCheck && characterIsDead(charsBook, n)) {
                            console.warn('[worldsim] 角色已死亡，跳过本轮更新:', n);
                            continue;
                        }
                        await updateCharacterEntry(currentLorebook, n, info, charsBook, replyLayer);
                        touchedChars.push({ name: n, info });
                    }
                }

                // 后台 tick：模型写的离屏角色，合并进角色档案
                if (data.tick && typeof data.tick === 'object' && !Array.isArray(data.tick)) {
                    for (const [name, info] of Object.entries(data.tick)) {
                        const n = String(name).trim();
                        if (!n || blockedNow.has(n) || !info || typeof info !== 'object') continue;
                        if (!settings.recordUserCharacter && userCharName && n === userCharName) continue;
                        if (settings.enableStateCheck && characterIsDead(charsBook, n)) {
                            console.warn('[worldsim] 角色已死亡，跳过本轮更新:', n);
                            continue;
                        }
                        await updateCharacterEntry(currentLorebook, n, info, charsBook, replyLayer);
                        touchedChars.push({ name: n, info });
                    }
                }

                // 刷新索引里这些角色的位置/行动/更新时间
                for (const { name, info } of touchedChars) {
                    const patch = { layer: replyLayer };
                    if (info['位置']) patch.location = String(info['位置']).trim();
                    if (info['当前行动']) patch.action = String(info['当前行动']).trim();
                    await refreshChar(currentLorebook, name, patch);
                }
                if (data.roster) {
                    // 索引由模型自己增删；插件补更新时间、过滤黑名单、保护钉住的人
                    const raw = (data.roster && typeof data.roster === 'object') ? data.roster : {};
                    const source = (raw.add && typeof raw.add === 'object') || Array.isArray(raw.del)
                        ? raw
                        : { add: raw, del: [] };
                    const add = {};
                    for (const [name, value] of Object.entries(source.add || {})) {
                        const n = String(name || '').trim();
                        if (!n || blockedNow.has(n)) continue;
                        if (!settings.recordUserCharacter && userCharName && n === userCharName) continue;
                        const base = fixRosterValue(stripRosterLayer(String(value ?? ''))) || 'T3';
                        add[n] = `${base}｜第 ${replyLayer} 层`;
                    }
                    // 黑名单允许 del（把旧行删掉）；钉住的保护，不让模型删
                    const del = Array.isArray(source.del)
                        ? source.del.map(String).filter(n => !pinnedNow.has(n))
                        : [];
                    if (Object.keys(add).length || del.length) {
                        // 角色详情走绿灯，常驻索引只存名字行
                        await syncChars(currentLorebook, add, del);
                    }
                }
                await applyTierDowngrades(currentLorebook, replyLayer);
                refreshSnapshots(currentLorebook, charsBook);
                auditBookStructure(currentLorebook, charsBook, replyLayer);
                if (data.items && settings.enableItems) {
                    const itemMap = await applyAggregateOps(currentLorebook, '道具', data.items, 900, { keyword: true });
                    if (itemMap) await syncNames(currentLorebook, 'items', Object.keys(itemMap));
                }
                if (data.plot && settings.enablePlot) {
                    await applyAggregateOps(currentLorebook, '计划', data.plot, 910, { keyword: true });
                }
                if (data.world && settings.enableWorld) {
                    const worldData = await applyWorldUpdate(currentLorebook, data.world);
                    if (worldData) {
                        const ready = worldHasStructure(worldData);
                        worldReady.set(currentLorebook, ready);
                        if (ready) genesisTries.delete(currentLorebook);
                    }
                }
                if (data.map && settings.enableMap) {
                    const mapData = await applyMapOps(currentLorebook, data.map);
                    if (mapData) {
                        mapReady.set(currentLorebook, mapHasStructure(mapData));
                    }
                }
                if (data.main && settings.enableQuests) {
                    const mainData = await applyMain(currentLorebook, data.main);
                    if (mainData) {
                        const ready = mainHasContent(mainData);
                        questReady.set(currentLorebook, ready);
                        rememberMainProgress(currentLorebook, mainData);
                        if (ready) questTries.delete(currentLorebook);
                    }
                }
                if (data.todos !== undefined) {
                    await applyTodos(currentLorebook, data.todos);
                }
                let questPrune = null;
                if (data.quests && settings.enableQuests) {
                    await applyQuests(currentLorebook, data.quests, { today: (getSlotClock(currentLorebook) || {}).time || '' });
                }
                if (settings.enableQuests) questPrune = await pruneQuests(currentLorebook, (getSlotClock(currentLorebook) || {}).time || '');
                if (data.foreshadow && settings.enableForeshadow) {
                    const foreMap = await applyAggregateOps(currentLorebook, '伏笔', data.foreshadow, 920, { keyword: true });
                    if (foreMap) await syncNames(currentLorebook, 'foreshadows', Object.keys(foreMap));
                }

                // 世界模拟 2.0：玩家档案 / 声望增量（禁注入条目 / 绿灯条目，走本轮 batch）
                if (settings.enablePlayerPanel) writePlayerDeltaToBook(charsBook, data.player);
                if (settings.enableReputation) writeReputationDeltaToBook(charsBook, data.rep);

                recordWorldChange(currentLorebook, data, replyLayer, questPrune);
                // 索引最前面放本轮事实（只在对应开关开启时；空串表示清除旧 header）
                const indexHeader = buildIndexHeader(currentLorebook, charsBook);
                await refreshBriefs(currentLorebook, null, indexHeader);
            } catch (e) {
                console.warn('[worldsim] JSON 解析失败', e, captured.ws_update);
            }
        }

        // 本轮结算后扫一遍：哪些角色的「已知」超过 10 条，下一轮追踪提示里提醒模型整理
        try {
            const scanBook = typeof stBridge.batchBook === 'function' ? stBridge.batchBook(currentLorebook) : book;
            refreshKnownOverfull(currentLorebook, scanBook);
        } catch (e) { console.warn('[worldsim] 已知条数扫描失败', e); }

        setTimeout(() => { stBridge.applyVisualKeep(); }, 1000);
        // 记录这一档最后游玩时间/层数，存档列表用
        touchSlot(currentLorebook);
        if (!window.__nt_quiet) {
            try {
                const chatNow = stBridge.getContext().chat || [];
                const last = chatNow[chatNow.length - 1];
                const sig = [
                    replyLayer,
                    last && last.send_date ? last.send_date : '',
                    last && last.mes ? last.mes.length : 0,
                    last && last.mes ? last.mes.slice(-50) : '',
                ].join('|');
                window.dispatchEvent(new CustomEvent('nekotool:auto-refresh', { detail: { book: currentLorebook, sig } }));
            } catch (_) {}
        }
        } finally {
            // 一轮结束统一落盘（只写一次）
            if (pendingVersion) {
                try {
                    const b = typeof stBridge.batchBook === 'function' ? stBridge.batchBook(pendingVersion.bookName) : null;
                    pendingVersion.postBook = b || null;
                } catch (_) {}
            }
            await stBridge.commitBatch();
            if (pendingVersion) {
                try { await recordBookVersion(pendingVersion); }
                catch (e) { console.warn('[worldsim] 记录世界书版本失败', e); }
            }
            this._settling = false;
        }
    },

    /** 诊断：列出本轮实际会注入的东西（世界书条目 + 契约提示词） */
    async getInjectionPreview() {
        loadSettings();
        const lines = [];
        const bookName = getLorebookName();
        lines.push(`追踪书：${bookName || '(未选中角色)'}`);
        if (!bookName) return lines.join('\n');

        const exists = await stBridge.bookExists(bookName);
        const active = stBridge.isGloballyActivated(bookName);
        lines.push(`文件存在：${exists ? '是' : '否'}｜全局激活：${active ? '是' : '否'}`);

        if (exists) {
            const book = await stBridge.loadWorldInfoAsync(bookName);
            const entries = Object.values(book?.entries || {});
            let chars = 0;
            lines.push(`条目数：${entries.length}`);
            for (const e of entries) {
                const kind = e.disable ? '停用' : (e.constant ? '常驻' : '关键词');
                const len = (e.content || '').length;
                chars += len;
                const head = (e.content || '').replace(/\s+/g, ' ').slice(0, 36);
                lines.push(`· [${kind}] ${e.comment || '(无标题)'} — ${len} 字 — ${head}`);
            }
            lines.push(`条目正文合计：${chars} 字（约 ${Math.round(chars / 1.6)} tokens）`);
        }

        // 预览要与首轮实际注入一致：按 onRequest 的条件（只读内存 Map，不自增计数）算出开局生成段
        const externalAuto = externalAutoFullActive();
        const mapTriesNow = mapTries.get(bookName) || 0;
        const questTriesNow = questTries.get(bookName) || 0;
        const needMapGenesis = exists && settings.enableMap && !mapReady.get(bookName) && !externalAuto && mapTriesNow < 5;
        const needQuestGenesis = exists && settings.enableQuests && !questReady.get(bookName) && !externalAuto && questTriesNow < 5;

        const systems = buildSystemMessages(false, exists, bookName, needMapGenesis, needQuestGenesis);
        let sysChars = 0;
        lines.push(`\n注入契约：${systems.length} 段`);
        for (const s of systems) {
            const c = s.content || '';
            sysChars += c.length;
            const first = (c.split('\n')[0] || '').slice(0, 28);
            lines.push(`· ${first} — ${c.length} 字`);
        }
        lines.push(`契约合计：${sysChars} 字（约 ${Math.round(sysChars / 1.6)} tokens）`);
        return lines.join('\n');
    }
});
