import readline from 'readline';

type KeyMatch = {
    name: string;
    ctrl: boolean;
    meta: boolean;
    shift: boolean;
};

export interface PauseController {
    isPaused: () => boolean;
    waitIfPaused: () => Promise<void> | void;
    startListening: () => void;
    stopListening: () => void;
}

const DEFAULT_TOGGLE_COMBO = 'ctrl+p';

function parseCombo(combo: string): KeyMatch {
    const parts = combo
        .toLowerCase()
        .split('+')
        .map((part) => part.trim())
        .filter(Boolean);

    const name = parts.pop() || 'p';

    return {
        name,
        ctrl: parts.includes('ctrl') || parts.includes('control'),
        meta: parts.includes('meta') || parts.includes('alt') || parts.includes('option'),
        shift: parts.includes('shift'),
    };
}

function matchesCombo(key: readline.Key, combo: KeyMatch): boolean {
    if (!key || !key.name) return false;
    return (
        key.name.toLowerCase() === combo.name &&
        Boolean(key.ctrl) === combo.ctrl &&
        Boolean(key.meta) === combo.meta &&
        Boolean(key.shift) === combo.shift
    );
}

export function createPauseController(): PauseController {
    const toggleCombo = parseCombo(process.env.PAUSE_TOGGLE_COMBO || DEFAULT_TOGGLE_COMBO);
    const comboLabel = process.env.PAUSE_TOGGLE_COMBO || DEFAULT_TOGGLE_COMBO;
    let paused = false;
    let listening = false;
    let rawModeEnabled = false;
    const waiters: Array<() => void> = [];

    const togglePause = () => {
        paused = !paused;
        if (paused) {
            console.log(`⏸️ Paused. Press ${comboLabel} to resume.`);
            return;
        }

        console.log(`▶️ Resumed.`);
        while (waiters.length) {
            const resolve = waiters.shift();
            if (resolve) resolve();
        }
    };

    const onKeypress = (_str: string, key: readline.Key) => {
        if (matchesCombo(key, toggleCombo)) {
            togglePause();
            return;
        }

        if (key && key.ctrl && key.name === 'c') {
            process.exit();
        }
    };

    const startListening = () => {
        if (listening) return;
        if (!process.stdin.isTTY) {
            console.log('⚠️ Pause hotkey disabled (stdin is not a TTY).');
            return;
        }

        readline.emitKeypressEvents(process.stdin);
        if (typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(true);
            rawModeEnabled = true;
        }
        process.stdin.on('keypress', onKeypress);
        process.stdin.resume();
        listening = true;

        console.log(`🎛️ Pause hotkey enabled: ${comboLabel}`);
    };

    const stopListening = () => {
        if (!listening) return;
        process.stdin.off('keypress', onKeypress);
        if (rawModeEnabled && typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(false);
        }
        rawModeEnabled = false;
        listening = false;
    };

    return {
        isPaused: () => paused,
        waitIfPaused: () => {
            if (!paused) return;
            return new Promise<void>((resolve) => waiters.push(resolve));
        },
        startListening,
        stopListening,
    };
}
