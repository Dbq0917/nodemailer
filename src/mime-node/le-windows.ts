import { Transform, type TransformCallback, type TransformOptions } from 'node:stream';

// bytes inserted in front of a bare LF, shared as they are only ever copied by Buffer#copy
const INSERT_CRLF = Buffer.from('\r\n');

/**
 * Ensures that only <CR><LF> sequences are used for linebreaks
 *
 * @param options Stream options
 */
export default class LeWindows extends Transform {
    lastByte: number | false;

    constructor(options?: TransformOptions) {
        super(options);
        this.lastByte = false;
    }

    /**
     * Writes a CR in front of every LF that does not have one
     * @internal
     */
    override _transform(chunk: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
        if (!chunk.length) {
            return done();
        }

        // An 8 MB body written with LF carries one bare LF per line, and each of those used to be
        // pushed as two buffers of its own: the next stage saw 430 000 of them. One buffer with
        // the CRs already in place does the same work with a single copy per run of bytes.
        const firstLF = chunk.indexOf(0x0a);

        if (firstLF < 0) {
            this.push(chunk);
            this.lastByte = chunk[chunk.length - 1];
            return done();
        }

        let inserted = 0;
        for (let index = firstLF; index >= 0; index = chunk.indexOf(0x0a, index + 1)) {
            const previous = index ? chunk[index - 1] : this.lastByte;
            if (previous !== 0x0d) {
                inserted++;
            }
        }

        if (!inserted) {
            this.push(chunk);
            this.lastByte = chunk[chunk.length - 1];
            return done();
        }

        const output = Buffer.allocUnsafe(chunk.length + inserted);
        let written = 0;
        let copied = 0;

        for (let index = firstLF; index >= 0; index = chunk.indexOf(0x0a, index + 1)) {
            const previous = index ? chunk[index - 1] : this.lastByte;
            if (previous === 0x0d) {
                continue;
            }
            if (index > copied) {
                written += chunk.copy(output, written, copied, index);
            }
            written += INSERT_CRLF.copy(output, written);
            // the LF itself is replaced by the CRLF just written
            copied = index + 1;
        }

        if (copied < chunk.length) {
            written += chunk.copy(output, written, copied, chunk.length);
        }

        if (written !== output.length) {
            // never hand out bytes of the unfilled allocation
            throw new Error('Unexpected line ending length');
        }

        this.push(output);
        this.lastByte = chunk[chunk.length - 1];
        done();
    }
}
