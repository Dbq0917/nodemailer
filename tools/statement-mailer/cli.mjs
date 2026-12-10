#!/usr/bin/env node

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { packageStatementBatch, restoreStatementAttachments } from '../../dist/esm/statement/index.js';

const HELP = `statement-mailer

Usage:
  node tools/statement-mailer/cli.mjs package <manifest.json> --out <dir> [options]
  node tools/statement-mailer/cli.mjs restore <message.eml> --out <dir>

Package options:
  --out <dir>              Output directory for .eml files (required)
  --max-size <bytes>       Whole-message ceiling, default 10000000
  --memory <bytes>         Batch memory budget, default 314572800
  --concurrency <number>   Requested parallel lanes, default 8
  --temp <dir>             Temporary directory, default the output directory
  --dkim-domain <domain>   DKIM signing domain
  --dkim-selector <name>   DKIM key selector
  --dkim-key <file>        PEM private key file
  --no-dkim                Package without a signature (for inspection only)
  --smtp <url>             Deliver each package through this SMTP URL
  --json                   Print machine-readable output

The manifest is either an array of statements or an object with a statements array:
  {
    "statements": [
      {
        "id": "STMT-2026-12-001",
        "from": "audit@example.com",
        "to": "customer@example.net",
        "subject": "2026 年 12 月对账单",
        "text": "请查收本月对账单。",
        "attachments": [
          { "path": "./vouchers/STMT-2026-12-001.pdf", "filename": "voucher.pdf" }
        ]
      }
    ]
  }

Attachment paths are resolved relative to the manifest file. Relative --out and --temp
paths are resolved against the current working directory.
`;

function fail(message) {
    const err = new Error(message);
    err.code = 'ECONFIG';
    throw err;
}

function parseArguments(argv) {
    const [command, input, ...rest] = argv;
    if (!command || command === '--help' || command === '-h') {
        return { command: 'help' };
    }
    if (command !== 'package' && command !== 'restore') {
        fail(`Unknown command "${command}"`);
    }
    if (!input) {
        fail(`${command} needs an input file`);
    }
    const options = { command, input, json: false };
    for (let i = 0; i < rest.length; i++) {
        const argument = rest[i];
        const readValue = () => {
            const value = rest[++i];
            if (value === undefined) {
                fail(`${argument} needs a value`);
            }
            return value;
        };
        switch (argument) {
            case '--out':
                options.outputDir = readValue();
                break;
            case '--max-size':
                options.maxMessageSize = Number(readValue());
                break;
            case '--memory':
                options.memoryLimit = Number(readValue());
                break;
            case '--concurrency':
                options.concurrency = Number(readValue());
                break;
            case '--temp':
                options.tempDir = readValue();
                break;
            case '--dkim-domain':
                options.dkimDomain = readValue();
                break;
            case '--dkim-selector':
                options.dkimSelector = readValue();
                break;
            case '--dkim-key':
                options.dkimKey = readValue();
                break;
            case '--no-dkim':
                options.noDkim = true;
                break;
            case '--smtp':
                options.smtp = readValue();
                break;
            case '--json':
                options.json = true;
                break;
            case '--help':
            case '-h':
                options.help = true;
                break;
            default:
                fail(`Unknown option "${argument}"`);
        }
    }
    if (!options.outputDir) {
        fail('--out is required');
    }
    for (const key of ['maxMessageSize', 'memoryLimit', 'concurrency']) {
        if (options[key] !== undefined && (!Number.isFinite(options[key]) || options[key] <= 0)) {
            fail(`--${key.replace(/[A-Z]/g, chr => '-' + chr.toLowerCase())} must be a positive number`);
        }
    }
    return options;
}

async function readManifest(manifestPath) {
    const absolute = path.resolve(manifestPath);
    let parsed;
    try {
        parsed = JSON.parse(await fs.readFile(absolute, 'utf8'));
    } catch (err) {
        fail(`Can not read manifest: ${err.message}`);
    }
    const statements = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.statements) ? parsed.statements : null;
    if (!statements) {
        fail('Manifest must be an array or an object with a statements array');
    }
    const base = path.dirname(absolute);
    return statements.map(statement => ({
        ...statement,
        attachments: (statement.attachments || []).map(attachment => ({
            ...attachment,
            path: path.resolve(base, attachment.path)
        }))
    }));
}

async function dkimOptions(options) {
    if (options.noDkim) {
        return undefined;
    }
    const values = [options.dkimDomain, options.dkimSelector, options.dkimKey];
    if (values.every(value => value === undefined)) {
        return undefined;
    }
    if (values.some(value => value === undefined)) {
        fail('--dkim-domain, --dkim-selector and --dkim-key have to be used together');
    }
    const privateKey = await fs.readFile(path.resolve(options.dkimKey), 'utf8');
    return {
        domainName: options.dkimDomain,
        keySelector: options.dkimSelector,
        privateKey
    };
}

async function runPackage(options) {
    const statements = await readManifest(options.input);
    const transporter = options.smtp
        ? (await import('../../dist/esm/nodemailer.js')).default.createTransport({
              url: options.smtp,
              pool: true,
              maxConnections: Math.max(1, options.concurrency || 8)
          })
        : null;
    let result;
    try {
        result = await packageStatementBatch(statements, {
            outputDir: path.resolve(options.outputDir),
            maxMessageSize: options.maxMessageSize,
            memoryLimit: options.memoryLimit,
            concurrency: options.concurrency,
            tempDir: options.tempDir ? path.resolve(options.tempDir) : undefined,
            dkim: await dkimOptions(options),
            deliver: transporter
                ? async packaged => {
                      await transporter.sendMail({
                          raw: fsSync.createReadStream(packaged.path),
                          envelope: packaged.envelope
                      });
                  }
                : undefined
        });
    } finally {
        if (transporter) {
            transporter.close();
        }
    }
    const summary = {
        statements: statements.length,
        packaged: result.packages.length,
        failed: result.failures.length,
        elapsedMs: Math.round(result.elapsedMs),
        peakRssBytes: result.peakRssBytes,
        concurrency: result.concurrency,
        packages: result.packages.map(item => ({
            id: item.id,
            path: item.path,
            size: item.size,
            sha256: item.sha256,
            messageId: item.messageId,
            attachments: item.attachments
        })),
        failures: result.failures.map(item => ({
            index: item.index,
            id: item.id,
            code: item.error.code,
            message: item.error.message
        }))
    };
    if (options.json) {
        process.stdout.write(JSON.stringify(summary) + '\n');
    } else {
        process.stdout.write(`组包 ${summary.packaged} 份，失败 ${summary.failed} 份，用时 ${summary.elapsedMs} ms，并发 ${summary.concurrency}\n`);
        for (const item of summary.packages) {
            process.stdout.write(`  ${item.id}  ${item.size} bytes  ${item.path}\n`);
        }
        for (const item of summary.failures) {
            process.stdout.write(`  ${item.id || '#' + item.index}  ${item.code || 'ERROR'}  ${item.message}\n`);
        }
    }
    if (!result.failures.length) {
        return 0;
    }
    return result.failures.every(item => item.error.code === 'EMAXSIZE') ? 3 : 2;
}

async function runRestore(options) {
    const restored = await restoreStatementAttachments(path.resolve(options.input), path.resolve(options.outputDir));
    if (options.json) {
        process.stdout.write(JSON.stringify({ restored }) + '\n');
    } else {
        process.stdout.write(`还原 ${restored.length} 个附件\n`);
        for (const item of restored) {
            process.stdout.write(`  ${item.filename}  ${item.originalSize} bytes  ${item.path}\n`);
        }
    }
    return 0;
}

async function main() {
    let options;
    try {
        options = parseArguments(process.argv.slice(2));
    } catch (err) {
        process.stderr.write(`statement-mailer: ${err.message}\n\n${HELP}`);
        return 1;
    }
    if (options.command === 'help' || options.help) {
        process.stdout.write(HELP);
        return 0;
    }
    try {
        return options.command === 'package' ? await runPackage(options) : await runRestore(options);
    } catch (err) {
        process.stderr.write(`statement-mailer: ${err.message}\n`);
        return 1;
    }
}

main()
    .then(code => {
        process.exitCode = code;
    })
    .catch(err => {
        process.stderr.write(`statement-mailer: ${err.message}\n`);
        process.exitCode = 1;
    });
