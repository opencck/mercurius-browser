// spec: brief/internet.md#скачивание-из-браузера — what a page downloads is kept in the folder of its profile; the agent takes
//       the newest finished file into its sandbox, of any size: the limit is the messenger's the file goes to. No
//       reference repository downloads through Chromium (hermes drives none).


/** One download of a profile as Chromium reports it (Browser.downloadWillBegin, Browser.downloadProgress). */
export interface Download {
    guid: string;
    name: string;
    /** when it began, ms */
    at: number;
    state: 'inProgress' | 'completed' | 'canceled';
    bytes: number;
    taken: boolean;
}

/** The downloads of a session: the newest finished one not taken yet is what the agent gets. */
export class Downloads {
    private readonly list: Download[] = [];

    begin(guid: string, name: string, at: number): void {
        this.list.push({ guid, name, at, state: 'inProgress', bytes: 0, taken: false });
        if (this.list.length > 50) {
            this.list.shift();
        }
    }

    progress(guid: string, state: string, bytes: number): void {
        const d = this.list.find((x) => x.guid === guid);
        if (d && (state === 'completed' || state === 'canceled' || state === 'inProgress')) {
            d.state = state;
            d.bytes = bytes;
        }
    }

    /** The newest finished download begun at or after `since` and not taken, within the size the agent may take. */
    ready(since: number): Download | null {
        return [...this.list].reverse().find((d) => d.at >= since && !d.taken && d.state === 'completed') ?? null;
    }

    /** Whether one is still going: the call waits for it. */
    going(since: number): boolean {
        return this.list.some((d) => d.at >= since && d.state === 'inProgress');
    }

    /** The newest download that will not be given, with why. */
    failed(since: number): { name: string; reason: string } | null {
        const d = [...this.list].reverse().find((x) => x.at >= since && !x.taken && x.state === 'canceled');
        return d ? { name: d.name, reason: 'загрузка отменена' } : null;
    }

    take(guid: string): void {
        const d = this.list.find((x) => x.guid === guid);
        if (d) {
            d.taken = true;
        }
    }
}

/** A file name for a header: its last part only, encoded; a header carries no path and no line break. */
export function headerName(name: string): string {
    const base = name.split(/[\\/]/).pop()?.trim() ?? '';
    return base === '' ? 'download' : encodeURIComponent(base);
}
