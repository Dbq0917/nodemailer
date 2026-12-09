import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateLine, validateEmail } from './core.mjs';
import { parseCsvLine } from './csv.mjs';
import { runEmailListGuard } from './runner.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, 'cli.mjs');

const VALID_CASES = [
    ['alice@example.com', 'alice@example.com'],
    ['user.name+tag@sub-domain.example.co.uk', 'user.name+tag@sub-domain.example.co.uk'],
    ['a_b-1@mail.example.com', 'a_b-1@mail.example.com'],
    ["!#$%&'*+-/=?^_`{|}~@example.com", "!#$%&'*+-/=?^_`{|}~@example.com"],
    ['ALICE@EXAMPLE.COM', 'ALICE@example.com'],
    ['  alice@example.com  ', 'alice@example.com'],
    ['Ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ\u3000', 'Alice@example.com'],
    ['alice\u3000@example . com', 'alice@example.com'],
    ['alice@example.com.', 'alice@example.com'],
    ['用户@example.com', '用户@example.com'],
    ['用户@例子.中国', '用户@xn--fsqu00a.xn--fiqs8s'],
    ['anna@bücher.example', 'anna@xn--bcher-kva.example'],
    ['"Ada Lovelace"@example.com', '"Ada Lovelace"@example.com'],
    ['"quoted\\"user"@example.com', '"quoted\\"user"@example.com']
];

const INVALID_CASES = [
    ['plain-address', 'no-at-sign'],
    ['@example.com', 'empty-local-part'],
    ['alice@', 'empty-domain'],
    ['alice@example', 'domain-missing-dot'],
    ['alice@.com', 'domain-label-empty'],
    ['alice@example..com', 'domain-label-empty'],
    ['alice@-example.com', 'invalid-domain-label'],
    ['alice@example-.com', 'invalid-domain-label'],
    ['alice@exa mple.com', 'invalid-domain-character'],
    ['alice@example.c', 'invalid-tld'],
    ['alice@example.123', 'invalid-tld'],
    ['alice@[192.168.1.1]', 'domain-literal-not-allowed'],
    ['alice@[bad-literal]', 'domain-literal-not-allowed'],
    ['a..b@example.com', 'local-dot-boundary'],
    ['.a@example.com', 'local-dot-boundary'],
    ['a.@example.com', 'local-dot-boundary'],
    ['a@b@c.com', 'multiple-at-signs'],
    ['user@example.com\x00', 'control-character'],
    [`"unclosed@example.com`, 'unclosed-quoted-local'],
    [`${'a'.repeat(65)}@example.com`, 'local-part-too-long'],
    [`user@${'a'.repeat(64)}.com`, 'domain-label-too-long']
];

const STRICT_ASCII_CANONICAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

describe('email-list-guard core validation', () => {
    for (const [input, expected] of VALID_CASES) {
        it(`accepts legitimate address: ${input.replaceAll('\u3000', '<U+3000>')}`, () => {
            const result = validateEmail(input);
            assert.equal(result.valid, true, result.reasonCode || result.detail);
            assert.equal(result.canonical, expected);
            assert.equal(validateEmail(result.canonical).valid, true);
        });
    }

    for (const [input, expectedCode] of INVALID_CASES) {
        if (expectedCode === null) {
            continue;
        }
        it(`rejects malformed address: ${input.replaceAll('\u0000', '<NUL>')}`, () => {
            const result = validateEmail(input);
            assert.equal(result.valid, false);
            assert.equal(result.reasonCode, expectedCode);
            assert.ok(result.reasonMessage.length > 0);
        });
    }

    it('supports domain literals only when explicitly enabled', () => {
        assert.equal(validateEmail('alice@[192.168.1.1]', { allowDomainLiterals: true }).valid, true);
        assert.equal(validateEmail('alice@[IPv6:2001:db8::1]', { allowDomainLiterals: true }).valid, true);
        assert.equal(validateEmail('alice@[not-an-ip]', { allowDomainLiterals: true }).reasonCode, 'invalid-domain-literal');
    });

    it('can use the broader RFC profile for dotless hosts', () => {
        const result = validateEmail('alice@localhost', {
            requireDottedDomain: false,
            requirePublicTld: false
        });
        assert.equal(result.valid, true);
        assert.equal(result.canonical, 'alice@localhost');
    });

    it('can reject non-ASCII local parts when requested', () => {
        const result = validateEmail('用户@example.com', { allowUnicodeLocal: false });
        assert.equal(result.valid, false);
        assert.equal(result.reasonCode, 'invalid-local-character');
    });

    it('extracts one address from a display name wrapper', () => {
        const results = evaluateLine('张三 <zhangsan@example.cn>', {}, { line: 12 });
        assert.equal(results.length, 1);
        assert.equal(results[0].valid, true);
        assert.equal(results[0].canonical, 'zhangsan@example.cn');
        assert.equal(results[0].recordId, 'L12');
    });

    it('splits multiple addresses in one record and keeps item indexes', () => {
        const results = evaluateLine('alice@example.com; bob@example.org', {}, { line: 3 });
        assert.deepEqual(
            results.map(result => [result.itemIndex, result.valid, result.canonical]),
            [
                [1, true, 'alice@example.com'],
                [2, true, 'bob@example.org']
            ]
        );
    });

    it('reports a record without any address as a rejected item', () => {
        const results = evaluateLine('只写了备注，没有邮箱', {}, { line: 8 });
        assert.equal(results.length, 1);
        assert.equal(results[0].valid, false);
        assert.equal(results[0].reasonCode, 'no-email-found');
        assert.equal(results[0].line, 8);
    });

    it('never emits an ASCII canonical address that fails an independent strict shape', () => {
        const corpus = [
            'alice@example.com',
            'Alice <alice@example.com>',
            'Ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ',
            'alice@example..com',
            '@bad.com',
            'bad',
            'user@example.c',
            'a@b@c.com',
            'user@-bad.com',
            'alice@[1.2.3.4]',
            'good+tag@mail.example.co.uk'
        ];
        const accepted = [];
        for (const line of corpus) {
            for (const result of evaluateLine(line)) {
                if (result.valid) {
                    accepted.push(result.canonical);
                }
            }
        }
        assert.deepEqual(accepted, ['alice@example.com', 'alice@example.com', 'Alice@example.com', 'good+tag@mail.example.co.uk']);
        for (const address of accepted) {
            assert.match(address, STRICT_ASCII_CANONICAL);
        }
    });
});

describe('email-list-guard runner and CLI', () => {
    let directory;

    before(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'email-list-guard-test-'));
    });

    after(async () => {
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('streams a mixed list, separates outputs, and balances counts', async () => {
        const inputPath = path.join(directory, 'list.txt');
        const acceptedPath = path.join(directory, 'accepted.txt');
        const rejectedPath = path.join(directory, 'rejected.csv');
        const summaryPath = path.join(directory, 'summary.json');
        await fs.writeFile(
            inputPath,
            ['alice@example.com', '', 'Alice <bob@example.org>', 'bad-line', 'carol@example', '多　<carol@example.cn>'].join('\n') + '\n',
            'utf8'
        );

        const summary = await runEmailListGuard({ inputPath, acceptedPath, rejectedPath, summaryPath });

        assert.equal(summary.counts.recordsTotal, 5);
        assert.equal(summary.counts.blankRecords, 1);
        assert.equal(summary.counts.itemsChecked, 5);
        assert.equal(summary.counts.accepted, 3);
        assert.equal(summary.counts.rejected, 2);
        assert.equal(summary.reconciliation.balanced, true);

        const accepted = await fs.readFile(acceptedPath, 'utf8');
        assert.equal(accepted, 'alice@example.com\nbob@example.org\ncarol@example.cn\n');

        const rejectedText = (await fs.readFile(rejectedPath, 'utf8')).replace(/^\uFEFF/, '');
        const rows = rejectedText
            .trim()
            .split('\n')
            .map(line => parseCsvLine(line));
        assert.equal(rows.length, 3);
        assert.deepEqual(rows[0], [
            '记录编号',
            '原始行号',
            '记录序号',
            '候选序号',
            '判定',
            '错误代码',
            '问题说明',
            '原始内容',
            '清理后内容',
            '标准化地址',
            '详情'
        ]);
        assert.deepEqual(
            rows.slice(1).map(row => [row[1], row[5], row[7]]),
            [
                ['4', 'no-email-found', 'bad-line'],
                ['5', 'domain-missing-dot', 'carol@example']
            ]
        );

        const writtenSummary = JSON.parse(await fs.readFile(summaryPath, 'utf8'));
        assert.equal(writtenSummary.reconciliation.balanced, true);
        assert.equal(writtenSummary.counts.rejected, 2);
    });

    it('parses CSV headers, quoted commas, and a named email column', async () => {
        const inputPath = path.join(directory, 'customers.csv');
        const acceptedPath = path.join(directory, 'customers.accepted.txt');
        const rejectedPath = path.join(directory, 'customers.rejected.csv');
        const summaryPath = path.join(directory, 'customers.summary.json');
        await fs.writeFile(
            inputPath,
            ['姓名,城市,邮箱', '"张,三",上海,zhang.san@example.com', '李四,北京,lisi@example.cn', '坏行,广州,bad-email'].join('\n') + '\n',
            'utf8'
        );

        const summary = await runEmailListGuard({
            inputPath,
            acceptedPath,
            rejectedPath,
            summaryPath,
            format: 'csv',
            headerMode: 'auto',
            emailColumn: '邮箱'
        });

        assert.equal(summary.counts.headerRecordsSkipped, 1);
        assert.equal(summary.counts.accepted, 2);
        assert.equal(summary.counts.rejected, 1);
        assert.equal(summary.policy.selectedColumn, 3);
        assert.equal(await fs.readFile(acceptedPath, 'utf8'), 'zhang.san@example.com\nlisi@example.cn\n');
    });

    it('refuses output paths that would overwrite the input', async () => {
        const inputPath = path.join(directory, 'same.txt');
        await fs.writeFile(inputPath, 'a@example.com\n', 'utf8');
        await assert.rejects(
            runEmailListGuard({
                inputPath,
                acceptedPath: inputPath,
                rejectedPath: path.join(directory, 'same-rejected.csv'),
                summaryPath: path.join(directory, 'same-summary.json')
            }),
            /不能同时作为输出文件/
        );
    });

    it('runs the CLI with fail-on-rejected and stdin', () => {
        const inputPath = path.join(directory, 'cli-list.txt');
        const acceptedPath = path.join(directory, 'cli-accepted.txt');
        const rejectedPath = path.join(directory, 'cli-rejected.csv');
        const summaryPath = path.join(directory, 'cli-summary.json');
        fsSync.writeFileSync(inputPath, 'cli@example.com\nbad-record\n');

        const failed = spawnSync(
            process.execPath,
            [cliPath, inputPath, '--accepted', acceptedPath, '--rejected', rejectedPath, '--summary', summaryPath, '--fail-on-rejected'],
            { encoding: 'utf8' }
        );
        assert.equal(failed.status, 2, failed.stderr);
        assert.match(failed.stdout, /通过 1，拦截 1/);

        const passed = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
        assert.equal(passed.status, 0);
        assert.match(passed.stdout, /email-list-guard/);

        const stdinAccepted = path.join(directory, 'stdin-accepted.txt');
        const stdinRejected = path.join(directory, 'stdin-rejected.csv');
        const stdinSummary = path.join(directory, 'stdin-summary.json');
        const stdinResult = spawnSync(process.execPath, [cliPath, '--accepted', stdinAccepted, '--rejected', stdinRejected, '--summary', stdinSummary, '-q'], {
            input: 'stdin@example.com\nnot-an-email\n',
            encoding: 'utf8'
        });
        assert.equal(stdinResult.status, 0, stdinResult.stderr);
        assert.equal(fsSync.readFileSync(stdinAccepted, 'utf8'), 'stdin@example.com\n');

        const unicodeAccepted = path.join(directory, 'unicode-accepted.txt');
        const unicodeRejected = path.join(directory, 'unicode-rejected.csv');
        const unicodeSummary = path.join(directory, 'unicode-summary.json');
        const unicodeResult = spawnSync(
            process.execPath,
            [cliPath, '--no-allow-unicode-local', '--accepted', unicodeAccepted, '--rejected', unicodeRejected, '--summary', unicodeSummary, '-q'],
            { input: '用户@example.com\n', encoding: 'utf8' }
        );
        assert.equal(unicodeResult.status, 0, unicodeResult.stderr);
        assert.equal(fsSync.readFileSync(unicodeAccepted, 'utf8'), '');
        assert.match(fsSync.readFileSync(unicodeRejected, 'utf8'), /invalid-local-character/);
    });
});
