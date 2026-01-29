import fs from 'fs';
import path from 'path';
import { RentAccountRecord } from './types';

type RentAccountEntry = {
    address: string;
    type: RentAccountRecord['type'];
    owner?: string;
    mint?: string;
    programId?: string;
    market?: string;
    rentLamports?: number;
    createdAt: string;
    tx?: string;
    note?: string;
};

const RENT_REGISTRY_FILE = path.resolve(__dirname, '../../data/rent_accounts.json');

function loadRegistry(): RentAccountEntry[] {
    try {
        if (!fs.existsSync(RENT_REGISTRY_FILE)) return [];
        const raw = JSON.parse(fs.readFileSync(RENT_REGISTRY_FILE, 'utf-8'));
        return Array.isArray(raw) ? raw : [];
    } catch {
        return [];
    }
}

function saveRegistry(entries: RentAccountEntry[]): void {
    try {
        fs.mkdirSync(path.dirname(RENT_REGISTRY_FILE), { recursive: true });
        fs.writeFileSync(RENT_REGISTRY_FILE, JSON.stringify(entries, null, 2), 'utf-8');
    } catch {
        // ignore registry errors
    }
}

function toEntry(record: RentAccountRecord, tx?: string): RentAccountEntry {
    return {
        address: record.address.toBase58(),
        type: record.type,
        owner: record.owner?.toBase58(),
        mint: record.mint?.toBase58(),
        programId: record.programId?.toBase58(),
        market: record.market?.toBase58(),
        rentLamports: record.rentLamports,
        createdAt: new Date().toISOString(),
        tx,
        note: record.note,
    };
}

export function recordRentAccounts(records: RentAccountRecord[], tx?: string): void {
    if (!records.length) return;
    const entries = loadRegistry();
    const indexByAddress = new Map(entries.map((entry, index) => [entry.address, index]));

    for (const record of records) {
        const entry = toEntry(record, tx);
        const existingIndex = indexByAddress.get(entry.address);
        if (existingIndex === undefined) {
            indexByAddress.set(entry.address, entries.length);
            entries.push(entry);
            continue;
        }
        const existing = entries[existingIndex];
        entries[existingIndex] = {
            ...existing,
            ...entry,
            createdAt: existing.createdAt || entry.createdAt,
            tx: existing.tx || entry.tx,
            note: existing.note || entry.note,
        };
    }

    saveRegistry(entries);
}
