const readline = require('node:readline');
const [, , command, input] = process.argv;
const code = input.toUpperCase();
const lines = readline.createInterface({ input: process.stdin });
const events = [];

function summary(samples) {
    const fields = ['pingMs', 'captureFps', 'encodeFps', 'sendFps', 'receiveFps', 'decodeFps', 'playFps',
        'upKbps', 'downKbps', 'availableKbps', 'lossPct', 'remoteLossPct', 'jitterMs',
        'bufferMs', 'queueMs', 'encodeMs', 'decodeMs', 'frameGapMs', 'lastFrameAgeMs'];
    const ranges = {};
    for (const field of fields) {
        const values = samples.map(s => s[field]).filter(Number.isFinite).sort((a, b) => a - b);
        if (!values.length) continue;
        ranges[field] = { min: values[0], median: values[Math.floor(values.length / 2)],
            p95: values[Math.ceil(.95 * values.length) - 1], max: values.at(-1) };
    }
    const totals = {};
    for (const key of ['freezeCount', 'freezeMs', 'dropCount', 'retransmits', 'nackCount', 'pliCount']) {
        const values = samples.map(s => s[key]).filter(Number.isFinite);
        if (values.length) totals[key] = values.reduce((a, b) => a + b, 0);
    }
    return { samples: samples.length, ranges, totals };
}

lines.on('line', line => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (code && row.code !== code) return;
    if (code) events.push(row);
    else if (row.event !== 'sample') console.log(line);
});
lines.on('close', () => {
    if (!code) return;
    if (!events.length) {
        console.error('未找到诊断编号，请检查编号和保留时间。');
        process.exitCode = 1;
        return;
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    if (command === 'logs') return events.forEach(row => console.log(JSON.stringify(row)));
    const marks = events.filter(r => r.event === 'mark').map(r => r.at);
    const samples = events.filter(r => r.event === 'sample');
    const pairs = [...new Set(samples.map(r => r.pair))];
    console.log(JSON.stringify({ code, start: events[0].at, last: events.at(-1).at, marks,
        connections: pairs.map(pair => {
            const rows = samples.filter(r => r.pair === pair);
            const visible = rows.filter(r => r.visible && r.state === 'connected');
            return { pair, all: rows.length, foreground: summary(visible),
                hidden: rows.filter(r => !r.visible).length,
                reconnecting: rows.filter(r => r.state !== 'connected').length,
                nearMarks: rows.filter(r => marks.some(at => Math.abs(Date.parse(at) - Date.parse(r.at)) <= 3000)) };
        }) }, null, 2));
});
