export interface TransferDocument { id: string; name: string; bytes: Uint8Array; source: 'studio' | 'edit'; target: 'studio' | 'edit'; createdAt: number; expiresAt: number }
export const TRANSFER_TTL: number;
export function putTransfer(value: { bytes: Uint8Array; name: string; source: 'studio' | 'edit'; target: 'studio' | 'edit' }, now?: number): Promise<string>;
export function readTransfer(id: string, target: 'studio' | 'edit', now?: number): Promise<TransferDocument | null>;
export function acknowledgeTransfer(id: string, target: 'studio' | 'edit'): Promise<void>;
