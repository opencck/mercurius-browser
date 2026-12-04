import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UPLOAD_KEEP_MS, fieldsRefusal, staleUploads, unchangedAfter, uploadName, uploadTarget } from '../src/uploads.js';

test('an upload goes to a number of the snapshot, a point of the screenshot or the only file field', () => {
    assert.deepEqual(uploadTarget({ ref: '7' }, 1280, 900), { ref: 7 });
    assert.deepEqual(uploadTarget({ x: '776', y: '154' }, 1280, 900), { x: 776, y: 154 });
    assert.deepEqual(uploadTarget({}, 1280, 900), { only: true });
    assert.equal(typeof uploadTarget({ ref: '0' }, 1280, 900), 'string');
    assert.equal(typeof uploadTarget({ ref: 'abc' }, 1280, 900), 'string');
    assert.equal(typeof uploadTarget({ x: '1280', y: '10' }, 1280, 900), 'string', 'outside the screenshot');
    assert.equal(typeof uploadTarget({ x: '10' }, 1280, 900), 'string', 'a point needs both');
});

test('the name the site sees has no path and nothing a shell reads, and is never empty', () => {
    assert.equal(uploadName('refs/smith.png'), 'smith.png');
    assert.equal(uploadName('..\\..\\etc\\passwd'), 'passwd');
    assert.equal(uploadName('кадр 2 (новый).png'), 'кадр 2 (новый).png');
    assert.equal(uploadName('a;rm -rf $HOME.png'), 'a_rm -rf _HOME.png');
    assert.equal(uploadName('...'), 'file');
    assert.equal(uploadName(undefined), 'file');
    assert.equal(uploadName('x'.repeat(300) + '.png').length, 120);
});

test('an uploaded file waits an hour for the page, then goes', () => {
    const now = 10 * UPLOAD_KEEP_MS;
    const entries = [{ name: 'old', mtimeMs: now - UPLOAD_KEEP_MS - 1 }, { name: 'fresh', mtimeMs: now - 1000 }];
    assert.deepEqual(staleUploads(entries, now), ['old']);
});

test('without a named field the page must have exactly one', () => {
    assert.equal(fieldsRefusal(1), null);
    assert.match(fieldsRefusal(0) ?? '', /нет поля/);
    assert.match(fieldsRefusal(3) ?? '', /3/);
    assert.match(fieldsRefusal(3) ?? '', /input:file.*ref/, 'the refusal tells where the fields are named');
});

test('a page that did not change after an upload is told apart', () => {
    assert.equal(unchangedAfter('0/10|', '0/10|'), true, 'the site took nothing it shows');
    assert.equal(unchangedAfter('0/10|', '1/10|blob:x'), false);
    assert.equal(unchangedAfter(null, '0/10|'), false, 'an unread page is not judged');
    assert.equal(unchangedAfter('0/10|', null), false);
});
