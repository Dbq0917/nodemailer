import { Transform, type TransformCallback, type TransformOptions } from 'node:stream';

/**
 * Ensures that only <LF> is used for linebreaks
 *
 * @param options Stream options
 */
export default class LeUnix extends Transform {
    constructor(options?: TransformOptions) {
        super(options);
    }

    /**
     * Drops every CR, which turns a CRLF body into an LF one
     * @internal
     */
    override _transform(chunk: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
        if (!chunk.length) {
            return done();
        }

        // A body written with CRLF carries one CR per line, and every CR used to be pushed on as a
        // buffer of its own: 8 MB of text reached the next stage as 147 000 buffers, each with its
        // own bookkeeping. The bytes between two CRs are what the next stage gets, so the chunk is
        // copied over once and pushed as a single buffer.
        const firstCR = chunk.indexOf(0x0d);

        if (firstCR < 0) {
            this.push(chunk);
            return done();
        }

        let dropped = 0;
        for (let index = firstCR; index >= 0; index = chunk.indexOf(0x0d, index + 1)) {
            dropped++;
        }

        const output = Buffer.allocUnsafe(chunk.length - dropped);
        let written = 0;
        let copied = 0;

        for (let index = firstCR; index >= 0; index = chunk.indexOf(0x0d, index + 1)) {
            if (index > copied) {
                written += chunk.copy(output, written, copied, index);
            }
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
        done();
    }
}
