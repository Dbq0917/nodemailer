#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEmailListGuard } from './runner.mjs';

const HELP = `email-list-guard - 流式邮件名单准入闸门

用法:
  node tools/email-list-guard/cli.mjs <名单文件> [选项]
  cat list.txt | node tools/email-list-guard/cli.mjs [选项]

常用选项:
  -i, --input <path>              输入名单；也可以作为第一个位置参数
  -a, --accepted <path>           通过地址输出，每行一个标准化邮箱
  -r, --rejected <path>           拦截报告 CSV，包含行号、代码和原因
  -s, --summary <path>            计数与对账 JSON
      --format <auto|lines|csv>   输入格式，默认按扩展名判断
      --delimiter <char>          CSV 分隔符，例如 ","、";" 或 "\\t"
  -c, --column <name|index>       CSV 邮箱列名或从 1 开始的列号
      --header <auto|always|never> CSV 表头处理，默认 auto
      --allow-domain-literals      允许 user@[IPv4/IPv6]（默认拦截）
      --no-allow-unicode-local    拒绝非 ASCII 用户名（默认允许）
      --fail-on-rejected          存在拦截时以退出码 2 结束，便于流水线熔断
  -q, --quiet                     只输出最少的控制台信息
  -h, --help                       显示帮助

默认产物:
  输入 customers.txt -> customers.accepted.txt、customers.rejected.csv、customers.summary.json
  标准输入          -> ./accepted.txt、./rejected.csv、./summary.json

安全用法:
  发送程序只能读取 --accepted 产物；--rejected 仅供运营按行号修正。
`;

function defaultOutputs(inputPath) {
    if (inputPath) {
        const base = inputPath.replace(/\.[^.]+$/, '');
        return {
            acceptedPath: `${base}.accepted.txt`,
            rejectedPath: `${base}.rejected.csv`,
            summaryPath: `${base}.summary.json`
        };
    }
    return {
        acceptedPath: path.resolve('accepted.txt'),
        rejectedPath: path.resolve('rejected.csv'),
        summaryPath: path.resolve('summary.json')
    };
}

export async function main(argv = process.argv.slice(2)) {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            options: {
                input: { type: 'string', short: 'i' },
                accepted: { type: 'string', short: 'a' },
                rejected: { type: 'string', short: 'r' },
                summary: { type: 'string', short: 's' },
                format: { type: 'string' },
                delimiter: { type: 'string' },
                column: { type: 'string', short: 'c' },
                header: { type: 'string' },
                'allow-domain-literals': { type: 'boolean', default: false },
                'no-allow-domain-literals': { type: 'boolean', default: false },
                'allow-unicode-local': { type: 'boolean', default: true },
                'no-allow-unicode-local': { type: 'boolean', default: false },
                'fail-on-rejected': { type: 'boolean', default: false },
                quiet: { type: 'boolean', short: 'q', default: false },
                help: { type: 'boolean', short: 'h', default: false }
            },
            allowPositionals: true
        });
    } catch (error) {
        console.error(`参数错误: ${error.message}`);
        console.error(HELP);
        return 1;
    }

    const { values, positionals } = parsed;
    if (values.help) {
        process.stdout.write(HELP);
        return 0;
    }

    const inputPath = values.input || positionals[0] || null;
    const defaults = defaultOutputs(inputPath);
    const delimiter = values.delimiter === '\\t' ? '\t' : values.delimiter;
    const headerMode = values.header || 'auto';
    if (!['auto', 'always', 'never'].includes(headerMode)) {
        console.error(`参数错误: --header 只能是 auto、always 或 never，收到 ${headerMode}`);
        return 1;
    }
    if (values.format && !['auto', 'lines', 'csv'].includes(values.format)) {
        console.error(`参数错误: --format 只能是 auto、lines 或 csv，收到 ${values.format}`);
        return 1;
    }

    const summary = await runEmailListGuard({
        inputPath,
        acceptedPath: values.accepted || defaults.acceptedPath,
        rejectedPath: values.rejected || defaults.rejectedPath,
        summaryPath: values.summary || defaults.summaryPath,
        format: values.format || 'auto',
        delimiter: delimiter || undefined,
        column: values.column || undefined,
        headerMode,
        validateOptions: {
            allowDomainLiterals: values['allow-domain-literals'] && !values['no-allow-domain-literals'],
            allowUnicodeLocal: values['allow-unicode-local'] && !values['no-allow-unicode-local']
        }
    });

    if (!values.quiet) {
        const counts = summary.counts;
        console.log(
            `校验完成：记录 ${counts.recordsTotal} 条（空行 ${counts.blankRecords}、表头 ${counts.headerRecordsSkipped}），` +
                `地址候选 ${counts.itemsChecked} 个；通过 ${counts.accepted}，拦截 ${counts.rejected}；` +
                `耗时 ${summary.durationMs} ms，对账 ${summary.reconciliation.balanced ? '平衡' : '不平衡'}`
        );
        console.log(`通过名单: ${summary.outputs.accepted}`);
        console.log(`拦截报告: ${summary.outputs.rejected}`);
        console.log(`计数摘要: ${summary.outputs.summary}`);
        const reasonEntries = Object.entries(summary.reasonCounts);
        if (reasonEntries.length > 0) {
            console.log('拦截原因分布:');
            for (const [code, count] of reasonEntries) {
                console.log(`  ${code}: ${count}`);
            }
        }
    }

    if (values['fail-on-rejected'] && summary.counts.rejected > 0) {
        return 2;
    }
    return 0;
}

const invokedEntry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedEntry === fileURLToPath(import.meta.url)) {
    main()
        .then(exitCode => {
            process.exitCode = exitCode;
        })
        .catch(error => {
            console.error(`邮件名单校验失败: ${error?.stack || error?.message || error}`);
            process.exitCode = 1;
        });
}
