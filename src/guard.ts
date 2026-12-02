// Which addresses the browser may load: public ones only. Every request of a page is checked — the page itself,
// its scripts, images, redirects — so a page cannot reach the agent's network, the cloud metadata service or the LAN.
// spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — the browser does not open internal addresses; the check repeats after redirects

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** How an address is resolved: every answer for a name, as node:dns lookup with {all: true} gives them. */
export type Resolve = (host: string, options: { all: true }) => Promise<Array<{ address: string }>>;

const V4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function v4ToInt(ip: string): number {
    return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

/** IPv6 networks never loaded: unspecified and loopback, discard, benchmarking, ORCHID, documentation, ULA, link- and site-local, multicast. */
const V6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
    ['::', 8], ['100::', 64], ['2001:2::', 48], ['2001:20::', 28], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10],
    ['fec0::', 10], ['ff00::', 8],
];
/** IPv4 carried inside IPv6: [network, prefix bits, offset of the four IPv4 bytes]. */
const V6_WRAPS_V4: ReadonlyArray<readonly [string, number, number]> = [
    ['::ffff:0:0', 96, 12], // mapped
    ['::ffff:0:0:0', 96, 12], // translated
    ['64:ff9b::', 96, 12], // NAT64
    ['64:ff9b:1::', 48, 12], // local NAT64
    ['2002::', 16, 2], // 6to4
];

/**
 * The 16 bytes of an IPv6 address in any spelling (compressed, with a dotted IPv4 tail, with a zone); null — not one.
 * The spelling matters: new URL() turns [::ffff:169.254.169.254] into [::ffff:a9fe:a9fe], so a check of the text misses it.
 */
function v6Bytes(ip: string): number[] | null {
    let text = ip.toLowerCase().split('%')[0];
    const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (dotted) {
        const parts = dotted.slice(2).map(Number);
        if (parts.some((part) => part > 255)) {
            return null;
        }
        text = dotted[1] + ((parts[0] << 8) | parts[1]).toString(16) + ':' + ((parts[2] << 8) | parts[3]).toString(16);
    }
    const halves = text.split('::');
    if (halves.length > 2) {
        return null;
    }
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) {
        return null;
    }
    const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
    const bytes: number[] = [];
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(group)) {
            return null;
        }
        const value = parseInt(group, 16);
        bytes.push(value >> 8, value & 255);
    }
    return bytes;
}

function inNetwork(bytes: number[], base: string, bits: number): boolean {
    const network = v6Bytes(base)!;
    for (let bit = 0; bit < bits; bit += 8) {
        const mask = bits - bit >= 8 ? 255 : (255 << (8 - (bits - bit))) & 255;
        if ((bytes[bit >> 3] & mask) !== (network[bit >> 3] & mask)) {
            return false;
        }
    }
    return true;
}

// ref: src/App/Agent/Tool/AddressGuard.php (the guard of the application) — the same networks and the same IPv4 wrappers,
//      so the browser refuses what http_request and web_read refuse
export function isBlockedIp(ip: string): boolean {
    if (isIP(ip) === 4) {
        const value = v4ToInt(ip);
        return V4_BLOCKED.some(([base, bits]) => {
            const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
            return (value & mask) === (v4ToInt(base) & mask);
        });
    }
    const bytes = v6Bytes(ip);
    if (bytes === null) {
        // not an address this check understands: never loaded
        return true;
    }
    // a wrapped IPv4 address is judged as that IPv4 address
    for (const [base, bits, offset] of V6_WRAPS_V4) {
        if (inNetwork(bytes, base, bits)) {
            return isBlockedIp(bytes.slice(offset, offset + 4).join('.'));
        }
    }
    return V6_BLOCKED.some(([base, bits]) => inNetwork(bytes, base, bits));
}

/**
 * Null when the URL may be loaded, the reason otherwise. A host in `allowed` is one the owner let in for this page.
 * spec: brief/agent-loop.md#подтверждения-и-запреты — internal addresses only with the owner's permission
 */
export async function refusal(url: string, resolve: Resolve = lookup, allowed: Set<string> = new Set(), remote = false): Promise<string | null> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return 'не адрес';
    }
    if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return `схема ${parsed.protocol} запрещена`;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (allowed.has(host.toLowerCase())) {
        return null;
    }
    if (isIP(host)) {
        return isBlockedIp(host) ? 'внутренний адрес' : null;
    }
    if (!host.includes('.')) {
        return 'внутреннее имя';
    }
    let addresses: Array<{ address: string }>;
    try {
        addresses = await resolve(host, { all: true });
    } catch {
        // through an upstream proxy the far side resolves the name: the local DNS may not know it
        return remote ? null : 'имя не найдено';
    }
    if (addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
        return 'внутренний адрес';
    }
    return null;
}

/**
 * Why a request is refused while a read-only script runs; null — it may go. Only GET (and HEAD) to the page's own host:
 * a read changes nothing on the site, and nothing read can leave for another site, not even in a query string.
 * spec: brief/internet.md#скрипты-браузера
 */
export function readOnlyRefusal(method: string, url: string, host: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return 'не адрес';
    }
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        return null;
    }
    if (method !== 'GET' && method !== 'HEAD') {
        return `скрипт чтения не отправляет ${method}`;
    }
    if (parsed.hostname.toLowerCase() !== host.toLowerCase()) {
        return `скрипт чтения не ходит на ${parsed.hostname}`;
    }
    return null;
}

/** The script file is the body of an async function: it gets args and returns what is given back. */
export function scriptExpression(source: string, args: unknown): string {
    return `(async (args) => {\n${source}\n})(${JSON.stringify(args ?? {})})`;
}

/** Input types that take typed text; buttons, checkboxes, files and the like do not. */
const TEXT_INPUTS = new Set<string>(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week']);

/** An element as the page describes it for `typable`. */
export interface TypableElement {
    tag?: string;
    type?: string;
    editable?: boolean;
    disabled?: boolean;
    readOnly?: boolean;
}

/**
 * Whether `type` may write into an element described as {tag, type, editable, disabled, readOnly}: a text input, a
 * textarea or a contenteditable element — not a button or a link, so typing never presses anything.
 * spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — typing only into fields; sending only by an explicit submit or click
 */
export function typable(element: TypableElement | null | undefined): boolean {
    if (!element || element.disabled || element.readOnly) {
        return false;
    }
    const tag = String(element.tag ?? '').toLowerCase();
    if (tag === 'textarea') {
        return true;
    }
    if (tag === 'input') {
        return TEXT_INPUTS.has(String(element.type ?? '').toLowerCase());
    }
    return element.editable === true;
}

/**
 * A profile is a path inside the profiles folder laid out by participants and projects: `p<id>/<name>` or
 * `p<id>/projects/<project>/<name>`. Nothing else is taken: the agent computes the path, a name never climbs out.
 * spec: brief/agent-loop.md#раскладка-каталогов — profiles of the browser are laid out by participants and projects
 */
/**
 * What the agent may press or type into on a page: links, controls, and what a page built of plain blocks marks as one
 * by its ARIA role — the items of a menu, tabs, options of a list, ticks. A sign-in page hides "log in with a username"
 * in a menu of such items; without them the agent sees the words and cannot press them.
 * spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер
 */
export const PRESSABLE = [
    // every editable field: contenteditable with no value or plaintext-only is editable too (found on F: the prompt
    // field of a site was missing from the list)
    'a[href]', 'button', 'input', 'textarea', 'select', 'summary', '[contenteditable]:not([contenteditable=false])',
    ...['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'checkbox', 'radio', 'switch', 'treeitem', 'textbox']
        .map((role) => `[role=${role}]`),
].join(', ');

/**
 * The lock Chromium leaves in a profile: it names the host and the process that hold the profile. A container that
 * started anew has another host name, and Chromium with a window then asks on the screen whether the profile may be
 * taken and waits forever; the service is the only one that opens a profile, so the lock of the last run is removed.
 */
export const PROFILE_LOCKS = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

export const PROFILE = /^p\d{1,10}(?:\/projects\/\d{1,10})?\/[a-z0-9][a-z0-9_-]{0,31}$/;

/** The caches of a Chromium profile: what a page loaded, compiled code, the GPU, the storage of service workers. */
const CACHES = ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/Service Worker/CacheStorage', 'Default/Service Worker/ScriptCache', 'GrShaderCache', 'GraphiteDawnCache', 'ShaderCache'];

/**
 * What a reset of a profile removes: `cache` — the caches only, the sign-ins (cookies, saved data) stay; `profile` —
 * the whole folder, the next open starts a new one. Nothing outside the folder of the profile.
 * spec: brief/internet.md#сброс-профиля-браузера-и-маршруты-выхода — the owner asks to clear the browser
 */
export function resetTargets(dir: string, kind: string): string[] {
    if (kind === 'profile') {
        return [dir];
    }
    return kind === 'cache' ? CACHES.map((path) => `${dir}/${path}`) : [];
}

/** A folder of the old flat layout (a profile name at the top), which `adopt` moves into the owner's set. */
export function legacyProfile(name: string): boolean {
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) && !/^p\d{1,10}$/.test(name);
}

/**
 * The value of the option a wanted text names: its value, its text (any case, spaces around ignored), or a part of the
 * text only one option has. Null — no such option, or the part is not enough to tell.
 * spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — the agent picks a value in a list
 */
export function optionFor(options: Array<{ value: string; text: string }>, wanted: unknown): string | null {
    const want = String(wanted).trim().toLowerCase();
    if (want === '') {
        return null;
    }
    const byValue = options.find((o) => String(o.value) === String(wanted).trim());
    if (byValue) {
        return byValue.value;
    }
    const byText = options.find((o) => String(o.text).trim().toLowerCase() === want);
    if (byText) {
        return byText.value;
    }
    const parts = options.filter((o) => String(o.text).toLowerCase().includes(want));
    return parts.length === 1 ? parts[0].value : null;
}

/** A scroll by a number of pixels, or to an end of the page. */
export type ScrollTarget = { by: number; to?: undefined } | { to: 'top'; by?: undefined } | { to: 'bottom'; by?: undefined };

/** Where a scroll goes: most of a screen down or up, or to an end; null for a direction there is not. */
export function scrollTarget(direction: string, height: number): ScrollTarget | null {
    switch (direction) {
        case 'down':
            return { by: Math.round(height * 0.8) };
        case 'up':
            return { by: -Math.round(height * 0.8) };
        case 'top':
        case 'bottom':
            return { to: direction };
        default:
            return null;
    }
}

/**
 * A native dialog (alert, confirm, prompt, beforeunload) as one line for the agent. The service dismisses it at once:
 * an open dialog holds the page's JavaScript, and every action after it would hang.
 * ref: references/hermes-agent/tools/browser_supervisor_dialogs.py@e96221fa:L47-L55, L198-L224 (DIALOG_POLICY_AUTO_DISMISS,
 *      _admit_dialog) — the auto_dismiss policy with the closed dialog kept for the agent; hermes waits for the agent by
 *      default (must_respond), here the dismissal is the only policy
 */
export function dialogLine(type: string, message: unknown): string {
    return `${type}: ${String(message).replace(/\s+/g, ' ').trim().slice(0, 500)}`;
}

/**
 * Whether a waited text shows: in the text of the page or in a label of an element (an icon button «Скачать» has no
 * text of its own), in any case. An empty text waits for nothing.
 * spec: brief/internet.md#как-сделано-поиск-чтение-и-браузер — one call waits for a long job of a site
 */
export function seen(page: { text: string; elements: string[] }, text: string): boolean {
    const wanted = text.trim().toLowerCase();
    if (wanted === '') {
        return false;
    }
    return page.text.toLowerCase().includes(wanted) || page.elements.some((element) => element.toLowerCase().includes(wanted));
}

/** Seconds a wait may last: two minutes by default, ten at most — a video of a site is made in minutes. */
export function waitSeconds(given: unknown): number {
    const n = Number(given ?? 120);
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 1), 600) : 120;
}
