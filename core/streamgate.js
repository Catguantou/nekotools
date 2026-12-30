export class StreamGate {
    constructor(tags = [], options = {}) {
        this.buf = '';
        this.tags = tags;
        this.hold = null;
        this.holdLen = 0;
        this.captured = {};
        this.maxTagLen = tags.reduce((m, t) => Math.max(m, t.length), 0) + 2;
        // 模型偶尔会把标签写成 ws_Update 这种大小写混用，标签匹配一律不分大小写；
        // 捕获时仍用登记的小写标签名做键，后面的模块不用改。
        this.tagMatchers = tags.map(tag => ({ tag, re: new RegExp('<' + tag + '>', 'i') }));
        this.closeMatchers = new Map(tags.map(tag => [tag, new RegExp('</' + tag + '>', 'i')]));
        this.customStatus = options.customStatus !== false;
        this.maxHoldLimit = options.maxHoldLimit || 35000;
        // 超长未闭合时默认丢弃标签内容（只在日志里留痕）。
        // 以前是把 <tag> 连同正文原样吐回正文，表现就是标签漏出来。
        this.releaseOnOverflow = options.releaseOnOverflow === true;
        this.skipUntil = null;
        // 兜底：模型偶尔把 <ws_summary> 写成 [[NT_SUMMARY]] 这种方括号形态，
        // 不是登记过的尖括号标签就漏进正文、世界书也收不到。
        // 这里把它当同名的 ws 标签抓，抓到行尾（一行）为止。
        this.bracketHold = null;
        this.bracketSkipNewline = false;
    }

    feed(chunk) {
        this.buf += chunk;
        let out = '';
        while (true) {
            if (this.skipUntil) {
                const closer = this.skipUntil;
                const idx = this.buf.indexOf(closer);
                if (idx === -1) {
                    const keep = Math.min(this.buf.length, closer.length - 1);
                    out += this.buf.slice(0, this.buf.length - keep);
                    this.buf = this.buf.slice(this.buf.length - keep);
                    return out;
                }
                out += this.buf.slice(0, idx + closer.length);
                this.buf = this.buf.slice(idx + closer.length);
                this.skipUntil = null;
                continue;
            }
            if (this.bracketHold) {
                // 标签后面紧跟的换行（内容写在下一行时）不算内容，先跳过。
                // 要跨块处理：一块一块喂进来时，换行可能落在下一块的开头。
                if (this.bracketSkipNewline) {
                    if (!this.buf) return out;
                    if (this.buf[0] === '\r') {
                        if (this.buf.length < 2) return out;
                        this.buf = this.buf[1] === '\n' ? this.buf.slice(2) : this.buf.slice(1);
                    } else if (this.buf[0] === '\n') {
                        this.buf = this.buf.slice(1);
                    }
                    this.bracketSkipNewline = false;
                    if (!this.buf) return out;
                }
                const nl = this.buf.indexOf('\n');
                if (nl === -1) {
                    // 这一行还没完，先收进捕获，下一块接着攒。
                    // 末尾单个 \r 留到下一块，免得把 CRLF 的 \r 吃进总结里。
                    let tail = '';
                    let take = this.buf;
                    if (take.endsWith('\r')) { tail = '\r'; take = take.slice(0, -1); }
                    this.captured[this.bracketHold] = (this.captured[this.bracketHold] || '') + take;
                    this.buf = tail;
                    return out;
                }
                // 方括号没有闭合标签，吃到本行末尾为止；后面的正文原样放行。
                this.captured[this.bracketHold] = (this.captured[this.bracketHold] || '') + this.buf.slice(0, nl).replace(/\r$/, '');
                this.buf = this.buf.slice(nl + 1);
                this.bracketHold = null;
                continue;
            }
            if (this.hold) {
                const closer = '</' + this.hold + '>';
                const closeRe = this.closeMatchers.get(this.hold) || new RegExp('</' + this.hold + '>', 'i');
                const closed = closeRe.exec(this.buf);
                if (!closed) {
                    const keep = Math.min(this.buf.length, closer.length - 1);
                    const take = this.buf.slice(0, this.buf.length - keep);
                    this.captured[this.hold] = (this.captured[this.hold] || '') + take;
                    this.holdLen += take.length;
                    this.buf = this.buf.slice(this.buf.length - keep);

                    if (this.holdLen > this.maxHoldLimit) {
                        if (this.releaseOnOverflow) {
                            console.warn('[nekotools] 标签未闭合且超长，按设置安全释放:', this.hold);
                            out += `<${this.hold}>` + this.captured[this.hold] + this.buf;
                        } else {
                            console.warn('[nekotools] 标签未闭合且超长，丢弃以防止标签漏出:', this.hold);
                        }
                        delete this.captured[this.hold];
                        this.buf = '';
                        this.hold = null;
                        this.holdLen = 0;
                        continue;
                    }
                    return out;
                }
                this.captured[this.hold] = (this.captured[this.hold] || '') + this.buf.slice(0, closed.index);
                this.buf = this.buf.slice(closed.index + closed[0].length);

                if (this.hold === 'ws_status' && this.customStatus) {
                    out += this.renderStatus(this.captured[this.hold]);
                }

                this.hold = null;
                this.holdLen = 0;
                continue;
            }

            let best = -1, tag = null;
            for (const m of this.tagMatchers) {
                const found = m.re.exec(this.buf);
                if (found && (best === -1 || found.index < best)) { best = found.index; tag = m.tag; }
            }
            const cot = /<(COT|cot|THINK|thinking|thought)>/.exec(this.buf);
            // 兜底：方括号形态的总结/更新/预览标签。[[NT_STATUS]] 不碰，它本来就是显示用的标记。
            const bm = /\[\[\s*NT_(SUMMARY|BIG_SUMMARY|UPDATE|PREVIEW)\s*\]\]/i.exec(this.buf);
            let kind = best === -1 ? null : 'tag';
            let pos = best;
            if (cot && (pos === -1 || cot.index < pos)) { kind = 'cot'; pos = cot.index; }
            if (bm && (pos === -1 || bm.index < pos)) { kind = 'bracket'; pos = bm.index; }

            if (kind === 'cot') {
                out += this.buf.slice(0, cot.index + cot[0].length);
                this.buf = this.buf.slice(cot.index + cot[0].length);
                this.skipUntil = '</' + cot[1] + '>';
                continue;
            }
            if (kind === 'bracket') {
                out += this.buf.slice(0, bm.index);
                this.buf = this.buf.slice(bm.index + bm[0].length);
                // 模型偶尔把内容写在下一行：紧跟的换行交给 bracketHold 分支跳过
                this.bracketHold = 'ws_' + bm[1].toLowerCase();
                this.bracketSkipNewline = true;
                continue;
            }
            if (kind === null) {
                if (!this.tags.length) {
                    out += this.buf;
                    this.buf = '';
                    return out;
                }
                // 也要给方括号标签留够尾巴，别让它被切在块边界上漏出去
                const keep = Math.min(this.buf.length, Math.max(this.maxTagLen + 1, 24));
                out += this.buf.slice(0, this.buf.length - keep);
                this.buf = this.buf.slice(this.buf.length - keep);
                return out;
            }
            out += this.buf.slice(0, best);
            this.buf = this.buf.slice(best + tag.length + 2);
            this.hold = tag;
            this.holdLen = 0;
        }
    }

    flush() {
        if (this.skipUntil) {
            this.skipUntil = null;
            const rest = this.buf;
            this.buf = '';
            return rest;
        }
        if (this.bracketHold) {
            this.captured[this.bracketHold] = (this.captured[this.bracketHold] || '') + this.buf;
            this.buf = '';
            this.bracketHold = null;
            return '';
        }
        if (this.hold) {
            this.captured[this.hold] = (this.captured[this.hold] || '') + this.buf;
            let out = '';
            if (this.hold === 'ws_status' && this.customStatus) {
                out = this.renderStatus(this.captured[this.hold]);
            }
            this.buf = '';
            this.hold = null;
            this.holdLen = 0;
            return out;
        }
        const rest = this.buf;
        this.buf = '';
        return rest;
    }

    renderStatus(text) {
        const parts = text.split(/[|｜\n]/).map(s => s.trim()).filter(Boolean);
        if (!parts.length) return '';
        // 只输出纯文本标记，由前端脚本升级成样式条。
        // 直接把 HTML 塞进正文会被酒馆的清洗流程剥掉 class/style，
        // 表现就是"没美化、标签还漏出来"。
        return `\n\n[[NT_STATUS]]${parts.join(' | ')}\n\n`;
    }
}