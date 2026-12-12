const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { io } = require('socket.io-client');
const { createServer } = require('../server');

async function setup(t) {
    const service = createServer();
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    t.after(() => service.io.close());
    return async () => {
        const client = io(`http://127.0.0.1:${service.server.address().port}`, { reconnection: false });
        t.after(() => client.disconnect());
        await once(client, 'connect');
        return client;
    };
}

const join = (client, name, sharing = false) => client.timeout(2000).emitWithAck('join-room', { name, sharing });

test('join validation, peer state, room isolation and cleanup', { timeout: 5000 }, async t => {
    const open = await setup(t);
    const [a,b,c] = await Promise.all([open(),open(),open()]);
    assert.ok((await join(a, '  ')).error);
    assert.ok((await join(a, 'room', true)).ok);
    assert.ok((await join(a, 'second')).error);
    // A room named after a real socket must not receive that socket's messages.
    assert.ok((await join(c, a.id)).ok);
    const info = Promise.all([once(a, 'peer'), once(b, 'peer')]);
    await join(b, 'room');
    const [[ab],[ba]] = await info;
    assert.equal(ba.sharing, true);
    assert.equal(ab.id, b.id);
    assert.equal(ba.id, a.id);
    assert.notEqual(ab.offerer, ba.offerer);
    assert.equal(ab.generation, ba.generation);
    const status = once(b, 'user-status-updated');
    a.emit('update-status', false);
    assert.deepEqual(await status, [{ id: a.id, sharing: false }]);
    const messages = [];
    a.on('signal', msg => messages.push(msg));
    c.on('signal', () => assert.fail('cross-room signal'));
    const envelope = { to: a.id, generation: ba.generation, signal: { candidate: 'test' } };
    c.emit('signal', envelope);
    b.emit('signal', { ...envelope, generation: 'expired' });
    const received = once(a, 'signal');
    b.emit('signal', envelope);
    await received;
    const gone = once(a, 'user-disconnected');
    b.disconnect();
    assert.deepEqual(await gone, [ab.id]);
    assert.deepEqual(messages, [{ generation: ba.generation, from: ab.id, signal: envelope.signal }]);
});

test('concurrent reconnects create only one new generation and exhaust the retry budget', { timeout: 5000 }, async t => {
    const open = await setup(t);
    const a = await open(), b = await open();
    await join(a, 'retry');
    const events = [];
    a.on('peer', info => events.push(info.attempt));
    const first = once(a, 'peer');
    await join(b, 'retry');
    let [info] = await first;
    for (const attempt of [1,2]) {
        const next = once(a, 'peer');
        a.emit('retry-peer', { to: b.id, generation: info.generation });
        b.emit('retry-peer', { to: a.id, generation: info.generation });
        const [newInfo] = await next;
        assert.notEqual(newInfo.generation, info.generation);
        assert.equal(newInfo.attempt, attempt);
        info = newInfo;
    }
    const next = once(a, 'peer');
    a.emit('retry-peer', { to: b.id, generation: info.generation });
    a.emit('retry-peer', { to: b.id, generation: info.generation, manual: true });
    await next;
    assert.deepEqual(events, [0,1,2,0]);
});
