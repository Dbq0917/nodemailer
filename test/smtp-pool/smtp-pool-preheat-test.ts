process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import SMTPPool from '../../src/smtp-pool/index.js';
import { waitFor } from '../helpers/wait.js';
import { mockMail, settle, startServer, type TestServer } from '../smtp-transport/smtp-fixtures.js';

const envelope = { from: 'test@valid.sender', to: 'test@valid.recipient' };
const auth = { user: 'testuser', pass: 'testpass' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface ScriptedSmtp {
    port: number;
    sockets: Set<net.Socket>;
    greetings: number;
    close(): Promise<void>;
}

/**
 * A minimal SMTP server on a raw socket, with timing the tests decide:
 * - `greetingDelay` stalls the 220 banner, so a preheating connection stays half-open
 * - `quitDelay` holds the goodbye, so the old socket is still open while the replacement warms up
 * - `dropGreeting(n)` destroys the first n sockets before their banner
 */
function startScriptedServer(options: { greetingDelay?: number; quitDelay?: number; dropGreeting?: number } = {}): Promise<ScriptedSmtp> {
    const sockets = new Set<net.Socket>();
    let greetings = 0;
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => false);

        const greet = () => socket.write('220 test ESMTP\r\n');
        if (options.greetingDelay) {
            setTimeout(greet, options.greetingDelay).unref();
        } else if (options.dropGreeting && greetings < options.dropGreeting) {
            greetings++;
            socket.destroy();
            return;
        } else {
            greet();
        }
        greetings++;

        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk.toString();
            const lines = buffer.split('\r\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                const command = (line.split(/\s/)[0] || '').toUpperCase();
                if (command === 'EHLO' || command === 'HELO') {
                    socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
                } else if (command === 'MAIL') {
                    socket.write('250 2.1.0 ok\r\n');
                } else if (command === 'RCPT') {
                    socket.write('250 2.1.5 ok\r\n');
                } else if (command === 'DATA') {
                    socket.write('354 end with dot\r\n');
                } else if (line === '.') {
                    socket.write('250 2.0.0 queued\r\n');
                } else if (command === 'RSET' || command === 'NOOP') {
                    socket.write('250 2.0.0 ok\r\n');
                } else if (command === 'QUIT') {
                    const bye = () => socket.end('221 2.0.0 bye\r\n');
                    if (options.quitDelay) {
                        setTimeout(bye, options.quitDelay).unref();
                    } else {
                        bye();
                    }
                }
            }
        });
    });

    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () =>
            resolve({
                port: (server.address() as net.AddressInfo).port,
                sockets,
                get greetings() {
                    return greetings;
                },
                close: () =>
                    new Promise(done => {
                        for (const socket of sockets) {
                            socket.destroy();
                        }
                        server.close(() => done());
                    })
            })
        );
    });
}

describe('SMTP pool connection preheating', { timeout: 20000 }, () => {
    it('warms the replacement before the next message needs it', async () => {
        const smtp = await startScriptedServer({ greetingDelay: 80, quitDelay: 300 });
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: smtp.port,
            maxConnections: 1,
            maxMessages: 1,
            ignoreTLS: true,
            logger: false
        });

        try {
            const started = Date.now();
            const outcomes = Promise.all([1, 2].map(() => settle(pool, mockMail(envelope))));

            // the replacement opens and completes its delayed greeting while the first message
            // is still finishing, so the second message never waits for a cold handshake
            await waitFor(() => pool._connections.some(resource => resource._connecting && !resource.queueEntry));
            const preheating = pool._connections.find(resource => resource._connecting && !resource.queueEntry);
            assert.ok(preheating, 'the replacement preheats into the freed slot');

            const settled = await outcomes;
            settled.forEach(outcome => assert.ifError(outcome.err));
            // a cold path would pay the 100ms processing delay plus the 80ms greeting delay
            assert.ok(Date.now() - started < 250, 'delivery waited on a cold handshake');
        } finally {
            pool.close();
            await smtp.close();
        }
    });

    it('never opens more than maxConnections warmed sessions', async () => {
        const stats = { peak: 0, pool: null as unknown as SMTPPool };
        const ts: TestServer = await startServer({
            onConnect(_session: unknown, done: () => void) {
                if (stats.pool) {
                    stats.peak = Math.max(stats.peak, stats.pool._connections.length);
                }
                done();
            }
        });
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: ts.port,
            maxConnections: 2,
            maxMessages: 2,
            auth,
            logger: false
        });
        stats.pool = pool;

        try {
            const outcomes = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => settle(pool, mockMail(envelope))));
            outcomes.forEach(outcome => assert.ifError(outcome.err));
            assert.ok(stats.peak <= 2, 'peak pool size was ' + stats.peak);
        } finally {
            pool.close();
            await ts.close();
        }
    });

    it('does not preheat once the queue has drained', async () => {
        const smtp = await startScriptedServer();
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: smtp.port,
            maxConnections: 1,
            maxMessages: 1,
            ignoreTLS: true,
            logger: false
        });

        try {
            const { err } = await settle(pool, mockMail(envelope));
            assert.ifError(err);
            await waitFor(() => !pool._connections.length);
            assert.strictEqual(pool._connections.length, 0);
            assert.strictEqual(smtp.sockets.size, 0);
        } finally {
            pool.close();
            await smtp.close();
        }
    });

    it('tears down a preheating connection when the pool is closed', async () => {
        // the first connection serves normally, every later one stalls before its banner, so the
        // preheated replacement stays permanently in the preheating state until close()
        let accepted = 0;
        const server = net.createServer(socket => {
            accepted++;
            if (accepted > 1) {
                // stay silent past the greeting timeout, keeping the replacement in preheating
                socket.on('error', () => false);
                return;
            }
            socket.write('220 test ESMTP\r\n');
            let buffer = '';
            socket.on('error', () => false);
            socket.on('data', chunk => {
                buffer += chunk.toString();
                const lines = buffer.split('\r\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    const command = (line.split(/\s/)[0] || '').toUpperCase();
                    if (command === 'EHLO' || command === 'HELO') {
                        socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
                    } else if (command === 'MAIL') {
                        socket.write('250 ok\r\n');
                    } else if (command === 'RCPT') {
                        socket.write('250 ok\r\n');
                    } else if (command === 'DATA') {
                        socket.write('354 go\r\n');
                    } else if (line === '.') {
                        socket.write('250 queued\r\n');
                    } else if (command === 'QUIT') {
                        socket.end('221 bye\r\n');
                    }
                }
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as net.AddressInfo;
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port,
            maxConnections: 1,
            maxMessages: 1,
            greetingTimeout: 30000,
            ignoreTLS: true,
            logger: false
        });

        try {
            // the second message queues behind the first, so retiring the first connection
            // preheats a replacement that stays stuck on the missing banner
            const sending = Promise.all([1, 2].map(() => settle(pool, mockMail(envelope))));
            await waitFor(() => pool._connections.some(resource => resource._connecting && !resource.queueEntry));
            const preheating = pool._connections.find(resource => resource._connecting && !resource.queueEntry);
            assert.ok(preheating, 'a preheating replacement holds the single pool slot');
            assert.strictEqual(pool._connections.length, 1);

            pool.close();
            await waitFor(() => !pool._connections.length);
            assert.strictEqual(pool._connections.length, 0, 'no half-open preheating resource survives close()');

            const outcomes = await sending;
            assert.ok(
                outcomes.some(outcome => outcome.err),
                'the interrupted delivery fails'
            );
        } finally {
            server.close();
        }
    });

    it('retries on a replacement the server drops before the greeting', async () => {
        const smtp = await startScriptedServer({ dropGreeting: 1 });
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: smtp.port,
            maxConnections: 1,
            maxMessages: 1,
            ignoreTLS: true,
            logger: false
        });

        try {
            const outcomes = await Promise.all([1, 2].map(() => settle(pool, mockMail(envelope))));
            outcomes.forEach(outcome => assert.ifError(outcome.err));
            // the dropped preheated attempt is replaced without losing either message
            assert.ok(smtp.greetings >= 3, 'only saw ' + smtp.greetings + ' greetings');
        } finally {
            pool.close();
            await smtp.close();
        }
    });

    it('keeps the requeue backoff when every connection is dropped', async () => {
        // the server accepts every socket but drops it before the banner, the path the requeue
        // backoff exists for; a refused connection would instead fail on the first attempt
        const smtp = await startScriptedServer({ dropGreeting: Number.POSITIVE_INFINITY });
        const pool = new SMTPPool({ host: '127.0.0.1', port: smtp.port, maxConnections: 1, maxRequeues: 2, ignoreTLS: true, logger: false });

        const started = Date.now();
        const { err } = await settle(pool, mockMail(envelope));
        const elapsed = Date.now() - started;
        assert.ok(err);
        // the 50ms requeue delay and the 100ms processing delay must still be observed
        assert.ok(elapsed >= 120, 'elapsed was ' + elapsed);
        pool.close();
        await smtp.close();
    });

    it('never assigns a message to a resource that is still preheating', async () => {
        const smtp = await startScriptedServer({ greetingDelay: 100, quitDelay: 100 });
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: smtp.port,
            maxConnections: 1,
            maxMessages: 1,
            ignoreTLS: true,
            logger: false
        });

        try {
            const outcomes = Promise.all([1, 2].map(() => settle(pool, mockMail(envelope))));
            await waitFor(() => pool._connections.some(resource => resource._connecting && !resource.queueEntry));
            const preheating = pool._connections.find(resource => resource._connecting && !resource.queueEntry);
            assert.ok(preheating);
            assert.strictEqual(preheating!.available, false);

            const settled = await outcomes;
            settled.forEach(outcome => assert.ifError(outcome.err));
        } finally {
            pool.close();
            await smtp.close();
        }
    });

    it('picks the warmed connection straight away instead of paying the processing delay', async () => {
        // a cold replacement waits the 100ms _continueProcessing delay on top of its handshake;
        // a preheated one is ready the moment it emits 'available'
        const smtp = await startScriptedServer({ quitDelay: 50 });
        const pool = new SMTPPool({
            host: '127.0.0.1',
            port: smtp.port,
            maxConnections: 1,
            maxMessages: 1,
            ignoreTLS: true,
            logger: false
        });

        try {
            const started = Date.now();
            const outcomes = await Promise.all([1, 2].map(() => settle(pool, mockMail(envelope))));
            outcomes.forEach(outcome => assert.ifError(outcome.err));
            const elapsed = Date.now() - started;
            assert.ok(elapsed < 250, 'second delivery waited ' + elapsed + 'ms on a cold connection');
            await pause(20);
        } finally {
            pool.close();
            await smtp.close();
        }
    });
});
