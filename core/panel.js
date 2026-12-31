import { registry } from './registry.js';
import { settings } from './settings.js';
import { stBridge } from './st_bridge.js';
import { ntAsk, ntConfirm } from './dialog.js';
import { saveSecret, getSecret, deleteSecret } from './apivault.js';
import { getDefaultPrompts, getSystemPromptPreview, refreshIndexHeader } from '../modules/worldsim.js';
import { mountOnboarding } from './onboarding.js';
import {
    cleanChatSlop,
    exportPureStoryTxt,
    getFavoriteFloors,
    jumpToFloor,
    toggleFavoriteFloor,
    undoLastClean,
    setFavoriteRange,
    applySlopVisualAll,
    restoreSlopVisual
} from '../modules/textmanager.js';

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

let lifecycleBound = false;

export function mountPanel() {
    if (document.getElementById('nt-ws-panel')) {
        document.getElementById('nt-ws-panel').remove();
    }

    const container = document.getElementById('extensions_settings') || document.getElementById('extensions_settings2');
    if (!container) {
        setTimeout(mountPanel, 1000);
        return;
    }

    const wrap = document.createElement('div');
    wrap.id = 'nt-ws-panel';
    wrap.className = 'extension_container';

    const mod = registry.get('worldsim');
    if (!mod || !mod.settings) {
        console.error('[nekotools] worldsim 未注册，面板无法挂载');
        return;
    }
    if (typeof mod.loadSettings === 'function') mod.loadSettings();

    const s = mod.settings;
    if (!s.customPrompts) s.customPrompts = {};
    if (!s.promptModes) s.promptModes = {};
    const defaultPrompts = getDefaultPrompts();
    // apiProfiles / activeSecondaryProfile 只存在 settings 的 worldsim 桶里；
    // 模块 loadSettings() 只加载 defaultSettings 里的键，不能从模块内存对象 s 读。
    const wsCfg = settings.get('worldsim');
    const apiProfiles = Array.isArray(wsCfg.apiProfiles) ? wsCfg.apiProfiles : [];
    const activeProfileId = wsCfg.activeSecondaryProfile || '';
    const apiProfileOptions = apiProfiles.map(p =>
        `<option value="${escapeHtml(p.id)}" ${p.id === activeProfileId ? 'selected' : ''}>${escapeHtml(p.name || p.url || p.id)}</option>`
    ).join('');
    let currentMainApi = '';
    let currentMainModel = '';
    try {
        const ctx = stBridge.getContext();
        currentMainApi = ctx.mainApi || '';
        currentMainModel = ctx.onlineStatus || '';
    } catch (_) {}

    const tmMod = registry.get('textmanager');
    if (tmMod && typeof tmMod.loadSettings === 'function') tmMod.loadSettings();
    const tm = tmMod ? tmMod.settings : {
        autoCleanOnReceive: false,
        exportIncludeNames: true,
        exportSkipHidden: false,
        slopRulesText: ''
    };

    if (!lifecycleBound) {
        lifecycleBound = true;
        const ctx = stBridge.getContext();
        if (ctx.eventSource && ctx.eventTypes) {
            if (ctx.eventTypes.CHARACTER_DELETED) {
                ctx.eventSource.on(ctx.eventTypes.CHARACTER_DELETED, async (payload) => {
                    await stBridge.cleanupCharacterWorldbooks(payload);
                    loreFreshUntil = 0;
                    const listEl = document.getElementById('nt-lore-list');
                    const pane = document.getElementById('nt-pane-lore');
                    if (listEl && pane && pane.classList.contains('active')) renderLoreList();
                });
            }
            if (ctx.eventTypes.CHAT_CHANGED) {
                ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
                    // 只刷新列表；建库/挂载/切旧书由 worldsim 负责，
                    // 面板这里再插一手会重复触发。
                    setTimeout(() => {
                        loreFreshUntil = 0;
                        const listEl = document.getElementById('nt-lore-list');
                        const pane = document.getElementById('nt-pane-lore');
                        if (listEl && pane && pane.classList.contains('active')) renderLoreList();
                    }, 1000);
                });
            }
        }
    }

    function getModulesHtml() {
        let html = '';
        let i = 0;
        for (const m of registry.list()) {
            if (m.id === 'textmanager') continue;
            i++;
            const code = String(i).padStart(2, '0');
            html += `
            <label class="nt-grid-item">
                <input type="checkbox" data-mod-id="${m.id}" class="nt-hidden-cb nt-mod-cb" ${m.enabled ? 'checked' : ''}>
                <span class="nt-box"></span>
                <span class="nt-text">${escapeHtml(m.name)}</span>
                <span class="nt-code">M_${code}</span>
            </label>`;
        }
        return html;
    }

    function getPromptBlocksHtml() {
        const map = [
            ['status', 'P_01', '状态栏'],
            ['preview', 'P_02', '剧情预演'],
            ['chars', 'P_03', '角色追踪'],
            ['items', 'P_04', '道具追踪'],
            ['plot', 'P_05', '计划追踪'],
            ['world', 'P_06', '世界局势'],
            ['foreshadow', 'P_07', '草蛇伏笔'],
            ['summary', 'P_08', '小总结'],
            ['bigSummary', 'P_09', '大总结'],
            ['roster', 'P_10', '角色索引'],
            ['tick', 'P_12', '后台 tick'],
            ['map', 'P_13', '开局地图生成'],
            ['quest', 'P_14', '开局主线生成'],
            ['cognition', 'P_15', '信息隔离'],
            ['player', 'P_16', '个人信息声明'],
            ['reputation', 'P_17', '声望声明'],
            ['faction', 'P_18', '组织势力声明'],
            ['economy', 'P_19', '经营资产声明'],
            ['culture', 'P_20', '文娱作品声明'],
        ];
        return map.map(([key, code, name]) => {
            const custom = (s.customPrompts && s.customPrompts[key]) || '';
            const mode = (s.promptModes && s.promptModes[key]) || 'append';
            const def = defaultPrompts[key] || '';
            const shown = custom || (mode === 'replace' ? '' : def);
            return `
            <div class="nt-prompt-block">
                <div class="nt-prompt-head">
                    <span class="nt-prompt-code">${code}</span>
                    <span class="nt-prompt-name">${name}</span>
                    <select class="nt-prompt-mode" data-prompt-mode="${key}" title="追加=保留默认再加你的；替换=只用你写的；关闭=本轮不发送">
                        <option value="append" ${mode === 'append' ? 'selected' : ''}>追加</option>
                        <option value="replace" ${mode === 'replace' ? 'selected' : ''}>替换</option>
                        <option value="off" ${mode === 'off' ? 'selected' : ''}>关闭</option>
                    </select>
                </div>
                <textarea class="nt-prompt-textarea" data-prompt-key="${key}" data-default="${escapeHtml(def)}" placeholder="[自定义提示词 // 留空则使用默认契约]">${escapeHtml(shown)}</textarea>
                <div class="nt-hint">关闭 = 这一轮完全不发送；替换 = 只发你写的内容，标签要自己保留；输入后会自动保存。</div>
            </div>`;
        }).join('');
    }

    wrap.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header nt-header">
                <div class="nt-logo-wrap">
                    <div class="nt-deco-line"></div>
                    <b class="nt-logo glitch" data-text="NEKOTOOL">NEKOTOOL</b>
                    <span class="nt-sub">系统面板</span>
                </div>
                <div class="nt-coords">
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
            </div>

            <div class="inline-drawer-content nt-content">
                <div class="nt-noise"></div>
                <div class="nt-scanlines"></div>
                <div class="nt-bg-grid"></div>

                <div class="nt-tabs">
                    <button type="button" class="nt-tab active" data-target="nt-pane-core"><span class="nt-tnum">01</span>概览</button>
                    <button type="button" class="nt-tab" data-target="nt-pane-data"><span class="nt-tnum">02</span>世界模拟</button>
                    <button type="button" class="nt-tab" data-target="nt-pane-lore"><span class="nt-tnum">03</span>世界书</button>
                    <button type="button" class="nt-tab" data-target="nt-pane-text"><span class="nt-tnum">04</span>文本</button>
                    <button type="button" class="nt-tab" data-target="nt-pane-settings"><span class="nt-tnum">05</span>设置</button>
                </div>

                <div class="nt-tab-pane active" id="nt-pane-core">
                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">01</span>
                            <span class="nt-title">系统模块</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-grid-layout">
                            ${getModulesHtml()}
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-quickmenu" class="nt-hidden-cb" ${s.enableQuickMenu !== false ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">TOOL 菜单</span><span class="nt-code">U_01</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-summary" class="nt-hidden-cb" ${s.enableSummary ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">小总结</span><span class="nt-code">T_08</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-bigsummary" class="nt-hidden-cb" ${s.enableBigSummary ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">大总结</span><span class="nt-code">T_09</span></label>
                        </div>
                    </div>

                                        <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">02</span>
                            <span class="nt-title">配置限制</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-subhead">总结</div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">大总结触发层数 <span class="nt-hint">/ 每 N 层触发一次；开关在 01 概览</span></span>
                            <input type="number" id="nt-ws-biglimit" class="nt-data-input" value="${Number(s.bigSummaryLimit) || 100}" min="10" max="9999">
                        </div>
                        <div class="nt-subhead">楼层显示</div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">楼层隐藏保留 <span class="nt-hint">/ 小总结写完后用 /hide 隐藏最新 N 条之外的楼层，0=关闭</span></span>
                            <input type="number" id="nt-ws-keep" class="nt-data-input" value="${Number(s.hideKeepCount) || 0}" min="0" max="50">
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">视觉屏蔽保留 <span class="nt-hint">/ 最新 M 条之外只在界面上隐藏，0=关闭</span></span>
                            <input type="number" id="nt-ws-visual-keep" class="nt-data-input" value="${Number(s.visualHideKeep) || 0}" min="0" max="200">
                        </div>
                        <div class="nt-data-row">
                            <button id="nt-ws-visual-restore" class="nt-btn-text" style="color:#00ffcc;">[恢复视觉显示]</button>
                            <button id="nt-ws-visual-reenter" class="nt-btn-text" style="color:#00ffcc;">[重新进入视觉屏蔽]</button>
                            <button id="nt-ws-unhide-summary" class="nt-btn-text" style="color:#00ffcc;">[恢复已总结楼层]</button>
                        </div>
                        <div class="nt-subhead">角色与世界更新</div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">把用户角色记入世界书 <span class="nt-hint">/ 关闭后不创建/更新「角色·你」</span></span>
                            <label style="display:flex;align-items:center;gap:6px;">
                                <input type="checkbox" id="nt-ws-record-user" ${s.recordUserCharacter ? 'checked' : ''}> 启用
                            </label>
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">后台 tick <span class="nt-hint">/ 角色与世界的离屏推进</span></span>
                            <label style="display:flex;align-items:center;gap:6px;">
                                <input type="checkbox" id="nt-ws-tick-enable" ${s.enableTicks ? 'checked' : ''}> 启用
                            </label>
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">T2 间隔 <span class="nt-hint">/ 每 N 层更新一次（默认 2）</span></span>
                            <input type="number" id="nt-ws-char-tick" class="nt-data-input" value="${Number(s.charTickEvery) || 2}" min="1" max="50">
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">世界 tick 间隔 <span class="nt-hint">/ 每 N 条 AI 回复结算一次，0=关</span></span>
                            <input type="number" id="nt-ws-world-tick" class="nt-data-input" value="${Number.isFinite(Number(s.worldTickEvery)) ? Number(s.worldTickEvery) : 3}" min="0" max="50">
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">每轮最多结算角色 <span class="nt-hint">/ 控制 token；T1 不受限</span></span>
                            <input type="number" id="nt-ws-tick-max" class="nt-data-input" value="${Number(s.tickMaxChars) || 2}" min="1" max="10">
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">T3 间隔 <span class="nt-hint">/ 配角每 N 层更新一次（默认 5）</span></span>
                            <input type="number" id="nt-ws-stale-after" class="nt-data-input" value="${Number(s.staleAfter) || 5}" min="5" max="200">
                            <label style="display:flex;align-items:center;gap:6px;margin-left:8px;">
                                <input type="checkbox" id="nt-ws-antilazy" ${s.enableAntiLazy ? 'checked' : ''}> 20层降级
                            </label>
                        </div>
                    </div>

                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">03</span>
                            <span class="nt-title">快捷跳转</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-data-row" style="gap:10px; flex-wrap:wrap;">
                            <button class="nt-btn-text" data-goto="nt-pane-lore">[世界书]</button>
                            <button class="nt-btn-text" data-goto="nt-pane-data">[世界模拟]</button>
                            <button class="nt-btn-text" data-goto="nt-pane-text">[文本]</button>
                            <button class="nt-btn-text" data-goto="nt-pane-settings">[设置]</button>
                            <button class="nt-btn-text" id="nt-open-guide">[新手引导]</button>
                        </div>
                    </div>
                </div>

                <div class="nt-tab-pane" id="nt-pane-lore">
                    <div class="nt-section" style="margin-bottom: 14px;">
                        <div class="nt-sec-head">
                            <span class="nt-index">00</span>
                            <span class="nt-title">角色卡⇄世界书联动控制</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-grid-layout">
                            <div class="nt-hint" style="padding:8px 2px; line-height:1.6;">
                                进入角色卡会自动为这张卡建一本空追踪书并挂到全局；切换角色时旧卡的书会自动取消挂载。
                            </div>
                        </div>
                        <label class="nt-grid-item" style="margin-top:8px;" title="删除角色卡时同时删除它绑定的世界书；删除世界书时可选择连绑定角色卡一起删。NEKOTOOL 追踪书不参与这条规则。">
                            <input type="checkbox" id="nt-lore-sync-delete" class="nt-hidden-cb" ${stBridge.getLoreManagerConfig().syncCharLifecycle ? 'checked' : ''}>
                            <span class="nt-box"></span>
                            <span class="nt-text">角色卡⇄世界书 同步删除</span>
                            <span class="nt-code">L_01</span>
                        </label>
                        <label class="nt-grid-item" style="margin-top:8px;" title="连坐删除角色卡时，是否把它名下的聊天记录也一并删除。默认只删卡、保留聊天。">
                            <input type="checkbox" id="nt-lore-del-chats" class="nt-hidden-cb" ${stBridge.getLoreManagerConfig().deleteChatsWithChar ? 'checked' : ''}>
                            <span class="nt-box"></span>
                            <span class="nt-text">同步删除聊天记录</span>
                            <span class="nt-code">L_02</span>
                        </label>
                    </div>

                    <div id="nt-lore-view-books">
                        <div class="nt-section">
                            <div class="nt-sec-head">
                                <span class="nt-index">01</span>
                                <span class="nt-title">全局世界书列表 <span class="nt-hint">(点击书名自由开关全局激活)</span></span>
                                <div class="nt-sec-line"></div>
                            </div>
                            <div class="nt-data-row" style="display:flex; gap: 10px; margin-bottom: 8px; flex-wrap: wrap;">
                                <button id="nt-ws-refresh" class="nt-btn-text">[刷新]</button>
                                <button id="nt-ws-select-all-books" class="nt-btn-text">[全选]</button>
                                <button id="nt-ws-new" class="nt-btn-text" style="color: var(--nt-blue);">[+ 新建]</button>
                                <button id="nt-ws-ensure-tracker" class="nt-btn-text" style="color: #00ffcc;">[确保当前角色追踪书]</button>
                                <button id="nt-ws-del-book" class="nt-btn-text" style="color: #ff3333;">[多选删除]</button>
                            </div>
                            <div class="nt-data-row" style="display:flex; gap: 8px; margin-bottom: 8px; align-items:center; flex-wrap: wrap;">
                                <span class="nt-hint">勾选多本书转发合并至:</span>
                                <select id="nt-ws-book-forward-target" class="nt-data-select" style="flex:1; min-width:120px; font-size:11px;"></select>
                                <button id="nt-ws-forward-books" class="nt-btn-text" style="color: var(--nt-blue);">[整书多选转发]</button>
                            </div>
                            <div id="nt-lore-list" class="nt-ws-booklist" style="max-height: 360px; display:block;"></div>
                        </div>
                    </div>

                    <div id="nt-lore-view-entries" style="display:none;">
                        <div class="nt-section">
                            <div class="nt-sec-head">
                                <span class="nt-index">02</span>
                                <span class="nt-title" id="nt-current-book-title" style="color:var(--nt-blue); text-overflow:ellipsis; overflow:hidden; white-space:nowrap; max-width:200px;">条目管理</span>
                                <div class="nt-sec-line"></div>
                            </div>
                            <div class="nt-data-row" style="display:flex; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; align-items:center;">
                                <button id="nt-ws-back" class="nt-btn-text">[← 返回书架]</button>
                                <button id="nt-ws-select-all-entries" class="nt-btn-text">[全选]</button>
                                <button id="nt-ws-del-entries" class="nt-btn-text" style="color: #ff3333;">[删除选中条目]</button>
                            </div>
                            <div class="nt-data-row" style="display:flex; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; align-items:center;">
                                <span class="nt-hint">选中条目转发至:</span>
                                <select id="nt-ws-forward-target" class="nt-data-select" style="flex:1; min-width:120px; font-size:11px;"></select>
                                <button id="nt-ws-forward" class="nt-btn-text" style="color: var(--nt-blue);">[执行条目转发]</button>
                            </div>
                            <div id="nt-lore-entries" class="nt-ws-booklist" style="max-height: 360px; display:block;"></div>
                        </div>
                    </div>
                </div>

                <div class="nt-tab-pane" id="nt-pane-data">
                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">01</span>
                            <span class="nt-title">世界模拟开关</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-subhead">正文输出</div>
                        <div class="nt-grid-layout nt-switch-grid">
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-status" class="nt-hidden-cb" ${s.enableStatus ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">状态栏</span><span class="nt-code">T_01</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-preview" class="nt-hidden-cb" ${s.enablePreview ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">剧情预演</span><span class="nt-code">T_02</span></label>
                        </div>
                        <div class="nt-subhead">世界追踪</div>
                        <div class="nt-grid-layout nt-switch-grid">
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-chars" class="nt-hidden-cb" ${s.enableChars ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">角色追踪</span><span class="nt-code">T_03</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-items" class="nt-hidden-cb" ${s.enableItems ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">道具追踪</span><span class="nt-code">T_04</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-plot" class="nt-hidden-cb" ${s.enablePlot ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">计划追踪</span><span class="nt-code">T_05</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-world" class="nt-hidden-cb" ${s.enableWorld ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">世界局势</span><span class="nt-code">T_06</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-foreshadow" class="nt-hidden-cb" ${s.enableForeshadow ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">草蛇伏笔</span><span class="nt-code">T_07</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-map" class="nt-hidden-cb" ${s.enableMap ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">地图追踪</span><span class="nt-code">T_08</span></label>
                            <label class="nt-grid-item"><input type="checkbox" id="nt-ws-quests" class="nt-hidden-cb" ${s.enableQuests ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">主线支线</span><span class="nt-code">T_10</span></label>
                            <label class="nt-grid-item" title="角色已知/秘密隔离"><input type="checkbox" id="nt-ws-cognition" class="nt-hidden-cb" ${s.enableCognition ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">信息隔离</span><span class="nt-code">T_12</span></label>
                            <label class="nt-grid-item" title="时间/在场/到期/死亡角色/数值钳制"><input type="checkbox" id="nt-ws-statecheck" class="nt-hidden-cb" ${s.enableStateCheck ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">状态核查</span><span class="nt-code">T_13</span></label>
                            <label class="nt-grid-item" title="成就与名声，TOOL 用户信息里看"><input type="checkbox" id="nt-ws-reputation" class="nt-hidden-cb" ${s.enableReputation ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">声望系统</span><span class="nt-code">T_14</span></label>
                            <label class="nt-grid-item" title="TOOL 用户信息（只读，底部可手动编辑）"><input type="checkbox" id="nt-ws-playerpanel" class="nt-hidden-cb" ${s.enablePlayerPanel ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">用户信息</span><span class="nt-code">T_15</span></label>
                            <label class="nt-grid-item" title="经营资产面板，TOOL 用户信息里看"><input type="checkbox" id="nt-ws-economy" class="nt-hidden-cb" ${s.enableEconomy !== false ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">经营资产</span><span class="nt-code">T_16</span></label>
                            <label class="nt-grid-item" title="组织势力面板，TOOL 用户信息里看"><input type="checkbox" id="nt-ws-faction" class="nt-hidden-cb" ${s.enableFaction !== false ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">组织势力</span><span class="nt-code">T_17</span></label>
                            <label class="nt-grid-item" title="文娱创作面板，TOOL 用户信息里看"><input type="checkbox" id="nt-ws-culture" class="nt-hidden-cb" ${s.enableCulture !== false ? 'checked' : ''}><span class="nt-box"></span><span class="nt-text">文娱创作</span><span class="nt-code">T_18</span></label>
                        </div>
                    </div>

                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">02</span>
                            <span class="nt-title">自定义提示词</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-data-row" style="justify-content:flex-start; gap:10px; flex-wrap:wrap;">
                            <button id="nt-prompt-preview" class="nt-btn-text">[预览本轮实际发送]</button>
                            <button id="nt-prompt-clear-custom" class="nt-btn-text">[清空自定义并用默认]</button>
                            <span id="nt-prompt-count" class="nt-hint"></span>
                        </div>
                        <pre id="nt-prompt-preview-out" class="nt-prompt-preview" style="display:none;"></pre>
                        ${getPromptBlocksHtml()}
                    </div>
                </div>

                <div class="nt-tab-pane" id="nt-pane-text">
                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">01</span>
                            <span class="nt-title">楼层收藏夹 <span class="nt-hint">/ 聊天框每层右上角点击 ☆ 即可收藏</span></span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-data-row" style="gap:8px; flex-wrap:wrap;">
                            <span class="nt-hint">楼层范围</span>
                            <input type="number" id="nt-tm-fav-from" class="nt-data-input" style="width:80px; text-align:left;" placeholder="起" min="1">
                            <span class="nt-hint">~</span>
                            <input type="number" id="nt-tm-fav-to" class="nt-data-input" style="width:80px; text-align:left;" placeholder="止" min="1">
                            <button id="nt-tm-fav-on" class="nt-btn-text" style="color:#ffcc00;">[批量收藏]</button>
                            <button id="nt-tm-fav-off" class="nt-btn-text" style="color:#ff4d4d;">[批量取消]</button>
                            <button id="nt-tm-fav-refresh" class="nt-btn-text">[刷新列表]</button>
                        </div>
                        <div id="nt-tm-fav-list" class="nt-ws-booklist" style="max-height:180px; display:block;"></div>
                    </div>

                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">02</span>
                            <span class="nt-title">纯净剧情导出 TXT <span class="nt-hint">/ 自动剥离思维链与系统标签</span></span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-grid-layout" style="margin-bottom:10px;">
                            <label class="nt-grid-item">
                                <input type="checkbox" id="nt-tm-exp-names" class="nt-hidden-cb" ${tm.exportIncludeNames ? 'checked' : ''}>
                                <span class="nt-box"></span>
                                <span class="nt-text">附带角色/用户名</span>
                                <span class="nt-code">E_01</span>
                            </label>
                            <label class="nt-grid-item">
                                <input type="checkbox" id="nt-tm-exp-skip-hide" class="nt-hidden-cb" ${tm.exportSkipHidden ? 'checked' : ''}>
                                <span class="nt-box"></span>
                                <span class="nt-text">跳过已隐藏楼层</span>
                                <span class="nt-code">E_02</span>
                            </label>
                            <label class="nt-grid-item">
                                <input type="checkbox" id="nt-tm-exp-skip-sys" class="nt-hidden-cb" ${tm.exportSkipSystem !== false ? 'checked' : ''}>
                                <span class="nt-box"></span>
                                <span class="nt-text">跳过系统消息</span>
                                <span class="nt-code">E_03</span>
                            </label>
                        </div>
                        <div class="nt-data-row" style="gap:8px; flex-wrap:wrap; margin-bottom:8px;">
                            <span class="nt-hint">导出范围</span>
                            <input type="number" id="nt-tm-exp-from" class="nt-data-input" style="width:80px; text-align:left;" placeholder="起(可空)" min="1">
                            <span class="nt-hint">~</span>
                            <input type="number" id="nt-tm-exp-to" class="nt-data-input" style="width:80px; text-align:left;" placeholder="止(可空)" min="1">
                            <span class="nt-hint">留空=全部</span>
                        </div>
                        <div class="nt-data-row" style="justify-content:flex-start; gap:12px;">
                            <button id="nt-tm-export-txt" class="nt-btn-action primary">[一键导出纯剧情 TXT]</button>
                            <button id="nt-tm-export-fav" class="nt-btn-action danger">[仅导出收藏楼层 TXT]</button>
                        </div>
                    </div>

                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">03</span>
                            <span class="nt-title">八股管理器</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-grid-layout" style="margin-bottom:10px;">
                            <label class="nt-grid-item">
                                <input type="checkbox" id="nt-tm-hide-slop" class="nt-hidden-cb" ${tm.hideSlopVisual !== false ? 'checked' : ''}>
                                <span class="nt-box"></span>
                                <span class="nt-text">自动视觉隐藏八股</span>
                                <span class="nt-code">C_01</span>
                            </label>
                            <div class="nt-data-row" style="margin:0; padding:0 6px; gap:6px;">
                                <span class="nt-hint">真正删除范围</span>
                                <input type="number" id="nt-tm-clean-from" class="nt-data-input" style="width:70px; text-align:left;" placeholder="起" min="1">
                                <span class="nt-hint">~</span>
                                <input type="number" id="nt-tm-clean-to" class="nt-data-input" style="width:70px; text-align:left;" placeholder="止" min="1">
                                <span class="nt-hint">空=全部</span>
                            </div>
                        </div>
                        <div class="nt-slop-add">
                            <select id="nt-slop-type" class="nt-data-select" style="width:104px;">
                                <option value="sentence">删整句</option>
                                <option value="word">删这个词</option>
                                <option value="paragraph">删整段</option>
                                <option value="regex">正则</option>
                                <option value="replace">替换</option>
                            </select>
                            <input id="nt-slop-a" class="nt-data-input" style="flex:1; width:auto;" placeholder="输入几个字，例如：空气凝固">
                            <input id="nt-slop-b" class="nt-data-input" style="flex:1; width:auto; display:none;" placeholder="替换为">
                            <button id="nt-slop-add" class="nt-btn-text">[添加]</button>
                        </div>
                        <div class="nt-hint" style="margin:4px 0 6px;">输入几个字即可：默认删掉<b>包含这些字的整句</b>；也可以选删词/删段/正则/替换。点左侧圆点停用，× 删除。</div>
                        <div class="nt-hint" style="margin:4px 0 6px;">快捷语法：字面=直接删；正则选 <code>/…/</code>、常见规则可从下拉直接选；替换填 A、B 两个框；点左侧圆点可停用</div>
                        <div id="nt-slop-list" class="nt-slop-list"></div>
                        <details class="nt-slop-raw">
                            <summary class="nt-summary">高级：直接编辑原始词库</summary>
                            <div class="nt-sec-body">
                                <div class="nt-data-row" style="justify-content:flex-end; padding-bottom:4px;">
                                    <button id="nt-tm-reset-rules" class="nt-btn-text">[恢复默认词库]</button>
                                </div>
                                <textarea id="nt-tm-slop-rules" class="nt-prompt-textarea" style="min-height:90px;">${escapeHtml(tm.slopRulesText || '')}</textarea>
                            </div>
                        </details>
                        <div class="nt-data-row" style="justify-content:flex-start; gap:12px;">
                            <button id="nt-tm-run-clean" class="nt-btn-action primary">[应用规则并清除]</button>
                            <button id="nt-tm-undo-clean" class="nt-btn-text" style="color:#ffcc00;">[撤销上次清理]</button>
                        </div>
                    </div>
                </div>

                <div class="nt-tab-pane" id="nt-pane-settings">
                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">00</span>
                            <span class="nt-title">API 配置</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <span class="nt-data-label">主 API <span class="nt-hint">/ 从下面保存的配置里选</span></span>
                            <select id="nt-api-main-select" class="nt-edit-select"></select>
                        </div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <span class="nt-data-label">副 API <span class="nt-hint">/ 从下面保存的配置里选，默认酒馆转发</span></span>
                            <select id="nt-api-sub-select" class="nt-edit-select"></select>
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-hint">下面是自定义配置。接口类型跟酒馆保持一致，不需要 URL/Key 的接口可以留空，由酒馆使用已配置的凭据。</span>
                        </div>
                        <div id="nt-api-profile-list" class="nt-api-profile-list"></div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <input id="nt-api-name" class="nt-data-input" style="min-width:110px;" placeholder="配置名">
                            <select id="nt-api-source" class="nt-edit-select"></select>
                            <button id="nt-api-profile-new" class="nt-btn-text">[新建]</button>
                            <button id="nt-api-profile-del" class="nt-btn-text danger">[删除]</button>
                        </div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <input id="nt-api-url" class="nt-data-input" style="flex:1; min-width:180px;" placeholder="URL（可选，自定义/反代接口填写）">
                            <input id="nt-api-key" class="nt-data-input" style="min-width:150px;" type="password" placeholder="Key（只写入酒馆 secrets）">
                        </div>
                        <div id="nt-api-vertex-box" class="nt-data-row" style="display:none; flex-direction:column; align-items:stretch; gap:6px;">
                            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                                <select id="nt-api-vertex-auth" class="nt-edit-select">
                                    <option value="express">Vertex Express（API Key）</option>
                                    <option value="service_account">Vertex 完整模式（服务账号 JSON）</option>
                                </select>
                                <input id="nt-api-vertex-project" class="nt-data-input" placeholder="Project ID（Express 可空）">
                                <input id="nt-api-vertex-region" class="nt-data-input" placeholder="Region（默认 us-central1）">
                            </div>
                            <textarea id="nt-api-vertex-cred" class="nt-prompt-textarea" style="min-height:70px;" placeholder="填 Vertex API Key 或服务账号 JSON（只写入酒馆 secrets，不保存到插件配置）"></textarea>
                            <div class="nt-data-row" style="gap:6px; flex-wrap:wrap; margin:0; padding:0;">
                                <button id="nt-api-vertex-validate" class="nt-btn-text">[验证 JSON]</button>
                                <span id="nt-api-vertex-status" class="nt-hint"></span>
                            </div>
                            <span class="nt-hint">Vertex 凭证只写入酒馆 secrets，插件配置只保存 Project / Region / 模型。</span>
                        </div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <select id="nt-api-model-select" class="nt-edit-select" style="min-width:170px;">
                                <option value="">-- 抓取模型 --</option>
                            </select>
                            <button id="nt-api-model-fetch" class="nt-btn-text">[抓取模型]</button>
                            <input id="nt-api-model" class="nt-data-input" style="min-width:130px;" placeholder="手填模型（可选）">
                        </div>
                        <div class="nt-data-row" style="gap:6px; flex-wrap:wrap;">
                            <button id="nt-api-profile-save" class="nt-btn-text primary">[保存配置]</button>
                            <button id="nt-api-profile-use" class="nt-btn-text">[设为副 API]</button>
                            <span id="nt-api-status" class="nt-hint"></span>
                        </div>
                    </div>

                    <div class="nt-section">
                        <div class="nt-sec-head">
                            <span class="nt-index">01</span>
                            <span class="nt-title">数据与诊断</span>
                            <div class="nt-sec-line"></div>
                        </div>
                        <div class="nt-data-row" style="gap:10px; flex-wrap:wrap;">
                            <button id="nt-ws-import" class="nt-btn-action">[导入]</button>
                            <button id="nt-ws-export" class="nt-btn-action">[导出]</button>
                            <button id="nt-ws-reset" class="nt-btn-action">[重置]</button>
                        </div>
                        <div class="nt-data-row">
                            <span class="nt-data-label">本轮注入预览 <span class="nt-hint">/ 看看到底发了什么</span></span>
                            <button id="nt-diag-preview" class="nt-btn-action">[生成预览]</button>
                        </div>
                        <pre id="nt-diag-out" class="nt-diag-out">点「生成预览」查看当前追踪书条目与注入契约。</pre>
                    </div>
                </div>

                <div class="nt-footer">
                    <button id="nt-ws-save" class="nt-btn-action primary">[应用]</button>
                </div>
            </div>
        </div>
    `;

    container.appendChild(wrap);

    // ---------- 区块折叠：每个 nt-section 变成可折叠面板 ----------
    {
        const openCount = new Map();
        wrap.querySelectorAll('.nt-section').forEach(sec => {
            if (sec.closest('details.nt-section')) return;
            const head = sec.querySelector(':scope > .nt-sec-head');
            if (!head) return;

            const pane = sec.closest('.nt-tab-pane');
            const paneId = pane ? pane.id : 'default';
            const opened = openCount.get(paneId) || 0;

            const det = document.createElement('details');
            det.className = 'nt-section nt-collapsible';
            const idx = head.querySelector('.nt-index')?.textContent?.trim() || '';
            if (idx) det.dataset.idx = idx;
            det.open = opened === 0;
            openCount.set(paneId, opened + 1);

            const sum = document.createElement('summary');
            sum.className = 'nt-summary';
            sum.appendChild(head);

            const body = document.createElement('div');
            body.className = 'nt-sec-body';
            while (sec.firstChild) body.appendChild(sec.firstChild);
            if (body.querySelector('.nt-prompt-block')) body.classList.add('nt-has-prompt');

            det.appendChild(sum);
            det.appendChild(body);
            sec.replaceWith(det);
        });
    }

    // 快捷跳转
    wrap.querySelectorAll('[data-goto]').forEach(btn => {
        btn.onclick = () => {
            const target = btn.dataset.goto;
            wrap.querySelectorAll('.nt-tab').forEach(t => t.classList.toggle('active', t.dataset.target === target));
            wrap.querySelectorAll('.nt-tab-pane').forEach(p => p.classList.toggle('active', p.id === target));
        };
    });

    wrap.querySelector('#nt-open-guide').onclick = () => {
        window.dispatchEvent(new CustomEvent('nekotool:open-guide'));
    };
    window.addEventListener('nekotool:open-api-settings', () => {
        const tab = wrap.querySelector('.nt-tab[data-target="nt-pane-settings"]');
        if (tab) tab.click();
        const section = wrap.querySelector('#nt-pane-settings');
        if (section) section.scrollIntoView({ block: 'start' });
    });

    // 强制展开抽屉内容，无视酒馆的展开动画逻辑
    setTimeout(() => {
        const header = wrap.querySelector('.inline-drawer-toggle');
        const content = wrap.querySelector('.inline-drawer-content');
        if (header && content) {
            content.style.display = 'block';
            const icon = header.querySelector('.inline-drawer-icon');
            if (icon) {
                icon.classList.remove('down');
                icon.classList.add('up');
            }
        }
    }, 100);

    wrap.querySelectorAll('.nt-tab').forEach(tab => {
        tab.onclick = () => {
            if (tab.classList.contains('active')) return;
            const t0 = performance.now();
            wrap.querySelectorAll('.nt-tab').forEach(t => t.classList.remove('active'));
            wrap.querySelectorAll('.nt-tab-pane').forEach(p => p.classList.remove('active'));
            tab.classList.add('active');
            const targetPane = wrap.querySelector('#' + tab.dataset.target);
            if (targetPane) targetPane.classList.add('active');
            if (tab.dataset.target === 'nt-pane-text') scheduleFavoriteRender();
            if (tab.dataset.target === 'nt-pane-lore') scheduleLoreRender();
            const t1 = performance.now();
            // 卡顿排查用：把这次切换的 JS 耗时和两帧的间隔记进 chatMetadata.nt_perf
            requestAnimationFrame(() => {
                const t2 = performance.now();
                requestAnimationFrame(() => {
                    const t3 = performance.now();
                    try {
                        const ctx = stBridge.getContext();
                        const md = ctx.chatMetadata || {};
                        const arr = Array.isArray(md.nt_perf) ? md.nt_perf : [];
                        arr.push({ at: new Date().toISOString().slice(11, 19), tab: tab.dataset.target, js: Math.round(t1 - t0), f1: Math.round(t2 - t1), f2: Math.round(t3 - t2) });
                        if (arr.length > 60) arr.splice(0, arr.length - 60);
                        ctx.chatMetadata = md;
                        md.nt_perf = arr;
                        if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
                        else if (typeof ctx.saveMetadata === 'function') ctx.saveMetadata();
                    } catch (_) {}
                });
            });
        };
    });

    const listEl = wrap.querySelector('#nt-lore-list');
    const entriesEl = wrap.querySelector('#nt-lore-entries');
    const viewBooks = wrap.querySelector('#nt-lore-view-books');
    const viewEntries = wrap.querySelector('#nt-lore-view-entries');
    const titleEl = wrap.querySelector('#nt-current-book-title');
    const forwardSelect = wrap.querySelector('#nt-ws-forward-target');
    const bookForwardSelect = wrap.querySelector('#nt-ws-book-forward-target');
    let currentEditingBook = null;
    let entriesViewSeq = 0;

    wrap.querySelector('#nt-lore-sync-delete').onchange = (e) => {
        stBridge.saveLoreManagerConfig({ syncCharLifecycle: e.target.checked });
        if (window.toastr) toastr.info(e.target.checked ? '已开启：角色卡与世界书同步删除' : '已关闭：删除只解绑，不连坐');
    };

    wrap.querySelector('#nt-lore-del-chats').onchange = (e) => {
        stBridge.saveLoreManagerConfig({ deleteChatsWithChar: e.target.checked });
        if (window.toastr) toastr.info(e.target.checked ? '连坐删卡时会同时删除聊天记录' : '连坐删卡时保留聊天记录');
    };

    let loreRenderTimer = 0;
    let loreRenderSeq = 0;
    let loreFreshUntil = 0;
    let loreThrottleUntil = 0;
    function scheduleLoreRender() {
        clearTimeout(loreRenderTimer);
        if (Date.now() < loreFreshUntil || Date.now() < loreThrottleUntil) return;
        loreThrottleUntil = Date.now() + 1500;
        loreRenderTimer = setTimeout(() => { renderLoreList().catch(err => console.warn('[nekotools] 世界书列表渲染失败', err)); }, 250);
    }
    let favRenderTimer = 0;
    function scheduleFavoriteRender() {
        clearTimeout(favRenderTimer);
        favRenderTimer = setTimeout(renderFavoriteList, 150);
    }

    async function renderLoreList() {
        const seq = ++loreRenderSeq;
        listEl.innerHTML = '<div style="color:#888; font-size:11px; padding:6px;">正在同步世界书列表...</div>';
        // 只拉文件列表，不顺带让 ST 重建下拉；新建的书也能在这里看到
        const fetched = await stBridge.fetchWorldNamesFromApi();
        if (seq !== loreRenderSeq) return; // 已经切走再切回来，旧的结果丢掉
        const allNames = (Array.isArray(fetched) && fetched.length) ? fetched : stBridge.getWorldNames();

        bookForwardSelect.innerHTML = '<option value="">-- 选择合并目标书 --</option><option value="__NEW__">[+ 新建目标世界书...]</option>';
        allNames.forEach(n => {
            const opt = document.createElement('option');
            opt.value = n;
            opt.textContent = n;
            bookForwardSelect.appendChild(opt);
        });

        const activeNames = stBridge.getGloballyActivatedWorlds();
        const charBoundWorld = stBridge.getCurrentCharacter()?.data?.extensions?.world || '';

        if (!allNames.length) {
            listEl.innerHTML = '<div style="color:#888; font-size:11px; padding:6px;">未找到世界书，请点击 [+ 新建]。</div>';
            return;
        }

        let html = '';
        allNames.forEach(name => {
            const isGlobalActive = activeNames.includes(name);
            const isCharBound = charBoundWorld === name;
            const btnClass = isGlobalActive ? 'active' : '';
            const icon = isGlobalActive ? '◉' : '○';
            const color = isGlobalActive ? 'var(--nt-blue)' : '#666';
            const badge = isCharBound ? '<span style="color:#00ffcc; font-size:10px; margin-left:6px;">[当前卡绑定]</span>' : '';

            html += `
                <div class="nt-book-row ${btnClass}" style="display:flex; align-items:stretch; padding:0; margin-bottom:6px;">
                    <label style="padding:0 10px; display:flex; align-items:center; border-right:1px solid var(--nt-line); cursor:pointer; margin:0;">
                        <input type="checkbox" class="nt-book-select" data-name="${escapeHtml(name)}" style="cursor:pointer; width:15px; height:15px; margin:0;">
                    </label>
                    <div class="nt-book-activate" data-name="${escapeHtml(name)}" title="点击切换全局激活状态" style="flex:1; display:flex; align-items:center; padding:10px 12px; cursor:pointer; min-width:0;">
                        <span style="color:${color}; margin-right:10px; font-size:15px; font-weight:bold;">${icon}</span>
                        <span style="flex:1; text-align:left; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;">${escapeHtml(name)}${badge}</span>
                        <span style="font-size:10px; color:${isGlobalActive ? '#fff' : '#666'}; margin-left:8px;">${isGlobalActive ? '[全局已激活]' : '[未激活]'}</span>
                    </div>
                    <div style="padding:0 10px; display:flex; align-items:center; border-left:1px solid var(--nt-line);">
                        <button class="nt-btn-text nt-edit-btn" data-name="${escapeHtml(name)}">[条目]</button>
                    </div>
                </div>
            `;
        });
        listEl.innerHTML = html;
        loreFreshUntil = Date.now() + 20000; // 二十秒内切回这个世界书页不再重扫重画（三百多本，一画就卡）

        listEl.querySelectorAll('.nt-book-activate').forEach(row => {
            row.onclick = async () => {
                const name = row.dataset.name;
                const currentlyActive = stBridge.getGloballyActivatedWorlds().includes(name);
                await stBridge.mountGlobalWorldbook(name, !currentlyActive);
                await renderLoreList();
                if (window.toastr) {
                    toastr.success(!currentlyActive ? `已全局激活：${name}` : `已关闭全局激活：${name}`);
                }
            };
        });

        listEl.querySelectorAll('.nt-edit-btn').forEach(btn => {
            btn.onclick = async (e) => {
                e.stopPropagation();
                await openEntriesView(btn.dataset.name, allNames);
            };
        });
    }

    async function openEntriesView(bookName, allNames) {
        const seq = ++entriesViewSeq;
        currentEditingBook = bookName;
        titleEl.textContent = bookName;
        viewBooks.style.display = 'none';
        viewEntries.style.display = 'block';
        entriesEl.innerHTML = '<div style="color:#888; font-size:11px; padding:6px;">正在读取条目...</div>';

        forwardSelect.innerHTML = '<option value="">-- 选择目标世界书 --</option><option value="__NEW__">[+ 新建目标世界书...]</option>';
        allNames.forEach(n => {
            if (n !== bookName) {
                const opt = document.createElement('option');
                opt.value = n;
                opt.textContent = n;
                forwardSelect.appendChild(opt);
            }
        });

        const book = await stBridge.loadWorldInfoAsync(bookName, true);
        if (seq !== entriesViewSeq) return;
        if (!book || !book.entries) {
            entriesEl.innerHTML = '<div style="color:#ff3333; font-size:11px; padding:6px;">无法读取该世界书内容</div>';
            return;
        }

        const entries = Object.values(book.entries);
        if (!entries.length) {
            entriesEl.innerHTML = '<div style="color:#888; font-size:11px; padding:6px;">这本书是空的</div>';
            return;
        }

        let html = '';
        entries.forEach(e => {
            const isBlue = Boolean(e.constant);
            const isDisabled = Boolean(e.disable);
            const lightBtn = isBlue
                ? '<span style="color:#4d79ff; font-weight:bold;">[蓝灯常驻]</span>'
                : '<span style="color:#2ecc71;">[绿灯触发]</span>';
            const stateBtn = isDisabled
                ? '<span style="color:#ff4d4d;">[已禁用]</span>'
                : '<span style="color:#aaa;">[启用中]</span>';
            const title = e.comment || '未命名条目';

            html += `
                <div class="nt-book-row" style="display:flex; align-items:stretch; padding:0; margin-bottom:5px; opacity:${isDisabled ? '0.55' : '1'};">
                    <label style="padding:0 10px; display:flex; align-items:center; border-right:1px solid var(--nt-line); cursor:pointer; margin:0;">
                        <input type="checkbox" class="nt-entry-select" data-uid="${escapeHtml(String(e.uid))}" style="cursor:pointer; width:15px; height:15px; margin:0;">
                    </label>
                    <div style="flex:1; display:flex; align-items:center; padding:8px 10px; min-width:0; gap:8px;">
                        <button class="nt-btn-text nt-toggle-light" data-uid="${escapeHtml(String(e.uid))}" title="点击切换蓝灯/绿灯">${lightBtn}</button>
                        <span style="flex:1; text-align:left; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;">${escapeHtml(title)}</span>
                        <button class="nt-btn-text nt-toggle-disable" data-uid="${escapeHtml(String(e.uid))}" title="点击切换启用/禁用">${stateBtn}</button>
                    </div>
                </div>
            `;
        });
        entriesEl.innerHTML = html;

        entriesEl.querySelectorAll('.nt-toggle-light').forEach(btn => {
            btn.onclick = async () => {
                await stBridge.toggleEntryState(bookName, btn.dataset.uid, 'constant');
                openEntriesView(bookName, stBridge.getWorldNames());
            };
        });
        entriesEl.querySelectorAll('.nt-toggle-disable').forEach(btn => {
            btn.onclick = async () => {
                await stBridge.toggleEntryState(bookName, btn.dataset.uid, 'disable');
                openEntriesView(bookName, stBridge.getWorldNames());
            };
        });
    }

    wrap.querySelector('#nt-ws-back').onclick = () => {
        currentEditingBook = null;
        viewEntries.style.display = 'none';
        viewBooks.style.display = 'block';
        renderLoreList();
    };

    wrap.querySelector('#nt-ws-visual-restore').onclick = () => {
        stBridge.showAllHiddenMessages();
        if (window.toastr) toastr.success('已恢复视觉显示（数据层隐藏未改变）');
    };

    wrap.querySelector('#nt-ws-visual-reenter').onclick = () => {
        const keep = Number(settings.get('worldsim').visualHideKeep) || 0;
        if (keep <= 0) {
            if (window.toastr) toastr.warning('先设置「视觉屏蔽保留」大于 0');
            return;
        }
        stBridge.applyVisualKeep();
        if (window.toastr) toastr.success('已重新进入视觉屏蔽');
    };

    wrap.querySelector('#nt-ws-unhide-summary').onclick = async () => {
        const ok = await stBridge.unhideSummarizedMessages();
        if (window.toastr) {
            if (ok) toastr.success('已恢复被小总结隐藏的楼层');
            else toastr.info('没有记录到被小总结隐藏的楼层');
        }
    };

    wrap.querySelector('#nt-ws-refresh').onclick = async () => {
        await stBridge.fetchWorldNamesFromApi(true);
        await renderLoreList();
        if (window.toastr) toastr.info('世界书列表已刷新');
    };

    wrap.querySelector('#nt-ws-select-all-books').onclick = () => {
        const cbs = Array.from(listEl.querySelectorAll('.nt-book-select'));
        const allChecked = cbs.length > 0 && cbs.every(c => c.checked);
        cbs.forEach(c => { c.checked = !allChecked; });
    };

    wrap.querySelector('#nt-ws-select-all-entries').onclick = () => {
        const cbs = Array.from(entriesEl.querySelectorAll('.nt-entry-select'));
        const allChecked = cbs.length > 0 && cbs.every(c => c.checked);
        cbs.forEach(c => { c.checked = !allChecked; });
    };

    wrap.querySelector('#nt-ws-new').onclick = async () => {
        // 默认名必须和存档位规则一致；不能手拼，否则会和第 1 档同名
        const defaultName = stBridge.trackerBaseName() || '【NEKOTOOL新建世界书】';
        const targetName = await ntAsk('新建世界书', { label: '名字', value: defaultName, ok: '创建' });
        if (!targetName) return;

        const name = targetName.trim();
        if (await stBridge.bookExists(name)) {
            if (window.toastr) toastr.warning('同名世界书已存在，换个名字');
            return;
        }
        const success = await stBridge.createWorldbook(name);
        if (success) {
            await stBridge.mountGlobalWorldbook(name, true);
            await renderLoreList();
            if (window.toastr) toastr.success('已创建并激活到全局世界书');
        } else if (window.toastr) {
            toastr.error('创建失败');
        }
    };

    wrap.querySelector('#nt-ws-ensure-tracker').onclick = async () => {
        const name = stBridge.trackerBookName();
        if (!name) {
            if (window.toastr) toastr.warning('请先选择一个角色卡');
            return;
        }
        const book = await stBridge.ensureWorldbook(name);
        await renderLoreList();
        if (window.toastr) {
            if (book) toastr.success(`追踪书已就绪：${name}`);
            else toastr.error('创建失败，按 F12 看 [nekotools] 日志');
        }
    };

    wrap.querySelector('#nt-ws-del-book').onclick = async () => {
        const selected = Array.from(listEl.querySelectorAll('.nt-book-select:checked')).map(cb => cb.dataset.name);
        if (!selected.length) {
            if (window.toastr) toastr.warning('请先勾选要删除的世界书');
            return;
        }
        if (!(await ntConfirm(`确定要彻底删除选中的 ${selected.length} 本世界书吗？此操作不可恢复！`, { danger: true, ok: '删除' }))) return;

        // 书 → 角色卡：删书时询问是否连绑定角色一起删（追踪书不参与）
        const ctx = stBridge.getContext();
        const boundChars = (Array.isArray(ctx.characters) ? ctx.characters : []).filter(
            c => selected.includes(c?.data?.extensions?.world) && !stBridge.isTrackerBook(c?.data?.extensions?.world)
        );
        let deleteLinkedChar = false;
        if (stBridge.getLoreManagerConfig().syncCharLifecycle && boundChars.length) {
            const withChats = stBridge.getLoreManagerConfig().deleteChatsWithChar;
            deleteLinkedChar = await ntConfirm(
                `检测到 ${boundChars.length} 张角色卡绑定了所选世界书。\n\n` +
                `点【确定】：连同角色卡一起删除${withChats ? '（含聊天记录）' : '（保留聊天记录）'}\n` +
                `点【取消】：只删世界书并解绑角色卡`,
                { ok: '连角色卡一起删', cancel: '只删世界书', danger: true }
            );
        }

        for (const name of selected) {
            await stBridge.deleteWorldbook(name, { syncUnbindChar: true, deleteLinkedChar });
        }
        await renderLoreList();
        if (window.toastr) toastr.success(`已删除 ${selected.length} 本世界书`);
    };

    wrap.querySelector('#nt-ws-forward-books').onclick = async () => {
        const selected = Array.from(listEl.querySelectorAll('.nt-book-select:checked')).map(cb => cb.dataset.name);
        if (!selected.length) {
            if (window.toastr) toastr.warning('请先在左侧勾选要转发的世界书（支持多选）');
            return;
        }

        let target = bookForwardSelect.value;
        if (!target) {
            if (window.toastr) toastr.warning('请先选择转发的目标世界书');
            return;
        }
        if (target === '__NEW__') {
            target = await ntAsk('合并成一本新世界书', { label: '名字', value: '【合并世界书】', ok: '合并' });
            if (!target) return;
            target = target.trim();
        }

        const { ok, count } = await stBridge.forwardBooks(selected, target);
        if (ok) {
            await renderLoreList();
            if (window.toastr) toastr.success(`已将 ${selected.length} 本书共 ${count} 个条目转发合并至：${target}`);
        } else if (window.toastr) {
            toastr.error('整书转发失败');
        }
    };

    wrap.querySelector('#nt-ws-del-entries').onclick = async () => {
        if (!currentEditingBook) return;
        const selected = Array.from(entriesEl.querySelectorAll('.nt-entry-select:checked')).map(cb => cb.dataset.uid);
        if (!selected.length) {
            if (window.toastr) toastr.warning('请先勾选要删除的条目');
            return;
        }
        if (!(await ntConfirm(`确定要删除这 ${selected.length} 个条目吗？`, { ok: '删除', danger: true }))) return;

        await stBridge.deleteEntries(currentEditingBook, selected);
        await openEntriesView(currentEditingBook, stBridge.getWorldNames());
        if (window.toastr) toastr.success(`已删除 ${selected.length} 个条目`);
    };

    wrap.querySelector('#nt-ws-forward').onclick = async () => {
        if (!currentEditingBook) return;
        const selected = Array.from(entriesEl.querySelectorAll('.nt-entry-select:checked')).map(cb => cb.dataset.uid);
        if (!selected.length) {
            if (window.toastr) toastr.warning('请先勾选要转发的条目');
            return;
        }

        let target = forwardSelect.value;
        if (!target) {
            if (window.toastr) toastr.warning('请选择目标世界书');
            return;
        }
        if (target === '__NEW__') {
            target = await ntAsk('提取到一个新世界书', { label: '名字', value: '【提取条目合集】', ok: '提取' });
            if (!target) return;
            target = target.trim();
        }

        const success = await stBridge.forwardEntries(currentEditingBook, target, selected);
        if (success) {
            if (window.toastr) toastr.success(`已转发 ${selected.length} 个条目至：${target}`);
        } else if (window.toastr) {
            toastr.error('转发失败');
        }
    };

    const favListEl = wrap.querySelector('#nt-tm-fav-list');

    function renderFavoriteList() {
        const favs = getFavoriteFloors();
        if (!favs.length) {
            favListEl.innerHTML = '<div style="color:#888; font-size:11px; padding:6px;">暂无收藏楼层（点击聊天消息右上角的 ☆ 即可收藏）</div>';
            return;
        }
        favListEl.innerHTML = favs.map(f => `
            <div class="nt-book-row" style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:5px;">
                <div class="nt-fav-jump" data-idx="${f.index}" style="flex:1; min-width:0; cursor:pointer;" title="点击跳转到该楼层">
                    <span style="color:#ffcc00; font-weight:bold; margin-right:6px;">★ #${f.index}</span>
                    <span style="color:var(--nt-blue); margin-right:6px;">[${escapeHtml(f.name)}]</span>
                    <span style="color:#ccc; font-size:11px;">${escapeHtml(f.preview)}</span>
                </div>
                <button class="nt-btn-text nt-fav-remove" data-idx="${f.index}" style="color:#ff4d4d;">[取消]</button>
            </div>
        `).join('');

        favListEl.querySelectorAll('.nt-fav-jump').forEach(el => {
            el.onclick = () => {
                const ok = jumpToFloor(Number(el.dataset.idx));
                if (!ok && window.toastr) toastr.warning('该楼层当前未加载在视口 DOM 中');
            };
        });
        favListEl.querySelectorAll('.nt-fav-remove').forEach(btn => {
            btn.onclick = async () => {
                await toggleFavoriteFloor(Number(btn.dataset.idx));
                renderFavoriteList();
            };
        });
    }

    window.addEventListener('nekotool:favorites-updated', renderFavoriteList);

    wrap.querySelector('#nt-tm-fav-refresh').onclick = renderFavoriteList;

    // 楼层范围输入：界面 1 基，内部 0 基
    function readRange(fromSel, toSel) {
        const f = parseInt(wrap.querySelector(fromSel).value, 10);
        const t = parseInt(wrap.querySelector(toSel).value, 10);
        const from = Number.isFinite(f) ? Math.max(0, f - 1) : 0;
        const to = Number.isFinite(t) ? Math.max(0, t - 1) : null;
        return { from, to };
    }

    wrap.querySelector('#nt-tm-fav-on').onclick = () => {
        const { from, to } = readRange('#nt-tm-fav-from', '#nt-tm-fav-to');
        const n = setFavoriteRange(from, to, true);
        renderFavoriteList();
        if (window.toastr) toastr.success(`已收藏 ${n} 个楼层`);
    };

    wrap.querySelector('#nt-tm-fav-off').onclick = () => {
        const { from, to } = readRange('#nt-tm-fav-from', '#nt-tm-fav-to');
        const n = setFavoriteRange(from, to, false);
        renderFavoriteList();
        if (window.toastr) toastr.success(`已取消收藏 ${n} 个楼层`);
    };

    function syncTextManagerInputs() {
        if (!tmMod) return;
        tmMod.settings.exportIncludeNames = wrap.querySelector('#nt-tm-exp-names').checked;
        tmMod.settings.exportSkipHidden = wrap.querySelector('#nt-tm-exp-skip-hide').checked;
        tmMod.settings.exportSkipSystem = wrap.querySelector('#nt-tm-exp-skip-sys').checked;
        tmMod.settings.hideSlopVisual = wrap.querySelector('#nt-tm-hide-slop').checked;
        tmMod.settings.slopRulesText = wrap.querySelector('#nt-tm-slop-rules').value;
        tmMod.saveSettings();
    }

    wrap.querySelector('#nt-tm-export-txt').onclick = () => {
        syncTextManagerInputs();
        const { from, to } = readRange('#nt-tm-exp-from', '#nt-tm-exp-to');
        exportPureStoryTxt({ favoritesOnly: false, from, to });
    };

    wrap.querySelector('#nt-tm-export-fav').onclick = () => {
        syncTextManagerInputs();
        const { from, to } = readRange('#nt-tm-exp-from', '#nt-tm-exp-to');
        exportPureStoryTxt({ favoritesOnly: true, from, to });
    };

    // ---------- 八股词库：可视化管理 ----------
    const slopListEl = wrap.querySelector('#nt-slop-list');
    const slopTextEl = wrap.querySelector('#nt-tm-slop-rules');

    function getSlopLines() {
        return (slopTextEl.value || '').split('\n');
    }

    function setSlopLines(lines) {
        slopTextEl.value = lines.join('\n');
        syncTextManagerInputs();
        renderSlopList();
    }

    function slopTypeOf(line) {
        const t = line.trim();
        if (!t) return 'empty';
        if (t.startsWith('#')) return 'off';
        if (/^@句\s/.test(t)) return 'sentence';
        if (/^@段\s/.test(t)) return 'paragraph';
        if (/^@词\s/.test(t)) return 'word';
        if (/^\/.+\/[gimuy]*$/.test(t)) return 'regex';
        if (t.includes('=>')) return 'replace';
        return 'literal';
    }

    function renderSlopList() {
        if (!slopListEl) return;
        const rows = [];
        getSlopLines().forEach((line, i) => {
            const t = line.trim();
            if (!t) return;
            const type = slopTypeOf(t);
            const label = {
                sentence: '整句', paragraph: '整段', word: '词',
                literal: '词', regex: '正则', replace: '替换', off: '停用'
            }[type] || '词';
            const shown = t.replace(/^#\s*/, '').replace(/^@(词|句|段)\s+/, '');
            rows.push(`
                <div class="nt-slop-row ${type === 'off' ? 'is-off' : ''}">
                    <button class="nt-slop-toggle" data-i="${i}" title="启用/停用">${type === 'off' ? '○' : '●'}</button>
                    <span class="nt-slop-type">${label}</span>
                    <span class="nt-slop-text" title="${escapeHtml(shown)}">${escapeHtml(shown)}</span>
                    <button class="nt-slop-del" data-i="${i}" title="删除">×</button>
                </div>`);
        });
        slopListEl.innerHTML = rows.length
            ? rows.join('')
            : '<div class="nt-hint" style="padding:6px;">词库为空</div>';

        slopListEl.querySelectorAll('.nt-slop-del').forEach(btn => {
            btn.onclick = () => {
                const lines = getSlopLines();
                lines.splice(Number(btn.dataset.i), 1);
                setSlopLines(lines);
            };
        });
        slopListEl.querySelectorAll('.nt-slop-toggle').forEach(btn => {
            btn.onclick = () => {
                const lines = getSlopLines();
                const i = Number(btn.dataset.i);
                const raw = lines[i] || '';
                lines[i] = raw.trim().startsWith('#')
                    ? raw.replace(/^(\s*)#\s*/, '$1')
                    : '# ' + raw;
                setSlopLines(lines);
            };
        });
    }

    renderSlopList();
    slopTextEl.addEventListener('input', () => {
        syncTextManagerInputs();
        renderSlopList();
    });

    const slopTypeSel = wrap.querySelector('#nt-slop-type');
    const slopA = wrap.querySelector('#nt-slop-a');
    const slopB = wrap.querySelector('#nt-slop-b');
    const slopAddBtn = wrap.querySelector('#nt-slop-add');

    if (slopTypeSel) {
        slopTypeSel.onchange = () => {
            slopB.style.display = slopTypeSel.value === 'replace' ? '' : 'none';
            if (slopTypeSel.value === 'replace') slopB.focus();
        };
    }

    if (slopAddBtn) {
        slopAddBtn.onclick = () => {
            const type = slopTypeSel.value;
            const a = slopA.value.trim();
            const b = slopB.value.trim();
            if (!a) return;

            let val;
            if (type === 'replace') {
                if (!b) {
                    if (window.toastr) toastr.warning('替换模式需要填写右侧「替换为」');
                    return;
                }
                val = `${a}=>${b}`;
            } else if (type === 'regex') {
                let src = a;
                if (!/^\/.+\/[gimuy]*$/.test(src)) {
                    src = '/' + src.replace(/^\//, '').replace(/\/$/, '') + '/gm';
                }
                const m = src.match(/^\/(.+)\/([gimuy]*)$/);
                try {
                    new RegExp(m[1], m[2]);
                } catch (e) {
                    if (window.toastr) toastr.error('正则语法无效');
                    return;
                }
                val = src;
            } else if (type === 'sentence') {
                val = `@句 ${a}`;
            } else if (type === 'paragraph') {
                val = `@段 ${a}`;
            } else {
                val = `@词 ${a}`;
            }

            const lines = getSlopLines().filter(l => l.trim() !== '');
            if (lines.some(l => l.trim() === val)) {
                if (window.toastr) toastr.info('这条规则已经存在');
                return;
            }
            lines.push(val);
            setSlopLines(lines);
            slopA.value = '';
            slopB.value = '';
            if (window.toastr) toastr.success('已添加规则');
        };
    }

    wrap.querySelector('#nt-tm-reset-rules').onclick = async () => {
        if (!tmMod || !(await ntConfirm('确定恢复默认八股词库吗？'))) return;
        const defText = tmMod.DEFAULT_SLOP_RULES.join('\n');
        wrap.querySelector('#nt-tm-slop-rules').value = defText;
        syncTextManagerInputs();
        renderSlopList();
        if (window.toastr) toastr.info('已恢复默认八股词库');
    };

    wrap.querySelector('#nt-tm-run-clean').onclick = async () => {
        syncTextManagerInputs();
        const { from, to } = readRange('#nt-tm-clean-from', '#nt-tm-clean-to');
        const { msgChanged, totalHits } = await cleanChatSlop({ from, to, includeUser: false });
        if (window.toastr) {
            if (totalHits > 0) toastr.success(`已真正删除：${msgChanged} 个楼层，${totalHits} 处八股（可撤销）`);
            else toastr.info('扫描完毕：未发现匹配的八股词汇');
        }
    };

    wrap.querySelector('#nt-tm-hide-slop').onchange = (e) => {
        syncTextManagerInputs();
        if (e.target.checked) {
            const hits = applySlopVisualAll();
            if (window.toastr) toastr.success(`已开启视觉隐藏（本次隐藏 ${hits} 处）`);
        } else {
            restoreSlopVisual();
            if (window.toastr) toastr.info('已关闭视觉隐藏，正文恢复显示');
        }
    };

    wrap.querySelector('#nt-tm-undo-clean').onclick = () => {
        const n = undoLastClean();
        if (window.toastr) {
            if (n > 0) toastr.success(`已撤销 ${n} 个楼层的清理`);
            else toastr.info('没有可撤销的清理（只保留最近一次）');
        }
    };

    wrap.querySelector('#nt-ws-quickmenu')?.addEventListener('change', (e) => {
        const enabled = Boolean(e.target.checked);
        try { settings.set('worldsim', { enableQuickMenu: enabled }); } catch (_) {}
        try {
            window.dispatchEvent(new CustomEvent('nekotool:quickmenu-toggle', { detail: { enabled } }));
        } catch (_) {}
    });

    // ---------- API 配置 ----------
    {
        const wsCfg = settings.get('worldsim');
        let profiles = Array.isArray(wsCfg.apiProfiles) ? [...wsCfg.apiProfiles] : [];
        let selectedId = wsCfg.activeSecondaryProfile || '';
        const mainSelect = wrap.querySelector('#nt-api-main-select');
        const subSelect = wrap.querySelector('#nt-api-sub-select');
        const nameEl = wrap.querySelector('#nt-api-name');
        const sourceEl = wrap.querySelector('#nt-api-source');
        const urlEl = wrap.querySelector('#nt-api-url');
        const keyEl = wrap.querySelector('#nt-api-key');
        const modelSelect = wrap.querySelector('#nt-api-model-select');
        const modelEl = wrap.querySelector('#nt-api-model');
        const vertexBox = wrap.querySelector('#nt-api-vertex-box');
        const vertexAuthEl = wrap.querySelector('#nt-api-vertex-auth');
        const vertexProjectEl = wrap.querySelector('#nt-api-vertex-project');
        const vertexRegionEl = wrap.querySelector('#nt-api-vertex-region');
        const vertexCredEl = wrap.querySelector('#nt-api-vertex-cred');
        const vertexStatusEl = wrap.querySelector('#nt-api-vertex-status');
        const statusEl = wrap.querySelector('#nt-api-status');
        const listEl = wrap.querySelector('#nt-api-profile-list');

        const stSources = () => {
            const out = [];
            document.querySelectorAll('#chat_completion_source option').forEach(opt => {
                const value = String(opt.value || '').trim();
                if (!value || out.some(x => x.value === value)) return;
                out.push({ value, label: (opt.textContent || value).trim() || value });
            });
            return out;
        };
        const fillSourceSelect = (selected = '') => {
            sourceEl.innerHTML = stSources().map(x => `<option value="${escapeHtml(x.value)}">${escapeHtml(x.label)}</option>`).join('');
            if (selected) sourceEl.value = selected;
        };
        const normalizeUrl = (raw) => {
            let s = String(raw || '').trim();
            if (!s) return '';
            if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
            const u = new URL(s);
            if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes(u.hostname)) u.protocol = 'https:';
            let path = u.pathname.replace(/\/+$/, '');
            if (!path || path === '/') path = '/v1/chat/completions';
            else if (/\/v\d+$/i.test(path)) path += '/chat/completions';
            else if (!/\/chat\/completions$/i.test(path) && !/\/v\d+\//i.test(path)) path += '/v1/chat/completions';
            u.pathname = path;
            u.search = '';
            return u.toString();
        };
        const stripChat = (url) => String(url || '').replace(/\/chat\/completions$/i, '');
        const secretName = (source) => {
            const map = {
                openai: 'api_key_openai', claude: 'api_key_claude', makersuite: 'api_key_makersuite',
                vertexai: 'api_key_vertexai', deepseek: 'api_key_deepseek', groq: 'api_key_groq',
                mistralai: 'api_key_mistralai', xai: 'api_key_xai', openrouter: 'api_key_openrouter',
                custom: 'api_key_custom', cohere: 'api_key_cohere', ai21: 'api_key_ai21',
                aimlapi: 'api_key_aimlapi', moonshot: 'api_key_moonshot', fireworks: 'api_key_fireworks',
                chutes: 'api_key_chutes', electronhub: 'api_key_electronhub', nanogpt: 'api_key_nanogpt',
            };
            return map[source] || '';
        };
        const setSecret = async (key, value) => {
            if (!key) return;
            const token = await (await fetch('/csrf-token')).json();
            await fetch('/api/secrets/write', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token.token },
                body: JSON.stringify({ key, value }),
            });
        };
        const writeVertexSecret = async (auth, cred) => {
            if (!cred) return;
            await setSecret(auth === 'service_account' ? 'vertexai_service_account_json' : 'api_key_vertexai', cred);
        };
        const syncVertexBox = () => {
            vertexBox.style.display = sourceEl.value === 'vertexai' ? 'flex' : 'none';
        };
        const vertexFields = () => sourceEl.value === 'vertexai' ? {
            vertexAuth: vertexAuthEl.value,
            vertexProject: vertexProjectEl.value.trim(),
            vertexRegion: vertexRegionEl.value.trim(),
        } : {};
        const modelFor = (source) => {
            const map = {
                openai: 'model_openai_select', claude: 'model_claude_select', makersuite: 'model_google_select',
                custom: 'custom_model_textgenerationwebui', openrouter: 'model_openrouter_select',
                deepseek: 'model_deepseek_select', groq: 'model_groq_select',
                mistralai: 'model_mistralai_select', xai: 'model_xai_select', cohere: 'model_cohere_select',
            };
            return String(document.getElementById(map[source] || `model_${source}_select`)?.value || '').trim();
        };
        const profileById = (id) => profiles.find(p => p.id === id);
        const applyMain = async (p) => {
            if (!p) return;
            const ctx = stBridge.getContext();
            if (typeof ctx.executeSlashCommandsWithOptions !== 'function') throw new Error('当前酒馆不支持切换 API');
            const source = p.source || 'openai';
            const stored = p.id ? await getSecret(p.id).catch(() => '') : '';
            if (source === 'vertexai') {
                await ctx.executeSlashCommandsWithOptions('/api vertexai');
                const cred = vertexCredEl.value.trim() || stored;
                if (cred) await writeVertexSecret(p.vertexAuth || vertexAuthEl.value, cred);
                const authEl = document.querySelector('#vertexai_auth_mode');
                if (authEl) {
                    authEl.value = p.vertexAuth || 'express';
                    authEl.dispatchEvent(new Event('change', { bubbles: true }));
                }
                const projectEl = document.querySelector('#vertexai_express_project_id');
                if (projectEl && (p.vertexProject || vertexProjectEl.value.trim())) {
                    projectEl.value = p.vertexProject || vertexProjectEl.value.trim();
                    projectEl.dispatchEvent(new Event('input', { bubbles: true }));
                }
                const regionEl = document.querySelector('#vertexai_region');
                if (regionEl && (p.vertexRegion || vertexRegionEl.value.trim())) {
                    regionEl.value = p.vertexRegion || vertexRegionEl.value.trim();
                    regionEl.dispatchEvent(new Event('input', { bubbles: true }));
                }
            } else if (source === 'custom') {
                await ctx.executeSlashCommandsWithOptions('/api custom');
                const input = document.querySelector('#custom_api_url_text');
                if (input && p.url) {
                    input.value = stripChat(normalizeUrl(p.url));
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                }
                const key = keyEl.value.trim() || stored;
                if (key) await setSecret('api_key_custom', key);
            } else {
                await ctx.executeSlashCommandsWithOptions(`/api ${source}`);
                const key = keyEl.value.trim() || stored;
                if (key) await setSecret(secretName(source), key);
            }
            if (p.model) await ctx.executeSlashCommandsWithOptions(`/model ${JSON.stringify(p.model)}`);
            settings.set('worldsim', { apiMainChoice: `profile:${p.id}` });
            if (window.toastr) toastr.success(`主 API 已同步：${p.name}`);
        };
        const useAsSecondary = async (p) => {
            if (!p) return;
            selectedId = p.id;
            const stored = await getSecret(p.id).catch(() => '');
            if (p.source === 'vertexai') {
                const cred = vertexCredEl.value.trim() || stored;
                if (cred) await writeVertexSecret(p.vertexAuth || vertexAuthEl.value, cred);
            } else if (stored && !p.url) {
                // 有地址的副 API 走转发时用 reverse_proxy + proxy_password 隔离，不需要（也不应该）覆盖酒馆全局 Key；
                // 只有没地址的旧式配置才退回写全局 Key（会替换该接口的主 API Key，属已知取舍）。
                await setSecret(secretName(p.source || 'openai'), stored);
            }
            const relaySource = p.source === 'custom' ? 'openai' : (p.source || 'openai');
            settings.set('worldsim', {
                activeSecondaryProfile: p.id,
                apiSubChoice: `profile:${p.id}`,
                refreshApi: {
                    profileId: p.id,
                    source: relaySource,
                    url: p.url || '',
                    key: '',
                    model: p.model || '',
                    transport: 'relay',
                    manualChoice: 'secondary',
                    vertexAuth: p.vertexAuth || '',
                    vertexProject: p.vertexProject || '',
                    vertexRegion: p.vertexRegion || '',
                    autoFull: Boolean((settings.get('worldsim').refreshApi || {}).autoFull),
                },
            });
            statusEl.textContent = '已设为副 API';
            if (window.toastr) toastr.success(`副 API 已切换：${p.name}`);
            renderAll();
        };
        const renderList = () => {
            listEl.innerHTML = profiles.length ? profiles.map(p => `
                <div class="nt-api-profile-row" data-id="${escapeHtml(p.id)}">
                    <span class="nt-api-profile-name">${escapeHtml(p.name || p.url || p.id)}</span>
                    <span class="nt-api-profile-meta">${escapeHtml(p.source || 'openai')} / ${escapeHtml(p.model || '未填模型')}</span>
                    <span class="nt-api-profile-actions">
                        <button type="button" class="nt-btn-text" data-act="edit">编辑</button>
                        <button type="button" class="nt-btn-text" data-act="main">主 API</button>
                        <button type="button" class="nt-btn-text primary" data-act="secondary">副 API</button>
                    </span>
                </div>`).join('') : '<div class="nt-hint">还没有保存的配置</div>';
            listEl.querySelectorAll('.nt-api-profile-row').forEach(row => {
                const p = profileById(row.dataset.id);
                row.querySelector('[data-act="edit"]').onclick = () => {
                    selectedId = p.id;
                    loadProfile();
                    renderAll();
                };
                row.querySelector('[data-act="main"]').onclick = async () => {
                    try { await applyMain(p); statusEl.textContent = '主 API 已同步'; }
                    catch (e) { statusEl.textContent = `主 API 失败：${e.message || e}`; }
                };
                row.querySelector('[data-act="secondary"]').onclick = () => useAsSecondary(p).catch(e => {
                    statusEl.textContent = '设为副 API 失败：' + (e.message || e);
                });
            });
        };
        const buildTop = () => {
            const opts = profiles.map(p => `<option value="profile:${escapeHtml(p.id)}">${escapeHtml(p.name || p.url || p.id)}</option>`).join('');
            mainSelect.innerHTML = `<option value="">-- 选择配置 --</option>${opts}`;
            subSelect.innerHTML = `<option value="">-- 选择配置 --</option>${opts}`;
            const cfg = settings.get('worldsim');
            if (cfg.apiMainChoice) mainSelect.value = cfg.apiMainChoice;
            if (cfg.apiSubChoice) subSelect.value = cfg.apiSubChoice;
        };
        const loadProfile = () => {
            const p = profileById(selectedId);
            nameEl.value = p ? (p.name || '') : '';
            fillSourceSelect(p ? (p.source || 'openai') : 'openai');
            urlEl.value = p ? (p.url || '') : '';
            keyEl.value = '';
            keyEl.placeholder = p && p.hasSecret ? 'Key 已加密保存在本机（重新输入可替换）' : 'Key（加密保存在本机）';
            modelEl.value = p ? (p.model || '') : '';
            vertexAuthEl.value = p && p.vertexAuth ? p.vertexAuth : 'express';
            vertexProjectEl.value = p && p.vertexProject ? p.vertexProject : '';
            vertexRegionEl.value = p && p.vertexRegion ? p.vertexRegion : 'us-central1';
            vertexCredEl.value = '';
            syncVertexBox();
            modelSelect.innerHTML = '<option value="">-- 抓取模型 --</option>';
            if (p && p.model) {
                const opt = document.createElement('option');
                opt.value = p.model;
                opt.textContent = p.model;
                modelSelect.appendChild(opt);
                modelSelect.value = p.model;
            }
            statusEl.textContent = p ? '已加载配置' : '';
        };
        const saveProfiles = () => {
            settings.set('worldsim', { apiProfiles: profiles });
            buildTop();
            renderList();
        };
        const renderAll = () => {
            buildTop();
            renderList();
            loadProfile();
        };
        const fillModels = (list) => {
            modelSelect.innerHTML = '<option value="">-- 选择模型 --</option>';
            const seen = new Set();
            for (const item of list) {
                const id = typeof item === 'string' ? item : (item && (item.id || item.name));
                if (!id || seen.has(id)) continue;
                seen.add(id);
                const opt = document.createElement('option');
                opt.value = id;
                opt.textContent = id;
                modelSelect.appendChild(opt);
            }
            if (seen.size) modelSelect.value = modelSelect.options[1].value;
            return seen.size;
        };
        const domModels = (source) => {
            const map = {
                openai: 'model_openai_select', claude: 'model_claude_select', makersuite: 'model_google_select',
                custom: 'custom_model_textgenerationwebui', openrouter: 'model_openrouter_select',
                deepseek: 'model_deepseek_select', groq: 'model_groq_select', mistralai: 'model_mistralai_select',
                xai: 'model_xai_select', cohere: 'model_cohere_select', vertexai: 'model_vertexai_select',
            };
            const el = document.getElementById(map[source] || `model_${source}_select`);
            if (!el || el.tagName !== 'SELECT') return [];
            return [...el.options].map(o => String(o.value || '').trim()).filter(Boolean);
        };
        // ---------- 按“这套配置自己的地址和 Key”抓模型，不再用酒馆当前主 API 的模型下拉 ----------
        const chatSourceNow = () => String(document.getElementById('chat_completion_source')?.value || '').trim();
        const mainProfileId = () => {
            const choice = String((settings.get('worldsim') || {}).apiMainChoice || '');
            return choice.startsWith('profile:') ? choice.slice(8) : '';
        };
        const isActiveMainProfile = (p) => Boolean(p && p.id && p.id === mainProfileId() && chatSourceNow() === (p.source || 'openai'));
        const urlObj = (raw) => {
            let s = String(raw || '').trim();
            if (!s) return null;
            if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
            try { return new URL(s); } catch (_) { return null; }
        };
        const openaiBase = (raw) => stripChat(normalizeUrl(raw));
        const claudeModelsUrl = (raw) => {
            const u = urlObj(raw);
            if (!u) return '';
            u.pathname = u.pathname.replace(/\/(v1\/messages|v1\/chat\/completions|chat\/completions|messages)\/?$/i, '')
                .replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
            return `${u.origin}${u.pathname}/v1/models`;
        };
        const geminiBase = (raw) => {
            const u = urlObj(raw);
            if (!u) return '';
            u.pathname = u.pathname.replace(/\/v1beta.*$/i, '').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
            return `${u.origin}${u.pathname}`;
        };
        const geminiModelsUrl = (raw) => {
            const base = geminiBase(raw);
            return base ? `${base}/v1beta/models` : '';
        };
        const officialModels = {
            openai: { url: 'https://api.openai.com/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
            claude: { url: 'https://api.anthropic.com/v1/models', headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }) },
            makersuite: { url: 'https://generativelanguage.googleapis.com/v1beta/models', headers: key => ({ 'x-goog-api-key': key }) },
            deepseek: { url: 'https://api.deepseek.com/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
            groq: { url: 'https://api.groq.com/openai/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
            mistralai: { url: 'https://api.mistral.ai/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
            xai: { url: 'https://api.x.ai/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
            openrouter: { url: 'https://openrouter.ai/api/v1/models', headers: key => ({ Authorization: `Bearer ${key}` }) },
        };
        const parseModels = (data) => {
            const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
            return list.map(x => (typeof x === 'string' ? x : (x?.id || x?.name))).filter(Boolean);
        };
        const fetchModelsDirect = async (modelsUrl, headers) => {
            if (!modelsUrl) return [];
            const res = await fetch(modelsUrl, { headers });
            if (!res.ok) return [];
            return parseModels(await res.json().catch(() => ({})));
        };
        const fetchModelsViaSt = async (body) => {
            const token = await (await fetch('/csrf-token')).json();
            const res = await fetch('/api/backends/chat-completions/status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token.token },
                body: JSON.stringify(body),
            });
            if (!res.ok) return [];
            return parseModels(await res.json().catch(() => ({})));
        };
        const fetchModels = async () => {
            const source = sourceEl.value || 'openai';
            const rawUrl = urlEl.value.trim();
            const saved = profileById(selectedId);
            const activeMain = isActiveMainProfile(saved);
            statusEl.textContent = '抓取模型中…';
            const key = keyEl.value.trim() || (selectedId ? await getSecret(selectedId).catch(() => '') : '');

            // 只有“这套配置就是当前生效的主 API”时，酒馆的模型下拉才是它的模型
            if (activeMain) {
                if (!rawUrl) {
                    const local = domModels(source);
                    if (local.length) {
                        fillModels(local);
                        statusEl.textContent = `读取到当前主 API 模型 ${local.length} 个`;
                        return;
                    }
                }
                // 主 API 且没地址：酒馆 /status 读的是当前全局 Key（就是这套），可以放心查
                try {
                    const list = await fetchModelsViaSt({ chat_completion_source: source });
                    if (list.length) {
                        fillModels(list);
                        statusEl.textContent = `抓到当前主 API 模型 ${list.length} 个`;
                        return;
                    }
                } catch (_) {}
            }

            // 有地址：按这套配置自己的地址 + Key 查（走酒馆转发时用 reverse_proxy/proxy_password 隔离，不碰全局 Key）
            if (rawUrl) {
                try {
                    if (source === 'vertexai') {
                        statusEl.textContent = 'Vertex 不支持自动抓取，请手填模型';
                        return;
                    }
                    if (source === 'claude') {
                        const list = await fetchModelsDirect(claudeModelsUrl(rawUrl), {
                            'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true',
                        });
                        if (list.length) {
                            fillModels(list);
                            statusEl.textContent = `抓到 ${list.length} 个模型`;
                            return;
                        }
                    } else if (source === 'makersuite') {
                        const list = await fetchModelsViaSt({
                            chat_completion_source: 'makersuite',
                            reverse_proxy: geminiBase(rawUrl) || undefined,
                            proxy_password: key || undefined,
                        });
                        if (list.length) {
                            fillModels(list);
                            statusEl.textContent = `抓到 ${list.length} 个模型`;
                            return;
                        }
                        // 酒馆转发失败时按 Gemini 官方格式直连兜底
                        const direct = await fetchModelsDirect(geminiModelsUrl(rawUrl), key ? { 'x-goog-api-key': key } : {});
                        if (direct.length) {
                            fillModels(direct);
                            statusEl.textContent = `抓到 ${direct.length} 个模型`;
                            return;
                        }
                    } else {
                        // OpenAI 兼容 / custom / deepseek / groq / mistral / xai / moonshot / openrouter…：
                        // 统一用 openai 源 + reverse_proxy + proxy_password，酒馆就会用这套配置的地址和 Key
                        const list = await fetchModelsViaSt({
                            chat_completion_source: 'openai',
                            reverse_proxy: openaiBase(rawUrl),
                            proxy_password: key || undefined,
                        });
                        if (list.length) {
                            fillModels(list);
                            statusEl.textContent = `抓到 ${list.length} 个模型`;
                            return;
                        }
                        // 酒馆转发失败再直连 /models 兜底
                        const direct = await fetchModelsDirect(`${openaiBase(rawUrl)}/models`, key ? { Authorization: `Bearer ${key}` } : {});
                        if (direct.length) {
                            fillModels(direct);
                            statusEl.textContent = `抓到 ${direct.length} 个模型`;
                            return;
                        }
                    }
                } catch (_) {}
                statusEl.textContent = key
                    ? '这套配置的模型没抓到：检查地址/Key 或该接口是否支持 /models，也可以手填'
                    : '这套配置还没有 Key，无法单独抓取；请填 Key 或手填模型';
                return;
            }

            // 没地址、也不是当前主 API：不能借酒馆全局 Key 查（会串到主 API），只按官方地址试一次
            if (key && officialModels[source]) {
                try {
                    const list = await fetchModelsDirect(officialModels[source].url, officialModels[source].headers(key));
                    if (list.length) {
                        fillModels(list);
                        statusEl.textContent = `抓到 ${list.length} 个模型`;
                        return;
                    }
                } catch (_) {}
            }
            statusEl.textContent = key
                ? '该配置没有地址，酒馆会读全局 Key，无法单独抓取；请手填模型'
                : '该配置没有地址也没有 Key；请手填模型，或先点“主 API”切到它再抓';
        };

        renderAll();
        // 把旧配置里明文保存的 Key 迁移到酒馆 secrets，成功后才从插件配置里删掉；
        // 迁移失败必须保留明文，否则下一次保存就永久丢 Key。
        (async () => {
            let changed = false;
            for (const p of profiles) {
                if (!p.key) continue;
                try {
                    await saveSecret(p.id, p.key);
                } catch (e) {
                    console.warn('[nekotools] 配置 Key 迁移失败，保留明文待下次重试：', p.id, e);
                    continue;
                }
                // 只迁移到插件本机仓库；不要写酒馆全局 secrets，避免多个配置互相覆盖主 API 的 Key
                p.key = '';
                p.hasSecret = true;
                changed = true;
            }
            if (changed) settings.set('worldsim', { apiProfiles: profiles });
            const rf = settings.get('worldsim').refreshApi || {};
            if (rf.key) {
                const vaultId = rf.profileId || settings.get('worldsim').activeSecondaryProfile || 'legacy-sub';
                try {
                    await saveSecret(vaultId, rf.key);
                } catch (e) {
                    console.warn('[nekotools] 副 API Key 迁移失败，保留明文待下次重试：', e);
                    return;
                }
                // 同上：只进本机仓库，不写酒馆全局 secrets
                settings.set('worldsim', { refreshApi: { ...rf, key: '', profileId: rf.profileId || vaultId } });
            }
        })().catch(() => {});
        setTimeout(() => { fetchModels(); }, 500);
        sourceEl.addEventListener('change', () => { syncVertexBox(); fetchModels(); });
        modelSelect.addEventListener('change', () => { if (modelSelect.value) modelEl.value = ''; });
        wrap.querySelector('#nt-api-vertex-validate').onclick = () => {
            const auth = vertexAuthEl.value;
            const text = vertexCredEl.value.trim();
            if (!text) { vertexStatusEl.textContent = '还没有填凭证'; return; }
            if (auth === 'express') {
                vertexStatusEl.textContent = text.length >= 10 ? 'API Key 格式看起来可以' : 'API Key 太短';
                return;
            }
            try {
                const data = JSON.parse(text);
                const missing = ['type', 'project_id', 'private_key', 'client_email'].filter(k => !data[k]);
                if (data.type !== 'service_account') missing.unshift('type 不是 service_account');
                vertexStatusEl.textContent = missing.length ? `缺少/错误：${missing.join('、')}` : '服务账号 JSON 校验通过';
            } catch (e) {
                vertexStatusEl.textContent = `JSON 解析失败：${e.message || e}`;
            }
        };
        wrap.querySelector('#nt-api-model-fetch').onclick = fetchModels;
        wrap.querySelector('#nt-api-profile-new').onclick = () => {
            selectedId = '';
            loadProfile();
            statusEl.textContent = '填写后保存为新配置';
        };
        const saveProfile = async () => {
            const source = sourceEl.value;
            const id = selectedId || `api_${Date.now()}`;
            // 只写插件本机加密仓库；酒馆全局 secrets 只在用户点“主 API/副 API”时同步，避免存第二套把主 API Key 覆盖掉
            if (source === 'vertexai') {
                const cred = vertexCredEl.value.trim();
                if (cred) await saveSecret(id, cred);
            } else if (keyEl.value.trim()) {
                await saveSecret(id, keyEl.value.trim());
            }
            const item = {
                id,
                name: nameEl.value.trim() || urlEl.value.trim() || source,
                source,
                url: urlEl.value.trim(),
                key: '',
                hasSecret: Boolean(profileById(id)?.hasSecret || keyEl.value.trim() || vertexCredEl.value.trim()),
                model: modelEl.value.trim() || modelSelect.value,
                ...vertexFields(),
            };
            const index = profiles.findIndex(p => p.id === item.id);
            if (index >= 0) profiles[index] = item;
            else profiles.push(item);
            selectedId = item.id;
            saveProfiles();
            loadProfile();
            statusEl.textContent = '已保存（Key 只存本机；点“主 API/副 API”时才同步到酒馆）';
        };
        wrap.querySelector('#nt-api-profile-save').onclick = () => {
            saveProfile().catch(e => {
                statusEl.textContent = '保存失败：' + (e.message || e);
            });
        };
        wrap.querySelector('#nt-api-profile-del').onclick = async () => {
            if (!selectedId) return;
            await deleteSecret(selectedId).catch(() => {});
            profiles = profiles.filter(p => p.id !== selectedId);
            if (settings.get('worldsim').activeSecondaryProfile === selectedId) {
                settings.set('worldsim', { activeSecondaryProfile: '', apiSubChoice: '', refreshApi: {} });
            }
            if (settings.get('worldsim').apiMainChoice === `profile:${selectedId}`) {
                settings.set('worldsim', { apiMainChoice: '' });
            }
            selectedId = '';
            saveProfiles();
            loadProfile();
            statusEl.textContent = '已删除';
        };
        wrap.querySelector('#nt-api-profile-use').onclick = () => useAsSecondary(profileById(selectedId)).catch(e => {
            statusEl.textContent = '设为副 API 失败：' + (e.message || e);
        });
        mainSelect.addEventListener('change', async () => {
            const value = mainSelect.value;
            settings.set('worldsim', { apiMainChoice: value });
            if (!value.startsWith('profile:')) return;
            try { await applyMain(profileById(value.slice(8))); statusEl.textContent = '主 API 已同步'; }
            catch (e) { statusEl.textContent = `主 API 失败：${e.message || e}`; }
        });
        subSelect.addEventListener('change', () => {
            const value = subSelect.value;
            settings.set('worldsim', { apiSubChoice: value });
            if (value.startsWith('profile:')) {
                const p = profileById(value.slice(8));
                if (p) useAsSecondary(p).catch(e => {
                    statusEl.textContent = '设为副 API 失败：' + (e.message || e);
                });
            }
        });
    }

    wrap.querySelector('#nt-prompt-preview').onclick = () => {
        const custom = {};
        wrap.querySelectorAll('.nt-prompt-textarea[data-prompt-key]').forEach(ta => {
            const key = ta.dataset.promptKey;
            custom[key] = ta.value === (ta.dataset.default || '') ? '' : ta.value;
        });
        const modes = {};
        wrap.querySelectorAll('select[data-prompt-mode]').forEach(sel => {
            modes[sel.dataset.promptMode] = sel.value;
        });
        const flagMap = {
            enableStatus: '#nt-ws-status',
            enablePreview: '#nt-ws-preview',
            enableChars: '#nt-ws-chars',
            enableItems: '#nt-ws-items',
            enablePlot: '#nt-ws-plot',
            enableWorld: '#nt-ws-world',
            enableMap: '#nt-ws-map',
            enableQuests: '#nt-ws-quests',
            enableCognition: '#nt-ws-cognition',
            enableStateCheck: '#nt-ws-statecheck',
            enableReputation: '#nt-ws-reputation',
            enablePlayerPanel: '#nt-ws-playerpanel',
            enableEconomy: '#nt-ws-economy',
            enableFaction: '#nt-ws-faction',
            enableCulture: '#nt-ws-culture',
            enableForeshadow: '#nt-ws-foreshadow',
            enableSummary: '#nt-ws-summary',
            enableBigSummary: '#nt-ws-bigsummary',
            enableTicks: '#nt-ws-tick-enable',
        };
        const flags = {};
        for (const [key, id] of Object.entries(flagMap)) {
            const el = wrap.querySelector(id);
            if (el) flags[key] = el.checked;
        }
        const out = wrap.querySelector('#nt-prompt-preview-out');
        let list;
        try {
            list = getSystemPromptPreview(custom, modes, flags);
        } catch (e) {
            out.style.display = 'block';
            out.textContent = '预览失败：' + (e && e.message ? e.message : e);
            return;
        }
        const text = list.map(item => typeof item === 'string' ? item : String(item && item.content || '')).join('\n\n──────\n\n');
        out.style.display = 'block';
        out.textContent = text || '（所有提示词都被关闭，当前不会发送任何 system 提示词）';
        const chars = text.length;
        const offCount = Object.values(flags).filter(v => !v).length;
        wrap.querySelector('#nt-prompt-count').textContent = `约 ${chars} 字符 / ${Math.ceil(chars / 2)} token（粗估） · ${list.length} 段${offCount ? ` · 已关闭 ${offCount} 项` : ''}`;
    };

    wrap.querySelectorAll('select[data-prompt-mode]').forEach(sel => {
        sel.addEventListener('change', () => {
            if (!s.promptModes) s.promptModes = {};
            s.promptModes[sel.dataset.promptMode] = sel.value;
            mod.saveSettings();
            // 模式切换后刷新输入框：替换模式显示自定义内容（没有就留空），其它模式回落到默认契约
            const key = sel.dataset.promptMode;
            const ta = wrap.querySelector(`.nt-prompt-textarea[data-prompt-key="${key}"]`);
            if (ta) {
                const customText = (s.customPrompts && s.customPrompts[key]) || '';
                ta.value = sel.value === 'replace' ? customText : (customText || ta.dataset.default || '');
            }
            const out = wrap.querySelector('#nt-prompt-preview-out');
            if (out && out.style.display === 'block') {
                wrap.querySelector('#nt-prompt-preview')?.click();
            }
        });
    });

    wrap.querySelectorAll('.nt-prompt-textarea[data-prompt-key]').forEach(ta => {
        let timer = 0;
        const sync = () => {
            const key = ta.dataset.promptKey;
            if (!key) return;
            if (!s.customPrompts) s.customPrompts = {};
            s.customPrompts[key] = ta.value === (ta.dataset.default || '') ? '' : ta.value;
            clearTimeout(timer);
            timer = setTimeout(() => {
                mod.saveSettings();
                const out = wrap.querySelector('#nt-prompt-preview-out');
                if (out && out.style.display === 'block') wrap.querySelector('#nt-prompt-preview')?.click();
            }, 350);
        };
        ta.addEventListener('input', sync);
        ta.addEventListener('change', sync);
    });

    wrap.querySelector('#nt-prompt-clear-custom').onclick = async () => {
        if (!(await ntConfirm('清空所有自定义提示词，恢复使用默认？', { ok: '清空', danger: true }))) return;
        wrap.querySelectorAll('.nt-prompt-textarea[data-prompt-key]').forEach(ta => {
            const key = ta.dataset.promptKey;
            ta.value = ta.dataset.default || '';
            if (s.customPrompts) s.customPrompts[key] = '';
            if (s.promptModes) s.promptModes[key] = 'append';
            const sel = wrap.querySelector(`select[data-prompt-mode="${key}"]`);
            if (sel) sel.value = 'append';
        });
        mod.saveSettings();
        wrap.querySelector('#nt-prompt-preview')?.click();
    };

    const toggleMap = {
        '#nt-ws-status': 'enableStatus',
        '#nt-ws-preview': 'enablePreview',
        '#nt-ws-chars': 'enableChars',
        '#nt-ws-items': 'enableItems',
        '#nt-ws-plot': 'enablePlot',
        '#nt-ws-world': 'enableWorld',
        '#nt-ws-map': 'enableMap',
        '#nt-ws-quests': 'enableQuests',
        '#nt-ws-cognition': 'enableCognition',
        '#nt-ws-statecheck': 'enableStateCheck',
        '#nt-ws-reputation': 'enableReputation',
        '#nt-ws-playerpanel': 'enablePlayerPanel',
        '#nt-ws-economy': 'enableEconomy',
        '#nt-ws-faction': 'enableFaction',
        '#nt-ws-culture': 'enableCulture',
        '#nt-ws-foreshadow': 'enableForeshadow',
        '#nt-ws-summary': 'enableSummary',
        '#nt-ws-bigsummary': 'enableBigSummary',
    };
    for (const [id, key] of Object.entries(toggleMap)) {
        const el = wrap.querySelector(id);
        if (!el) continue;
        el.addEventListener('change', () => {
            s[key] = el.checked;
            mod.saveSettings();
            // 索引顶部事实依赖这三个开关：改了立刻重建，避免关掉后旧事实还留着
            if (key === 'enableStateCheck' || key === 'enableReputation' || key === 'enablePlayerPanel') {
                refreshIndexHeader().catch(() => {});
            }
            const out = wrap.querySelector('#nt-prompt-preview-out');
            if (out && out.style.display === 'block') wrap.querySelector('#nt-prompt-preview')?.click();
        });
    }

    // 数字输入：非法/留空回落到默认值；保存前再按 min 兜底，避免写进 0
    const numOr = (el, def) => {
        const v = parseInt(el.value, 10);
        return Number.isFinite(v) ? v : def;
    };

    // 2026-12-31 22:27 用 class 记住开关状态，替掉 CSS 的 :has selector（切页签时它会反复重算整棵树）
    const syncGridOn = (cb) => {
        const item = cb.closest?.('.nt-grid-item');
        if (item) item.classList.toggle('is-on', Boolean(cb.checked));
    };
    wrap.querySelectorAll('.nt-grid-item input[type="checkbox"]').forEach(cb => {
        syncGridOn(cb);
        cb.addEventListener('change', () => syncGridOn(cb));
    });

    wrap.querySelector('#nt-ws-save').onclick = () => {
        wrap.querySelectorAll('.nt-mod-cb').forEach(cb => {
            const id = cb.dataset.modId;
            const m = registry.get(id);
            if (m) {
                m.enabled = cb.checked;
                settings.set(id, { enabled: m.enabled });
                // 模块内部 settings 是 loadSettings() 时读出的副本，不同步的话
                // mod.saveSettings() 会用旧的 enabled 把总开关覆盖回去
                if (m.settings && typeof m.settings === 'object') m.settings.enabled = m.enabled;
            }
        });

        s.enableStatus = wrap.querySelector('#nt-ws-status').checked;
        s.enablePreview = wrap.querySelector('#nt-ws-preview').checked;
        s.enableChars = wrap.querySelector('#nt-ws-chars').checked;
        s.enableItems = wrap.querySelector('#nt-ws-items').checked;
        s.enablePlot = wrap.querySelector('#nt-ws-plot').checked;
        s.enableWorld = wrap.querySelector('#nt-ws-world').checked;
        s.enableMap = wrap.querySelector('#nt-ws-map').checked;
        s.enableQuests = wrap.querySelector('#nt-ws-quests').checked;
        s.enableCognition = wrap.querySelector('#nt-ws-cognition').checked;
        s.enableStateCheck = wrap.querySelector('#nt-ws-statecheck').checked;
        s.enableReputation = wrap.querySelector('#nt-ws-reputation').checked;
        s.enablePlayerPanel = wrap.querySelector('#nt-ws-playerpanel').checked;
        s.enableEconomy = wrap.querySelector('#nt-ws-economy').checked;
        s.enableFaction = wrap.querySelector('#nt-ws-faction').checked;
        s.enableCulture = wrap.querySelector('#nt-ws-culture').checked;
        s.enableForeshadow = wrap.querySelector('#nt-ws-foreshadow').checked;
        s.enableSummary = wrap.querySelector('#nt-ws-summary').checked;
        s.enableBigSummary = wrap.querySelector('#nt-ws-bigsummary').checked;
        s.hideKeepCount = Math.max(0, numOr(wrap.querySelector('#nt-ws-keep'), 0));
        s.visualHideKeep = Math.max(0, numOr(wrap.querySelector('#nt-ws-visual-keep'), 0));
        s.bigSummaryLimit = Math.max(10, numOr(wrap.querySelector('#nt-ws-biglimit'), 100));
        s.recordUserCharacter = wrap.querySelector('#nt-ws-record-user').checked;
        s.enableTicks = wrap.querySelector('#nt-ws-tick-enable').checked;
        s.enableQuickMenu = wrap.querySelector('#nt-ws-quickmenu').checked;
        s.charTickEvery = Math.max(1, numOr(wrap.querySelector('#nt-ws-char-tick'), 2));
        s.worldTickEvery = Math.max(0, numOr(wrap.querySelector('#nt-ws-world-tick'), 3));
        s.tickMaxChars = Math.max(1, numOr(wrap.querySelector('#nt-ws-tick-max'), 2));
        s.staleAfter = Math.max(5, numOr(wrap.querySelector('#nt-ws-stale-after'), 5));
        s.enableAntiLazy = wrap.querySelector('#nt-ws-antilazy').checked;

        wrap.querySelectorAll('.nt-prompt-textarea[data-prompt-key]').forEach(ta => {
            const key = ta.dataset.promptKey;
            if (key) s.customPrompts[key] = ta.value === (ta.dataset.default || '') ? '' : ta.value;
        });
        wrap.querySelectorAll('select[data-prompt-mode]').forEach(sel => {
            if (!s.promptModes) s.promptModes = {};
            s.promptModes[sel.dataset.promptMode] = sel.value;
        });

        mod.saveSettings();
        // 三个世界规则开关可能改了：重建索引顶部事实（关掉后旧事实要清掉）
        refreshIndexHeader().catch(() => {});
        try {
            window.dispatchEvent(new CustomEvent('nekotool:quickmenu-toggle', { detail: { enabled: s.enableQuickMenu } }));
        } catch (_) {}
        syncTextManagerInputs();
        // 词库可能变了：先还原旧的隐藏，再按新规则重新套一遍
        restoreSlopVisual();
        applySlopVisualAll();
        try { stBridge.applyVisualKeep(); } catch (_) {}
        if (window.toastr) toastr.success('数据已同步');
    };


    const diagBtn = wrap.querySelector('#nt-diag-preview');
    if (diagBtn) {
        diagBtn.onclick = async () => {
            const out = wrap.querySelector('#nt-diag-out');
            const ws = registry.get('worldsim');
            if (!ws || typeof ws.getInjectionPreview !== 'function') {
                out.textContent = 'worldsim 未注册';
                return;
            }
            out.textContent = '生成中…';
            try {
                out.textContent = (await ws.getInjectionPreview()) || '(空)';
            } catch (e) {
                out.textContent = '生成失败：' + (e && e.message ? e.message : e);
            }
        };
    }

    wrap.querySelector('#nt-ws-reset').onclick = async () => {
        if (!(await ntConfirm('确定清除本会话的剧情推演记录吗？世界书里的「剧情推演」条目会被删除。', { ok: '清除', danger: true }))) return;
        const name = stBridge.trackerBookName();
        if (name) await stBridge.removeEntryByComment(name, '剧情推演');
        localStorage.removeItem('nt_preview_cache');
        if (window.toastr) toastr.info('剧情推演记录已清除');
    };

    wrap.querySelector('#nt-ws-export').onclick = () => {
        wrap.querySelector('#nt-ws-save').click();
        const extra = {};
        const payload = settings.exportAll(extra);
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `nekotool_backup_${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        if (window.toastr) toastr.success('已导出');
    };

    wrap.querySelector('#nt-ws-import').onclick = () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                if (file.size > 5 * 1024 * 1024) throw new Error('file too large');
                const text = await file.text();
                const obj = JSON.parse(text);
                const state = settings.importAll(obj);

                for (const m of registry.list()) {
                    if (typeof m.loadSettings === 'function') m.loadSettings();
                }
                if (window.toastr) toastr.success('已导入');
                wrap.remove();
                mountPanel();
            } catch (err) {
                if (window.toastr) toastr.error('导入失败');
            }
        };
        input.click();
    };

    mountOnboarding();
}