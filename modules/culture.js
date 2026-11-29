import { stBridge } from '../core/st_bridge.js';
import { getSlotClock } from '../core/slots.js';
import {
    CULTURE_TITLE as TITLE,
    CULTURE_BACKUP_TITLE as BACKUP_TITLE,
    HEAT_LEVELS,
    tolerantParse,
    normalizeCulture,
    mergeWorks,
} from '../core/culturefmt.js';

function settle(state, month) {
    if (!month || state.lastMonth === month) return state;
    for (const work of state.works) {
        const score = Number(work.heatScore) || 0;
        const next = Math.max(0, Math.round(score * 0.85));
        work.heatScore = next;
        work.heat = HEAT_LEVELS[Math.min(HEAT_LEVELS.length - 1, Math.floor(next / 20))];
        if (next >= 80 && !(work.awards || []).length) {
            work.awards = ['月度热门作品'];
        }
    }
    state.lastMonth = month;
    return state;
}

function line(label, value) {
    const row = document.createElement('div');
    row.className = 'nt-quest-read-row';
    const a = document.createElement('span');
    a.className = 'nt-quest-label';
    a.textContent = label;
    const b = document.createElement('span');
    b.className = 'nt-quest-read-value';
    b.textContent = value;
    row.appendChild(a);
    row.appendChild(b);
    return row;
}

function findEntry(data, comment) {
    return Object.values(data?.entries || {}).find(e => e && e.comment === comment);
}

function note(text, tone) {
    const el = document.createElement('div');
    el.className = 'nt-quick-note';
    el.textContent = text;
    if (tone) el.dataset.tone = tone;
    return el;
}

export async function buildCulturePanel(book) {
    const body = document.createElement('div');
    body.className = 'nt-culture-panel';

    const data = await stBridge.loadWorldInfoAsync(book, true);
    const rawText = String(findEntry(data, TITLE)?.content || '').trim();
    const backupRaw = String(findEntry(data, BACKUP_TITLE)?.content || '').trim();

    // 两份都做容错解析：能认出代码块、前后废话、尾逗号，认不出就 null。
    const parsed = tolerantParse(rawText);
    const backup = tolerantParse(backupRaw);

    let state = null;
    let repaired = false;

    if (parsed) {
        // 关键一步：以备份为底合并。模型这轮少写了哪部作品，旧的那部不会消失。
        state = backup ? mergeWorks(backup, parsed) : normalizeCulture(parsed);
    } else if (backup) {
        // 正文格式坏掉（对不齐格式）：用备份的正规 JSON 把正文修回来。
        state = backup;
        repaired = true;
    }

    if (state) {
        const month = String(getSlotClock(book)?.time || '').match(/\d{4}年\d{1,2}月/)?.[0] || '';
        settle(state, month);
        const out = JSON.stringify(state);
        if (repaired || out !== rawText) {
            await stBridge.updateEntry(book, TITLE, out, true, [], { position: 0, depth: 0, order: 873 });
        }
        if (out !== backupRaw) {
            await stBridge.updateEntry(book, BACKUP_TITLE, out, false, [BACKUP_TITLE], { position: 0, depth: 0, order: 874, disable: true });
        }
    }

    if (!state) {
        body.appendChild(note(rawText || '文娱创作未激活。还没有作品；想写小说、画画、演戏、作曲，直接在剧情里开始。'));
        return body;
    }

    if (repaired) {
        body.appendChild(note('正文格式坏了，已按备份修回来了，之前的作品一部没丢。', 'good'));
    }

    const head = document.createElement('div');
    head.className = 'nt-quest-section';
    head.textContent = `作品（${state.works.length}）`;
    body.appendChild(head);

    for (const work of state.works) {
        const item = document.createElement('div');
        item.className = 'nt-quest-read-item';
        const name = document.createElement('div');
        name.className = 'nt-quest-read-name';
        name.textContent = `${work.title || '未命名'} · ${work.type || '作品'}`;
        item.appendChild(name);
        item.appendChild(line('状态', work.status || '创作中'));
        item.appendChild(line('质量', work.quality || '一般'));
        item.appendChild(line('热度', work.heat || '冷清'));
        item.appendChild(line('传播', work.spread || '本地'));
        item.appendChild(line('口碑', work.reputation || '一般'));
        if (Array.isArray(work.comments) && work.comments.length) {
            const c = document.createElement('div');
            c.className = 'nt-quest-read-detail';
            c.textContent = '评论：' + work.comments.slice(0, 3).join(' / ');
            item.appendChild(c);
        }
        if (Array.isArray(work.awards) && work.awards.length) {
            const a = document.createElement('div');
            a.className = 'nt-quest-read-detail';
            a.textContent = '奖项：' + work.awards.join(' / ');
            item.appendChild(a);
        }
        body.appendChild(item);
    }

    const rank = document.createElement('div');
    rank.className = 'nt-quest-section';
    rank.textContent = '榜单';
    body.appendChild(rank);
    const sorted = [...state.works].sort((a, b) => (Number(b.heatScore) || 0) - (Number(a.heatScore) || 0));
    sorted.slice(0, 5).forEach((w, i) => {
        const item = document.createElement('div');
        item.className = 'nt-quest-read-detail';
        item.textContent = `${i + 1}. ${w.title || '未命名'}｜${w.heat || '冷清'}`;
        body.appendChild(item);
    });
    return body;
}
