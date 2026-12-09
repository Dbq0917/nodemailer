export function csvEscape(value, delimiter = ',') {
    const text = value === null || value === undefined ? '' : String(value);
    if (text.includes('"') || text.includes(delimiter) || text.includes('\n') || text.includes('\r')) {
        return `"${text.replaceAll('"', '""')}"`;
    }
    return text;
}

export function formatCsvRow(values, delimiter = ',') {
    return values.map(value => csvEscape(value, delimiter)).join(delimiter) + '\n';
}

export function parseCsvLine(line, delimiter = ',') {
    const fields = [];
    let field = '';
    let inQuotes = false;

    for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if (inQuotes) {
            if (char === '"') {
                if (line[index + 1] === '"') {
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
        } else if (char === delimiter) {
            fields.push(field);
            field = '';
        } else {
            field += char;
        }
    }
    fields.push(field);
    return fields;
}
