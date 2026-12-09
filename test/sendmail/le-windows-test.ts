import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import LeWindows from '../../src/mime-node/le-windows.js';

describe('Sendmail Windows Newlines', () => {
    it('should rewrite all linebreaks (byte by byte)', (t, done) => {
        const source = 'tere tere\nteine rida\nkolmas rida\r\nneljas rida\r\nviies rida\n kuues rida';

        const chunks: Buffer[] = [];
        const out = new LeWindows();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r?\n/g, '\r\n'));
            done();
        });

        const data = Buffer.from(source);
        let pos = 0;
        const writeNextByte = () => {
            if (pos >= data.length) {
                return out.end();
            }
            out.write(Buffer.from([data[pos++]]));
            setImmediate(writeNextByte);
        };

        setImmediate(writeNextByte);
    });

    it('should rewrite all linebreaks (all at once)', (t, done) => {
        const source = 'tere tere\nteine rida\nkolmas rida\r\nneljas rida\r\nviies rida\n kuues rida';

        const chunks: Buffer[] = [];
        const out = new LeWindows();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r?\n/g, '\r\n'));
            done();
        });

        const data = Buffer.from(source);
        out.end(data);
    });

    it('writes a CR in front of every bare LF of a large payload', (t, done) => {
        const source = 'first line\nsecond line\n\nfourth line\n';
        const chunks: Buffer[] = [];
        const out = new LeWindows();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r?\n/g, '\r\n'));
            assert.strictEqual(chunks.length, 1);
            done();
        });
        out.end(Buffer.from(source));
    });

    it('decides on the LF at a chunk start by the byte the previous chunk ended with', (t, done) => {
        const chunks: Buffer[] = [];
        const out = new LeWindows();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString('latin1'), 'a\r\nb\r\n\r\nc');
            done();
        });
        out.write(Buffer.from('a\r', 'latin1'));
        out.write(Buffer.from('\n', 'latin1'));
        out.write(Buffer.from('b\n\r', 'latin1'));
        out.write(Buffer.from('\nc', 'latin1'));
        out.end();
    });
});
