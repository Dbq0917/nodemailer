import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform, Writable, type TransformCallback, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import MailComposer, { type MailComposerAttachment, type MailComposerOptions } from '../mail-composer/index.js';
import DKIM, { type DKIMOptions } from '../dkim/index.js';
import * as mimeFuncs from '../mime-funcs/index.js';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';

/** The default whole-message ceiling, decimal megabytes as mail providers usually state it */
export const DEFAULT_MAX_MESSAGE_SIZE = 10 * 1000 * 1000;

/** The default resident-memory budget for a batch */
export const DEFAULT_MEMORY_LIMIT = 300 * 1024 * 1024;

/** The budget the caller may accept when compliance and resident memory conflict */
export const MEMORY_LIMIT_FALLBACK = 350 * 1024 * 1024;

const DEFAULT_COMPRESSION_LEVEL = 6;
const MIN_COMPRESSION_SIZE = 16 * 1024;
const MESSAGE_OVERHEAD = 64 * 1024;
const BASE64_LINE_LENGTH = 76;
const TEMP_MODE = 0o600;
const TEMP_DIRECTORY_MODE = 0o700;
const DKIM_CACHE_THRESHOLD = 1024 * 1024;
const PER_MESSAGE_MEMORY_BUDGET = 24 * 1024 * 1024;

/**
 * One file attached to a statement. The file is read as a stream, never held in memory as a
 * whole, so a batch of large vouchers does not grow with the number of files in flight.
 */
export interface StatementAttachment {
    /** Path to the original attachment */
    path: string;
    /** Filename the recipient sees, defaults to the basename of `path` */
    filename?: string | undefined;
    /** Content type, detected from the filename when omitted */
    contentType?: string | undefined;
    /**
     * How to store the attachment: `auto` (default) compresses when that makes the message
     * smaller, `deflate` always tries compression, `none` keeps the original bytes
     */
    compression?: 'auto' | 'deflate' | 'none' | undefined;
}

/**
 * One statement to package. Every byte of the generated message is derived from this value,
 * so packaging the same statement twice produces the same file even on different days.
 */
export interface StatementInput {
    /** Stable business identifier, also the source of the deterministic Message-ID and boundary */
    id: string;
    from: string;
    to: string | string[];
    subject: string;
    text?: string | undefined;
    html?: string | undefined;
    /** Business date, a deterministic date is derived from `id` when omitted */
    date?: Date | string | undefined;
    attachments?: StatementAttachment[] | undefined;
}

/** How an attachment is stored in the generated message */
export type StatementAttachmentEncoding = 'deflate' | 'none';

/** An attachment after it has been prepared and verified */
export interface StatementPreparedAttachment {
    filename: string;
    contentType: string;
    originalSize: number;
    originalSha256: string;
    storedSize: number;
    encoding: StatementAttachmentEncoding;
}

/** Result of packaging one statement */
export interface PackagedStatement {
    id: string;
    /** Final .eml file, already signed when DKIM options were supplied */
    path: string;
    size: number;
    sha256: string;
    messageId: string;
    /** SMTP envelope collected from the message headers */
    envelope: { from: string | false; to: string[] };
    attachments: StatementPreparedAttachment[];
}

/** A batch entry that could not be packaged */
export interface StatementFailure {
    index: number;
    id: string;
    error: Error;
}

/** Result of packaging a batch */
export interface StatementBatchResult {
    packages: PackagedStatement[];
    failures: StatementFailure[];
    elapsedMs: number;
    peakRssBytes: number;
    concurrency: number;
}

/** Options shared by single and batch packaging */
export interface StatementPackageOptions {
    /** Directory for the generated .eml files */
    outputDir: string;
    /** Whole-message ceiling in bytes, defaults to 10,000,000 */
    maxMessageSize?: number | undefined;
    /** Resident-memory budget for a batch, defaults to 300 MiB */
    memoryLimit?: number | undefined;
    /** Requested parallel lanes, reduced when the memory budget does not allow them */
    concurrency?: number | undefined;
    /** DEFLATE level, defaults to 6 */
    compressionLevel?: number | undefined;
    /** Temp directory, the output directory is used when omitted */
    tempDir?: string | undefined;
    /** Sign the final serialized message with DKIM */
    dkim?: DKIMOptions | undefined;
    /** Called after each package is written */
    onPackage?: ((packaged: PackagedStatement) => void) | undefined;
    /** Deliver the finished package, for example with transporter.sendMail({ raw: ... }) */
    deliver?: ((packaged: PackagedStatement) => void | Promise<void>) | undefined;
    /** Cancels the batch before the next statement starts */
    signal?: AbortSignal | undefined;
}

/** An attachment restored from a generated .eml file */
export interface RestoredStatementAttachment extends StatementPreparedAttachment {
    path: string;
}

interface PreparedFile {
    path: string;
    size: number;
}

interface InternalPreparedAttachment extends StatementPreparedAttachment {
    source: PreparedFile;
}

interface PackageContext {
    outputDir: string;
    maxMessageSize: number;
    compressionLevel: number;
    tempRoot: string;
    dkim: DKIM | false;
}

/**
 * Hashes the original content as the file is streamed through. The amount buffered is bounded
 * by the stream chunk size rather than the attachment size.
 */
class HashingSink extends Transform {
    digest: crypto.Hash;
    bytes: number;
    target: PreparedFile;

    constructor(digest: crypto.Hash, target: PreparedFile) {
        super();
        this.digest = digest;
        this.bytes = 0;
        this.target = target;
    }

    /** @internal */
    override _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback): void {
        this.digest.update(chunk);
        this.bytes += chunk.length;
        callback(null, chunk);
    }

    /** @internal */
    override _flush(callback: TransformCallback): void {
        this.target.size = this.bytes;
        callback();
    }
}

/** Counts the final message, hashes it and stops the pipeline at the size ceiling */
class SizeGuard extends Transform {
    limit: number;
    bytes: number;
    digest: crypto.Hash;

    constructor(limit: number) {
        super();
        this.limit = limit;
        this.bytes = 0;
        this.digest = crypto.createHash('sha256');
    }

    /** @internal */
    override _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback): void {
        this.bytes += chunk.length;
        if (this.bytes > this.limit) {
            const err = sizeError(this.limit, this.bytes);
            callback(err);
            return;
        }
        this.digest.update(chunk);
        callback(null, chunk);
    }

    sha256(): string {
        return this.digest.digest('hex');
    }
}

function statementError(message: string, code: string): NodemailerError {
    const err: NodemailerError = new Error(message);
    err.code = code;
    return err;
}

function sizeError(limit: number, actual: number): NodemailerError {
    const err = statementError(`Message is ${actual} bytes, over the ${limit} byte limit`, 'EMAXSIZE');
    (err as NodemailerError & { limit?: number; actualSize?: number }).limit = limit;
    (err as NodemailerError & { limit?: number; actualSize?: number }).actualSize = actual;
    return err;
}

function abortError(signal: AbortSignal): NodemailerError {
    return errors.createAbortError(signal);
}

function digestHex(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function safeFilename(value: string): string {
    const cleaned = value
        .normalize('NFKD')
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 96);
    return (cleaned || 'statement') + '-' + digestHex(value).slice(0, 8);
}

function addressDomain(from: string): string {
    const match = /@([^>\s,;]+)\s*>?\s*$/.exec(from);
    const domain = (match?.[1] || 'statement.invalid').toLowerCase().replace(/[^a-z0-9.-]/g, '');
    return domain || 'statement.invalid';
}

function deterministicDate(id: string): Date {
    const bytes = crypto
        .createHash('sha256')
        .update('date:' + id)
        .digest();
    const start = Date.UTC(2020, 0, 1);
    const span = Date.UTC(2030, 0, 1) - start;
    return new Date(start + (bytes.readUInt32BE(0) % span));
}

function deterministicMessageId(id: string, from: string): string {
    const local = digestHex('message-id:' + id).slice(0, 32);
    return `<${local}@${addressDomain(from)}>`;
}

function deterministicBoundary(id: string): string {
    return '=_stmt_' + digestHex('boundary:' + id).slice(0, 32);
}

function base64Length(size: number): number {
    const encoded = 4 * Math.ceil(size / 3);
    const breaks = Math.max(0, Math.ceil(encoded / BASE64_LINE_LENGTH) - 1);
    return encoded + breaks * 2;
}

function readPositiveNumber(value: unknown, fallback: number, name: string): number {
    if (value === undefined) {
        return fallback;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        throw statementError(`${name} must be a positive number`, errors.ECONFIG);
    }
    return Math.floor(number);
}

function normalizeOptions(options: StatementPackageOptions): {
    outputDir: string;
    maxMessageSize: number;
    memoryLimit: number;
    compressionLevel: number;
    tempDir: string;
} {
    if (!options || typeof options.outputDir !== 'string' || !options.outputDir) {
        throw statementError('outputDir is required', errors.ECONFIG);
    }
    const outputDir = path.resolve(options.outputDir);
    const maxMessageSize = readPositiveNumber(options.maxMessageSize, DEFAULT_MAX_MESSAGE_SIZE, 'maxMessageSize');
    const memoryLimit = readPositiveNumber(options.memoryLimit, DEFAULT_MEMORY_LIMIT, 'memoryLimit');
    const requestedLevel = options.compressionLevel === undefined ? DEFAULT_COMPRESSION_LEVEL : Number(options.compressionLevel);
    if (!Number.isFinite(requestedLevel) || requestedLevel < 0 || requestedLevel > 9) {
        throw statementError('compressionLevel must be between 0 and 9', errors.ECONFIG);
    }
    const compressionLevel = Math.floor(requestedLevel);
    const tempDir = path.resolve(options.tempDir || outputDir);
    return { outputDir, maxMessageSize, memoryLimit, compressionLevel, tempDir };
}

async function createTempRoot(base: string): Promise<string> {
    await fsp.mkdir(base, { recursive: true });
    return fsp.mkdtemp(path.join(base, '.statement-'));
}

async function removeTempRoot(tempRoot: string): Promise<void> {
    await fsp.rm(tempRoot, { recursive: true, force: true });
}

async function createDkim(options: StatementPackageOptions, tempRoot: string): Promise<DKIM | false> {
    if (!options.dkim) {
        return false;
    }
    const dkimOptions: DKIMOptions = { ...options.dkim };
    if (dkimOptions.cacheDir === undefined) {
        dkimOptions.cacheDir = path.join(tempRoot, 'dkim');
    }
    if (dkimOptions.cacheDir) {
        await fsp.mkdir(dkimOptions.cacheDir, { recursive: true, mode: TEMP_DIRECTORY_MODE });
    }
    if (dkimOptions.cacheTreshold === undefined) {
        dkimOptions.cacheTreshold = DKIM_CACHE_THRESHOLD;
    }
    return new DKIM(dkimOptions);
}

async function prepareAttachment(
    attachment: StatementAttachment,
    index: number,
    tempRoot: string,
    compressionLevel: number,
    compress: boolean
): Promise<InternalPreparedAttachment> {
    if (!attachment || typeof attachment.path !== 'string' || !attachment.path) {
        throw statementError(`Attachment #${index + 1} has no path`, errors.EATTACHMENT);
    }
    const sourcePath = path.resolve(attachment.path);
    const sourceStat = await fsp.stat(sourcePath);
    if (!sourceStat.isFile()) {
        throw statementError(`Attachment #${index + 1} is not a regular file`, errors.EATTACHMENT);
    }
    const filename = path.basename((attachment.filename || path.basename(sourcePath)).replace(/[\x00-\x1f\x7f]/g, ''));
    if (!filename || filename === '.' || filename === '..') {
        throw statementError(`Attachment #${index + 1} has no usable filename`, errors.EATTACHMENT);
    }
    const contentType =
        (attachment.contentType || mimeFuncs.detectMimeType(filename.split('.').pop()) || 'application/octet-stream').replace(/[\x00-\x1f\x7f]/g, '').trim() ||
        'application/octet-stream';
    const mode = attachment.compression || 'auto';
    const shouldCompress = mode === 'deflate' || (mode === 'auto' && compress && sourceStat.size >= MIN_COMPRESSION_SIZE);

    const target: PreparedFile = {
        path: sourcePath,
        size: sourceStat.size
    };
    const digest = crypto.createHash('sha256');
    let encoding: StatementAttachmentEncoding = 'none';
    let originalSize = sourceStat.size;

    if (shouldCompress) {
        const compressedPath = path.join(tempRoot, `attachment-${index}.deflate`);
        const compressed: PreparedFile = {
            path: compressedPath,
            size: 0
        };
        const hashingSink = new HashingSink(digest, target);
        await pipeline(
            fs.createReadStream(sourcePath),
            hashingSink,
            zlib.createDeflate({ level: compressionLevel }),
            fs.createWriteStream(compressedPath, { mode: TEMP_MODE })
        );
        originalSize = hashingSink.bytes;
        const compressedStat = await fsp.stat(compressedPath);
        compressed.size = compressedStat.size;

        // A compressed file that is not smaller only adds a decode step for the recipient.
        if (mode === 'deflate' || compressed.size < originalSize) {
            target.path = compressed.path;
            target.size = compressed.size;
            encoding = 'deflate';
        }
    } else {
        const hashingSink = new HashingSink(digest, target);
        await pipeline(
            fs.createReadStream(sourcePath),
            hashingSink,
            new Writable({
                write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
                    callback();
                }
            })
        );
        originalSize = hashingSink.bytes;
    }
    const originalSha256 = digest.digest('hex');

    return {
        filename,
        contentType,
        originalSize,
        originalSha256,
        storedSize: target.size,
        encoding,
        source: target
    };
}

function attachmentHeader(attachment: InternalPreparedAttachment): MailComposerAttachment {
    const headers: Record<string, string> = {
        'X-Statement-Attachment': '1',
        'X-Original-SHA256': attachment.originalSha256,
        'X-Original-Size': String(attachment.originalSize)
    };
    if (attachment.encoding === 'deflate') {
        headers['Content-Encoding'] = 'deflate';
    }
    return {
        filename: attachment.filename,
        contentType: attachment.contentType,
        content: { path: attachment.source.path },
        contentTransferEncoding: 'base64',
        headers
    };
}

function buildMailOptions(input: StatementInput, attachments: InternalPreparedAttachment[]): MailComposerOptions {
    const options: MailComposerOptions = {
        from: input.from,
        to: input.to,
        subject: input.subject,
        text: input.text === undefined ? '' : input.text,
        date: input.date === undefined ? deterministicDate(input.id) : input.date,
        messageId: deterministicMessageId(input.id, input.from),
        baseBoundary: deterministicBoundary(input.id),
        newline: 'win',
        xMailer: false,
        attachments: attachments.map(attachmentHeader)
    };
    if (input.html !== undefined) {
        options.html = input.html;
    }
    return options;
}

async function writeSignedMessage(
    input: StatementInput,
    attachments: InternalPreparedAttachment[],
    context: PackageContext,
    outputPath: string
): Promise<{ size: number; sha256: string; messageId: string; envelope: { from: string | false; to: string[] } }> {
    const composer = new MailComposer(buildMailOptions(input, attachments));
    let message: Readable = composer.compile().createReadStream();
    if (context.dkim) {
        message = context.dkim.sign(message);
    }

    const guard = new SizeGuard(context.maxMessageSize);
    const temporaryOutput = path.join(path.dirname(outputPath), `.${path.basename(outputPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
        await pipeline(message, guard, fs.createWriteStream(temporaryOutput, { mode: TEMP_MODE }));
        await fsp.rename(temporaryOutput, outputPath);
    } catch (err) {
        await fsp.rm(temporaryOutput, { force: true });
        throw err;
    }

    const messageId = composer.message ? composer.message.messageId() : deterministicMessageId(input.id, input.from);
    const envelope: { from: string | false; to: string[] } = composer.message ? composer.message.getEnvelope() : { from: false, to: [] };
    return { size: guard.bytes, sha256: guard.sha256(), messageId, envelope };
}

async function packageStatementInContext(
    input: StatementInput,
    options: StatementPackageOptions,
    context: PackageContext,
    index: number
): Promise<PackagedStatement> {
    if (!input || typeof input !== 'object' || typeof input.id !== 'string' || !input.id) {
        throw statementError(`Statement #${index + 1} has no id`, errors.ECONFIG);
    }
    if (typeof input.from !== 'string' || !input.from) {
        throw statementError(`Statement ${input.id} has no from address`, errors.ECONFIG);
    }
    if (!input.to || (Array.isArray(input.to) && !input.to.length)) {
        throw statementError(`Statement ${input.id} has no recipient`, errors.ECONFIG);
    }

    const attachmentInputs = input.attachments || [];
    let attachmentBytes = 0;
    for (const attachment of attachmentInputs) {
        if (!attachment || typeof attachment.path !== 'string' || !attachment.path) {
            throw statementError(`Statement ${input.id} has an attachment without a path`, errors.EATTACHMENT);
        }
        try {
            // Attachments are prepared one at a time so the message's memory stays flat.
            // eslint-disable-next-line no-await-in-loop
            attachmentBytes += (await fsp.stat(path.resolve(attachment.path))).size;
        } catch (err) {
            throw statementError(`Attachment for ${input.id} can not be read: ${(err as Error).message}`, errors.EATTACHMENT);
        }
    }
    const rawEstimate = attachmentBytes + MESSAGE_OVERHEAD;
    const compress = base64Length(rawEstimate) + MESSAGE_OVERHEAD > context.maxMessageSize;

    // Every worker gets its own directory. Sharing one would let two statements with the
    // same attachment index write and read the same temporary file at the same time.
    const messageTemp = await fsp.mkdtemp(path.join(context.tempRoot, 'statement-'));
    const prepared: InternalPreparedAttachment[] = [];
    try {
        for (let i = 0; i < attachmentInputs.length; i++) {
            // eslint-disable-next-line no-await-in-loop
            prepared.push(await prepareAttachment(attachmentInputs[i], i, messageTemp, context.compressionLevel, compress));
        }

        const outputPath = path.join(context.outputDir, safeFilename(input.id) + '.eml');
        // A failed run must not leave an older package with the same id looking like the
        // result of this run.
        await fsp.rm(outputPath, { force: true });
        let written: { size: number; sha256: string; messageId: string; envelope: { from: string | false; to: string[] } };
        try {
            written = await writeSignedMessage(input, prepared, context, outputPath);
        } catch (err) {
            // The first pass keeps the original files when the rough size estimate said they
            // fit. If real headers pushed the message over, retry once with compression.
            if ((err as NodemailerError).code !== 'EMAXSIZE' || compress) {
                throw err;
            }
            const retry: InternalPreparedAttachment[] = [];
            for (let i = 0; i < attachmentInputs.length; i++) {
                // eslint-disable-next-line no-await-in-loop
                retry.push(await prepareAttachment(attachmentInputs[i], i, messageTemp, context.compressionLevel, true));
            }
            written = await writeSignedMessage(input, retry, context, outputPath);
            prepared.length = 0;
            prepared.push(...retry);
        }

        const packaged: PackagedStatement = {
            id: input.id,
            path: outputPath,
            size: written.size,
            sha256: written.sha256,
            messageId: written.messageId,
            envelope: written.envelope,
            attachments: prepared.map(({ filename, contentType, originalSize, originalSha256, storedSize, encoding }) => ({
                filename,
                contentType,
                originalSize,
                originalSha256,
                storedSize,
                encoding
            }))
        };
        if (options.onPackage) {
            options.onPackage(packaged);
        }
        if (options.deliver) {
            await options.deliver(packaged);
        }
        return packaged;
    } finally {
        await fsp.rm(messageTemp, { recursive: true, force: true });
    }
}

/**
 * Packages one statement into a deterministic, size-bounded .eml file. DKIM, when configured,
 * is applied to the final serialized bytes, after compression and MIME encoding, so the
 * recipient verifies exactly what was delivered.
 */
export async function packageStatement(input: StatementInput, options: StatementPackageOptions): Promise<PackagedStatement> {
    const normalized = normalizeOptions(options);
    await fsp.mkdir(normalized.outputDir, { recursive: true });
    const tempRoot = await createTempRoot(normalized.tempDir);
    try {
        const context: PackageContext = {
            outputDir: normalized.outputDir,
            maxMessageSize: normalized.maxMessageSize,
            compressionLevel: normalized.compressionLevel,
            tempRoot,
            dkim: await createDkim(options, tempRoot)
        };
        return await packageStatementInContext(input, options, context, 0);
    } finally {
        await removeTempRoot(tempRoot);
    }
}

function resolveConcurrency(options: StatementPackageOptions, normalized: { memoryLimit: number }): number {
    const requested = readPositiveNumber(options.concurrency, 8, 'concurrency');
    const memoryBound = Math.max(1, Math.floor(normalized.memoryLimit / PER_MESSAGE_MEMORY_BUDGET));
    return Math.max(1, Math.min(requested, memoryBound));
}

/**
 * Packages statements in parallel while keeping the number of in-flight messages within the
 * memory budget. A failure is recorded per statement, the rest of the batch continues.
 */
export async function packageStatementBatch(inputs: StatementInput[], options: StatementPackageOptions): Promise<StatementBatchResult> {
    if (!Array.isArray(inputs)) {
        throw statementError('inputs must be an array', errors.ECONFIG);
    }
    const normalized = normalizeOptions(options);
    await fsp.mkdir(normalized.outputDir, { recursive: true });
    const tempRoot = await createTempRoot(normalized.tempDir);
    const concurrency = resolveConcurrency(options, normalized);
    const context: PackageContext = {
        outputDir: normalized.outputDir,
        maxMessageSize: normalized.maxMessageSize,
        compressionLevel: normalized.compressionLevel,
        tempRoot,
        dkim: await createDkim(options, tempRoot)
    };
    const packages: PackagedStatement[] = new Array(inputs.length);
    const failures: StatementFailure[] = [];
    let next = 0;
    let peakRssBytes = process.memoryUsage().rss;
    const started = process.hrtime.bigint();

    const worker = async (): Promise<void> => {
        for (;;) {
            if (options.signal?.aborted) {
                throw abortError(options.signal);
            }
            const index = next++;
            if (index >= inputs.length) {
                return;
            }
            try {
                // Each worker handles one statement at a time, which is the point of the pool.
                // eslint-disable-next-line no-await-in-loop
                packages[index] = await packageStatementInContext(inputs[index], options, context, index);
            } catch (err) {
                failures.push({
                    index,
                    id: inputs[index] && typeof inputs[index].id === 'string' ? inputs[index].id : '',
                    error: err as Error
                });
            }
            peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
        }
    };

    try {
        await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length || 1) }, () => worker()));
    } finally {
        await removeTempRoot(tempRoot);
    }

    failures.sort((a, b) => a.index - b.index);
    return {
        packages: packages.filter(Boolean),
        failures,
        elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
        peakRssBytes,
        concurrency
    };
}

function parseHeaderBlock(text: string): Map<string, string> {
    const headers = new Map<string, string>();
    let key = '';
    let value = '';
    const commit = () => {
        if (key) {
            headers.set(key, value.trim().replace(/\s+/g, ' '));
        }
        key = '';
        value = '';
    };
    for (const line of text.split(/\r?\n/)) {
        if (!line) {
            continue;
        }
        if ((line.startsWith(' ') || line.startsWith('\t')) && key) {
            value += ' ' + line.trim();
            continue;
        }
        commit();
        const colon = line.indexOf(':');
        if (colon <= 0) {
            continue;
        }
        key = line.slice(0, colon).trim().toLowerCase();
        value = line.slice(colon + 1);
    }
    commit();
    return headers;
}

function safeRestoreFilename(value: string): string {
    const filename = path
        .basename(value)
        .replace(/[\x00-\x1f/\\]/g, '_')
        .trim();
    return !filename || filename === '.' || filename === '..' ? 'attachment.bin' : filename;
}

function uniqueRestoreFilename(filename: string, used: Set<string>): string {
    if (!used.has(filename)) {
        used.add(filename);
        return filename;
    }
    const extension = path.extname(filename);
    const base = extension ? filename.slice(0, -extension.length) : filename;
    let index = 2;
    let candidate = `${base}-${index}${extension}`;
    while (used.has(candidate)) {
        candidate = `${base}-${++index}${extension}`;
    }
    used.add(candidate);
    return candidate;
}

function decodeEncodedWords(value: string): string {
    // eslint-disable-next-line no-div-regex
    return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, payload: string) => {
        let bytes: Buffer;
        if (encoding.toUpperCase() === 'B') {
            bytes = Buffer.from(payload, 'base64');
        } else {
            const decoded: number[] = [];
            for (let i = 0; i < payload.length; i++) {
                const chr = payload[i];
                if (chr === '_') {
                    decoded.push(0x20);
                } else if (chr === '=' && /^[0-9a-f]{2}$/i.test(payload.slice(i + 1, i + 3))) {
                    decoded.push(parseInt(payload.slice(i + 1, i + 3), 16));
                    i += 2;
                } else {
                    decoded.push(chr.charCodeAt(0) % 256);
                }
            }
            bytes = Buffer.from(decoded);
        }
        try {
            return new TextDecoder((charset || 'utf-8').toLowerCase()).decode(bytes);
        } catch (_err) {
            return bytes.toString('utf-8');
        }
    });
}

function attachmentFilename(headers: Map<string, string>): string {
    const disposition = headers.get('content-disposition');
    if (disposition) {
        const parsed = mimeFuncs.parseHeaderValue(disposition);
        const filename = parsed.params.filename || parsed.params['filename*'];
        if (filename) {
            return decodeEncodedWords(filename);
        }
    }
    return 'attachment.bin';
}

function findBoundary(buffer: Buffer, boundary: Buffer, from: number): number {
    let at = buffer.indexOf(boundary, from);
    while (at >= 0) {
        if (at === 0 || (at >= 2 && buffer[at - 2] === 0x0d && buffer[at - 1] === 0x0a)) {
            return at;
        }
        at = buffer.indexOf(boundary, at + 1);
    }
    return -1;
}

/**
 * Restores every statement attachment from a generated .eml file. The content is decoded
 * from MIME base64, inflated when it was stored with DEFLATE, and checked against the
 * original size and SHA-256 before it is written to disk.
 */
export async function restoreStatementAttachments(emlPath: string, outputDir: string): Promise<RestoredStatementAttachment[]> {
    const message = await fsp.readFile(emlPath);
    const headerEnd = message.indexOf('\r\n\r\n');
    if (headerEnd < 0) {
        throw statementError('Message has no header/body separator', errors.EMESSAGE);
    }
    const headers = parseHeaderBlock(message.subarray(0, headerEnd).toString('latin1'));
    const contentType = headers.get('content-type') || '';
    const boundaryMatch = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    const boundary = boundaryMatch && (boundaryMatch[1] || boundaryMatch[2]);
    if (!boundary) {
        throw statementError('Message is not a multipart statement package', errors.EMESSAGE);
    }
    const boundaryBuffer = Buffer.from('--' + boundary, 'latin1');
    const body = message.subarray(headerEnd + 4);
    await fsp.mkdir(outputDir, { recursive: true });
    const restored: RestoredStatementAttachment[] = [];
    const usedFilenames = new Set<string>();
    let cursor = findBoundary(body, boundaryBuffer, 0);
    while (cursor >= 0) {
        const lineEnd = body.indexOf('\r\n', cursor);
        if (lineEnd < 0) {
            break;
        }
        if (body.subarray(cursor, lineEnd).toString('latin1').endsWith('--')) {
            break;
        }
        const next = findBoundary(body, boundaryBuffer, lineEnd + 2);
        if (next < 0) {
            throw statementError('Truncated multipart message', errors.EMESSAGE);
        }
        const part = body.subarray(lineEnd + 2, next - 2);
        const partHeaderEnd = part.indexOf('\r\n\r\n');
        if (partHeaderEnd < 0) {
            throw statementError('Multipart part has no body', errors.EMESSAGE);
        }
        const partHeaders = parseHeaderBlock(part.subarray(0, partHeaderEnd).toString('latin1'));
        if (partHeaders.get('x-statement-attachment') !== '1') {
            cursor = next;
            continue;
        }
        const originalSize = Number.parseInt(partHeaders.get('x-original-size') || '', 10);
        const originalSha256 = (partHeaders.get('x-original-sha256') || '').toLowerCase();
        if (!Number.isFinite(originalSize) || originalSize < 0 || !/^[a-f0-9]{64}$/.test(originalSha256)) {
            throw statementError('Attachment metadata is missing or invalid', errors.EMESSAGE);
        }
        const transferEncoding = (partHeaders.get('content-transfer-encoding') || '').toLowerCase();
        if (transferEncoding !== 'base64') {
            throw statementError(`Unsupported attachment transfer encoding "${transferEncoding}"`, errors.EMESSAGE);
        }
        let content = Buffer.from(
            part
                .subarray(partHeaderEnd + 4)
                .toString('latin1')
                .replace(/\s+/g, ''),
            'base64'
        );
        const storedSize = content.length;
        if ((partHeaders.get('content-encoding') || '').toLowerCase() === 'deflate') {
            content = zlib.inflateSync(content);
        }
        if (content.length !== originalSize) {
            throw statementError(`Attachment size mismatch: expected ${originalSize}, got ${content.length}`, errors.EMESSAGE);
        }
        const actualSha256 = crypto.createHash('sha256').update(content).digest('hex');
        if (actualSha256 !== originalSha256) {
            throw statementError('Attachment SHA-256 does not match the packaged value', errors.EMESSAGE);
        }
        const filename = uniqueRestoreFilename(safeRestoreFilename(attachmentFilename(partHeaders)), usedFilenames);
        const target = path.join(outputDir, filename);
        // eslint-disable-next-line no-await-in-loop
        await fsp.writeFile(target, content, { mode: TEMP_MODE });
        restored.push({
            path: target,
            filename,
            contentType: (partHeaders.get('content-type') || 'application/octet-stream').split(';')[0].trim(),
            originalSize,
            originalSha256,
            storedSize,
            encoding: (partHeaders.get('content-encoding') || '').toLowerCase() === 'deflate' ? 'deflate' : 'none'
        });
        cursor = next;
    }
    return restored;
}
