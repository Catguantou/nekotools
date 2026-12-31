// 2026-12-31 21:43：ws_update 的输出换成轻量行标签，省掉嵌套 JSON 的括号引号。
// 解析做成宽进：推荐一种写法，同时认括号、全角符号、行首点号、加减号的各种写法。
// 认不出的块和字段只丢那一行，绝不让整轮作废；模型要是照旧写了 JSON，调用方走老路。

const ALIASES = {
    c: 'char', char: 'char', chars: 'char', '角色': 'char',
    t: 'tick', tick: 'tick',
    i: 'item', item: 'item', items: 'item', '道具': 'item',
    p: 'plot', plot: 'plot', '计划': 'plot',
    f: 'fore', fore: 'fore', foreshadow: 'fore', foreshadows: 'fore', '伏笔': 'fore',
    q: 'quest', quest: 'quest', quests: 'quest', '任务': 'quest',
    r: 'roster', roster: 'roster', '名簿': 'roster',
    w: 'world', world: 'world', '世界': 'world',
    m: 'map', map: 'map', '地图': 'map',
    main: 'main', '主线': 'main',
    todo: 'todos', todos: 'todos', '事项': 'todos',
    player: 'player', '玩家': 'player',
    rep: 'rep', '声望': 'rep',
};

function listOf(v) {
    return String(v ?? '').split(/[,，、]\s*/).map(s => s.trim()).filter(Boolean);
}

function pushArr(o, k, v) {
    if (!Array.isArray(o[k])) o[k] = [];
    o[k].push(String(v ?? '').trim());
}

function matchHeader(line) {
    let tok = '', rest = '', m;
    if ((m = line.match(/^[\[【]\s*([^\]】]+?)\s*[\]】]\s*(.*)$/))) {
        tok = m[1].trim();
        rest = m[2].trim();
    } else if ((m = line.match(/^([A-Za-z\u4e00-\u9fff]{1,8})\s*([+-])?(?:\s+|[:：]\s+)(.+)$/))) {
        tok = m[1] + (m[2] || '');
        rest = m[3].trim();
    } else if ((m = line.match(/^([A-Za-z\u4e00-\u9fff]{1,8})\s*([+-])?$/))) {
        tok = m[1] + (m[2] || '');
    } else {
        return null;
    }
    let base = tok, sign = '';
    const sm = tok.match(/^([A-Za-z\u4e00-\u9fff]+?)([+-])$/);
    if (sm) { base = sm[1]; sign = sm[2]; }
    const kind = ALIASES[base] || ALIASES[base.toLowerCase()];
    if (!kind) return null;
    if (kind === 'world' || kind === 'map') {
        return { kind, sign, name: rest, fields: [], inline: true };
    }
    let name = rest, value = null;
    const eq = rest.indexOf('=');
    if (eq >= 0) { name = rest.slice(0, eq).trim(); value = rest.slice(eq + 1).trim(); }
    const b = { kind, sign, name, fields: [] };
    if (value !== null) b.fields.push({ key: '__value', sign: '=', value });
    return b;
}

function matchField(line) {
    const m = line.match(/^([^=:：]+?)\s*(\+=|-=|=|:|：|\+|-)\s*([\s\S]*)$/);
    if (!m) return null;
    const key = m[1].trim();
    if (!key || key.includes('<')) return null;
    let value = m[3].trim();
    if (m[2] === '+' || m[2] === '-') value = value.replace(/^[=:：]\s*/, '');
    return { key, sign: m[2], value };
}

function infoFromFields(fields) {
    const info = {};
    for (const f of fields) {
        const k = String(f.key || '').trim();
        if (!k || k === '__value') continue;
        const v = String(f.value ?? '').trim();
        const plus = f.sign === '+=' || f.sign === '+' || f.sign === '=' || f.sign === ':' || f.sign === '：';
        const minus = f.sign === '-=' || f.sign === '-';
        if (k === '关键记忆' || k === '已知' || k === '秘密') {
            if (minus) pushArr(info, '删除' + k, v);
            else if (plus) pushArr(info, k, v);
            continue;
        }
        if (k === '人际关系' || k === '关系') {
            if (minus) { continue; }
            const rel = info['人际关系'] || (info['人际关系'] = {});
            const i = v.search(/[：:]/);
            if (i > 0) rel[v.slice(0, i).trim()] = v.slice(i + 1).trim();
            else if (v) rel[v] = '';
            continue;
        }
        if (k.startsWith('人际关系.') || k.startsWith('关系.')) {
            const who = k.replace(/^(?:人际关系|关系)\./, '').trim();
            if (who && !minus) (info['人际关系'] || (info['人际关系'] = {}))[who] = v;
            continue;
        }
        if (k === '日程') {
            const sched = info['日程'] || (info['日程'] = {});
            for (const part of v.split(/[;；]/)) {
                const i = part.search(/[：:]/);
                if (i > 0) sched[part.slice(0, i).trim()] = part.slice(i + 1).trim();
            }
            continue;
        }
        if (k.startsWith('日程_') || k.startsWith('日程.')) {
            const at = k.replace(/^日程[_\.]/, '').trim();
            if (at && !minus) (info['日程'] || (info['日程'] = {}))[at] = v;
            continue;
        }
        if (k === '删除日程') { pushArr(info, '删除日程', v); continue; }
        if (k === '删除关键记忆' || k === '删除已知' || k === '删除秘密') { pushArr(info, k, v); continue; }
        if (k === '关键词') {
            if (minus) {
                const arr = listOf(v);
                info['关键词'] = (info['关键词'] || []).filter(x => !arr.includes(x));
            } else {
                info['关键词'] = [...(info['关键词'] || []), ...listOf(v)];
            }
            continue;
        }
        if (minus) delete info[k];
        else if (plus) info[k] = v;
    }
    return info;
}

function addItemLike(store, blocks, block) {
    const val = {};
    for (const f of block.fields || []) {
        if (f.key === '__value') { if (!val['描述']) val['描述'] = f.value; continue; }
        if (f.key === '关键词') val['关键词'] = listOf(f.value);
        else val[f.key] = f.value;
    }
    store.add[block.name] = val;
}

function valueOf(block) {
    for (const f of block.fields || []) {
        if (f.key === '__value' || f.key === '描述' || f.key === '内容') return f.value;
    }
    return (block.fields || []).map(f => f.value).filter(Boolean).join('｜');
}

export function parseWsUpdate(raw) {
    let s = String(raw ?? '').trim();
    if (!s) return null;
    s = s.replace(/^```[A-Za-z]*\s*/, '').replace(/```\s*$/, '').trim();
    s = s.replace(/^<ws_update>/i, '').replace(/<\/ws_update>$/i, '').trim();
    if (!s || s.startsWith('{')) return null; // JSON 走老路

    const blocks = [];
    const loose = {};
    let looseKey = '';
    let cur = null;
    const flush = () => { if (cur) { blocks.push(cur); cur = null; } };
    for (let rawLine of s.split(/\r?\n/)) {
        let line = rawLine.replace(/^\uFEFF/, '').trim();
        if (!line || /^<\/?ws_/i.test(line) || line === '```') continue;
        line = line.replace(/^(?:[-*•·]\s+|\d+[.、)]\s*)/, '').trim();
        if (!line) continue;
        const h = matchHeader(line);
        if (h) { flush(); cur = h; looseKey = ''; continue; }
        const f = matchField(line);
        if (f) {
            if (cur) cur.fields.push(f);
            else if (/^(summary|bigsummary|big_summary|小总结|大总结)$/i.test(f.key)) {
                looseKey = /^(bigsummary|big_summary|大总结)$/i.test(f.key) ? 'bigSummary' : 'summary';
                loose[looseKey] = f.value;
            }
            continue;
        }
        if (cur && cur.fields.length) {
            const last = cur.fields[cur.fields.length - 1];
            last.value = (last.value ? last.value + '\n' : '') + line;
        } else if (looseKey) {
            loose[looseKey] = (loose[looseKey] ? loose[looseKey] + '\n' : '') + line;
        }
    }
    flush();

    const data = { ...loose };
    for (const b of blocks) {
        try {
            apply(b);
        } catch (_) { /* 单块出错不拖累别的块 */ }
    }
    function apply(b) {
        if (!b || !b.kind) return;
        if (b.kind === 'char' || b.kind === 'tick') {
            if (!b.name) return;
            const key = b.kind === 'char' ? 'chars' : 'tick';
            const info = infoFromFields(b.fields);
            if (Object.keys(info).length) (data[key] || (data[key] = {}))[b.name] = info;
            return;
        }
        if (b.kind === 'item' || b.kind === 'plot' || b.kind === 'fore') {
            const key = b.kind === 'item' ? 'items' : (b.kind === 'plot' ? 'plot' : 'foreshadow');
            const st = data[key] || (data[key] = { add: {}, del: [] });
            if (!Array.isArray(st.del)) st.del = [];
            if (b.sign === '-') { if (b.name) st.del.push(b.name); return; }
            if (b.name) addItemLike(st, null, b);
            return;
        }
        if (b.kind === 'quest') {
            const st = data.quests || (data.quests = { add: {}, del: [] });
            if (!Array.isArray(st.del)) st.del = [];
            if (b.sign === '-') { if (b.name) st.del.push(b.name); return; }
            if (b.name) st.add[b.name] = valueOf(b);
            return;
        }
        if (b.kind === 'roster') {
            const st = data.roster || (data.roster = { add: {}, del: [] });
            if (!Array.isArray(st.del)) st.del = [];
            if (b.sign === '-') { if (b.name) st.del.push(b.name); return; }
            if (b.name) st.add[b.name] = valueOf(b) || b.name;
            return;
        }
        if (b.kind === 'world') {
            const st = data.world || (data.world = {});
            const m = String(b.name || '').match(/^([^|｜]+?)\s*[|｜]\s*([^=]+?)\s*=\s*([\s\S]*)$/);
            if (!m) return;
            let kind = m[1].trim();
            const name = m[2].trim();
            const value = m[3].trim();
            if (kind === '新闻' || kind === '新闻日报') kind = '新闻日报';
            if (!['国家', '势力', '新闻日报'].includes(kind)) return;
            if (b.sign === '-') {
                st.del = st.del || {};
                if (!Array.isArray(st.del[kind])) st.del[kind] = [];
                st.del[kind].push(name);
            } else {
                (st[kind] || (st[kind] = {}))[name] = value;
            }
            return;
        }
        if (b.kind === 'map') {
            const st = data.map || (data.map = {});
            const m = String(b.name || '').match(/^([^=]+?)\s*=\s*([\s\S]*)$/);
            if (!m) return;
            const parts = m[1].split(/[|｜]/).map(x => x.trim()).filter(Boolean);
            const value = m[2].trim();
            if (!parts.length) return;
            const kind = parts[0];
            if (kind === '区域' || kind === 'region' || kind === 'regions') {
                if (b.sign === '-') ((st.del || (st.del = {})).regions || (st.del.regions = [])).push(parts[1]);
                else (st.regions || (st.regions = {}))[parts[1]] = value;
            } else if (kind === '城市' || kind === 'city' || kind === 'cities') {
                if (b.sign === '-') ((st.del || (st.del = {})).cities || (st.del.cities = [])).push(parts[2] || parts[1]);
                else { ((st.cities || (st.cities = {}))[parts[1]] ||= {})[parts[2]] = value; }
            } else if (kind === '地点' || kind === 'site' || kind === 'sites') {
                if (b.sign === '-') ((st.del || (st.del = {})).sites || (st.del.sites = [])).push(parts[2] || parts[1]);
                else { ((st.sites || (st.sites = {}))[parts[1]] ||= {})[parts[2]] = value; }
            }
            return;
        }
        if (b.kind === 'main') {
            const info = {};
            for (const f of b.fields || []) {
                if (f.key === '__value') continue;
                if (f.key === '进度') { const n = Number(f.value); if (Number.isFinite(n)) info['进度'] = n; else info['进度'] = f.value; }
                else info[f.key] = f.value;
            }
            if (Object.keys(info).length) data.main = { ...(data.main || {}), ...info };
            return;
        }
        if (b.kind === 'todos') {
            if (b.sign === '-') { data.todos = []; return; }
            const obj = { '标题': b.name };
            for (const f of b.fields || []) {
                if (f.key === '__value') obj['内容'] = f.value;
                else obj[f.key] = f.value;
            }
            (data.todos || (data.todos = [])).push(obj);
            return;
        }
        if (b.kind === 'player') {
            const info = data.player || (data.player = {});
            for (const f of b.fields || []) {
                if (f.key === '__value' || !f.key) continue;
                const k = f.key, v = f.value;
                if (k === '道具' || k === '资产' || k === '关系' || k === '承诺' || k === '状态') {
                    if (/^\s*[\[{]/.test(v)) {
                        try { info[k] = JSON.parse(v); continue; } catch (_) {}
                    }
                    info[k] = listOf(v);
                } else if (k === '删除道具' || k === '移除状态') {
                    info[k] = listOf(v);
                } else if (k === '钱') {
                    const n = Number(v); info[k] = Number.isFinite(n) ? n : v;
                } else {
                    info[k] = v;
                }
            }
            return;
        }
        if (b.kind === 'rep') {
            const info = data.rep || (data.rep = {});
            for (const f of b.fields || []) {
                if (f.key !== '成就' && f.key !== '名声') continue;
                let arr;
                if (/^\s*\[/.test(f.value)) {
                    try { arr = JSON.parse(f.value); } catch (_) { arr = null; }
                }
                if (!Array.isArray(arr)) arr = f.value.split(/[|｜]/).map(x => x.trim());
                if (!Array.isArray(info[f.key])) info[f.key] = [];
                info[f.key].push(arr);
            }
            return;
        }
    }
    return Object.keys(data).length ? data : null;
}
