import { settings } from './settings.js';
import { slotBaseName, slotName, isSlotOf, slotNumber, PLAYER_PROFILE_TITLE, REPUTATION_TITLE, normalizePlayerProfile, parseReputationContent, formatReputationContent } from './worldfmt.js';
import { deriveGreenKeys } from './worldkeys.js';
import {
    readWorldNames,
    readActiveWorlds,
    isWorldActive,
    refreshWorldList,
    setWorldActive,
    refreshGlobalSelectUi,
    writeCharWorld,
    deleteWorldInfo,
} from './st_api.js';

let visualScrollLock = false;
let visualRestoreHold = false; // 点过「恢复视觉显示」后，后续的重新套用视觉屏蔽都跳过，直到点「重新进入视觉屏蔽」
let visualGuardChat = null;
// 恢复视觉时的懒揭示：先放最近几层，往上翻到顶再依次放更旧的，避免上百层一起摊开
let lazyRevealStack = null;
let lazyRevealNext = -1;
let lazyRevealChat = null;
let lazyRevealBound = false;
let lazyRevealAt = 0;
const LAZY_REVEAL_BATCH = 6;

function revealNextOldBatch() {
    if (!Array.isArray(lazyRevealStack) || lazyRevealNext < 0) return false;
    const from = Math.max(0, lazyRevealNext - LAZY_REVEAL_BATCH + 1);
    for (let i = lazyRevealNext; i >= from; i--) {
        const el = lazyRevealStack[i];
        if (el && el.isConnected) el.classList.remove('nt-visual-hidden');
    }
    lazyRevealNext = from - 1;
    if (lazyRevealNext < 0) lazyRevealStack = null;
    return true;
}

function onChatScrollForLazyReveal() {
    if (!lazyRevealStack || !lazyRevealChat) return;
    if (lazyRevealChat.scrollTop > 60) return;
    const now = Date.now();
    if (now - lazyRevealAt < 120) return;
    lazyRevealAt = now;
    revealNextOldBatch();
}

function installVisualScrollGuard(chatEl) {
    if (!chatEl || visualGuardChat === chatEl) return;
    visualGuardChat = chatEl;
    const atTop = () => chatEl.scrollTop <= 0;
    chatEl.addEventListener('wheel', (e) => {
        if (!visualScrollLock) return;
        if (atTop() && e.deltaY < 0) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, { capture: true, passive: false });
    let lastTouchY = 0;
    chatEl.addEventListener('touchstart', (e) => {
        lastTouchY = e.touches && e.touches[0] ? e.touches[0].clientY : 0;
    }, { capture: true, passive: true });
    chatEl.addEventListener('touchmove', (e) => {
        if (!visualScrollLock) return;
        const y = e.touches && e.touches[0] ? e.touches[0].clientY : 0;
        if (atTop() && y > lastTouchY) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, { capture: true, passive: false });
    chatEl.addEventListener('scroll', () => {
        if (visualScrollLock && chatEl.scrollTop < 1) chatEl.scrollTop = 1;
    }, { passive: true });
}

function extractStringName(item) {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object') {
        const keys = ['name', 'file_id', 'filename', 'id', 'title'];
        for (const k of keys) {
            if (typeof item[k] === 'string' && item[k].trim()) return item[k].trim();
        }
    }
    return '';
}

function cleanAndDedupeList(arr) {
    const set = new Set();
    for (const item of arr) {
        const name = extractStringName(item);
        if (name && name !== '[object Object]') set.add(name);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

// 转发/合并世界书时要给新条目找 UID：只靠 Date.now() 会在同一毫秒内撞号，覆盖已有条目
let uidSeq = 0;

function makeFreeUid(entries) {
    let n;
    do {
        uidSeq = (uidSeq + 1) % 1000;
        n = String(Date.now() * 1000 + uidSeq);
    } while (entries && entries[n]);
    return n;
}

export const stBridge = {
    // 批量写入：一轮结算只读一次、写一次
    _batch: null,

    beginBatch(name, book) {
        this._batch = { name, book, dirty: false, dirtyTitles: new Set() };
    },

    batchBook(name) {
        return (this._batch && this._batch.name === name) ? this._batch.book : null;
    },

    async commitBatch() {
        const b = this._batch;
        this._batch = null;
        if (!b || !b.dirty) return;
        let ok = false;
        try {
            // 写盘前重读一次最新的书，只把这一轮动过的那几格搬过去，
            // 免得把这一轮开始时的旧快照整本盖回去。
            let target = b.book;
            const titles = b.dirtyTitles && b.dirtyTitles.size ? [...b.dirtyTitles] : null;
            if (titles && titles.length) {
                try {
                    const fresh = await this.loadWorldInfoAsync(b.name, true);
                    if (fresh && fresh.entries) {
                        for (const title of titles) {
                            const src = Object.values(b.book.entries || {}).find(e => e && e.comment === title);
                            if (!src) continue;
                            const clone = JSON.parse(JSON.stringify(src));
                            const dst = Object.values(fresh.entries).find(e => e && e.comment === title);
                            if (dst) Object.assign(dst, clone, { uid: dst.uid });
                            else fresh.entries[clone.uid] = clone;
                        }
                        target = fresh;
                    }
                } catch (_) {}
            }
            ok = await this._writeBook(b.name, target);
        } catch (e) {
            console.warn('[nekotools] 批量写盘失败', e);
        }
        if (!ok) {
            // 写盘失败不再静默：控制台 + 界面提示 + 事件，避免「以为存上了其实没存」
            console.error('[nekotools] 世界书保存失败:', b.name);
            try {
                if (window.toastr?.error) window.toastr.error(`世界书保存失败：${b.name}`);
            } catch (_) {}
            try {
                window.dispatchEvent(new CustomEvent('nekotool:write-failed', { detail: { name: b.name } }));
            } catch (_) {}
        }
    },

    getContext() {
        return window.SillyTavern?.getContext?.() || window.getContext?.() || {};
    },

    getLoreManagerConfig() {
        const cfg = settings.get('loremanager');
        return {
            activeBooks: Array.isArray(cfg.activeBooks) ? cfg.activeBooks : null,
            // 角色卡⇄世界书同步删除：默认关闭，面板里可开
            syncCharLifecycle: cfg.syncCharLifecycle === true,
            // 连坐删角色时是否连聊天记录一起删（默认否，只删卡）
            deleteChatsWithChar: cfg.deleteChatsWithChar === true,
            autoActivateCharBook: cfg.autoActivateCharBook !== false,
        };
    },

    saveLoreManagerConfig(patch) {
        settings.set('loremanager', patch);
    },

    /** 世界书的文件名由 ST 决定，非法字符会被后端改名；本地先统一处理，避免「建完找不到」 */
    sanitizeWorldName(name) {
        return String(name ?? '')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120);
    },

    /** 当前角色第 1 档的基础书名；没有选中角色时返回空串 */
    trackerBaseName() {
        const charName = this.getCharacterName();
        if (!charName) return '';
        return slotBaseName(charName);
    },

    /** 当前角色的所有存档书（按档位从小到大） */
    listTrackerBooksForCurrentChar() {
        const charName = this.getCharacterName();
        if (!charName) return [];
        // 启动早期 world_names 可能还没拉全，把「已激活列表」也算上，
        // 否则会把第 2 档误判成不存在、又新建一个第 1 档。
        const names = new Set();
        for (const n of this.getWorldNames()) names.add(n);
        for (const n of this.getGloballyActivatedWorlds()) names.add(n);
        const active = new Set(this.getGloballyActivatedWorlds());
        const base = slotBaseName(charName);
        return [...names]
            .filter(n => isSlotOf(n, charName))
            // 基础名固定算第 1 档：角色名本身以 ·数字 结尾时也不会把它错排成第 N 档
            .map(n => ({ name: n, slot: n === base ? 1 : slotNumber(n), active: active.has(n) }))
            .sort((a, b) => a.slot - b.slot);
    },

    /**
     * 当前该用哪一档：
     *   1. 有激活的档 → 取编号最大的那档（多本同时激活时以它为准）
     *   2. 没有激活但有存档 → 取编号最大的那档
     *   3. 一本都没有 → 第 1 档
     */
    currentTrackerName() {
        const charName = this.getCharacterName();
        if (!charName) return '';
        const books = this.listTrackerBooksForCurrentChar();
        if (!books.length) return slotName(charName, 1);
        const activeBooks = books.filter(b => b.active);
        const pick = activeBooks.length ? activeBooks[activeBooks.length - 1] : books[books.length - 1];
        return pick.name;
    },

    /** 兼容旧调用：当前档书名 */
    trackerBookName() {
        return this.currentTrackerName();
    },

    /** 判断一本书是不是本插件自动建的追踪书 */
    isTrackerBook(name) {
        return typeof name === 'string' && name.startsWith('【NEKOTOOL世界加载器·');
    },

    getAutoActiveBooks() {
        const cfg = settings.get('loremanager');
        return Array.isArray(cfg.autoActiveBooks) ? cfg.autoActiveBooks : [];
    },

    rememberAutoActive(name) {
        if (!name) return;
        const list = this.getAutoActiveBooks();
        if (list.includes(name)) return;
        settings.set('loremanager', { autoActiveBooks: [...list, name] });
    },

    forgetAutoActive(name) {
        settings.set('loremanager', {
            autoActiveBooks: this.getAutoActiveBooks().filter(n => n !== name),
        });
    },

    /** 切角色时关掉其他角色的追踪库，否则旧角色的总结会被注入新角色 */
    async deactivateStaleAutoBooks(keepName) {
        const prefix = '【NEKOTOOL世界加载器·';
        const stale = new Set(
            this.getGloballyActivatedWorlds().filter(n => n.startsWith(prefix) && n !== keepName)
        );
        for (const name of this.getAutoActiveBooks()) {
            if (name !== keepName) stale.add(name);
        }
        for (const name of stale) {
            if (name && name !== keepName && this.isGloballyActivated(name)) {
                try { await this.mountGlobalWorldbook(name, false); } catch (_) {}
            }
            this.forgetAutoActive(name);
        }
    },

    getCharacterName() {
        const char = this.getCurrentCharacter();
        return char ? char.name : null;
    },

    /** 当前用户角色名（ST 里是 name1） */
    getUserName() {
        const ctx = this.getContext();
        return String(ctx.name1 || ctx.userName || ctx.user_name || '').trim();
    },

    getCurrentCharacter() {
        const ctx = this.getContext();
        const list = Array.isArray(ctx.characters) ? ctx.characters : [];
        const id = ctx.characterId;

        // this_chid 可能是字符串索引，也可能是数字，两种都试
        let char = null;
        if (id !== undefined && id !== null) {
            char = list[id] || list[Number(id)] || null;
        }
        if (char) return char;

        // 兜底：用界面上显示的角色名反查（群聊/特殊加载路径下 characterId 可能缺失）
        const pole = document.querySelector('#character_name_pole')?.textContent?.trim();
        if (pole) {
            const byName = list.find(c => c?.name === pole);
            if (byName) return byName;
        }
        return null;
    },

    getWorldNames() {
        const ctx = this.getContext();
        const raw = [];

        // ST 的活列表（world-info.js 的 world_names）最可信
        const live = readWorldNames();
        if (Array.isArray(live)) raw.push(...live);

        if (Array.isArray(ctx.world_names)) raw.push(...ctx.world_names);

        const selectEl = document.getElementById('world_info');
        if (selectEl && selectEl.options) {
            for (const opt of selectEl.options) {
                const txt = (opt.text || '').trim();
                if (txt && txt !== 'None' && !txt.startsWith('---')) raw.push(txt);
            }
        }

        const wInfo = ctx.world_info || ctx.worldInfo;
        if (wInfo && typeof wInfo === 'object' && !Array.isArray(wInfo)) {
            raw.push(...Object.keys(wInfo));
        }

        return cleanAndDedupeList(raw);
    },

    /**
     * 存在性保护：先查内存列表（不发请求）；列表里没有时直接查一次服务端 /list，
     * 只有「明确查到、且不在其中」才拒绝写入。查不到/旧版酒馆/网络失败一律放行，
     * 避免因为列表过期或接口不可用把用户正常操作拦掉。
     */
    async bookKnown(name) {
        if (!name) return false;
        const names = this.getWorldNames();
        if (!names.length || names.includes(name)) return true;
        try {
            const ctx = this.getContext();
            const headers = {
                ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                'Content-Type': 'application/json',
            };
            const res = await fetch('/api/worldinfo/list', { method: 'POST', headers, body: JSON.stringify({}) });
            if (!res.ok) return true;
            const data = await res.json();
            const raw = Array.isArray(data)
                ? data.map(x => (x && typeof x === 'object') ? (x.file_id || x.name) : x)
                : (data && typeof data === 'object' ? Object.keys(data) : []);
            const list = cleanAndDedupeList(raw);
            return list.includes(name);
        } catch (_) {
            return true;
        }
    },

    async fetchWorldNamesFromApi(withStRefresh = false) {
        const ctx = this.getContext();
        try {
            const headers = {
                ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                'Content-Type': 'application/json'
            };
            const res = await fetch('/api/worldinfo/list', {
                method: 'POST',
                headers,
                body: JSON.stringify({})
            });
            if (!res.ok) {
                // 旧版酒馆没有 /api/worldinfo/list；退回 world-info 的活列表
                return this.getWorldNames();
            }
            const data = await res.json();
            let raw = [];
            if (Array.isArray(data)) {
                // /list 返回对象数组：文件名在 file_id，优先用它（name 是书内字段，可能不同）
                raw = data.map(x => (x && typeof x === 'object') ? (x.file_id || x.name) : x);
            } else if (data && typeof data === 'object') raw = Object.keys(data);
            
            const names = cleanAndDedupeList(raw);
            // 只在明确要求时才让 ST 重建 #world_info 下拉：那会再拉一遍列表并对三百多个 option 重建，
            // 切页签看列表的时候把这一下也带上，手机浏览器会卡到崩。需要时传 true。
            if (withStRefresh) await refreshWorldList();
            return names.length ? names : this.getWorldNames();
        } catch (e) {
            console.warn('[nekotools] /api/worldinfo/list 请求失败，改用内存列表', e);
            return this.getWorldNames();
        }
    },

    /**
     * 读世界书：**不做任何本地缓存**，每次直接读服务端文件。
     * 世界书是唯一事实来源；缓存过就会在用户删书后拿旧内容写回去（复活已删的书）。
     */
    async loadWorldInfoAsync(name) {
        if (!name) return null;
        const batched = this.batchBook(name);
        if (batched) return batched;
        const ctx = this.getContext();

        // 先走 /api/worldinfo/get：服务端每次都读盘
        try {
            const headers = {
                ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                'Content-Type': 'application/json'
            };
            const res = await fetch('/api/worldinfo/get', {
                method: 'POST',
                headers,
                body: JSON.stringify({ name })
            });
            if (res.ok) {
                const book = await res.json();
                if (book && typeof book === 'object' && book.entries) return book;
            }
        } catch (e) {
            console.warn('[nekotools] 读取世界书失败，尝试 ST API', e);
        }

        // 兜底：ST 的 loadWorldInfo（它自己有内存缓存，仅在 API 不可用时用）
        if (typeof ctx.loadWorldInfo === 'function') {
            try {
                const book = await ctx.loadWorldInfo(name);
                if (book && typeof book === 'object' && book.entries) return book;
            } catch (e) {}
        }
        return null;
    },

    getGloballyActivatedWorlds() {
        return readActiveWorlds();
    },

    isGloballyActivated(name) {
        return isWorldActive(name);
    },

    async mountGlobalWorldbook(name, activate) {
        if (!name) return false;
        // 新建的书还没进 #world_info 的选项表时，官方激活会报「No world found named」，
        // 所以先让 ST 重新拉一遍列表。
        if (!this.getWorldNames().includes(name)) {
            await refreshWorldList();
        }
        const ok = await setWorldActive(name, activate);
        refreshGlobalSelectUi();
        return ok;
    },

    async preloadActivatedLorebooks() {
        await refreshWorldList();
        const names = this.getGloballyActivatedWorlds();
        for (const name of names) {
            await this.loadWorldInfoAsync(name, true);
        }
    },

    async createWorldbook(name, initContent = '') {
        const ctx = this.getContext();
        if (!ctx || !name) return false;

        // 已存在的书绝不能用空内容覆盖（面板“新建”手滑填了同名书时尤其危险）
        if (await this.bookExists(name)) {
            console.warn('[nekotools] 世界书已存在，拒绝覆盖:', name);
            return false;
        }

        // 空书就是空书。以前默认塞一条 constant 的「NEKOTOOL初始化」，
        // 一旦全局激活，这条会被 ST 每一轮都注入，等于往提示词里灌垃圾。
        const initData = { entries: {} };
        if (initContent) {
            initData.entries['1'] = {
                uid: '1',
                key: ['初始化'],
                comment: 'NEKOTOOL初始化',
                content: initContent,
                constant: true,
                selective: true,
                order: 100,
                position: 0,
                disable: false,
                excludeRecursion: true,
                preventRecursion: true,
            };
        }

        try {
            const headers = {
                ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                'Content-Type': 'application/json'
            };

            const res = await fetch('/api/worldinfo/edit', {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({ name, data: initData })
            });

            if (!res.ok) throw new Error(`API 失败: ${res.status}`);

            const wInfo = ctx.world_info || ctx.worldInfo;
            if (wInfo) wInfo[name] = initData;

            // 关键：让 ST 重新拉一次列表。否则新书不在 #world_info 的选项里，
            // 激活时会报 No world found named，表现就是「书建出来了但挂不上」。
            await refreshWorldList();

            // 复核：文件真的落盘了吗？/get 会返回假书，必须用文件列表判断
            const ok = await this.bookExists(name);
            if (!ok) {
                console.error('[nekotools] 世界书写入后文件仍不存在，判定创建失败:', name);
                return false;
            }
            return true;
        } catch (e) {
            console.error('[nekotools] 创建世界书失败', e);
            return false;
        }
    },

    /**
     * 权威的存在性判断：/api/worldinfo/list 是真实文件列表。
     * 不能用 /get——它对不存在的书会返回 { entries: {} } 这个「假书」，
     * 看起来有对象，实际磁盘上什么都没有。
     */
    async bookExists(name) {
        if (!name) return false;
        const names = await this.fetchWorldNamesFromApi();
        return Array.isArray(names) && names.includes(name);
    },

    /** 清掉「激活列表里有、磁盘上却没有」的幽灵追踪书（否则 ST 每次生成都报 does not exist） */
    async cleanupGhostActiveBooks() {
        await refreshWorldList();
        const existing = new Set(this.getWorldNames());
        let removed = 0;
        for (const name of this.getGloballyActivatedWorlds()) {
            if (!this.isTrackerBook(name)) continue;
            if (existing.has(name)) continue;
            console.warn('[nekotools] 追踪书文件不存在，取消全局激活:', name);
            await this.mountGlobalWorldbook(name, false);
            removed++;
        }
        return removed;
    },

    /** 确保某本书记存在且已全局激活；不存在就创建。返回可用的书数据。 */
    async ensureWorldbook(name, initContent = '') {
        if (!name) return null;

        // 先按真实文件列表判断存在性，再决定是否创建
        const exists = await this.bookExists(name);
        if (!exists) {
            console.log('[nekotools] 追踪书不存在，开始创建:', name);
            const created = await this.createWorldbook(name, initContent);
            if (!created) {
                console.error('[nekotools] 追踪书创建失败:', name);
                return null;
            }
        }

        const book = await this.loadWorldInfoAsync(name, true);
        if (!book) {
            console.error('[nekotools] 追踪书读取失败:', name);
            return null;
        }
        if (exists === false) {
            console.log('[nekotools] 追踪书已创建:', name);
        }

        if (!this.isGloballyActivated(name)) {
            const activated = await this.mountGlobalWorldbook(name, true);
            console.log('[nekotools] 追踪书挂载全局:', name, activated);
            if (activated) this.rememberAutoActive(name);
        }
        return book;
    },

    async deleteWorldbook(name, { syncUnbindChar = true, deleteLinkedChar = false } = {}) {
        const ctx = this.getContext();
        console.log('[nekotools] 删除世界书:', name, deleteLinkedChar ? '(连带绑定角色卡)' : '');
        try {
            if (deleteLinkedChar && !this.isTrackerBook(name)) {
                // 删书 → 连带删除绑定了它的角色卡（追踪书永远不走这条路）
                await this.deleteBoundCharacters(name);
            } else if (syncUnbindChar && Array.isArray(ctx.characters)) {
                for (let i = 0; i < ctx.characters.length; i++) {
                    const char = ctx.characters[i];
                    if (char?.data?.extensions?.world === name) {
                        // 走官方 merge-attributes 落盘；saveCharacterDebounced 在 ST 里不存在
                        await writeCharWorld(i, '');
                    }
                }
                await new Promise(r => setTimeout(r, 300));
            }

            // 先解绑全局激活，避免删完文件还留着幽灵选项
            await this.mountGlobalWorldbook(name, false);

            // 必须走 ST 的 deleteWorldInfo，它才会清 worldInfoCache；
            // 裸调 API 删书后，ST 仍可能从旧缓存里注入已删除的条目。
            let ok = await deleteWorldInfo(name);
            if (!ok) {
                const res = await fetch('/api/worldinfo/delete', {
                    method: 'POST',
                    headers: {
                        ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ name })
                });
                ok = res.ok;
            }

            if (ok) {
                const wInfo = ctx.world_info || ctx.worldInfo;
                if (wInfo && wInfo[name]) delete wInfo[name];
                this.forgetAutoActive(name);
                await refreshWorldList();
                return true;
            }
            return false;
        } catch (e) {
            console.error('[nekotools] 删除世界书失败', e);
            return false;
        }
    },

    /** 删除所有绑定了这本书的角色卡（优先走 ST 官方 deleteCharacter，才会刷新角色列表） */
    async deleteBoundCharacters(bookName) {
        const ctx = this.getContext();
        const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
        const targets = chars.filter(c => c?.data?.extensions?.world === bookName);
        if (!targets.length) return 0;

        // 直接 POST /api/characters/delete 只会删文件，ST 内存里还留着这张卡
        // （表现就是头像变默认、卡片还在）。必须走 script.js 的 deleteCharacter。
        let scriptMod = null;
        try {
            // script.js 在 public 根，不在 scripts/ 下，所以要比 world-info.js 多退一层
            scriptMod = await import('../../../../../script.js');
        } catch (e) {
            console.warn('[nekotools] 无法加载 script.js，退回裸接口删除（可能残留列表）', e);
        }

        const deleteChats = this.getLoreManagerConfig().deleteChatsWithChar === true;
        let deleted = 0;
        for (const c of targets) {
            try {
                if (scriptMod && typeof scriptMod.deleteCharacter === 'function') {
                    await scriptMod.deleteCharacter(c.avatar, { deleteChats });
                    deleted++;
                    continue;
                }
                const res = await fetch('/api/characters/delete', {
                    method: 'POST',
                    headers: {
                        ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ avatar_url: c.avatar, delete_chats: deleteChats }),
                });
                if (res.ok) deleted++;
                else console.warn('[nekotools] 删除角色卡失败', c?.name, res.status);
            } catch (e) {
                console.warn('[nekotools] 删除角色卡异常', c?.name, e);
            }
        }
        return deleted;
    },

    async deleteEntries(bookName, uids) {
        const book = await this.loadWorldInfoAsync(bookName, true);
        if (!book || !book.entries) return false;
        for (const uid of uids) {
            delete book.entries[uid];
        }
        return await this.persistLorebook(bookName, book);
    },

    async forwardEntries(sourceName, targetName, uids) {
        const src = await this.loadWorldInfoAsync(sourceName, true);
        let dst = await this.loadWorldInfoAsync(targetName, true);

        if (!src || !src.entries) return false;
        
        if (!dst) {
            const created = await this.createWorldbook(targetName, '转发生成');
            if (!created) return false;
            dst = await this.loadWorldInfoAsync(targetName, true);
        }

        for (const uid of uids) {
            const entry = src.entries[uid];
            if (!entry) continue;
            // 同一毫秒批量转发时 Date.now() 会重复，这里用递增序号保证 UID 不撞
            const newUid = makeFreeUid(dst.entries);
            dst.entries[newUid] = { ...JSON.parse(JSON.stringify(entry)), uid: newUid };
        }
        await this.persistLorebook(targetName, dst);
        return true;
    },

    async forwardBooks(sourceNames, targetName) {
        let dst = await this.loadWorldInfoAsync(targetName, true);
        if (!dst) {
            const created = await this.createWorldbook(targetName, '合并转发生成');
            if (!created) return { ok: false, count: 0 };
            dst = await this.loadWorldInfoAsync(targetName, true);
        }
        if (!dst.entries) dst.entries = {};

        let count = 0;
        for (const srcName of sourceNames) {
            if (srcName === targetName) continue;
            const src = await this.loadWorldInfoAsync(srcName, true);
            if (!src || !src.entries) continue;
            for (const entry of Object.values(src.entries)) {
                const newUid = makeFreeUid(dst.entries);
                dst.entries[newUid] = { ...JSON.parse(JSON.stringify(entry)), uid: newUid };
                count++;
            }
        }
        await this.persistLorebook(targetName, dst);
        return { ok: true, count };
    },

    async toggleEntryState(bookName, uid, field) {
        const book = await this.loadWorldInfoAsync(bookName, true);
        if (!book || !book.entries || !book.entries[uid]) return false;
        const entry = book.entries[uid];
        entry[field] = !entry[field];
        await this.persistLorebook(bookName, book);
        return true;
    },


    async cleanupCharacterWorldbooks(payload) {
        const char = payload?.character || payload;
        if (!char) return;
        const charName = char.name;
        if (!charName) return;

        // 角色名本身可能以「·数字」结尾（如「某某·2」），它的基础档名会和别的角色的档名撞上。
        // 先把其它角色的档名收集起来，删档时跳过，避免误删别人的存档。
        const others = (this.getContext().characters || [])
            .filter(c => c && c.name && c.name !== charName)
            .map(c => slotBaseName(c.name));

        // 删角色卡 → 该角色的所有存档档一起删；绑定的原生世界书只在「同步删除」开启时才删
        const cfg = this.getLoreManagerConfig();
        const booksToDelete = [];
        const bound = char.data?.extensions?.world;
        if (cfg.syncCharLifecycle && bound && !this.isTrackerBook(bound)) booksToDelete.push(bound);

        // 列表可能还没刷新，把激活列表也算上，避免漏删
        const names = new Set();
        for (const n of this.getWorldNames()) names.add(n);
        for (const n of this.getGloballyActivatedWorlds()) names.add(n);
        for (const name of names) {
            if (!this.isTrackerBook(name) || !isSlotOf(name, charName)) continue;
            if (others.includes(name)) continue;
            booksToDelete.push(name);
        }
        
        for (const book of booksToDelete) {
            if (this.getWorldNames().includes(book) || this.isGloballyActivated(book)) {
                await this.deleteWorldbook(book, { syncUnbindChar: false });
            }
        }

        // 顺带清掉这些档的「最后游玩/进度」元数据，避免重名新卡继承旧数据
        const ws = settings.get('worldsim');
        if (ws && ws.slotMeta && typeof ws.slotMeta === 'object') {
            let dirty = false;
            for (const book of booksToDelete) {
                if (ws.slotMeta[book]) {
                    delete ws.slotMeta[book];
                    dirty = true;
                }
            }
            if (dirty) settings.set('worldsim', { slotMeta: ws.slotMeta });
        }

        // 通知配置缓存：删掉的档不要留下旧的黑/白名单
        try {
            window.dispatchEvent(new CustomEvent('nekotool:config-invalidated', { detail: { names: booksToDelete } }));
        } catch (_) {}
    },

    /** 按 comment 删除条目（剧情推演换会话时要清掉） */
    async removeEntryByComment(bookName, comment) {
        const book = await this.loadWorldInfoAsync(bookName);
        if (!book || !book.entries) return false;
        let removed = false;
        for (const [uid, entry] of Object.entries(book.entries)) {
            if (entry && entry.comment === comment) {
                delete book.entries[uid];
                removed = true;
            }
        }
        if (removed) await this.persistLorebook(bookName, book);
        return removed;
    },

    /** 按 comment 前缀批量删除条目（旧版按条目拆分的数据要迁移掉） */
    async removeEntriesByPrefix(bookName, prefix) {
        const book = await this.loadWorldInfoAsync(bookName);
        if (!book || !book.entries) return 0;
        let removed = 0;
        for (const [uid, entry] of Object.entries(book.entries)) {
            if (entry && typeof entry.comment === 'string' && entry.comment.startsWith(prefix)) {
                delete book.entries[uid];
                removed++;
            }
        }
        if (removed) await this.persistLorebook(bookName, book);
        return removed;
    },

    /** 迁移：清掉旧版按对象拆分的条目（道具·/计划·/伏笔·），统一改为单条目聚合 */
    async pruneLegacySplitEntries(bookName) {
        const book = await this.loadWorldInfoAsync(bookName);
        if (!book || !book.entries) return 0;
        const prefixes = ['道具·', '计划·', '伏笔·'];
        let removed = 0;
        for (const [uid, entry] of Object.entries(book.entries)) {
            if (entry && typeof entry.comment === 'string'
                && prefixes.some(p => entry.comment.startsWith(p))) {
                delete book.entries[uid];
                removed++;
            }
        }
        if (removed) await this.persistLorebook(bookName, book);
        return removed;
    },

    /** 玩家档案（禁注入条目）：读盘 → 找「玩家档案」→ JSON 解析 → 归一化；没有/坏数据返回空档案 */
    async loadPlayerProfile(bookName) {
        const book = await this.loadWorldInfoAsync(bookName);
        const entry = book && book.entries
            ? Object.values(book.entries).find(e => e && e.comment === PLAYER_PROFILE_TITLE)
            : null;
        if (!entry) return normalizePlayerProfile({});
        try {
            return normalizePlayerProfile(JSON.parse(entry.content));
        } catch (e) {
            console.warn('[nekotools] 玩家档案 JSON 解析失败，按空档案处理', e);
            return normalizePlayerProfile({});
        }
    },

    /** 玩家档案：整份覆盖写入（禁注入，order 9998）；没书时返回 false，不复活已删的书 */
    async savePlayerProfile(bookName, profile) {
        if (!(await this.bookKnown(bookName))) {
            console.warn('[nekotools] 世界书不存在，跳过玩家档案写入:', bookName);
            return false;
        }
        const book = await this.loadWorldInfoAsync(bookName);
        if (!book || !book.entries) return false;
        this.upsertEntryInBook(book, PLAYER_PROFILE_TITLE, JSON.stringify(normalizePlayerProfile(profile), null, 2), {
            isConstant: true,
            extra: { disable: true, position: 0, order: 9998, key: [] },
        });
        await this.persistLorebook(bookName, book);
        return true;
    },

    /** 声望：读「声望」条目 → 解析成就/名声 */
    async readReputation(bookName) {
        const book = await this.loadWorldInfoAsync(bookName);
        const entry = book && book.entries
            ? Object.values(book.entries).find(e => e && e.comment === REPUTATION_TITLE)
            : null;
        return parseReputationContent(entry ? entry.content : '');
    },

    /** 声望：绿灯条目（order 940），关键词 = 成就名 + 名声对象 */
    async saveReputation(bookName, rep) {
        if (!(await this.bookKnown(bookName))) {
            console.warn('[nekotools] 世界书不存在，跳过声望写入:', bookName);
            return false;
        }
        const book = await this.loadWorldInfoAsync(bookName);
        if (!book || !book.entries) return false;
        const content = formatReputationContent(rep);
        const data = parseReputationContent(content);
        const names = [
            ...data.achievements.map(a => a.name),
            ...data.reputations.map(r => r.target),
        ].filter(Boolean);
        this.upsertEntryInBook(book, REPUTATION_TITLE, content, {
            isConstant: false,
            keywords: deriveGreenKeys(names),
            extra: { position: 0, depth: 0, order: 940 },
        });
        await this.persistLorebook(bookName, book);
        return true;
    },

    /** 在已加载的 book 对象上就地插入/更新条目，返回条目对象（不再额外读盘） */
    upsertEntryInBook(book, title, content, { isConstant = false, keywords = [], extra = {} } = {}) {
        try { this._batch && this._batch.dirtyTitles && this._batch.dirtyTitles.add(title); } catch (_) {}
        if (!book.entries) book.entries = {};
        let entry = Object.values(book.entries).find(e => e && e.comment === title);
        if (!entry) {
            const uid = Date.now().toString() + Math.floor(Math.random() * 1000);
            entry = {
                uid,
                key: isConstant ? [] : (keywords.length ? keywords : [title]),
                keysecondary: [],
                comment: title,
                content,
                constant: isConstant,
                selective: !isConstant,
                order: 100,
                position: 0,
                disable: false,
                excludeRecursion: true,
                preventRecursion: true,
                ...extra,
            };
            book.entries[uid] = entry;
        } else {
            entry.content = content;
            entry.constant = isConstant;
            entry.selective = !isConstant;
            if (!isConstant) entry.key = keywords.length ? keywords : [];
            Object.assign(entry, extra);
        }
        return entry;
    },

    async updateEntry(bookName, title, content, isConstant = false, keywords = [], extra = {}) {
        const book = await this.loadWorldInfoAsync(bookName, true);
        if (!book) return;
        if (!book.entries) book.entries = {};

        let entryId = null;
        for (const [uid, entry] of Object.entries(book.entries)) {
            if (entry.comment === title) {
                entryId = uid;
                break;
            }
        }

        if (!entryId) {
            entryId = Date.now().toString() + Math.floor(Math.random() * 1000);
            book.entries[entryId] = {
                uid: entryId,
                key: isConstant ? [] : (keywords.length ? keywords : [title]),
                keysecondary: [],
                comment: title,
                content: content,
                constant: isConstant,
                selective: !isConstant,
                order: 100,
                position: 0,
                disable: false,
                excludeRecursion: true,
                preventRecursion: true,
                ...extra,
            };
        } else {
            const entry = book.entries[entryId];
            entry.content = content;
            entry.constant = isConstant;
            entry.selective = !isConstant;
            if (!isConstant) entry.key = keywords.length ? keywords : [];
            Object.assign(entry, extra);
        }

        // 直接走 updateEntry 的条目（小总结/大总结等）也要记进本轮脏名单，
        // 否则 commitBatch 重读后只搬 dirtyTitles，会把这部分更新丢掉。
        if (this.batchBook(bookName) && this._batch?.dirtyTitles) {
            this._batch.dirtyTitles.add(title);
        }
        await this.persistLorebook(bookName, book);
    },

    async persistLorebook(bookName, bookData) {
        if (this.batchBook(bookName)) {
            this._batch.book = bookData;
            this._batch.dirty = true;
            return true;
        }
        return await this._writeBook(bookName, bookData);
    },

    async _writeBook(bookName, bookData) {
        const ctx = this.getContext();
        try {
            if (ctx && typeof ctx.saveWorldInfo === 'function' && bookData) {
                await ctx.saveWorldInfo(bookName, bookData, true);
            } else {
                const headers = {
                    ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
                    'Content-Type': 'application/json'
                };
                const res = await fetch('/api/worldinfo/edit', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ name: bookName, data: bookData })
                });
                if (!res.ok) return false;
            }
            return true;
        } catch (e) {
            console.warn('[nekotools] 保存世界书失败', e);
            return false;
        }
    },

    /** 从末尾往前数，第 keep+1 条 AI 消息的下标（即"保留最新 keep 条"的切点） */
    cutoffIndexForKeep(keepCount) {
        const ctx = this.getContext();
        if (!ctx || !ctx.chat) return -1;
        let aiCount = 0;
        for (let i = ctx.chat.length - 1; i >= 0; i--) {
            const msg = ctx.chat[i];
            if (!msg.is_user && !msg.is_system) {
                aiCount++;
                if (aiCount === Number(keepCount) + 1) return i;
            }
        }
        return -1;
    },

    /**
     * 视觉屏蔽用的 cutoff：统计所有 assistant（包括已被 /hide 成 system 的旧楼）。
     * 数据层 cutoffIndexForKeep 会跳过 system，导致旧楼被总结隐藏后视觉屏蔽永远算不出范围。
     */
    cutoffIndexForVisualKeep(keepCount) {
        const ctx = this.getContext();
        if (!ctx || !ctx.chat) return -1;
        let aiCount = 0;
        for (let i = ctx.chat.length - 1; i >= 0; i--) {
            const msg = ctx.chat[i];
            if (!msg.is_user) {
                aiCount++;
                if (aiCount === Number(keepCount) + 1) return i;
            }
        }
        return -1;
    },

    /**
     * 数据层隐藏：给 extra.hidden 打标并落盘，影响导出过滤，不可见地改变数据。
     * 视觉层隐藏由 visualKeep 单独控制，两者互不影响。
     */
    hideOldMessages(dataKeep = 2, visualKeep = 0) {
        const ctx = this.getContext();
        if (!ctx || !ctx.chat) return;

        const dataCut = Number(dataKeep) > 0 ? this.cutoffIndexForKeep(dataKeep) : -1;
        if (dataCut >= 0) {
            let changed = false;
            for (let i = 0; i < dataCut; i++) {
                const msg = ctx.chat[i];
                if (msg.extra && msg.extra.nekotool_favorite) continue;
                if (msg.extra?.hidden === true) continue;
                msg.extra = { ...(msg.extra || {}), hidden: true };
                changed = true;
            }
            if (changed && typeof ctx.saveChat === 'function') {
                ctx.saveChat();
            }
        }

        // 视觉屏蔽由设置独立控制，数据隐藏不再顺手把楼层藏起来
        this.applyVisualKeep();
    },

    /**
     * 小总结写完后，用酒馆 /hide 把已总结楼层从上下文里隐藏，省 token。
     * /hide 是整段无差别隐藏，所以隐藏前后要逐条打标：
     *  - 收藏楼层：不隐藏，隐藏后还原可见状态
     *  - 原本就隐藏的（用户手动 / 原生 system）：打 nekotool_user_hidden，恢复时不动
     *  - 本次要隐藏的普通楼层：打 nekotool_hidden_by_plugin，恢复时只认这个标记
     */
    async hideSummarizedMessages(keepCount, bookName = '') {
        const ctx = this.getContext();
        const cutoff = Number(keepCount) > 0 ? this.cutoffIndexForKeep(keepCount) : -1;
        if (cutoff <= 0) return false;
        const last = cutoff - 1;
        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        // 用本次请求发起时那一档（生成期间切档时，别把隐藏区间记到新档）
        const book = bookName || this.currentTrackerName();
        // 升级前的旧版本只写了 summaryHiddenUntil、没有逐楼标记：
        // 旧区间内已隐藏的楼层视为「旧版插件隐藏」，补上标记以便恢复按钮仍能还原。
        // 区间按聊天（chatId）区分：同一本追踪书开新聊天时，旧区间不能拿来乱套。
        const wsAll = settings.get('worldsim') || {};
        const meta = (wsAll.slotMeta || {})[book] || {};
        const currentChatId = ctx.chatId ?? null;
        const sameChat = meta.summaryHiddenChatId === undefined
            ? true
            : String(meta.summaryHiddenChatId) === String(currentChatId);
        const legacyUntil = sameChat ? Number(meta.summaryHiddenUntil) : NaN;

        const hideTargets = [];   // 本次要隐藏的普通楼层
        const userHidden = [];    // 原本就处于隐藏状态的楼层（用户手动 / 原生 system）
        const legacyHidden = [];  // 旧版插件隐藏过、但没有标记的楼层
        const favRestore = [];    // 收藏楼层：记录隐藏前的状态，隐藏后还原
        for (let i = 0; i <= last && i < chat.length; i++) {
            const msg = chat[i];
            if (!msg) continue;
            if (msg.extra?.nekotool_favorite) {
                favRestore.push({ i, wasSystem: Boolean(msg.is_system) });
                continue;
            }
            if (msg.is_system) {
                // 上一轮由插件隐藏的楼层不算「用户手动隐藏」，不要重复打标
                if (msg.extra?.nekotool_hidden_by_plugin) continue;
                // 用户手动隐藏的楼层永远不要被重新归类成插件隐藏，否则恢复按钮会把它放出来
                if (msg.extra?.nekotool_user_hidden) continue;
                if (Number.isFinite(legacyUntil) && i <= legacyUntil) legacyHidden.push(i);
                else userHidden.push(i);
            } else {
                hideTargets.push(i);
            }
        }

        try {
            if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
                await ctx.executeSlashCommandsWithOptions(`/hide 0-${last}`);
            } else {
                for (const i of hideTargets) {
                    if (chat[i]) chat[i].is_system = true;
                }
            }

            for (const i of hideTargets) {
                const msg = chat[i];
                if (msg) msg.extra = { ...(msg.extra || {}), nekotool_hidden_by_plugin: true };
            }
            for (const i of legacyHidden) {
                const msg = chat[i];
                if (msg) msg.extra = { ...(msg.extra || {}), nekotool_hidden_by_plugin: true };
            }
            for (const i of userHidden) {
                const msg = chat[i];
                if (msg) msg.extra = { ...(msg.extra || {}), nekotool_user_hidden: true };
            }

            // /hide 会把收藏楼层也设成隐藏，这里还原成隐藏前的可见状态
            for (const { i, wasSystem } of favRestore) {
                const msg = chat[i];
                if (!msg || Boolean(msg.is_system) === wasSystem) continue;
                msg.is_system = wasSystem;
                const el = document.querySelector(`#chat .mes[mesid="${i}"]`);
                if (el) el.setAttribute('is_system', String(wasSystem));
                if (typeof ctx.updateMessageBlock === 'function') ctx.updateMessageBlock(i, msg);
            }
            await ctx.saveChat?.();

            const slotMeta = { ...(wsAll.slotMeta || {}) };
            slotMeta[book] = { ...meta, summaryHiddenUntil: last, summaryHiddenChatId: currentChatId };
            settings.set('worldsim', { slotMeta });
            return true;
        } catch (e) {
            console.warn('[nekotools] 楼层隐藏失败', e);
            return false;
        }
    },

    /**
     * 恢复被小总结隐藏的楼层。
     * 只认 nekotool_hidden_by_plugin 标记——用户手动隐藏、原生 system 楼层保持原样。
     * /unhide 会整段无差别恢复，所以这里改为逐条直接改。
     */
    async unhideSummarizedMessages() {
        const ctx = this.getContext();
        const all = settings.get('worldsim') || {};
        const book = this.currentTrackerName();
        const meta = (all.slotMeta || {})[book] || {};
        const currentChatId = ctx.chatId ?? null;
        // 旧数据没有 summaryHiddenChatId：按同一聊天处理，保持老行为；新数据按聊天校验
        const sameChat = meta.summaryHiddenChatId === undefined
            ? true
            : String(meta.summaryHiddenChatId) === String(currentChatId);
        const untilRaw = Number(meta.summaryHiddenUntil);
        const until = sameChat && Number.isFinite(untilRaw) && untilRaw >= 0 ? untilRaw : -1;
        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        let restored = 0;
        try {
            // 扫全聊天：隐藏区间可能因删楼而变小，只按标记恢复才不会漏下永久隐藏的楼层。
            // 没有 summaryHiddenUntil（设置被清/导入旧备份）时也照样按标记恢复。
            for (let i = 0; i < chat.length; i++) {
                const msg = chat[i];
                if (!msg) continue;
                const extra = msg.extra || {};
                // 旧版本只写 summaryHiddenUntil、没有逐楼标记：区间内的隐藏楼层按旧行为恢复
                const isLegacyHidden = !extra.nekotool_hidden_by_plugin && !extra.nekotool_user_hidden
                    && msg.is_system && until >= 0 && i <= until && !extra.nekotool_favorite;
                if (extra.nekotool_hidden_by_plugin || isLegacyHidden) {
                    msg.is_system = false;
                    if (extra.nekotool_hidden_by_plugin || extra.nekotool_user_hidden) {
                        const clean = { ...extra };
                        delete clean.nekotool_hidden_by_plugin;
                        delete clean.nekotool_user_hidden;
                        msg.extra = clean;
                    }
                    const el = document.querySelector(`#chat .mes[mesid="${i}"]`);
                    if (el) el.setAttribute('is_system', 'false');
                    if (typeof ctx.updateMessageBlock === 'function') ctx.updateMessageBlock(i, msg);
                    restored++;
                } else if (extra.nekotool_user_hidden) {
                    // 原本就是隐藏的：只删掉标记，不改可见状态
                    const clean = { ...extra };
                    delete clean.nekotool_user_hidden;
                    msg.extra = clean;
                }
            }
            await ctx.saveChat?.();

            const slotMeta = { ...(all.slotMeta || {}) };
            if (slotMeta[book]) {
                delete slotMeta[book].summaryHiddenUntil;
                delete slotMeta[book].summaryHiddenChatId;
            }
            settings.set('worldsim', { slotMeta });
            return restored > 0;
        } catch (e) {
            console.warn('[nekotools] 楼层恢复失败', e);
            return false;
        }
    },

    /** 视觉屏蔽：只给楼层加 class，看不见但数据没变 */
    applyVisualHide(cutoffIndex) {
        const chatEl = document.getElementById('chat');
        const ctx = this.getContext();
        if (!chatEl) return;
        for (let i = 0; i < cutoffIndex; i++) {
            if (ctx.chat?.[i]?.extra?.nekotool_favorite) continue;
            const el = chatEl.querySelector(`.mes[mesid="${i}"]`);
            if (el) el.classList.add('nt-visual-hidden');
        }
    },

    /** 按「视觉屏蔽保留」重新套一遍；数据层 hidden 不再自动影响视觉 */
    applyVisualKeep() {
        const chatEl = document.getElementById('chat');
        const ctx = this.getContext();
        if (!chatEl || !ctx || !ctx.chat) return;
        if (visualRestoreHold) {
            // 已经点过「恢复视觉显示」：等下次「重新进入视觉屏蔽」之前不再盖回去。
            // 也别在这里再把剩余的隐藏类一次全摘掉——那会把上百层一并摊回版面。
            visualScrollLock = false;
            return;
        }
        const keep = Number(settings.get('worldsim').visualHideKeep) || 0;
        const cutoff = keep > 0 ? this.cutoffIndexForVisualKeep(keep) : -1;
        visualScrollLock = cutoff >= 0;
        installVisualScrollGuard(chatEl);
        chatEl.querySelectorAll('.mes.nt-visual-hidden').forEach(el => {
            el.classList.remove('nt-visual-hidden');
        });
        if (cutoff < 0) return;
        // 2026-12-31 21:02 一次取全部楼层再按 mesid 判断，别为每一层单独 querySelector 重扫整棵树
        chatEl.querySelectorAll('.mes').forEach(el => {
            const id = Number(el.getAttribute('mesid'));
            if (!Number.isInteger(id) || id < 0 || id >= cutoff) return;
            if (ctx.chat[id]?.extra?.nekotool_favorite) return;
            el.classList.add('nt-visual-hidden');
        });
    },

    /** 恢复视觉显示：只解开拦住往上翻的滚动锁，被屏蔽的楼层继续隐藏着不动 */
    showAllHiddenMessages() {
        visualRestoreHold = true;
        visualScrollLock = false;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        const hidden = Array.from(chatEl.querySelectorAll('.mes.nt-visual-hidden'));
        if (!hidden.length) { lazyRevealStack = null; return; }
        hidden.sort((a, b) => Number(a.getAttribute('mesid')) - Number(b.getAttribute('mesid')));
        lazyRevealStack = hidden;
        lazyRevealNext = hidden.length - 1;
        lazyRevealChat = chatEl;
        if (!lazyRevealBound) {
            chatEl.addEventListener('scroll', onChatScrollForLazyReveal, { passive: true });
            lazyRevealBound = true;
        }
        // 解开滚动的锁；旧楼层先放最新的一小批，其余等往上翻到顶再一批一批接上
        revealNextOldBatch();
    },

    /** 重新进入视觉屏蔽前清掉「已恢复」的保持状态 */
    releaseVisualRestoreHold() {
        visualRestoreHold = false;
    }
};
