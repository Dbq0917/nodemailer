import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { evaluateLine } from './core.mjs';
import { formatCsvRow } from './csv.mjs';
import { iterateRecords } from './record-iterator.mjs';

const REJECTED_HEADERS = ['记录编号', '原始行号', '记录序号', '候选序号', '判定', '错误代码', '问题说明', '原始内容', '清理后内容', '标准化地址', '详情'];

const EMAIL_HEADERS = new Set(['email', 'emailaddress', 'mail', 'mailbox', '邮箱', '电子邮件', '电子邮件地址', '邮件', '邮件地址', '电邮', '电邮地址']);

function normalizeHeader(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s_\-:：]/g, '');
}

function looksLikeEmailHeader(fields) {
    return Array.isArray(fields) && fields.some(field => EMAIL_HEADERS.has(normalizeHeader(field)));
}

function resolveEmailColumn(fields, column) {
    if (Number.isInteger(column) && column >= 1) {
        return column - 1;
    }
    if (typeof column === 'string' && column.length > 0) {
        if (/^\d+$/.test(column)) {
            return Number(column) - 1;
        }
        const wanted = normalizeHeader(column);
        const namedIndex = fields.findIndex(field => normalizeHeader(field) === wanted);
        if (namedIndex >= 0) {
            return namedIndex;
        }
    }
    return fields.findIndex(field => EMAIL_HEADERS.has(normalizeHeader(field)));
}

function writeAsync(stream, chunk) {
    return new Promise((resolve, reject) => {
        const handleError = error => {
            stream.removeListener('error', handleError);
            stream.removeListener('drain', handleDrain);
            reject(error);
        };
        function handleDrain() {
            stream.removeListener('error', handleError);
            stream.removeListener('drain', handleDrain);
            resolve();
        }
        stream.on('error', handleError);
        if (stream.write(chunk)) {
            stream.removeListener('error', handleError);
            resolve();
        } else {
            stream.once('drain', handleDrain);
        }
    });
}

function finishStream(stream) {
    return new Promise((resolve, reject) => {
        stream.once('error', reject);
        stream.once('finish', resolve);
        stream.end();
    });
}

class BatchedWriter {
    constructor(stream, options = {}) {
        this.stream = stream;
        this.maxBytes = options.maxBytes || 262144;
        this.maxRows = options.maxRows || 2000;
        this.parts = [];
        this.byteCount = 0;
        this.rowCount = 0;
        this.writeChain = Promise.resolve();
        this.failure = null;
    }

    append(chunk) {
        this.parts.push(chunk);
        this.byteCount += Buffer.byteLength(chunk, 'utf8');
        this.rowCount += 1;
        if (this.byteCount >= this.maxBytes || this.rowCount >= this.maxRows) {
            this.enqueue();
        }
    }

    enqueue() {
        if (this.parts.length === 0) {
            return;
        }
        const chunk = this.parts.join('');
        this.parts = [];
        this.byteCount = 0;
        this.rowCount = 0;
        this.writeChain = this.writeChain
            .then(() => writeAsync(this.stream, chunk))
            .catch(error => {
                this.failure = error;
            });
    }

    async close() {
        this.enqueue();
        await this.writeChain;
        if (this.failure) {
            throw this.failure;
        }
        await finishStream(this.stream);
    }
}

function inferFormat(inputPath, format) {
    if (format && format !== 'auto') {
        return format;
    }
    const extension = path.extname(inputPath || '').toLowerCase();
    return extension === '.csv' || extension === '.tsv' ? 'csv' : 'lines';
}

function inferDelimiter(inputPath, delimiter) {
    if (delimiter) {
        return delimiter;
    }
    return path.extname(inputPath || '').toLowerCase() === '.tsv' ? '\t' : ',';
}

export async function runEmailListGuard(options = {}) {
    const startedAt = performance.now();
    const startedDate = new Date();
    const inputPath = options.inputPath ?? null;
    const acceptedPath = path.resolve(options.acceptedPath);
    const rejectedPath = path.resolve(options.rejectedPath);
    const summaryPath = options.summaryPath ? path.resolve(options.summaryPath) : null;
    const format = inferFormat(inputPath, options.format || 'auto');
    const delimiter = inferDelimiter(inputPath, options.delimiter || null);

    const inputPathResolved = inputPath ? path.resolve(inputPath) : null;
    const outputPaths = [acceptedPath, rejectedPath];
    if (summaryPath) {
        outputPaths.push(summaryPath);
    }
    if (inputPathResolved && outputPaths.includes(inputPathResolved)) {
        throw new Error('输入文件不能同时作为输出文件，避免读取过程中被截断');
    }
    if (new Set(outputPaths).size !== outputPaths.length) {
        throw new Error('接受名单、拦截报告和汇总文件不能使用同一个路径');
    }

    await Promise.all(outputPaths.map(outputPath => fs.promises.mkdir(path.dirname(outputPath), { recursive: true })));

    const input = options.inputStream ?? (inputPath ? fs.createReadStream(inputPath) : process.stdin);
    const acceptedStream = fs.createWriteStream(acceptedPath);
    const rejectedStream = fs.createWriteStream(rejectedPath);
    const acceptedWriter = new BatchedWriter(acceptedStream);
    const rejectedWriter = new BatchedWriter(rejectedStream);

    await writeAsync(rejectedStream, `\uFEFF${formatCsvRow(REJECTED_HEADERS, ',')}`);

    const counts = {
        recordsTotal: 0,
        blankRecords: 0,
        headerRecordsSkipped: 0,
        recordsChecked: 0,
        itemsChecked: 0,
        accepted: 0,
        rejected: 0
    };
    const reasonCounts = new Map();
    const validatorOptions = options.validateOptions ?? {};
    const headerMode = options.headerMode || 'auto';
    let headerInspected = false;
    let selectedColumn = -1;

    try {
        for await (const record of iterateRecords(input, { format, delimiter })) {
            if (!record.text.trim()) {
                counts.blankRecords += 1;
                continue;
            }

            counts.recordsTotal += 1;
            let recordText = record.text;

            if (format === 'csv' && !headerInspected) {
                headerInspected = true;
                const isHeader = headerMode === 'always' || (headerMode === 'auto' && looksLikeEmailHeader(record.fields));
                if (isHeader) {
                    counts.headerRecordsSkipped += 1;
                    selectedColumn = resolveEmailColumn(record.fields, options.emailColumn);
                    continue;
                }
                if (Number.isInteger(options.emailColumn) || typeof options.emailColumn === 'string') {
                    selectedColumn = resolveEmailColumn(record.fields, options.emailColumn);
                }
            } else if (format === 'csv' && (Number.isInteger(options.emailColumn) || typeof options.emailColumn === 'string')) {
                if (selectedColumn < 0) {
                    selectedColumn = resolveEmailColumn(record.fields, options.emailColumn);
                }
            }

            if (format === 'csv' && selectedColumn >= 0 && Array.isArray(record.fields)) {
                recordText = record.fields[selectedColumn] ?? '';
            }

            counts.recordsChecked += 1;
            const results = evaluateLine(recordText, validatorOptions, {
                line: record.line,
                recordNumber: record.recordNumber
            });

            for (const result of results) {
                counts.itemsChecked += 1;
                if (result.valid) {
                    counts.accepted += 1;
                    acceptedWriter.append(`${result.canonical}\n`);
                    continue;
                }

                counts.rejected += 1;
                reasonCounts.set(result.reasonCode, (reasonCounts.get(result.reasonCode) || 0) + 1);
                rejectedWriter.append(
                    formatCsvRow(
                        [
                            result.recordId,
                            result.line ?? '',
                            result.recordNumber ?? '',
                            result.itemIndex,
                            '拦截',
                            result.reasonCode || '',
                            result.reasonMessage || '',
                            result.raw || '',
                            result.normalized || '',
                            result.canonical || '',
                            result.detail || ''
                        ],
                        ','
                    )
                );
            }
        }

        await Promise.all([acceptedWriter.close(), rejectedWriter.close()]);
    } catch (error) {
        acceptedStream.destroy();
        rejectedStream.destroy();
        throw error;
    }

    const durationMs = Number((performance.now() - startedAt).toFixed(3));
    const resourceUsage = process.resourceUsage();
    const memoryUsage = process.memoryUsage();
    const summary = {
        schemaVersion: 1,
        tool: 'email-list-guard',
        startedAt: startedDate.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs,
        throughputItemsPerSecond: durationMs > 0 ? Math.round((counts.itemsChecked / durationMs) * 1000) : null,
        input: {
            path: inputPathResolved,
            format,
            delimiter: delimiter === '\t' ? 'TAB' : delimiter,
            bytes: inputPathResolved ? fs.statSync(inputPathResolved).size : null
        },
        counts,
        reasonCounts: Object.fromEntries([...reasonCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
        reconciliation: {
            itemsChecked: counts.itemsChecked,
            accepted: counts.accepted,
            rejected: counts.rejected,
            balanced: counts.itemsChecked === counts.accepted + counts.rejected
        },
        policy: {
            requireDottedDomain: validatorOptions.requireDottedDomain ?? true,
            requirePublicTld: validatorOptions.requirePublicTld ?? true,
            allowDomainLiterals: validatorOptions.allowDomainLiterals ?? false,
            allowUnicodeLocal: validatorOptions.allowUnicodeLocal ?? true,
            headerMode,
            selectedColumn: selectedColumn + 1
        },
        outputs: {
            accepted: acceptedPath,
            rejected: rejectedPath,
            summary: summaryPath
        },
        memory: {
            rssBytes: memoryUsage.rss,
            heapUsedBytes: memoryUsage.heapUsed,
            heapTotalBytes: memoryUsage.heapTotal,
            maxRssKilobytesOnLinux: resourceUsage.maxRSS
        }
    };

    if (summaryPath) {
        await fs.promises.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    }

    return summary;
}
