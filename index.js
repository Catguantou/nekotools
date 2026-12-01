import { installFetchHook } from './core/hooks.js';
import { settings } from './core/settings.js';
import { registry } from './core/registry.js';
import { mountPanel } from './core/panel.js';
import { mountQuickMenu } from './core/quickmenu.js';

import './modules/rewriter.js';
import './modules/worldsim.js';
import './modules/worldstate.js';
import './modules/playerstate.js';
import './modules/textmanager.js';
import './core/pipegard.js';
// 2026-12-01 23:58 用户报「正文用竖线代替分段的问题还是没修好」。
// 上一版这行被我注释掉了（11-30 20:05 用户那句「你再犟」），我把那阵火气当成了对这层功能的否决，
// 结果护栏整晚没跑，坏消息一条都没修。现在恢复，同时修掉它会连思考块一起重排的毛病。

let booted = false;

function boot() {
    // 三个入口（DOMContentLoaded / jQuery ready / 兜底）会重复触发，
    // 不挡一下就会把模块 init 跑两遍、监听器注册两份。
    if (booted) return;
    booted = true;

    console.log('[nekotools] 正在启动... build 2026-11-30B / v2.0.59');
    settings.load();

    for (const mod of registry.list()) {
        const s = settings.get(mod.id);
        if (typeof s.enabled === 'boolean') mod.enabled = s.enabled;
        if (typeof mod.init === 'function') {
            try { mod.init(); } catch (e) { console.error(`[nekotools:init:${mod.id}]`, e); }
        }
    }

    installFetchHook(true);

    // 延迟挂载面板，确保酒馆 DOM 完全加载
    setTimeout(() => {
        console.log('[nekotools] 挂载面板...');
        mountPanel();
    }, 1500);

    // 输入栏快捷入口（和面板独立，失败了不影响面板）
    setTimeout(() => {
        try { mountQuickMenu(); } catch (e) { console.error('[nekotools:quickmenu]', e); }
    }, 1200);
}

// 多重触发机制，确保面板一定能加载
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
} else {
    boot();
}

// 酒馆特定的加载事件
$(document).ready(() => {
    setTimeout(boot, 500);
});

// 兜底：5秒后强制尝试挂载
setTimeout(() => {
    if (!document.getElementById('nt-ws-panel')) {
        console.warn('[nekotools] 面板未找到，强制重新挂载');
        mountPanel();
    }
}, 5000);
