import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import LeUnix from '../../src/mime-node/le-unix.js';

describe('Sendmail Unix Newlines', () => {
    it('should rewrite all linebreaks (byte by byte)', (t, done) => {
        const source = 'tere tere\nteine rida\nkolmas rida\r\nneljas rida\r\nviies rida\n kuues rida';

        const chunks: Buffer[] = [];
        const out = new LeUnix();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r?\n/g, '\n'));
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
        const out = new LeUnix();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r?\n/g, '\n'));
            done();
        });

        const data = Buffer.from(source);
        out.end(data);
    });

    it('drops every CR of a payload full of CRLFs', (t, done) => {
        const source = 'first line\r\nsecond line\r\n\r\nfourth line\r\n';
        const chunks: Buffer[] = [];
        const out = new LeUnix();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString(), source.replace(/\r/g, ''));
            assert.strictEqual(chunks.length, 1);
            done();
        });
        out.end(Buffer.from(source));
    });

    it('keeps the content when the CRs land on chunk boundaries', (t, done) => {
        const source = Buffer.from('a\r\nb\r\nc\rd\r\r\ne', 'latin1');
        const chunks: Buffer[] = [];
        const out = new LeUnix();
        out.on('data', chunk => chunks.push(chunk));
        out.on('end', () => {
            assert.strictEqual(Buffer.concat(chunks).toString('latin1'), 'a\nb\ncd\ne');
            done();
        });
        for (const byte of source) {
            out.write(Buffer.from([byte]));
        }
        out.end();
    });
});
