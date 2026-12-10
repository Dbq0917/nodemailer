import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { packageStatementBatch, type StatementInput } from '../../../src/statement/index.js';

async function memoryScenario(directory: string): Promise<Record<string, number>> {
    const voucher = path.join(directory, 'voucher.bin');
    // Incompressible, but still below the message ceiling after base64. This keeps 20
    // messages at their full encoded size in flight instead of compressing them to nothing.
    await fs.writeFile(voucher, crypto.randomBytes(6 * 1024 * 1024));
    return runBatch(directory, 20, voucher, 6 * 1024 * 1024);
}

async function throughputScenario(directory: string): Promise<Record<string, number>> {
    const voucher = path.join(directory, 'voucher.txt');
    await fs.writeFile(voucher, Buffer.alloc(4096, 0x61));
    return runBatch(directory, 1000, voucher, 4096);
}

async function runBatch(directory: string, count: number, voucher: string, attachmentSize: number): Promise<Record<string, number>> {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const inputs: StatementInput[] = Array.from({ length: count }, (_value, index) => ({
        id: `BENCH-${index}`,
        from: 'audit@example.com',
        to: 'customer@example.net',
        subject: `Statement ${index}`,
        text: `Statement body ${index}`,
        attachments: [{ path: voucher, filename: path.basename(voucher), contentType: 'application/octet-stream' }]
    }));
    const result = await packageStatementBatch(inputs, {
        outputDir: path.join(directory, 'out'),
        dkim: { domainName: 'example.com', keySelector: 's1', privateKey: privateKeyPem },
        maxMessageSize: 10_000_000,
        memoryLimit: 300 * 1024 * 1024,
        concurrency: 8,
        deliver: async () => {
            // Stands in for the SMTP handoff so the benchmark includes the delivery slot.
        }
    });
    return {
        packages: result.packages.length,
        failures: result.failures.length,
        elapsedMs: result.elapsedMs,
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
        concurrency: result.concurrency,
        attachmentSize
    };
}

async function main(): Promise<void> {
    const mode = process.argv[2];
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), `statement-bench-${mode}-`));
    try {
        const result = mode === 'memory' ? await memoryScenario(directory) : await throughputScenario(directory);
        process.stdout.write(JSON.stringify(result));
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
