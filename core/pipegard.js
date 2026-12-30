import { registry } from './registry.js';
import { stBridge } from './st_bridge.js';
import { settings as coreSettings } from './settings.js';

/**
 * 竖线护栏：正文里的分段被写成了「 | 」，就还原成空行分段。
 *
 * 起因：状态栏的字段提示用了 `时间: X | 地点: X | 天气: X` 这种写法，
 * 模型会照着在自己的正文里也用竖线连句子，结果整篇挤成一行。
 * 所以两头一起堵：提示词不再用竖线示范（modules/worldsim.js 的 buildStatusPrompt），
 * 已经写坏的消息在这里就地修好（连 swipe / display_text 一起改，否则重渲染又回旧文本）。
 */

const pgSettings = { enabled: true, autoRepair: true };

/**
 * 把「后台块」用等长空格盖住，索引位置不变，这样后面的区间判断就不会把
 * `<COT>` 这种开在正文前面的标签当成正文的起点。
 * 病历（2026-11-29 用户报的）：消息以 <COT>…</COT> 开头时，旧逻辑在 index 0 就撞上标签，
 * 正文区间算出来是空的，于是正文里那 37 根竖线一根都没被修。
 */
function maskBlocks(text) {
    const patterns = [
        /<COT>[\s\S]*?<\/COT>/gi,
        /<cot>[\s\S]*?<\/cot>/gi,
        /<THINK>[\s\S]*?<\/THINK>/gi,
        /<thinking>[\s\S]*?<\/thinking>/gi,
    ];
    let masked = String(text ?? '');
    for (const re of patterns) {
        masked = masked.replace(re, (block) => block.replace(/[^\n]/g, ' '));
    }
    return masked;
}

/** 只处理正文区间：优先 <content>…</content>，没有就取到第一个后台标签之前（后台块已盖住） */
function bodySpans(text) {
    const spans = [];
    const re = /<content>([\s\S]*?)<\/content>/gi;
    let m;
    while ((m = re.exec(text))) spans.push([m.index + 9, m.index + 9 + m[1].length]);
    if (spans.length) return spans;
    const masked = maskBlocks(text);
    const cut = masked.search(/\[\[NT_STATUS\]\]|<[A-Za-z_]+[:\s>]/);
    const end = cut === -1 ? text.length : cut;
    // 起点要跳过开头那块后台块。
    // 病历（2026-12-01 23:59）：模型把正文的 <content> 写坏（` | <content> | `）之后，
    // stripBrokenContentTags 先把标签换成换行，上面那条 has-content 分支就再也命中不了，
    // 于是掉进这里，算出 [0, 5031]——整块 <COT> 思考都被当成正文，一修就把思考重排了。
    // 症状还是「竖线没修好」，因为 stripBrokenContentTags 刚插进去的那个换行让 newlines 不再等于 0。
    let start = 0;
    const lead = text.match(/^\s*<(?:COT|cot|THINK|thinking)>[\s\S]*?<\/(?:COT|cot|THINK|thinking)>\s*/i);
    if (lead) start = lead[0].length;
    if (end > start && text.slice(start, end).trim()) spans.push([start, end]);
    return spans;
}

/**
 * 修漏出来的状态标签：模型把 <ws_status> 写进正文、又忘了闭合时，
 * 屏幕上就会明晃晃地显示一行标签。这里把它换成状态栏能认的机器标记，
 * 字段之间统一用竖线，交给 textmanager 升级成样式条。
 */
export function repairStatusTag(text) {
  let s = String(text ?? '');
  if (!s || s.indexOf('<ws_status>') === -1) return s;
  // 只在正文区间里找：COT / thinking 这类后台块先盖成等长空格，
  // 找到的位置再回原文替换。模型在思考里演练状态栏格式是常事，
  // 不遮的话那一段会被当成真状态栏改掉，思考就少一截——那是不可逆的。
  const start = maskBlocks(s).search(/<ws_status>/i);
  if (start < 0) return s;
  // 2026-12-31 05:09：新版提示词让模型把状态栏写成四行（时间 / 地点 / 天气 / 温度），
  // 旧正则只吃第一行，后三行就漏成正文。现在：有闭合标签就吃到闭合；
  // 缺闭合时只吃连续的「字段: 值」行，遇到空行或正文行立刻停，不吞消息尾巴。
  const openEnd = start + '<ws_status>'.length;
  const tail = s.slice(openEnd);
  const closeIdx = tail.search(/<\/ws_status>/i);
  let rawBody;
  let end;
  if (closeIdx >= 0) {
    rawBody = tail.slice(0, closeIdx);
    const afterClose = tail.slice(closeIdx).match(/^<\/ws_status>[ \t]*/i);
    end = openEnd + closeIdx + (afterClose ? afterClose[0].length : '</ws_status>'.length);
  } else {
    const lines = tail.split('\n');
    const taken = [];
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const t = raw.replace(/<\/?content>/gi, ' ').trim();
      const step = raw.length + (i < lines.length - 1 ? 1 : 0);
      if (!t) {
        // 新版提示词是 `<ws_status>` 单独一行、字段从下一行开始，开头的空行直接跳过
        if (taken.length === 0) { used += step; continue; }
        break;
      }
      const parts = t.split(/[|｜]/).map(x => x.trim()).filter(Boolean);
      if (!parts.length || !parts.some(f => /^[^:：\s]{1,10}[:：]/.test(f))) break;
      taken.push(raw);
      used += step;
    }
    rawBody = taken.join('\n');
    end = openEnd + used;
  }
  const fields = rawBody
    .replace(/<\/?content>/gi, ' ')
    .split(/[|｜\n]/)
    .map(x => x.trim())
    .filter(Boolean);
  // 只认真的像状态栏的（至少一个「字段: 值」），免得把正文里随手写的 <ws_status> 也吃掉
  if (!fields.length || !fields.some(f => /^[^:：\s]{1,10}[:：]/.test(f))) return s;
  const marker = `\n\n[[NT_STATUS]]${fields.join(' | ')}\n`;
  // 前面紧贴正文时补一个空行，不然状态条会粘在句子尾巴上
  const before = s.slice(0, start);
  const glue = /\n\s*$/.test(before) ? '' : '\n\n';
  s = before + glue + marker + s.slice(end);
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

/** content 只是模型自己的包裹标记，酒馆不显示也不认，留着就会在正文里露出「 | </content>」 */
export function stripBrokenContentTags(text) {
  const s = String(text ?? '');
  if (!/<\/?content>/i.test(s)) return s;
  return s
    .replace(/[ \t]*\|?[ \t]*<\/?content>[ \t]*\|?[ \t]*/gi, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '');
}

/**
 * 模型偶尔只写了 `<COT>`、忘了写 `</COT>`。
 * 病历（2026-11-30 19:56 用户报的「修状态栏给我 cot 隐藏修没了」）：
 * 酒馆里「隐藏思维链」那条正则靠 `</COT>` 定位（([\s\S]*)<\/COT>），
 * 少了闭合标签整条就匹配不上，整块 think 原样摊在正文前面。
 * 实测她备份里第 12、32 层都是这个形状：`<COT>` 开头、无 `</COT>`、
 * 整条只有三段（思考 / 正文 / [[NT_STATUS]]），所以补在第一个空行前就是正位置。
 * 只补缺的，已经有闭合标签的一个字都不碰。
 */
export function closeMissingCot(text) {
    const s = String(text ?? '');
    if (!/^\s*<COT>/i.test(s)) return s;
    if (/<\/COT>/i.test(s)) return s;
    const cut = s.indexOf('\n\n');
    if (cut <= 0) return s;
    return s.slice(0, cut) + '\n</COT>' + s.slice(cut);
}

/**
 * 2026-12-31 05:15：模型把状态栏直接写成 `[[NT_STATUS]]` 后换行的四行字段。
 * 酒馆把换行渲染成 <br>，四行会落在不同的文本节点里，前端只认单个节点就找不到字段。
 * 这里先在消息文本层折叠成一行：`[[NT_STATUS]]时间: … | 地点: … | 天气: … | 温度: …`。
 * COT / thinking 里的示例不动；遇到空行或正文行就停，不吞正文。
 */
export function flattenStatusBlocks(text) {
    const s = String(text ?? '');
    if (!s || s.indexOf('[[NT_STATUS]]') === -1) return s;
    const masked = maskBlocks(s);
    let out = '';
    let last = 0;
    let changed = false;
    const re = /\[\[NT_STATUS\]\]/g;
    let m;
    while ((m = re.exec(masked))) {
        const start = m.index;
        const markEnd = start + m[0].length;
        const lineEnd = masked.indexOf('\n', markEnd);
        const stop = lineEnd === -1 ? masked.length : lineEnd;
        if (masked.slice(markEnd, stop).trim()) continue; // 同一行已经有字段，不动
        let pos = stop + 1;
        const fields = [];
        let end = markEnd;
        while (pos < s.length) {
            const nl = s.indexOf('\n', pos);
            const lineStop = nl === -1 ? s.length : nl;
            const t = s.slice(pos, lineStop).trim();
            if (!t) break;
            if (!/[|｜]/.test(t) && !/^[^:：\s]{1,10}[:：]/.test(t)) break;
            fields.push(t);
            end = lineStop;
            if (nl === -1) break;
            pos = nl + 1;
        }
        if (!fields.length) continue;
        out += s.slice(last, start) + '[[NT_STATUS]]' + fields.join(' | ');
        last = end;
        re.lastIndex = Math.max(markEnd, end);
        changed = true;
    }
    if (!changed) return s;
    out += s.slice(last);
    return out;
}

/**
 * 模型偶尔把状态栏写两遍（两条 [[NT_STATUS]] 行）。
 * 正文里只留最后一条，前面重复的连行带紧贴的空白一起删掉。
 * COT / thinking 里的格式示例不动（先遮住再找）。
 */
export function dedupeStatus(text) {
    const s = String(text ?? '');
    if (!s || s.indexOf('[[NT_STATUS]]') === -1) return s;
    const masked = maskBlocks(s);
    // 2026-12-31：状态栏可能是多行（时间 / 地点 / 天气 / 温度 各一行），
    // 旧正则只删标记所在的那一行，重复块的后三行会留在正文里。
    const blocks = [];
    const re = /\[\[NT_STATUS\]\]/g;
    let m;
    while ((m = re.exec(masked))) {
        const start = m.index;
        const markEnd = start + m[0].length;
        let end = markEnd;
        const lineEnd = masked.indexOf('\n', markEnd);
        const lineStop = lineEnd === -1 ? masked.length : lineEnd;
        const sameLine = masked.slice(markEnd, lineStop).trim();
        if (sameLine) {
            end = lineStop;
        } else {
            let pos = lineStop + 1;
            while (pos <= masked.length) {
                const nl = masked.indexOf('\n', pos);
                const stop = nl === -1 ? masked.length : nl;
                const t = masked.slice(pos, stop).trim();
                if (!t) break;
                if (!/[|｜]/.test(t) && !/^[^:：\s]{1,10}[:：]/.test(t)) break;
                end = stop;
                if (nl === -1) break;
                pos = nl + 1;
            }
        }
        blocks.push([start, end]);
        re.lastIndex = Math.max(markEnd, end);
    }
    if (blocks.length <= 1) return s;
    let out = s;
    for (let i = blocks.length - 2; i >= 0; i--) {
        const [a, b] = blocks[i];
        let e = b;
        while (e < out.length && /\s/.test(out[e])) e++;
        out = out.slice(0, a) + out.slice(e);
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 兜底：模型把总结标签写成 [[NT_SUMMARY]] / [[NT_BIG_SUMMARY]] 这种方括号形态时，
 * 别让它露在正文里。思考块里的示例不动；只摘掉这一行，后面的正文原样保留。
 */
export function stripLeakedNtSummary(text) {
    const s = String(text ?? '');
    if (!/\[\[\s*NT_(?:BIG_)?SUMMARY\s*\]\]/i.test(s)) return s;
    const parts = s.split(/(<(?:COT|THINK|thinking|thought)>[\s\S]*?<\/(?:COT|THINK|thinking|thought)>)/gi);
    return parts.map((seg, i) => (i % 2 ? seg : seg
        .replace(/\n?[ \t]*\[\[\s*NT_(?:BIG_)?SUMMARY\s*\]\][^\n]*/gi, '')
        .replace(/\n{3,}/g, '\n\n'))).join('').trim();
}

/** 把正文里的「 | 」还原成空行；表格、日程这类本来就该有竖线的不动 */
export function fixPipes(text) {
    return dedupeStatus(flattenStatusBlocks(stripLeakedNtSummary(fixPipesCore(text))));
}

function fixPipesCore(text) {
    let s = String(text ?? '');
    if (!s) return s;
    s = repairStatusTag(stripBrokenContentTags(closeMissingCot(s)));
    const spans = bodySpans(s);
    if (!spans.length) return s;

    let out = '';
    let last = 0;
    let touched = 0;

    for (const [a, b] of spans) {
        out += s.slice(last, a);
        let seg = s.slice(a, b);
        const pipes = seg.match(/[|｜]/g) || [];
        const newlines = (seg.match(/\n/g) || []).length;
        const tableRows = seg.match(/(?:^|\n)[ \t]*[|｜][^\n]*[|｜]/g) || [];
        // 至少三处竖线，且不是 markdown 表格：整段没有任何换行，或者表格行不到两行，就认定是「分段塌成一行」
        if (pipes.length >= 3 && (newlines === 0 || tableRows.length < 2)) {
            const before = seg;
            seg = seg
                .replace(/[ \t]*[|｜][ \t]*/g, '\n\n')
                .replace(/\n{3,}/g, '\n\n')
                .replace(/^[\s\n]+/, '')
                .replace(/\s+$/, '');
            if (seg !== before) touched++;
        }
        out += seg;
        last = b;
    }
    out += s.slice(last);
    return touched ? out : s;
}

function refreshDom(index, msg) {
    try {
        const ctx = stBridge.getContext();
        if (typeof ctx.updateMessageBlock === 'function') ctx.updateMessageBlock(index, msg);
    } catch (e) {
        console.warn('[nekotools] 竖线护栏刷新消息失败', e);
    }
}

let repairing = false;

/** 扫一遍聊天记录，把塌成一行的正文修回分段 */
export function repairChatPipes({ all = false, max = 40 } = {}) {
    if (!pgSettings.autoRepair || repairing) return 0;
    const ctx = stBridge.getContext();
    const chat = ctx?.chat || [];
    if (!chat.length) return 0;
    repairing = true;
    const start = all ? 0 : Math.max(0, chat.length - max);
    let fixedCount = 0;
    try {
        for (let i = start; i < chat.length; i++) {
            const msg = chat[i];
            if (!msg || msg.is_system || !msg.mes) continue;
            const fixed = fixPipes(msg.mes);
            if (fixed === msg.mes) continue;

            const swipeId = msg.swipe_id;
            const oldSwipe = (Array.isArray(msg.swipes) && Number.isInteger(swipeId)
                && typeof msg.swipes[swipeId] === 'string') ? msg.swipes[swipeId] : null;
            const oldDisplay = (msg.extra && typeof msg.extra.display_text === 'string')
                ? msg.extra.display_text : null;

            if (oldSwipe !== null) msg.swipes[swipeId] = fixPipes(oldSwipe);
            if (oldDisplay !== null) msg.extra.display_text = fixPipes(oldDisplay);
            msg.mes = fixed;
            refreshDom(i, msg);
            fixedCount++;
        }
        if (fixedCount) {
            console.log(`[nekotools] 竖线护栏：修好 ${fixedCount} 条被压成一行的正文`);
            Promise.resolve(ctx.saveChat?.()).catch(() => {});
        }
    } finally {
        repairing = false;
    }
    return fixedCount;
}

registry.register({
    id: 'pipegard',
    name: '竖线护栏',
    enabled: true,
    order: 85,
    settings: pgSettings,

    loadSettings() { Object.assign(pgSettings, coreSettings.get('pipegard')); },
    saveSettings() { coreSettings.set('pipegard', pgSettings); },

    init() {
        this.loadSettings();
        const ctx = stBridge.getContext();
        const ev = ctx?.eventTypes || {};
        const names = [ev.MESSAGE_RECEIVED, ev.GENERATION_ENDED, ev.GENERATION_STOPPED, ev.CHAT_CHANGED]
            .filter(Boolean);
        for (const name of names) {
            ctx.eventSource?.on(name, () => setTimeout(() => {
                try { repairChatPipes({ max: 6 }); } catch (e) { console.warn('[nekotools] 竖线护栏', e); }
            }, 120));
        }
        // 初次加载：把已经写成这样的旧楼层补修一遍
        setTimeout(() => {
            try { repairChatPipes({ max: 40 }); } catch (e) { console.warn('[nekotools] 竖线护栏', e); }
        }, 1200);
    }
});
