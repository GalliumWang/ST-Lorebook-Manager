import test from 'node:test';
import assert from 'node:assert/strict';

import {
    canonicalUidFromKey,
    esc,
    estimateTokens,
    generateId,
    sanitizeWorldName,
    uidKey,
    utf8ToBase64,
} from '../src/utils.js';
import {
    allocateNextUid,
    applyBatchPatchToEntries,
    compileSearchMatcher,
    convertCharacterBookToNative,
    entryMatchesSearch,
    extractImportedWorld,
    matchEntryDetails,
    newEntry,
    normalizeWorldData,
    prepareWorldForSave,
    transferEntriesBetweenWorlds,
} from '../src/schema.js';

test('utils: esc, sanitizeWorldName, uidKey, canonicalUidFromKey, utf8ToBase64, generateId', () => {
    assert.equal(esc('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
    assert.equal(sanitizeWorldName('  My:World*Book?.json  '), 'My_World_Book_');
    assert.equal(sanitizeWorldName('...'), '');

    assert.equal(uidKey(0), '0');
    assert.equal(uidKey('uuid-abc-1'), 'uuid-abc-1');
    assert.equal(canonicalUidFromKey('0'), 0);
    assert.equal(canonicalUidFromKey('42'), 42);
    assert.equal(canonicalUidFromKey('01'), '01');
    assert.equal(canonicalUidFromKey('uuid-abc-1'), 'uuid-abc-1');

    // Non-HTTPS LAN fallback: crypto with getRandomValues only (no randomUUID)
    const lanCrypto = {
        getRandomValues(arr) {
            for (let i = 0; i < arr.length; i++) arr[i] = (i * 17 + 3) & 0xff;
            return arr;
        },
    };
    const id1 = generateId(lanCrypto);
    assert.match(id1, /^[\w-]{1,80}$/);
    assert.equal(id1.length, 36);

    // Zero-crypto fallback
    const id2 = generateId(null);
    assert.match(id2, /^[\w-]{1,80}$/);

    // Large UTF-8 Base64 encoding (>100KB with CJK) without call-stack overflow
    const bigText = '世界书条目内容测试🚀'.repeat(8000);
    const b64 = utf8ToBase64(bigText);
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.equal(decoded, bigText);

    assert.equal(estimateTokens(''), 0);
    assert.ok(estimateTokens('这是一段中文设定文本，包含若干角色背景。') > 5);
});

test('schema: normalizeWorldData supports numeric & string/UUID keys and preserves unknown fields', () => {
    const raw = {
        name: 'CustomWorld',
        customTopMeta: { author: 'Gallium' },
        entries: {
            '0': {
                key: 'alpha, beta',
                content: 'First entry',
                delayUntilRecursion: true,
                extensions: {
                    character_filter: { isExclude: true, names: ['Alice'], tags: ['villain'] },
                    thirdPartyFlag: 'keep-me',
                },
                unknownEntryProp: 999,
            },
            'uuid-custom-key': {
                uid: 'mismatch-old',
                key: ['gamma'],
                content: 'UUID entry',
                triggers: 'swipe',
            },
        },
    };

    const norm = normalizeWorldData(raw);
    assert.deepEqual(norm.customTopMeta, { author: 'Gallium' });

    const e0 = norm.entries['0'];
    assert.equal(e0.uid, 0);
    assert.deepEqual(e0.key, ['alpha', 'beta']);
    assert.equal(e0.delayUntilRecursion, 1);
    assert.deepEqual(e0.characterFilter, { isExclude: true, names: ['Alice'], tags: ['villain'] });
    assert.equal(e0.extensions.thirdPartyFlag, 'keep-me');
    assert.equal(e0.unknownEntryProp, 999);

    const eUuid = norm.entries['uuid-custom-key'];
    assert.equal(eUuid.uid, 'uuid-custom-key');
    assert.deepEqual(eUuid.triggers, ['swipe']);

    // allocateNextUid skips existing integer keys while ignoring string UUID keys safely
    assert.equal(allocateNextUid(norm.entries), 1);
});

test('schema: convertCharacterBookToNative preserves enabled default, characterFilter, triggers, outletName, and extensions', () => {
    const v2Book = {
        name: 'Card Embedded Lore',
        extensions: { bookMeta: 123 },
        entries: [
            {
                // `enabled` intentionally omitted -> V2 spec defaults to enabled (`disable: false`)!
                keys: ['sword', 'blade'],
                comment: 'Excalibur',
                content: 'Holy sword',
                position: 'after_char',
                triggers: ['normal', 'swipe'],
                outletName: 'weapon_slot',
                matchPersonaDescription: true,
                extensions: {
                    character_filter: { isExclude: false, names: ['Arthur'], tags: ['knight'] },
                    customRenderer: 'v3-fx',
                },
            },
            {
                id: 5,
                keys: ['cursed'],
                enabled: false,
                content: 'Disabled entry',
            },
        ],
    };

    const native = convertCharacterBookToNative(v2Book);
    assert.deepEqual(native.extensions, { bookMeta: 123 });

    const first = native.entries['0'];
    assert.equal(first.disable, false, 'Omitted enabled must default to active (disable: false)');
    assert.equal(first.position, 1);
    assert.equal(first.outletName, 'weapon_slot');
    assert.equal(first.matchPersonaDescription, true);
    assert.deepEqual(first.triggers, ['normal', 'swipe']);
    assert.deepEqual(first.characterFilter, { isExclude: false, names: ['Arthur'], tags: ['knight'] });
    assert.equal(first.extensions.customRenderer, 'v3-fx');

    const second = native.entries['5'];
    assert.equal(second.disable, true, 'Explicit enabled: false must convert to disable: true');
});

test('schema: extractImportedWorld prefers filename baseName over stale internal json.name on native ST worlds', () => {
    const staleNativeJson = {
        name: 'New World Info',
        entries: {
            '0': newEntry(0),
        },
    };
    const parsed = extractImportedWorld(staleNativeJson, '艾尔登法环主设定.json');
    assert.ok(parsed);
    assert.equal(parsed.preferredName, '艾尔登法环主设定');

    const cardJson = {
        data: {
            name: 'Melina',
            character_book: {
                name: 'Lands Between Lore',
                entries: [{ keys: ['grace'], content: 'Golden light' }],
            },
        },
    };
    const fromCard = extractImportedWorld(cardJson, 'melina_card.json');
    assert.ok(fromCard);
    assert.equal(fromCard.preferredName, 'Lands Between Lore');
    assert.equal(fromCard.worldData.entries['0'].disable, false);
});

test('schema: compileSearchMatcher & matchEntryDetails handle regex, /g flag safety, and malformed regex fallback', () => {
    const entry = {
        ...newEntry(0),
        comment: '红龙巢穴',
        key: ['巨龙', 'dragon_lair'],
        content: '深渊火山底部的古老遗迹，藏有秘宝 Level-99。',
    };

    const rx = compileSearchMatcher('/level-\\d+/gi');
    assert.equal(rx.isRegex, true);
    // Repeated test calls must not alternate true/false due to /g lastIndex
    assert.equal(entryMatchesSearch(entry, rx), true);
    assert.equal(entryMatchesSearch(entry, rx), true);
    const detail = matchEntryDetails(entry, rx);
    assert.equal(detail.field, '正文');
    assert.match(detail.snippet, /Level-99/);

    // Malformed regex falls back gracefully to literal substring without throwing
    const broken = compileSearchMatcher('/[unclosed-bracket/i');
    assert.equal(broken.isRegex, false);
    assert.equal(entryMatchesSearch({ ...newEntry(1), content: 'contains /[unclosed-bracket/i literally' }, broken), true);
});

test('schema: transferEntriesBetweenWorlds (copy & move) and applyBatchPatchToEntries', () => {
    const src = normalizeWorldData({
        entries: {
            '0': { ...newEntry(0), comment: 'Keep', content: 'A' },
            'uuid-1': { ...newEntry('uuid-1'), comment: 'MoveMe', content: 'B', triggers: ['quiet'] },
        },
    });
    const dst = normalizeWorldData({
        entries: {
            '0': { ...newEntry(0), comment: 'Existing0' },
            '3': { ...newEntry(3), comment: 'Existing3' },
        },
    });

    const moved = transferEntriesBetweenWorlds(src, dst, ['uuid-1'], { move: true });
    assert.equal(moved.movedCount, 1);
    assert.equal(moved.transferredCount, 1);
    assert.deepEqual(moved.addedUids, ['4']);
    assert.equal(moved.sourceWorld.entries['uuid-1'], undefined);
    assert.equal(moved.targetWorld.entries['4'].uid, 4);
    assert.equal(moved.targetWorld.entries['4'].comment, 'MoveMe');
    assert.deepEqual(moved.targetWorld.entries['4'].triggers, ['quiet']);

    const patched = applyBatchPatchToEntries(moved.targetWorld, ['0', '4'], {
        position: 4,
        depth: 2,
        role: 1,
        constant: true,
        group: 'core_lore',
    });
    assert.equal(patched.updated, 2);
    assert.equal(patched.worldData.entries['4'].position, 4);
    assert.equal(patched.worldData.entries['4'].depth, 2);
    assert.equal(patched.worldData.entries['4'].role, 1);
    assert.equal(patched.worldData.entries['4'].constant, true);
    assert.equal(patched.worldData.entries['4'].group, 'core_lore');

    const saved = prepareWorldForSave({
        entries: {
            '0': {
                ...newEntry(0),
                selective: false,
                keysecondary: ['subkey'],
                characterFilter: { isExclude: true, names: ['Bob'], tags: [] },
                extensions: { existing: 1 },
            },
        },
    });
    assert.equal(saved.entries['0'].selective, true);
    assert.deepEqual(saved.entries['0'].extensions.character_filter, {
        isExclude: true,
        names: ['Bob'],
        tags: [],
    });
});
