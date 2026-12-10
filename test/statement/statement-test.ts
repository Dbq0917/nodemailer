import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { packageStatement, packageStatementBatch, restoreStatementAttachments, type StatementInput } from '../../src/statement/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const childPath = path.join(__dirname, 'fixtures', 'bench-child.ts');
const cliPath = path.resolve(__dirname, '..', '..', 'tools', 'statement-mailer', 'cli.mjs');
const builtModule = path.resolve(__dirname, '..', '..', 'dist', 'esm', 'statement', 'index.js');

const mailauthEngine = String(createRequire(import.meta.url)('mailauth/package.json').engines?.node || '').match(/(\d+)\.(\d+)\.(\d+)/);
const nodeVersion = process.versions.node.split('.').map(Number);
const mailauthSupported =
    !mailauthEngine ||
    nodeVersion[0] > Number(mailauthEngine[1]) ||
    (nodeVersion[0] === Number(mailauthEngine[1]) &&
        (nodeVersion[1] > Number(mailauthEngine[2]) || (nodeVersion[1] === Number(mailauthEngine[2]) && nodeVersion[2] >= Number(mailauthEngine[3]))));

describe('Statement packaging', { timeout: 180 * 1000 }, () => {
    let directory: string;
    let compressible: string;
    let incompressible: string;
    let privateKey: string;
    let publicKey: crypto.KeyObject;
    let statement: StatementInput;
    let packaged: Awaited<ReturnType<typeof packageStatement>>;

    before(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'statement-test-'));
        compressible = path.join(directory, 'voucher.bin');
        incompressible = path.join(directory, 'random.bin');

        const pattern = Buffer.from('STATEMENT VOUCHER ACCOUNT 6222 0000 0000 1234 AMOUNT 1,234.56\n');
        const chunks: Buffer[] = [];
        let size = 0;
        while (size < 8 * 1024 * 1024) {
            chunks.push(pattern);
            size += pattern.length;
        }
        await fs.writeFile(compressible, Buffer.concat(chunks, 8 * 1024 * 1024));
        await fs.writeFile(incompressible, crypto.randomBytes(8 * 1024 * 1024));

        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
        publicKey = keys.publicKey;

        statement = {
            id: 'STMT-2026-12-11-0001',
            from: 'audit@example.com',
            to: 'customer@example.net',
            subject: '2026 年 12 月对账单',
            text: '请查收本月对账单。',
            html: '<p>请查收本月对账单。</p>',
            attachments: [{ path: compressible, filename: 'voucher.bin', contentType: 'application/octet-stream' }]
        };
        packaged = await packageStatement(statement, {
            outputDir: path.join(directory, 'initial'),
            dkim: { domainName: 'example.com', keySelector: 's1', privateKey },
            maxMessageSize: 10_000_000
        });
    });

    after(async () => {
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('keeps an 8 MiB voucher under the whole-message limit and restores it byte for byte', async () => {
        assert.ok(packaged.size <= 10_000_000, `message is ${packaged.size} bytes`);
        assert.equal(packaged.attachments.length, 1);
        assert.equal(packaged.attachments[0].encoding, 'deflate');
        assert.equal(packaged.attachments[0].originalSize, 8 * 1024 * 1024);
        assert.ok(packaged.attachments[0].storedSize < packaged.attachments[0].originalSize);

        const restored = await restoreStatementAttachments(packaged.path, path.join(directory, 'restored'));
        assert.equal(restored.length, 1);
        assert.equal(restored[0].filename, 'voucher.bin');
        assert.equal(restored[0].storedSize, packaged.attachments[0].storedSize);
        assert.equal(restored[0].originalSha256, packaged.attachments[0].originalSha256);
        assert.deepEqual(await fs.readFile(restored[0].path), await fs.readFile(compressible));
    });

    it('signs the final compressed and encoded bytes', { skip: !mailauthSupported }, async () => {
        const { dkimVerify } = await import('mailauth/lib/dkim/verify');
        const record = 'v=DKIM1; k=rsa; p=' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const result = await dkimVerify(await fs.readFile(packaged.path), {
            resolver: async () => [record]
        });
        assert.equal(result.results.length, 1);
        assert.equal(result.results[0].status.result, 'pass');
    });

    it('builds byte-identical packages for the same statement', async () => {
        const options = {
            outputDir: path.join(directory, 'deterministic-b'),
            dkim: { domainName: 'example.com', keySelector: 's1', privateKey },
            maxMessageSize: 10_000_000
        };
        const second = await packageStatement(statement, options);
        assert.equal(second.sha256, packaged.sha256);
        assert.equal(second.messageId, packaged.messageId);
        assert.deepEqual(await fs.readFile(second.path), await fs.readFile(packaged.path));
    });

    it('fails closed when an incompressible attachment can not fit the limit', async () => {
        const outputDir = path.join(directory, 'too-large');
        await assert.rejects(
            packageStatement(
                {
                    ...statement,
                    id: 'STMT-TOO-LARGE',
                    attachments: [{ path: incompressible, filename: 'random.bin' }]
                },
                { outputDir, maxMessageSize: 10_000_000 }
            ),
            (err: any) => err.code === 'EMAXSIZE' && err.limit === 10_000_000 && err.actualSize > 10_000_000
        );
        assert.deepEqual(await fs.readdir(outputDir), []);
    });

    it('rejects a package whose attachment metadata was changed', async () => {
        const tampered = path.join(directory, 'tampered.eml');
        const message = await fs.readFile(packaged.path, 'latin1');
        await fs.writeFile(tampered, message.replace(packaged.attachments[0].originalSha256, '0'.repeat(64)), 'latin1');
        await assert.rejects(restoreStatementAttachments(tampered, path.join(directory, 'tampered-out')), /SHA-256/);
    });

    it('keeps attachments with the same filename separate when restoring', async () => {
        const first = path.join(directory, 'first.bin');
        const second = path.join(directory, 'second.bin');
        await fs.writeFile(first, 'first');
        await fs.writeFile(second, 'second');
        const packaged = await packageStatement(
            {
                ...statement,
                id: 'STMT-DUPLICATE-NAMES',
                attachments: [
                    { path: first, filename: 'voucher.bin' },
                    { path: second, filename: 'voucher.bin' }
                ]
            },
            { outputDir: path.join(directory, 'duplicate-names') }
        );
        const restored = await restoreStatementAttachments(packaged.path, path.join(directory, 'duplicate-names-out'));
        assert.deepEqual(
            restored.map(item => item.filename),
            ['voucher.bin', 'voucher-2.bin']
        );
        assert.deepEqual(await Promise.all(restored.map(item => fs.readFile(item.path, 'utf8'))), ['first', 'second']);
    });

    it('reports a bad statement without stopping the rest of the batch', async () => {
        let delivered = 0;
        const result = await packageStatementBatch(
            [
                { ...statement, id: 'BATCH-OK' },
                { ...statement, id: 'BATCH-BAD', attachments: [{ path: path.join(directory, 'missing.bin') }] }
            ],
            {
                outputDir: path.join(directory, 'batch'),
                maxMessageSize: 10_000_000,
                deliver: async () => {
                    delivered++;
                }
            }
        );
        assert.equal(result.packages.length, 1);
        assert.equal(result.packages[0].id, 'BATCH-OK');
        assert.equal(result.failures.length, 1);
        assert.equal(result.failures[0].id, 'BATCH-BAD');
        assert.equal((result.failures[0].error as any).code, 'EATTACHMENT');
        assert.equal(delivered, 1);
    });

    it('reduces concurrency to the memory budget', async () => {
        const result = await packageStatementBatch(
            [
                { ...statement, id: 'LOW-MEMORY-1' },
                { ...statement, id: 'LOW-MEMORY-2' }
            ],
            {
                outputDir: path.join(directory, 'low-memory'),
                maxMessageSize: 10_000_000,
                memoryLimit: 40 * 1024 * 1024,
                concurrency: 8
            }
        );
        assert.equal(result.failures.length, 0);
        assert.equal(result.concurrency, 1);
    });

    it('keeps 20 concurrent 6 MiB incompressible statements under 300 MiB resident', () => {
        const child = spawnSync(process.execPath, ['--import', 'tsx', childPath, 'memory'], {
            cwd: path.resolve(__dirname, '..', '..'),
            encoding: 'utf8',
            timeout: 120 * 1000
        });
        assert.equal(child.status, 0, child.stderr);
        const result = JSON.parse(child.stdout) as { packages: number; failures: number; maxRssBytes: number; concurrency: number };
        assert.equal(result.packages, 20);
        assert.equal(result.failures, 0);
        assert.ok(result.concurrency >= 2);
        assert.ok(result.maxRssBytes <= 300 * 1024 * 1024, `peak RSS ${Math.round(result.maxRssBytes / 1024 / 1024)} MiB`);
    });

    it('packages and signs 1000 statements in under 25 seconds', () => {
        const child = spawnSync(process.execPath, ['--import', 'tsx', childPath, 'throughput'], {
            cwd: path.resolve(__dirname, '..', '..'),
            encoding: 'utf8',
            timeout: 120 * 1000
        });
        assert.equal(child.status, 0, child.stderr);
        const result = JSON.parse(child.stdout) as { packages: number; failures: number; elapsedMs: number };
        assert.equal(result.packages, 1000);
        assert.equal(result.failures, 0);
        assert.ok(result.elapsedMs < 25 * 1000, `batch took ${Math.round(result.elapsedMs)} ms`);
    });

    it('packages and restores through the CLI', { skip: !existsSync(builtModule) }, async () => {
        const cliDirectory = path.join(directory, 'cli');
        await fs.mkdir(cliDirectory, { recursive: true });
        const attachment = path.join(cliDirectory, 'voucher.txt');
        await fs.writeFile(attachment, 'cli voucher\n'.repeat(1000));
        const manifest = path.join(cliDirectory, 'manifest.json');
        await fs.writeFile(
            manifest,
            JSON.stringify({
                statements: [
                    {
                        id: 'CLI-1',
                        from: 'audit@example.com',
                        to: 'customer@example.net',
                        subject: 'CLI statement',
                        text: 'body',
                        attachments: [{ path: './voucher.txt', filename: 'voucher.txt' }]
                    }
                ]
            })
        );
        const packaged = spawnSync(process.execPath, [cliPath, 'package', manifest, '--out', path.join(cliDirectory, 'out'), '--no-dkim', '--json'], {
            cwd: path.resolve(__dirname, '..', '..'),
            encoding: 'utf8'
        });
        assert.equal(packaged.status, 0, packaged.stderr);
        const summary = JSON.parse(packaged.stdout) as { packages: Array<{ path: string }> };
        assert.equal(summary.packages.length, 1);
        const restored = spawnSync(process.execPath, [cliPath, 'restore', summary.packages[0].path, '--out', path.join(cliDirectory, 'restored'), '--json'], {
            cwd: path.resolve(__dirname, '..', '..'),
            encoding: 'utf8'
        });
        assert.equal(restored.status, 0, restored.stderr);
        const restoredSummary = JSON.parse(restored.stdout) as { restored: Array<{ path: string }> };
        assert.equal(restoredSummary.restored.length, 1);
        assert.deepEqual(await fs.readFile(restoredSummary.restored[0].path), await fs.readFile(attachment));
    });
});
