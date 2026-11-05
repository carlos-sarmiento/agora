/** A private domain admission failure: no repository mutation has started. */
export class TransferAdmissionError extends Error {
  constructor() { super('Transfer authorization expired or request was cancelled before mutation'); }
}
export function checkTransferAdmission(signal?: AbortSignal, admit?: () => void): void {
  try { admit?.(); } catch { throw new TransferAdmissionError(); }
  if (signal?.aborted) throw new TransferAdmissionError();
}

/** Cancel a queued mutation immediately; its queued callback later exits before
 * touching the repository. Once admitted, the domain owns effect classification. */
export async function withTransferAdmission<T>(mutex: { withMutex<U>(work: () => Promise<U>): Promise<U> }, signal: AbortSignal | undefined, work: () => Promise<T>, admit?: () => void): Promise<T> {
  if (!signal && !admit) return mutex.withMutex(work);
  checkTransferAdmission(signal, admit);
  let entered = false;
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => { if (!entered) reject(new TransferAdmissionError()); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
  const queued = mutex.withMutex(async () => {
    checkTransferAdmission(signal, admit);
    entered = true;
    signal?.removeEventListener('abort', abort);
    return work();
  });
  try { return await Promise.race([queued, cancelled]); }
  finally { signal?.removeEventListener('abort', abort); }
}
