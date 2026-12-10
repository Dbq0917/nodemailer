# Statement Mailer

一个面向对账单批量投递的组包层，解决四个互相牵制的问题：

- 8 MiB 凭证经 base64 会膨胀到 10 MiB 以上。组包器先做确定性 DEFLATE，再 base64，最终按签名后的整封字节数强制限额。
- 20 份并投会把驻留推到 500 MiB 以上。附件全程流式读取，DKIM 大正文默认溢写到磁盘，并发数由内存预算收紧。
- 压缩后再签名会导致 DKIM 验不过。签名器只处理最终序列化字节，签名时压缩、MIME 编码和换行已经完成。
- 同一张账单两次组包摘要不同。日期、Message-ID、MIME boundary 和压缩参数都从账单 ID 派生，同一输入逐字节一致。

## 构建

工具使用 `dist/` 中的构建产物：

```sh
npm run build
```

## 组包

清单可以是语句数组，也可以是带 `statements` 数组的对象。附件相对路径按清单文件所在目录解析。

```json
{
    "statements": [
        {
            "id": "STMT-2026-12-001",
            "from": "audit@example.com",
            "to": "customer@example.net",
            "subject": "2026 年 12 月对账单",
            "text": "请查收本月对账单。",
            "attachments": [{ "path": "./vouchers/STMT-2026-12-001.pdf", "filename": "voucher.pdf" }]
        }
    ]
}
```

```sh
node tools/statement-mailer/cli.mjs package statements.json \
  --out out \
  --dkim-domain example.com \
  --dkim-selector statements \
  --dkim-key dkim-private.pem
```

默认整封上限为 `10,000,000` 字节，批次内存预算为 `300 MiB`，请求 8 路并发。内存预算不足时并发会自动降低，但整封限额不会放宽。

加上 `--smtp smtp://user:pass@host:587` 后，每份已签名的 `.eml` 会作为原始报文交给 SMTP 池投递。投递发生在工作者占用的并发槽内，因此投递等待也受同一内存和并发上限约束。

退出码：

- `0` 全部成功
- `2` 有账单组包失败
- `3` 失败全部因为整封超过限额
- `1` 参数、清单或 IO 错误

## 还原

```sh
node tools/statement-mailer/cli.mjs restore out/STMT-2026-12-001-<hash>.eml --out restored
```

还原过程会先做 MIME base64 解码，再按 `Content-Encoding: deflate` 解压，最后核对 `X-Original-Size` 和 `X-Original-SHA256`。任何一项不一致都会拒绝落盘，不返回可疑附件。

## 编程接口

```js
import { packageStatement, packageStatementBatch, restoreStatementAttachments } from 'nodemailer/lib/statement';

const packaged = await packageStatement(statement, {
    outputDir: './out',
    maxMessageSize: 10_000_000,
    memoryLimit: 300 * 1024 * 1024,
    dkim: { domainName, keySelector, privateKey },
    deliver: async item => {
        await transporter.sendMail({ raw: createReadStream(item.path), envelope: item.envelope });
    }
});

const restored = await restoreStatementAttachments(packaged.path, './restored');
```

`packageStatementBatch` 返回逐条结果和失败列表；单条失败不会中断整个批次。每份结果包含最终 `.eml` 的 SHA-256、Message-ID、整封大小以及每个附件的原始大小、原始 SHA-256、存储大小和存储编码。

## 合规取舍

- 体积优先：先压缩，仍然超过整封限额时返回 `EMAXSIZE`，不会把超限邮件交给投递层。
- 原样还原：收件端解压后的字节必须与原始附件一致；压缩后的传输表示不改变原始内容类型和文件名。
- 内存上限：默认 300 MiB；确有需要可把 `memoryLimit` 提到 `350 MiB`，限额不会因此放宽。
- 确定性：同一账单、同一密钥、同一构建版本组包两次，`.eml` 逐字节一致。
