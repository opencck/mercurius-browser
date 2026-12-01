import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Downloads, headerName } from '../src/downloads.js';

test('the download taken is the newest finished one not taken yet', () => {
    const d = new Downloads();
    d.begin('a', 'first.mp4', 1);
    d.progress('a', 'completed', 10);
    d.begin('b', 'second.mp4', 2);
    assert.equal(d.ready(0)?.name, 'first.mp4', 'the second is still going');
    d.progress('b', 'completed', 20);
    assert.equal(d.ready(0)?.name, 'second.mp4');
    d.take('b');
    assert.equal(d.ready(0)?.name, 'first.mp4', 'a taken one is not given twice');
    assert.equal(d.ready(5), null, 'only those begun after the call when asked so');
});

test('a canceled download is told, not given; a big one is given, whatever its size', () => {
    const d = new Downloads();
    d.begin('a', 'x.zip', 1);
    d.progress('a', 'canceled', 0);
    assert.equal(d.ready(0), null);
    assert.equal(d.failed(0)?.name, 'x.zip');
    d.begin('b', 'big.mp4', 2);
    d.progress('b', 'completed', 3_000_000_000);
    assert.equal(d.ready(0)?.name, 'big.mp4', 'the limit is the messenger\'s, not the browser\'s');
});

test('a file name goes into a header encoded and without a path', () => {
    assert.equal(headerName('../../etc/Видео 1.mp4'), encodeURIComponent('Видео 1.mp4'));
    assert.equal(headerName(''), 'download');
});
