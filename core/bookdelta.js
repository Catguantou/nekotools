// 2026-12-31 21:07：版本表不该每层都把被改条目的旧正文整段抄一遍。
// 这里做行级增量：a → b 的编辑脚本，回滚时拿 b（该层之后的正文）反推回 a。
// 语义：'=' 两边共有的行（只记行数）；'-' 只在 a 里的行；'+' 只在 b 里的行。

export function lineOps(a, b) {
    const A = String(a ?? '').split('\n');
    const B = String(b ?? '').split('\n');
    const n = A.length, m = B.length;
    if (n * m > 4000000) return null;
    const dp = [];
    for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = A[i] === B[j]
                ? dp[i + 1][j + 1] + 1
                : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const ops = [];
    const push = (k, line) => {
        const last = ops[ops.length - 1];
        if (last && last[0] === k) {
            if (k === '=') last[1]++;
            else last[1].push(line);
        } else {
            ops.push(k === '=' ? ['=', 1] : [k, [line]]);
        }
    };
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && A[i] === B[j]) { push('=', A[i]); i++; j++; }
        else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) { push('-', A[i]); i++; }
        else { push('+', B[j]); j++; }
    }
    return ops;
}

export function undoLineOps(content, ops) {
    const cur = String(content ?? '').split('\n');
    const out = [];
    let p = 0;
    for (const op of Array.isArray(ops) ? ops : []) {
        const k = op[0], v = op[1];
        if (k === '=') {
            for (let t = 0; t < v; t++) out.push(cur[p++]);
        } else if (k === '+') {
            p += v.length; // b 独有的行，回滚时丢掉
        } else if (k === '-') {
            for (const line of v) out.push(line); // a 独有的行，回滚时补回
        }
    }
    while (p < cur.length) out.push(cur[p++]);
    return out.join('\n');
}
