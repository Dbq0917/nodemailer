import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

export const REASON_CODE = Object.freeze({
    EMPTY: 'empty',
    NO_AT_SIGN: 'no-at-sign',
    EMPTY_LOCAL_PART: 'empty-local-part',
    EMPTY_DOMAIN: 'empty-domain',
    MULTIPLE_AT_SIGNS: 'multiple-at-signs',
    CONTROL_CHARACTER: 'control-character',
    ADDRESS_TOO_LONG: 'address-too-long',
    LOCAL_PART_TOO_LONG: 'local-part-too-long',
    LOCAL_DOT_BOUNDARY: 'local-dot-boundary',
    INVALID_LOCAL_CHARACTER: 'invalid-local-character',
    UNCLOSED_QUOTED_LOCAL: 'unclosed-quoted-local',
    INVALID_QUOTED_LOCAL: 'invalid-quoted-local',
    DOMAIN_TOO_LONG: 'domain-too-long',
    DOMAIN_MISSING_DOT: 'domain-missing-dot',
    DOMAIN_LABEL_EMPTY: 'domain-label-empty',
    DOMAIN_LABEL_TOO_LONG: 'domain-label-too-long',
    INVALID_DOMAIN_LABEL: 'invalid-domain-label',
    INVALID_DOMAIN_CHARACTER: 'invalid-domain-character',
    INVALID_UNICODE_DOMAIN: 'invalid-unicode-domain',
    INVALID_TLD: 'invalid-tld',
    DOMAIN_LITERAL_NOT_ALLOWED: 'domain-literal-not-allowed',
    INVALID_DOMAIN_LITERAL: 'invalid-domain-literal',
    NO_EMAIL_FOUND: 'no-email-found'
});

export const REASON_MESSAGE = Object.freeze({
    [REASON_CODE.EMPTY]: '地址为空',
    [REASON_CODE.NO_AT_SIGN]: '缺少 @，不是邮箱地址',
    [REASON_CODE.EMPTY_LOCAL_PART]: '@ 前没有用户名',
    [REASON_CODE.EMPTY_DOMAIN]: '@ 后没有域名',
    [REASON_CODE.MULTIPLE_AT_SIGNS]: '包含多个 @，地址边界不明确',
    [REASON_CODE.CONTROL_CHARACTER]: '包含换行、制表符或其他控制字符',
    [REASON_CODE.ADDRESS_TOO_LONG]: '地址总长度超过 254 字节',
    [REASON_CODE.LOCAL_PART_TOO_LONG]: '用户名超过 64 字节',
    [REASON_CODE.LOCAL_DOT_BOUNDARY]: '用户名的点号位于开头、结尾或连续出现',
    [REASON_CODE.INVALID_LOCAL_CHARACTER]: '用户名包含不允许的字符',
    [REASON_CODE.UNCLOSED_QUOTED_LOCAL]: '带引号的用户名没有闭合',
    [REASON_CODE.INVALID_QUOTED_LOCAL]: '带引号的用户名语法不正确',
    [REASON_CODE.DOMAIN_TOO_LONG]: '域名超过 253 字节',
    [REASON_CODE.DOMAIN_MISSING_DOT]: '域名缺少点号，不像可投递的公网邮箱',
    [REASON_CODE.DOMAIN_LABEL_EMPTY]: '域名中存在空标签，例如连续点号或首尾点号',
    [REASON_CODE.DOMAIN_LABEL_TOO_LONG]: '域名标签超过 63 字节',
    [REASON_CODE.INVALID_DOMAIN_LABEL]: '域名标签只能包含字母、数字和连字符，且连字符不能在首尾',
    [REASON_CODE.INVALID_DOMAIN_CHARACTER]: '域名包含空格或非法字符',
    [REASON_CODE.INVALID_UNICODE_DOMAIN]: '国际化域名无法转换为合法的 Punycode',
    [REASON_CODE.INVALID_TLD]: '顶级域名不是至少两个字母的公网域名后缀',
    [REASON_CODE.DOMAIN_LITERAL_NOT_ALLOWED]: '营销名单默认不接受 IP 字面量域名',
    [REASON_CODE.INVALID_DOMAIN_LITERAL]: 'IP 字面量域名格式不正确',
    [REASON_CODE.NO_EMAIL_FOUND]: '这一条记录中没有可识别的邮箱地址'
});

const INVISIBLE_FORMAT_CHARS = /[​-‏‪-‮⁠﻿]/g;
const TRAILING_COPY_PUNCTUATION = /[.,;:!?，。；：！？、]+$/;
const ATEXT_ASCII = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+-/=?^_`{|}~".split(''));
const RECORD_DELIMITERS = new Set([...' \t\n\r\f\v,;:', ...'，；、<>()「」『』（）【】《》']);

function byteLength(value) {
    return Buffer.byteLength(value, 'utf8');
}

function reason(code, detail = '') {
    return {
        valid: false,
        reasonCode: code,
        reasonMessage: REASON_MESSAGE[code] || code,
        detail
    };
}

function repairStructuralWhitespace(text) {
    let output = '';
    let inQuotes = false;
    let escaped = false;

    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];

        if (inQuotes) {
            output += char;
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                inQuotes = false;
            }
            continue;
        }

        if (char === '"') {
            inQuotes = true;
            output += char;
            continue;
        }

        if (/\s/.test(char)) {
            let end = index + 1;
            while (end < text.length && /\s/.test(text[end])) {
                end += 1;
            }
            const previous = output.charAt(output.length - 1);
            const next = text.charAt(end);
            if (previous === '@' || previous === '.' || next === '@' || next === '.') {
                index = end - 1;
                continue;
            }
            output += ' ';
            index = end - 1;
            continue;
        }

        output += char;
    }

    return output;
}

export function normalizeCopyText(value) {
    const normalized = String(value ?? '')
        .normalize('NFKC')
        .replace(INVISIBLE_FORMAT_CHARS, '')
        .replace(/([A-Za-z0-9])\u3002(?=[A-Za-z0-9])/g, '$1.');
    return repairStructuralWhitespace(normalized).replace(/\s+/g, ' ').trim();
}

function prepareCandidate(raw) {
    const normalized = String(raw ?? '')
        .normalize('NFKC')
        .replace(INVISIBLE_FORMAT_CHARS, '')
        .replace(/([A-Za-z0-9])\u3002(?=[A-Za-z0-9])/g, '$1.');
    return repairStructuralWhitespace(normalized).replace(/\s+/g, ' ').trim().replace(TRAILING_COPY_PUNCTUATION, '');
}

export function tokenizeRecord(record) {
    const text = normalizeCopyText(record);
    const tokens = [];
    let token = '';
    let inQuotes = false;
    let inDomainLiteral = false;
    let escaped = false;

    for (const char of text) {
        if (inQuotes) {
            token += char;
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                inQuotes = false;
            }
            continue;
        }

        if (char === '[') {
            inDomainLiteral = true;
            token += char;
            continue;
        }
        if (char === ']') {
            inDomainLiteral = false;
            token += char;
            continue;
        }

        if (inDomainLiteral) {
            token += char;
            continue;
        }

        if (char === '"') {
            inQuotes = true;
            token += char;
            continue;
        }

        if (RECORD_DELIMITERS.has(char)) {
            if (token) {
                tokens.push(token);
                token = '';
            }
            continue;
        }

        token += char;
    }

    if (token) {
        tokens.push(token);
    }

    return tokens.filter(candidate => candidate.includes('@'));
}

export function extractCandidates(record) {
    return tokenizeRecord(record).map((raw, index) => ({ raw, itemIndex: index + 1 }));
}

function splitMailbox(value) {
    if (value.startsWith('"')) {
        let index = 1;
        let escaped = false;
        for (; index < value.length; index += 1) {
            const char = value[index];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === '\\') {
                escaped = true;
                continue;
            }
            if (char === '"') {
                index += 1;
                break;
            }
        }

        if (index >= value.length || value[index] !== '@') {
            return { ok: false, code: REASON_CODE.UNCLOSED_QUOTED_LOCAL };
        }

        const domain = value.slice(index + 1);
        if (!domain) {
            return { ok: false, code: REASON_CODE.EMPTY_DOMAIN };
        }
        return { ok: true, local: value.slice(0, index), domain, quotedLocal: true };
    }

    const atIndex = value.indexOf('@');
    if (atIndex === -1) {
        return { ok: false, code: REASON_CODE.NO_AT_SIGN };
    }
    if (atIndex === 0) {
        return { ok: false, code: REASON_CODE.EMPTY_LOCAL_PART };
    }

    const domain = value.slice(atIndex + 1);
    if (domain.includes('@')) {
        return { ok: false, code: REASON_CODE.MULTIPLE_AT_SIGNS };
    }
    if (!domain) {
        return { ok: false, code: REASON_CODE.EMPTY_DOMAIN };
    }

    return { ok: true, local: value.slice(0, atIndex), domain, quotedLocal: false };
}

function isAllowedLocalCharacter(char, options) {
    const codePoint = char.codePointAt(0);
    if (codePoint <= 0x7f) {
        return ATEXT_ASCII.has(char);
    }
    return options.allowUnicodeLocal && /[\p{L}\p{M}\p{N}]/u.test(char);
}

function validateDotLocal(local, options) {
    let atStart = true;
    let previousDot = false;

    for (const char of local) {
        if (char === '.') {
            if (atStart || previousDot) {
                return reason(REASON_CODE.LOCAL_DOT_BOUNDARY, `near "${char}"`);
            }
            previousDot = true;
            atStart = false;
            continue;
        }

        atStart = false;
        previousDot = false;
        if (!isAllowedLocalCharacter(char, options)) {
            return reason(REASON_CODE.INVALID_LOCAL_CHARACTER, `unexpected character U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
        }
    }

    if (local.endsWith('.')) {
        return reason(REASON_CODE.LOCAL_DOT_BOUNDARY);
    }
    return null;
}

function validateQuotedLocal(local) {
    if (!local.startsWith('"') || !local.endsWith('"') || local.length < 2) {
        return reason(REASON_CODE.INVALID_QUOTED_LOCAL);
    }

    let index = 1;
    while (index < local.length - 1) {
        const char = local[index];
        if (char === '\\') {
            const escapedChar = local[index + 1];
            if (escapedChar === undefined || !/[\x20-\x7e]/.test(escapedChar)) {
                return reason(REASON_CODE.INVALID_QUOTED_LOCAL, 'bad quoted pair');
            }
            index += 2;
            continue;
        }
        if (char === '"' || /[\x00-\x1f\x7f]/.test(char)) {
            return reason(REASON_CODE.INVALID_QUOTED_LOCAL);
        }
        index += 1;
    }
    return null;
}

function validateDomainLiteral(domain, options) {
    if (!options.allowDomainLiterals) {
        return reason(REASON_CODE.DOMAIN_LITERAL_NOT_ALLOWED);
    }
    if (!domain.startsWith('[') || !domain.endsWith(']') || domain.length < 3) {
        return reason(REASON_CODE.INVALID_DOMAIN_LITERAL);
    }

    let literal = domain.slice(1, -1);
    if (literal.includes('[') || literal.includes(']') || /\s/.test(literal)) {
        return reason(REASON_CODE.INVALID_DOMAIN_LITERAL);
    }
    if (literal.startsWith('IPv6:')) {
        literal = literal.slice(5);
    } else if (literal.startsWith('IPv4:')) {
        literal = literal.slice(5);
    }

    if (isIP(literal) === 0) {
        return reason(REASON_CODE.INVALID_DOMAIN_LITERAL);
    }
    return { valid: true, canonical: domain };
}

function validateDomain(domain, options) {
    if (domain.startsWith('[')) {
        return validateDomainLiteral(domain, options);
    }

    if (/[\s\x00-\x1f\x7f]/.test(domain)) {
        return reason(REASON_CODE.INVALID_DOMAIN_CHARACTER);
    }

    let asciiDomain;
    if (/[^\x21-\x7e]/.test(domain)) {
        let mapped = '';
        try {
            mapped = domainToASCII(domain.replaceAll('\u3002', '.'));
        } catch (_error) {
            mapped = '';
        }
        if (!mapped || /[^\x21-\x7e]/.test(mapped)) {
            return reason(REASON_CODE.INVALID_UNICODE_DOMAIN);
        }
        asciiDomain = mapped.toLowerCase();
    } else {
        asciiDomain = domain.toLowerCase();
    }

    if (byteLength(asciiDomain) > 253) {
        return reason(REASON_CODE.DOMAIN_TOO_LONG);
    }

    const labels = asciiDomain.split('.');
    if (options.requireDottedDomain && labels.length < 2) {
        return reason(REASON_CODE.DOMAIN_MISSING_DOT, asciiDomain);
    }

    for (const label of labels) {
        if (label.length === 0) {
            return reason(REASON_CODE.DOMAIN_LABEL_EMPTY);
        }
        if (byteLength(label) > 63) {
            return reason(REASON_CODE.DOMAIN_LABEL_TOO_LONG, `${label.length} characters`);
        }
        if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
            return reason(REASON_CODE.INVALID_DOMAIN_LABEL, label);
        }
    }

    if (options.requirePublicTld) {
        const tld = labels[labels.length - 1] || '';
        if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$/.test(tld)) {
            return reason(REASON_CODE.INVALID_TLD, tld);
        }
    }

    return { valid: true, canonical: asciiDomain };
}

export function validateEmail(input, options = {}) {
    const policy = {
        requireDottedDomain: true,
        requirePublicTld: true,
        allowDomainLiterals: false,
        allowUnicodeLocal: true,
        ...options
    };

    const raw = String(input ?? '');
    const normalized = prepareCandidate(raw);
    const base = { raw, normalized };

    if (!normalized) {
        return { ...base, ...reason(REASON_CODE.EMPTY) };
    }
    if (/[\x00-\x1f\x7f]/.test(normalized)) {
        return { ...base, ...reason(REASON_CODE.CONTROL_CHARACTER) };
    }
    if (byteLength(normalized) > 254) {
        return { ...base, ...reason(REASON_CODE.ADDRESS_TOO_LONG, `${byteLength(normalized)} bytes`) };
    }

    const split = splitMailbox(normalized);
    if (!split.ok) {
        return { ...base, ...reason(split.code) };
    }

    if (byteLength(split.local) > 64) {
        return { ...base, ...reason(REASON_CODE.LOCAL_PART_TOO_LONG, `${byteLength(split.local)} bytes`) };
    }

    const localError = split.quotedLocal ? validateQuotedLocal(split.local) : validateDotLocal(split.local, policy);
    if (localError) {
        return { ...base, ...localError };
    }

    const domainResult = validateDomain(split.domain, policy);
    if (!domainResult.valid) {
        return { ...base, ...domainResult };
    }

    const canonical = `${split.local}@${domainResult.canonical}`;
    return {
        ...base,
        valid: true,
        reasonCode: null,
        reasonMessage: '',
        detail: '',
        canonical,
        changed: canonical !== raw
    };
}

export function evaluateLine(line, options = {}, context = {}) {
    const recordId = context.recordId || (context.line ? `L${context.line}` : 'RECORD');
    const recordText = String(line ?? '');
    const candidates = extractCandidates(recordText);
    const common = {
        recordId,
        line: context.line ?? null,
        recordNumber: context.recordNumber ?? null
    };

    if (candidates.length === 0) {
        return [
            {
                ...common,
                itemIndex: 1,
                raw: recordText,
                normalized: normalizeCopyText(recordText),
                valid: false,
                reasonCode: REASON_CODE.NO_EMAIL_FOUND,
                reasonMessage: REASON_MESSAGE[REASON_CODE.NO_EMAIL_FOUND],
                detail: ''
            }
        ];
    }

    return candidates.map(candidate => {
        const checked = validateEmail(candidate.raw, options);
        return {
            ...common,
            itemIndex: candidate.itemIndex,
            raw: checked.raw,
            normalized: checked.normalized,
            ...checked
        };
    });
}
