type Signal = 'SIGKILL' | 'SIGTERM';
declare function readFileSync(path: string, encoding: 'utf8'): string;
declare function isValidLockPid(value: unknown): value is number;
declare const pid: number | undefined;
declare const supervisor: number | null;
declare const spawnedPid: number;
declare const pidFile: string;
declare const raw: string;
declare const child: { pid?: number; kill(signal: Signal): boolean };
declare const killer: { kill(pid: number, signal: Signal): void };
declare const hit: { start?: number } | undefined;
declare const BODY: string;

export const p1 = process.kill(0, 'SIGKILL');
export const p2 = process.kill(1, 'SIGTERM');
export const p3 = process.kill(-1, 'SIGKILL');
export const p4 = process.kill(pid ?? 0, 'SIGKILL');
export const p5 = process.kill(supervisor || -1, 'SIGKILL');
export const p6 = process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
export const p7 = process.kill(parseInt(raw, 10), 'SIGTERM');
export const p8 = process.kill(-(pid ?? 0), 'SIGKILL');
export const p9 = process.kill(-Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
export const p10 = process.kill(Number.parseInt(raw, 10), 'SIGKILL');
export const p11 = process.kill(Number.parseFloat(raw), 'SIGTERM');
export const p12 = process.kill(parseFloat(raw), 'SIGKILL');

// === Negative cases — must NOT fire ===

// (1) Signal 0 sends nothing — the liveness probe, even on pid 1 (boundary pair with P2).
export const n1 = process.kill(1, 0);
// (2-3) A spawned pid behind TS wrappers, singly and as its own process group. It passes because the rule does not check that the child is unreaped: a lifecycle blind spot, not a sanctioned target.
export const n2 = process.kill(child.pid as number, 'SIGKILL');
export const n3 = process.kill(-(child.pid as number), 'SIGTERM');
// (4) The ChildProcess handle signals exactly that child.
export const n4 = child.kill('SIGKILL');
// (5) Same method name on a non-`process` object — different AST.
export const n5 = killer.kill(0, 'SIGKILL');
// (6) The method in a type declaration, not a call.
export interface Signaller {
  kill(pid: 0 | 1, signal: Signal): void;
}
// (10) A range-checked parsed pid reaching a kill through a variable: data flow the rule cannot see, not a sanctioned target.
const parsed = Number(readFileSync(pidFile, 'utf8'));
export const n10 = isValidLockPid(parsed) ? process.kill(parsed, 'SIGKILL') : false;
// (11) `?? -1` outside a kill — an index, not a signal target.
export const n11 = BODY[hit?.start ?? -1];
// (12) The same group kill without the TS wrapper — a bare negated spawned pid. It passes because the rule does not check that the child is unreaped: a lifecycle blind spot, not a sanctioned target.
export const n12 = process.kill(-spawnedPid, 'SIGKILL');
