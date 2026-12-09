import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(here, '..', '..');
const cliPath = path.join(here, 'cli.mjs');
const count = Number(process.argv[2] || 100000);
const iterations = Number(process.argv[3] || 3);
const limitMs = Number(process.env.EMAIL_GUARD_LIMIT_MS || 1000);

const domains = ['example.com', 'example.cn', 'mail.example.co.uk', '163.com', 'qq.com', 'outlook.com', 'gmail.com'];

function buildBenchmarkFile(filePath, total) {
    fs.writeFileSync(filePath, '');
    let buffer = [];
    const flush = () => {
        fs.appendFileSync(filePath, buffer.join(''));
        buffer = [];
    };

    for (let index = 0; index < total; index += 1) {
        const domain = domains[index % domains.length];
        const kind = index % 20;
        let line;

        if (kind < 10) {
            line = `user${index}@${domain}\n`;
        } else if (kind < 13) {
            line = `运营客户 ${index} <user${index}@${domain}>\n`;
        } else if (kind < 15) {
            line = `Ｕｓｅｒ${index}＠ｅｘａｍｐｌｅ．ｃｏｍ\u3000\n`;
        } else if (kind === 15) {
            line = `bad-record-${index}\n`;
        } else if (kind === 16) {
            line = `user${index}@example\n`;
        } else if (kind === 17) {
            line = `user${index}@example..com\n`;
        } else if (kind === 18) {
            line = `user${index}@example.c\n`;
        } else {
            line = `user${index}@-bad-domain.com\n`;
        }

        buffer.push(line);
        if (buffer.length >= 5000) {
            flush();
        }
    }
    flush();
}

function countNonEmptyLines(filePath) {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.split('\n').filter(line => line.length > 0).length;
}

const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'email-list-guard-bench-'));
const inputPath = path.join(workDirectory, 'mixed-list.txt');
buildBenchmarkFile(inputPath, count);
const inputBytes = fs.statSync(inputPath).size;

console.log(`Benchmark input: ${inputPath}`);
console.log(`Records: ${count}; input size: ${(inputBytes / 1024 / 1024).toFixed(2)} MB; iterations: ${iterations}`);
console.log('iteration | wall ms | guard ms | items/s | accepted | rejected | balanced | max RSS MiB | output rows');

let slowestGuard = 0;
let worstWall = 0;

for (let iteration = 1; iteration <= iterations; iteration += 1) {
    const acceptedPath = path.join(workDirectory, `accepted-${iteration}.txt`);
    const rejectedPath = path.join(workDirectory, `rejected-${iteration}.csv`);
    const summaryPath = path.join(workDirectory, `summary-${iteration}.json`);

    const wallStarted = performance.now();
    const result = spawnSync(
        process.execPath,
        [cliPath, inputPath, '--accepted', acceptedPath, '--rejected', rejectedPath, '--summary', summaryPath, '--quiet'],
        { encoding: 'utf8', timeout: 60000, cwd: repositoryRoot }
    );
    const wallMs = performance.now() - wallStarted;

    if (result.status !== 0) {
        console.error(result.stdout);
        console.error(result.stderr);
        throw new Error(`benchmark CLI failed with status ${result.status}`);
    }

    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    const acceptedRows = countNonEmptyLines(acceptedPath);
    const rejectedRows = countNonEmptyLines(rejectedPath) - 1;
    const maxRssMiB = (summary.memory.maxRssKilobytesOnLinux / 1024).toFixed(1);
    slowestGuard = Math.max(slowestGuard, summary.durationMs);
    worstWall = Math.max(worstWall, wallMs);

    console.log(
        `${iteration} | ${wallMs.toFixed(1)} | ${summary.durationMs.toFixed(1)} | ${summary.throughputItemsPerSecond} | ` +
            `${summary.counts.accepted} | ${summary.counts.rejected} | ${summary.reconciliation.balanced} | ${maxRssMiB} | ` +
            `${acceptedRows}/${rejectedRows}`
    );

    if (!summary.reconciliation.balanced || acceptedRows !== summary.counts.accepted || rejectedRows !== summary.counts.rejected) {
        throw new Error('output row counts do not match summary counts');
    }
}

console.log(`Worst guard duration: ${slowestGuard.toFixed(3)} ms; worst end-to-end wall: ${worstWall.toFixed(1)} ms; limit: ${limitMs} ms`);
if (slowestGuard > limitMs) {
    console.error(`PERFORMANCE_FAIL: ${count} records took ${slowestGuard.toFixed(3)} ms, above ${limitMs} ms`);
    process.exitCode = 1;
} else {
    console.log('PERFORMANCE_OK');
}

console.log(`Temporary benchmark directory retained: ${workDirectory}`);
