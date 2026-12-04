// The browser of the Mercurius agent: one Chromium per profile (its cookies and logins kept on disk), one page per
// profile, a small API for the agent. Every request a page makes is checked by guard.js.
// spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер

import Fastify from 'fastify';
import puppeteer from 'puppeteer-core';
import type { Browser, Page } from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ElementHandle, FileChooser } from 'puppeteer-core';
import { Downloads, headerName } from './downloads.js';
import { PRESSABLE, PROFILE, PROFILE_LOCKS, dialogLine, legacyProfile, optionFor, readOnlyRefusal, refusal, resetTargets, scriptExpression, scrollTarget, seen, typable, waitSeconds } from './guard.js';
import type { ScrollTarget } from './guard.js';
import { startProxy } from './proxy.js';
import type { Proxy } from './proxy.js';
import { routeFrom } from './upstream.js';
import type { Route } from './upstream.js';
import { CHOOSER_MS, PAGE_MARK, UPLOAD_MAX, fieldsRefusal, staleUploads, unchangedAfter, uploadName, uploadTarget } from './uploads.js';

const TOKEN = process.env.BROWSER_TOKEN ?? '';
const PROFILES_DIR = process.env.PROFILES_DIR ?? '/profiles';
const IDLE_MS = 10 * 60 * 1000;
const NAV_TIMEOUT_MS = 30_000;
const TEXT_MAX = 60_000;
const SCRIPT_MAX = 200_000;
const RESULT_MAX = 60_000;
const SCRIPT_TIMEOUT_MS = 30_000;

if (TOKEN.length < 16) {
    console.error('BROWSER_TOKEN must be at least 16 characters');
    process.exit(1);
}

// spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — the browser leaves through the VLESS tunnel of the
//       installation, else through the owner's proxy, else directly; a proxy that cannot be read stops the start
let ROUTE: Route;
try {
    ROUTE = routeFrom(process.env);
} catch (error) {
    console.error((error as Error).message);
    process.exit(1);
}

// spec: services/browser/BRIEF.md#решения — the browser is an ordinary one: Chromium with a window, on a screen that
//       exists only in memory. A site refuses a browser without a window (x.com answers 403 to "HeadlessChrome",
//       Google says the browser may not be secure) and refuses one that pretends to be another system just as well,
//       so nothing about the browser is faked: it tells the truth, and the truth is an ordinary Chromium on Linux.
//       No reference repository has an implementation of its own (hermes drives no Chromium).
const DISPLAY = ':99';
/** the screen of an ordinary monitor; the window of the browser is smaller */
const SCREEN = '1920x1080x24';

/**
 * Starts the screen the browsers draw on and keeps it up: a screen that died comes back in a second. A display given
 * from outside (DISPLAY) is used as it is.
 */
async function display(): Promise<void> {
    if ((process.env.DISPLAY ?? '') !== '') {
        return;
    }
    process.env.DISPLAY = DISPLAY;
    const number = DISPLAY.slice(1);
    const start = async (): Promise<void> => {
        // what a screen killed with the container left behind: its lock names a process that may be another one now
        await rm(`/tmp/.X${number}-lock`, { force: true }).catch(() => {});
        await rm(`/tmp/.X11-unix/X${number}`, { force: true }).catch(() => {});
        const screen = spawn('Xvfb', [DISPLAY, '-screen', '0', SCREEN, '-nolisten', 'tcp'], { stdio: 'ignore' });
        screen.on('error', (error) => {
            console.error(`the screen of the browser did not start: ${error.message}`);
            process.exit(1);
        });
        screen.on('exit', () => setTimeout(() => void start(), 1000));
    };
    await start();
}
/** the window of an ordinary laptop: a viewport of 1280×900 in a window of that size */
const WIDTH = 1280;
const HEIGHT = 900;

/** @type {Map<string, {browser: import('puppeteer-core').Browser, page: import('puppeteer-core').Page, timer: NodeJS.Timeout|null}>} */
const sessions = new Map<string, Session>();

/** A profile's browser, its current page and what the service keeps about it. */
interface Session {
    browser: Browser;
    page: Page;
    timer: ReturnType<typeof setTimeout> | null;
    allowed: Set<string>;
    proxy: Proxy;
    dialogs: string[];
    busy?: boolean;
    /** what the pages downloaded into the folder of the profile */
    downloads: Downloads;
    downloadDir: string;
}

async function session(profile: string): Promise<Session> {
    let s = sessions.get(profile);
    if (!s) {
        await mkdir(`${PROFILES_DIR}/${profile}`, { recursive: true });
        // spec: services/browser/BRIEF.md#решения — the lock of the last run would hold a browser with a window on a question
        for (const lock of PROFILE_LOCKS) {
            await rm(`${PROFILES_DIR}/${profile}/${lock}`, { force: true }).catch(() => {});
        }
        // hosts the owner allowed for the current page; every navigation sets them anew
        const allowed = new Set<string>();
        // spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — every connection of the browser goes through a proxy that
        //       dials the address it checked; the loopback is not bypassed
        const proxy = await startProxy({ allowed: () => allowed, upstream: ROUTE.upstream });
        const browser = await puppeteer.launch({
            executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
            userDataDir: `${PROFILES_DIR}/${profile}`,
            headless: false,
            // the switch that announces automation goes; the window has the size of the viewport and shows no bubbles
            // of its own over the page
            ignoreDefaultArgs: ['--enable-automation'],
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--lang=ru-RU',
                '--no-default-browser-check', '--hide-crash-restore-bubble', '--disable-session-crashed-bubble',
                '--disable-blink-features=AutomationControlled', `--window-size=${WIDTH},${HEIGHT}`,
                `--proxy-server=http://127.0.0.1:${proxy.port}`, '--proxy-bypass-list=<-loopback>'],
        });
        // spec: brief/internet.md#скачивание-из-браузера — a file the page downloads goes to the folder of the profile under
        //       its id (no name of the site on the disk); the agent takes it into its sandbox with /download
        const downloads = new Downloads();
        const downloadDir = `${PROFILES_DIR}/${profile}/Downloads`;
        await mkdir(downloadDir, { recursive: true });
        const control = await browser.target().createCDPSession();
        control.on('Browser.downloadWillBegin', (event: { guid: string; suggestedFilename: string }) => downloads.begin(event.guid, event.suggestedFilename, Date.now()));
        control.on('Browser.downloadProgress', (event: { guid: string; state: string; receivedBytes: number }) => downloads.progress(event.guid, event.state, event.receivedBytes));
        await control.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true });
        // dialogs the pages opened since the last answer, already dismissed; the next snapshot tells the agent
        const dialogs: string[] = [];
        const guard = async (tab: Page) => {
            tab.on('dialog', async (dialog) => {
                dialogs.push(dialogLine(dialog.type(), dialog.message()));
                if (dialogs.length > 20) {
                    dialogs.shift();
                }
                await dialog.dismiss().catch(() => {});
            });
            await tab.setRequestInterception(true);
            tab.on('request', async (request) => {
                const reason = await refusal(request.url(), undefined, allowed, ROUTE.upstream !== null);
                if (reason === null) {
                    void request.continue();
                } else {
                    void request.abort('accessdenied');
                }
            });
        };
        // a tab the page opens (window.open, a link with target) is checked the same way as the first one; a tab the
        // service opens itself (the frozen copy) has no opener and its own checks
        browser.on('targetcreated', async (target) => {
            if (target.opener() === undefined) {
                return;
            }
            const tab = await target.page().catch(() => null);
            if (tab === null) {
                return;
            }
            await guard(tab).catch(() => {});
            // spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — a tab the page opened becomes the current one: the agent works with
            //       one page, and a link with target=_blank must not leave it on the old one
            const current = sessions.get(profile);
            if (current && current.page !== tab) {
                const old = current.page;
                current.page = tab;
                await tab.setViewport({ width: WIDTH, height: HEIGHT }).catch(() => {});
                old.close().catch(() => {});
            }
        });
        // the service works in one tab: its own; what Chromium opened at the start (the tabs of the last run) goes
        const first = await browser.pages();
        const page = await browser.newPage();
        for (const tab of first) {
            await tab.close().catch(() => {});
        }
        await page.setViewport({ width: WIDTH, height: HEIGHT });
        await guard(page);
        s = { browser, page, timer: null, allowed, proxy, dialogs, downloads, downloadDir };
        sessions.set(profile, s);
    }
    if (s.timer) {
        clearTimeout(s.timer);
    }
    s.timer = setTimeout(() => close(profile), IDLE_MS);
    return s;
}

async function close(profile: string): Promise<void> {
    const s = sessions.get(profile);
    sessions.delete(profile);
    if (s) {
        await s.browser.close().catch(() => {});
        await s.proxy?.close().catch(() => {});
    }
    // the files given to the pages of the profile go with its browser: no page is left to read them
    await rm(`${PROFILES_DIR}/${profile}/Uploads`, { recursive: true, force: true }).catch(() => {});
}

/** What the agent gets back about a page. */
interface Snapshot {
    url: string;
    title: string;
    text: string;
    elements: string[];
    dialogs: string[];
}

/** An element the snapshot lists: a link, a button, a field or a list; each reads what it has of these. */
type ShownElement = HTMLElement & { value?: string; type?: string; href?: string };

/** The parts of a call the routes read: a JSON body from the network, every field unknown until checked. */
interface Call {
    Body: Record<string, unknown> | null | undefined;
}

/** The page of a session as text plus the elements one can act on, each with a number, and the dialogs it dismissed. */
async function snapshot(s: Session): Promise<Snapshot> {
    const shown = await s.page.evaluate((max, pressable) => {
        const visible = (el: Element) => {
            const r = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        document.querySelectorAll('[data-mercurius-ref]').forEach((el) => el.removeAttribute('data-mercurius-ref'));
        const elements: string[] = [];
        let n = 0;
        // a field of choosing a file is often hidden behind a button or a slot of its own: it is numbered anyway, named by
        // the words around it, so an upload can name the slot it means (found on F: three hidden fields of a form of
        // key frames, the agent could name none of them)
        // the widest words around that still fit 80 characters: the slot's own title («Первый кадр»), not only the
        // words every slot shares («Добавьте изображение»)
        const around = (el: Element): string => {
            let found = '';
            let node: Element | null = el.parentElement;
            for (let i = 0; i < 8 && node !== null; i++, node = node.parentElement) {
                const words = ((node as HTMLElement).innerText ?? '').replace(/\s+/g, ' ').trim();
                if (words.length > 80) {
                    return found !== '' ? found : words.slice(0, 80);
                }
                found = words !== '' ? words : found;
            }
            return found;
        };
        for (const el of document.querySelectorAll<ShownElement>(pressable)) {
            const fileField = el.tagName === 'INPUT' && el.type === 'file';
            if ((!fileField && !visible(el)) || n >= 200) {
                continue;
            }
            n++;
            el.setAttribute('data-mercurius-ref', String(n));
            const label = fileField
                ? [visible(el) ? '' : '(скрытое, для upload)', el.getAttribute('accept') ? `accept=${el.getAttribute('accept')}` : '', el.getAttribute('aria-label') || el.getAttribute('name') || '', around(el)].filter((part) => part !== '').join(' ').slice(0, 160)
                : (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().slice(0, 80);
            const kind = el.tagName.toLowerCase() + (el.type ? `:${el.type}` : '');
            // a list shows what is chosen and what may be: the agent picks by value or text (select)
            const choices = el.tagName === 'SELECT'
                ? ' {' + [...(el as HTMLSelectElement).options].slice(0, 30).map((o) => `${o.selected ? '*' : ''}${o.value}=${o.text.trim().slice(0, 40)}`).join(' | ') + ((el as HTMLSelectElement).options.length > 30 ? ' | …' : '') + '}'
                : '';
            elements.push(`[${n}] ${kind} ${label.replace(/\s+/g, ' ')}${choices}${el.href ? ' → ' + el.href : ''}`);
        }
        const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, max);
        return { url: location.href, title: document.title, text, elements };
    }, TEXT_MAX, PRESSABLE);
    return { ...shown, dialogs: s.dialogs.splice(0) };
}

async function settle(page: Page): Promise<void> {
    await Promise.race([
        page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 8000)),
    ]);
}

const app = Fastify({ logger: false, bodyLimit: 1_048_576 });

app.addHook('onRequest', async (request, reply) => {
    if (request.url === '/health') {
        return;
    }
    const given = Buffer.from((request.headers.authorization ?? '').replace(/^Bearer /, ''));
    const expected = Buffer.from(TOKEN);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        void reply.code(401).send({ error: 'unauthorized' });
    }
});

app.addHook<Call>('preHandler', async (request, reply) => {
    // every call names its profile as a path of a participant; adopt alone has none; an upload names it in the query,
    // its body is the file
    const upload = request.url.split('?')[0] === '/upload';
    const given = upload ? (request.query as Record<string, unknown>).profile : request.body?.profile;
    const profile = typeof given === 'string' ? given : '';
    if (request.method === 'POST' && request.url !== '/adopt' && !PROFILE.test(profile)) {
        void reply.code(400).send({ error: 'bad profile' });
    }
});

app.get('/health', async () => ({ ok: true, sessions: sessions.size, route: ROUTE.name }));

app.post<Call>('/navigate', async (request, reply) => {
    const { url, profile = 'main', allow = [] } = request.body ?? {};
    const hosts = Array.isArray(allow)
        ? allow.filter((h: unknown): h is string => typeof h === 'string' && h.length > 0 && h.length <= 253).slice(0, 4).map((h) => h.toLowerCase())
        : [];
    const reason = await refusal(typeof url === 'string' ? url : '', undefined, new Set(hosts));
    if (reason !== null) {
        return reply.code(403).send({ error: `адрес запрещён: ${reason}` });
    }
    const s = await session(String(profile));
    const { page, allowed } = s;
    allowed.clear();
    hosts.forEach((h) => allowed.add(h));
    try {
        await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    } catch (e) {
        return reply.code(502).send({ error: `страница не открылась: ${(e as Error).name}` });
    }
    await settle(page);
    return snapshot(s);
});

app.post<Call>('/read', async (request) => {
    const { profile = 'main' } = request.body ?? {};
    return snapshot(await session(String(profile)));
});

app.post<Call>('/click', async (request, reply) => {
    const { ref, x, y, profile = 'main' } = request.body ?? {};
    const s = await session(String(profile));
    // a point of the screenshot: what stands in a frame of another site (the tick of a check "I am not a robot") has
    // no number, a person looking at the screenshot says where to press
    if (x !== undefined && y !== undefined) {
        const [px, py] = [Number(x), Number(y)];
        if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px >= WIDTH || py >= HEIGHT) {
            return reply.code(400).send({ error: `точка вне снимка: x от 0 до ${WIDTH - 1}, y от 0 до ${HEIGHT - 1}` });
        }
        await s.page.mouse.click(px, py);
        await settle(s.page);
        return snapshot(s);
    }
    const element = await s.page.$(`[data-mercurius-ref="${Number(ref)}"]`);
    if (!element) {
        return reply.code(404).send({ error: 'элемента с таким номером нет — сначала прочитай страницу' });
    }
    await element.click();
    // a click may open a tab: the session moves to it, and the wait is for the page that is current then
    await settle(s.page);
    return snapshot(s);
});

/**
 * Picks an option of a list by its value or text, as a person would: the page gets input and change events.
 * spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — the agent picks a value in a list
 */
app.post<Call>('/select', async (request, reply) => {
    const { ref, value = '', profile = 'main' } = request.body ?? {};
    const s = await session(String(profile));
    const element = await s.page.$(`[data-mercurius-ref="${Number(ref)}"]`);
    if (!element) {
        return reply.code(404).send({ error: 'элемента с таким номером нет — сначала прочитай страницу' });
    }
    const options = await element.evaluate((el) => (el.tagName === 'SELECT' ? [...(el as HTMLSelectElement).options].map((o) => ({ value: o.value, text: o.text })) : null));
    if (options === null) {
        return reply.code(400).send({ error: 'это не список выбора: select — для элементов select, кнопки нажимают click' });
    }
    const chosen = optionFor(options, value);
    if (chosen === null) {
        return reply.code(400).send({ error: `в списке нет варианта «${String(value).slice(0, 80)}» или он не однозначен; варианты: ${options.slice(0, 30).map((o) => o.text.trim()).join(', ')}` });
    }
    await element.select(chosen);
    await settle(s.page);
    return snapshot(s);
});

/** Scrolls the page most of a screen down or up, or to the top or the bottom; a lazy page loads what comes next. */
app.post<Call>('/scroll', async (request, reply) => {
    const { direction = 'down', profile = 'main' } = request.body ?? {};
    const target = scrollTarget(String(direction), 900);
    if (target === null) {
        return reply.code(400).send({ error: 'direction — down, up, top или bottom' });
    }
    const s = await session(String(profile));
    await s.page.evaluate((t: ScrollTarget) => {
        if (t.to === 'top') {
            window.scrollTo(0, 0);
        } else if (t.to === 'bottom') {
            window.scrollTo(0, document.documentElement.scrollHeight);
        } else {
            window.scrollBy(0, t.by);
        }
    }, target);
    await settle(s.page);
    return snapshot(s);
});

/** Goes back in the page's history; every request of the page it returns to is checked as on open. */
app.post<Call>('/back', async (request, reply) => {
    const { profile = 'main' } = request.body ?? {};
    const s = await session(String(profile));
    let response;
    try {
        response = await s.page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    } catch (e) {
        return reply.code(502).send({ error: `назад не вернулась: ${(e as Error).name}` });
    }
    if (response === null && s.page.url() === 'about:blank') {
        return reply.code(409).send({ error: 'назад некуда: это первая страница' });
    }
    await settle(s.page);
    return snapshot(s);
});

app.post<Call>('/type', async (request, reply) => {
    const { ref, text = '', submit = false, profile = 'main' } = request.body ?? {};
    const s = await session(String(profile));
    const { page } = s;
    // without a number: the field the cursor stands in, after a click on a point of the screenshot — a field outside
    // the list (in a shadow root, drawn by a framework) is typed into this way (found on F: the prompt of a site)
    const element = ref === undefined || ref === null || Number(ref) === 0
        ? (await page.evaluateHandle(() => {
            let el: Element | null = document.activeElement;
            while (el !== null && el.shadowRoot !== null && el.shadowRoot.activeElement !== null) {
                el = el.shadowRoot.activeElement;
            }
            return el === document.body ? null : el;
        })).asElement() as import('puppeteer-core').ElementHandle<Element> | null
        : await page.$(`[data-mercurius-ref="${Number(ref)}"]`);
    if (!element) {
        return reply.code(404).send({ error: ref === undefined || ref === null || Number(ref) === 0
            ? 'курсор не стоит в поле: кликни в поле (по номеру или по точке снимка), затем type'
            : 'элемента с таким номером нет — сначала прочитай страницу' });
    }
    // spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — typing only into fields, focused without a mouse click; the
    // text goes in as text (a line break is a line break, never the Enter key), sending only by an explicit submit
    const kind = await element.evaluate((el) => ({
        tag: el.tagName, type: el.getAttribute('type') ?? '', editable: (el as HTMLElement).isContentEditable === true,
        disabled: (el as HTMLInputElement).disabled === true, readOnly: (el as HTMLInputElement).readOnly === true,
    }));
    if (!typable(kind)) {
        return reply.code(400).send({ error: 'вводить текст можно только в поле ввода; кнопку нажимают действием click' });
    }
    await element.evaluate((el) => {
        (el as HTMLElement).focus();
        if (typeof (el as HTMLInputElement).select === 'function') {
            (el as HTMLInputElement).select();
        } else {
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = window.getSelection();
            selection!.removeAllRanges();
            selection!.addRange(range);
        }
    });
    if (String(text) === '') {
        await page.keyboard.press('Delete');
    } else {
        await page.keyboard.sendCharacter(String(text));
    }
    if (submit) {
        await element.press('Enter');
        await settle(s.page);
    }
    return snapshot(s);
});

/**
 * A read-only script runs on a frozen copy of the page in a tab of its own: the current DOM, the page's own scripts
 * off; while the copy loads, only GET to the same host, and before the script the tab goes offline — no fetch, no
 * WebSocket (blocked URL lists of CDP do not stop a WebSocket in Chromium 156, offline does). It cannot touch the live
 * page or its connections, so it cannot send anything; closing the copy ends whatever it left running.
 * spec: brief/internet.md#скрипты-браузера
 */
async function frozenCopy(s: Session, host: string): Promise<Page> {
    const html = await s.page.content();
    const url = s.page.url();
    const copy = await s.browser.newPage();
    try {
        await copy.setViewport({ width: 1280, height: 900 });
        await copy.setJavaScriptEnabled(false);
        await copy.setRequestInterception(true);
        let served = false;
        copy.on('request', async (request) => {
            // the address of the request has no #fragment, the page's may have one (web.telegram.org/k/#@chat)
            if (!served && request.isNavigationRequest() && request.url().split('#')[0] === url.split('#')[0]) {
                served = true;
                void request.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
                return;
            }
            const reason = readOnlyRefusal(request.method(), request.url(), host) ?? await refusal(request.url(), undefined, s.allowed);
            if (reason === null) {
                void request.continue();
            } else {
                void request.abort('accessdenied');
            }
        });
        await copy.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        const cdp = await copy.createCDPSession();
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
        return copy;
    } catch (e) {
        await copy.close().catch(() => {});
        throw e;
    }
}

app.post<Call>('/evaluate', async (request, reply) => {
    const { profile = 'main', source = '', args = {}, mode = 'read', host = '' } = request.body ?? {};
    if (typeof source !== 'string' || source.trim() === '' || source.length > SCRIPT_MAX) {
        return reply.code(400).send({ error: `скрипт пуст или длиннее ${SCRIPT_MAX} символов` });
    }
    if (mode !== 'read' && mode !== 'act') {
        return reply.code(400).send({ error: 'mode — read или act' });
    }
    const s = await session(String(profile));
    let current = '';
    try {
        current = new URL(s.page.url()).hostname.toLowerCase();
    } catch {
        // an empty tab
    }
    if (current === '' || current !== String(host).toLowerCase()) {
        return reply.code(409).send({ error: `страница открыта на ${current || 'пустой вкладке'}, а скрипт — для ${String(host)}: сначала open` });
    }
    if (s.busy) {
        return reply.code(409).send({ error: 'в этом профиле уже работает скрипт' });
    }
    s.busy = true;
    let page = s.page;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        if (mode === 'read') {
            page = await frozenCopy(s, current);
        }
        const result = await Promise.race([
            page.evaluate(scriptExpression(source, args)),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`скрипт работал дольше ${SCRIPT_TIMEOUT_MS / 1000} с`)), SCRIPT_TIMEOUT_MS);
            }),
        ]);
        if (mode === 'act') {
            await settle(page);
        }
        const text = JSON.stringify(result ?? null) ?? 'null';
        return { url: s.page.url(), result: text.slice(0, RESULT_MAX), truncated: text.length > RESULT_MAX };
    } catch (e) {
        return reply.code(422).send({ error: `скрипт не выполнен: ${String((e as { message?: unknown } | null | undefined)?.message ?? e).slice(0, 500)}` });
    } finally {
        clearTimeout(timer);
        s.busy = false;
        if (page !== s.page) {
            // not awaited: closing a tab with requests still held by interception can hang, the answer must not wait
            page.close().catch(() => {});
        }
    }
});

/** A type by the name of a file, for the agent and the chat it may be sent to. */
function mimeOf(name: string): string {
    const ext = name.toLowerCase().split('.').pop() ?? '';
    return ({ mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', zip: 'application/zip', mp3: 'audio/mpeg', txt: 'text/plain' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

/**
 * A file at an address, fetched by the browser itself: with the cookies of the page and through the same checked proxy,
 * so a video on a CDN of a site the agent signed in to comes as the page would get it, CORS or not. The bytes go out as
 * they are read: a file of any size never sits in memory whole.
 */
async function openResource(page: Page, url: string): Promise<{ stream: PassThrough; mime: string }> {
    const cdp = await page.createCDPSession();
    const frameId = (page.mainFrame() as unknown as { _id: string })._id;
    const loaded = await cdp.send('Network.loadNetworkResource', { frameId, url, options: { disableCache: false, includeCredentials: true } });
    const resource = loaded.resource;
    if (!resource.success || resource.stream === undefined) {
        await cdp.detach().catch(() => {});
        throw new Error(`файл не получен: ${resource.netErrorName ?? 'HTTP ' + String(resource.httpStatusCode ?? '?')}`);
    }
    const handle = resource.stream;
    const out = new PassThrough();
    void (async () => {
        try {
            for (;;) {
                const chunk = await cdp.send('IO.read', { handle, size: 1 << 20 });
                const piece = Buffer.from(chunk.data, chunk.base64Encoded === true ? 'base64' : 'utf8');
                if (!out.write(piece)) {
                    await new Promise((resolve) => out.once('drain', resolve));
                }
                if (chunk.eof) {
                    break;
                }
            }
            out.end();
        } catch (error) {
            out.destroy(error as Error);
        } finally {
            await cdp.send('IO.close', { handle }).catch(() => {});
            await cdp.detach().catch(() => {});
        }
    })();
    const type = Object.entries(resource.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
    return { stream: out, mime: type.split(';')[0].trim() };
}

/**
 * The file the page downloaded (the newest finished one not taken yet; a download still going is waited for), or the
 * file at `url` fetched with the page's sign-in. The bytes stream as they are, the name in a header; there is no limit
 * of size here — the messenger the file goes to has its own.
 * spec: brief/internet.md#скачивание-из-браузера
 */
app.post<Call>('/download', async (request, reply) => {
    const { url, profile = 'main', wait = 90 } = request.body ?? {};
    const s = await session(String(profile));
    if (typeof url === 'string' && url !== '') {
        const reason = await refusal(url, undefined, s.allowed, ROUTE.upstream !== null);
        if (reason !== null) {
            return reply.code(403).send({ error: reason });
        }
        try {
            const { stream, mime } = await openResource(s.page, url);
            const name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') || 'download';
            return reply.header('content-type', mime !== '' ? mime : mimeOf(name)).header('x-file-name', headerName(name)).send(stream);
        } catch (error) {
            return reply.code(502).send({ error: (error as Error).message });
        }
    }
    // only the newest download: one still going is waited for; a taken one means the click is yet to start a new one,
    // so a few seconds are given for it to begin — an older untaken download is never given in its place
    const until = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), 100) * 1000;
    const begins = Date.now() + 8000;
    let state = s.downloads.newest();
    while ((state === 'going' && Date.now() < until) || ((state === 'taken' || state === null) && Date.now() < begins)) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        state = s.downloads.newest();
    }
    if (state === null || typeof state === 'string') {
        return reply.code(404).send({ error: ({
            going: 'загрузка ещё идёт — повтори позже',
            canceled: 'последняя загрузка отменена',
            taken: 'новой загрузки нет: последний файл уже забран — нажми «Скачать» на странице или передай url файла',
        } as Record<string, string>)[state ?? ''] ?? 'страница ничего не скачала: нажми «Скачать» на странице или передай url файла' });
    }
    const done = state;
    s.downloads.take(done.guid);
    const path = `${s.downloadDir}/${done.guid}`;
    const file = createReadStream(path);
    // the copy is the agent's once sent: the profile does not keep it
    file.on('close', () => void rm(path, { force: true }).catch(() => {}));
    return reply.header('content-type', mimeOf(done.name)).header('x-file-name', headerName(done.name)).send(file);
});

// the body of an upload is the file itself: it streams to the disk, never whole in memory
app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));

/**
 * A file of the agent goes into the page: the body streams into a folder of its own in the profile, then Chromium
 * gives it to a file field (by its number, or the only one on the page, hidden or not) or to the window of choosing a
 * file that a button or a point opens — the window is caught, never shown. The page is read after it, as after a click.
 * spec: brief/internet.md#загрузка-файла-в-браузер
 */
app.post<{ Querystring: Record<string, unknown> }>('/upload', async (request, reply) => {
    const query = request.query;
    const target = uploadTarget(query, WIDTH, HEIGHT);
    if (typeof target === 'string') {
        return reply.code(400).send({ error: target });
    }
    const profile = String(query.profile);
    const s = await session(profile);
    const root = `${PROFILES_DIR}/${profile}/Uploads`;
    await mkdir(root, { recursive: true });
    const old = await Promise.all((await readdir(root)).map(async (name) => ({ name, mtimeMs: (await stat(`${root}/${name}`).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
    await Promise.all(staleUploads(old, Date.now()).map((name) => rm(`${root}/${name}`, { recursive: true, force: true })));
    const folder = `${root}/${randomUUID()}`;
    await mkdir(folder);
    const path = `${folder}/${uploadName(query.name)}`;
    let size = 0;
    const counted = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length;
            callback(size > UPLOAD_MAX ? new Error('too big') : null, chunk);
        },
    });
    try {
        await pipeline(request.body as NodeJS.ReadableStream, counted, createWriteStream(path));
    } catch {
        await rm(folder, { recursive: true, force: true });
        return reply.code(size > UPLOAD_MAX ? 413 : 400).send({ error: size > UPLOAD_MAX ? `файл больше ${UPLOAD_MAX / 1024 / 1024} МБ` : 'файл не дошёл до браузера' });
    }
    if (size === 0) {
        await rm(folder, { recursive: true, force: true });
        return reply.code(400).send({ error: 'файл пустой' });
    }
    const { page } = s;
    const mark = (): Promise<string | null> => page.evaluate(PAGE_MARK).then((v) => (typeof v === 'string' ? v : null), () => null);
    const before = await mark();
    const chosen = async (press: () => Promise<void>): Promise<void> => {
        const [chooser] = await Promise.all<[Promise<FileChooser>, Promise<void>]>([page.waitForFileChooser({ timeout: CHOOSER_MS }), press()]);
        await chooser.accept([path]);
    };
    try {
        if ('ref' in target) {
            const element = await page.$(`[data-mercurius-ref="${target.ref}"]`);
            if (!element) {
                return reply.code(404).send({ error: 'элемента с таким номером нет — сначала прочитай страницу' });
            }
            const field = await element.evaluate((el) => el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'file');
            if (field) {
                await (element as ElementHandle<HTMLInputElement>).uploadFile(path);
            } else {
                await chosen(() => element.click());
            }
        } else if ('x' in target) {
            await chosen(() => page.mouse.click(target.x, target.y));
        } else {
            const fields = await page.$$('input[type=file]');
            const refused = fieldsRefusal(fields.length);
            if (refused !== null) {
                return reply.code(409).send({ error: refused });
            }
            await fields[0].uploadFile(path);
        }
    } catch (error) {
        const name = (error as Error).name;
        return reply.code(409).send({ error: name === 'TimeoutError'
            ? `окно выбора файла не открылось за ${CHOOSER_MS / 1000} с: это не кнопка загрузки — найди поле выбора файла или другую кнопку`
            : `файл не передан странице: ${name}` });
    }
    await settle(page);
    // a preview may be drawn a moment after the network is quiet: one more look before the page is called unchanged
    const unchanged = unchangedAfter(before, await mark()) && unchangedAfter(before, await new Promise((resolve) => setTimeout(resolve, 2000)).then(mark));
    return { ...(await snapshot(s)), uploaded: uploadName(query.name), size, ...(unchanged ? { unchanged: true } : {}) };
});

/**
 * Waits on the current page until `text` shows (in the text or in a label of an element), up to `timeout` seconds, and
 * answers once with the page: a generation of minutes costs one call, not sleeps and screenshots in turn (found on F:
 * a cycle of a video took 26 turns of ~90 thousand tokens each). Not found in time is an answer too, not an error.
 * ref: references/hermes-agent/tools/browser_use_cli.py@e96221fa:L932-L934 — batch navigate and wait into one call
 */
app.post<Call>('/wait', async (request) => {
    const { profile = 'main', text = '', timeout } = request.body ?? {};
    const s = await session(String(profile));
    const seconds = waitSeconds(timeout);
    const started = Date.now();
    let page = await snapshot(s);
    while (!seen(page, String(text)) && Date.now() - started < seconds * 1000) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        // the session stays open while it waits (it closes after ten idle minutes); a page that reloads meanwhile is
        // read again on the next step
        await session(String(profile));
        page = await snapshot(s).catch(() => page);
    }
    return { ...page, found: seen(page, String(text)), waited: Math.round((Date.now() - started) / 1000) };
});

app.post<Call>('/screenshot', async (request) => {
    const { profile = 'main' } = request.body ?? {};
    const { page } = await session(String(profile));
    const png = await page.screenshot({ type: 'png' });
    return { url: page.url(), png: Buffer.from(png).toString('base64') };
});

/**
 * Moves the profiles of the old flat layout (a name at the top of the folder) into the set of the owner: their logins
 * stay. The agent calls it once at start with the owner's folder; a profile already there is left as it is.
 * spec: brief/agent-loop.md#раскладка-каталогов — profiles of the browser are laid out by participants and projects
 */
app.post<Call>('/adopt', async (request, reply) => {
    const { owner = '' } = request.body ?? {};
    if (!/^p\d{1,10}$/.test(String(owner))) {
        return reply.code(400).send({ error: 'bad owner' });
    }
    const moved: string[] = [];
    await mkdir(`${PROFILES_DIR}/${String(owner)}`, { recursive: true });
    for (const name of await readdir(PROFILES_DIR)) {
        if (!legacyProfile(name) || !(await stat(`${PROFILES_DIR}/${name}`)).isDirectory()) {
            continue;
        }
        await close(name);
        const target = `${PROFILES_DIR}/${String(owner)}/${name}`;
        if (await stat(target).then(() => true, () => false)) {
            continue;
        }
        await rename(`${PROFILES_DIR}/${name}`, target);
        moved.push(name);
    }
    return { moved };
});

// spec: brief/internet.md#сброс-профиля-браузера-и-маршруты-выхода — the cache or the whole profile goes; the session closes first
app.post<Call>('/reset', async (request, reply) => {
    const { profile = 'main', kind = 'cache' } = request.body ?? {};
    const targets = resetTargets(`${PROFILES_DIR}/${String(profile)}`, String(kind));
    if (targets.length === 0) {
        return reply.code(400).send({ error: 'kind — cache или profile' });
    }
    await close(String(profile));
    await Promise.all(targets.map((path) => rm(path, { recursive: true, force: true })));
    return { ok: true, kind: String(kind) };
});

app.post<Call>('/close', async (request) => {
    const { profile = 'main' } = request.body ?? {};
    await close(String(profile));
    return { ok: true };
});

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
        await Promise.all([...sessions.keys()].map(close));
        process.exit(0);
    });
}

await display();
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 3000) });
