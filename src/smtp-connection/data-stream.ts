import { Transform, type TransformCallback, type TransformOptions } from 'node:stream';

// bytes inserted into the output, shared as they are only ever copied by Buffer.concat
const INSERT_LF = Buffer.from('\n');
const INSERT_LF_DOT = Buffer.from('\n.');
const INSERT_CR = Buffer.from('\r');
const INSERT_DOT = Buffer.from('.');

const INSERT_CR_KIND = 1;
const INSERT_LF_KIND = 2;
const INSERT_LF_DOT_KIND = 3;
const INSERT_DOT_KIND = 4;

const insertFor = (kind: number): Buffer =>
    kind === INSERT_LF_DOT_KIND ? INSERT_LF_DOT : kind === INSERT_LF_KIND ? INSERT_LF : kind === INSERT_CR_KIND ? INSERT_CR : INSERT_DOT;

/**
 * Escapes dots in the beginning of lines. Ends the stream with <CR><LF>.<CR><LF>
 * Also makes sure that only <CR><LF> sequences are used for linebreaks, bare CR and bare LF
 * are both turned into <CR><LF>
 *
 * @param options Stream options
 */
export default class DataStream extends Transform {
    options: TransformOptions;
    inByteCount: number;
    outByteCount: number;
    lastByte: number | false;

    constructor(options?: TransformOptions) {
        super(options);
        this.options = options || {};

        this.inByteCount = 0;
        this.outByteCount = 0;
        this.lastByte = false;
    }

    /**
     * Escapes dots
     * @internal
     */
    override _transform(chunk: Buffer | string, encoding: BufferEncoding, done: TransformCallback): void {
        if (!chunk || !chunk.length) {
            return done();
        }

        if (typeof chunk === 'string') {
            chunk = Buffer.from(chunk);
        }

        const buf: Buffer = chunk;
        this.inByteCount += buf.length;

        // Only three byte values can need anything done to them: an LF that has to become CRLF, a
        // CR that has to be completed, and a dot that starts a line. A 10 MB attachment holds a
        // few hundred thousand of those among ten million bytes, and the other 97% used to be
        // walked over one byte at a time. The positions are found with Buffer#indexOf instead and
        // the input is copied over in the gaps.
        let escapedLength = buf.length;
        let insertCount = 0;
        scanInserts(buf, this.lastByte, (at, kind) => {
            escapedLength += kind === INSERT_LF_DOT_KIND ? 2 : 1;
            insertCount++;
        });

        if (!insertCount) {
            this.outByteCount += buf.length;
            this.push(buf);
        } else {
            const output = Buffer.allocUnsafe(escapedLength);
            let written = 0;
            let copied = 0;

            scanInserts(buf, this.lastByte, (at, kind) => {
                if (at > copied) {
                    written += buf.copy(output, written, copied, at);
                }
                written += insertFor(kind).copy(output, written);
                copied = at;
            });

            if (copied < buf.length) {
                written += buf.copy(output, written, copied, buf.length);
            }

            if (written !== escapedLength) {
                // never hand out bytes of the unfilled allocation
                throw new Error('Unexpected escaped length');
            }

            this.outByteCount += escapedLength;
            this.push(output);
        }

        this.lastByte = buf[buf.length - 1];
        done();
    }

    /**
     * Finalizes the stream with a dot on a single line
     * @internal
     */
    override _flush(done: TransformCallback): void {
        let buf: Buffer;
        if (this.lastByte === 0x0a) {
            buf = Buffer.from('.\r\n');
        } else if (this.lastByte === 0x0d) {
            buf = Buffer.from('\n.\r\n');
        } else {
            buf = Buffer.from('\r\n.\r\n');
        }
        this.outByteCount += buf.length;
        this.push(buf);
        done();
    }
}

/**
 * Walks the positions a byte has to be inserted at, the same decision the byte-by-byte walk made:
 * a bare CR becomes CRLF (and a dot right after it is stuffed as well), a bare LF gets the CR in
 * front of it, and a dot that starts a line is doubled. Bytes between two positions are copied
 * over untouched, which is every byte of a chunk that holds none of the three.
 *
 * @param buf Chunk to inspect
 * @param lastByte The byte the previous chunk ended with, false at the start of the stream
 * @param visit Called with the position and the kind of insertion, in ascending order
 */
function scanInserts(buf: Buffer, lastByte: number | false, visit: (at: number, kind: number) => void): void {
    const length = buf.length;
    if (!length) {
        return;
    }

    // the first byte of this chunk may follow a CR from the previous one
    if (lastByte === 0x0d && buf[0] !== 0x0a) {
        visit(0, buf[0] === 0x2e ? INSERT_LF_DOT_KIND : INSERT_LF_KIND);
    }

    // One cursor per interesting byte instead of a search for all three from every position: the
    // cursors only ever move forward, so the whole chunk is read a bounded number of times.
    let lf = buf.indexOf(0x0a);
    let cr = buf.indexOf(0x0d);
    let dot = buf.indexOf(0x2e);

    while (lf >= 0 || cr >= 0 || dot >= 0) {
        let index = -1;
        if (lf >= 0) {
            index = lf;
        }
        if (cr >= 0 && (index < 0 || cr < index)) {
            index = cr;
        }
        if (dot >= 0 && (index < 0 || dot < index)) {
            index = dot;
        }

        const byte = buf[index];

        if (byte === 0x0d) {
            // the byte after the CR decides whether the CRLF is already there
            const next = index + 1 < length ? buf[index + 1] : -1;
            if (next >= 0 && next !== 0x0a) {
                visit(index + 1, next === 0x2e ? INSERT_LF_DOT_KIND : INSERT_LF_KIND);
            }
        } else if (byte === 0x0a) {
            const previous = index ? buf[index - 1] : lastByte;
            if (previous !== 0x0d) {
                visit(index, INSERT_CR_KIND);
            }
        } else {
            const previous = index ? buf[index - 1] : lastByte;
            if (previous === 0x0a || previous === false) {
                visit(index, INSERT_DOT_KIND);
            }
        }

        const from = index + 1;
        if (lf >= 0 && lf <= index) {
            lf = buf.indexOf(0x0a, from);
        }
        if (cr >= 0 && cr <= index) {
            cr = buf.indexOf(0x0d, from);
        }
        if (dot >= 0 && dot <= index) {
            dot = buf.indexOf(0x2e, from);
        }
    }
}
