import readline from 'node:readline';

function consumeCompleteCsv(input, delimiter) {
    const records = [];
    const fields = [];
    let field = '';
    let inQuotes = false;
    let recordStart = 0;

    for (let index = 0; index < input.length; index += 1) {
        const char = input[index];

        if (inQuotes) {
            if (char === '"') {
                if (input[index + 1] === '"') {
                    field += '"';
                    index += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                field += char;
            }
            continue;
        }

        if (char === '"') {
            inQuotes = true;
            continue;
        }
        if (char === delimiter) {
            fields.push(field);
            field = '';
            continue;
        }
        if (char === '\n' || char === '\r') {
            fields.push(field);
            records.push({ fields: fields.slice() });
            fields.length = 0;
            field = '';
            if (char === '\r' && input[index + 1] === '\n') {
                index += 1;
            }
            recordStart = index + 1;
            continue;
        }

        field += char;
    }

    return { records, rest: input.slice(recordStart) };
}

export async function* iterateRecords(input, options = {}) {
    const format = options.format || 'lines';
    const delimiter = options.delimiter || ',';
    const reader = readline.createInterface({ input, crlfDelay: Infinity });

    if (format === 'lines') {
        let lineNumber = 0;
        for await (const text of reader) {
            lineNumber += 1;
            yield { text, line: lineNumber, recordNumber: lineNumber, fields: null };
        }
        return;
    }

    let buffer = '';
    let bufferStartLine = 0;
    let physicalLine = 0;
    let recordNumber = 0;

    for await (const line of reader) {
        physicalLine += 1;
        if (buffer === '') {
            bufferStartLine = physicalLine;
        }
        buffer += `${line}\n`;

        const consumed = consumeCompleteCsv(buffer, delimiter);
        for (const record of consumed.records) {
            recordNumber += 1;
            yield {
                text: record.fields.join(' '),
                line: bufferStartLine,
                recordNumber,
                fields: record.fields
            };
        }
        buffer = consumed.rest;
    }

    if (buffer.trim() !== '') {
        const finalRecords = consumeCompleteCsv(`${buffer}\n`, delimiter);
        for (const record of finalRecords.records) {
            recordNumber += 1;
            yield {
                text: record.fields.join(' '),
                line: bufferStartLine || physicalLine,
                recordNumber,
                fields: record.fields
            };
        }
    }
}

export function detectDelimiter(text) {
    const candidates = [',', '\t', ';', '|'];
    let best = ',';
    let bestCount = 0;
    for (const candidate of candidates) {
        const count = text.split(candidate).length - 1;
        if (count > bestCount) {
            best = candidate;
            bestCount = count;
        }
    }
    return best;
}
