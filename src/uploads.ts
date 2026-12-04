// spec: brief/internet.md#загрузка-файла-в-браузер — a file of the agent's sandbox goes into a field of the page: the
//       app streams it here, it waits in the folder of the profile while the page may still read it, and Chromium
//       gives it to the field (a file input by its number or the only one on the page) or to the window of choosing a
//       file that a button opens. No reference repository uploads through Chromium (hermes drives none).

/** the most a file may weigh: a site takes less, and the folder of the profile is on the disk of the host */
export const UPLOAD_MAX = 512 * 1024 * 1024;
/** how long a button is given to open the window of choosing a file */
export const CHOOSER_MS = 10_000;
/** how long an uploaded file waits for the page to read it (a form sent later reads it then) */
export const UPLOAD_KEEP_MS = 60 * 60 * 1000;

/** Where the file goes: a field or a button by its number, a point of the screenshot, or the only file field. */
export type UploadTarget = { ref: number } | { x: number; y: number } | { only: true };

/** The target of an upload from the query of the call; a string is the refusal for the agent. */
export function uploadTarget(query: Record<string, unknown>, width: number, height: number): UploadTarget | string {
    const given = (key: string): string => {
        const value = query[key];
        return typeof value === 'string' ? value.trim() : '';
    };
    if (given('ref') !== '') {
        const ref = Number(given('ref'));
        return Number.isInteger(ref) && ref >= 1 && ref <= 200 ? { ref } : 'ref — номер элемента из снимка страницы';
    }
    if (given('x') !== '' || given('y') !== '') {
        const [x, y] = [Number(given('x')), Number(given('y'))];
        if (given('x') === '' || given('y') === '' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) {
            return `точка вне снимка: x от 0 до ${width - 1}, y от 0 до ${height - 1}`;
        }
        return { x, y };
    }
    return { only: true };
}

/**
 * The name the site sees: the last part of the given one, without what a path or a shell would read; never empty.
 * The file lies in a folder of its own, so two uploads of one name do not meet.
 */
export function uploadName(given: unknown): string {
    const base = (typeof given === 'string' ? given : '').split(/[\\/]/).pop() ?? '';
    const clean = base.replace(/[^\p{L}\p{N}._ ()-]+/gu, '_').replace(/^[._ ]+|[._ ]+$/g, '');
    return clean === '' ? 'file' : clean.slice(0, 120);
}

/** The folders of uploads old enough to go: the page has had its time to read them. */
export function staleUploads(entries: Array<{ name: string; mtimeMs: number }>, now: number, keepMs: number = UPLOAD_KEEP_MS): string[] {
    return entries.filter((e) => now - e.mtimeMs > keepMs).map((e) => e.name);
}

/** What the agent learns when the page has no single field and nothing was named. */
export function fieldsRefusal(count: number): string | null {
    if (count === 1) {
        return null;
    }
    return count === 0
        ? 'на странице нет поля выбора файла: назови кнопку загрузки (ref из снимка или x, y точки снимка) — окно выбора файла откроется и примет файл'
        : `полей выбора файла на странице ${count}: в снимке страницы они — input:file со словами своего места (скрытые тоже); назови нужное его ref`;
}

/**
 * Whether the page is the same after an upload as before it: the field holds the file, but the site showed nothing of
 * it (found on F: a site silently drops a file of a name it already has in its library, and the agent, told «given»,
 * did not know). A page that could not be read either time is not judged.
 */
export function unchangedAfter(before: string | null, after: string | null): boolean {
    return before !== null && after !== null && before === after;
}

/** What the page shows of itself, for {@link unchangedAfter}: its text and the sources of its pictures and videos. */
export const PAGE_MARK = `(() => document.body.innerText + '|' + [...document.querySelectorAll('img,video,source')].map((el) => el.currentSrc || el.getAttribute('src') || '').join(' '))()`;
