import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Downloads, headerName } from '../src/downloads.js';

test('a canceled download is told, a finished one of any size is given', () => {
    const d = new Downloads();
    d.begin('a', 'x.zip', 1);
    d.progress('a', 'canceled', 0);
    assert.equal(d.newest(), 'canceled');
    d.begin('b', 'big.mp4', 2);
    d.progress('b', 'completed', 3_000_000_000);
    const big = d.newest();
    assert.ok(typeof big === 'object' && big !== null && big.name === 'big.mp4', 'the limit is the messenger\'s, not the browser\'s');
});

test('only the newest download is given: an older one left untaken never stands in for a fresh one', () => {
    // found on F: «Download» pressed twice gave two downloads, one was taken; the next video was not finished yet when
    // asked for, and the old untaken one went to YouTube in its place
    const d = new Downloads();
    d.begin('a', 'old.mp4', 1);
    d.progress('a', 'completed', 10);
    d.begin('b', 'old-again.mp4', 2);
    d.progress('b', 'completed', 10);
    d.take('b');
    assert.equal(d.newest(), 'taken', 'the newest is taken: wait for a new one, do not give the older');
    d.begin('c', 'fresh.mp4', 3);
    assert.equal(d.newest(), 'going', 'a fresh one is going: wait for it');
    d.progress('c', 'completed', 20);
    const fresh = d.newest();
    assert.ok(typeof fresh === 'object' && fresh !== null && fresh.name === 'fresh.mp4');
    d.take('c');
    assert.equal(d.newest(), 'taken');
    assert.equal(new Downloads().newest(), null, 'nothing downloaded yet');
});

test('a file name goes into a header encoded and without a path', () => {
    assert.equal(headerName('../../etc/Видео 1.mp4'), encodeURIComponent('Видео 1.mp4'));
    assert.equal(headerName(''), 'download');
});
