export class StreamGate {
    constructor(tags = [], options = {}) {
        this.buf = '';
        this.tags = tags;
        this.hold = null;
        this.holdLen = 0;
        this.captured = {};
        this.maxTagLen = tags.reduce((m, t) => Math.max(m, t.length), 0) + 2;
        this.customStatus = options.customStatus !== false;
        this.maxHoldLimit = options.maxHoldLimit || 35000;
        // 超长未闭合时默认丢弃标签内容（只在日志里留痕）。
        // 以前是把 <tag> 连同正文原样吐回正文，表现就是标签漏出来。
        this.releaseOnOverflow = options.releaseOnOverflow === true;
        this.skipUntil = null;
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
            if (this.hold) {
                const closer = '</' + this.hold + '>';
                const idx = this.buf.indexOf(closer);
                if (idx === -1) {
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
                this.captured[this.hold] = (this.captured[this.hold] || '') + this.buf.slice(0, idx);
                this.buf = this.buf.slice(idx + closer.length);

                if (this.hold === 'ws_status' && this.customStatus) {
                    out += this.renderStatus(this.captured[this.hold]);
                }

                this.hold = null;
                this.holdLen = 0;
                continue;
            }

            let best = -1, tag = null;
            for (const t of this.tags) {
                const i = this.buf.indexOf('<' + t + '>');
                if (i !== -1 && (best === -1 || i < best)) { best = i; tag = t; }
            }
            const cot = /<(COT|cot|THINK|thinking|thought|isolation)>/.exec(this.buf);
            if (cot && (best === -1 || cot.index < best)) {
                out += this.buf.slice(0, cot.index + cot[0].length);
                this.buf = this.buf.slice(cot.index + cot[0].length);
                this.skipUntil = '</' + cot[1] + '>';
                continue;
            }
            if (best === -1) {
                if (!this.tags.length) {
                    out += this.buf;
                    this.buf = '';
                    return out;
                }
                const keep = Math.min(this.buf.length, this.maxTagLen + 1);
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