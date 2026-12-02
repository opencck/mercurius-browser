import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESSABLE, PROFILE_LOCKS, dialogLine, optionFor, resetTargets, scrollTarget, seen, waitSeconds } from '../src/guard.js';

const options = [
    { value: '', text: 'Выберите город' },
    { value: 'msk', text: 'Москва' },
    { value: 'spb', text: 'Санкт-Петербург' },
    { value: 'nsk', text: 'Новосибирск' },
];

test('an option is chosen by its value, then by its text, then by a unique part of the text', () => {
    assert.equal(optionFor(options, 'spb'), 'spb');
    assert.equal(optionFor(options, ' москва '), 'msk');
    assert.equal(optionFor(options, 'Петер'), 'spb');
    assert.equal(optionFor(options, 'о'), null, 'a part several options share is not a choice');
    assert.equal(optionFor(options, 'Казань'), null);
});

test('an item of a menu, a tab and a tick are pressable, as links and buttons are', () => {
    const pressable = PRESSABLE.split(', ');
    for (const wanted of ['a[href]', 'button', 'input', '[role=button]', '[role=menuitem]', '[role=tab]', '[role=option]', '[role=checkbox]']) {
        assert.ok(pressable.includes(wanted), wanted);
    }
    assert.ok(!pressable.some((selector) => selector.includes('div') || selector.includes('span')), 'a plain block is not pressable by itself');
});

test('every kind of an editable field is listed: contenteditable with any value but false, and a textbox role', () => {
    // found on F: the prompt field of a site was not in the list, and typing into it was impossible
    const pressable = PRESSABLE.split(', ');
    for (const wanted of ['[contenteditable]:not([contenteditable=false])', '[role=textbox]']) {
        assert.ok(pressable.includes(wanted), wanted);
    }
});

test('a wait is over when the text shows on the page or in a label of an element, in any case', () => {
    // spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — one call waits for a generation instead of sleeps and screenshots
    const page = { text: 'Генерация… 87%', elements: ['[3] button Скачать видео', '[4] a:link Профиль'] };
    assert.equal(seen(page, 'скачать'), true, 'a label of a button counts');
    assert.equal(seen(page, '87%'), true);
    assert.equal(seen(page, 'Готово'), false);
    assert.equal(seen(page, '  '), false, 'an empty text waits for nothing');
    assert.equal(waitSeconds(undefined), 120);
    assert.equal(waitSeconds(5000), 600, 'ten minutes at most');
    assert.equal(waitSeconds(0), 1);
});

test('the lock Chromium leaves in a profile is all of its three files', () => {
    assert.deepEqual([...PROFILE_LOCKS].sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket']);
});

test('a scroll goes most of a screen or to an end', () => {
    assert.deepEqual(scrollTarget('down', 900), { by: 720 });
    assert.deepEqual(scrollTarget('up', 900), { by: -720 });
    assert.deepEqual(scrollTarget('top', 900), { to: 'top' });
    assert.deepEqual(scrollTarget('bottom', 900), { to: 'bottom' });
    assert.equal(scrollTarget('sideways', 900), null);
});

test('a dialog becomes one short line', () => {
    assert.equal(dialogLine('alert', 'Сессия\nистекла'), 'alert: Сессия истекла');
    assert.equal(dialogLine('confirm', 'x'.repeat(600)).length, 'confirm: '.length + 500);
});

test('a reset of the cache takes the caches of the profile only; a reset of the profile takes its folder', () => {
    const cache = resetTargets('/profiles/p7/main', 'cache');
    assert.ok(cache.includes('/profiles/p7/main/Default/Cache'));
    assert.ok(cache.includes('/profiles/p7/main/Default/Code Cache'));
    assert.ok(cache.every((path: string) => path.startsWith('/profiles/p7/main/')), 'nothing outside the profile');
    assert.ok(!cache.some((path: string) => /Cookies|Login Data|Local Storage/.test(path)), 'the sign-ins stay');
    assert.deepEqual(resetTargets('/profiles/p7/main', 'profile'), ['/profiles/p7/main']);
    assert.deepEqual(resetTargets('/profiles/p7/main', 'other'), [], 'nothing for an unknown kind');
});
