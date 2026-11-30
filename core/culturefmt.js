// 文娱作品的纯函数层：只做解析、规整、合并，不碰 DOM、不碰 ST。
// 出生理由（2026-11-29 11:20）：用户说「文娱创作容易坏，对不齐格式，或者把之前的删了」。
// 旧代码只会 JSON.parse，parse 失败就只显示原文，parse 成功就整段覆盖写回去——
// 于是模型手一抖少写一部作品，旧作品就从档案里消失，没有任何地方能找回来。
// 这里把两件事拆开：容错解析（认得代码块、前后废话、尾逗号），和合并（旧作品一律不丢）。

export const CULTURE_TITLE = '文娱作品';
export const CULTURE_BACKUP_TITLE = '文娱作品·备份';
export const HEAT_LEVELS = ['冷清', '小有名气', '热门', '爆火', '现象级'];

const WORK_DEFAULTS = {
    type: '作品',
    status: '创作中',
    quality: '一般',
    heat: '冷清',
    spread: '本地',
    reputation: '一般',
};

const asText = (v, fallback = '') => {
    if (v === null || v === undefined) return fallback;
    if (typeof v === 'string') return v.trim() || fallback;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return fallback;
};

const asList = (v) => {
    if (Array.isArray(v)) return v.map(x => asText(x)).filter(Boolean).slice(0, 20);
    const t = asText(v);
    return t ? [t] : [];
};

function stripFences(text) {
    let s = String(text || '').replace(/^\uFEFF/, '').trim();
    // ```json ... ``` / ``` ... ```
    const fence = s.match(/```[a-zA-Z]*\s*([\s\S]*?)```/);
    if (fence) s = fence[1].trim();
    return s;
}

function dropTrailingCommas(s) {
    return s.replace(/,(\s*[}\]])/g, '$1');
}

function tryJson(s) {
    if (!s) return undefined;
    try { return JSON.parse(s); } catch (_) {}
    try { return JSON.parse(dropTrailingCommas(s)); } catch (_) {}
    return undefined;
}

/**
 * 容错解析。认得：
 *   1. 干净的 {works:[...]}
 *   2. 包在 ```json 代码块里
 *   3. 前后有话，JSON 夹在中间
 *   4. 直接给了一个作品数组 [...]
 * 认不出来返回 null，绝不抛。
 */
/**
 * 把一段文本里所有「配平的」顶层 {...} 抠出来。
 * 病历（2026-11-29 用户遇到的）：条目里躺着两个 JSON 对象首尾粘在一起
 *   {"works":[三卷],"lastMonth":"2018年11月"},{"title":"Extra卷",...,"awards":[...]}],"lastMonth":"2019年01月"}
 * 整段 parse 一定失败，掐头去尾也救不回来，只能一个个对象单独捡。
 */
export function extractObjects(text) {
    const s = String(text || '');
    const out = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
        if (ch === '}') {
            depth--;
            if (depth === 0 && start >= 0) {
                out.push(s.slice(start, i + 1));
                start = -1;
            }
            if (depth < 0) depth = 0;
        }
    }
    return out;
}

/** 一次性把「粘连 / 缺壳 / 多段」的文本尽量拼成一份状态；拼不出来给 null。 */
export function recoverCulture(text) {
    const pieces = extractObjects(text);
    if (!pieces.length) return null;
    const works = [];
    let lastMonth = '';
    let hit = false;
    for (const piece of pieces) {
        const data = tryJson(piece);
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        if (Array.isArray(data.works)) {
            works.push(...data.works);
            hit = true;
        } else if (data.title) {
            // 缺了 works 外壳的裸作品对象
            works.push(data);
            hit = true;
        }
        if (typeof data.lastMonth === 'string' && data.lastMonth) lastMonth = data.lastMonth;
    }
    if (!hit) return null;
    // 粘连文本里最后那个 lastMonth 可能落在配平括号外面，正则以「文本里最后一个」为准
    const found = [...String(text || '').matchAll(/"lastMonth"\s*:\s*"([^"]*)"/g)];
    if (found.length) lastMonth = found[found.length - 1][1];
    const state = normalizeCulture({ works });
    if (lastMonth) state.lastMonth = lastMonth;
    return state;
}

export function tolerantParse(text) {
    const raw = String(text || '');
    const candidates = [];
    const bare = stripFences(raw);
    candidates.push(bare);

    const firstBrace = bare.indexOf('{');
    const lastBrace = bare.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(bare.slice(firstBrace, lastBrace + 1));

    const firstBracket = bare.indexOf('[');
    const lastBracket = bare.lastIndexOf(']');
    if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(bare.slice(firstBracket, lastBracket + 1));

    for (const c of candidates) {
        const data = tryJson(c);
        if (!data) continue;
        if (Array.isArray(data)) return normalizeCulture({ works: data });
        if (data && typeof data === 'object' && Array.isArray(data.works)) return normalizeCulture(data);
    }
    // 最后一道：粘连/缺壳的情况，逐个对象捡回来
    return recoverCulture(raw);
}

/** 把一部作品补成齐全的形状，缺的字段用默认值，多的字段原样留着。 */
export function normalizeWork(work) {
    const src = (work && typeof work === 'object') ? work : {};
    const out = { ...src };
    out.title = asText(src.title, '未命名');
    for (const [k, v] of Object.entries(WORK_DEFAULTS)) {
        out[k] = asText(src[k], v);
    }
    let score = Number(src.heatScore);
    if (!Number.isFinite(score)) score = 0;
    out.heatScore = Math.max(0, Math.min(100, Math.round(score)));
    out.comments = asList(src.comments);
    out.awards = asList(src.awards);
    return out;
}

/** 整份状态规整：works 一定是数组，同名作品只留最后一条。 */
export function normalizeCulture(state) {
    const src = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
    const list = Array.isArray(src.works) ? src.works : [];
    const byTitle = new Map();
    for (const w of list) {
        const n = normalizeWork(w);
        byTitle.set(n.title, n);
    }
    const out = { ...src, works: [...byTitle.values()] };
    return out;
}

/**
 * 合并：以 old 为底，new 覆盖同名字段，old 里 new 没有的作品一律保留。
 * 这是「把之前的删了」这个病的正药：不管模型这轮写了什么，写过的作品不消失。
 */
export function mergeWorks(oldState, newState) {
    const oldList = normalizeCulture(oldState || { works: [] }).works;
    const newList = normalizeCulture(newState || { works: [] }).works;
    // 归一化会把缺字段补成默认值，所以「这轮到底有没有写这个字段」只能从原始对象看
    const rawNew = (newState && Array.isArray(newState.works)) ? newState.works : [];
    const rawByTitle = new Map();
    for (const w of rawNew) {
        if (w && typeof w === 'object') rawByTitle.set(asText(w.title, '未命名'), w);
    }

    const byTitle = new Map();
    for (const w of oldList) byTitle.set(w.title, w);
    for (const w of newList) {
        const prev = byTitle.get(w.title);
        if (!prev) { byTitle.set(w.title, w); continue; }
        const raw = rawByTitle.get(w.title) || {};
        const merged = { ...prev, ...w };
        // 这轮没写的字段，保留旧的（她的话：别把之前的删了）
        for (const k of Object.keys(WORK_DEFAULTS)) {
            if (!(k in raw) && prev[k]) merged[k] = prev[k];
        }
        if (!('heatScore' in raw) && Number.isFinite(Number(prev.heatScore))) merged.heatScore = prev.heatScore;
        if (!Array.isArray(raw.comments) && prev.comments.length) merged.comments = prev.comments;
        if (!Array.isArray(raw.awards) && prev.awards.length) merged.awards = prev.awards;
        byTitle.set(w.title, merged);
    }
    const state = normalizeCulture({ ...(oldState || {}), ...(newState || {}), works: [...byTitle.values()] });
    return state;
}

/** 给自检用：把状态压成一行，方便比较。 */
export function fingerprint(state) {
    return JSON.stringify(normalizeCulture(state || {}).works);
}
