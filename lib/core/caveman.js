/**
 * Deterministic rule-based text compression in the style of caveman-speak
 * (ported from upstream opencode Magic Context `hooks/magic-context/caveman.ts`,
 * Unicode-aware `unicode-v2` rule set).
 *
 * Preserves code blocks, inline code, URLs, file paths, commit hashes,
 * Magic Context tags (§N§), identifier tokens (msg_*, ses_*, toolu_*),
 * and `U: ` lines.
 */
const PRESERVATION_PATTERNS_BEFORE_PATHS = [
    /```[\s\S]*?```/g,
    /`[^`\n]+`/g,
    /https?:\/\/\S+/g,
    /§\d+§/g,
];
const COMMIT_HASH_PATTERN = /(?<![a-z0-9])[0-9a-f]{7,40}(?![a-z0-9])/gi;
const PLACEHOLDER_OPEN = '\u0000MC_PRES_';
function isAsciiWordCode(code) {
    return ((code >= 48 && code <= 57)
        || (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122)
        || code === 95);
}
function isPathSegmentCode(code) {
    return isAsciiWordCode(code) || code === 46 /* . */ || code === 45; /* - */
}
function fileNameTailEnd(text, start, end) {
    for (let dot = end - 2; dot > start; dot -= 1) {
        if (text.charCodeAt(dot) !== 46 || !isAsciiWordCode(text.charCodeAt(dot + 1)))
            continue;
        let tailEnd = dot + 1;
        while (tailEnd < end && tailEnd - dot <= 6 && isAsciiWordCode(text.charCodeAt(tailEnd))) {
            tailEnd += 1;
        }
        return tailEnd;
    }
    return -1;
}
/** Linear-time file path matcher (upstream `findFilePathMatches`). */
export function findFilePathMatches(text) {
    const matches = [];
    const length = text.length;
    let position = 0;
    while (position < length) {
        if (!isPathSegmentCode(text.charCodeAt(position))) {
            position += 1;
            continue;
        }
        const segments = [];
        let segmentStart = position;
        for (;;) {
            let segmentEnd = segmentStart;
            while (segmentEnd < length && isPathSegmentCode(text.charCodeAt(segmentEnd))) {
                segmentEnd += 1;
            }
            segments.push([segmentStart, segmentEnd]);
            if (segmentEnd + 1 < length
                && text.charCodeAt(segmentEnd) === 47 /* / */
                && isPathSegmentCode(text.charCodeAt(segmentEnd + 1))) {
                segmentStart = segmentEnd + 1;
                continue;
            }
            break;
        }
        for (let index = segments.length - 1; index >= 1; index -= 1) {
            const seg = segments[index];
            if (seg === undefined)
                continue;
            const tailEnd = fileNameTailEnd(text, seg[0], seg[1]);
            if (tailEnd >= 0) {
                matches.push([position, tailEnd]);
                break;
            }
        }
        const lastSeg = segments[segments.length - 1];
        position = lastSeg === undefined ? position + 1 : lastSeg[1];
    }
    return matches;
}
function protectRegions(text, identifierPattern) {
    const preserved = [];
    const placeholderFor = (original) => {
        const placeholder = `\u0000MC_PRES_${String(preserved.length)}\u0000`;
        preserved.push({ placeholder, original });
        return placeholder;
    };
    let working = text;
    for (const pattern of PRESERVATION_PATTERNS_BEFORE_PATHS) {
        working = working.replace(pattern, match => placeholderFor(match));
    }
    working = working.replace(identifierPattern, match => placeholderFor(match));
    const pathMatches = findFilePathMatches(working);
    if (pathMatches.length > 0) {
        let rebuilt = '';
        let cursor = 0;
        for (const [start, end] of pathMatches) {
            rebuilt += working.slice(cursor, start) + placeholderFor(working.slice(start, end));
            cursor = end;
        }
        working = rebuilt + working.slice(cursor);
    }
    working = working.replace(COMMIT_HASH_PATTERN, match => placeholderFor(match));
    return { text: working, preserved };
}
function restoreRegions(text, preserved, sourceHasNul) {
    if (preserved.length === 0)
        return text;
    if (sourceHasNul) {
        let working = text;
        for (let i = preserved.length - 1; i >= 0; i -= 1) {
            const region = preserved[i];
            if (region !== undefined)
                working = working.split(region.placeholder).join(region.original);
        }
        return working;
    }
    const expanded = new Map();
    const expand = (value) => {
        let output = '';
        let cursor = 0;
        for (;;) {
            const start = value.indexOf(PLACEHOLDER_OPEN, cursor);
            if (start < 0)
                break;
            let end = start + PLACEHOLDER_OPEN.length;
            while (end < value.length
                && value.charCodeAt(end) >= 48
                && value.charCodeAt(end) <= 57) {
                end += 1;
            }
            const regionIndex = Number(value.slice(start + PLACEHOLDER_OPEN.length, end));
            const region = preserved[regionIndex];
            if (end === start + PLACEHOLDER_OPEN.length || value.charCodeAt(end) !== 0 || region === undefined) {
                output += value.slice(cursor, start + 1);
                cursor = start + 1;
                continue;
            }
            let restored = expanded.get(regionIndex);
            if (restored === undefined) {
                restored = expand(region.original);
                expanded.set(regionIndex, restored);
            }
            output += value.slice(cursor, start) + restored;
            cursor = end + 1;
        }
        return output + value.slice(cursor);
    };
    return expand(text);
}
const FILLER_WORDS = [
    'just',
    'really',
    'basically',
    'actually',
    'essentially',
    'simply',
    'clearly',
    'obviously',
    'quite',
    'very',
    'somewhat',
    'rather',
    'fairly',
    'sort of',
    'kind of',
    'a bit',
];
const HEDGING_PHRASES = [
    'i think',
    'i believe',
    'i feel',
    'probably',
    'perhaps',
    'maybe',
    'it seems',
    'it appears',
    'arguably',
    'i suppose',
    'i guess',
];
const PLEASANTRIES = ['please', 'thanks', 'thank you', 'kindly', 'if possible'];
const AUXILIARIES = [
    'was',
    'were',
    'is',
    'are',
    'am',
    'be',
    'been',
    'being',
    'has been',
    'had been',
    'have been',
    'will be',
    'would be',
    'could be',
    'should be',
    'might be',
    'may be',
];
const ULTRA_ABBREVIATIONS = {
    historian: 'hist',
    compartment: 'cmpt',
    compartments: 'cmpts',
    compressor: 'cmp',
    compression: 'cmp',
    context: 'ctx',
    message: 'msg',
    messages: 'msgs',
    session: 'ses',
    configuration: 'cfg',
    config: 'cfg',
    implementation: 'impl',
    implemented: 'impl',
    repository: 'repo',
    database: 'db',
    directory: 'dir',
};
const WORD_CHARS = '\\p{L}\\p{M}\\p{N}_';
const NOT_AFTER_WORD = `(?<![${WORD_CHARS}])`;
const NOT_BEFORE_WORD = `(?![${WORD_CHARS}])`;
const HORIZONTAL_SPACE = '[^\\S\\n]';
function escapeRegex(literal) {
    return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function asciiCaseInsensitive(literal, separator) {
    let pattern = '';
    for (const ch of literal) {
        if (separator !== undefined && ch === ' ')
            pattern += separator;
        else if (/[a-z]/i.test(ch))
            pattern += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
        else
            pattern += escapeRegex(ch);
    }
    return pattern;
}
function unicodeWordPattern(words, separator) {
    const alternation = words.map(word => asciiCaseInsensitive(word, separator)).join('|');
    return `${NOT_AFTER_WORD}(?:${alternation})${NOT_BEFORE_WORD}`;
}
const UNICODE_IDENTIFIER_PATTERN = new RegExp(`${NOT_AFTER_WORD}(?:msg|ses|toolu)_[A-Za-z0-9]+`, 'gu');
function buildUnicodePhraseDropRegex(phrases) {
    const phrase = unicodeWordPattern(phrases);
    return new RegExp(`(?<=^|\\n)(${HORIZONTAL_SPACE}*)(?:${phrase}${HORIZONTAL_SPACE}*)+`
        + `|(?<!${HORIZONTAL_SPACE})${HORIZONTAL_SPACE}+${phrase}`
        + `|${phrase}`, 'gu');
}
const UNICODE_FILLER_DROP = buildUnicodePhraseDropRegex(FILLER_WORDS);
const UNICODE_HEDGING_DROP = buildUnicodePhraseDropRegex(HEDGING_PHRASES);
const UNICODE_PLEASANTRY_DROP = buildUnicodePhraseDropRegex(PLEASANTRIES);
function dropPhrasesUnicode(text, pattern) {
    return text.replace(pattern, (_match, indentation) => indentation ?? '');
}
const UNICODE_ARTICLE_DROP = new RegExp(`${unicodeWordPattern(['the', 'a', 'an'])}${HORIZONTAL_SPACE}+`, 'gu');
function dropArticlesUnicode(text) {
    return text.replace(UNICODE_ARTICLE_DROP, '').replace(/ +/g, ' ');
}
const UNICODE_AUXILIARY_DROP = new RegExp(`(?<!${HORIZONTAL_SPACE})${HORIZONTAL_SPACE}+`
    + unicodeWordPattern([...AUXILIARIES].sort((a, b) => b.length - a.length), `${HORIZONTAL_SPACE}+`)
    + `${HORIZONTAL_SPACE}+(?=[${WORD_CHARS}]+(?:${['ed', 'en', 'ing', 'ized', 'ised']
        .map(suffix => asciiCaseInsensitive(suffix))
        .join('|')})${NOT_BEFORE_WORD})`, 'gu');
function dropAuxiliariesUnicode(text) {
    return text.replace(UNICODE_AUXILIARY_DROP, ' ').replace(/ +/g, ' ');
}
const UNICODE_PHRASE_SHORTENINGS = [
    ['in order to', 'to'],
    ['due to the fact that', 'because'],
    ['at this point in time', 'now'],
    ['at the moment', 'now'],
    ['in the event that', 'if'],
    ['for the purpose of', 'for'],
    ['with regard to', 'about'],
    ['in spite of the fact that', 'though'],
    ['on the grounds that', 'because'],
    ['for the reason that', 'because'],
].map(([phrase, replacement]) => [new RegExp(unicodeWordPattern([phrase]), 'gu'), replacement]);
const UNICODE_ULTRA_CONNECTIVES = [
    [new RegExp(unicodeWordPattern(['and then', 'then after', 'afterwards']), 'gu'), '→'],
    [new RegExp(unicodeWordPattern(['because of']), 'gu'), '//'],
    [new RegExp(unicodeWordPattern(['therefore']), 'gu'), '→'],
    [new RegExp(unicodeWordPattern(['because']), 'gu'), '//'],
    [new RegExp(unicodeWordPattern(['however']), 'gu'), 'but'],
    [new RegExp(unicodeWordPattern(['furthermore']), 'gu'), '+'],
    [new RegExp(unicodeWordPattern(['additionally']), 'gu'), '+'],
    [new RegExp(unicodeWordPattern(['as well as']), 'gu'), '+'],
    [new RegExp(` ${asciiCaseInsensitive('and')} `, 'gu'), ' + '],
    [new RegExp(` ${asciiCaseInsensitive('or')} `, 'gu'), ' | '],
];
const UNICODE_ULTRA_ABBREVIATIONS = Object.entries(ULTRA_ABBREVIATIONS).map(([term, abbreviation]) => [new RegExp(unicodeWordPattern([term]), 'gu'), abbreviation]);
function applyReplacements(text, replacements) {
    let working = text;
    for (const [pattern, replacement] of replacements) {
        working = working.replace(pattern, replacement);
    }
    return working;
}
function applyUltraAbbreviationsUnicode(text) {
    let working = text;
    for (const [pattern, abbreviation] of UNICODE_ULTRA_ABBREVIATIONS) {
        if ((working.match(pattern)?.length ?? 0) < 3)
            continue;
        working = working.replace(pattern, match => {
            const first = match[0];
            const abbrFirst = abbreviation[0];
            if (first === undefined || abbrFirst === undefined)
                return abbreviation;
            return first === first.toUpperCase()
                ? abbrFirst.toUpperCase() + abbreviation.slice(1)
                : abbreviation;
        });
    }
    return working;
}
function transformPreservingUserLines(text, transform) {
    const lines = text.split('\n');
    const output = [];
    let buffer = [];
    const flushBuffer = () => {
        if (buffer.length === 0)
            return;
        output.push(transform(buffer.join('\n')));
        buffer = [];
    };
    for (const line of lines) {
        if (line.startsWith('U: ')) {
            flushBuffer();
            output.push(line);
        }
        else {
            buffer.push(line);
        }
    }
    flushBuffer();
    return output.join('\n');
}
function normalizeWhitespace(text) {
    return text
        .split('\n')
        .map(line => line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
}
/**
 * Compress `text` using upstream's Unicode-aware caveman rules at the given `level`.
 */
export function cavemanCompress(text, level, wordRules = 'english') {
    if (text.length === 0)
        return text;
    const { text: protectedText, preserved } = protectRegions(text, UNICODE_IDENTIFIER_PATTERN);
    const transformed = transformPreservingUserLines(protectedText, chunk => {
        let working = chunk;
        if (wordRules === 'none')
            return working;
        working = dropPhrasesUnicode(working, UNICODE_FILLER_DROP);
        working = dropPhrasesUnicode(working, UNICODE_HEDGING_DROP);
        working = dropPhrasesUnicode(working, UNICODE_PLEASANTRY_DROP);
        working = applyReplacements(working, UNICODE_PHRASE_SHORTENINGS);
        if (level === 'full' || level === 'ultra') {
            working = dropAuxiliariesUnicode(working);
            working = dropArticlesUnicode(working);
        }
        if (level === 'ultra') {
            working = applyReplacements(working, UNICODE_ULTRA_CONNECTIVES);
            working = applyUltraAbbreviationsUnicode(working);
        }
        return working;
    });
    const normalized = normalizeWhitespace(transformed).trim();
    return restoreRegions(normalized, preserved, text.includes('\u0000'));
}
