# Email List Guard

一个零依赖、流式运行的邮件名单准入闸门，用于在调用 Nodemailer 或其他投递程序之前拦截格式损坏的地址。

它解决的问题是：粘贴名单里混有姓名、全角空格、PDF 复制噪声、截断域名、重复 `@`、错误点号和空字段。工具会逐条输出判定；被拦截的记录写入 CSV 报告并带原始行号、稳定错误代码和中文原因；通过的地址单独写成纯文本名单。

## 安全边界

- 默认只把通过严格语法和营销域名策略的标准化地址写入 accepted 文件。
- 每条非空记录都会产生至少一个结果：识别到候选地址则逐个校验；没有地址则记为 `no-email-found`。
- 汇总 JSON 固定核对 `itemsChecked = accepted + rejected`，并记录每个错误代码的数量。
- 处理过程按行/CSV 记录流式读取，输出按最多 2000 行或 256 KiB 分批写入，不把十万条名单或结果数组保留在内存中。
- 本工具做的是结构和复制噪声校验，不查询 DNS/MX，也不验证邮箱是否真实存在。因此它能阻止明显格式废地址进入投递，但不能替代邮箱可用性验证或退信处理。

## 快速使用

要求 Node.js 20 或更高版本。

```sh
node tools/email-list-guard/cli.mjs tools/email-list-guard/fixtures/sample-list.txt
```

输入为 `sample-list.txt` 时，默认在同目录生成：

- `sample-list.accepted.txt`：可交给发送程序的地址，每行一个。
- `sample-list.rejected.csv`：运营修正表，含 BOM，可用 Excel 直接打开。
- `sample-list.summary.json`：输入、通过、拦截、原因分布、耗时和内存摘要。

显式指定产物：

```sh
node tools/email-list-guard/cli.mjs customers.txt \
  --accepted out/accepted.txt \
  --rejected out/rejected.csv \
  --summary out/summary.json
```

处理 CSV 表格并指定邮箱列：

```sh
node tools/email-list-guard/cli.mjs tools/email-list-guard/fixtures/customers.csv \
  --column 邮箱
```

也支持列号：

```sh
node tools/email-list-guard/cli.mjs customers.csv --column 3
```

从标准输入读取：

```sh
cat list.txt | node tools/email-list-guard/cli.mjs \
  --accepted accepted.txt \
  --rejected rejected.csv \
  --summary summary.json
```

接入流水线时，可让存在拦截记录的批次以退出码 `2` 熔断：

```sh
node tools/email-list-guard/cli.mjs list.txt --fail-on-rejected
# 0 = 处理成功且没有拦截；2 = 处理成功但存在拦截；1 = 参数或 IO 错误
```

发送程序只应读取 `--accepted` 指向的文件。不要把 `rejected.csv` 或原始名单直接送入投递队列。

## 判定规则

默认营销档位采用保守策略：

- 支持普通 ASCII 邮箱、`+tag`、多级子域名、常见允许的本地部分符号。
- 支持 `Name <user@example.com>`、无尖括号姓名包裹、一行多个用 `,`、`;`、中文标点分隔的地址。
- 对 PDF 复制噪声做安全修复：NFKC 兼容归一化、全角字母/`@`/点号转换、U+3000 和零宽字符清理、`@` 与域名点号附近空白清理、外围空白和尾部复制标点清理。
- 支持国际化域名，例如 `用户@例子.中国` 会输出 `用户@xn--fsqu00a.xn--fiqs8s`。
- 默认要求域名至少有两个标签，且顶级域名是至少两个字母的公网后缀或 Punycode 后缀；因此 `user@example`、`user@example.c`、`user@example.123` 会被拦截。
- 默认拒绝 IP 字面量，例如 `user@[192.168.1.1]`；内部场景可加 `--allow-domain-literals`。
- 本地部分最长 64 字节，整个地址最长 254 字节，域名标签最长 63 字节、域名最长 253 字节。
- 点号不能位于本地部分开头、结尾或连续出现；域名标签不能以连字符开头或结尾。

常见错误代码包括：

| 代码                                       | 含义                         |
| ------------------------------------------ | ---------------------------- |
| `no-email-found`                           | 整行没有可识别邮箱           |
| `no-at-sign`                               | 候选内容缺少 `@`             |
| `empty-local-part`                         | `@` 前用户名为空             |
| `empty-domain`                             | `@` 后域名为空               |
| `multiple-at-signs`                        | 同一候选包含多个 `@`         |
| `domain-missing-dot`                       | 域名没有点号                 |
| `domain-label-empty`                       | 域名有连续点号或首尾点号     |
| `domain-label-too-long`                    | 单个域名标签超过 63 字节     |
| `invalid-domain-label`                     | 域名标签字符或连字符位置非法 |
| `invalid-tld`                              | 顶级域名不符合公网后缀要求   |
| `invalid-local-character`                  | 用户名含非法字符             |
| `local-dot-boundary`                       | 用户名点号位置非法           |
| `domain-literal-not-allowed`               | 默认策略不接受 IP 字面量     |
| `control-character`                        | 含 NUL、换行或其他控制字符   |
| `address-too-long` / `local-part-too-long` | 超过长度限制                 |

完整中文说明写入 `rejected.csv` 的“问题说明”列；`reasonCounts` 位于 summary JSON。

## 编程接口

```js
import { validateEmail, evaluateLine, runEmailListGuard } from './tools/email-list-guard/index.mjs';

validateEmail('alice@example.com');
// { valid: true, canonical: 'alice@example.com' }

evaluateLine('Alice <alice@example.com>');
// 整行记录会先提取候选，再返回带行号上下文的判定结果。

const summary = await runEmailListGuard({
    inputPath: './customers.txt',
    acceptedPath: './accepted.txt',
    rejectedPath: './rejected.csv',
    summaryPath: './summary.json'
});

console.log(summary.counts, summary.reconciliation);
```

`validateEmail(value, options)` 支持：

- `requireDottedDomain`（默认 `true`）
- `requirePublicTld`（默认 `true`）
- `allowDomainLiterals`（默认 `false`）
- `allowUnicodeLocal`（默认 `true`）

## 测试与性能

运行测试：

```sh
node --test tools/email-list-guard/email-guard.test.mjs
```

生成 100,000 条混合记录并跑三轮基准：

```sh
node tools/email-list-guard/benchmark.mjs 100000 3
```

基准数据约 2.65 MiB，包含普通地址、姓名包裹、全角复制噪声和五类废地址；脚本会核对 accepted/rejected 文件行数与 summary 计数。在 Node.js 24、当前共享开发机空闲时，过滤阶段通常约 0.41-0.45 秒，端到端进程约 0.45-0.55 秒；机器上其他高 CPU 任务会造成抖动，脚本默认以 1000 ms 作为失败阈值，可用 `EMAIL_GUARD_LIMIT_MS` 调整。

## 建议的运营流程

1. 运营导出 CSV 或粘贴名单，保留原始文件。
2. 运行 guard，查看 summary 的总数和原因分布。
3. 把 `rejected.csv` 按“原始行号”退回数据提供方修正。
4. 发送程序只读取 `accepted.txt`，并在发送后继续处理真实 SMTP 退信。
5. 对高价值批次可再接 DNS/MX、一次性邮箱域名和 SMTP 探测，形成第二层验证。
